import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Setup, Strip, TruthMark } from './contract.js';
import { InputError } from './contract.js';
import { Reason } from './field.js';
import { summarize } from './field.js';
import type { Field } from './field.js';
import { residual } from './background.js';
import { response } from './response.js';
import { RowBand } from './band.js';
import { planWindows } from './windowing.js';
import type { WindowPlan, WindowingConfig, SupportRadius } from './windowing.js';
import { fuseWindow, StreamingSensor, advanceStream } from './streaming.js';
import type { RowStream } from './rollio.js';
import { StreamingRegionLabeler } from './streaming-regions.js';
import { StreamingMetrics } from './streaming-metrics.js';
import type { Region } from './regions.js';
import type { Metrics } from './metrics.js';

/** 每台相机在一个窗口上的输入到位情况，用于区分三类“没有值”。 */
export interface CameraWindowStatus {
  camera: string;
  /** 计划要求读到的 tick 闭区间。 */
  required: [number, number];
  /** 实际已经从分片读取到的最后 tick（未开始为 null）。 */
  lastReadTick: number | null;
  /** 分片是否已读完。 */
  exhausted: boolean;
  /**
   * 到位判定：required 末端已被读到，或分片已耗尽。
   * 未到位意味着窗口边缘可能还有迟到数据，缺测不能被解释成观测空洞。
   */
  satisfied: boolean;
  /** 本窗口核心行内该相机记录到但未达有效支持的像素计数。 */
  invalidPixels: number;
  /** 本窗口核心行内该相机完全没有记录（Gap）的像素计数。 */
  gapPixels: number;
}

export interface WindowReport {
  index: number;
  core: [number, number];
  loaded: [number, number];
  nominalLoaded: [number, number];
  shortBy: { head: number; tail: number };
  /** 每个核心行归属唯一窗口；此区间外的行仅作为支撑，不在此窗口输出。 */
  coreTick: [number, number];
  radius: SupportRadius;
  cameras: CameraWindowStatus[];
  /** 窗口结算时各阶段在核心行上的摘要，供工程师按窗核对。 */
  stageSummaries: Record<string, ReturnType<typeof summarize>>;
  responses: {
    filter: string;
    /** 本窗口核心行结算时新裁决的区域（区域整体只在一个窗口输出）。 */
    emittedRegions: Region[];
  }[];
  /** 本窗口实际驻留的稠密行数（工作集），证明内存受窗口与支撑半径约束。 */
  workingRows: number;
  workingCells: number;
}

export interface RollRunResult {
  rollId: string;
  setup: string;
  grid: { width: number; rows: number; firstTick: number; stride: number };
  windowing: WindowingConfig;
  radius: SupportRadius;
  /** 仅当 retainReports 为真（默认）时保留；流式回调路径下为空数组。 */
  windows: WindowReport[];
  /** 全卷汇总后的区域（按整算顺序）与真值配对。 */
  regionsByFilter: Record<string, Region[]>;
  measurements: Record<string, Metrics>;
}

export interface DriveInput {
  setup: Setup;
  rollId: string;
  firstTick: number;
  totalRows: number;
  windowing: WindowingConfig;
  /** 与 setup.cameras 对齐的顺序行流；缺相机的位置给 null（表示该相机整卷缺席）。 */
  streams: (RowStream | null)[];
  truth: TruthMark[];
  /** 可选：每个窗口的报告写到该目录（分段留存），文件名 window-###.json。 */
  outputDir?: string;
  /**
   * 可选的逐窗回调。提供后窗口报告即产即交给回调，不常驻 windows 数组，
   * 使常驻内存与窗口数量（卷长）解耦。
   */
  onWindow?: (report: WindowReport) => void | Promise<void>;
  /** 是否在结果里保留全部窗口报告；默认 true，给了 onWindow 时可设为 false。 */
  retainReports?: boolean;
  /**
   * 可选：每台相机清单声明的行数，与 setup.cameras 对齐（缺席相机给 null）。
   * 收尾时校验实际读取行数，不一致即报错，避免静默把缺行当观测。
   */
  expectedRows?: (number | null)[];
}

export async function driveRoll(input: DriveInput): Promise<RollRunResult> {
  const { setup, totalRows, firstTick, windowing, streams, truth } = input;
  const { plan, radius, bandCapacity } = planWindows(setup, totalRows, firstTick, windowing);

  const sensors: (StreamingSensor | null)[] = setup.cameras.map((camera, index) => {
    const stream = streams[index];
    return stream ? new StreamingSensor(camera, stream.exposure, 1 << index) : null;
  });

  // 每台相机一个滚动配准 band；共识/背景/响应只在窗口载入行上短期分配。
  const sensorBands: RowBand[] = setup.cameras.map(() =>
    new RowBand(setup.width, bandCapacity));
  const labelers = setup.filters.map(filter =>
    new StreamingRegionLabeler(setup.width, filter));
  const metrics = setup.filters.map(filter =>
    new StreamingMetrics(setup.width, filter.name, truth, windowing.coreHeight));

  const retain = input.retainReports ?? input.onWindow === undefined;
  const windows: WindowReport[] = [];
  if (input.outputDir) mkdirSync(input.outputDir, { recursive: true });

  for (const windowPlan of plan) {
    const report = await processWindow({
      setup, firstTick, windowPlan, sensors, streams, sensorBands,
      labelers, metrics, radius, bandCapacity,
    });
    if (input.onWindow) await input.onWindow(report);
    if (retain) windows.push(report);
  }

  for (const stream of streams) stream?.close();

  if (input.expectedRows) {
    for (const [index, expected] of input.expectedRows.entries()) {
      if (expected === null) continue;
      const actual = sensors[index]?.ingestedCount ?? 0;
      if (actual !== expected) {
        const camera = setup.cameras[index].id;
        throw new InputError('roll.cameras.' + camera,
          '清单声明 ' + expected + ' 行，实际读取 ' + actual + ' 行');
      }
    }
  }

  const regionsByFilter: Record<string, Region[]> = {};
  const measurements: Record<string, Metrics> = {};
  const windowCores: [number, number][] = plan.map(windowPlan => windowPlan.core);
  const perWindowRegions: Region[][] = plan.map(() => []);
  for (const [filterIndex, filter] of setup.filters.entries()) {
    const labeler = labelers[filterIndex];
    const regions = labeler.finish();
    regionsByFilter[filter.name] = regions;
    measurements[filter.name] = metrics[filterIndex].measure(regions);
    // 按封口行把每个最终区域分发回唯一一个窗口（核心行归属唯一）。
    const ownerWindows = labeler.windowIndexByRegion(windowCores);
    regions.forEach((region, regionIndex) => {
      const owner = ownerWindows[regionIndex];
      perWindowRegions[owner].push(region);
      if (retain) {
        windows[owner].responses.find(item => item.filter === filter.name)!
          .emittedRegions.push(region);
      }
    });
  }

  if (input.outputDir) {
    if (retain) {
      for (const report of windows) {
        const file = `${input.outputDir}/window-${String(report.index).padStart(3, '0')}.json`;
        writeFileSync(file, JSON.stringify(report, null, 2));
      }
    } else {
      // 非驻留路径：逐窗文件只落稀疏区域分组，稠密阶段数据从未集中留存。
      for (const [index, regions] of perWindowRegions.entries()) {
        const file = `${input.outputDir}/window-${String(index).padStart(3, '0')}.json`;
        writeFileSync(file, JSON.stringify({ index, regions }, null, 2));
      }
    }
    writeFileSync(
      `${input.outputDir}/roll-summary.json`,
      JSON.stringify({
        rollId: input.rollId,
        setup: setup.id,
        grid: { width: setup.width, rows: totalRows, firstTick, stride: setup.stride },
        windowing,
        radius,
        windowCount: plan.length,
        regionsByFilter,
        measurements,
      }, null, 2),
    );
  }

  return {
    rollId: input.rollId,
    setup: setup.id,
    grid: { width: setup.width, rows: totalRows, firstTick, stride: setup.stride },
    windowing,
    radius,
    windows,
    regionsByFilter,
    measurements,
  };
}

interface ProcessArgs {
  setup: Setup;
  firstTick: number;
  windowPlan: WindowPlan;
  sensors: (StreamingSensor | null)[];
  streams: (RowStream | null)[];
  sensorBands: RowBand[];
  labelers: StreamingRegionLabeler[];
  metrics: StreamingMetrics[];
  radius: SupportRadius;
  bandCapacity: number;
}

async function processWindow(args: ProcessArgs): Promise<WindowReport> {
  const { setup, firstTick, windowPlan, sensors, streams, sensorBands, labelers, metrics } = args;
  const [loadedFirst, loadedLast] = windowPlan.loaded;
  const [coreTop, coreBottom] = windowPlan.core;
  const loadedRows = loadedLast - loadedFirst;

  // 1) 按精确 tick 依赖把每台相机推进到位（或确认分片耗尽）。
  const cameraStatuses: CameraWindowStatus[] = [];
  for (const [index, camera] of setup.cameras.entries()) {
    const reach = windowPlan.tickReach.find(item => item.camera === camera.id)!;
    const sensor = sensors[index];
    const stream = streams[index];
    if (!sensor || !stream) {
      cameraStatuses.push({
        camera: camera.id,
        required: [reach.firstTick, reach.lastTick],
        lastReadTick: null,
        exhausted: true,
        satisfied: true,
        invalidPixels: 0,
        gapPixels: 0,
      });
      continue;
    }
    await advanceStream(sensor, stream, reach.lastTick);
    // 释放本窗口之后才会用到的标定行，保持工作集有界。
    const keepStart = firstTick + loadedFirst * setup.stride - camera.yOffset - setup.stride;
    sensor.releaseBefore(keepStart);
    // 三种状态分清：
    //  - 分片已耗尽：不会再有迟到数据，边缘按已录入范围留不足（satisfied=true）；
    //  - 游标已达到 required 末端：本窗依赖的数据全部读到（satisfied=true）；
    //  - 否则数据尚未读够，窗口边缘的缺测不得解释为观测空洞（satisfied=false）。
    const reached = sensor.lastReadTick !== null && sensor.lastReadTick >= reach.lastTick;
    const satisfied = sensor.exhausted || reached;
    cameraStatuses.push({
      camera: camera.id,
      required: [reach.firstTick, reach.lastTick],
      lastReadTick: sensor.lastReadTick,
      exhausted: sensor.exhausted,
      satisfied,
      invalidPixels: 0,
      gapPixels: 0,
    });
  }

  // 2) 在窗口载入行上做配准（每相机写入自己的滚动 band）。
  // 相邻窗口的载入区间在支撑行上重叠；这里清空后由本窗保留的传感器行
  // 确定性重投影。投影是纯函数（相同输入行→相同网格值），故重叠行的重算
  // 结果与整算逐单元一致，由 streaming-math 测试保证，同时避免跨窗残留。
  const activeBands: { band: RowBand; sensor: StreamingSensor }[] = [];
  for (const [index, sensor] of sensors.entries()) {
    if (!sensor) continue;
    const band = sensorBands[index];
    band.retainFrom(loadedFirst);
    for (let y = loadedFirst; y < loadedLast; y++) {
      band.ensure(y);
      const start = band.index(y, 0);
      band.available.fill(0, start, start + setup.width);
      band.reason.fill(0, start, start + setup.width);
      band.coverage.fill(0, start, start + setup.width);
      band.cameras.fill(0, start, start + setup.width);
      band.values.fill(0, start, start + setup.width);
      band.variance.fill(0, start, start + setup.width);
    }
    sensor.registerInto(band, setup, firstTick, loadedFirst, loadedLast);
    activeBands.push({ band, sensor });
  }

  // 3) 融合（窗口大小的有界 Field）。
  const fused = fuseWindow(activeBands, setup, loadedFirst, loadedRows);

  // 4) 背景与残差（同一窗口 Field，数学与 background.ts 一致）。
  const difference = residual(fused.consensus, setup.background);

  // 5) 各滤波器响应，并只在核心行上喂给跨窗标签器与流式度量。
  const stageSummaries: WindowReport['stageSummaries'] = {};
  setup.filters.forEach((filter, filterIndex) => {
    const result = response(difference.value, filter);
    labelers[filterIndex].ingest(result.field, result.standardized, loadedFirst, coreTop, coreBottom);
    metrics[filterIndex].ingest(result.field, loadedFirst, coreTop, coreBottom);
    stageSummaries['response:' + filter.name] =
      summarizeCore(result.field, loadedFirst, coreTop, coreBottom);
  });

  stageSummaries.consensus = summarizeCore(fused.consensus, loadedFirst, coreTop, coreBottom);
  stageSummaries.residual = summarizeCore(difference.value, loadedFirst, coreTop, coreBottom);
  stageSummaries.background = summarizeCore(difference.base, loadedFirst, coreTop, coreBottom);

  // 相机缺测/无效像素统计（在配准 band 的核心行上）。
  for (const status of cameraStatuses) {
    const index = setup.cameras.findIndex(camera => camera.id === status.camera);
    const band = sensorBands[index];
    if (!band || !sensors[index]) continue;
    let invalid = 0;
    let gap = 0;
    for (let y = coreTop; y < coreBottom; y++) {
      for (let x = 0; x < setup.width; x++) {
        const i = band.index(y, x);
        if (!band.available[i]) {
          if (band.reason[i] & Reason.Gap) gap++;
          else invalid++;
        }
      }
    }
    status.invalidPixels = invalid;
    status.gapPixels = gap;
  }

  const workingRows = Math.max(...sensorBands.map(band => band.length), loadedRows);
  return {
    index: windowPlan.index,
    core: windowPlan.core,
    loaded: windowPlan.loaded,
    nominalLoaded: windowPlan.nominalLoaded,
    shortBy: windowPlan.shortBy,
    coreTick: [
      firstTick + coreTop * setup.stride,
      firstTick + coreBottom * setup.stride,
    ],
    radius: args.radius,
    cameras: cameraStatuses,
    stageSummaries,
    responses: setup.filters.map(filter => ({ filter: filter.name, emittedRegions: [] as Region[] })),
    workingRows,
    workingCells: workingRows * setup.width,
  };
}

function summarizeCore(
  field: Field,
  loadedFirst: number,
  coreTop: number,
  coreBottom: number,
): ReturnType<typeof summarize> {
  const offset = coreTop - loadedFirst;
  const rows = coreBottom - coreTop;
  const slice: Field = {
    width: field.width,
    rows,
    values: field.values.subarray(offset * field.width, (offset + rows) * field.width),
    variance: field.variance.subarray(offset * field.width, (offset + rows) * field.width),
    coverage: field.coverage.subarray(offset * field.width, (offset + rows) * field.width),
    available: field.available.subarray(offset * field.width, (offset + rows) * field.width),
    reason: field.reason.subarray(offset * field.width, (offset + rows) * field.width),
    cameras: field.cameras.subarray(offset * field.width, (offset + rows) * field.width),
  };
  return summarize(slice);
}

/** 计算结果指纹，便于分段留存后核对。 */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** 便捷入口：用整卷 Strip（测试对照）驱动，streams 由 arrayStreams 提供。 */
export async function driveStrip(
  setup: Setup,
  strip: Strip,
  windowing: WindowingConfig,
  outputDir?: string,
): Promise<RollRunResult> {
  const { arrayStreams } = await import('./streaming.js');
  const built = arrayStreams(setup, strip);
  return driveRoll({
    setup,
    rollId: strip.id,
    firstTick: strip.firstTick,
    totalRows: strip.rows,
    windowing,
    streams: built.map(item => item.stream),
    truth: strip.truth,
    outputDir,
  });
}

import type { Setup, Strip } from './contract.js';
import type { Camera, SensorRow } from './contract.js';
import { calibrate } from './calibration.js';
import type { CalibratedScan, CorrectedRow } from './calibration.js';
import { projectAxis } from './projection.js';
import type { AxisPlan } from './projection.js';
import { createField, Reason, writeSample } from './field.js';
import type { Field, ViewField } from './field.js';
import { RowBand } from './band.js';
import type { RowStream, StreamedRow } from './rollio.js';

/** 单台相机的滚动配准状态：只保留投影到当前窗口载入行所需的标定行。 */
export class StreamingSensor {
  readonly camera: Camera;
  readonly exposure: number;
  readonly cameraMask: number;
  private readonly rows: CorrectedRow[] = [];
  stats = { input: 0, usable: 0, disabled: 0, hidden: 0, clippedLow: 0, clippedHigh: 0 };
  /** 已从分片读取的最后一条 tick；null 表示尚未开始。 */
  lastReadTick: number | null = null;
  /** 分片是否已经读完。 */
  exhausted = false;
  /** 从分片累计读取的行数（不受 releaseBefore 释放影响）。 */
  ingestedCount = 0;

  constructor(camera: Camera, exposure: number, cameraMask: number) {
    this.camera = camera;
    this.exposure = exposure;
    this.cameraMask = cameraMask;
  }

  /** 与 registerScan 相同的横轴计划（窗口宽度固定，可重复调用）。 */
  horizontalPlan(width: number): AxisPlan {
    const xStarts = this.camera.columns.map((_, i) => this.camera.xOffset + i * this.camera.xPitch);
    return projectAxis(xStarts, this.camera.xPitch, 0, 1, width);
  }

  ingest(streamed: StreamedRow): void {
    const scan: CalibratedScan = calibrate(this.camera, {
      camera: this.camera.id,
      exposure: this.exposure,
      rows: [streamed],
    });
    for (const [key, value] of Object.entries(scan.stats)) {
      this.stats[key as keyof typeof this.stats] += value;
    }
    this.ingestedCount++;
    const row = scan.rows[0];
    let insertAt = this.rows.length;
    while (insertAt > 0 && this.rows[insertAt - 1].start > row.start) insertAt--;
    if (insertAt < this.rows.length && this.rows[insertAt].start === row.start) {
      this.rows[insertAt] = row;
    } else {
      this.rows.splice(insertAt, 0, row);
    }
    this.lastReadTick = streamed.tick;
  }

  get rowCount(): number {
    return this.rows.length;
  }

  /** 释放物理起点严格小于 keepStart 的标定行。 */
  releaseBefore(keepStart: number): void {
    let drop = 0;
    while (drop < this.rows.length && this.rows[drop].start < keepStart) drop++;
    if (drop > 0) this.rows.splice(0, drop);
  }

  /**
   * 构造网格行区间 [firstRow, lastRow) 的纵向投影计划。
   * 与 projection.registerScan 使用完全相同的 projectAxis 几何；
   * 无标定行时给出空桶计划（对应网格上的 Gap）。
   */
  verticalPlan(setup: Setup, firstTick: number, firstRow: number, lastRow: number): AxisPlan {
    const cells = lastRow - firstRow;
    if (this.rows.length === 0) {
      return { buckets: Array.from({ length: cells }, () => []), maximumLoad: 0 };
    }
    return projectAxis(
      this.rows.map(row => row.start),
      setup.stride,
      firstTick + firstRow * setup.stride,
      setup.stride,
      cells,
    );
  }

  /** 直接在给定 RowBand 的行区间上写入该相机的配准场（与 registerScan 同构）。 */
  registerInto(
    band: RowBand,
    setup: Setup,
    firstTick: number,
    firstRow: number,
    lastRow: number,
  ): { maximumVerticalLoad: number } {
    const xPlan = this.horizontalPlan(setup.width);
    const yPlan = this.verticalPlan(setup, firstTick, firstRow, lastRow);
    let maximumVerticalLoad = 0;
    for (let localY = 0; localY < lastRow - firstRow; localY++) {
      const y = firstRow + localY;
      band.ensure(y);
      const sourceRows = yPlan.buckets[localY];
      maximumVerticalLoad = Math.max(maximumVerticalLoad, sourceRows.length);
      for (let x = 0; x < setup.width; x++) {
        const position = band.index(y, x);
        const sourceColumns = xPlan.buckets[x];
        let mass = 0;
        let total = 0;
        let variance = 0;
        let reason = 0;
        for (const cy of sourceRows) {
          const row = this.rows[cy.index];
          for (const cx of sourceColumns) {
            const cause = row.reason[cx.index];
            if (cause) {
              reason |= cause;
              continue;
            }
            const scale = cx.mass * cy.mass;
            mass += scale;
            total += scale * row.values[cx.index];
            variance += scale * scale * row.variance[cx.index];
          }
        }
        if (!mass) {
          band.reason[position] |= reason | Reason.Gap;
          continue;
        }
        writeSample(band, position, total / mass, variance / (mass * mass),
          Math.min(mass, 1), this.cameraMask, band.reason[position] | reason);
      }
    }
    return { maximumVerticalLoad };
  }
}

/**
 * 与 fusion.fuseView 同构，但输入为若干相机 RowBand 的同一行区间，
 * 输出为新分配的有界 Field（仅覆盖窗口载入行）。
 */
function fuseBandView(
  sensors: { band: RowBand; view: Camera['view']; trust: number }[],
  setup: Setup,
  firstRow: number,
  rows: number,
  view: Camera['view'],
): ViewField {
  const width = setup.width;
  const output = createField(width, rows) as ViewField;
  output.view = view;
  const paired = new Uint8Array(width * rows);
  const members = sensors.filter(sensor => sensor.view === view);
  for (let localY = 0; localY < rows; localY++) {
    const y = firstRow + localY;
    for (let x = 0; x < width; x++) {
      const local = localY * width + x;
      let coverage = 0;
      let weight = 0;
      let weighted = 0;
      let variance = 0;
      let reasons = 0;
      let cameraMask = 0;
      let contributing = 0;
      for (const sensor of members) {
        const i = sensor.band.index(y, x);
        reasons |= sensor.band.reason[i];
        if (!sensor.band.available[i]) continue;
        const rawWeight = sensor.trust * sensor.band.coverage[i] / sensor.band.variance[i];
        const w = Math.min(setup.fusion.maximumWeight, rawWeight);
        weight += w;
        weighted += w * sensor.band.values[i];
        variance += w * w * sensor.band.variance[i];
        coverage = Math.max(coverage, sensor.band.coverage[i]);
        cameraMask |= sensor.band.cameras[i];
        contributing++;
      }
      if (coverage + 1e-12 < setup.fusion.minimumCoverage || weight === 0) {
        output.reason[local] = reasons | (weight > 0 ? Reason.Coverage : Reason.Gap);
        output.coverage[local] = coverage;
        continue;
      }
      writeSample(output, local, weighted / weight, variance / (weight * weight),
        coverage, cameraMask, reasons);
      paired[local] = Number(contributing >= 2);
    }
  }
  output.paired = paired;
  return output;
}

function takeField(output: Field, source: Field, i: number, reason: number): void {
  writeSample(output, i, source.values[i], source.variance[i], source.coverage[i],
    source.cameras[i], reason);
}

/** 与 fusion.fuse 的共识段同构，输入为窗口大小的双光路 Field。 */
function fuseConsensus(direct: ViewField, oblique: ViewField, setup: Setup): {
  consensus: Field;
  conflicting: number;
  paired: number;
} {
  const consensus = createField(direct.width, direct.rows);
  let conflicting = 0;
  let paired = 0;
  for (let i = 0; i < consensus.values.length; i++) {
    const first = direct.available[i] === 1;
    const second = oblique.available[i] === 1;
    const reason = direct.reason[i] | oblique.reason[i];
    if (first && second) {
      const delta = direct.values[i] - oblique.values[i];
      if (Math.abs(delta) > setup.fusion.disagreement) {
        consensus.reason[i] = reason | Reason.Disagreement;
        consensus.coverage[i] = Math.max(direct.coverage[i], oblique.coverage[i]);
        consensus.cameras[i] = direct.cameras[i] | oblique.cameras[i];
        conflicting++;
        continue;
      }
      paired++;
      writeSample(consensus, i, 0.5 * (direct.values[i] + oblique.values[i]),
        0.25 * (direct.variance[i] + oblique.variance[i]),
        Math.min(direct.coverage[i], oblique.coverage[i]),
        direct.cameras[i] | oblique.cameras[i], reason);
    } else if (first || second) {
      takeField(consensus, first ? direct : oblique, i, reason);
    } else {
      consensus.reason[i] = reason;
      consensus.coverage[i] = Math.max(direct.coverage[i], oblique.coverage[i]);
    }
  }
  return { consensus, conflicting, paired };
}

export interface FusedBand {
  direct: ViewField;
  oblique: ViewField;
  consensus: Field;
  conflicting: number;
  paired: number;
}

/** 在窗口载入行上执行双光路融合，数学与 fusion.ts 保持一致。 */
export function fuseWindow(
  sensorBands: { band: RowBand; sensor: StreamingSensor }[],
  setup: Setup,
  firstRow: number,
  rows: number,
): FusedBand {
  const members = sensorBands.map(({ band, sensor }) => ({
    band,
    view: sensor.camera.view,
    trust: sensor.camera.trust,
  }));
  const direct = fuseBandView(members, setup, firstRow, rows, 'direct');
  const oblique = fuseBandView(members, setup, firstRow, rows, 'oblique');
  const { consensus, conflicting, paired } = fuseConsensus(direct, oblique, setup);
  return { direct, oblique, consensus, conflicting, paired };
}

/** 顺序拉取一台相机的行流，直到 lastTick 达到目标或分片耗尽。 */
export async function advanceStream(
  sensor: StreamingSensor,
  stream: RowStream,
  targetTick: number,
): Promise<void> {
  while (!sensor.exhausted) {
    if (sensor.lastReadTick !== null && sensor.lastReadTick >= targetTick) break;
    const row = await stream.next();
    if (row === null) {
      sensor.exhausted = true;
      break;
    }
    sensor.ingest(row);
  }
}

/** 测试/对照用：把整卷 SensorRow 包成只允许顺序推进的行流。 */
export class ArrayRowStreamAdapter implements RowStream {
  private cursor = 0;
  readonly camera: Camera;
  readonly exposure: number;
  private readonly rows: StreamedRow[];

  constructor(rows: SensorRow[], sensor: StreamingSensor) {
    this.camera = sensor.camera;
    this.exposure = sensor.exposure;
    this.rows = rows.map(row => {
      const hiddenSet = new Set(row.hidden);
      let hasInvalidPixel = row.hidden.length > 0;
      for (let x = 0; x < sensor.camera.columns.length; x++) {
        const column = sensor.camera.columns[x];
        if (!column.enabled || hiddenSet.has(x) ||
            row.counts[x] <= sensor.camera.floor || row.counts[x] >= sensor.camera.ceiling) {
          hasInvalidPixel = true;
        }
      }
      return { ...row, hasInvalidPixel };
    });
  }

  get lastReadTick(): number | null {
    return this.cursor > 0 ? this.rows[this.cursor - 1].tick : null;
  }

  get exhausted(): boolean {
    return this.cursor >= this.rows.length;
  }

  async next(): Promise<StreamedRow | null> {
    return this.cursor < this.rows.length ? this.rows[this.cursor++] : null;
  }

  close(): void {
    this.cursor = this.rows.length;
  }
}

/** 测试用：为整卷 Strip 的每台相机建立传感器与顺序行流。 */
export function arrayStreams(setup: Setup, strip: Strip): {
  sensor: StreamingSensor;
  stream: ArrayRowStreamAdapter;
}[] {
  return setup.cameras.map((camera, index) => {
    const scan = strip.scans.find(item => item.camera === camera.id);
    const sensor = new StreamingSensor(camera, scan?.exposure ?? 1, 1 << index);
    const stream = new ArrayRowStreamAdapter(scan?.rows ?? [], sensor);
    return { sensor, stream };
  });
}

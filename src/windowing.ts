import type { Setup } from './contract.js';
import { integer, object, strict, InputError } from './contract.js';

/**
 * 单个计算阶段在纵向（行方向）上向两侧延伸的最大网格行半径。
 * 全部来自实际标定与卷积核，不允许通过缩短卷积核来缩小半径。
 */
export interface SupportRadius {
  /**
   * 相机标定行投影到网格时，一条网格行最多向上下各引用多少条相邻网格行
   * 位置上的传感器行。projectAxis 中一条传感器足迹（宽一个 stride）最多
   * 落入起点桶及两侧相邻桶，共 3 个连续网格行，故对称半径为 1。
   */
  registration: number;
  /** 背景拟合只在同一行的横向列之间取对等点，纵向半径为 0。 */
  background: number;
  /** 各响应滤波器纵向卷积核半径，取最大值。 */
  response: number;
  /** 从原始相机行到核心响应行需要保留的总半径。 */
  total: number;
  perFilter: { name: string; radius: number }[];
}

/** 一条传感器行在网格纵向上最多跨越的网格行桶数（含起点桶及两侧相邻桶）。 */
export const maximumRegistrationSpan = 3;

export function deriveRadius(setup: Setup): SupportRadius {
  const registration = (maximumRegistrationSpan - 1) / 2;
  const perFilter = setup.filters.map(filter => ({
    name: filter.name,
    radius: (filter.vertical.length - 1) / 2,
  }));
  const response = perFilter.reduce((max, item) => Math.max(max, item.radius), 0);
  return {
    registration,
    background: 0,
    response,
    total: registration + response,
    perFilter,
  };
}

export interface TickReach {
  camera: string;
  /**
   * 本窗口载入行实际会引用到的传感器 tick 闭区间线索（已含 yOffset 平移）。
   * 尚未读取到该区间末端 ≠ 观测空洞：前者是迟到的边缘数据，后者是相机空缺。
   */
  firstTick: number;
  lastTick: number;
}

export interface WindowPlan {
  index: number;
  /** 核心输出行，左闭右开 [coreTop, coreBottom)。核心行只归属这一个窗口。 */
  core: [number, number];
  /**
   * 实际载入并参与计算的行（含两侧足迹/卷积支撑），左闭右开。
   * 卷首卷尾按已录入范围裁剪，因此可能短于 nominal 窗口。
   */
  loaded: [number, number];
  /** 名义（未裁剪）载入边界，便于核对卷首卷尾少了多少支撑。 */
  nominalLoaded: [number, number];
  /** 本窗口需要读取到的相机 tick 闭区间线索（按每台相机 yOffset 换算）。 */
  tickReach: TickReach[];
  /** 卷首/卷尾因已录入范围不足而缺失的支撑行数（两侧分别计数）。 */
  shortBy: { head: number; tail: number };
}

export interface WindowingConfig {
  /** 核心行高度，必须为正整数；可以小于任何卷积核宽度。 */
  coreHeight: number;
  /** 可选的滚动缓冲容量上限（行数），缺省由核心高度与总支撑半径推导。 */
  bandCapacity?: number;
}

export function readWindowing(input: unknown): WindowingConfig {
  const data = object(input, 'windowing');
  strict(data, 'windowing', ['coreHeight', 'bandCapacity']);
  const coreHeight = integer(data.coreHeight, 'windowing.coreHeight', 1, 1_000_000);
  const bandCapacity = data.bandCapacity === undefined
    ? undefined
    : integer(data.bandCapacity, 'windowing.bandCapacity', coreHeight, 10_000_000);
  return { coreHeight, bandCapacity };
}

/**
 * 与 projection.projectAxis 同构的逆运算：给定网格桶区间 [firstRow, lastRow)，
 * 求哪些物理起点 start = tick + yOffset 的传感器行会把正质量投进这些桶。
 * 桶 i 覆盖 [origin + i*spacing, origin + (i+1)*spacing)；
 * 传感器行覆盖 [start, start + physicalWidth)。两者相交当且仅当
 * start < bucketHigh 且 start + physicalWidth > bucketLow。
 */
export function sensorStartRange(
  firstRow: number,
  lastRow: number,
  origin: number,
  spacing: number,
  physicalWidth: number,
): [number, number] {
  const bucketLow = origin + firstRow * spacing;
  const bucketHigh = origin + lastRow * spacing;
  const startLow = bucketLow - physicalWidth;
  const startHigh = bucketHigh;
  return [startLow, startHigh];
}

function tickReachForWindow(
  setup: Setup,
  firstTick: number,
  loadedFirst: number,
  loadedLast: number,
): TickReach[] {
  return setup.cameras.map(camera => {
    const [startLow, startHigh] = sensorStartRange(
      loadedFirst, loadedLast, firstTick, setup.stride, setup.stride,
    );
    // start = tick + yOffset，且输入 tick 以 stride 为栅格。
    const tickLow = startLow - camera.yOffset;
    const tickHigh = startHigh - camera.yOffset;
    return {
      camera: camera.id,
      firstTick: Math.floor(tickLow / setup.stride) * setup.stride,
      lastTick: Math.ceil(tickHigh / setup.stride) * setup.stride,
    };
  });
}

/**
 * 规划全卷窗口。核心区间首尾相接、互不重叠，每行恰好归一个窗口；
 * 载入区间按总支撑半径外扩，再按 [0, totalRows) 裁剪。
 */
export function planWindows(
  setup: Setup,
  totalRows: number,
  firstTick: number,
  config: WindowingConfig,
): { plan: WindowPlan[]; radius: SupportRadius; bandCapacity: number } {
  if (!Number.isSafeInteger(totalRows) || totalRows <= 0) {
    throw new InputError('roll.rows', '卷长必须为正整数');
  }
  const radius = deriveRadius(setup);
  const plan: WindowPlan[] = [];
  for (let index = 0, top = 0; top < totalRows; index++, top += config.coreHeight) {
    const coreBottom = Math.min(top + config.coreHeight, totalRows);
    const nominalFirst = top - radius.total;
    const nominalLast = coreBottom + radius.total;
    const loadedFirst = Math.max(0, nominalFirst);
    const loadedLast = Math.min(totalRows, nominalLast);
    plan.push({
      index,
      core: [top, coreBottom],
      loaded: [loadedFirst, loadedLast],
      nominalLoaded: [nominalFirst, nominalLast],
      tickReach: tickReachForWindow(setup, firstTick, loadedFirst, loadedLast),
      shortBy: { head: loadedFirst - nominalFirst, tail: nominalLast - loadedLast },
    });
  }
  const needed = Math.min(totalRows, config.coreHeight + 2 * radius.total);
  const bandCapacity = config.bandCapacity ?? needed;
  if (bandCapacity < needed) {
    throw new InputError('windowing.bandCapacity', '缓冲容量不足以容纳一个窗口的全部支撑');
  }
  return { plan, radius, bandCapacity };
}

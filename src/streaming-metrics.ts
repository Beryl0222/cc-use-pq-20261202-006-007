import type { TruthMark } from './contract.js';
import type { Region } from './regions.js';
import { intersection } from './regions.js';
import type { Metrics, MarkResult } from './metrics.js';

interface Candidate {
  region: number;
  overlap: number;
  pixels: number;
}

interface PendingMark {
  mark: TruthMark;
  available: number;
  size: number;
  /** 在原始 truth 列表中的位置，用于最终按原顺序输出。 */
  truthIndex: number;
}

/**
 * 流式真值度量。
 *
 * 与 metrics.measure 的区别是不构造全卷 width×rows 前缀 Field：
 *  - 可用性用“每行可用列位图”的环形缓冲保存，容量只覆盖尚未裁决的真值标记
 *    可能触及的最大行跨度，而不是整卷；
 *  - 当一个真值标记的底部行已经永久离开窗口前沿时，立即记录它的可用性，
 *    之后即可释放对应位图；候选边与增广路径分配在卷尾用最终区域统一计算，
 *    逻辑与整算逐位一致。
 *
 * 常驻内存为 O(span × ceil(width/32))，span 是未决真值标记的最大纵向跨度，
 * 与卷长无关。
 */
export class StreamingMetrics {
  private readonly width: number;
  private readonly wordsPerRow: number;
  private readonly ring: Uint32Array[];
  private readonly ringCapacity: number;
  /** ring 当前可安全寻址的最低绝对行号（更早的行已被环形复写）。 */
  private ringBase = 0;
  private readonly orderedMarks: { mark: TruthMark; truthIndex: number }[];
  private nextMark = 0;
  private readonly pending: PendingMark[] = [];
  private ingestedThrough = -1;
  private readonly coreHeight: number;

  constructor(width: number, filterName: string, truth: TruthMark[], coreHeight = 1) {
    this.width = width;
    this.coreHeight = coreHeight;
    this.wordsPerRow = (width + 31) >> 5;
    const relevant = truth
      .map((mark, truthIndex) => ({ mark, truthIndex }))
      .filter(entry => entry.mark.filter === filterName);
    this.orderedMarks = [...relevant].sort((a, b) => a.mark.y[0] - b.mark.y[0]);
    const maxMarkSpan = relevant.reduce(
      (max, entry) => Math.max(max, entry.mark.y[1] - entry.mark.y[0]), 0);
    // 覆盖最长标记跨度 + 一个窗口核心高度的余量，确保未决标记的行不会被提前复写。
    this.ringCapacity = Math.max(2, maxMarkSpan + coreHeight + 1);
    this.ring = Array.from({ length: this.ringCapacity }, () =>
      new Uint32Array(this.wordsPerRow));
  }

  private slot(row: number): number {
    if (row < this.ringBase) {
      throw new Error('行 ' + row + ' 的位图已被环形缓冲释放');
    }
    // 槽位只按固定容量取模；ringBase 移动不改变既有行的槽位。
    return row % this.ringCapacity;
  }

  /** 用一个窗口响应场的核心行区间 [firstRow, lastRow) 回写可用列位图。 */
  ingest(field: { available: Uint8Array; width: number },
    fieldOffset: number, firstRow: number, lastRow: number): void {
    if (field.width !== this.width) throw new RangeError('场宽度与度量器不一致');
    for (let y = firstRow; y < lastRow; y++) {
      const localY = y - fieldOffset;
      const bits = this.ring[this.slot(y)];
      bits.fill(0);
      for (let x = 0; x < this.width; x++) {
        if (field.available[localY * this.width + x]) {
          bits[x >> 5] |= 1 << (x & 31);
        }
      }
      this.ingestedThrough = y;
    }
    this.processDueMarks();
  }

  private processDueMarks(): void {
    while (
      this.nextMark < this.orderedMarks.length &&
      this.orderedMarks[this.nextMark].mark.y[1] - 1 <= this.ingestedThrough
    ) {
      const { mark, truthIndex } = this.orderedMarks[this.nextMark];
      const [left, right] = mark.x;
      const [top, bottom] = mark.y;
      const size = (right - left) * (bottom - top);
      // 必须在推进 ringBase 之前读取该标记矩形内的位图。
      const available = this.markAvailable(mark);
      this.pending.push({ mark, available, size, truthIndex });
      this.nextMark++;
      // 只释放到当前标记底部：更早的行再无任何未决标记需要。
      const safeBase = this.nextMark < this.orderedMarks.length
        ? Math.min(bottom, this.orderedMarks[this.nextMark].mark.y[0])
        : bottom;
      if (safeBase > this.ringBase) this.ringBase = safeBase;
    }
  }

  private markAvailable(mark: TruthMark): number {
    const [left, right] = mark.x;
    const [top, bottom] = mark.y;
    let available = 0;
    for (let y = top; y < bottom; y++) {
      const bits = this.ring[this.slot(y)];
      for (let x = left; x < right; x++) {
        if (bits[x >> 5] & (1 << (x & 31))) available++;
      }
    }
    return available;
  }

  private inspectMark(pending: PendingMark, regions: Region[]): {
    mark: TruthMark;
    edges: Candidate[];
    available: number;
    size: number;
  } {
    const { mark, available, size } = pending;
    const edges: Candidate[] = [];
    if (available >= Math.ceil(size / 2)) {
      for (const [index, region] of regions.entries()) {
        const pixels = intersection(region, mark);
        if (pixels === 0) continue;
        const overlap = pixels / (size + region.pixels - pixels);
        if (overlap + 1e-12 >= mark.minimumOverlap) {
          edges.push({ region: index, overlap, pixels });
        }
      }
    }
    edges.sort((a, b) => b.overlap - a.overlap || b.pixels - b.pixels || a.region - b.region);
    return { mark, edges, available, size };
  }

  private allocate(marks: { edges: Candidate[] }[], regionCount: number) {
    const chosen: (Candidate | undefined)[] = Array(marks.length);
    const assigned = new Int32Array(regionCount).fill(-1);
    for (let root = 0; root < marks.length; root++) {
      const queue = [root];
      const predecessor = new Map<number, { from: number; edge: Candidate }>();
      const visitedMarks = new Set([root]);
      const visitedRegions = new Set<number>();
      let terminal: { from: number; edge: Candidate } | undefined;
      for (let head = 0; head < queue.length && !terminal; head++) {
        const from = queue[head];
        for (const edge of marks[from].edges) {
          if (visitedRegions.has(edge.region)) continue;
          visitedRegions.add(edge.region);
          const next = assigned[edge.region];
          if (next < 0) {
            terminal = { from, edge };
            break;
          }
          if (!visitedMarks.has(next)) {
            visitedMarks.add(next);
            predecessor.set(next, { from, edge });
            queue.push(next);
          }
        }
      }
      while (terminal) {
        const { from, edge } = terminal;
        chosen[from] = edge;
        assigned[edge.region] = from;
        terminal = predecessor.get(from);
      }
    }
    return { chosen, assigned };
  }

  measure(regions: Region[]): Metrics {
    // 正常情况下所有标记在 ingest 阶段已记录可用性；此处只兜底极端空输入。
    while (this.nextMark < this.orderedMarks.length) {
      const entry = this.orderedMarks[this.nextMark++];
      const [left, right] = entry.mark.x;
      const [top, bottom] = entry.mark.y;
      const size = (right - left) * (bottom - top);
      this.pending.push({ mark: entry.mark, available: 0, size, truthIndex: entry.truthIndex });
    }
    const ordered = [...this.pending].sort((a, b) => a.truthIndex - b.truthIndex);
    const candidates = ordered.map(pending => this.inspectMark(pending, regions));
    const { chosen, assigned } = this.allocate(candidates, regions.length);
    let matched = 0;
    let missed = 0;
    let unobservable = 0;
    const results: MarkResult[] = candidates.map(({ mark, available, size }, i): MarkResult => {
      const edge = chosen[i];
      let status: MarkResult['status'];
      if (edge) {
        matched++;
        status = 'matched';
      } else if (available >= Math.ceil(size / 2)) {
        missed++;
        status = 'missed';
      } else {
        unobservable++;
        status = 'unobservable';
      }
      return {
        mark: mark.id,
        status,
        region: edge ? regions[edge.region].id : null,
        overlap: edge?.overlap ?? null,
        availablePixels: available,
        totalPixels: size,
      };
    });
    const observable = matched + missed;
    return {
      annotated: candidates.length,
      observable,
      matched,
      missed,
      unobservable,
      unmatchedRegions: regions.filter((_, i) => assigned[i] < 0).map(region => region.id),
      recall: observable === 0 ? null : matched / observable,
      marks: results,
    };
  }
}

import type { Filter } from './contract.js';
import type { Region, Span } from './regions.js';

/**
 * 跨窗增量区域标签器（有界工作集，行段算法）。
 *
 * 关键语义：一个连通体是否成立（是否含强种子、是否达到 minimumPixels）
 * 只能在它再也接不到未来像素时裁决。一条很早出现的弱区可能很长，
 * 强种子在后面的窗口才出现，因此绝不能在弱像素所在窗口提前否决。
 *
 * 算法：
 *  - 每行先把弱像素归并成连续行段（run），每个根每行至多新增一个 span，
 *    追加为 O(1)，避免逐像素并查集导致的 O(N²) span 重建；
 *  - 行段与其上一行触达的若干根合并（四邻接），仅在两个都有历史的根
 *    真正汇合时才做一次有序 spans 归并（总量近线性）；
 *  - 每行结算后压实：只保留当前行触达的活根（≤ width 个），封口根快照为
 *    紧凑 SealedRecord 后释放，活根数与卷长无关；
 *  - 强种子/minimumPixels 判定延迟到卷尾，只对紧凑快照执行，裁决与窗宽无关，
 *    区域不会在窗口边缘被切开。
 *  - spans 与连通体长度成正比，属于稀疏输出而非稠密中间场。
 */
interface PartialComponent {
  lastRow: number;
  pixels: number;
  strong: number;
  support: number;
  cameraMask: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  top: number;
  topScore: number;
  sumX: number;
  sumY: number;
  spans: Span[];
}

interface SealedRecord {
  component: PartialComponent;
  sealRow: number;
  first: number;
}

interface Run {
  start: number;
  end: number;
  pixels: number;
  strong: number;
  support: number;
  cameraMask: number;
  /** 该行段内最高标准化分及其全局下标。 */
  topScore: number;
  top: number;
  sumX: number;
}

export class StreamingRegionLabeler {
  private roots: PartialComponent[] = [];
  private parent: number[] = [];
  private previousRow: Int32Array;
  private readonly width: number;
  private readonly filter: Filter;
  private readonly sealed: SealedRecord[] = [];
  readonly regions: Region[] = [];
  private readonly regionSettleRows: number[] = [];
  private settledThrough = -1;
  private finished = false;

  constructor(width: number, filter: Filter) {
    this.width = width;
    this.filter = filter;
    this.previousRow = new Int32Array(width).fill(-1);
  }

  private find(id: number): number {
    let root = id;
    while (this.parent[root] !== root) root = this.parent[root];
    let current = id;
    while (this.parent[current] !== current) {
      const next = this.parent[current];
      this.parent[current] = root;
      current = next;
    }
    return root;
  }

  private merge(keep: number, drop: number): number {
    const into = this.roots[keep];
    const other = this.roots[drop];
    into.lastRow = Math.max(into.lastRow, other.lastRow);
    into.pixels += other.pixels;
    into.strong += other.strong;
    into.support += other.support;
    into.cameraMask |= other.cameraMask;
    into.x0 = Math.min(into.x0, other.x0);
    into.x1 = Math.max(into.x1, other.x1);
    into.y0 = Math.min(into.y0, other.y0);
    into.y1 = Math.max(into.y1, other.y1);
    into.sumX += other.sumX;
    into.sumY += other.sumY;
    if (other.topScore > into.topScore ||
        (other.topScore === into.topScore && other.top < into.top)) {
      into.top = other.top;
      into.topScore = other.topScore;
    }
    into.spans = mergeSpans(into.spans, other.spans);
    this.parent[drop] = keep;
    return keep;
  }

  private union(a: number, b: number): number {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return ra;
    return ra < rb ? this.merge(ra, rb) : this.merge(rb, ra);
  }

  private newComponent(run: Run, y: number): number {
    const id = this.roots.length;
    this.roots.push({
      lastRow: y,
      pixels: run.pixels,
      strong: run.strong,
      support: run.support,
      cameraMask: run.cameraMask,
      x0: run.start, x1: run.end, y0: y, y1: y + 1,
      top: run.top, topScore: run.topScore,
      sumX: run.sumX, sumY: run.pixels * (y + 0.5),
      spans: [{ row: y, start: run.start, end: run.end }],
    });
    this.parent.push(id);
    return id;
  }

  /** 把当前行的弱像素归并成连续行段。 */
  private collectRuns(field: {
    available: Uint8Array;
    coverage: Float64Array;
    cameras: Uint16Array;
  }, standardized: Float64Array, localY: number, y: number): Run[] {
    const runs: Run[] = [];
    let start = -1;
    const close = (end: number) => {
      let pixels = 0;
      let strong = 0;
      let support = 0;
      let cameraMask = 0;
      let topScore = -Infinity;
      let top = -1;
      let sumX = 0;
      for (let x = start; x < end; x++) {
        const local = localY * this.width + x;
        const score = standardized[local];
        pixels++;
        if (score >= this.filter.strong) strong++;
        support += field.coverage[local];
        cameraMask |= field.cameras[local];
        if (score > topScore || (score === topScore && y * this.width + x < top)) {
          topScore = score;
          top = y * this.width + x;
        }
        sumX += x + 0.5;
      }
      runs.push({ start, end, pixels, strong, support, cameraMask, topScore, top, sumX });
    };
    for (let x = 0; x < this.width; x++) {
      const local = localY * this.width + x;
      const weak = field.available[local] && standardized[local] >= this.filter.weak;
      if (weak && start < 0) start = x;
      if (!weak && start >= 0) {
        close(x);
        start = -1;
      }
    }
    if (start >= 0) close(this.width);
    return runs;
  }

  ingest(field: {
    width: number;
    available: Uint8Array;
    coverage: Float64Array;
    cameras: Uint16Array;
  }, standardized: Float64Array, fieldOffset: number, firstRow: number, lastRow: number): void {
    if (this.finished) throw new Error('标签器已在卷尾裁决，不能再结算');
    if (field.width !== this.width) throw new RangeError('响应场宽度与标签器不一致');
    for (let y = firstRow; y < lastRow; y++) {
      if (y !== this.settledThrough + 1) {
        throw new RangeError('结算行必须连续递增，不能跳过或重放');
      }
      const localY = y - fieldOffset;
      const currentRow = new Int32Array(this.width).fill(-1);
      for (const run of this.collectRuns(field, standardized, localY, y)) {
        // 行段先成为一个新根（其像素在 newComponent 中计入一次），
        // 再与上一行触达的所有不同根合并；merge 会把新根统计并入存活根，
        // 因此每个行段像素在整条合并链中恰好计数一次。
        let root = this.newComponent(run, y);
        const above = new Set<number>();
        for (let x = run.start; x < run.end; x++) {
          if (this.previousRow[x] >= 0) above.add(this.find(this.previousRow[x]));
        }
        for (const prior of above) root = this.union(root, prior);
        for (let x = run.start; x < run.end; x++) currentRow[x] = root;
      }
      this.settledThrough = y;
      this.sealAndCompact(currentRow, y);
      this.previousRow = currentRow;
    }
  }

  private sealAndCompact(currentRow: Int32Array, settleRow: number): void {
    const liveRoots = new Set<number>();
    for (let x = 0; x < this.width; x++) {
      if (currentRow[x] >= 0) liveRoots.add(this.find(currentRow[x]));
    }
    for (const [id, component] of this.roots.entries()) {
      if (this.parent[id] === id && !liveRoots.has(id)) {
        const firstSpan = component.spans[0];
        this.sealed.push({
          component,
          sealRow: settleRow,
          first: firstSpan.row * this.width + firstSpan.start,
        });
      }
    }
    const remap = new Map<number, number>();
    const newRoots: PartialComponent[] = [];
    const newParent: number[] = [];
    for (const oldId of [...liveRoots].sort((a, b) => a - b)) {
      remap.set(oldId, newRoots.length);
      newRoots.push(this.roots[oldId]);
      newParent.push(newRoots.length - 1);
    }
    this.roots = newRoots;
    this.parent = newParent;
    for (let x = 0; x < this.width; x++) {
      if (currentRow[x] >= 0) currentRow[x] = remap.get(currentRow[x])!;
    }
  }

  finish(): Region[] {
    if (this.finished) return this.regions;
    this.finished = true;
    for (const [id, component] of this.roots.entries()) {
      if (this.parent[id] === id) {
        const firstSpan = component.spans[0];
        this.sealed.push({
          component,
          sealRow: this.settledThrough + 1,
          first: firstSpan.row * this.width + firstSpan.start,
        });
      }
    }
    this.roots = [];
    this.parent = [];
    this.sealed.sort((a, b) => a.first - b.first);
    for (const record of this.sealed) {
      const c = record.component;
      if (c.strong === 0 || c.pixels < this.filter.minimumPixels) continue;
      this.regions.push({
        id: this.filter.name + '-' + record.first,
        filter: this.filter.name,
        bounds: { x: [c.x0, c.x1], y: [c.y0, c.y1] },
        pixels: c.pixels,
        strongPixels: c.strong,
        cameraMask: c.cameraMask,
        peak: { x: c.top % this.width, y: Math.floor(c.top / this.width), score: c.topScore },
        center: { x: c.sumX / c.pixels, y: c.sumY / c.pixels },
        meanSupport: c.support / c.pixels,
        spans: c.spans.map(span => ({ ...span })),
      });
      this.regionSettleRows.push(record.sealRow);
    }
    return this.regions;
  }

  windowIndexByRegion(windowCores: [number, number][]): number[] {
    return this.regionSettleRows.map(sealRow => {
      const index = windowCores.findIndex(([top, bottom]) => sealRow >= top && sealRow < bottom);
      if (index < 0) throw new Error('封口行 ' + sealRow + ' 找不到归属窗口');
      return index;
    });
  }
}

/** 归并两个各自有序的 spans；同行且首尾相接时融合为同一行段。 */
function mergeSpans(left: Span[], right: Span[]): Span[] {
  const merged: Span[] = [];
  let i = 0;
  let j = 0;
  const push = (span: Span) => {
    const previous = merged.at(-1);
    if (previous && previous.row === span.row && previous.end === span.start) {
      previous.end = span.end;
    } else {
      merged.push({ ...span });
    }
  };
  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];
    if (a.row < b.row || (a.row === b.row && a.start <= b.start)) {
      push(a); i++;
    } else {
      push(b); j++;
    }
  }
  while (i < left.length) push(left[i++]);
  while (j < right.length) push(right[j++]);
  return merged;
}

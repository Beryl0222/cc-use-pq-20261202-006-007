import type { Field } from './field.js';

/**
 * 只保留连续网格行的滚动缓冲。坐标一律使用全卷的绝对行号，
 * 模块本身不分配全卷大小的数组，稠密数组长度仅为 width × capacity。
 */
export class RowBand {
  readonly width: number;
  readonly capacity: number;
  /** 缓冲内最低绝对行号；缓冲为空时等于已追加的下一个行号。 */
  base = 0;
  readonly values: Float64Array;
  readonly variance: Float64Array;
  readonly coverage: Float64Array;
  readonly available: Uint8Array;
  readonly reason: Uint16Array;
  readonly cameras: Uint16Array;

  constructor(width: number, capacity: number, firstRow = 0) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError('滚动缓冲容量必须为正整数');
    }
    this.width = width;
    this.capacity = capacity;
    this.base = firstRow;
    const length = width * capacity;
    this.values = new Float64Array(length);
    this.variance = new Float64Array(length);
    this.coverage = new Float64Array(length);
    this.available = new Uint8Array(length);
    this.reason = new Uint16Array(length);
    this.cameras = new Uint16Array(length);
  }

  get length(): number {
    return this._length;
  }

  private _length = 0;

  get endRow(): number {
    return this.base + this._length;
  }

  has(row: number): boolean {
    return row >= this.base && row < this.base + this._length;
  }

  private offset(row: number): number {
    if (!this.has(row)) throw new RangeError('网格行 ' + row + ' 不在滚动缓冲内');
    return (row - this.base) * this.width;
  }

  /** 追加一个初始为空（全部缺测）的行，返回其绝对行号。 */
  appendRow(): number {
    if (this._length === this.capacity) this.release(1);
    const row = this.base + this._length;
    this._length++;
    const start = this.offset(row);
    this.values.fill(0, start, start + this.width);
    this.variance.fill(0, start, start + this.width);
    this.coverage.fill(0, start, start + this.width);
    this.available.fill(0, start, start + this.width);
    this.reason.fill(0, start, start + this.width);
    this.cameras.fill(0, start, start + this.width);
    return row;
  }

  /** 保证给定行可写，必要时在尾部补空行；不允许回写已释放的行。 */
  ensure(row: number): void {
    if (row < this.base) throw new RangeError('网格行 ' + row + ' 已被释放，不能回写');
    while (this.endRow <= row) this.appendRow();
  }

  release(count: number): void {
    const drop = Math.min(count, this._length);
    if (drop === 0) return;
    const cells = drop * this.width;
    this.values.copyWithin(0, cells);
    this.variance.copyWithin(0, cells);
    this.coverage.copyWithin(0, cells);
    this.available.copyWithin(0, cells);
    this.reason.copyWithin(0, cells);
    this.cameras.copyWithin(0, cells);
    const tail = this.capacity * this.width - cells;
    this.values.fill(0, tail);
    this.variance.fill(0, tail);
    this.coverage.fill(0, tail);
    this.available.fill(0, tail);
    this.reason.fill(0, tail);
    this.cameras.fill(0, tail);
    this.base += drop;
    this._length -= drop;
  }

  /** 释放严格位于 keepRow 之前的所有行。 */
  retainFrom(keepRow: number): void {
    if (keepRow > this.base) this.release(keepRow - this.base);
  }

  index(row: number, x: number): number {
    return this.offset(row) + x;
  }

  /** 导出一段连续行成为与整算同构的 Field（调用方拥有返回值）。 */
  toField(firstRow: number, rows: number): Field {
    if (firstRow < this.base || firstRow + rows > this.base + this._length) {
      throw new RangeError('导出区间超出滚动缓冲');
    }
    const field: Field = {
      width: this.width,
      rows,
      values: this.values.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
      variance: this.variance.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
      coverage: this.coverage.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
      available: this.available.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
      reason: this.reason.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
      cameras: this.cameras.slice((firstRow - this.base) * this.width,
        (firstRow - this.base + rows) * this.width),
    };
    return field;
  }
}

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Camera, Setup, SensorRow } from './contract.js';
import { InputError, integer, object, strict, identifier } from './contract.js';

/** 长卷允许的最大网格行数。流式分窗下不再受整算 maxRows=512 的内存约束。 */
export const maxRollRows = 100_000_000;

/**
 * 长卷清单。原始扫描不进入单个 JSON，而是每台相机一个 JSONL 分片，
 * 每行一条 {tick, counts, hidden}，按 tick 升序，可顺序流式读取。
 */
export interface RollManifest {
  id: string;
  setup: string;
  firstTick: number;
  rows: number;
  cameras: { camera: string; file: string; exposure: number; rows: number }[];
}

export function readRollManifest(input: unknown, setup: Setup): RollManifest {
  const data = object(input, 'roll');
  strict(data, 'roll', ['id', 'setup', 'firstTick', 'rows', 'cameras']);
  if (data.setup !== setup.id) {
    throw new InputError('roll.setup', '长卷与标定不匹配');
  }
  const id = identifier(data.id, 'roll.id');
  const rows = integer(data.rows, 'roll.rows', 1, maxRollRows);
  const firstTick = integer(data.firstTick, 'roll.firstTick', -1_000_000_000_000, 1_000_000_000_000);
  const known = new Set(setup.cameras.map(camera => camera.id));
  const seen = new Set<string>();
  const cameras = (data.cameras as unknown[]).map((raw, index) => {
    const field = 'roll.cameras[' + index + ']';
    const entry = object(raw, field);
    strict(entry, field, ['camera', 'file', 'exposure', 'rows']);
    const camera = identifier(entry.camera, field + '.camera');
    if (!known.has(camera)) throw new InputError(field + '.camera', '相机没有标定');
    if (seen.has(camera)) throw new InputError(field + '.camera', '相机分片重复');
    seen.add(camera);
    if (typeof entry.file !== 'string' || entry.file.length === 0 || entry.file.length > 4096) {
      throw new InputError(field + '.file', '分片路径无效');
    }
    const exposure = Number(entry.exposure);
    if (!Number.isFinite(exposure) || exposure < 0.01 || exposure > 100) {
      throw new InputError(field + '.exposure', '曝光参数超出范围');
    }
    const rowCount = integer(entry.rows, field + '.rows', 0, 1_000_000_000);
    return { camera, file: entry.file, exposure, rows: rowCount };
  });
  if (cameras.length === 0) throw new InputError('roll.cameras', '至少需要一个相机分片');
  return { id, setup: setup.id, firstTick, rows, cameras };
}

export interface StreamedRow extends SensorRow {
  /** 该行是否被相机记录但至少一个像素未达有效支持（标定 reason 非零）。 */
  hasInvalidPixel: boolean;
}

export interface RowStream {
  readonly camera: Camera;
  readonly exposure: number;
  /** 已经从分片中读取并返回的最后一条 tick；尚未开始读取为 null。 */
  readonly lastReadTick: number | null;
  /** 读取游标之后是否还可能出现数据（false 表示分片已读完）。 */
  readonly exhausted: boolean;
  /** 读取下一条；分片结束返回 null。 */
  next(): Promise<StreamedRow | null>;
  close(): void;
}

function parseSensorRow(line: string, lineNumber: number, camera: Camera): StreamedRow {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    throw new InputError(camera.id + ' 分片第 ' + lineNumber + ' 行', '不是合法 JSON');
  }
  const data = object(raw, 'row');
  strict(data, 'row', ['tick', 'counts', 'hidden']);
  const width = camera.columns.length;
  const tick = integer(data.tick, 'row.tick', -1_000_000_000_000, 1_000_000_000_000);
  if (!Array.isArray(data.counts) || data.counts.length !== width) {
    throw new InputError('row.counts', '计数宽度须与标定列数一致');
  }
  const counts = data.counts.map((value, x) =>
    integer(value, 'row.counts[' + x + ']', 0, 65535));
  const hidden = Array.isArray(data.hidden)
    ? [...new Set(data.hidden.map((value, x) =>
      integer(value, 'row.hidden[' + x + ']', 0, width - 1)))].sort((a, b) => a - b)
    : [];
  let hasInvalidPixel = hidden.length > 0;
  for (let x = 0; x < width; x++) {
    const column = camera.columns[x];
    if (!column.enabled || counts[x] <= camera.floor || counts[x] >= camera.ceiling) {
      hasInvalidPixel = true;
    }
  }
  return { tick, counts, hidden, hasInvalidPixel };
}

/** 基于本地 JSONL 分片的顺序行流，调用方只能按 tick 升序拿到数据。 */
export class JsonlRowStream implements RowStream {
  private readonly lines: AsyncIterable<string>;
  private readonly iterator: AsyncIterator<string>;
  private last: StreamedRow | null = null;
  private previousTick: number | null = null;
  private lineNumber = 0;
  private done = false;
  private closed = false;

  readonly camera: Camera;
  readonly exposure: number;

  constructor(path: string, camera: Camera, exposure: number) {
    this.camera = camera;
    this.exposure = exposure;
    const reader = createReadStream(path, { encoding: 'utf-8' });
    reader.on('error', error => {
      throw new InputError(camera.id + ' 分片', '无法读取：' + error.message);
    });
    this.lines = createInterface({ input: reader, crlfDelay: Infinity });
    this.iterator = this.lines[Symbol.asyncIterator]();
  }

  get lastReadTick(): number | null {
    return this.last?.tick ?? null;
  }

  get exhausted(): boolean {
    return this.done;
  }

  async next(): Promise<StreamedRow | null> {
    if (this.closed) throw new InputError(this.camera.id, '行流已关闭');
    const step = await this.iterator.next();
    if (step.done) {
      this.done = true;
      return null;
    }
    this.lineNumber++;
    const line = step.value.trim();
    if (!line) return this.next();
    const row = parseSensorRow(line, this.lineNumber, this.camera);
    if (this.previousTick !== null && row.tick <= this.previousTick) {
      throw new InputError(this.camera.id + ' 分片第 ' + this.lineNumber + ' 行',
        'tick 必须严格递增');
    }
    this.previousTick = row.tick;
    this.last = row;
    return row;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.iterator.return?.().catch(() => undefined);
  }
}

/** 便于测试与整算对照的内存行流：同样只允许顺序推进。 */
export class ArrayRowStream implements RowStream {
  private cursor = 0;
  readonly camera: Camera;
  readonly exposure: number;

  constructor(rows: SensorRow[], camera: Camera, exposure: number) {
    let previous: number | null = null;
    this.rows = rows.map(row => {
      if (previous !== null && row.tick <= previous) {
        throw new InputError(camera.id, '内存行流的 tick 必须严格递增');
      }
      previous = row.tick;
      const hiddenSet = new Set(row.hidden);
      let hasInvalidPixel = row.hidden.length > 0;
      for (let x = 0; x < camera.columns.length; x++) {
        const column = camera.columns[x];
        if (!column.enabled || hiddenSet.has(x) ||
            row.counts[x] <= camera.floor || row.counts[x] >= camera.ceiling) {
          hasInvalidPixel = true;
        }
      }
      return { ...row, hasInvalidPixel };
    });
    this.camera = camera;
    this.exposure = exposure;
  }

  private readonly rows: StreamedRow[];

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

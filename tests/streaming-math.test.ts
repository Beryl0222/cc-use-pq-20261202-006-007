import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from '../src/inspect.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { driveRoll, driveStrip } from '../src/roll-driver.js';
import { RowBand } from '../src/band.js';
import { StreamingSensor, advanceStream, fuseWindow } from '../src/streaming.js';
import { residual } from '../src/background.js';
import { response } from '../src/response.js';
import { configuration, material } from './fixtures.js';
import type { Field } from '../src/field.js';

function expectCloseFields(actual: Field, expected: Field, label: string): void {
  assert.equal(actual.width, expected.width);
  assert.equal(actual.rows, expected.rows);
  for (let i = 0; i < expected.values.length; i++) {
    assert.equal(actual.available[i], expected.available[i], label + ' available@' + i);
    assert.equal(actual.reason[i], expected.reason[i], label + ' reason@' + i);
    assert.equal(actual.cameras[i], expected.cameras[i], label + ' cameras@' + i);
    if (expected.available[i]) {
      assert.ok(Math.abs(actual.values[i] - expected.values[i]) < 1e-12,
        label + ' values@' + i + ' ' + actual.values[i] + ' != ' + expected.values[i]);
      assert.ok(Math.abs(actual.variance[i] - expected.variance[i]) < 1e-12,
        label + ' variance@' + i);
      assert.ok(Math.abs(actual.coverage[i] - expected.coverage[i]) < 1e-12,
        label + ' coverage@' + i);
    }
  }
}

test('streaming registration, fusion, residual and response are cell-identical to in-memory', async () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const whole = inspect(setup, strip);

  // 单窗覆盖全卷时，流式各阶段场必须与整算逐单元相同。
  const run = await driveStrip(setup, strip, { coreHeight: strip.rows });
  // 通过窗口内部阶段无法直接取到场，这里用底层算子复算单窗链路做对照。
  const sensors = setup.cameras.map((camera, index) => {
    const scan = strip.scans.find(item => item.camera === camera.id)!;
    const sensor = new StreamingSensor(camera, scan.exposure, 1 << index);
    return { sensor, scan };
  });
  const bands = setup.cameras.map(() => new RowBand(setup.width, strip.rows));
  for (const [index, { sensor, scan }] of sensors.entries()) {
    for (const row of scan.rows) {
      const stream = {
        camera: sensor.camera, exposure: scan.exposure,
        exhausted: false, lastReadTick: null,
        async next() { return null; }, close() {},
      };
      void stream;
      sensor.ingest({ ...row, hasInvalidPixel: false });
    }
    sensor.registerInto(bands[index], setup, strip.firstTick, 0, strip.rows);
    const expected = whole.stages.get('camera:' + sensor.camera.id)!.field;
    expectCloseFields(bands[index].toField(0, strip.rows), expected, 'register ' + sensor.camera.id);
  }

  const active = bands.map((band, index) => ({ band, sensor: sensors[index].sensor }));
  const fused = fuseWindow(active, setup, 0, strip.rows);
  expectCloseFields(fused.consensus, whole.stages.get('consensus')!.field, 'consensus');
  expectCloseFields(fused.direct, whole.stages.get('direct')!.field, 'direct');
  expectCloseFields(fused.oblique, whole.stages.get('oblique')!.field, 'oblique');

  const difference = residual(fused.consensus, setup.background);
  expectCloseFields(difference.value, whole.stages.get('residual')!.field, 'residual');

  for (const filter of setup.filters) {
    const result = response(difference.value, filter);
    const expectedStage = whole.stages.get('response:' + filter.name)!;
    expectCloseFields(result.field, expectedStage.field, 'response ' + filter.name);
  }
  void run;
});

test('advanceStream pulls only up to the required tick and flags exhaustion exactly once', async () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const camera = setup.cameras[0];
  const scan = strip.scans[0];
  const sensor = new StreamingSensor(camera, scan.exposure, 1);
  let cursor = 0;
  const stream = {
    camera, exposure: scan.exposure,
    get exhausted() { return cursor >= scan.rows.length; },
    get lastReadTick() { return cursor > 0 ? scan.rows[cursor - 1].tick : null; },
    async next() {
      if (cursor >= scan.rows.length) return null;
      const row = scan.rows[cursor++];
      return { ...row, hasInvalidPixel: false };
    },
    close() {},
  };
  const target = scan.rows[3].tick;
  await advanceStream(sensor, stream, target);
  assert.equal(sensor.lastReadTick, target);
  assert.equal(sensor.rowCount, 4);
  assert.equal(sensor.exhausted, false);
  await advanceStream(sensor, stream, scan.rows[scan.rows.length - 1].tick + 1000);
  assert.equal(sensor.exhausted, true);
  assert.equal(sensor.rowCount, scan.rows.length);
});

test('segmented output files are written per window and summary is coherent', async () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const root = mkdtempSync(join(tmpdir(), 'film-roll-'));
  try {
    const run = await driveStrip(setup, strip, { coreHeight: 3 }, root);
    const files = run.windows.map(w =>
      join(root, `window-${String(w.index).padStart(3, '0')}.json`));
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'));
      assert.ok(Array.isArray(parsed.cameras));
      assert.ok(parsed.workingCells > 0);
    }
    const summary = JSON.parse(readFileSync(join(root, 'roll-summary.json'), 'utf-8')) as {
      windowCount: number;
      regionsByFilter: Record<string, { id: string }[]>;
    };
    assert.equal(summary.windowCount, run.windows.length);
    const summaryIds = Object.values(summary.regionsByFilter).flat().map(r => r.id).sort();
    const runIds = Object.values(run.regionsByFilter).flat().map(r => r.id).sort();
    assert.deepEqual(summaryIds, runIds);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing camera is represented as gap, not as not-yet-read, through driveRoll', async () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const { arrayStreams } = await import('../src/streaming.js');
  const built = arrayStreams(setup, strip);
  // 第二台相机整卷缺席 -> null 流。
  const streams = built.map((item, index) => index === 1 ? null : item.stream);
  const run = await driveRoll({
    setup,
    rollId: strip.id,
    firstTick: strip.firstTick,
    totalRows: strip.rows,
    windowing: { coreHeight: 4 },
    streams,
    truth: strip.truth,
  });
  for (const window of run.windows) {
    const oblique = window.cameras.find(c => c.camera === 'Oblique')!;
    assert.equal(oblique.exhausted, true);
    assert.equal(oblique.satisfied, true);
    assert.equal(oblique.lastReadTick, null);
  }
});

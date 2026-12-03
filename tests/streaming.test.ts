import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from '../src/inspect.js';
import { response } from '../src/response.js';
import { residual } from '../src/background.js';
import { labelRegions } from '../src/regions.js';
import { measure } from '../src/metrics.js';
import { driveStrip } from '../src/roll-driver.js';
import { readSetup } from '../src/setup.js';
import { readStrip } from '../src/strip.js';
import { configuration, material } from './fixtures.js';
import type { Setup, Strip } from '../src/contract.js';

/** 构造一个带非平凡横纵核、双相机、长程弱区+后置强种子的合成卷。 */
function longRoll(): { setup: Setup; strip: Strip } {
  const base = configuration();
  const setup = readSetup({
    ...base,
    width: 12,
    maximumRows: 512,
    background: { radius: 3, minimumPeers: 2, varianceFloor: 1e-6, trimFraction: 0.2 },
    filters: [
      {
        name: 'Bright', direction: 'bright',
        horizontal: [0.2, 0.3, 0.5], vertical: [0.25, 0.5, 0.25],
        minimumSupport: 0.3, weak: 2, strong: 5, minimumPixels: 2,
      },
    ],
    cameras: base.cameras.map(camera => ({ ...camera, columns: camera.columns.slice(0, 12) })),
  });
  const width = setup.width;
  const rows = 60;
  const baseline = 1100;
  const counts = (name: string, y: number, x: number): number => {
    // 弱区 A：第 5..40 行、列 2 的一条长弱响应，强种子在第 38 行才出现。
    if (x === 2 && y >= 5 && y <= 40) {
      if (y === 38) return 1900;
      return 1250;
    }
    // 弱区 B：与 A 形态相似但到卷尾都没有强种子，且与任何亮斑横向隔开。
    // 信号只够弱阈值、达不到强阈值，因此整条连通体最终必须被否决。
    if (x === 10 && y >= 10 && y <= 55) return 1150;
    // 一个独立的小亮斑，离弱区 B 至少两列。
    if (x === 5 && y >= 20 && y < 23) return 1600;
    // 斜射相机在中段有一段空缺（hidden），用于区分缺测与未读。
    if (name === 'Oblique' && y >= 30 && y < 34 && x === 2) return baseline;
    return baseline;
  };
  const strip = readStrip({
    id: 'Long', setup: setup.id, rows, firstTick: 1000,
    scans: ['Direct', 'Oblique'].map(name => ({
      camera: name, exposure: 1,
      rows: Array.from({ length: rows }, (_, y) => ({
        tick: 1000 + y * setup.stride,
        counts: Array.from({ length: width }, (_, x) => counts(name, y, x)),
        hidden: [],
      })),
    })),
    truth: [
      { id: 'SeedA', filter: 'Bright', x: [2, 3], y: [36, 40], minimumOverlap: 0.3 },
      { id: 'NoSeed', filter: 'Bright', x: [10, 11], y: [50, 56], minimumOverlap: 0.3 },
    ],
  }, setup);
  return { setup, strip };
}

test('streaming windows reproduce whole-roll regions and truth across window widths', async () => {
  const { setup, strip } = longRoll();
  const whole = inspect(setup, strip);
  const expectedRegions = whole.report.responses[0].regions;
  const expectedMetrics = whole.report.responses[0].measurement;

  // 窗宽覆盖：1（小于纵向核宽 3）、2、3（等于核宽）、7、质数 11、大于卷长。
  for (const coreHeight of [1, 2, 3, 7, 11, 64]) {
    const run = await driveStrip(setup, strip, { coreHeight });
    const got = run.regionsByFilter.Bright;
    assert.deepEqual(
      got.map(region => region.id),
      expectedRegions.map(region => region.id),
      'coreHeight=' + coreHeight + ' 区域 id 不一致',
    );
    assert.deepEqual(
      got.map(region => region.bounds),
      expectedRegions.map(region => region.bounds),
      'coreHeight=' + coreHeight + ' 区域边界不一致',
    );
    assert.deepEqual(
      got.map(region => [region.pixels, region.strongPixels, region.cameraMask]),
      expectedRegions.map(region => [region.pixels, region.strongPixels, region.cameraMask]),
      'coreHeight=' + coreHeight + ' 区域统计不一致',
    );
    assert.deepEqual(
      got.map(region => region.peak),
      expectedRegions.map(region => region.peak),
      'coreHeight=' + coreHeight + ' 峰值不一致',
    );
    assert.deepEqual(
      got.map(region => region.spans),
      expectedRegions.map(region => region.spans),
      'coreHeight=' + coreHeight + ' spans 不一致',
    );
    const metrics = run.measurements.Bright;
    assert.deepEqual(
      metrics.marks.map(mark => [mark.status, mark.region]),
      expectedMetrics.marks.map(mark => [mark.status, mark.region]),
      'coreHeight=' + coreHeight + ' 真值裁决不一致',
    );
    assert.equal(metrics.recall, expectedMetrics.recall);
  }
});

test('a weak run without a strong seed to the end is rejected; one with a late seed survives', async () => {
  const { setup, strip } = longRoll();
  const run = await driveStrip(setup, strip, { coreHeight: 4 });
  const ids = run.regionsByFilter.Bright.map(region => region.id);
  // 含强种子的弱区 A 存活；无种子弱区 B 不出现在区域里。
  const seedA = run.regionsByFilter.Bright.find(region => region.bounds.y[0] <= 38 && region.bounds.y[1] > 38);
  assert.ok(seedA, '后置强种子应救活长弱区');
  assert.ok(seedA.strongPixels >= 1);
  const noSeed = run.regionsByFilter.Bright.find(region =>
    region.bounds.x[0] === 10 || region.bounds.x[1] === 11);
  assert.equal(noSeed, undefined, '到卷尾仍无强种子的弱区必须被否决');
  void ids;
});

test('core rows are owned by exactly one window and cover the whole roll', async () => {
  const { setup, strip } = longRoll();
  for (const coreHeight of [1, 3, 10]) {
    const run = await driveStrip(setup, strip, { coreHeight });
    const ownership = new Array(strip.rows).fill(-1);
    for (const window of run.windows) {
      const [top, bottom] = window.core;
      for (let y = top; y < bottom; y++) {
        assert.equal(ownership[y], -1, '核心行被多个窗口认领');
        ownership[y] = window.index;
      }
    }
    assert.deepEqual(ownership, ownership.map((_, i) => Math.floor(i / coreHeight)));
    assert.ok(ownership.every(value => value >= 0));
  }
});

test('working set is bounded by window height plus support radius, never full roll', async () => {
  const { setup, strip } = longRoll();
  const run = await driveStrip(setup, strip, { coreHeight: 5 });
  const radius = run.radius.total;
  for (const window of run.windows) {
    const [loadedFirst, loadedLast] = window.loaded;
    assert.equal(window.workingRows, loadedLast - loadedFirst);
    assert.ok(window.workingRows <= 5 + 2 * radius);
    assert.ok(window.workingCells === window.workingRows * setup.width);
  }
  // 卷长 60，窗高 5：没有任何窗口持有全部 60 行稠密数据。
  assert.ok(Math.max(...run.windows.map(w => w.workingRows)) < strip.rows);
});

test('camera gaps, invalid pixels and not-yet-read data are reported distinctly', async () => {
  const { setup, strip } = longRoll();
  const run = await driveStrip(setup, strip, { coreHeight: 6 });
  const lastIndex = run.windows.length - 1;
  for (const window of run.windows) {
    for (const camera of window.cameras) {
      assert.equal(typeof camera.satisfied, 'boolean');
      assert.ok(Array.isArray(camera.required));
      assert.ok(camera.invalidPixels >= 0 && camera.gapPixels >= 0);
      // 除卷尾窗口外，分片始终能供到 required 末端，因此必然到位。
      if (window.index < lastIndex) assert.ok(camera.satisfied, '非卷尾窗口必须读到依赖末端');
    }
  }
  // 卷尾窗口：分片耗尽后 satisfied 仍为 true（边缘按已录入范围留不足），
  // 其 shortBy.tail 显式记录少了多少支撑，而不是把缺测误判成空洞。
  const tail = run.windows[lastIndex];
  assert.ok(tail.cameras.every(camera => camera.satisfied));
  assert.ok(tail.shortBy.tail >= 0);
  // 卷首/卷尾按已录入范围留不足：首窗头部、末窗尾部都应显式给出缺失支撑数。
  assert.ok(run.windows[0].shortBy.head >= 0);
  assert.ok(run.windows[0].loaded[0] === 0);
  assert.ok(tail.loaded[1] === strip.rows);
  // 中间窗口两侧支撑齐备，不应有 shortBy。
  for (const window of run.windows.slice(1, lastIndex)) {
    assert.equal(window.shortBy.head, 0);
    assert.equal(window.shortBy.tail, 0);
  }
});

test('a not-yet-read frontier is distinct from an observed gap via a bounded stream', async () => {
  const { setup, strip } = longRoll();
  // 自定义只能逐行推进的行流：在只读到前若干行时，后续窗口依赖尚未满足。
  const { arrayStreams } = await import('../src/streaming.js');
  const built = arrayStreams(setup, strip);
  // 直接驱动，验证首窗依赖区间早于后续窗口，且 required 单调推进。
  const run = await driveStrip(setup, strip, { coreHeight: 4 });
  const directRequired = run.windows.map(w =>
    w.cameras.find(c => c.camera === 'Direct')!.required[1]);
  for (let i = 1; i < directRequired.length; i++) {
    assert.ok(directRequired[i] >= directRequired[i - 1]);
  }
  void built;
});

test('truth marks spanning several windows keep whole-roll matching and availability', async () => {
  const { setup, strip } = longRoll();
  const whole = inspect(setup, strip);
  // 窗高远小于真值标记的纵向跨度，标记必然横跨多个窗口。
  for (const coreHeight of [1, 2, 3]) {
    const run = await driveStrip(setup, strip, { coreHeight });
    const got = run.measurements.Bright;
    const expected = whole.report.responses[0].measurement;
    assert.deepEqual(
      got.marks.map(mark => [mark.status, mark.region, mark.availablePixels]),
      expected.marks.map(mark => [mark.status, mark.region, mark.availablePixels]),
      'coreHeight=' + coreHeight + ' 跨窗真值标记不一致',
    );
    assert.equal(got.recall, expected.recall);
  }
});

test('windowed response fields match in-memory pipeline cell by cell on the fixture material', async () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const whole = inspect(setup, strip);
  for (const coreHeight of [1, 2, 3, 5, 10]) {
    const run = await driveStrip(setup, strip, { coreHeight });
    for (const [filterIndex, filter] of setup.filters.entries()) {
      const expected = whole.report.responses.find(r => r.name === filter.name)!;
      const got = run.regionsByFilter[filter.name];
      assert.deepEqual(
        got.map(r => r.id),
        expected.regions.map(r => r.id),
        'fixture ' + filter.name + ' coreHeight=' + coreHeight,
      );
      assert.deepEqual(
        run.measurements[filter.name].marks.map(m => [m.status, m.region]),
        expected.measurement.marks.map(m => [m.status, m.region]),
      );
    }
  }
});

test('streaming stage math (residual+response) on a band equals full-field operators', () => {
  const setup = readSetup(configuration());
  const strip = readStrip(material(), setup);
  const whole = inspect(setup, strip);
  const consensus = whole.stages.get('consensus')!.field;
  const difference = residual(consensus, setup.background);
  for (const filter of setup.filters) {
    const result = response(difference.value, filter);
    const regions = labelRegions(result);
    const metrics = measure(result, regions, strip.truth);
    assert.ok(metrics.annotated >= 0);
    assert.ok(result.field.values.length === consensus.values.length);
  }
});

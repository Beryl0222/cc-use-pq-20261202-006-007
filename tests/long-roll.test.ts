import assert from 'node:assert/strict';
import test from 'node:test';
import { readSetup } from '../src/setup.js';
import { inspect } from '../src/inspect.js';
import { driveRoll, driveStrip } from '../src/roll-driver.js';
import { arrayStreams } from '../src/streaming.js';
import { configuration } from './fixtures.js';
import type { Setup, Strip, SensorRow } from '../src/contract.js';

/** 构造一个 rows 很大的合成卷（仅在测试进程内生成，不落全卷稠密场）。 */
function buildLong(rows: number): { setup: Setup; strip: Strip } {
  const base = configuration();
  // maximumRows 是整算容量上限（≤512），与流式卷长解耦；长卷卷长只由 Strip.rows 表达。
  const setup = readSetup({
    ...base,
    width: 12,
    maximumRows: 512,
    background: { radius: 3, minimumPeers: 2, varianceFloor: 1e-6, trimFraction: 0.2 },
    filters: [{
      name: 'Bright', direction: 'bright',
      horizontal: [0.2, 0.3, 0.5], vertical: [0.25, 0.5, 0.25],
      minimumSupport: 0.3, weak: 2, strong: 5, minimumPixels: 2,
    }],
    cameras: base.cameras.map(c => ({ ...c, columns: c.columns.slice(0, 12) })),
  });
  const width = setup.width;
  const seedRow = Math.floor(rows * 0.8);
  const counts = (name: string, y: number, x: number): number => {
    if (x === 2 && y >= 5 && y <= rows - 8) return y === seedRow ? 1900 : 1250;
    // 无种子弱区：信号只够弱阈值，整卷都不会产生强像素。
    if (x === 10 && y >= 12 && y <= rows - 3) return 1150;
    if (x === 5 && y >= 20 && y < 23) return 1600;
    if (name === 'Oblique' && y >= 30 && y < 34 && x === 2) return 1100;
    return 1100;
  };
  const scans = ['Direct', 'Oblique'].map(name => ({
    camera: name,
    exposure: 1,
    rows: Array.from({ length: rows }, (_, y): SensorRow => ({
      tick: 1000 + y * setup.stride,
      counts: Array.from({ length: width }, (_, x) => counts(name, y, x)),
      hidden: name === 'Oblique' && y >= 30 && y < 34 ? [2] : [],
    })),
  }));
  // 直接构造 Strip，绕开短片段读取器的 rows ≤ maximumRows 整算约束；
  // 这与生产长卷走 readRollManifest（maxRollRows）而非 readStrip 一致。
  const strip: Strip = {
    id: 'Long' + rows, setup: setup.id, rows, firstTick: 1000, scans, truth: [],
  };
  return { setup, strip };
}

test('long roll: working set stays bounded while regions are stable across window widths', async () => {
  const rows = 400;
  const { setup, strip } = buildLong(rows);
  const whole = inspect(setup, strip);
  const expectedIds = whole.report.responses[0].regions.map(r => r.id);

  let previous: string[] | null = null;
  for (const coreHeight of [1, 3, 5, 8, 13, 64]) {
    const run = await driveStrip(setup, strip, { coreHeight });
    const ids = run.regionsByFilter.Bright.map(r => r.id);
    assert.deepEqual(ids, expectedIds, 'coreHeight=' + coreHeight + ' 区域与整算不一致');
    if (previous) assert.deepEqual(ids, previous, '窗宽改变了裁决');
    previous = ids;

    // 工作集严格受窗高与支撑半径约束，且远小于整卷。
    const bound = coreHeight + 2 * run.radius.total;
    for (const window of run.windows) {
      assert.ok(window.workingRows <= bound,
        '窗口工作集 ' + window.workingRows + ' 超过上界 ' + bound);
      assert.ok(window.workingRows < rows, '窗口持有了整卷稠密行');
      assert.equal(window.workingCells, window.workingRows * setup.width);
    }
    // 核心行覆盖全卷且互不重叠。
    const covered = run.windows.reduce((sum, w) => sum + (w.core[1] - w.core[0]), 0);
    assert.equal(covered, rows);
  }
});

test('long roll: late strong seed rescues a long weak region; seedless weak region is dropped', async () => {
  const rows = 300;
  const { setup, strip } = buildLong(rows);
  const run = await driveStrip(setup, strip, { coreHeight: 7 });
  const regions = run.regionsByFilter.Bright;
  // 含后置强种子的长弱区 A 存活，且强像素计数 >= 1。
  const seeded = regions.find(r => r.bounds.x[0] <= 2 && r.bounds.x[1] >= 3 &&
    r.bounds.y[1] > Math.floor(rows * 0.8));
  assert.ok(seeded, '后置强种子应救活长弱区');
  assert.ok(seeded.strongPixels >= 1);
  // 无种子弱区 B（列 10）不出现在结果中。
  const seedless = regions.find(r => r.bounds.x[0] === 10 || r.bounds.x[1] === 11);
  assert.equal(seedless, undefined);
});

test('long roll: every window reports exact tick dependency and bounded read frontier', async () => {
  const rows = 200;
  const { setup, strip } = buildLong(rows);
  const run = await driveStrip(setup, strip, { coreHeight: 10 });
  for (const [index, window] of run.windows.entries()) {
    for (const camera of window.cameras) {
      const [firstTick, lastTick] = camera.required;
      assert.ok(lastTick >= firstTick);
      // 内存行流总是能供到依赖末端或在卷尾耗尽，二者都算到位。
      assert.ok(camera.satisfied);
      if (index < run.windows.length - 1) {
        assert.equal(camera.exhausted, false);
        assert.ok(camera.lastReadTick !== null && camera.lastReadTick >= lastTick);
      }
    }
    // 载入行永远只覆盖核心行加两侧支撑，不会扩张到整卷。
    const loaded = window.loaded[1] - window.loaded[0];
    assert.ok(loaded <= 10 + 2 * run.radius.total);
  }
});

test('streaming callback path keeps no window array and bounded dense rows regardless of roll length', async () => {
  for (const rows of [200, 1000, 4000]) {
    const { setup, strip } = buildLong(rows);
    const built = arrayStreams(setup, strip);
    let callbacks = 0;
    let maxWorkingRows = 0;
    const result = await driveRoll({
      setup,
      rollId: strip.id,
      firstTick: strip.firstTick,
      totalRows: strip.rows,
      windowing: { coreHeight: 10 },
      streams: built.map(item => item.stream),
      truth: strip.truth,
      retainReports: false,
      onWindow: report => {
        callbacks++;
        maxWorkingRows = Math.max(maxWorkingRows, report.workingRows);
      },
    });
    // 逐窗回调覆盖全部窗口，但结果里不驻留任何窗口报告。
    assert.equal(callbacks, Math.ceil(rows / 10));
    assert.deepEqual(result.windows, []);
    // 稠密工作集只由窗高与支撑半径决定，与卷长无关。
    const bound = 10 + 2 * result.radius.total;
    assert.ok(maxWorkingRows <= bound);
    assert.ok(maxWorkingRows < rows);
    // 区域裁决仍然完整产出。
    assert.ok(result.regionsByFilter.Bright.length >= 1);
  }
});

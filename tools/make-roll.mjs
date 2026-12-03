#!/usr/bin/env node
/**
 * 长合成卷生成器（独立于被测数据目录，输出路径由参数传入）。
 *
 * 用法：
 *   node tools/make-roll.mjs <setup.json> <out-dir> <rows> <coreHeight>
 *
 * 产物：
 *   <out-dir>/setup.json
 *   <out-dir>/roll-manifest.json
 *   <out-dir>/windowing.json
 *   <out-dir>/direct.jsonl, oblique.jsonl
 *
 * 合成内容包含：
 *  - 一条很长的弱区，强种子在很后面的窗口才出现（应被救活）；
 *  - 一条形态相似但到卷尾都没有强种子的弱区（应被否决）；
 *  - 一处斜射相机空缺（hidden），用于区分缺测与未读。
 */
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const [, , setupArg, outDirArg, rowsArg, coreHeightArg] = process.argv;
if (!setupArg || !outDirArg || !rowsArg) {
  console.error('用法: make-roll.mjs <setup.json> <out-dir> <rows> [coreHeight]');
  process.exit(2);
}
const setup = JSON.parse(readFileSync(setupArg, 'utf-8'));
const outDir = resolve(outDirArg);
mkdirSync(outDir, { recursive: true });
const rows = Number(rowsArg);
const coreHeight = Number(coreHeightArg ?? 8);
const width = setup.width;
const stride = setup.stride;
const firstTick = 1000;
const baseline = 1100;

function counts(camera, y, x) {
  // 长弱区 A：列 2，从第 5 行延伸到接近卷尾，强种子在 80% 处出现。
  if (x === 2 && y >= 5 && y <= rows - 8) {
    if (y === Math.floor(rows * 0.8)) return 1900;
    return 1250;
  }
  // 无种子弱区 B：列 10，与 A 横向隔开，信号只够弱阈值、整卷不产生强像素。
  if (x === 10 && y >= 12 && y <= rows - 3) return 1150;
  // 独立小亮斑。
  if (x === 5 && y >= 20 && y < 23) return 1600;
  // 斜射相机中段空缺。
  if (camera === 'Oblique' && y >= 30 && y < 34 && x === 2) return baseline;
  return baseline;
}

function hiddenFor(camera, y) {
  if (camera === 'Oblique' && y >= 30 && y < 34) {
    // 整行隐藏列 2，制造“拍摄到但未达有效支持”。
    return [2];
  }
  return [];
}

const manifestCameras = [];
for (const camera of setup.cameras) {
  const file = camera.id.toLowerCase() + '.jsonl';
  const lines = [];
  for (let y = 0; y < rows; y++) {
    const row = {
      tick: firstTick + y * stride,
      counts: Array.from({ length: width }, (_, x) => counts(camera.id, y, x)),
      hidden: hiddenFor(camera.id, y),
    };
    lines.push(JSON.stringify(row));
  }
  writeFileSync(join(outDir, file), lines.join('\n') + '\n');
  manifestCameras.push({ camera: camera.id, file, exposure: 1, rows });
}

const manifest = {
  id: 'SyntheticLongRoll',
  setup: setup.id,
  firstTick,
  rows,
  cameras: manifestCameras,
};
writeFileSync(join(outDir, 'roll-manifest.json'), JSON.stringify(manifest, null, 2));
writeFileSync(join(outDir, 'windowing.json'), JSON.stringify({ coreHeight }, null, 2));
writeFileSync(join(outDir, 'setup.json'), JSON.stringify(setup, null, 2));
console.log(JSON.stringify({ outDir, rows, coreHeight, files: manifestCameras.map(c => c.file) }, null, 2));

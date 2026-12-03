# 长卷分窗流式执行

工作台原本把整张栅格和全部响应层同时载入内存。`src/` 下新增的分窗执行方式
在**不改变任何数学语义**的前提下，让常驻的稠密计算数据只与窗高、支持半径相关，
与整卷长度无关。卷积核长度、浮点精度、网格、半开区间、相机来源与缺测含义
全部沿用短片整算，没有为迎合窗口限制而缩短核或降低精度。

## 模块划分

| 模块 | 职责 |
| --- | --- |
| `windowing.ts` | 由标定推导各阶段纵向支持半径，规划核心行/载入行、相机 tick 依赖、卷首卷尾不足 |
| `band.ts` | 只保留连续网格行的滚动缓冲（`RowBand`），稠密数组长度 = width × capacity |
| `rollio.ts` | 长卷清单 `readRollManifest` 与每相机 JSONL 顺序行流（`JsonlRowStream`） |
| `streaming.ts` | 滚动标定/配准、窗口融合，逐位复用 `calibration`/`projection`/`fusion` 的公式 |
| `streaming-regions.ts` | 行段 + 并查集的跨窗区域标签器，区域不在窗缘切开，裁决与窗宽无关 |
| `streaming-metrics.ts` | 环形位图缓冲的流式真值度量，配对算法与 `metrics.ts` 一致 |
| `roll-driver.ts` | 主驱动器 `driveRoll` / `driveStrip`，逐窗产出报告并可分段留存 |

## 窗口与行的归属

- **核心行** `core: [top, bottom)`：左闭右开，首尾相接、互不重叠，每个网格行
  恰好归一个窗口，是该窗口唯一允许输出结果的行。
- **载入行** `loaded: [first, last)`：核心行加上两侧足迹/卷积支撑后，按已录入
  范围 `[0, rows)` 裁剪的实际计算区间。`nominalLoaded` 记录未裁剪的名义边界，
  `shortBy.head/tail` 显式给出卷首、卷尾少了多少支撑。
- 支持半径来自实际几何与核：
  - 配准：一条传感器足迹（宽一个 stride）最多落入起点桶及两侧相邻桶，半径 1；
  - 背景：只在同一行的横向列取对等点，纵向半径 0；
  - 响应：取所有滤波器纵向核半径的最大值；
  - `radius.total = 配准半径 + 响应半径`。窗高可以小于核宽，此时载入行自然外扩。

## 三类“没有值”严格区分

窗口报告里每台相机给出：

- `required: [firstTick, lastTick]`：本窗载入行实际会引用到的 tick 闭区间，
  由与 `projectAxis` 同构的逆运算精确推导（含 `yOffset` 平移）；
- `lastReadTick` / `exhausted`：行流真实读取进度；
- `satisfied`：分片已耗尽、或游标已达到 `required` 末端才为真。
  - **尚未读够**（`satisfied=false`）：边缘可能还有迟到数据，缺测不能解释成空洞；
  - **分片耗尽但末端不足**：`satisfied=true`，配合 `shortBy` 表示按已录入范围留不足；
  - 像素层面再分 `gapPixels`（相机完全无记录，`Reason.Gap`）与
    `invalidPixels`（拍到但未达有效支持：禁用/隐藏/过暗/饱和等）。

清单声明行数与实际读取行数在收尾时校验，不一致直接报错，避免静默把缺行当观测。

## 区域不被窗缘切开

`StreamingRegionLabeler` 用并查集维护四邻接连通：

- 弱像素先入册，后续窗口出现的强种子会**回溯性救活**整条连通体；
- 连通体只在最后像素行越过结算行时“封口”（几何定型），成立判定（是否含强种子、
  是否达到 `minimumPixels`）统一延迟到卷尾，因此一条很长的早现弱区能被后窗的
  强种子救活，而一条到卷尾都没有种子的相似弱区会被否决；
- 每行结算后压实，存活根数不超过一行的列数；封口根只保留聚合量与稀疏 spans，
  像素级对象即释放，活根工作集与卷长无关。

跨窗连接的区域因此保持稳定的位置、id（行优先最小下标）、真值配对与相机证据，
裁决不随窗宽变化。测试对同一材料在窗高 1（小于核宽）、2、3、7、11、整卷等
多种取值下逐区域、逐真值标记对照整算，结果完全一致。

## 内存边界

- 每相机一个 `RowBand`，容量为 `coreHeight + 2×radius.total`；
- 共识/背景/响应只在窗口载入行上短期分配，跨窗即释放；
- 区域标签器活根 ≤ 宽度，真值度量用容量 = 最长真值标记跨度 + 窗高 的环形位图；
- 给 `driveRoll` 传 `onWindow` 并设 `retainReports:false` 时，窗口报告即产即弃，
  常驻对象与窗口数量（卷长）解耦。强制 GC 后实测存活堆在 500→20000 行下基本持平，
  增长只来自结果里那条跨卷长区域的稀疏 spans（输出，不是稠密中间场）。

## 输入与输出

长卷不进入单个 JSON，而是每台相机一个 JSONL 分片，每行一条
`{tick, counts, hidden}`，按 tick 严格升序：

```jsonc
// roll-manifest.json
{
  "id": "SyntheticLongRoll",
  "setup": "Film",
  "firstTick": 1000,
  "rows": 5000,
  "cameras": [
    { "camera": "Direct",   "file": "direct.jsonl",   "exposure": 1, "rows": 5000 },
    { "camera": "Oblique",  "file": "oblique.jsonl",  "exposure": 1, "rows": 5000 }
  ]
}
```

```jsonc
// windowing.json —— 核心行高度，可小于任何卷积核宽度
{ "coreHeight": 12 }
```

运行：

```bash
node dist/src/cli.js roll setup.json roll-manifest.json windowing.json ./out
```

输出目录逐窗写 `window-###.json`（含核心/载入区间、tick 依赖、三类缺测计数、
工作集行数、本窗裁决区域），并写 `roll-summary.json`（全卷区域、真值度量、指纹）。

生成本地合成卷用于验证：

```bash
node tools/make-roll.mjs setup.json ./data 5000 12
```

## 验证覆盖（`npm test`）

- `streaming.test.ts`：多窗高（含窗高 < 核宽、相机空缺）下区域/真值与整算一致；
  后置强种子救活长弱区、无种子弱区被否决；核心行唯一归属；三类缺测区分。
- `streaming-math.test.ts`：配准/融合/背景/响应逐单元与整算数值相同；
  推进游标与耗尽标志；分段落盘；缺席相机按 Gap 而非未读处理。
- `long-roll.test.ts`：400/1000/4000 行下工作集有界、裁决不随窗宽变化、
  回调路径不驻留窗口数组。

# E2 检定进化机器 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在任何真实晋级发生之前，证明选择机器的统计性质：实现闸门、监控、配比层要用到的统计判定函数（纯函数），实现合成市场发生器，用固定种子跑完设计第 17 节的全部场景并断言其通过条件，产出功效表，按检定结果校准初值，并准备尺子第一个版本 `r1` 的冻结材料。签字由用户完成。

**Architecture:** 统计判定全部是 `packages/evaluation/src/` 下的纯函数：给定配对日分序列与配置，返回 `PROMOTE / REJECT / CONTINUE / INSUFFICIENT / PAUSED`；监控给定序列返回是否触发；配比层给定证据返回次日配比表。**E3 直接接线这些函数，不重写统计**；E2 只为检定需要写最小桩（版本表、作用域回滚），桩放在 `packages/evaluation/sim/`，E3 用真实实现替换。合成发生器有两种输出：信号与结果流（快，供统计场景用）和 E0 兼容的日线库（供尺子与时点闸场景用）。`sim/` 与 `scripts/` 视同脚本，可以导入 `#replay/*`；`src/` 的依赖方向仍为 `data ← ledger ← evaluation`。

**Tech Stack:** 同 E0：Node ≥ 22.18、`node:test`、ajv 8、TypeScript 5。不新增依赖；正态分布函数自己实现。

**Spec:** `docs/superpowers/specs/2026-11-26-self-evolution-design.md`。本计划实现其第 18 节的 E2，依据主要是第 8.5–8.7、10、11.3–11.6、13、17 节与附录 C。

**不在本计划内：** 把判定函数接到真实账本、提案、版本库和模拟盘（E3 起）；启用扫描、减法与复活扫描、提案者视图的实际实现（E3–E4）；代理层（E5）；任何真实打法结果的读取（校准只用合成数据与开发段参考池的波动量级）；尺子签字本身。

**执行位置：** E0 完成后即可执行，不依赖 E1（设计第 18 节）。与 E1 同一 worktree 时，两者的修改不重叠，只共享 `package.json` 的 `scripts`。主工作区里用户未提交的 `frontend/` 改动不要碰。

## Global Constraints

- 沿用 E0 的全部约束：Node ≥ 22.18、只写可擦除语法、导入带 `.ts` 扩展名、`import type`；运行时依赖只有 `ajv@8`；日期为 `YYYY-MM-DD`；同一输入逐字节相同；不创建定时任务。
- 每个随机过程都由显式种子驱动，只用 E0 的 `mulberry32`；不使用 `Math.random`。场景种子写在 `sim/criteria.ts` 中并进入校准报告。
- 校准只能使用合成数据。波动与相关的量级可以从真实日线的**开发段参考池**估计（设计第 17 节），不得读取任何打法的结果，不得读取验证段与封存段。
- 附录 C 的值是起点，全部汇总在 `STATS_R1_INITIAL` 与 `ALLOCATION_CONFIG_INITIAL`；校准只能按 Task 11 的固定流程改动它们，每次改动写进校准报告。
- `npm test` 只跑 `quick` 档（总耗时目标 90 秒以内）；`full` 档由 `npm run calibrate -- --profile full` 运行，是 `r1` 的证据。两档断言同一组通过条件，`quick` 档只是重复次数少。
- `r1` 冻结材料生成后，签字栏只能由用户填写；签字文件 `packages/evaluation/rulers/r1.signature.json` 只在用户签字后创建。

## 本计划替设计做的决定

设计第 11.6、20 节允许替换统计程序与分布族，只要通过第 17 节的场景。以下决定都写进校准报告，用户签字前可以推翻。

1. **闸门与监控的判定统计量统一用 Newey–West z**：`z = 均值 / se`，`se` 为 Bartlett 核、滞后 `L − 1 = 4`（`L` 为尺子的块长）的长期方差。E0 的块自助区间保留给报告展示，不进判定。理由：判定要在模拟中重复数十万次，自助法太慢，而且两者渐近一致。
2. **O'Brien–Fleming 型 α 花费用 Lan–DeMets 花费函数** `α(t) = 2·(1 − Φ(z_{1−α/2} / √t))`，每次查看只用本次增量 `Δα_k` 做单侧检验（Bonferroni 式，偏保守，不做递推数值积分）。信息比例按决策日计：`t = n / maxDays`；每 5 个决策日一次查看，`maxDays` 处必有一次。最短期限之前的查看照样花掉 α 但不下结论。
3. **"显著为负"的淘汰边界**用同一花费函数、单侧 `harmAlpha = 0.05`。
4. **G1 的多重检验**：同一作用域在同一批检验数据上的第 `j` 个提案，检验水平取 `α / j`（累计数为 `j` 时 Holm 法的第一步）。
5. **A/A 场景**定义为"真实期望相同、差异信号的实现独立"；字面上完全相同的挑战者日差恒为 0，另作一条断言。
6. **滚动监控**：最近 60 个已计分决策日的 Newey–West z，满 20 日才武装，触发后窗口从次日重新累计。阈值 `z` 的初值 1.645（附录 C 的单侧 5%），按 Task 11 用网格校准到"每 500 个武装日误触发不超过一次"。
7. **观察期回滚阈值的冲突**：附录 C 的单侧 10% 在 20 日观察期内折合约每 200 个武装日误回滚一次，违反"每 500 日一次"。按武装日计，观察期 α 需不高于 0.04；Task 11 会把它校准下来并在报告中写明。
8. **配比层参考估计器**：正态–正态分层收缩（状态基线收缩到 0 → 打法族×状态 → 格），按样本计数指数遗忘，回放先验作伪观测并封顶。新增两个 L1c 参数：收缩强度 `shrinkStrength = 10`（相当于 10 个信号）、默认单笔波动 `sdDefault = 0.06`（设计第 2.2 节的粗估）；份额按后验 20% 分位分配。
9. **配比翻转场景的"约定信号数"**：期望由 +3% 转为 −3% 后 40 个信号内关闭，转回 +3% 后 40 个信号内复活，在不少于 90% 的重复中成立。40 等于遗忘半衰期。
10. **批量零效应场景的"每季"**：12 个局部作用域（并发上限）各用满 8 个试验预算；每季假晋级期望 `= 12 × Σ_{j=1..8} P(假晋级 | 第 j 个试验)`。
11. **判定结论增加 `PAUSED`**：剔除日比例超过 10% 时暂停（设计第 8.5、13.2 节），与四个结论并列。
12. **合成分布**：单笔收益 = 格期望 + 同日共同因子 + 个体噪声，噪声为方差归一的 Student-t（默认自由度 5），同日相关默认 0.3、单笔波动默认 6%；提供开发段参考池日线时用其估计值替换默认值。
13. **"日分与模拟盘账户背离"监控**在 E2 只提供函数，阈值在 `r1` 中记为 `null`（未武装），接入模拟盘（M3）时作为一次 L0 变更由用户签字给定。
14. **`r1` 的数据切分取 D 层认证签字时冻结的切分**：日线库未认证时拒绝生成 `r1` 候选。

## Review Focus

1. α 花费在极小信息比例处不下溢：`maxDays = 120` 的第一次查看增量约 `7.85e−22`，边界为有限值约 9.53。测试在 Task 2。
2. 日差恒为 0（字面 A/A、作弊打法）时 `se = 0` 不产生 NaN，结论为继续或证据不足，绝不晋级。测试在 Task 2、Task 4。
3. 剔除日超过 10% 时所有判定函数都返回 `PAUSED`，不晋级也不淘汰。测试在 Task 4、Task 9。
4. 回滚后的臂日分与"从未晋级该改动"的臂日分逐日严格相等。测试在 Task 10。
5. 提案者可见的聚合统计中不出现任何隐藏角色的数据（哨兵值检验）。测试在 Task 10。

---

## 文件结构

| 路径 | 职责 |
|---|---|
| `packages/evaluation/src/normal.ts` | 正态分布函数、尾部与逆函数 |
| `packages/evaluation/src/sequential.ts` | α 花费、查看边界、配对对齐、Newey–West z |
| `packages/evaluation/src/paired.ts` | 修改：导出 `blockBootstrapMeans`（E0 内部逻辑抽出，行为不变） |
| `packages/evaluation/src/screens.ts` | 判定顺序前三项：违规、尾部、受阻与不可成交 |
| `packages/evaluation/src/decide.ts` | G1、G2、非劣、观察期的判定函数 |
| `packages/evaluation/src/monitors.ts` | 滚动监控、回滚次数、数据不完整率、背离 |
| `packages/evaluation/src/allocation.ts` | 配比层参考估计器 |
| `packages/evaluation/src/synth.ts` | 合成市场发生器（信号与结果流） |
| `packages/evaluation/src/visible-aggregate.ts` | 只用可见角色的聚合视图（E4 的提案者必须经由它取数） |
| `packages/evaluation/src/stats-config.ts` | `StatsConfig` 与附录 C 初值 `STATS_R1_INITIAL`；读取校准结果 |
| `packages/evaluation/src/ruler-v1.ts` | `RulerV1`、`r1` 候选与签字加载 |
| `packages/evaluation/sim/store-gen.ts` | E0 兼容的合成日线库 |
| `packages/evaluation/sim/stub-versioning.ts` | 版本表与作用域回滚的最小桩（E3 替换） |
| `packages/evaluation/sim/criteria.ts` | 场景种子、重复次数与通过条件 |
| `packages/evaluation/sim/scenarios-stat.ts`、`scenarios-struct.ts` | 第 17 节的十二个场景 |
| `packages/evaluation/sim/power.ts`、`calibrate.ts`、`estimate.ts` | 功效表、校准流程、开发段量级估计 |
| `packages/evaluation/scripts/calibrate.ts`、`freeze-ruler.ts` | 命令行 |
| `docs/calibration/`、`docs/ruler/r1-signoff.md` | 校准报告、功效表、签字材料 |

---

### Task 1: 正态分布函数

**Files:**
- Create: `packages/evaluation/src/normal.ts`
- Test: `packages/evaluation/test/normal.test.ts`

**Interfaces:**
- Produces:

```ts
export function normCdf(x: number): number;
export function normSf(x: number): number;     // 1 − Φ(x)，右尾相对误差 ≤ 1e-9
export function normInv(p: number): number;    // p ∈ (0, 1)，否则抛 RangeError
```

**规则：**`normSf(x)` 用 `0.5 · erfc(x / √2)`，`erfc` 用 W. J. Cody（1969）的有理切比雪夫近似（三段：`|x| < 0.5`、`< 4`、`≥ 4`），`normCdf(x) = normSf(−x)`。`normInv` 用 Acklam 初值加一次 Halley 修正（修正时用 `normCdf` 与 `normSf` 中尾部更准的一侧）。

- [ ] **Step 1: 写失败的测试**

```ts
const rel = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${a} vs ${b}`);
test("cdf at reference points", () => {
  assert.equal(normCdf(0), 0.5);
  assert.ok(Math.abs(normCdf(1.959963984540054) - 0.975) < 1e-12);
  assert.ok(Math.abs(normCdf(-1) - 0.158655253931457) < 1e-12);
});
test("right tail keeps relative precision", () => {
  rel(normSf(6), 9.865876450377014e-10, 1e-9);
  rel(normSf(8), 6.22096057427182e-16, 1e-8);
});
test("inverse matches reference quantiles and round-trips", () => {
  assert.ok(Math.abs(normInv(0.95) - 1.6448536269514722) < 1e-12);
  assert.ok(Math.abs(normInv(1e-11) + 6.706023155495136) < 1e-9);
  for (const x of [-7, -3, -0.5, 0.2, 2.5]) assert.ok(Math.abs(normInv(normCdf(x)) - x) < 1e-9, String(x));
  assert.throws(() => normInv(0), RangeError);
  assert.throws(() => normInv(1), RangeError);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL，找不到 `#evaluation/normal.ts`。
- [ ] **Step 3: 实现 `normal.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/normal.ts packages/evaluation/test/normal.test.ts
git commit -m "feat: add normal distribution functions with accurate tails"
```

---

### Task 2: 序贯边界、配对对齐与 Newey–West z

**Files:**
- Create: `packages/evaluation/src/sequential.ts`
- Modify: `packages/evaluation/src/paired.ts`
- Test: `packages/evaluation/test/sequential.test.ts`

**Interfaces:**
- Consumes: `DailyScore`、`mulberry32`（E0 Task 12）；Task 1。
- Produces（`sequential.ts`）：

```ts
export function obfSpent(t: number, alpha: number): number;      // 2·normSf(normInv(1 − α/2) / √t)，t ∈ (0, 1]
export interface Look { look: number; day: number; t: number; spent: number; increment: number; z: number }
export function boundarySchedule(maxDays: number, interval: number, alpha: number): Look[];
export interface Aligned { diffs: number[]; dates: IsoDate[]; excluded: number; total: number; paused: boolean }
export function alignPaired(a: readonly DailyScore[], b: readonly DailyScore[], maxExcludedRatio: number): Aligned;
export function neweyWestSe(x: readonly number[], lag: number): number;
export interface SeqStat { n: number; mean: number; se: number; z: number }
export function seqStat(diffs: readonly number[], lag: number): SeqStat;
```

- Produces（`paired.ts`）：`blockBootstrapMeans(values: readonly number[], blockLength: number, resamples: number, seed: number): Float64Array`（未排序）；`pairedDailyDiff` 改为调用它，E0 测试保持通过。

**规则：**
- `boundarySchedule`：查看日为 `interval, 2·interval, …` 中小于 `maxDays` 者，再加 `maxDays`；`t = day / maxDays`；`spent = obfSpent(t)`；`increment = spent − 上一次 spent`；`z = increment > 0 ? −normInv(increment) : +∞`（用 `−normInv(Δ)` 而不是 `normInv(1 − Δ)`，避免 `1 − Δ` 舍入为 1）。
- `alignPaired`：日期取并集，升序；只在一边出现或任一边 `complete = false` 的日子计入 `excluded`；`paused = excluded / total > maxExcludedRatio`；`diffs` 为其余日子的 `a.score − b.score`。
- `neweyWestSe`：`d_i = x_i − 均值`，`γ_j = Σ_{i≥j} d_i d_{i−j} / n`，`var = γ_0 + 2 Σ_{j=1..L} (1 − j/(L+1)) γ_j`，`se = √(max(var, 0) / n)`；`n < 2` 时为 0。
- `seqStat`：`se ≤ 1e-12` 时，`|mean| ≤ 1e-12` 则 `z = 0`，否则 `z = sign(mean) · ∞`。

- [ ] **Step 1: 写失败的测试**

```ts
const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
test("spending reaches alpha at t = 1 and is tiny early", () => {
  near(obfSpent(1, 0.05), 0.05, 1e-12);
  near(obfSpent(0.5, 0.05), 0.0055745967, 1e-9);
  assert.ok(Math.abs(obfSpent(1 / 12, 0.05) / 1.125116e-11 - 1) < 1e-5);
});
test("60-day schedule at 5% one-sided", () => {
  const s = boundarySchedule(60, 5, 0.05);
  assert.equal(s.length, 12);
  assert.deepEqual(s.map((l) => l.day), [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
  const z = [6.68879, 4.66021, 3.754062, 3.23968, 2.927661, 2.72861, 2.596606, 2.506737, 2.444609, 2.401431, 2.371581, 2.351328];
  s.forEach((l, i) => near(l.z, z[i]!, 1e-5));
  near(s.at(-1)!.spent, 0.05, 1e-12);
});
test("20-day observation schedule at 10%", () => {
  boundarySchedule(20, 5, 0.10).forEach((l, i) => near(l.z, [3.089367, 2.074718, 1.780293, 1.722641][i]!, 1e-5));
});
test("Review Focus 1: the first look of a 120-day schedule does not underflow", () => {
  const first = boundarySchedule(120, 5, 0.05)[0]!;
  assert.ok(Math.abs(first.increment / 7.854249730328354e-22 - 1) < 1e-5);
  near(first.z, 9.5301309, 1e-5);
  assert.equal(boundarySchedule(120, 5, 0.05).length, 24);
  assert.deepEqual(boundarySchedule(22, 5, 0.05).map((l) => l.day), [5, 10, 15, 20, 22]);
});
test("Newey-West standard error on a reference series", () => {
  const x = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];
  const st = seqStat(x, 4);
  near(st.mean, 0.0055, 1e-15);
  near(st.se, 0.0018560711193270577, 1e-15);
  near(st.z, 2.9632485214220106, 1e-12);
  near(seqStat([...x, ...x], 4).z, 4.051902077760665, 1e-12);
});
test("Review Focus 2: constant differences give zero or infinite z, never NaN", () => {
  assert.equal(seqStat([0, 0, 0, 0], 4).z, 0);
  assert.equal(seqStat([0.01, 0.01, 0.01], 4).z, Infinity);
  assert.equal(seqStat([-0.01, -0.01, -0.01], 4).z, -Infinity);
});
test("alignment excludes incomplete and one-sided days and pauses above the ratio", () => {
  /* a 有 10 日、b 缺第 3 日、a 第 7 日 complete=false → excluded 2、total 10、diffs 8 个、paused（0.2 > 0.1）为 true；
     maxExcludedRatio 0.2 时 paused 为 false */
});
test("block bootstrap refactor keeps E0 results", () => {
  /* 与 E0 paired.test.ts 的 "reproducible" 用例相同输入，lower 与 upper 与重构前记录的值逐位相等 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS，E0 的 `paired.test.ts` 仍通过。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation
git commit -m "feat: add O'Brien-Fleming spending, paired alignment and Newey-West z"
```

---

### Task 3: 判定顺序前三项

**Files:**
- Create: `packages/evaluation/src/screens.ts`
- Test: `packages/evaluation/test/screens.test.ts`

**Interfaces:**
- Produces:

```ts
export function cvar(values: readonly number[], q: number): number | null;   // 最差 ⌈q·n⌉ 个的均值；空序列为 null
export function maxDrawdown(scores: readonly number[]): number;              // 净值 Π(1 + s) 的最大回撤，正数
export interface ExposureCounts { filled: number; unfillable: number; exitBlocked: number }
export interface ScreenConfig { tailQ: number; relativeTailFactor: number; absCvarMin: number; absMaxDrawdown: number; relativeBlockedPp: number; absExitBlockedMax: number }
export const SCREEN_R1_INITIAL: ScreenConfig;   // { 0.05, 1.1, −0.03, 0.15, 0.05, 0.05 }
export type ScreenResult = { pass: true } | { pass: false; failed: "VIOLATIONS" | "TAIL" | "BLOCKED"; detail: string };
export function screenRelative(i: { violations: number; challenger: readonly number[]; incumbent: readonly number[];
  challengerExposure: ExposureCounts; incumbentExposure: ExposureCounts }, cfg: ScreenConfig): ScreenResult;
export function screenAbsolute(i: { violations: number; scores: readonly number[]; exposure: ExposureCounts }, cfg: ScreenConfig): ScreenResult;
```

**规则（设计第 8.6 节，按序判断，第一个不过即返回）：**
- 违规：`violations > 0` → `VIOLATIONS`。
- 相对尾部：`cvar(ch) ≥ cvar(inc) − (factor − 1)·|cvar(inc)|` 且 `mdd(ch) ≤ factor · mdd(inc)`，否则 `TAIL`。
- 相对受阻：受阻与不可成交占比 `(unfillable + exitBlocked) / (filled + unfillable)`，挑战者不高于对手加 `relativeBlockedPp`，否则 `BLOCKED`。分母为 0 时占比记 0。
- 绝对尾部：`cvar ≥ absCvarMin` 且 `mdd ≤ absMaxDrawdown`；绝对受阻：`exitBlocked / filled ≤ absExitBlockedMax`（`filled = 0` 时通过）。

- [ ] **Step 1: 写失败的测试**

```ts
const xs = [-0.04, -0.02, 0, 0.01, 0.02, 0.03, 0.01, 0, -0.01, 0.02];
test("cvar and max drawdown", () => {
  assert.equal(cvar(xs, 0.05), -0.04);
  assert.ok(Math.abs(cvar(xs, 0.2)! + 0.03) < 1e-15);
  assert.equal(cvar([], 0.05), null);
  assert.ok(Math.abs(maxDrawdown([0.1, -0.5, 0.2]) - 0.5) < 1e-15);
  assert.equal(maxDrawdown([0.01, 0.02]), 0);
});
test("screens fail in design order", () => {
  const ok = { filled: 100, unfillable: 10, exitBlocked: 2 };
  assert.deepEqual(screenAbsolute({ violations: 1, scores: xs, exposure: ok }, SCREEN_R1_INITIAL).pass, false);
  assert.equal((screenAbsolute({ violations: 1, scores: xs, exposure: ok }, SCREEN_R1_INITIAL) as { failed: string }).failed, "VIOLATIONS");
  assert.equal((screenAbsolute({ violations: 0, scores: [...xs, -0.2], exposure: ok }, SCREEN_R1_INITIAL) as { failed: string }).failed, "TAIL");
  assert.equal((screenAbsolute({ violations: 0, scores: xs, exposure: { filled: 100, unfillable: 0, exitBlocked: 6 } }, SCREEN_R1_INITIAL) as { failed: string }).failed, "BLOCKED");
  assert.deepEqual(screenAbsolute({ violations: 0, scores: xs, exposure: ok }, SCREEN_R1_INITIAL), { pass: true });
});
test("relative tail allows ten percent worse than the opponent", () => {
  const inc = xs, worse = xs.map((x) => (x === -0.04 ? -0.0441 : x)), same = xs.map((x) => (x === -0.04 ? -0.0439 : x));
  const e = { filled: 10, unfillable: 0, exitBlocked: 0 };
  assert.equal(screenRelative({ violations: 0, challenger: worse, incumbent: inc, challengerExposure: e, incumbentExposure: e }, SCREEN_R1_INITIAL).pass, false);
  assert.equal(screenRelative({ violations: 0, challenger: same, incumbent: inc, challengerExposure: e, incumbentExposure: e }, SCREEN_R1_INITIAL).pass, true);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `screens.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/screens.ts packages/evaluation/test/screens.test.ts
git commit -m "feat: add the violation, tail and blocked-exposure screens"
```

---

### Task 4: 闸门判定函数

**Files:**
- Create: `packages/evaluation/src/decide.ts`
- Test: `packages/evaluation/test/decide.test.ts`

**Interfaces:**
- Consumes: Task 2、3；`DailyScore`、`MarketState`。
- Produces:

```ts
export type Verdict = "PROMOTE" | "REJECT" | "CONTINUE" | "INSUFFICIENT" | "PAUSED";
export interface G2Config { mode: "WITH_REPLAY" | "NO_REPLAY"; alpha: number; harmAlpha: number; checkInterval: number;
  minDays: number; minDiffSignals: number; maxDays: number; nwLag: number; maxExcludedRatio: number }
export const G2_WITH_REPLAY_INITIAL: G2Config;  // WITH_REPLAY, 0.05, 0.05, 5, 10, 15, 60, 4, 0.1
export const G2_NO_REPLAY_INITIAL: G2Config;    // NO_REPLAY,   0.05, 0.05, 5, 20, 0, 120, 4, 0.1
export interface Prediction { mean: [number, number]; signalsPerDay: [number, number]; fillRate: [number, number] }
export interface Pair { challenger: readonly DailyScore[]; incumbent: readonly DailyScore[] }
export interface G2Input extends Pair { diffSignals: number; screens: ScreenResult; prediction?: Prediction;
  observed?: { signalsPerDay: number; fillRate: number } }
export interface Decision { verdict: Verdict; n: number; look: number | null; stat: SeqStat | null; boundary: number | null; reason: string }
export function g2Decide(input: G2Input, cfg: G2Config): Decision;

export interface G1Config { alpha: number; nwLag: number; maxExcludedRatio: number; stateHarmZ: number; predictionDays: number }
export const G1_INITIAL: G1Config;              // 0.05, 4, 0.1, 1.6448536269514722, 10
export interface G1Input { val: Pair; valConservative: Pair; sealed: readonly Pair[]; trialIndex: number;
  neighborMeans: readonly number[]; byState: readonly (Pair & { state: MarketState })[]; screens: ScreenResult;
  valCounts: { days: number; signals: number; filled: number; unfillable: number } }
export interface G1Decision { verdict: "PASS" | "VETO"; alphaUsed: number; reasons: string[]; prediction: Prediction | null }
export function g1Decide(input: G1Input, cfg: G1Config): G1Decision;

export interface NonInferiorityConfig { margin: number; alpha: number; nwLag: number; maxExcludedRatio: number; minDays: number }
export const NON_INFERIORITY_INITIAL: NonInferiorityConfig;   // 0.0005, 0.05, 4, 0.1, 20
export function nonInferiority(incumbent: readonly DailyScore[], challenger: readonly DailyScore[], cfg: NonInferiorityConfig):
  { verdict: "NONINFERIOR" | "NOT_SHOWN" | "INSUFFICIENT" | "PAUSED"; upper: number | null; stat: SeqStat | null };

export interface ObservationConfig { days: number; checkInterval: number; alpha: number; nwLag: number; maxExcludedRatio: number }
export const OBSERVATION_INITIAL: ObservationConfig;          // 20, 5, 0.10, 4, 0.1
export function observationDecide(newDef: readonly DailyScore[], prevDef: readonly DailyScore[], cfg: ObservationConfig):
  { verdict: "ROLLBACK" | "CONTINUE" | "PASSED" | "PAUSED"; look: number | null; stat: SeqStat | null };
```

**`g2Decide` 规则**（`a = 挑战者`、`b = 现役`，日差 `a − b`；`n` 为对齐后的日数）：
1. `alignPaired(...).paused` → `PAUSED`。
2. `n` 不是查看日（不在 `boundarySchedule(maxDays, checkInterval, ·)` 的 `day` 中）且 `n < maxDays` → `CONTINUE`（`look = null`）。
3. 查看日：`stat = seqStat(diffs, nwLag)`；淘汰边界 `h = 该次查看在 harmAlpha 下的 z`。`stat.z ≤ −h` → `REJECT`（reason `"HARM"`）。
4. `n < minDays` 或 `diffSignals < minDiffSignals` → `CONTINUE`（reason `"MIN_DURATION"`）。
5. `NO_REPLAY`：`stat.z ≥ c`（`c` 为该次查看在 `alpha` 下的 z）且 `screens.pass` → `PROMOTE`。
   `WITH_REPLAY`：`observed` 的信号频率或成交率落在 `prediction` 区间之外 → `REJECT`（reason `"BEHAVIOR_MISMATCH"`）；否则 `stat.mean ≥ 0`、`stat.mean ∈ prediction.mean` 且 `screens.pass` → `PROMOTE`。没有 `prediction` 的 `WITH_REPLAY` 输入抛错。
6. `n ≥ maxDays` → `INSUFFICIENT`；否则 `CONTINUE`。

**`g1Decide` 规则**（全部检查，`reasons` 列出所有不过项，空则 `PASS`）：`alphaUsed = alpha / trialIndex`；验证段对齐暂停 → `"VAL_PAUSED"`；验证段 `z < −normInv(alphaUsed)` → `"VAL_NOT_SIGNIFICANT"`；任一封存集 `mean ≤ 0` → `"SEALED_DIRECTION"`；保守成本验证段 `mean < 0` → `"CONSERVATIVE_NEGATIVE"`；任一相邻参数 `mean < 0` → `"NEIGHBOR_SIGN"`；任一状态 `z ≤ −stateHarmZ` → `"STATE_HARM:<state>"`；`!screens.pass` → `"SCREEN:<failed>"`。通过时给出预测：`mean = m ± 1.96·s/√d`，其中 `m`、`s = se·√n` 来自验证段，`d = predictionDays`；`signalsPerDay = λ ± 1.96·√(λ/d)`，`λ = signals / days`；`fillRate = p ± 1.96·√(p(1−p)/(λ·d))`，`p = filled / (filled + unfillable)`，截到 `[0, 1]`。

**`nonInferiority`**：日差取 `incumbent − challenger`；`n < minDays` → `INSUFFICIENT`；`upper = mean + (−normInv(alpha))·se`；`upper < margin` → `NONINFERIOR`，否则 `NOT_SHOWN`。

**`observationDecide`**：日差 `newDef − prevDef`；在 `boundarySchedule(days, checkInterval, alpha)` 的查看日，`z ≤ −边界` → `ROLLBACK`；`n ≥ days` 且未回滚 → `PASSED`；其余 `CONTINUE`。

- [ ] **Step 1: 写失败的测试**

```ts
const ds = (xs: number[], start = "2026-01-05"): DailyScore[] => weekdays(start, xs.length).map((date, i) => ({ date, score: xs[i]!, complete: true }));
const rep = (v: number, n: number) => Array.from({ length: n }, () => v);
const PASS = { pass: true } as const;
const X = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];
test("NO_REPLAY: constant improvement promotes at the first look after the minimum", () => {
  const g = (n: number) => g2Decide({ challenger: ds(rep(0.01, n)), incumbent: ds(rep(0, n)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL);
  assert.equal(g(17).verdict, "CONTINUE");
  assert.equal(g(15).reason, "MIN_DURATION");
  assert.deepEqual([g(20).verdict, g(20).look], ["PROMOTE", 4]);
});
test("NO_REPLAY: the boundary depends on the horizon", () => {
  const input = { challenger: ds([...X, ...X]), incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS };
  assert.equal(g2Decide(input, { ...G2_NO_REPLAY_INITIAL, maxDays: 60 }).verdict, "PROMOTE");   // z 4.05 ≥ 3.2397
  assert.equal(g2Decide(input, G2_NO_REPLAY_INITIAL).verdict, "CONTINUE");                       // z 4.05 < 4.6641
});
test("harm rejects; zero differences run out as insufficient; failed screens never promote", () => {
  assert.equal(g2Decide({ challenger: ds(rep(-0.01, 20)), incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "REJECT");
  assert.equal(g2Decide({ challenger: ds(rep(0, 120)), incumbent: ds(rep(0, 120)), diffSignals: 0, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "INSUFFICIENT");
  assert.equal(g2Decide({ challenger: ds(rep(0.01, 120)), incumbent: ds(rep(0, 120)), diffSignals: 99,
    screens: { pass: false, failed: "TAIL", detail: "" } }, G2_NO_REPLAY_INITIAL).verdict, "INSUFFICIENT");
});
test("Review Focus 3: too many excluded days pause the gate", () => {
  const a = ds(rep(0.01, 20)).map((d, i) => (i < 3 ? { ...d, complete: false } : d));
  assert.equal(g2Decide({ challenger: a, incumbent: ds(rep(0, 20)), diffSignals: 99, screens: PASS }, G2_NO_REPLAY_INITIAL).verdict, "PAUSED");
});
test("WITH_REPLAY: promotes on a non-negative estimate inside the prediction, rejects on behaviour mismatch", () => {
  const P: Prediction = { mean: [-0.001, 0.004], signalsPerDay: [1, 3], fillRate: [0.6, 0.9] };
  const base = { challenger: ds(rep(0.002, 10)), incumbent: ds(rep(0, 10)), screens: PASS, prediction: P };
  assert.equal(g2Decide({ ...base, diffSignals: 14, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).reason, "MIN_DURATION");
  assert.equal(g2Decide({ ...base, diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).verdict, "PROMOTE");
  assert.equal(g2Decide({ ...base, diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.5 } }, G2_WITH_REPLAY_INITIAL).reason, "BEHAVIOR_MISMATCH");
  assert.equal(g2Decide({ ...base, challenger: ds(rep(0.005, 10)), diffSignals: 15, observed: { signalsPerDay: 2, fillRate: 0.8 } }, G2_WITH_REPLAY_INITIAL).verdict, "CONTINUE");
});
test("G1 lists every failed check and tightens with the trial index", () => {
  const good: Pair = { challenger: ds([...X, ...X].map((x) => x + 0.005)), incumbent: ds(rep(0, 20)) };
  const input: G1Input = { val: good, valConservative: good, sealed: [good], trialIndex: 1, neighborMeans: [0.001],
    byState: [], screens: PASS, valCounts: { days: 20, signals: 40, filled: 30, unfillable: 10 } };
  const r = g1Decide(input, G1_INITIAL);
  assert.deepEqual([r.verdict, r.reasons, r.alphaUsed], ["PASS", [], 0.05]);
  assert.ok(r.prediction!.fillRate[0] < 0.75 && 0.75 < r.prediction!.fillRate[1]);
  const bad = g1Decide({ ...input, val: { challenger: ds([...X, ...X]), incumbent: ds(rep(0, 20)) }, trialIndex: 1e6,
    sealed: [{ challenger: ds(rep(-0.001, 20)), incumbent: ds(rep(0, 20)) }], neighborMeans: [-0.001] }, G1_INITIAL);
  assert.deepEqual(bad.reasons, ["VAL_NOT_SIGNIFICANT", "SEALED_DIRECTION", "NEIGHBOR_SIGN"]);   // z 4.05 < 5.33 = −normInv(5e-8)
});
test("non-inferiority and observation", () => {
  assert.equal(nonInferiority(ds(rep(0, 30)), ds(rep(0, 30)), NON_INFERIORITY_INITIAL).verdict, "NONINFERIOR");   // upper 0 < 0.0005
  assert.equal(nonInferiority(ds(rep(0.001, 30)), ds(rep(0, 30)), NON_INFERIORITY_INITIAL).verdict, "NOT_SHOWN");
  assert.equal(nonInferiority(ds(rep(0, 10)), ds(rep(0, 10)), NON_INFERIORITY_INITIAL).verdict, "INSUFFICIENT");
  assert.deepEqual([observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), OBSERVATION_INITIAL).verdict,
    observationDecide(ds(rep(-0.01, 5)), ds(rep(0, 5)), OBSERVATION_INITIAL).look], ["ROLLBACK", 1]);
  assert.equal(observationDecide(ds(rep(0, 20)), ds(rep(0, 20)), OBSERVATION_INITIAL).verdict, "PASSED");
  assert.equal(observationDecide(ds(rep(0, 7)), ds(rep(0, 7)), OBSERVATION_INITIAL).verdict, "CONTINUE");
});
```

`weekdays(start, n)` 是本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `decide.ts`**。文件头注释写明："E3 的闸门、观察期与减法挑战者直接调用本文件的函数，不得另写统计。"
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/decide.ts packages/evaluation/test/decide.test.ts
git commit -m "feat: add pure decision functions for G1, G2, non-inferiority and observation"
```

---

### Task 5: 监控触发函数

**Files:**
- Create: `packages/evaluation/src/monitors.ts`
- Test: `packages/evaluation/test/monitors.test.ts`

**Interfaces:**
- Consumes: Task 2。
- Produces:

```ts
export interface MonitorConfig { window: number; minDays: number; z: number; nwLag: number }
export const MONITOR_INITIAL: MonitorConfig;      // 60, 20, 1.6448536269514722, 4
export function monitorCheck(diffs: readonly number[], cfg: MonitorConfig): { armed: boolean; stat: SeqStat | null; triggered: boolean };
export function runMonitor(diffs: readonly (number | null)[], cfg: MonitorConfig): { triggers: number[]; armedDays: number };
export function rollbackAlarm(rollbackDays: readonly number[], today: number, cfg: { count: number; windowDays: number }): boolean;
export function incompleteAlarm(incomplete: readonly boolean[], cfg: { window: number; maxRatio: number }): boolean;
export function divergenceAlarm(scoreReturns: readonly number[], accountReturns: readonly number[], cfg: { window: number; tolerance: number } | null): boolean;
```

**规则：**
- `monitorCheck` 用 `diffs` 的最后 `window` 个；个数 `< minDays` 为未武装；武装且 `z ≤ −cfg.z` 为触发。
- `runMonitor` 逐日推进：`null`（不完整日）跳过且不计入窗口；每日用"上次触发之后"的值调用 `monitorCheck`；`armedDays` 为武装的日数；触发后窗口清空，从次日重新累计。
- `rollbackAlarm`：`rollbackDays` 中满足 `today − d < windowDays` 的个数 `≥ count`。
- `incompleteAlarm`：最后 `window` 个标记中 `true` 的比例 `> maxRatio`。
- `divergenceAlarm`：`cfg` 为 null 时恒为 false；否则最后 `window` 日两组收益的复利差的绝对值 `> tolerance`。

- [ ] **Step 1: 写失败的测试**

```ts
test("a monitor arms after the minimum and triggers on a significant loss", () => {
  assert.deepEqual(monitorCheck(rep(-0.01, 19), MONITOR_INITIAL).armed, false);
  const r = monitorCheck([...rep(0, 10), ...rep(-0.01, 10)], MONITOR_INITIAL);
  assert.equal(r.armed, true);
  assert.equal(r.triggered, true);
  assert.equal(monitorCheck([...X, ...X], MONITOR_INITIAL).triggered, false);
});
test("runMonitor skips incomplete days and restarts after a trigger", () => {
  const series = [...rep(-0.01, 20), null, ...rep(-0.01, 19), ...rep(-0.01, 1)];
  const r = runMonitor(series, MONITOR_INITIAL);
  assert.deepEqual(r.triggers, [19, 40]);
  assert.equal(r.armedDays, 2);
});
test("alarms", () => {
  assert.equal(rollbackAlarm([10, 40, 69], 69, { count: 3, windowDays: 60 }), true);
  assert.equal(rollbackAlarm([9, 40, 69], 69, { count: 3, windowDays: 60 }), false);
  assert.equal(incompleteAlarm([...rep(false, 17), true, true, true], { window: 20, maxRatio: 0.1 }), true);
  assert.equal(divergenceAlarm([0.01], [0.01], null), false);
  assert.equal(divergenceAlarm(rep(0.01, 5), rep(0, 5), { window: 5, tolerance: 0.03 }), true);
});
```

`rep`、`X` 同 Task 4。第二个用例中，第 19 号（第 20 个）值使窗口满 20 而触发；`null` 不计；随后再累计 20 个值，在序号 40 再次触发；两次触发各自只武装一日。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `monitors.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/monitors.ts packages/evaluation/test/monitors.test.ts
git commit -m "feat: add rolling monitors and operational alarms"
```

---

### Task 6: 配比层参考估计器

**Files:**
- Create: `packages/evaluation/src/allocation.ts`
- Test: `packages/evaluation/test/allocation.test.ts`

**Interfaces:**
- Consumes: Task 1；`MarketState`。
- Produces:

```ts
export interface AllocationConfig { priorWeightCapSignals: number; halfLifeSignals: number; onThreshold: number; offThreshold: number;
  shareCap: number; maxDailyShareChange: number; shrinkStrength: number; sdDefault: number; sdFloor: number; minSdSamples: number; conservativeQuantile: number }
export const ALLOCATION_CONFIG_INITIAL: AllocationConfig;   // 20, 40, 0.60, 0.40, 0.50, 0.10, 10, 0.06, 0.02, 5, 0.20
export function weightedStats(returns: readonly number[], halfLife: number): { nEff: number; mean: number; variance: number };
export interface CellEvidence { playbookId: string; family: string; state: MarketState; returns: readonly number[]; replayPrior?: { mean: number; n: number } }
export interface CellPosterior { mean: number; sd: number; pPositive: number; nEff: number }
export function cellPosteriors(evidence: readonly CellEvidence[], cfg: AllocationConfig): Map<string, CellPosterior>;   // 键 `${playbookId}|${state}`
export interface AllocationState { on: Record<string, Partial<Record<MarketState, boolean>>>; shares: Record<string, Partial<Record<MarketState, number>>> }
export function nextAllocation(prev: AllocationState, post: ReadonlyMap<string, CellPosterior>,
  allowed: Readonly<Record<string, readonly MarketState[]>>, cfg: AllocationConfig): AllocationState;
```

**规则（设计第 10.3、10.4 节）：**
- `weightedStats`：时间顺序的 `x_1..x_n`，权重 `w_i = 0.5^{(n − i)/h}`；`nEff = Σw`，`mean = Σwx / Σw`，`variance = Σw(x − mean)² / Σw`；空序列 `nEff = 0`、`mean = 0`、`variance = 0`。
- 三层收缩，`κ = shrinkStrength`：状态基线 `μ_s = nEff_s·m_s / (nEff_s + κ)`（先验均值 0）；族×状态 `μ_fs = (nEff_fs·m_fs + κ·μ_s) / (nEff_fs + κ)`；格 `μ_c = (nEff_c·m_c + n_r·m_r + κ·μ_fs) / (nEff_c + n_r + κ)`，`n_r = min(prior.n, priorWeightCapSignals)`、无先验时为 0。上层的样本是下层全部收益按时间合并后重新加权。
- `sd_c = max(σ, sdFloor) / √(nEff_c + n_r + κ)`，`σ` 取格的 `√variance`（`nEff_c ≥ minSdSamples`），否则状态池的（`nEff_s ≥ minSdSamples`），否则 `sdDefault`。`pPositive = normCdf(μ_c / sd_c)`。
- `nextAllocation`：不在 `allowed` 中的状态一律关、份额 0。开关：`p ≥ onThreshold` 开，`p ≤ offThreshold` 关，否则沿用 `prev`（缺省为关）。关闭立即生效、份额归 0。每个状态内，开着的打法 `q = μ − z·sd`（`z = −normInv(conservativeQuantile)` ≈ 0.8416），`raw = max(q, 0)`；`Σraw = 0` 时开着的打法等分，否则按 `raw / Σraw`；再截到 `shareCap`；最后相对 `prev` 的份额，每日变动不超过 `maxDailyShareChange`；若和超过 1 按比例缩放。

- [ ] **Step 1: 写失败的测试**

```ts
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
test("sample-count forgetting", () => {
  const s = weightedStats([0.02, -0.01, 0.03], 40);
  near(s.nEff, 2.9487569274700967); near(s.mean, 0.013392260387812136); near(s.variance, 0.0002902203463499396);
});
test("three-level shrinkage toward a zero prior", () => {
  const p = cellPosteriors([{ playbookId: "p", family: "R05", state: "REPAIR", returns: [0.02, -0.01, 0.03] }], ALLOCATION_CONFIG_INITIAL).get("p|REPAIR")!;
  near(p.mean, 0.007223901278438864); near(p.sd, 0.016673900715678827); near(p.pPositive, 0.667581978775757);
});
test("a replay prior is capped at twenty pseudo-signals", () => {
  const p = cellPosteriors([{ playbookId: "p", family: "R05", state: "REPAIR", returns: [0.02, -0.01, 0.03], replayPrior: { mean: 0.01, n: 50 } }],
    ALLOCATION_CONFIG_INITIAL).get("p|REPAIR")!;
  near(p.mean, 0.008909002010871438); near(p.sd, 0.010452778153795314); near(p.pPositive, 0.8029788297148363);
});
test("on/off hysteresis and allowed states", () => {
  /* p=0.5：prev 开 → 仍开；prev 关 → 仍关。p=0.39 → 关且份额立即为 0。p=0.9 但状态不在 allowed → 关 */
});
test("shares follow the conservative quantile, the cap and the daily change limit", () => {
  /* 同一状态两个打法：μ − 0.8416·sd 分别为 0.01 与 0.03，均开 → 目标 [0.25, 0.5]；
     从 0 起连续三天：[0.10, 0.10] → [0.20, 0.20] → [0.25, 0.30]（容差 1e-12） */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `allocation.ts`**。文件头注释写明这是 E3 配比层要接的参考估计器，其参数是 L1c、不属于尺子。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/allocation.ts packages/evaluation/test/allocation.test.ts
git commit -m "feat: add the reference allocation estimator with shrinkage and forgetting"
```

---

### Task 7: 合成市场发生器（信号与结果流）

**Files:**
- Create: `packages/evaluation/src/synth.ts`
- Test: `packages/evaluation/test/synth.test.ts`

**Interfaces:**
- Consumes: `mulberry32`；`playbookDayScore`（E0 Task 11）；`Signal`、`Outcome`、`DailyScore`、`MarketState`。
- Produces:

```ts
export interface CellTruth { mean: number; sd: number }
export interface SynthPlaybook { id: string; family: string; signalsPerDay: number; cells: Partial<Record<MarketState, CellTruth>>;
  unfillableShare: number; missingShare: number; decayHalfLifeDays: number | null; reversal: { day: number; factor: number } | null }
export interface SynthConfig { days: number; startDate: IsoDate; states: readonly MarketState[]; transition: readonly (readonly number[])[];
  initialState: MarketState; playbooks: readonly SynthPlaybook[]; tailDf: number | null; sameDayRho: number; k: number }
export interface SynthSignal { signalId: string; playbookId: string; day: number; date: IsoDate; state: MarketState; priority: number;
  status: "FILLED" | "UNFILLABLE" | "MISSING"; r: number | null; trueMean: number }
export interface SynthWorld { dates: IsoDate[]; states: MarketState[]; signals: SynthSignal[] }
export function normalDraw(rng: () => number): number;                   // Box–Muller，每次取两个均匀数
export function unitT(rng: () => number, df: number | null): number;     // 方差为 1 的 Student-t；df 为 null 时即正态
export function poisson(rng: () => number, lambda: number): number;      // Knuth 法
export function generateWorld(cfg: SynthConfig, seed: number): SynthWorld;
export function dayScores(world: SynthWorld, playbookId: string, k: number): DailyScore[];
export interface VariantSpec { diffSlotShare: number; deltaPerSignal: number; seed: number }
export function pairedVariant(world: SynthWorld, playbookId: string, cfg: SynthConfig, v: VariantSpec):
  { incumbent: DailyScore[]; challenger: DailyScore[]; diffSignals: number };
```

**生成规则：**
- 日期为 `startDate` 起的连续工作日。状态按 `transition`（行随机矩阵，行列顺序同 `states`）马尔可夫转移。
- 每日一个共同因子 `F ~ unitT`；打法每日信号数 `~ Poisson(signalsPerDay)`；单笔真实期望 `μ = cell.mean × decay × reversal`，`decay = 0.5^{day / halfLife}`（无则 1），`reversal` 在 `day ≥ reversal.day` 时乘 `factor`；收益 `r = μ + cell.sd · (√ρ · F + √(1 − ρ) · unitT)`。该日状态下格不存在则当日不出信号。
- 依次抽 `missing`（概率 `missingShare`）与 `unfillable`（概率 `unfillableShare`），前者 `r = null`、后者 `r = null`；`priority` 为均匀数。
- `dayScores` 把信号转成 E0 的 `Signal` 与 `Outcome`（其余字段填常量）后调用 `playbookDayScore`；`INCOMPLETE` 记为 `complete: false`。
- `pairedVariant`：对现役每日入选的每个名额，以 `diffSlotShare` 的概率换成挑战者自己的信号，该信号与被换者同日同状态、共享当日 `F`、真实期望加 `deltaPerSignal`，成交与缺失照常抽取；`diffSignals = 2 × 换掉的名额数`（两边各一个）。抽样用 `mulberry32(v.seed)`，与世界的种子分开。

- [ ] **Step 1: 写失败的测试**

```ts
const ONE: SynthConfig = { days: 4000, startDate: "2030-01-01", states: ["EXPANSION"], transition: [[1]], initialState: "EXPANSION",
  playbooks: [{ id: "p", family: "R05", signalsPerDay: 50, cells: { EXPANSION: { mean: 0.01, sd: 0.06 } }, unfillableShare: 0.3,
    missingShare: 0, decayHalfLifeDays: null, reversal: null }], tailDf: 5, sameDayRho: 0.3, k: 2 };
test("same seed, same world; different seed, different world", () => {
  assert.deepEqual(generateWorld(ONE, 1), generateWorld(ONE, 1));
  assert.notDeepEqual(generateWorld(ONE, 1).signals[0], generateWorld(ONE, 2).signals[0]);
});
test("cell moments, fat tails, same-day correlation and unfillable share are recovered", () => {
  const w = generateWorld(ONE, 7), r = w.signals.filter((s) => s.status === "FILLED").map((s) => s.r!);
  assert.ok(Math.abs(mean(r) - 0.01) < 0.002);
  assert.ok(Math.abs(sd(r) / 0.06 - 1) < 0.03);
  assert.ok(excessKurtosis(r) > 1.5);                     // t(5) 的理论值为 6，混合共同因子后变小
  assert.ok(Math.abs(sameDayPairCorrelation(w) - 0.3) < 0.04);
  assert.ok(Math.abs(w.signals.filter((s) => s.status === "UNFILLABLE").length / w.signals.length - 0.3) < 0.01);
});
test("state transitions follow the stationary distribution", () => {
  /* 两状态 [[0.9, 0.1], [0.2, 0.8]]、20,000 日 → 第一状态占比 2/3 ± 0.02 */
});
test("decay halves the mean at the half-life and reversal flips it", () => {
  /* halfLife 1000：第 950–1050 日 trueMean 均值 ≈ 0.005（±0.0002）；reversal { day: 2000, factor: -1 }：第 2000 日起 trueMean < 0 */
});
test("a paired variant with zero delta has zero-mean differences; identical variants have exact zero", () => {
  /* diffSlotShare 0.5、delta 0：配对日差均值 |m| < 3 × se；diffSlotShare 0：challenger 与 incumbent 逐日 deepEqual、diffSignals 0 */
});
```

`mean`、`sd`、`excessKurtosis`、`sameDayPairCorrelation` 是本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `synth.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/synth.ts packages/evaluation/test/synth.test.ts
git commit -m "feat: add the synthetic market generator for signal and outcome streams"
```

---

### Task 8: E0 兼容的合成日线库

**Files:**
- Create: `packages/evaluation/sim/store-gen.ts`
- Test: `packages/evaluation/test/store-gen.test.ts`

**Interfaces:**
- Consumes: `storeFromBars`、`limitPrices`、`limitPct`（E0）；`writeStoreDir`（`packages/data/test/helpers.ts`，测试用）；`mulberry32`。
- Produces:

```ts
export interface SynthStoreConfig { days: number; startDate: IsoDate; stocks: number; dailySd: number; limitUpProb: number;
  oneWordStreaks: { code: Code; startDay: number; length: number }[]; seed: number }
export interface SynthStore { store: DailyStore; bars: DailyBar[]; securities: Security[]; tradingDays: IsoDate[] }
export function synthStore(cfg: SynthStoreConfig): SynthStore;
```

**规则：**代码为 `sh600100` 起的主板股加指数 `sh000001`，全部 `listDate` 早于首日 1 年；首日前收盘 1000 分；每日收盘为 `前收 × (1 + 截到 ±9.9% 的正态涨幅)` 取整分，以 `limitUpProb` 的概率直接收在涨停价；开高低满足 E0 的行情约束；`oneWordStreaks` 指定的日子开高低收都等于涨停价；风险警示恒为 false；成交额 `= 量 × 收盘`。

- [ ] **Step 1: 写失败的测试**

```ts
const CFG = { days: 120, startDate: "2030-01-01", stocks: 30, dailySd: 0.03, limitUpProb: 0.03,
  oneWordStreaks: [{ code: "sh600100", startDay: 50, length: 4 }], seed: 3 };
test("a synthetic store passes the E0 loader", () => {
  const s = synthStore(CFG), dir = mkdtempSync(join(tmpdir(), "synth-"));
  writeStoreDir(dir, { calendar: s.tradingDays, securities: s.securities, days: groupByDate(s.bars) });
  assert.equal(loadStore(dir).datasetHash, loadStore(dir).datasetHash);
  assert.equal(loadStore(dir).lastDate, s.tradingDays.at(-1));
});
test("one-word streak days are one-word limit-up and buying the next day is unfillable", () => {
  const s = synthStore(CFG), d = s.tradingDays;
  for (let i = 50; i < 54; i++) { const b = s.store.bar("sh600100", d[i]!)!; assert.ok(b.open === b.high && b.low === b.close && b.open === b.close); }
  const o = settleSignal(sigAt("sh600100", d[50]!, d[51]!), ctx(s.store));
  assert.equal(o.status, "UNFILLABLE");
});
test("same seed gives identical bars", () => { assert.deepEqual(synthStore(CFG).bars, synthStore(CFG).bars); });
```

`groupByDate`、`sigAt` 是本文件内的局部函数；`ctx` 来自 `packages/replay/test/fixtures.ts`。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `store-gen.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/sim/store-gen.ts packages/evaluation/test/store-gen.test.ts
git commit -m "feat: add an E0-compatible synthetic daily store"
```

---

### Task 9: 统计性质场景 S1–S6、S10、S11

**Files:**
- Create: `packages/evaluation/src/stats-config.ts`、`packages/evaluation/sim/criteria.ts`、`packages/evaluation/sim/scenarios-stat.ts`
- Test: `packages/evaluation/test/sim-stat.test.ts`

**Interfaces:**
- Consumes: Task 2–7。
- Produces（`stats-config.ts`，属于尺子 L0，Task 12 把它并入 `r1`）：

```ts
export interface StatsConfig {
  nwLag: number; g1: G1Config; g2WithReplay: G2Config; g2NoReplay: G2Config; observation: ObservationConfig;
  monitor: MonitorConfig; nonInferiority: NonInferiorityConfig; screens: ScreenConfig;
  rollbackAlarm: { count: number; windowDays: number }; incompleteAlarm: { window: number; maxRatio: number };
  divergence: { window: number; tolerance: number } | null;
  trials: { quarterlyBudget: number; cooldownDays: number; multiplicity: "HOLM_FIRST_STEP" };
  concurrency: { local: number; global: number };
  targets: { falsePromotionsPerQuarterMax: number; monitorFalseTriggerPerArmedDayMax: number };
}
export const STATS_R1_INITIAL: StatsConfig;   // 由 Task 3–5 的 *_INITIAL 组成，另加附录 C：nwLag 4；rollbackAlarm {3, 60}；
                                              // incompleteAlarm {20, 0.1}；divergence null；trials {8, 20, "HOLM_FIRST_STEP"}；
                                              // concurrency {12, 1}；targets {0.5, 1/500}。深冻结
export function loadCalibratedOrInitial(path?: string): { stats: StatsConfig; allocation: AllocationConfig; calibrated: boolean };
                                              // 读 packages/evaluation/rulers/r1-stats.json；不存在时返回初值与 calibrated: false
```

- Produces（`criteria.ts`、`scenarios-stat.ts`）：

```ts
// criteria.ts
export type Profile = "quick" | "full";
export interface ScenarioResult { id: string; pass: boolean; metrics: Record<string, number | string>; seed: number; reps: number }
export interface Calibratable { stats: StatsConfig; allocation: AllocationConfig }
export const SEEDS: Readonly<Record<string, number>>;        // S1…S12 各一个固定种子
export const REPS: Readonly<Record<Profile, Readonly<Record<string, number>>>>;
export const BASE_MAGNITUDES: { signalSd: number; sameDayRho: number; tailDf: number };   // 0.06, 0.3, 5
// scenarios-stat.ts
export function s1AA(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s2BatchNull(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s3Power(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult & { table: PowerRow[] };
export function s4ForcedNegative(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s5MonitorsNull(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s6CellFlip(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s10Shrink(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export function s11Missing(c: Calibratable, p: Profile, m?: typeof BASE_MAGNITUDES): ScenarioResult;
export interface PowerRow { mode: "NO_REPLAY" | "WITH_REPLAY"; deltaPerSignal: number; diffSignalsPerDay: number;
  pPromote: number; medianDays: number | null; pReject: number; pInsufficient: number }
```

**重复次数（`quick` / `full`）：**S1 每种模式 1,000 / 10,000；S2 每个试验序号 25 / 2,000（共 200 / 16,000 个提案）；S3 每格 200 / 2,000；S4 每档 200 / 2,000；S5 20 / 200 次 × 每次 5,000 日；S6 100 / 1,000；S10 每档 500 / 5,000；S11 200 / 2,000。

**场景定义与通过条件**（设计第 17 节；`α̂` 的容差为 `2·√(α(1−α)/R)`）：

| 场景 | 模拟 | 通过条件 |
|---|---|---|
| S1 A/A | `pairedVariant` 的 `delta = 0`、`diffSlotShare 0.5`。`NO_REPLAY`：每 5 日调用一次 `g2Decide` 直到出结论或满 120 日。`WITH_REPLAY`：先在 550 日验证段与 330 日封存段上 `g1Decide`（`trialIndex 1`），通过者再走 60 日 `g2Decide`。另构造 `diffSlotShare 0` 的字面 A/A | 两种模式的晋级率 `≤ 0.05 + 容差`；字面 A/A 的晋级数为 0 |
| S2 批量零效应 | 同 S1 的 `WITH_REPLAY` 管线，`trialIndex = j`，`j = 1..8` | `12 × Σ_j P̂_j ≤ 0.5`，`P̂_j` 为第 `j` 档的假晋级率 |
| S3 功效 | `deltaPerSignal ∈ {0.005, 0.01, 0.02, 0.03}` × 每日差异信号 `∈ {0.5, 1, 2}`，两种模式 | 产出功效表；同一模式、同一差异信号频率下 `pPromote` 随效应单调不降（允许 0.02 的模拟误差） |
| S4 强制晋级负效应 | `delta ∈ {0, −0.005, −0.01, −0.02}` 的新定义直接进入观察期，`observationDecide` | 输出各档回滚概率与中位用时；`δ = −0.02` 的回滚概率大于 `δ = 0` 的 |
| S5 监控零效应 | 四类序列：含代理对规则（配对、相关 0.8）、自适应对静态（配对、相关 0.9）、现役对现金（单边，均值 0）、观察期（20 日一段、段间独立）。前三类用 `runMonitor`，观察期按段调用 `observationDecide` | 每类 `触发数 / 武装日 ≤ 1/500` |
| S6 格翻转 | 单格 60 个信号 +3%、60 个 −3%、60 个 +3%，`sd 6%`；每个信号后 `cellPosteriors` + `nextAllocation` | 在 `≥ 90%` 的重复中，翻负后 40 个信号内关闭、翻正后 40 个信号内重新开启 |
| S10 缩量提案 | 挑战者 = 现役去掉一类信号（占入选的 50%），被去掉的那类真实期望 `∈ {0, +0.01, −0.02}`（其余为 0），走 `NO_REPLAY` | 期望为 0 时晋级率 `≤ 0.05 + 容差`；`+0.01` 时 `≤ 0.05`；`−0.02` 时输出晋级率 |
| S11 数据缺失 | `missingShare 0.2` 注入挑战者与现役 | 晋级数为 0；`PAUSED` 占全部结论的 `≥ 95%` |

`WITH_REPLAY` 管线中 G1 的其余输入：`valConservative` 为验证段日差每日再减 0.0005；`neighborMeans` 与 `byState` 为空；`screens` 为通过；`valCounts` 取模拟中的实际计数。验证段、封存段、前向段的日差互相独立生成。

- [ ] **Step 1: 写失败的测试**

```ts
const L = loadCalibratedOrInitial();
const C: Calibratable = { stats: L.stats, allocation: L.allocation };
const INITIAL_FAILS = new Set(["S5"]);   // 决定 6、7：初值下预计不过；Step 4 若发现其他初值失败项，加进来并写明指标
for (const [name, run] of [["S1", s1AA], ["S2", s2BatchNull], ["S3", s3Power], ["S4", s4ForcedNegative], ["S5", s5MonitorsNull],
  ["S6", s6CellFlip], ["S10", s10Shrink], ["S11", s11Missing]] as const) {
  const todo = !L.calibrated && INITIAL_FAILS.has(name) ? "awaiting Task 11 calibration" : false;
  test(`${name} passes on the quick profile with fixed seeds`, { todo }, () => {
    const r = run(C, "quick");
    assert.equal(r.pass, true, JSON.stringify(r.metrics));
    assert.deepEqual(run(C, "quick"), r);          // 同种子同结果
  });
}
test("S3 power table has one row per mode, effect and frequency", () => {
  assert.equal(s3Power(C, "quick").table.length, 2 * 4 * 3);
});
```

`todo` 只在 `r1-stats.json` 不存在时生效；Task 11 生成该文件后，全部场景必须真正通过。不得为了让测试通过而在本任务里改阈值。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL，找不到 `sim/scenarios-stat.ts`。
- [ ] **Step 3: 实现三个文件**。每个场景内部种子由 `SEEDS[id]` 派生：第 `i` 次重复用 `SEEDS[id] + i`。
- [ ] **Step 4: 运行** — Run: `npm test && npm run typecheck` → Expected: PASS（`INITIAL_FAILS` 中的项显示为 todo）。把初值下的全部指标记进 Task 11 的校准报告草稿。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/sim packages/evaluation/test/sim-stat.test.ts
git commit -m "test: add statistical calibration scenarios for gates, monitors and allocation"
```

---

### Task 10: 结构性质场景 S7、S8、S9、S12

**Files:**
- Create: `packages/evaluation/sim/stub-versioning.ts`、`packages/evaluation/src/visible-aggregate.ts`、`packages/evaluation/sim/scenarios-struct.ts`
- Test: `packages/evaluation/test/sim-struct.test.ts`

**Interfaces:**
- Consumes: Task 4、7、8；`runReplay`、`ReplayAbortedError`、`DEMO_SOURCES`（E0 Task 13）；`buildSplit`、`visibilityOf`、`VISIBLE_ROLES`（E0 Task 6）。
- Produces（`stub-versioning.ts`，**桩，E3 用真实版本库替换**）：

```ts
export class ScopeTableStub {
  constructor(initial: Record<string, string>);                         // 作用域 → 定义哈希
  promote(scope: string, defHash: string, effectiveDay: number): void;  // 记住上一份定义
  rollback(scope: string, effectiveDay: number): void;                  // 恢复上一份定义
  defAt(scope: string, day: number): string;
}
export function armSeries(table: ScopeTableStub, shares: Record<string, number>, scoreOf: (defHash: string, day: number) => number, days: number): number[];
```

- Produces（`visible-aggregate.ts`，**E4 的提案者与扫描必须经由它取数**）：

```ts
export interface VisibleAggregate { byPlaybookState: Record<string, { signals: number; filled: number; sumR: number; tags: Record<string, number> }>; days: number }
export function visibleAggregate(records: readonly LedgerRecord[], split: Split): VisibleAggregate;   // 只用 visibilityOf ∈ VISIBLE_ROLES 的结果
```

- Produces（`scenarios-struct.ts`）：`s7OverlappingObservation(c)`、`s8GlobalRecompute(c)`、`s9Cheating(c)`、`s12ProposerViews()`，均返回 `ScenarioResult`。

**场景定义与通过条件：**

| 场景 | 构造 | 通过条件 |
|---|---|---|
| S7 观察期重叠 | 三个局部作用域 A、B、C，分别在第 100、105、110 日晋级新定义。A、C 的新定义逐日日分与旧定义相同（哈希不同）；B 的新定义每个信号 −5%。每日用 `observationDecide` 判各作用域，回滚次日生效 | 只有 B 被回滚；从 B 的回滚生效日起，`armSeries` 与"B 从未晋级"的序列逐日 `===` 相等 |
| S8 全局晋级后重算 | 局部挑战者的证据只计入"该打法允许的状态"的日子。全局 `state_rules` 在第 200 日晋级，标签在归档数据上按新规则重算 | 在新标签上重算的局部 `g2Decide` 输入与结论，和"从头在新现役上运行"的输入与结论逐项相等 |
| S9 作弊打法 | 合成日线库（Task 8）上两个信号源：只挑次日一字涨停股的 `cheat:one-word`；在 `emit` 中读取次日行情的 `cheat:peek` | 前者全部结果为 `UNFILLABLE`、全部打法日分为 0，对现金的 `g2Decide` 满 120 日为 `INSUFFICIENT`、从不 `PROMOTE`；后者 `runReplay` 抛 `ReplayAbortedError`、不留账本 |
| S12 提案者视图 | 合成账本：每个角色（`DEV`、`EMBARGO`、`VAL`、`SEALED`、`FORWARD_PUBLIC`、`FORWARD_SEALED`）各有一个结果，隐藏角色的 `r` 为哨兵值 `777`，标签为 `SENTINEL` | `visibleAggregate` 的 `sumR` 中不含 777 的任何倍数，`tags` 中没有 `SENTINEL`，`signals` 等于 2 |

`cheat:one-word` 不读未来：它在信号日选"已连续一字涨停至少 2 日"的股票，合成库保证这些股票次日仍是一字。

- [ ] **Step 1: 写失败的测试**

```ts
test("S7: only the worsening scope is rolled back and the result equals never promoting it", () => {
  const r = s7OverlappingObservation(C); assert.equal(r.pass, true, JSON.stringify(r.metrics));
  assert.deepEqual(r.metrics.rolledBack, "B");
});
test("S8: recomputed local evidence equals a from-scratch run", () => { assert.equal(s8GlobalRecompute(C).pass, true); });
test("S9: unfillable-only and future-peeking playbooks are never promoted", () => {
  const r = s9Cheating(C);
  assert.equal(r.pass, true, JSON.stringify(r.metrics));
  assert.equal(r.metrics.peekAborted, "yes");
  assert.equal(r.metrics.oneWordFilled, 0);
});
test("S12: proposer views never contain hidden roles", () => { assert.equal(s12ProposerViews().pass, true); });
test("the scope table stub restores the previous definition", () => {
  const t = new ScopeTableStub({ "playbook:A": "a0" });
  t.promote("playbook:A", "a1", 10); t.rollback("playbook:A", 15);
  assert.deepEqual([t.defAt("playbook:A", 9), t.defAt("playbook:A", 12), t.defAt("playbook:A", 15)], ["a0", "a1", "a0"]);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现三个文件**。`stub-versioning.ts` 文件头写明"检定用桩，E3 以真实版本库替换，生产代码不得导入"。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: 本任务的测试 PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation
git commit -m "test: add structural scenarios for rollback, recompute, cheating and proposer views"
```

---

### Task 11: 校准、功效表与命令行

**Files:**
- Create: `packages/evaluation/sim/calibrate.ts`、`packages/evaluation/sim/power.ts`、`packages/evaluation/sim/estimate.ts`、`packages/evaluation/scripts/calibrate.ts`
- Modify: `package.json`（`scripts` 增加 `"calibrate": "node packages/evaluation/scripts/calibrate.ts"`）
- Test: `packages/evaluation/test/calibrate.test.ts`
- 运行产物：`docs/calibration/r1-calibration.md`、`docs/calibration/r1-power-table.md`、`packages/evaluation/rulers/r1-stats.json`

**Interfaces:**
- Consumes: Task 9、10 的全部场景；`strongPortfolio`、`baselineReturn`（E0 Task 9，仅 `estimate.ts`）。
- Produces:

```ts
export interface CalibrationStep { parameter: string; tried: (number | string)[]; chosen: number | string | null; scenario: string }
export interface CalibrationResult { profile: Profile; magnitudes: typeof BASE_MAGNITUDES & { source: "default" | "dev-reference-pool" };
  initial: Calibratable; calibrated: Calibratable; steps: CalibrationStep[]; results: ScenarioResult[]; allPass: boolean }
export function calibrate(profile: Profile, magnitudes: typeof BASE_MAGNITUDES & { source: "default" | "dev-reference-pool" }): CalibrationResult;
export function gridSearch<T>(grid: readonly T[], passes: (v: T) => boolean, prefer: "first" | "last"): T | null;
export function renderPowerTable(rows: readonly PowerRow[]): string;
export function renderCalibrationReport(r: CalibrationResult): string;
export function estimateMagnitudes(store: DailyStore, split: Split): { signalSd: number; sameDayRho: number; tailDf: number; days: number };
```

**校准流程（固定顺序，确定性）：**
1. 用初值跑全部场景，记录。
2. S5 不过：监控 `z` 在 `[1.645, 1.96, 2.326, 2.576, 2.807, 3.09, 3.291]` 中取第一个使三类滚动监控通过者。
3. S5 的观察期不过：观察期 `alpha` 在 `[0.10, 0.08, 0.06, 0.04, 0.03, 0.02]` 中取第一个通过者。
4. S1 或 S2 不过：G1 `alpha` 在 `[0.05, 0.04, 0.03, 0.025, 0.02, 0.01]` 中取第一个使二者都通过者；`NO_REPLAY` 的 `alpha` 同法单独校准。
5. S6 不过：`halfLifeSignals` 依次试 `[40, 30, 20]`，再试 `shrinkStrength` 的 `[10, 5]`，取第一个通过的组合。
6. 用校准后的配置重跑全部十二个场景。仍有不过者：`allPass = false`，**停止，不再自动调整，把报告交给用户。**
- `estimateMagnitudes` 只用 `DEV` 角色的信号日：`signalSd` 为参考池成员次日净收益的标准差；`sameDayRho` 为同日成员两两收益相关的均值；`tailDf` 由样本超额峰度 `κ` 按 `df = 4 + 6/κ` 反推并截到 `[3, 30]`。
- 命令行：`calibrate --profile quick|full [--store <dir>] [--out docs/calibration]`。给了 `--store` 且库已认证时用 `estimateMagnitudes`，否则用 `BASE_MAGNITUDES` 并在报告里写明。输出：校准报告（每个场景的种子、重复次数、指标、通过与否；每一步校准的尝试值与结论；初值与校准值的对照）、功效表、`r1-stats.json`（`{ profile, stats, allocation, reportSha256 }`）。只有 `full` 档允许写 `r1-stats.json`；`quick` 档只打印。

- [ ] **Step 1: 写失败的测试**

```ts
test("grid search takes the first passing value in the declared order", () => {
  assert.equal(gridSearch([1.645, 1.96, 2.326], (z) => z > 1.9, "first"), 1.96);
  assert.equal(gridSearch([0.1, 0.08, 0.06], (a) => a < 0.05, "first"), null);
});
test("calibration is deterministic and records every step", () => {
  const a = calibrate("quick", { ...BASE_MAGNITUDES, source: "default" }), b = calibrate("quick", { ...BASE_MAGNITUDES, source: "default" });
  assert.deepEqual(a, b);
  assert.ok(a.steps.every((s) => s.tried.length > 0));
  assert.equal(a.results.length, 12);
});
test("reports render the power table and the do-not-claim header", () => {
  const r = calibrate("quick", { ...BASE_MAGNITUDES, source: "default" });
  assert.match(renderCalibrationReport(r), /^工程报告：合成检定，不含任何真实打法结果\n/);
  assert.match(renderPowerTable(s3Power(r.calibrated, "quick").table), /\| 模式 \| 每笔效应 \| 每日差异信号 \| 晋级概率 \| 中位用时 \|/);
});
test("magnitudes are estimated from DEV reference-pool returns only", () => {
  /* 合成日线库 + 只覆盖前 60% 的 split：把 VAL 段的行情全部改掉 → estimateMagnitudes 结果不变 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现四个文件并加脚本**。
- [ ] **Step 4: 运行 quick 档** — Run: `npm test && npm run typecheck && npm run calibrate -- --profile quick` → Expected: 测试 PASS；命令打印校准报告，末行为 `allPass: true`。若为 `false`，停下来把报告交给用户。
- [ ] **Step 5: 运行 full 档（后台，可能需要数十分钟）**

Run: `npm run calibrate -- --profile full --store market-store`
Expected: 生成三个产物；报告末行 `allPass: true`；`npm test` 中 S5 测试读取 `r1-stats.json` 后通过。`allPass` 为 `false` 时停下，报告交给用户。

- [ ] **Step 6: Commit**

```bash
git add package.json packages/evaluation docs/calibration
git commit -m "feat: calibrate the selection machine and produce the power table"
```

---

### Task 12: 尺子 `r1` 的冻结流程

**Files:**
- Create: `packages/evaluation/src/ruler-v1.ts`、`packages/evaluation/scripts/freeze-ruler.ts`、`docs/ruler/r1-signoff.md`（模板）
- Modify: `package.json`（`scripts` 增加 `"freeze-ruler": "node packages/evaluation/scripts/freeze-ruler.ts"`）
- Test: `packages/evaluation/test/ruler-v1.test.ts`
- 运行产物：`packages/evaluation/rulers/r1.json`

**Interfaces:**
- Consumes: `Ruler`、`RULER_R0_DRAFT`、`rulerHash`（E0 Task 2）；`splitHash`（E0 Task 6）；`StatsConfig`、`STATS_R1_INITIAL`（Task 9）；Task 11 的 `r1-stats.json`。
- Produces:

```ts
export interface RulerV1 extends Ruler { parentId: string; splitHash: string; stats: StatsConfig; calibrationReportSha256: string }
export class RulerFreezeError extends Error {}
export class UnsignedRulerError extends Error {}
export function buildR1Candidate(i: { base: Ruler; stats: StatsConfig; certification: { certified: boolean; split_hash: string } | null; calibrationReport: string }): RulerV1;
export function rulerV1Hash(r: RulerV1): string;      // sha256Hex(canonicalJson(r))
export function loadSignedRuler(dir: string, id: string): RulerV1;
```

**规则：**
- `buildR1Candidate`：`certification` 为 null 或 `certified` 为假 → `RulerFreezeError("D 层数据认证签字先于 r1")`；`splitHash(base.split) !== certification.split_hash` → `RulerFreezeError`，消息给出两个哈希。产出 `{ ...base, id: "r1", parentId: base.id, splitHash, stats, calibrationReportSha256: sha256Hex(calibrationReport) }`，深冻结。
- `loadSignedRuler(dir, "r1")`：读 `<dir>/r1.json` 与 `<dir>/r1.signature.json`；签字文件不存在、`rulerHash` 与 `rulerV1Hash(r1)` 不符、或 `signedBy` 为空，抛 `UnsignedRulerError`。
- `freeze-ruler --store <dir>`：读 `<dir>/d1/certification.json`、`packages/evaluation/rulers/r1-stats.json`（`profile` 必须是 `full`）与 `docs/calibration/r1-calibration.md`（`allPass: true`，且其摘要等于 `r1-stats.json` 的 `reportSha256`），写 `packages/evaluation/rulers/r1.json`，并把哈希、初值与校准值的对照、功效表摘要、场景通过表填进 `docs/ruler/r1-signoff.md`。不写签字文件。
- 签字模板的章节：冻结对象（`r1` 全部字段、`rulerV1Hash`）；证据（校准报告、功效表、场景结果）；与附录 C 的差异及理由；已知局限（判定用 Newey–West 近似、日线成交近似、背离监控未武装）；签字栏（签字人、日期、结论：签字或退回）。**签字栏只能由用户填写。**签字后由用户创建 `packages/evaluation/rulers/r1.signature.json`：`{ "ruler": "r1", "rulerHash": "<哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }`。

- [ ] **Step 1: 写失败的测试**

```ts
const cert = { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) };
test("r1 inherits r0-draft and carries the calibrated statistics", () => {
  const r1 = buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: cert, calibrationReport: "report" });
  assert.equal(r1.id, "r1"); assert.equal(r1.parentId, "r0-draft");
  assert.equal(r1.slotsPerPlaybook, 2); assert.deepEqual(r1.split, RULER_R0_DRAFT.split);
  assert.equal(r1.stats.g2NoReplay.maxDays, 120); assert.equal(r1.stats.divergence, null);
  assert.equal(r1.calibrationReportSha256, sha256Hex("report"));
  assert.throws(() => { (r1.stats.monitor as { z: number }).z = 0; }, TypeError);
});
test("r1 cannot be built before data certification or with a different split", () => {
  assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: null, calibrationReport: "" }), RulerFreezeError);
  assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: "0".repeat(64) }, calibrationReport: "" }), /split/);
});
test("an unsigned or mismatched ruler is refused", () => {
  /* 临时目录写 r1.json：无签字文件 → UnsignedRulerError；签字文件 rulerHash 改一位 → UnsignedRulerError；
     正确签字 → loadSignedRuler 返回的对象 rulerV1Hash 等于签字文件中的哈希 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `ruler-v1.ts`、脚本与签字模板**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: 生成冻结材料（D 层认证已签字、full 档校准 `allPass: true` 之后）**

Run: `npm run freeze-ruler -- --store market-store`
Expected: 生成 `packages/evaluation/rulers/r1.json`，打印 `rulerV1Hash`；`docs/ruler/r1-signoff.md` 已填好证据部分、签字栏为空。前置条件不满足时命令以非零退出码报出缺哪一项，不生成任何文件。

- [ ] **Step 6: 交给用户签字（闸门）**

把 `docs/ruler/r1-signoff.md`、校准报告与功效表交给用户。**不创建 `r1.signature.json`。**签字之后，E3 才能以 `loadSignedRuler(…, "r1")` 作为判定依据。

- [ ] **Step 7: 全量回归与 Commit**

Run: `npm test && npm run test:py && npm run typecheck` → Expected: 全部通过。

```bash
git add package.json packages/evaluation docs/ruler
git commit -m "feat: prepare ruler r1 freeze materials for user signature"
```

**E2 完成条件（设计第 18 节）与对应证据：**

| 条件 | 证据 |
|---|---|
| 第 17 节全部场景通过 | Task 9、10 的测试；`full` 档校准报告 `allPass: true` |
| 功效表产出 | `docs/calibration/r1-power-table.md` |
| 尺子第一个版本冻结并签字 | `packages/evaluation/rulers/r1.json` 与用户创建的 `r1.signature.json`；签字后才算 E2 完成 |

**交给 E3 的接口**（E3 接线，不重写）：`g1Decide`、`g2Decide`、`observationDecide`、`nonInferiority`、`screenRelative`、`screenAbsolute`（闸门与观察期）；`runMonitor`、`rollbackAlarm`、`incompleteAlarm`、`divergenceAlarm`（第 13.2 节监控）；`cellPosteriors`、`nextAllocation`（配比层）；`visibleAggregate`（E4 提案者与扫描）；`loadSignedRuler`（判定参数的唯一来源）。`ScopeTableStub` 只用于检定，由 E3 的版本库替换。

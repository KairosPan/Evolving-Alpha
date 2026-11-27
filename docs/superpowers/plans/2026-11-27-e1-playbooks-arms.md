# E1 打法库与对照臂 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 E0 的尺子与账本之上，建成日线层的打法库：声明式谓词与打法格式、日线特征库、市场状态判定初版（带滞回）、首批从《轮回》转写的 D 层打法（以 `shadow` 注册）、打法注册表与生命周期、现金 / 参考池 / 字面臂逐日计分，以及只覆盖开发段的历史回放报告。

**Architecture:** 新增两个包：`packages/features`（从 E0 的 `AsOfView` 计算个股与全市场日线特征、市场状态判定）和 `packages/playbooks`（谓词语言、打法编译、注册表、冻结锁）。`src/` 之间的依赖方向扩展为 `data ← features ← playbooks ← replay`，`data ← ledger ← evaluation ← replay` 不变；`playbooks` 只以 `import type` 引用 `#ledger/types.ts`。打法清单只存在于一个数据文件 `packages/playbooks/data/batch-1.json`，代码与测试都不写死清单内容。回放驱动增加状态标注、打法登记、臂登记与参考池臂，账本仍是 E0 的哈希链 JSONL，臂日分可由账本折叠重算。

**Tech Stack:** 同 E0：Node ≥ 22.18（原生类型擦除）、`node:test`、ajv 8、TypeScript 5（仅类型检查）。不新增依赖。

**Spec:** `docs/superpowers/specs/2026-11-26-self-evolution-design.md`。本计划实现其第 18 节的 E1，依据主要是第 7.2、8.4、8.5、9、11.5、13.1、16 节与附录 C；市场状态判定依据 `docs/system-design.md` 第 4 节与设计第 10、20 节；打法来源依据 `docs/strategy-spec.md` 与 `references/lunhui/extracted.txt`。

**不在本计划内：** 配比层、启用闸门与任何 `active` 状态的产生（E3）；合成检定、序贯统计与尺子签字（E2）；静态配比臂、规则臂、上一份定义臂（E3–E5）；任何验证段或封存段的评估；M/E/T 层数据；`contracts/decision.schema.json` 与 `frontend/` 的改动。

**执行位置：** E0 全部任务完成并通过后，在同一 worktree（基于 `codex/lunhui-agent-design`）继续执行。主工作区里用户未提交的 `frontend/` 改动不要碰。

## Global Constraints

- 沿用 E0 的全部约束：Node ≥ 22.18、只写可擦除语法、导入带 `.ts` 扩展名、`import type`；运行时依赖只有 `ajv@8`；价格整数分、成交量整数股、成交额整数分；日期为上海交易日 `YYYY-MM-DD`；成交不使用集合竞价价与收盘价；账本无墙钟时间、同一输入逐字节相同；真实数据只放 `market-store/`；不创建定时任务。
- 特征与谓词只能通过 `AsOfView` 读数据；任何对 `asOf` 之后日期的访问都必须抛 `FutureDataAccessError`，不得绕开。
- 打法清单与初始参数只在 `packages/playbooks/data/batch-1.json` 中出现。测试只对清单做通用校验（契约、引用、可编译、确定性），不断言某个具体打法的存在或参数。
- 冻结锁 `packages/playbooks/data/batch-1.lock.json` 存在之前，任何触及 `VAL`、`SEALED`、`FORWARD_SEALED` 的回放都必须被拒绝（设计第 11.5 节）。冻结锁只在用户确认清单后生成。
- E1 的历史回放报告只统计 `DEV` 角色的结果；`FORWARD_PUBLIC` 只出现在前向影子报告里。
- 报告第一行固定为 `工程报告：不作有效性声明`。
- 所有阈值、窗口与持有期都是待校准初值，不得依据验证段或封存段结果调整。

## 本计划替设计做的决定

设计第 20 节把谓词语法、状态判定具体规则留给实施者，第 16 节要求清单由用户确认。以下决定都可以被用户推翻。

1. **谓词语言是 JSON 表达式树**：`all` / `any` / `not` / `cmp`，项为特征、常量或参数引用，特征可带 `n`（窗口）与 `lag`（向前错开的交易日数）。采用三值逻辑：缺数据的特征为 `null`，整式为 `null` 时不发信号。
2. **布尔特征取 1 / 0**，所有比较都是数值比较。
3. **连板计数跳过停牌日**：停牌既不中断也不计入连板。
4. **均线、回撤、相对强弱使用按 `前收盘` 链前复权到当日价位的收盘价**；相对强弱的基准是上证指数 `sh000001`。
5. **市场状态判定 `state-rules-v1`** 只用全市场日线特征（主板涨停数、跌停数、炸板率、最高连板、上涨家数占比、昨日强势组合今日收益），双阈值加 2 日确认窗口；`RETREAT` 与 `UNKNOWN` 当日生效，其余需连续 2 日。阈值是先验设定，没有用任何数据拟合。
6. **状态标签只依赖当日往前 61 个交易日**：每个日子的标签从 61 个交易日前的 `UNKNOWN` 起算。这样标签与回放起点无关；代价是超过 60 日仍未被其他规则改写的"持有"状态会被遗忘。
7. **打法日分照常在所有状态下产生**，`allowedStates` 只决定字面臂与以后配比层的开关（设计第 10.4 节"禁止的状态下信号照常影子结算"）。
8. **字面臂**：每个状态下，`allowedStates` 含该状态的批次打法等分预算；没有打法的状态份额为 0。
9. **参考池臂**直接用 E0 的 `baselineReturn`（持有 `ruler.referenceHoldDays = 1`），不受 `K = 2` 名额限制；它的折叠核对需要日线库（设计 G5 允许"账本、数据快照和尺子版本"共同重算）。
10. **特征库版本 `features-d1-v1` 计入打法哈希**：特征实现变更即产生新的打法哈希。
11. **前向影子运行**等于在 `[历史区间之后第一个交易日, 库内最后一日]` 上以 `env = "shadow"` 重跑整段，并要求冻结锁。
12. **首批清单为下表四个打法**（待用户确认，见 Task 7）。

## Review Focus

1. 特征在 `lag` 与窗口上取数时不越过 `asOf`；把测试日之后的行情改掉，特征值不变。测试在 Task 2、Task 5。
2. 除权除息日在均线和回撤窗口内 → 前复权后不出现假跌破。测试在 Task 2。
3. 状态判定的单日扰动不改变确认状态；`RETREAT` 当日生效；指标冲突时为 `UNKNOWN`。测试在 Task 4。
4. 没有冻结锁时，`--allow-hidden-roles` 与 `shadow` 都被拒绝，且不写任何文件。测试在 Task 8、Task 9。
5. 臂日分可由账本中的 `ArmRegistered`、`MarketStateLabeled` 与 `PlaybookDayScored` 逐位重算；改动任一臂日分，折叠核对失败。测试在 Task 8。

---

## 文件结构

| 路径 | 职责 |
|---|---|
| `package.json` | 新增子路径导入 `#features/*`、`#playbooks/*`；新增脚本 `shadow`、`freeze-playbooks` |
| `packages/ledger/src/types.ts`、`contracts/ledger-event.schema.json` | 新增事件 `MarketStateLabeled`、`PlaybookRegistered`、`ArmRegistered` |
| `packages/features/src/stock.ts` | 个股日线特征：涨跌停、连板、炸板、一字、前复权收盘、均线、回撤、相对强弱 |
| `packages/features/src/market.ts` | 全市场日线特征、强势组合成员规则、按日缓存 |
| `packages/features/src/state-rules.ts` | 状态判定规则 `state-rules-v1`：候选、确认、序列分类 |
| `packages/features/src/state-labeler.ts` | 在日线库上按日给出状态标签 |
| `contracts/playbook.schema.json` | 打法批次文件契约 |
| `packages/playbooks/src/types.ts` | `PlaybookDef`、`Expr`、`Term`、`PlaybookBatch` 等 |
| `packages/playbooks/src/predicate.ts` | 三值逻辑的谓词求值 |
| `packages/playbooks/src/compile.ts` | 打法编译为可发信号的程序；打法哈希 |
| `packages/playbooks/src/registry.ts` | 批次加载、引用检查、生命周期 |
| `packages/playbooks/src/freeze.ts` | 冻结锁的生成与核对 |
| `packages/playbooks/data/batch-1.json` | **唯一的打法清单文件**（待用户确认） |
| `packages/replay/src/playbook-source.ts`、`arms.ts`、`ranges.ts` | 打法到信号源的适配；三种对照臂；开发段区间 |
| `packages/replay/src/driver.ts`、`fold.ts`、`reference-pool.ts`、`cli.ts` | 修改：状态标注、登记事件、参考池臂、冻结闸、折叠核对、新命令 |
| `packages/evaluation/src/dev-report.ts` | 开发段报告：分状态表现、成交率、缺失率、各臂日分 |

---

### Task 1: 工程接线与账本扩展

**Files:**
- Modify: `package.json`、`packages/ledger/src/types.ts`、`contracts/ledger-event.schema.json`
- Test: `packages/ledger/test/ledger-e1.test.ts`

**Interfaces:**
- Consumes: E0 Task 2 的 `MarketState`、`LedgerEvent`；E0 Task 10 的 `LedgerWriter`、`readLedger`、`LedgerValidationError`。
- Produces（`#ledger/types.ts` 新增）：

```ts
export type Lifecycle = "research" | "shadow" | "active" | "dormant" | "retired";
export type DataTier = "D" | "M" | "E" | "T";
export type StateCandidate = MarketState | "HOLD";
export interface MarketStateLabeled { date: IsoDate; state: MarketState; candidate: StateCandidate; ruleVersion: string }
export interface PlaybookRegistered {
  playbookId: string; playbookHash: string; family: string; title: string; sources: string[];
  dataTier: DataTier; allowedStates: MarketState[]; lifecycle: Lifecycle; batchId: string; batchHash: string;
}
export type ArmKind = "CASH" | "REFERENCE_POOL" | "LITERAL";
export interface ArmShareRow { state: MarketState; playbookId: string; share: number }
export interface ArmRegistered { armId: string; kind: ArmKind; shares: ArmShareRow[]; holdDays: number | null }
// LedgerEvent 联合新增三支：
//   | { type: "MarketStateLabeled"; payload: MarketStateLabeled }
//   | { type: "PlaybookRegistered"; payload: PlaybookRegistered }
//   | { type: "ArmRegistered"; payload: ArmRegistered }
```

- Produces（`package.json`）：`imports` 增加 `"#features/*": "./packages/features/src/*"`、`"#playbooks/*": "./packages/playbooks/src/*"`；`scripts` 增加 `"shadow": "node packages/replay/src/cli.ts shadow"`、`"freeze-playbooks": "node packages/replay/src/cli.ts freeze-playbooks"`。

- [ ] **Step 1: 写失败的测试**

```ts
const labeled = { date: "2025-03-03", state: "REPAIR", candidate: "HOLD", ruleVersion: "state-rules-v1:abc" } as const;
const reg = { playbookId: "X-D", playbookHash: "h", family: "R05", title: "t", sources: ["P0980"], dataTier: "D",
  allowedStates: ["REPAIR"], lifecycle: "shadow", batchId: "batch-1", batchHash: "bh" } as const;
const arm = { armId: "arm:literal", kind: "LITERAL", shares: [{ state: "REPAIR", playbookId: "X-D", share: 1 }], holdDays: null } as const;
test("the three E1 events append and read back", () => {
  const p = tmpPath(), w = LedgerWriter.create(p);
  for (const e of [{ type: "MarketStateLabeled", payload: labeled }, { type: "PlaybookRegistered", payload: reg },
    { type: "ArmRegistered", payload: arm }] as const) w.append(e);
  w.commit();
  assert.deepEqual(readLedger(p).map((r) => r.type), ["MarketStateLabeled", "PlaybookRegistered", "ArmRegistered"]);
});
test("invalid E1 payloads are rejected", () => {
  const w = LedgerWriter.create(tmpPath());
  assert.throws(() => w.append({ type: "PlaybookRegistered", payload: { ...reg, lifecycle: "live" } as never }), LedgerValidationError);
  assert.throws(() => w.append({ type: "ArmRegistered", payload: { ...arm, shares: [{ state: "REPAIR", playbookId: "X-D", share: 1.5 }] } }), LedgerValidationError);
  assert.throws(() => w.append({ type: "MarketStateLabeled", payload: { ...labeled, candidate: "MAYBE" } as never }), LedgerValidationError);
  assert.throws(() => w.append({ type: "PlaybookRegistered", payload: { ...reg, sources: ["p980"] } }), LedgerValidationError);
});
test("the new subpath imports resolve", async () => {
  await assert.rejects(import("#features/does-not-exist.ts"), /Cannot find module|ERR_MODULE_NOT_FOUND/);
});
```

`tmpPath()` 为本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL，契约不认识三种新事件。
- [ ] **Step 3: 实现**。schema 中 `share` 取 `[0, 1]`；`sources` 每项匹配 `^P\d{4}$`；`lifecycle`、`dataTier`、`kind`、`state`、`candidate` 为枚举；`holdDays` 为正整数或 null；`additionalProperties: false`。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS，E0 的全部测试仍通过。
- [ ] **Step 5: Commit**

```bash
git add package.json packages/ledger contracts/ledger-event.schema.json
git commit -m "feat: add ledger events for state labels, playbook and arm registration"
```

---

### Task 2: 个股日线特征

**Files:**
- Create: `packages/features/src/stock.ts`
- Test: `packages/features/test/stock.test.ts`

**Interfaces:**
- Consumes: `AsOfView`、`asOf`（E0 Task 5）；`limitPct`、`limitPrices`、`UnknownRuleError`（E0 Task 3）；`DailyBar`（E0 Task 2）；测试用 `bar`、`sec`（`packages/data/test/helpers.ts`）与 `scenario`（`packages/replay/test/fixtures.ts`）。
- Produces:

```ts
export const FEATURE_LIBRARY_VERSION = "features-d1-v1";
export interface Limits { up: number; down: number }
export function historyUntil(view: AsOfView, code: Code, date: IsoDate, n: number): DailyBar[];   // ≤ date 的最后 n 行，升序
export function limitsAt(view: AsOfView, code: Code, date: IsoDate): Limits | null;
export function isLimitUpClose(view: AsOfView, code: Code, date: IsoDate): boolean | null;
export function isOneWordLimitUp(view: AsOfView, code: Code, date: IsoDate): boolean | null;
export function isBrokenBoard(view: AsOfView, code: Code, date: IsoDate): boolean | null;   // 最高价触及涨停、收盘未封住
export function isLimitDownClose(view: AsOfView, code: Code, date: IsoDate): boolean | null;
export function consecutiveBoards(view: AsOfView, code: Code, date: IsoDate): number | null;
export function maxBoardsWithin(view: AsOfView, code: Code, date: IsoDate, n: number): number | null;
export function pctChange(view: AsOfView, code: Code, date: IsoDate): number | null;      // close / preclose − 1
export function upperShadowPct(view: AsOfView, code: Code, date: IsoDate): number | null; // (high − max(open, close)) / preclose
export function adjustedCloses(view: AsOfView, code: Code, date: IsoDate, n: number): number[] | null;
export function closeToMa(view: AsOfView, code: Code, date: IsoDate, n: number): number | null;        // adj[last] / mean(adj) − 1
export function drawdownFromPeak(view: AsOfView, code: Code, date: IsoDate, n: number): number | null; // adj[last] / max(adj) − 1
export function nDayReturn(view: AsOfView, code: Code, date: IsoDate, n: number): number | null;       // adj[last] / adj[first] − 1，用 n + 1 行
export function relStrength(view: AsOfView, code: Code, date: IsoDate, n: number, indexCode?: Code): number | null;
```

**规则：**
- 所有函数在 `date > view.asOf` 时由视图抛 `FutureDataAccessError`；不捕获。
- 当日无行、停牌、`riskWarning` 为 null、或 `limitPct` 抛 `UnknownRuleError`，涨跌停相关函数返回 null。指数代码不适用涨跌停，返回 null。
- `limitsAt` 用当日 `preclose` 与当日 `riskWarning` 调 `limitPrices(preclose, limitPct(code, date, riskWarning))`。
- `consecutiveBoards`：从 `date` 往前逐行，停牌行跳过，遇到非涨停收盘即停；`date` 当日不是涨停收盘返回 0。最多看 60 行。
- `maxBoardsWithin`：`historyUntil(…, n)` 范围内各日连板数的最大值；有任一交易行的涨跌停规则未知则返回 null。
- `adjustedCloses`：取 `historyUntil(…, n)` 中的交易行（跳过停牌行）不足 n 行返回 null；从最后一行向前，`adj[i] = close[i] × Π_{j>i} (preclose[j] / close[j−1])`，结果为浮点数，最后一行等于原收盘价。
- `relStrength = nDayReturn(code) − nDayReturn(indexCode)`，`indexCode` 默认 `"sh000001"`；任一为 null 则为 null。

- [ ] **Step 1: 写失败的测试**

```ts
// 场景一（连板）：日历 2025-02-24 … 2025-03-04，sh600010：
const S = [
  bar("sh600010", "2025-02-24", { o: 1000, h: 1100, l: 995, c: 1100, pc: 1000 }),   // 涨停
  bar("sh600010", "2025-02-25", { o: 1150, h: 1210, l: 1140, c: 1210, pc: 1100 }),  // 涨停
  bar("sh600010", "2025-02-26", { o: 1331, h: 1331, l: 1331, c: 1331, pc: 1210 }),  // 一字涨停
  bar("sh600010", "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331 }),  // 炸板
  bar("sh600010", "2025-02-28", { o: 1380, h: 1390, l: 1260, c: 1260, pc: 1400 }),  // 跌停
];
test("limit flags follow the daily limits", () => {
  const v = asOf(scenario(S, { days: DAYS }), "2025-02-28");
  assert.deepEqual(limitsAt(v, "sh600010", "2025-02-27"), { up: 1464, down: 1198 });
  assert.equal(isOneWordLimitUp(v, "sh600010", "2025-02-26"), true);
  assert.equal(isBrokenBoard(v, "sh600010", "2025-02-27"), true);
  assert.equal(isLimitDownClose(v, "sh600010", "2025-02-28"), true);
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-26"), 3);
  assert.equal(consecutiveBoards(v, "sh600010", "2025-02-27"), 0);
  assert.equal(maxBoardsWithin(v, "sh600010", "2025-02-28", 5), 3);
  assert.ok(Math.abs(upperShadowPct(v, "sh600010", "2025-02-27")! - 64 / 1331) < 1e-15);
});
test("a suspended day neither breaks nor extends a streak", () => {
  /* 在 02-25 与 02-26 之间插入停牌日（日历多一天，停牌行 v=0、s="SUSPENDED"）→ 02-26 的连板数仍为 3 */
});
test("unknown risk-warning makes limit features null", () => {
  /* 02-26 的 rw=null → isLimitUpClose 为 null，maxBoardsWithin(…, 5) 为 null */
});
// 场景二（除息）：sh600010 收盘 1000、1020、960、972，第三天 pc=969（除息）；sh000001 收盘 300000、303000、306000、309000（pc=前收）
test("adjusted closes chain through the ex-dividend day", () => {
  const v = asOf(exDivStore(), D4);
  assert.deepEqual(adjustedCloses(v, "sh600010", D4, 4)!.map((x) => Math.round(x * 1e6) / 1e6), [950, 969, 960, 972]);
  assert.ok(Math.abs(closeToMa(v, "sh600010", D4, 4)! - (972 / 962.75 - 1)) < 1e-12);
  assert.ok(Math.abs(drawdownFromPeak(asOf(exDivStore(), D3), "sh600010", D3, 3)! - (960 / 969 - 1)) < 1e-12);
  assert.ok(Math.abs(relStrength(v, "sh600010", D4, 3)! - (972 / 950 - 1 - 0.03)) < 1e-12);
  assert.equal(closeToMa(v, "sh600010", D4, 5), null);
});
test("Review Focus 1: features ignore bars after the as-of date", () => {
  /* 同一场景复制一份并把 D4 之后的行情全部改掉（日历延伸两天）→ 在 asOf=D4 处，上面每个特征值逐一相等；
     asOf(store, D3) 上请求 date=D4 的任何特征都抛 FutureDataAccessError */
});
```

`DAYS`、`exDivStore()`、`D3`、`D4` 是本文件内的局部常量与函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL，找不到 `#features/stock.ts`。
- [ ] **Step 3: 实现 `stock.ts`**，按上述规则。不做跨调用缓存；缓存放在 Task 5 的求值上下文里。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/features
git commit -m "feat: add point-in-time stock features for the daily layer"
```

---

### Task 3: 全市场特征与强势组合成员规则

**Files:**
- Create: `packages/features/src/market.ts`
- Modify: `packages/replay/src/reference-pool.ts`（`strongPortfolio` 改为调用 `strongMembersOn`）
- Test: `packages/features/test/market.test.ts`

**Interfaces:**
- Consumes: Task 2 的个股特征；`isEntryEligible`、`boardOf`（E0 Task 3）；`DailyStore`（E0 Task 4）。
- Produces:

```ts
export function isStrongMember(view: AsOfView, code: Code, date: IsoDate): boolean;   // E0 第 9 任务的强势组合规则，原样搬来
export function strongMembersOn(view: AsOfView, date: IsoDate): Code[];               // 升序
export interface MarketDayFeatures {
  date: IsoDate; universe: number; limitUp: number; limitDown: number; oneWord: number; broken: number;
  brokenRate: number | null;        // broken / (limitUp + broken)
  maxHeight: number;                // universe 内当日最大连板数
  breadth: number | null;           // 上涨 / (上涨 + 下跌)，平盘不计
  prevStrongReturn: number | null;  // 前一交易日强势组合成员当日 pctChange 的等权均值
  prevStrongCount: number;
}
export function marketDay(view: AsOfView, date?: IsoDate): MarketDayFeatures;        // date 缺省为 asOf
export class MarketFeatureCache {
  constructor(store: DailyStore);
  get(date: IsoDate): MarketDayFeatures;    // 用 asOf(store, date) 计算，按日缓存
}
```

**规则：**`universe` 为当日 `isEntryEligible` 通过的股票（主板、非风险警示、交易中、上市超过 5 日）。`limitUp`、`limitDown`、`oneWord`、`broken` 都只在 `universe` 内计数；`oneWord` 也计入 `limitUp`。`prevStrongReturn` 中当日停牌或无行的成员不计入，`prevStrongCount` 为实际计入数，为 0 时均值为 null。E0 的 `strongPortfolio(view)` 改为 `strongMembersOn(view, view.asOf)`，E0 测试保持通过。

- [ ] **Step 1: 写失败的测试**

```ts
// 日期 D0、D1。D1 当日：
//   A sh600010 涨停收、非一字，此前 2 连板（D1 连板数 3）；B sh600020 一字涨停；C sh600030 炸板收 +5%；
//   E sh600050 +2%；D sh600040 跌停；F sh600060 −1%；G sh600070 停牌；
//   H sh600080 风险警示涨停（不计）；I sz300750 涨停（不计）。
// D0 当日强势组合成员为 A 与 E（均非一字涨停收），二者 D1 的 pctChange 分别为 0.10 与 0.02。
test("market features count only the eligible universe", () => {
  const { prevStrongReturn, ...rest } = marketDay(asOf(marketStore(), D1));
  assert.deepEqual(rest, { date: D1, universe: 6, limitUp: 2, limitDown: 1, oneWord: 1, broken: 1, brokenRate: 1 / 3,
    maxHeight: 3, breadth: 4 / 6, prevStrongCount: 2 });
  assert.ok(Math.abs(prevStrongReturn! - 0.06) < 1e-12);
});
test("strong portfolio in replay is the same rule", () => {
  const v = asOf(marketStore(), D0);
  assert.deepEqual(strongPortfolio(v), strongMembersOn(v, D0));
});
test("cache returns identical objects for the same date and never reads ahead", () => {
  /* cache.get(D1) 两次 deepEqual；cache.get(D0) 在只写到 D0 的库上也能算 */
});
```

`universe` 为 A、B、C、D、E、F 六只（G 停牌不计）。`breadth` 的上涨为 A、B、C、E，下跌为 D、F。A 与 E 在 D0 的前收盘取 1000 的整数倍，使 D1 涨幅恰为 10% 与 2%（浮点误差由容差吸收）。日历需含 D0 之前两个交易日以构成 A 的连板。`marketStore()` 是本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `market.ts` 并修改 `reference-pool.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS，E0 的参考池测试仍通过。
- [ ] **Step 5: Commit**

```bash
git add packages/features packages/replay/src/reference-pool.ts
git commit -m "feat: add market-wide daily features and share the strong-portfolio rule"
```

---

### Task 4: 市场状态判定 `state-rules-v1`

**Files:**
- Create: `packages/features/src/state-rules.ts`、`packages/features/src/state-labeler.ts`
- Test: `packages/features/test/state-rules.test.ts`、`packages/features/test/state-labeler.test.ts`

**Interfaces:**
- Consumes: `MarketDayFeatures`、`MarketFeatureCache`（Task 3）；`MarketState`、`StateCandidate`（Task 1）；`canonicalJson`、`sha256Hex`。
- Produces:

```ts
export interface StateRules {
  id: "state-rules-v1"; warmupDays: number; minWindowDays: number; minUniverse: number; confirmDays: number;
  immediate: readonly MarketState[];
  conflict: { strongMa3Min: number; limitDownMin: number };
  retreat: { strongMa3Max: number; limitDownMin: number; brokenRateMin: number };
  climax: { limitUpMin: number; heightMin: number };
  repair: { from: readonly MarketState[]; strongMin: number; limitDownMax: number };
  ignition: { from: readonly MarketState[]; limitUpMin: number; strongMin: number };
  expansion: { strongMa3Min: number; heightMin: number; brokenRateMax: number };
  chaos: { heightMax: number; limitUpMax: number; strongMa3AbsMax: number };
}
export const STATE_RULES_V1: StateRules;                       // 深冻结
export function stateRulesVersion(r: StateRules): string;      // `${r.id}:${sha256Hex(canonicalJson(r)).slice(0, 12)}`
export interface StateMemory { state: MarketState; pending: MarketState | null; pendingCount: number }
export function candidateOf(window: readonly MarketDayFeatures[], prev: MarketState, r: StateRules): StateCandidate;
export function step(mem: StateMemory, cand: StateCandidate, r: StateRules): StateMemory;
export function classifySeries(days: readonly MarketDayFeatures[], r: StateRules): { state: MarketState; candidate: StateCandidate }[];
// state-labeler.ts
export interface StateLabel { date: IsoDate; state: MarketState; candidate: StateCandidate; ruleVersion: string }
export interface StateLabeler { readonly ruleVersion: string; label(date: IsoDate): StateLabel }
export function createStateLabeler(store: DailyStore, rules?: StateRules, cache?: MarketFeatureCache): StateLabeler;
```

**`STATE_RULES_V1` 的取值（先验初值；依据见右列）：**

| 键 | 值 | 依据 |
|---|---|---|
| `warmupDays` / `minWindowDays` / `minUniverse` / `confirmDays` | 60 / 20 / 500 / 2 | 系统设计第 4 节"双阈值和最短确认窗口" |
| `immediate` | `["UNKNOWN", "RETREAT"]` | 系统设计第 4 节"允许从任意状态进入 UNKNOWN 或 RETREAT" |
| `conflict` | `strongMa3Min 0.01`、`limitDownMin 20` | 系统设计第 4 节"指标强烈冲突时标记 UNKNOWN" |
| `retreat` | `strongMa3Max −0.02`、`limitDownMin 20`、`brokenRateMin 0.40` | 亏钱效应、炸板潮：P0023、P0025、P0043、P0378 |
| `climax` | `limitUpMin 100`、`heightMin 6` | 加速高潮、涨停潮：P0253–P0254、P0344–P0348 |
| `repair` | `from ["RETREAT"]`、`strongMin 0.01`、`limitDownMax 10` | 昨日涨停指数红盘、新核反核旧核止跌：P0039–P0041、P0181 |
| `ignition` | `from ["CHAOS", "REPAIR", "UNKNOWN"]`、`limitUpMin 60`、`strongMin 0` | 题材启动日板块大面积涨停：P0191–P0192 |
| `expansion` | `strongMa3Min 0.01`、`heightMin 4`、`brokenRateMax 0.35` | 主升、发酵期连板与联动：P0198–P0210 |
| `chaos` | `heightMax 3`、`limitUpMax 40`、`strongMa3AbsMax 0.01` | 板高上不去的试错期：P0038、P0284 |

**规则：**
- `strongMa3` 为窗口末 3 日 `prevStrongReturn` 的非空均值，全为空则为 null；含 null 的比较一律不成立。
- `candidateOf` 依次判断，首个成立者即为候选：窗口长度 `< minWindowDays` 或当日 `universe < minUniverse` → `UNKNOWN`；冲突 → `UNKNOWN`；`RETREAT`（`strongMa3 ≤ max` 且（`limitDown ≥ min` 或 `brokenRate ≥ min`））；`CLIMAX`；`REPAIR`（`prev ∈ from`）；`IGNITION`（`prev ∈ from`）；`EXPANSION`；`CHAOS`（`|strongMa3| < max`）；都不成立为 `HOLD`。
- `step`：候选为 `HOLD` 或等于当前状态，清空待定；候选属于 `immediate`，立即切换并清空待定；候选等于待定，计数加一，达到 `confirmDays` 时切换；否则待定改为该候选、计数为 1。
- `classifySeries` 从 `{ state: "UNKNOWN", pending: null, pendingCount: 0 }` 起，对第 i 日用 `days[0..i]` 作窗口、前一确认状态作 `prev`。
- `createStateLabeler.label(date)`：取 `store.tradingDays()` 中 `≤ date`、`≥ store.firstDate` 的最后 `warmupDays + 1` 个交易日，各用 `cache.get(d)` 得到特征，`classifySeries` 后取末项。`date > store.lastDate` 抛 `FutureDataAccessError`。

- [ ] **Step 1: 写失败的测试**

```ts
const R = STATE_RULES_V1;
const f = (over: Partial<MarketDayFeatures> = {}): MarketDayFeatures => ({ date: "x", universe: 3000, limitUp: 50, limitDown: 5,
  oneWord: 0, broken: 10, brokenRate: 0.3, maxHeight: 4, breadth: 0.5, prevStrongReturn: null, prevStrongCount: 0, ...over });
const pad = (xs: MarketDayFeatures[]) => [...Array.from({ length: 20 }, () => f()), ...xs];   // 先补满最短窗口
const tail = (xs: MarketDayFeatures[]) => classifySeries(pad(xs), R).slice(20).map((s) => s.state);
const EXP = f({ prevStrongReturn: 0.02, maxHeight: 5, brokenRate: 0.2, limitUp: 55 });
const RET = f({ prevStrongReturn: -0.12, limitDown: 30 });
const CH = f({ prevStrongReturn: 0, maxHeight: 2, limitUp: 30 });
const REP = f({ prevStrongReturn: 0.02, limitDown: 5 });
const CLX = f({ prevStrongReturn: 0.03, maxHeight: 7, limitUp: 120, brokenRate: 0.2 });

test("neutral days hold the initial UNKNOWN", () => {
  assert.deepEqual(classifySeries(pad([]), R).at(-1), { state: "UNKNOWN", candidate: "HOLD" });
});
test("a new state needs two consecutive days", () => {
  assert.deepEqual(tail([EXP, EXP, EXP]), ["UNKNOWN", "EXPANSION", "EXPANSION"]);
});
test("Review Focus 3: RETREAT takes effect the same day", () => {
  assert.deepEqual(tail([EXP, EXP, RET]), ["UNKNOWN", "EXPANSION", "RETREAT"]);
});
test("Review Focus 3: a one-day blip does not change the confirmed state", () => {
  const BLIP = f({ prevStrongReturn: 0.05, maxHeight: 5, limitUp: 30, brokenRate: 0.2 });
  assert.deepEqual(tail([CH, CH, BLIP, CH, CH]), ["UNKNOWN", "CHAOS", "CHAOS", "CHAOS", "CHAOS"]);
});
test("RETREAT holds through ambiguous days and leaves through two REPAIR days", () => {
  assert.deepEqual(tail([RET, f({ prevStrongReturn: -0.01 }), REP, REP]), ["RETREAT", "RETREAT", "RETREAT", "REPAIR"]);
});
test("Review Focus 3: conflicting indicators give UNKNOWN immediately", () => {
  assert.deepEqual(tail([EXP, EXP, f({ prevStrongReturn: 0.03, limitDown: 25, maxHeight: 5, limitUp: 55 })]),
    ["UNKNOWN", "EXPANSION", "UNKNOWN"]);
});
test("climax and a thin universe", () => {
  assert.deepEqual(tail([EXP, EXP, CLX, CLX]), ["UNKNOWN", "EXPANSION", "EXPANSION", "CLIMAX"]);
  assert.equal(classifySeries(pad([EXP, EXP, f({ universe: 400 })]), R).at(-1)?.state, "UNKNOWN");
  assert.equal(classifySeries([EXP, EXP], R).at(-1)?.state, "UNKNOWN");   // 窗口不足 20 日
});
test("rule version is stable and changes with any threshold", () => {
  assert.match(stateRulesVersion(R), /^state-rules-v1:[0-9a-f]{12}$/);
  const r2 = structuredClone(R) as StateRules; r2.retreat.limitDownMin = 21;
  assert.notEqual(stateRulesVersion(r2), stateRulesVersion(R));
});

// state-labeler.test.ts
test("a label depends only on the last 61 trading days", () => {
  /* 两个库在最后 61 个交易日完全相同、更早的行情不同 → 末日 label 相等；
     label 结果等于对同一窗口 classifySeries 的末项；label 越过 lastDate 抛 FutureDataAccessError */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/features
git commit -m "feat: add the versioned market-state rules with hysteresis and a labeler"
```

---

### Task 5: 谓词语言与打法编译

**Files:**
- Create: `contracts/playbook.schema.json`、`packages/playbooks/src/types.ts`、`packages/playbooks/src/predicate.ts`、`packages/playbooks/src/compile.ts`
- Test: `packages/playbooks/test/predicate.test.ts`、`packages/playbooks/test/compile.test.ts`

**Interfaces:**
- Consumes: Task 2、3 的特征；`EntrySpec`、`ExitPolicy`、`MarketState`、`DataTier`（`import type`）；`boardOf`；`canonicalJson`、`sha256Hex`。
- Produces（`types.ts`）：

```ts
export type StockFeature = "pct_change" | "is_limit_up_close" | "is_one_word_limit_up" | "is_broken_board" | "is_limit_down_close"
  | "consecutive_boards" | "max_boards_within" | "upper_shadow_pct" | "close_to_ma" | "drawdown_from_peak" | "rel_strength" | "amount";
export type MarketFeature = "mkt_limit_up" | "mkt_limit_down" | "mkt_broken_rate" | "mkt_max_height" | "mkt_breadth" | "mkt_prev_strong_return";
export type FeatureName = StockFeature | MarketFeature;
export type Term = { feature: FeatureName; n?: number; lag?: number } | { const: number } | { param: string };
export type Expr = { all: Expr[] } | { any: Expr[] } | { not: Expr } | { cmp: "gt" | "gte" | "lt" | "lte" | "eq"; left: Term; right: Term };
export interface PriceRule { base: "SIGNAL_CLOSE" | "SIGNAL_HIGH"; bps: number }
export interface PlaybookDef {
  id: string; family: string; title: string; sources: string[]; dataTier: DataTier;
  allowedStates: MarketState[]; params: Record<string, number>; when: Expr;
  entry: { mode: "OPEN_MARKETABLE"; upperBound: PriceRule | null } | { mode: "PASSIVE_LIMIT"; limit: PriceRule };
  exit: ExitPolicy; priority: Term; notes: string;
}
export interface PlaybookBatch { schema: "playbook-batch/1"; batchId: string; playbooks: PlaybookDef[] }
export interface PlaybookDraft { code: Code; priority: number; entry: EntrySpec; exit: ExitPolicy }   // 与 E0 的 SignalDraft 同形
export class PlaybookDefinitionError extends Error {}
```

- Produces（`predicate.ts`、`compile.ts`）：

```ts
export interface EvalContext { view: AsOfView; code: Code; params: Readonly<Record<string, number>>; memo: Map<string, number | null> }
export function evalTerm(t: Term, ctx: EvalContext): number | null;
export function evalExpr(e: Expr, ctx: EvalContext): boolean | null;
export function priceFromRule(rule: PriceRule, signalBar: DailyBar): number;   // floor(base × (10000 + bps) / 10000)
export interface CompiledPlaybook { readonly playbookId: string; readonly playbookHash: string; readonly def: PlaybookDef; emit(view: AsOfView): PlaybookDraft[] }
export function playbookHash(def: PlaybookDef): string;      // sha256Hex(canonicalJson({ def, featureLibrary: FEATURE_LIBRARY_VERSION }))
export function compilePlaybook(def: PlaybookDef): CompiledPlaybook;
```

**规则：**
- 特征项的求值日为 `view.tradingDays(lag + 1)[0]`（`lag` 缺省 0），可用交易日不足即为 null。个股特征映射到 Task 2 的同名函数，`n` 必填的特征（`max_boards_within`、`close_to_ma`、`drawdown_from_peak`、`rel_strength`）缺 `n` 在编译时报错；布尔特征取 1 / 0；`amount` 为当日成交额（分）。市场特征映射到 `marketDay(view, 求值日)` 的对应字段，按求值日记忆。
- 三值逻辑：`all` 有 false 即 false，否则有 null 即 null，否则 true；`any` 有 true 即 true，否则有 null 即 null，否则 false；`not null = null`；`cmp` 任一侧为 null 即 null。`eq` 用 `===`。
- `emit(view)`：候选为 `view.universe()` 中 `boardOf = "MAIN"`、证券为 `STOCK`、当日行 `TRADED` 且 `riskWarning === false` 的代码，升序；`when` 求值为 true 且 `priority` 非 null 的产出草稿。入场：`OPEN_MARKETABLE` 的上沿与 `PASSIVE_LIMIT` 的限价都按信号日行情用 `priceFromRule` 计算。
- `compilePlaybook` 校验：引用了 `params` 中没有的键、特征名未知、`lag` 不是 0–20 的整数、`n` 不是 1–120 的整数，抛 `PlaybookDefinitionError`。
- `contracts/playbook.schema.json` 描述 `PlaybookBatch`，`additionalProperties: false`；`Expr` 用递归 `$defs`；`id` 匹配 `^[A-Z][0-9]{2}-D-[a-z0-9-]+$`；`sources` 每项匹配 `^P\d{4}$`，至少一项；`allowedStates` 至少一项。

- [ ] **Step 1: 写失败的测试**

```ts
// predicate.test.ts（复用 Task 2 场景一）
const ctx = (date: IsoDate, params = {}) => ({ view: asOf(store, date), code: "sh600010", params, memo: new Map() });
const T = { cmp: "eq", left: { const: 1 }, right: { const: 1 } } as const;
const F = { cmp: "eq", left: { const: 1 }, right: { const: 0 } } as const;
const N = { cmp: "gt", left: { feature: "close_to_ma", n: 60 }, right: { const: 0 } } as const;   // 历史不足 → null
test("Kleene logic for all, any and not", () => {
  const c = ctx("2025-02-28");
  assert.equal(evalExpr({ all: [T, N] }, c), null);
  assert.equal(evalExpr({ all: [F, N] }, c), false);
  assert.equal(evalExpr({ any: [T, N] }, c), true);
  assert.equal(evalExpr({ any: [F, N] }, c), null);
  assert.equal(evalExpr({ not: N }, c), null);
  assert.equal(evalExpr({ not: F }, c), true);
});
test("lag reads an earlier day and params resolve", () => {
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 2 }, ctx("2025-02-28")), 3);
  assert.equal(evalTerm({ feature: "is_limit_down_close" }, ctx("2025-02-28")), 1);
  assert.equal(evalTerm({ param: "minBoards" }, ctx("2025-02-28", { minBoards: 2 })), 2);
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 9 }, ctx("2025-02-28")), null);
});
test("price rules floor in integer cents", () => {
  const b = bar("sh600010", "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331 });
  assert.equal(priceFromRule({ base: "SIGNAL_CLOSE", bps: -200 }, b), 1372);
  assert.equal(priceFromRule({ base: "SIGNAL_HIGH", bps: 0 }, b), 1464);
  assert.equal(priceFromRule({ base: "SIGNAL_CLOSE", bps: 333 }, b), 1446);
});

// compile.test.ts（本文件内的局部打法 DEF：截至前一日的近 5 日最高连板 ≥ minBoards（2）、当日跌幅 ≤ −5%、
//   次日开盘买、上沿为收盘 +5%、持有 1 日、优先级为 { feature: "max_boards_within", n: 5, lag: 1 }）
test("a compiled playbook emits drafts for matching codes only", () => {
  const drafts = compilePlaybook(DEF).emit(asOf(store, "2025-02-28"));
  assert.deepEqual(drafts, [{ code: "sh600010", priority: 3,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1323 }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null } }]);
});
test("hash covers params and the feature library version", () => {
  const h = playbookHash(DEF);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(playbookHash({ ...DEF, params: { ...DEF.params, minBoards: 3 } }), h);
  assert.equal(playbookHash(structuredClone(DEF)), h);
});
test("definition errors are caught at compile time", () => {
  assert.throws(() => compilePlaybook({ ...DEF, when: { cmp: "gt", left: { param: "nope" }, right: { const: 0 } } }), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, priority: { feature: "close_to_ma" } }), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, when: { cmp: "gt", left: { feature: "pct_change", lag: 21 }, right: { const: 0 } } }), PlaybookDefinitionError);
});
test("Review Focus 1: emission never reads past asOf", () => {
  /* 用 asOf(store, "2025-02-27") 编译求值，结果与"把 02-28 行情改掉后"的结果 deepEqual */
});
```

02-28 跌幅为 `1260 / 1400 − 1 = −10%`；截至 02-27 的近 5 日最高连板为 3，所以 `priority` 为 3；上沿 `floor(1260 × 10500 / 10000) = 1323`。库里另放一只当日上涨的主板股，确认它不产出草稿。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 schema 与三个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add contracts/playbook.schema.json packages/playbooks
git commit -m "feat: add the declarative predicate language and playbook compiler"
```

---

### Task 6: 注册表、生命周期与冻结锁

**Files:**
- Create: `packages/playbooks/src/registry.ts`、`packages/playbooks/src/freeze.ts`
- Test: `packages/playbooks/test/registry.test.ts`、`packages/playbooks/test/freeze.test.ts`

**Interfaces:**
- Consumes: Task 5；`Lifecycle`、`PlaybookRegistered`（Task 1）；`stateRulesVersion`（Task 4）。
- Produces:

```ts
export const AVAILABLE_TIERS: ReadonlySet<DataTier>;                      // 仅 "D"
export class LifecycleError extends Error {}
export interface RegistryEntry { def: PlaybookDef; compiled: CompiledPlaybook | null; lifecycle: Lifecycle }   // research 不编译
export interface Registry { batchId: string; batchHash: string; entries: readonly RegistryEntry[] }
export function batchHash(batch: PlaybookBatch): string;                 // sha256Hex(canonicalJson({ batch, featureLibrary }))
export function loadBatch(path: string, extractedPath?: string): PlaybookBatch;   // 契约 + 引用 + 唯一性
export function missingCitations(batch: PlaybookBatch, extractedText: string): string[];
export function buildRegistry(batch: PlaybookBatch, tiers?: ReadonlySet<DataTier>): Registry;
export const LIFECYCLE_TRANSITIONS: Readonly<Record<Lifecycle, readonly Lifecycle[]>>;
export function assertTransition(from: Lifecycle, to: Lifecycle): void;
export function toRegistrations(reg: Registry): PlaybookRegistered[];
// freeze.ts
export interface PlaybookLock {
  schema: "playbook-lock/1"; batchId: string; batchHash: string; featureLibrary: string; stateRulesVersion: string;
  playbooks: { playbookId: string; playbookHash: string }[]; confirmedBy: string; confirmedOn: IsoDate;
}
export function makeLock(reg: Registry, stateRulesVersion: string, confirmedBy: string, confirmedOn: IsoDate): PlaybookLock;
export function verifyLock(lock: PlaybookLock, reg: Registry, stateRulesVersion: string): { ok: true } | { ok: false; reason: string };
export function readLock(path: string): PlaybookLock | null;            // 文件不存在返回 null
```

**规则：**
- `loadBatch`：ajv 校验（违约时 `PlaybookDefinitionError` 消息含 JSON 路径）；`id` 重复报错；`extractedPath` 缺省为 `references/lunhui/extracted.txt`，引用的段落在其中找不到（按 `[Pxxxx]` 行首匹配）报错并列出全部缺失 id；逐个 `compilePlaybook` 以提前暴露定义错误。
- `buildRegistry`：`dataTier ∈ tiers` 的打法为 `shadow`，否则为 `research` 且 `compiled = null`。E1 不产生其他状态。
- 生命周期转移（设计第 7.2、12、13.2 节）：

| 从 | 允许到 |
|---|---|
| `research` | `shadow`、`retired` |
| `shadow` | `active`、`retired`、`research` |
| `active` | `dormant`、`shadow`、`retired` |
| `dormant` | `active`、`shadow`、`retired` |
| `retired` | `active`、`shadow` |

  `active → shadow` 对应"现役对现金显著为负，所有打法退回 shadow"；`retired → active` 对应复活扫描过闸门；`shadow → research` 对应数据层级失效。其余转移抛 `LifecycleError`。
- `verifyLock` 依次检查 `batchId`、`batchHash`、`featureLibrary`、`stateRulesVersion`、逐项 `playbookHash`；第一个不符项写进 `reason`。

- [ ] **Step 1: 写失败的测试**

```ts
test("tier decides shadow versus research", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a"), { ...defD("S01-D-b"), dataTier: "M" }]));
  assert.deepEqual(reg.entries.map((e) => [e.def.id, e.lifecycle, e.compiled === null]),
    [["R05-D-a", "shadow", false], ["S01-D-b", "research", true]]);
});
test("missing citations and duplicate ids are refused", () => {
  assert.deepEqual(missingCitations(batchOf([{ ...defD("R05-D-a"), sources: ["P0980", "P9999"] }]), "[P0980] 首阴反包\n"), ["P9999"]);
  assert.throws(() => loadBatch(writeTmp(batchOf([defD("R05-D-a"), defD("R05-D-a")]))), /duplicate/);
});
test("lifecycle transitions follow the design table", () => {
  assert.doesNotThrow(() => assertTransition("shadow", "active"));
  assert.doesNotThrow(() => assertTransition("retired", "active"));
  assert.throws(() => assertTransition("research", "active"), LifecycleError);
  assert.throws(() => assertTransition("dormant", "research"), LifecycleError);
});
test("registrations carry batch identity", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a")]));
  assert.deepEqual(toRegistrations(reg)[0], { playbookId: "R05-D-a", playbookHash: reg.entries[0]!.compiled!.playbookHash,
    family: "R05", title: "t", sources: ["P0980"], dataTier: "D", allowedStates: ["REPAIR"], lifecycle: "shadow",
    batchId: "b-test", batchHash: reg.batchHash });
});
// freeze.test.ts
test("a lock verifies against its registry and names the first mismatch", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a")])), v = stateRulesVersion(STATE_RULES_V1);
  const lock = makeLock(reg, v, "user", "2026-12-01");
  assert.deepEqual(verifyLock(lock, reg, v), { ok: true });
  const changed = buildRegistry(batchOf([{ ...defD("R05-D-a"), params: { minBoards: 3 } }]));
  assert.deepEqual(verifyLock(lock, changed, v), { ok: false, reason: "batchHash" });
  assert.deepEqual(verifyLock(lock, reg, "state-rules-v1:000000000000"), { ok: false, reason: "stateRulesVersion" });
  assert.equal(readLock(tmpPath()), null);
});
```

`defD`、`batchOf`、`writeTmp`、`tmpPath` 是本文件内的局部函数；`batchOf` 生成 `batchId "b-test"`。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/playbooks
git commit -m "feat: add the playbook registry, lifecycle rules and freeze lock"
```

---

### Task 7: 首批打法清单（待用户确认的打法清单）

**Files:**
- Create: `packages/playbooks/data/batch-1.json`
- Test: `packages/playbooks/test/batch.test.ts`

**Interfaces:**
- Consumes: `loadBatch`、`buildRegistry`（Task 6）；`compilePlaybook`（Task 5）；Task 3 的 `MarketFeatureCache` 不需要。
- Produces: 批次 `batch-1`。**换清单只改这一个文件**；锁文件由命令生成，不手写。

**待用户确认的打法清单**（选择理由：只用 D 层特征即可写成确定性谓词，次日入场，覆盖三个打法族与两种入场口径；S01、S02 的原规格仍等 M 层）：

| id | 族 | 原文 | 日线近似 | 入场 / 退出 | 允许状态 |
|---|---|---|---|---|---|
| `S01-D-core-repair` | S01 | 分歧与修复：P0243、P0249、P0258–P0259、P0264、P0268、P0273、P0305、P0307–P0308 | 近 10 日最高连板 ≥ 3 的核心，前一日分歧（跌 ≥ 5% 或炸板），当日修复（涨 ≥ 2% 且站上 5 日线），全市场跌停 ≤ 15，当日非一字 | 开盘可成交，上沿收盘 +5%；持有 2 日，止损 −5% | `REPAIR`、`EXPANSION` |
| `R05-D-first-yin` | R05 | 首阴反包：P0286、P0544、P0979–P0980、P0983、P0985、P0987–P0988 | 前一日连板 ≥ 2 且非一字，当日跌 ≥ 5% | 开盘可成交，上沿收盘 +5%；持有 1 日 | `REPAIR`、`EXPANSION` |
| `R05-D-upper-shadow` | R05 | 反包上影线：P0551、P1030–P1031、P1033–P1034 | 近 10 日最高连板 ≥ 2，当日上影线 ≥ 5%、涨幅 ≤ 3%、未涨停 | 开盘可成交，上沿为当日最高价（"不过昨日高点"，P1033）；持有 1 日 | `IGNITION`、`REPAIR`、`EXPANSION` |
| `R06-D-old-dragon-platform` | R06 | 老龙平台低吸：P0195、P0325、P0331、P0449、P1106、P1108、P1110、P1113、P1166–P1169 | 近 60 日最高连板 ≥ 5，自 60 日高点回撤 25%–50%，收盘距 20 日线 ±3%，当日非涨停非跌停 | 被动限价收盘 −2%；持有 5 日，止损 −7%，止盈 +10% | `IGNITION`、`REPAIR`、`EXPANSION` |

刻意不收入、留作备选：冰点后反核（R01，P0454–P0544，冲突表裁决"不预测必反弹"），一进二与竞价类（R02，需集合竞价执行），以及一切需要题材成员的打法（E 层）。

- [ ] **Step 1: 写 `batch-1.json`**

```json
{
  "schema": "playbook-batch/1",
  "batchId": "batch-1",
  "playbooks": [
    {
      "id": "S01-D-core-repair", "family": "S01", "title": "核心分歧后的日线修复",
      "sources": ["P0243", "P0249", "P0258", "P0259", "P0264", "P0268", "P0273", "P0305", "P0307", "P0308"],
      "dataTier": "D", "allowedStates": ["REPAIR", "EXPANSION"],
      "params": { "minCoreBoards": 3, "divergeDrop": -0.05, "repairRise": 0.02, "maxMarketLimitDown": 15 },
      "when": { "all": [
        { "cmp": "gte", "left": { "feature": "max_boards_within", "n": 10, "lag": 1 }, "right": { "param": "minCoreBoards" } },
        { "any": [
          { "cmp": "lte", "left": { "feature": "pct_change", "lag": 1 }, "right": { "param": "divergeDrop" } },
          { "cmp": "eq", "left": { "feature": "is_broken_board", "lag": 1 }, "right": { "const": 1 } } ] },
        { "cmp": "gte", "left": { "feature": "pct_change" }, "right": { "param": "repairRise" } },
        { "cmp": "gte", "left": { "feature": "close_to_ma", "n": 5 }, "right": { "const": 0 } },
        { "cmp": "eq", "left": { "feature": "is_one_word_limit_up" }, "right": { "const": 0 } },
        { "cmp": "lte", "left": { "feature": "mkt_limit_down" }, "right": { "param": "maxMarketLimitDown" } } ] },
      "entry": { "mode": "OPEN_MARKETABLE", "upperBound": { "base": "SIGNAL_CLOSE", "bps": 500 } },
      "exit": { "maxHoldDays": 2, "stopLossPct": -0.05, "takeProfitPct": null },
      "priority": { "feature": "max_boards_within", "n": 10, "lag": 1 },
      "notes": "无题材成员数据，以全市场跌停数代替'亏钱效应未扩散'；核心以近 10 日最高连板近似，不等于原文的题材核心。"
    },
    {
      "id": "R05-D-first-yin", "family": "R05", "title": "连板股首阴次日反包",
      "sources": ["P0286", "P0544", "P0979", "P0980", "P0983", "P0985", "P0987", "P0988"],
      "dataTier": "D", "allowedStates": ["REPAIR", "EXPANSION"],
      "params": { "minPriorBoards": 2, "yinDrop": -0.05 },
      "when": { "all": [
        { "cmp": "gte", "left": { "feature": "consecutive_boards", "lag": 1 }, "right": { "param": "minPriorBoards" } },
        { "cmp": "eq", "left": { "feature": "is_one_word_limit_up", "lag": 1 }, "right": { "const": 0 } },
        { "cmp": "lte", "left": { "feature": "pct_change" }, "right": { "param": "yinDrop" } } ] },
      "entry": { "mode": "OPEN_MARKETABLE", "upperBound": { "base": "SIGNAL_CLOSE", "bps": 500 } },
      "exit": { "maxHoldDays": 1, "stopLossPct": null, "takeProfitPct": null },
      "priority": { "feature": "consecutive_boards", "lag": 1 },
      "notes": "原文买点在巨阴尾盘或次日竞价（P0992–P0993），产品范围不允许，改为次日 9:30 开盘可成交；'换手足、筹码集中低位'（P0986）无日线代理，未纳入。"
    },
    {
      "id": "R05-D-upper-shadow", "family": "R05", "title": "人气股上影线次日反包",
      "sources": ["P0551", "P1030", "P1031", "P1033", "P1034"],
      "dataTier": "D", "allowedStates": ["IGNITION", "REPAIR", "EXPANSION"],
      "params": { "minRecentBoards": 2, "minShadow": 0.05, "maxClose": 0.03 },
      "when": { "all": [
        { "cmp": "gte", "left": { "feature": "max_boards_within", "n": 10 }, "right": { "param": "minRecentBoards" } },
        { "cmp": "gte", "left": { "feature": "upper_shadow_pct" }, "right": { "param": "minShadow" } },
        { "cmp": "lte", "left": { "feature": "pct_change" }, "right": { "param": "maxClose" } },
        { "cmp": "eq", "left": { "feature": "is_limit_up_close" }, "right": { "const": 0 } } ] },
      "entry": { "mode": "OPEN_MARKETABLE", "upperBound": { "base": "SIGNAL_HIGH", "bps": 0 } },
      "exit": { "maxHoldDays": 1, "stopLossPct": null, "takeProfitPct": null },
      "priority": { "feature": "max_boards_within", "n": 10 },
      "notes": "上沿取信号日最高价，对应原文'市场不好时只做不过昨日高点的'（P1033），不区分市场好坏。"
    },
    {
      "id": "R06-D-old-dragon-platform", "family": "R06", "title": "老龙回撤到 20 日线的平台低吸",
      "sources": ["P0195", "P0325", "P0331", "P0449", "P1106", "P1108", "P1110", "P1113", "P1166", "P1167", "P1168", "P1169"],
      "dataTier": "D", "allowedStates": ["IGNITION", "REPAIR", "EXPANSION"],
      "params": { "minPeakBoards": 5, "minDrawdown": -0.5, "maxDrawdown": -0.25, "maBand": 0.03 },
      "when": { "all": [
        { "cmp": "gte", "left": { "feature": "max_boards_within", "n": 60 }, "right": { "param": "minPeakBoards" } },
        { "cmp": "gte", "left": { "feature": "drawdown_from_peak", "n": 60 }, "right": { "param": "minDrawdown" } },
        { "cmp": "lte", "left": { "feature": "drawdown_from_peak", "n": 60 }, "right": { "param": "maxDrawdown" } },
        { "cmp": "lte", "left": { "feature": "close_to_ma", "n": 20 }, "right": { "param": "maBand" } },
        { "not": { "cmp": "lt", "left": { "feature": "close_to_ma", "n": 20 }, "right": { "const": -0.03 } } },
        { "cmp": "eq", "left": { "feature": "is_limit_up_close" }, "right": { "const": 0 } },
        { "cmp": "eq", "left": { "feature": "is_limit_down_close" }, "right": { "const": 0 } } ] },
      "entry": { "mode": "PASSIVE_LIMIT", "limit": { "base": "SIGNAL_CLOSE", "bps": -200 } },
      "exit": { "maxHoldDays": 5, "stopLossPct": -0.07, "takeProfitPct": 0.10 },
      "priority": { "feature": "max_boards_within", "n": 60 },
      "notes": "'跌到黄金分割 0.38–0.5'（P1169）以 60 日回撤 25%–50% 近似；'不能横太久'（P1168）未纳入；'节后必反抽'（P1157）不采纳。"
    }
  ]
}
```

`R06` 的 `−0.03` 下沿写成常量而非参数，是为了演示 `not` 的用法；用户可改成参数。

- [ ] **Step 2: 写通用批次测试（不断言具体打法）**

```ts
const batch = loadBatch("packages/playbooks/data/batch-1.json");
test("the batch file is valid, cited and compilable", () => {
  assert.equal(batch.schema, "playbook-batch/1");
  assert.ok(batch.playbooks.length >= 3 && batch.playbooks.length <= 5, String(batch.playbooks.length));
  assert.deepEqual(missingCitations(batch, readFileSync("references/lunhui/extracted.txt", "utf8")), []);
  for (const e of buildRegistry(batch).entries) {
    assert.equal(e.lifecycle, e.def.dataTier === "D" ? "shadow" : "research");
    assert.ok(e.def.exit.maxHoldDays >= 1 && e.def.exit.maxHoldDays <= RULER_R0_DRAFT.maxHoldDays);
  }
});
test("every playbook emits deterministically on a synthetic store", () => {
  /* 用 Task 2 场景一扩展出的 70 个交易日合成库：每个 shadow 打法在每个日子上 emit 两次结果 deepEqual，
     且全部草稿的 code 为主板代码、priority 为有限数 */
});
test("the lock, if present, matches the batch", () => {
  const lock = readLock("packages/playbooks/data/batch-1.lock.json");
  if (lock !== null) assert.deepEqual(verifyLock(lock, buildRegistry(batch), stateRulesVersion(STATE_RULES_V1)), { ok: true });
});
```

- [ ] **Step 3: 运行** — Run: `npm test && npm run typecheck` → Expected: PASS（锁文件此时不存在，第三项测试不做断言）。
- [ ] **Step 4: Commit**

```bash
git add packages/playbooks/data/batch-1.json packages/playbooks/test/batch.test.ts
git commit -m "feat: transcribe the first batch of daily-layer playbooks for user review"
```

---

### Task 8: 对照臂与回放驱动扩展

**Files:**
- Create: `packages/replay/src/playbook-source.ts`、`packages/replay/src/arms.ts`
- Modify: `packages/replay/src/driver.ts`、`packages/replay/src/fold.ts`
- Test: `packages/replay/test/arms.test.ts`、`packages/replay/test/driver-e1.test.ts`

**Interfaces:**
- Consumes: E0 Task 9、11、13 的全部接口；Task 1 的新事件；Task 4 的 `StateLabeler`；Task 6 的 `Registry`、`PlaybookLock`、`toRegistrations`。
- Produces（`playbook-source.ts`、`arms.ts`）：

```ts
export function toSignalSource(c: CompiledPlaybook): SignalSource;
export function registrySources(reg: Registry): SignalSource[];            // 跳过 compiled 为 null 的条目，保持文件顺序
export const CASH_ARM_ID = "arm:cash", REFERENCE_ARM_ID = "arm:reference-pool", LITERAL_ARM_ID = "arm:literal";
export const REFERENCE_PLAYBOOK_ID = "ref:strong-portfolio";
export interface RegisteredArm { spec: ArmSpec; registration: ArmRegistered }
export function cashArm(): RegisteredArm;                                  // 份额恒为 0，shares 为空
export function literalArm(reg: Registry): RegisteredArm;                  // 见决定 8
export function referenceArmRegistration(holdDays: number): ArmRegistered; // kind "REFERENCE_POOL"，shares 为空
```

- Produces（`driver.ts` 修改）：

```ts
export interface ReplayOptions {
  /* E0 全部字段，另加： */
  env?: Env;                                        // 缺省 "replay"
  stateLabeler?: StateLabeler;                      // 缺省时标签为 { "UNKNOWN", "none" }，与 E0 一致
  registrations?: readonly PlaybookRegistered[];
  armRegistrations?: readonly ArmRegistered[];      // 与 arms 按 armId 一一对应
  referenceArm?: boolean;
  lock?: PlaybookLock | null;
}
export class UnfrozenPlaybooksError extends Error {}
```

- Produces（`fold.ts` 修改）：`verifyFold` 额外核对 `CASH` 与 `LITERAL` 臂；新增 `verifyReferenceArm(records: readonly LedgerRecord[], store: DailyStore, ruler: Ruler): { ok: boolean; mismatches: string[] }`。

**驱动流程变更（在 E0 第 1–8 条上修改）：**
1. `runId` 的哈希输入增加 `env`、`stateRuleVersion`（无标注器时为 `"none"`）、`armIds`、`registrations` 的 `playbookHash` 列表与 `referenceArm`。
2. 角色检查：`allowHiddenRoles` 为真且存在 `playbookId` 不以 `demo:` 开头的信号源时，要求 `lock` 非空且每个信号源的 `(playbookId, playbookHash)` 都出现在 `lock.playbooks` 中，否则在创建账本之前抛 `UnfrozenPlaybooksError`，消息列出未冻结的打法。
3. `RunStarted` 之后依次写 `PlaybookRegistered`（按给定顺序）与 `ArmRegistered`（按 `arms` 顺序，参考池臂最后）。
4. 每个信号日 `t` 先写 `MarketStateLabeled`（有标注器时），再写当日信号；`Signal.state = { state, ruleVersion }`，`Signal.env = env`。
5. 臂日分对决策日 `D` 取 `t = prevTradingDay(D)` 的状态，写入 `ArmDayScored.state`。参考池臂：`baselineReturn(strongPortfolio(asOf(store, t)), t, ruler.referenceHoldDays, ctx)`；`SCORED` 写 `{ status: "SCORED", score: b, components: [{ playbookId: REFERENCE_PLAYBOOK_ID, share: 1, score: b }] }`，`NO_DATA` 写 `INCOMPLETE`、`score: null`，`PENDING` 不写。
6. `verifyFold`：对 `CASH` 与 `LITERAL` 臂，用 `ArmRegistered.shares`、对应信号日的 `MarketStateLabeled.state` 与已写的 `PlaybookDayScored` 按 E0 `armDayScore` 重算，与记录严格相等；当日份额大于 0 的任一组件打法没有 `PlaybookDayScored` 时，该臂当日不应有记录。

**字面臂份额：**对每个状态 `s`，`E_s` 为 `allowedStates` 含 `s` 且 `compiled` 非空的条目；`share(p, s) = p ∈ E_s ? 1 / |E_s| : 0`。`shares` 只列出份额大于 0 的行，按状态在 `MarketState` 中的顺序、再按文件顺序排列。

- [ ] **Step 1: 写失败的测试**

```ts
// arms.test.ts
test("literal arm splits the budget among playbooks allowed in each state", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a", ["REPAIR", "EXPANSION"]), defD("R06-D-b", ["REPAIR"])]));
  const arm = literalArm(reg);
  assert.equal(arm.spec.share("R05-D-a", "REPAIR"), 0.5);
  assert.equal(arm.spec.share("R06-D-b", "REPAIR"), 0.5);
  assert.equal(arm.spec.share("R05-D-a", "EXPANSION"), 1);
  assert.equal(arm.spec.share("R06-D-b", "RETREAT"), 0);
  assert.deepEqual(arm.registration.shares, [
    { state: "EXPANSION", playbookId: "R05-D-a", share: 1 },
    { state: "REPAIR", playbookId: "R05-D-a", share: 0.5 }, { state: "REPAIR", playbookId: "R06-D-b", share: 0.5 }]);
});
test("cash arm is always zero", () => {
  assert.equal(cashArm().spec.share("anything", "EXPANSION"), 0);
  assert.deepEqual(cashArm().registration, { armId: "arm:cash", kind: "CASH", shares: [], holdDays: null });
});

// driver-e1.test.ts（沿用 E0 Task 13 的测试库与尺子；本文件的 fixedLabeler 按日期表返回状态）
test("registrations, arm registrations and state labels are written in order", () => {
  const recs = readLedger(runReplay(e1Opts()).ledgerPath);
  assert.deepEqual(recs.slice(0, 6).map((r) => r.type),
    ["RunStarted", "PlaybookRegistered", "PlaybookRegistered", "ArmRegistered", "ArmRegistered", "ArmRegistered"]);
  const sig = recs.find((r) => r.type === "SignalEmitted")!;
  const lab = recs.find((r) => r.type === "MarketStateLabeled" && r.payload.date === sig.payload.signalDate)!;
  assert.equal(sig.payload.state.state, lab.payload.state);
  assert.equal(sig.payload.env, "replay");
});
test("cash, literal and reference arms are scored and fold back", () => {
  const sum = runReplay(e1Opts()), recs = readLedger(sum.ledgerPath);
  const armIds = new Set(recs.filter((r) => r.type === "ArmDayScored").map((r) => r.payload.armId));
  assert.deepEqual([...armIds].sort(), ["arm:cash", "arm:literal", "arm:reference-pool"]);
  assert.ok(recs.filter((r) => r.type === "ArmDayScored" && r.payload.armId === "arm:cash").every((r) => r.payload.score === 0));
  assert.deepEqual(verifyFold(recs, testRuler), { ok: true, mismatches: [] });
  assert.deepEqual(verifyReferenceArm(recs, testStore, testRuler), { ok: true, mismatches: [] });
});
test("Review Focus 5: a tampered literal arm score fails the fold", () => {
  /* 把一条 arm:literal 的 ArmDayScored.score 加 1e-9 → verifyFold 返回 ok false，mismatches 含 armId 与日期 */
});
test("Review Focus 4: hidden roles without a lock are refused before any file is written", () => {
  /* split 改为覆盖 VAL；allowHiddenRoles true、lock null → UnfrozenPlaybooksError，账本与 .tmp 都不存在；
     lock 里少一个打法 → 同样报错并在消息中列出该 playbookId；
     完整 lock → 运行成功；demo:limit-up-follow 单独运行无需 lock（E0 行为不变） */
});
test("env shadow is recorded and runId depends on labeler and arms", () => {
  /* env "shadow" → RunStarted.env 与每个 Signal.env 为 "shadow"；换一个标注器版本或去掉 referenceArm → runId 不同 */
});
test("the same inputs still produce a byte-identical ledger", () => { /* 两次运行逐字节相同 */ });
```

`e1Opts()` 用 `registrySources(reg)`、`[cashArm(), literalArm(reg)]` 的 `spec` 与 `registration`、`referenceArm: true`、`fixedLabeler`、`toRegistrations(reg)` 组装，`reg` 由两个局部打法构成。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现与修改**，按上述流程。E0 的驱动测试必须保持通过。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/replay
git commit -m "feat: score cash, reference and literal arms with state labels and a freeze gate"
```

---

### Task 9: 开发段报告与命令行

**Files:**
- Create: `packages/evaluation/src/dev-report.ts`、`packages/replay/src/ranges.ts`
- Modify: `packages/replay/src/cli.ts`
- Test: `packages/evaluation/test/dev-report.test.ts`、`packages/replay/test/cli-e1.test.ts`

**Interfaces:**
- Consumes: `readLedger`、`buildSplit`、`visibilityOf`（E0）；Task 4、6、8。
- Produces（`dev-report.ts`）：

```ts
export interface CellStats {
  signals: number; filled: number; unfillable: number; missing: number; pending: number;
  fillRate: number | null;      // filled / (filled + unfillable)
  missingRate: number | null;   // missing / (filled + unfillable + missing)
  meanR: number | null; meanA: number | null;
  scoredDays: number; incompleteDays: number; meanDayScore: number | null;
}
export interface ArmStats { scoredDays: number; incompleteDays: number; meanScore: number | null }
export interface DevReport {
  runId: string; rulerId: string; profile: SlippageProfile; dataCertified: boolean; env: Env;
  batchId: string | null; batchHash: string | null; stateRuleVersion: string | null;
  stateDays: Partial<Record<MarketState, number>>;
  playbooks: Record<string, { lifecycle: Lifecycle | null; total: CellStats; byState: Partial<Record<MarketState, CellStats>> }>;
  arms: Record<string, { total: ArmStats; byState: Partial<Record<MarketState, ArmStats>> }>;
  hiddenSignals: number;
}
export function buildDevReport(records: readonly LedgerRecord[], split: Split, roles?: readonly DataRole[]): DevReport;   // roles 缺省 ["DEV"]
export function renderDevReport(r: DevReport): string;
```

- Produces（`ranges.ts`）：`devRange(split: Split, tradingDays: readonly IsoDate[], warmupDays: number, maxHoldDays: number): { from: IsoDate; to: IsoDate }`；`forwardRange(split: Split, tradingDays: readonly IsoDate[], lastDate: IsoDate): { from: IsoDate; to: IsoDate } | null`。

**规则：**
- 信号的状态取其 `Signal.state.state`；结果的角色按 `visibilityOf(split, touchedDates)`，尚无结果者按决策日。角色不在 `roles` 中的只计入 `hiddenSignals`。日分与臂日分按决策日的角色筛选。`stateDays` 按 `MarketStateLabeled` 的日期角色筛选。
- `renderDevReport` 前三行为 `工程报告：不作有效性声明`、（未认证时）`探索性结果：历史数据尚未认证`、`统计范围：<roles 以顿号连接>`；随后是状态天数表、每个打法的总表与分状态表、各臂的总表与分状态表（参考池臂的分状态均值即设计第 8.8 节的"市场状态区分度"诊断）。
- `devRange`：`from` 为 `historyStart` 起第 `warmupDays` 个交易日（序号从 0 起），`to` 为最后一个 `DEV` 日往前 `maxHoldDays` 个交易日。`forwardRange`：`historyEnd` 之后第一个交易日到 `lastDate`，没有则 null。
- 命令行（E0 的 `replay`、`report` 保持兼容）：
  - `replay --store <dir> --batch <id> (--dev | --from <d> --to <d>) [--profile base] [--allow-hidden-roles]`：批次文件为 `packages/playbooks/data/<id>.json`，锁为 `<id>.lock.json`；装配 `registrySources`、现金臂、字面臂、参考池臂、`createStateLabeler(store)`。`--batch` 与 `--source` 互斥。
  - `shadow --store <dir> --batch <id> [--profile base]`：`forwardRange`，`env "shadow"`，`allowHiddenRoles: true`；锁缺失或不符时退出码 3，标准错误输出 `verifyLock` 的原因，不写文件。
  - `report --store <dir> --ledger <path> [--dev | --forward]`：`--dev` 用 `roles ["DEV"]`，`--forward` 用 `["FORWARD_PUBLIC"]`；不带时为 E0 的报告。
  - `freeze-playbooks --batch <id> --confirmed-by <name> --date <YYYY-MM-DD>`：写锁文件；锁已存在时退出码 4，不覆盖。

- [ ] **Step 1: 写失败的测试**

```ts
// dev-report.test.ts（合成记录：同一打法在 DEV 的 REPAIR 日 2 个 FILLED（r 0.02、0.04）、1 个 UNFILLABLE、1 个 MISSING；
//   在 DEV 的 RETREAT 日 1 个 FILLED（r −0.03）；在 FORWARD_PUBLIC 与 VAL 各 1 个 FILLED）
test("only DEV outcomes are counted, by state", () => {
  const r = buildDevReport(records(), split);
  const p = r.playbooks["R05-D-a"]!;
  assert.equal(p.total.signals, 5);
  assert.equal(p.byState.REPAIR!.fillRate, 2 / 3);
  assert.equal(p.byState.REPAIR!.missingRate, 1 / 4);
  assert.ok(Math.abs(p.byState.REPAIR!.meanR! - 0.03) < 1e-15);
  assert.equal(p.byState.RETREAT!.meanR, -0.03);
  assert.equal(r.hiddenSignals, 2);
});
test("arms are averaged over scored days and incomplete days are counted", () => {
  /* arm:literal 在 DEV 有 SCORED 0.01、0.03 与 1 个 INCOMPLETE → meanScore 0.02、incompleteDays 1 */
});
test("rendering states scope and never prints hidden roles", () => {
  const text = renderDevReport({ ...buildDevReport(records(), split), dataCertified: false });
  assert.match(text, /^工程报告：不作有效性声明\n探索性结果：历史数据尚未认证\n统计范围：DEV\n/);
  assert.doesNotMatch(text, /VAL|SEALED|FORWARD/);
});
test("dev and forward ranges", () => {
  /* E0 split 测试用的 100 日日历、embargo 3、warmup 10、maxHold 5 → devRange = { from: days[10], to: days[54] }；
     historyEnd 后再加 4 个交易日 → forwardRange = { from: 第 101 日, to: lastDate }；没有前向日 → null */
});

// cli-e1.test.ts（writeStoreDir 写一个 90 个交易日的合成库；批次与锁写到临时目录，用 LUNHUI_PLAYBOOK_DIR 环境变量指过去）
test("cli replay --batch --dev then report --dev", () => { /* 两步退出码均为 0；报告第三行为 "统计范围：DEV" */ });
test("shadow without a lock exits 3 and writes nothing", () => { /* 退出码 3；ledger 目录无新文件 */ });
test("freeze-playbooks writes a lock once", () => { /* 第一次 0、生成的锁通过 verifyLock；第二次 4 */ });
test("shadow with a lock runs over the forward range", () => { /* 库的 historyEnd 设在倒数第 5 日 → 退出码 0，RunStarted.env "shadow" */ });
```

`LUNHUI_PLAYBOOK_DIR` 缺省为 `packages/playbooks/data`，只为测试隔离而设，在 `packages/README.md` 中注明。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现与修改**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation packages/replay
git commit -m "feat: add the DEV-only replay report and batch, shadow and freeze commands"
```

---

### Task 10: 真实数据的开发段回放、清单确认与冻结

**Files:**
- Modify: `packages/README.md`（E1 一节）
- Create（用户确认之后）：`packages/playbooks/data/batch-1.lock.json`

**Interfaces:**
- Consumes: 全部前序任务的命令；E0 Task 17 的 `market-store/`（完整回补已完成）。

- [ ] **Step 1: 全量回归**

Run: `npm test && npm run test:py && npm run typecheck`
Expected: 全部通过。

- [ ] **Step 2: 开发段回放，三档滑点**

Run: `npm run replay -- --store market-store --batch batch-1 --dev --profile base`，再分别以 `conservative`、`extreme` 运行。
Expected: 三次都不需要 `--allow-hidden-roles`；打印的区间 `to` 早于第一个 `EMBARGO` 日；三份账本的 `runId` 不同。

- [ ] **Step 3: 复跑一致**

删除 `base` 账本后重跑同一命令。Expected: `headHash` 与第一次相同。

- [ ] **Step 4: 开发段报告**

Run: `npm run report -- --store market-store --ledger market-store/ledger/<runId>-base.jsonl --dev`
Expected: 前三行为固定表头且第三行是 `统计范围：DEV`；输出中不出现 `VAL`、`SEALED`、`FORWARD`；状态天数表七个状态里至少四个非零；每个打法的信号数都大于 0。

任何一个打法在开发段信号数为 0，或某个状态占开发段天数超过 60%，记下来，**不要改阈值**，在下一步一并报告给用户：前者是清单问题，后者是状态规则问题，二者都只能在冻结之前、只依据开发段修改。

- [ ] **Step 5: 交给用户确认清单（闸门）**

把以下材料交给用户：Task 7 的清单表、`batch-1.json` 的 `notes`、三档报告。请用户确认、增删或改参数。修改只动 `batch-1.json`（以及必要时的 `STATE_RULES_V1`），然后回到 Step 2 重跑。**用户明确确认之前不执行 Step 6。**

- [ ] **Step 6: 冻结（用户确认之后）**

Run: `npm run freeze-playbooks -- --batch batch-1 --confirmed-by <用户给出的名字> --date <确认日期>`
Expected: 生成 `packages/playbooks/data/batch-1.lock.json`；`npm test` 中批次测试的锁核对通过。

- [ ] **Step 7: 前向影子**

Run: `npm run shadow -- --store market-store --batch batch-1`，然后 `npm run report -- --store market-store --ledger <该账本> --forward`
Expected: 退出码 0；前向每个已收盘交易日都有 `MarketStateLabeled` 与各打法的 `PlaybookDayScored`（尚未了结的除外）；报告只显示 `FORWARD_PUBLIC`。

- [ ] **Step 8: 更新运行手册**

在 `packages/README.md` 增加 E1 一节：批次文件与锁的位置、换清单只改一个文件、冻结流程与"冻结前不得触及验证段与封存段"、开发段与前向影子的命令、报告的读法与"不作有效性声明"。

- [ ] **Step 9: Commit**

```bash
git add packages/README.md packages/playbooks/data/batch-1.lock.json
git commit -m "docs: add the E1 runbook and freeze the user-confirmed first playbook batch"
```

**E1 完成条件（设计第 18 节）与对应证据：**

| 条件 | 证据 |
|---|---|
| 打法清单与初始参数在接触验证段之前冻结 | Task 8 的冻结闸测试；Task 9 的 `shadow` 无锁拒绝；Step 6 的锁在任何隐藏角色运行之前生成 |
| 每个打法在开发段与前向上都能逐日产出信号与结果 | Step 4 的开发段报告；Step 7 的前向影子账本 |
| 报告含分状态表现、成交率、缺失率 | Task 9 的 `CellStats` 与分状态表 |
| 不作有效性声明 | 报告第一行固定；只统计 `DEV` |
| 现金、参考池、字面臂逐日计分 | Task 8 的三臂测试与折叠核对 |
| 用户确认打法清单 | Step 5 的闸门；锁文件中的 `confirmedBy` |

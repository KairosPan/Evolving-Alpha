# E0 尺子、账本与日线数据 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建成自进化系统的地基：日线时点数据（历史回补加每日前向采集）、按可成交口径结算的尺子、只追加的决策账本、打法日分与臂日分、配对日差统计，以及只看开发段的回放驱动。

**Architecture:** 一个无构建步骤的 TypeScript 模块化单体，放在仓库根的 `packages/` 下，`src/` 之间的依赖方向为 `data ← ledger ← evaluation ← replay`；`scripts/` 与测试不受此限制。Python 只负责把 baostock 数据写成一种归一化文件格式；引擎只读这种格式，不认识任何数据源。账本是每次回放一份的只追加 JSONL，带哈希链，所有统计都能从账本重算。

**Tech Stack:** Node ≥ 22.18（原生类型擦除，直接运行 `.ts`）、`node:test`、ajv 8、TypeScript 5（仅类型检查）；数据摄取用 Python 3.13 + baostock，经 `uv run` 运行。

**Spec:** `docs/superpowers/specs/2026-11-26-self-evolution-design.md`。本计划实现其第 18 节的 E0，依据主要是第 8、9、11.5、16 节和附录 C。

**不在本计划内：** 打法库与市场状态判定（E1）、合成检定与尺子签字（E2）、配比层与闸门（E3 起）、`contracts/decision.schema.json` 的改动、`frontend/` 的任何改动。

**执行位置：** 在基于 `codex/lunhui-agent-design` 的独立 worktree 中执行（superpowers:using-git-worktrees）。执行前，设计文档和本计划需先提交到该分支，worktree 才看得到。主工作区里用户未提交的 `frontend/` 改动不要碰。

## Global Constraints

- Node ≥ 22.18。只写可擦除语法：不用 `enum`、`namespace`、构造函数参数属性；相对与子路径导入都带 `.ts` 扩展名；只导入类型时用 `import type`。
- 运行时依赖只有 `ajv@8`；开发依赖只有 `typescript@5`（≥ 5.8）和 `@types/node@22`。Python 侧只依赖 `baostock`，单元测试只用标准库。
- 价格一律用整数"分"，成交量用整数"股"，成交额用整数"分"；收益率用 `number`。
- 日期一律是 `YYYY-MM-DD` 字符串，指上海交易日。
- 任何成交都不使用集合竞价价，也不使用收盘价（设计第 8.3 节）。
- 账本事件里不放墙钟时间；同一输入两次回放产生逐字节相同的账本。
- 真实数据只放在 `market-store/`，不入库；测试数据由测试代码生成，标为合成。
- 附录 C 中 E0 用到的值照抄：每打法每日名额 `K = 2`；日线滑点 30 / 60 / 120 bps；不完整决策日上限 10%；历史切分 60% / 25% / 15%；前向封存周占四分之一；自助法块长 5、重抽 10,000 次。
- 不创建任何定时任务。每日采集的调度由用户决定。

## 本计划替设计做的决定

设计第 20 节把这些留给实施者。它们都写进尺子草案 `r0-draft` 或数据认证材料，用户审阅时可以推翻。

1. **数据源用 baostock**：一个来源同时给出未复权价、交易所口径的前收盘、逐日停牌标记、逐日风险警示标记，以及含已退市股票的全量代码表。备用核对源是腾讯未复权日 K。
2. **历史区间 2018-01-02 至 2026-11-27**（草案）。数据认证时与切分参数一起冻结。
3. **公司行动用前收盘推出的因子处理**：持有期内每个交易日乘 `前一日收盘 / 当日前收盘`，不另接分红数据。
4. **名义单笔金额 12,500 元**（风控初值 50 万元乘单笔上限 2.5%），佣金 0.025%、最低 5 元。名义金额只用来计算最低佣金，结算不按手数取整。
5. **最长持有 10 个交易日**，切分的隔离期也取 10 个交易日。
6. **参考收益 `b` 一律用标准参考交易**，持有期取该信号自己的 `H`。参考池臂的持有期取 1 天。
7. **止损按收盘价判定，次日开盘卖出；止盈是从次日起挂的被动限价卖单。**
8. **买入按开盘价加滑点计价，滑点后的价格只要达到涨停价就记不可成交。**这条比设计第 8.3 节多一层保守。
9. **新股上市后前 5 个交易日不可入场**，覆盖注册制主板新股前 5 日不设涨跌幅的情况。
10. **深市主板风险警示股在 2026-07-06 之后的涨跌幅尚未核实**，规则模块先拒绝。核实后补上。
11. **一笔结果的可见性取它用到的日子里最严格的角色**，防止公开周的结果泄露封存周的价格。
12. **持有期内退市或缺数据记 `MISSING`**，不虚构卖出。

## Review Focus

1. 持有期内除权除息（当日前收盘不等于前一日收盘）→ 收益按公司行动调整，不出现假亏损。测试在 Task 8。
2. 持有期内停牌直到数据末尾，或标的退市 → 停在 `EXIT_BLOCKED` 或记 `MISSING`，绝不虚构卖出。测试在 Task 8。
3. 信号日是库里最后一个交易日，决策日行情还没到 → 结果为 `OPEN`，不计分、不报错。测试在 Task 13。
4. 持有期内标的被实施风险警示 → 按当日规则重算涨跌停；规则未知记 `MISSING`。测试在 Task 8。
5. 日文件里有重复代码、非整数分的价格、或清单哈希不符 → 拒绝加载并指出文件与行号，不跳过。测试在 Task 4。

---

## 文件结构

| 路径 | 职责 |
|---|---|
| `package.json`、`tsconfig.json`、`.gitignore` | 引擎工程配置；子路径导入 `#data/*`、`#ledger/*`、`#evaluation/*`、`#replay/*` |
| `contracts/d1-day-manifest.schema.json` | 日文件清单契约（Python 写，Node 读） |
| `contracts/signal.schema.json`、`outcome.schema.json`、`ledger-event.schema.json` | 账本契约 |
| `packages/data/src/types.ts` | `IsoDate`、`Code`、`DailyBar`、`Security` 等基础类型 |
| `packages/data/src/hash.ts` | `sha256Hex`、`canonicalJson` |
| `packages/data/src/rules.ts` | 板块、涨跌幅、涨跌停价、入场资格 |
| `packages/data/src/format.ts` | 归一化 CSV 与清单的解析和格式化 |
| `packages/data/src/store.ts` | 列式内存日线库与交易日历 |
| `packages/data/src/as-of-view.ts` | 时点视图：访问未来数据即抛错 |
| `packages/data/src/split.ts` | 数据角色、封存周、结果可见性 |
| `packages/data/src/validate.ts` | 缺行检测、与第三方日线的比对 |
| `packages/data/scripts/validate-store.ts`、`cross-check.ts` | 库体检与腾讯交叉核对命令 |
| `packages/ledger/src/types.ts` | `Signal`、`Outcome`、账本事件类型 |
| `packages/ledger/src/schemas.ts`、`ledger.ts` | 契约校验；哈希链账本读写 |
| `packages/evaluation/src/ruler.ts` | 尺子草案 `r0-draft` 与其哈希 |
| `packages/evaluation/src/day-score.ts` | 打法日分、臂日分 |
| `packages/evaluation/src/prng.ts`、`paired.ts` | 可复现随机数；配对日差与块自助区间 |
| `packages/evaluation/src/report.ts` | 只显示可见角色的回放报告 |
| `packages/replay/src/costs.ts`、`fill.ts` | 按日期的费用表；第 8.3 节成交模型 |
| `packages/replay/src/settle.ts` | 单信号结算 |
| `packages/replay/src/reference-pool.ts` | 强势组合与参考收益 `b` |
| `packages/replay/src/signal-source.ts`、`demo-sources.ts` | 信号源接口；一个工程演示源 |
| `packages/replay/src/driver.ts`、`fold.ts`、`cli.ts` | 回放驱动、账本折叠核对、命令行 |
| `tools/ingest/*.py` | baostock 摄取：历史回补与每日采集 |
| `docs/data-certification/d1-certification.md` | 数据认证材料，由用户签字 |
| `packages/README.md` | E0 运行手册 |

---

### Task 1: 引擎脚手架

**Files:**
- Modify: `.gitignore`
- Create: `package.json`、`tsconfig.json`
- Test: `packages/data/test/scaffold.test.ts`

**Interfaces:**
- Produces: `npm test`、`npm run test:py`、`npm run typecheck`；子路径导入前缀 `#data/`、`#ledger/`、`#evaluation/`、`#replay/`。

- [ ] **Step 1: 放行引擎文件**

在 `.gitignore` 的 `!/frontend/` 之后加入：

```gitignore
!/package.json
!/package-lock.json
!/tsconfig.json
!/packages/
!/tools/
```

`market-store/` 仍被 `/*` 忽略。

- [ ] **Step 2: 写 `package.json`**

```json
{
  "name": "lunhui-engine",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.18" },
  "imports": {
    "#data/*": "./packages/data/src/*",
    "#ledger/*": "./packages/ledger/src/*",
    "#evaluation/*": "./packages/evaluation/src/*",
    "#replay/*": "./packages/replay/src/*"
  },
  "scripts": {
    "test": "node --test \"packages/**/test/*.test.ts\"",
    "test:py": "python3 -m unittest discover -s tools/ingest -p \"test_*.py\"",
    "typecheck": "tsc -p tsconfig.json",
    "replay": "node packages/replay/src/cli.ts replay",
    "report": "node packages/replay/src/cli.ts report",
    "validate-store": "node packages/data/scripts/validate-store.ts",
    "cross-check": "node packages/data/scripts/cross-check.ts"
  }
}
```

- [ ] **Step 3: 安装依赖**

Run: `npm install --save-exact ajv@8 && npm install --save-exact --save-dev typescript@5 @types/node@22 && npx tsc -v`
Expected: 版本号不低于 `5.8.0`。

- [ ] **Step 4: 写 `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "es2023",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["packages/**/*.ts"]
}
```

- [ ] **Step 5: 写冒烟测试**

```ts
import test from "node:test";
import assert from "node:assert/strict";

test("node runs TypeScript with type stripping", () => {
  const features = process.features as unknown as Record<string, unknown>;
  assert.equal(features.typescript, "strip");
});
```

- [ ] **Step 6: 运行**

Run: `npm test && npm run typecheck && git status --short`
Expected: 测试 1 项通过；类型检查无输出；`git status` 列出 `package.json`、`package-lock.json`、`tsconfig.json`、`packages/`。

- [ ] **Step 7: Commit**

```bash
git add .gitignore package.json package-lock.json tsconfig.json packages/data/test/scaffold.test.ts
git commit -m "build: scaffold the TypeScript engine workspace"
```

---

### Task 2: 公共类型、哈希与尺子草案

**Files:**
- Create: `packages/data/src/types.ts`、`packages/data/src/hash.ts`、`packages/ledger/src/types.ts`、`packages/evaluation/src/ruler.ts`
- Test: `packages/data/test/hash.test.ts`、`packages/evaluation/test/ruler.test.ts`

**Interfaces:**
- Produces（`#data/types.ts`）：

```ts
export type IsoDate = string;              // "YYYY-MM-DD"
export type Code = string;                 // "sh600000" | "sz000001"
export type Board = "MAIN" | "CHINEXT" | "STAR" | "BSE" | "INDEX" | "OTHER";
export type BarStatus = "TRADED" | "SUSPENDED";
export type AvailabilityBasis = "BACKFILL" | "LIVE_RECEIPT" | "SYNTHETIC";
export interface DailyBar {
  code: Code; date: IsoDate;
  open: number; high: number; low: number; close: number; preclose: number; // 分
  volume: number; amount: number;          // 股；分
  status: BarStatus;
  riskWarning: boolean | null;             // null = 未知
}
export interface Security { code: Code; kind: "STOCK" | "INDEX"; listDate: IsoDate; delistDate: IsoDate | null }
```

- Produces（`#data/hash.ts`）：`sha256Hex(input: string | Uint8Array): string`；`canonicalJson(value: unknown): string`（键递归排序、无空白；遇到非有限数或 `undefined` 抛错）。
- Produces（`#ledger/types.ts`）：

```ts
export type Env = "replay" | "shadow" | "paper";
export type SlippageProfile = "base" | "conservative" | "extreme";
export type MarketState = "UNKNOWN" | "CHAOS" | "IGNITION" | "EXPANSION" | "CLIMAX" | "RETREAT" | "REPAIR";
export type EntrySpec =
  | { mode: "OPEN_MARKETABLE"; upperBoundCents: number | null }
  | { mode: "PASSIVE_LIMIT"; limitCents: number };
export interface ExitPolicy { maxHoldDays: number; stopLossPct: number | null; takeProfitPct: number | null }
export interface Signal {
  signalId: string; playbookId: string; playbookHash: string; code: Code;
  signalDate: IsoDate; decisionDate: IsoDate | null;   // null：日历里还没有下一个交易日
  priority: number; entry: EntrySpec; exit: ExitPolicy;
  state: { state: MarketState; ruleVersion: string };  // E0 一律 { "UNKNOWN", "none" }
  snapshotId: string; env: Env;
}
export type OutcomeStatus = "FILLED" | "UNFILLABLE" | "EXIT_BLOCKED" | "OPEN" | "MISSING";
export interface FillLeg { date: IsoDate; priceCents: number; basis: "OPEN_SLIPPED" | "PASSIVE_LIMIT" }
export interface Outcome {
  signalId: string; rulerHash: string; profile: SlippageProfile; status: OutcomeStatus;
  fillModel: "D_OPEN_APPROX" | "D_PASSIVE" | null;     // 任一成交腿是 OPEN_SLIPPED 即 D_OPEN_APPROX
  entry: FillLeg | null;
  exit: (FillLeg & { reason: "TIME" | "STOP" | "TAKE_PROFIT" }) | null;
  blockedDays: number; corporateActionFactor: number;
  r: number | null; b: number | null; a: number | null;
  tags: string[];
  touchedDates: [IsoDate, IsoDate] | null;             // 结算用到的首末交易日
}
export type DayStatus = "SCORED" | "INCOMPLETE" | "PENDING";
export interface PlaybookDayScore { playbookId: string; playbookHash: string; decisionDate: IsoDate; profile: SlippageProfile; status: "SCORED" | "INCOMPLETE"; score: number | null; selected: string[] }
export interface ArmDayScore { armId: string; decisionDate: IsoDate; profile: SlippageProfile; state: MarketState; status: "SCORED" | "INCOMPLETE"; score: number | null; components: { playbookId: string; share: number; score: number | null }[] }
export interface RunStarted { runId: string; rulerId: string; rulerHash: string; datasetHash: string; dataCertified: boolean; env: Env; profile: SlippageProfile; start: IsoDate; end: IsoDate; sources: { playbookId: string; playbookHash: string }[] }
export interface SignalRejected { playbookId: string; playbookHash: string; code: Code; signalDate: IsoDate; reason: string }
export interface RunCompleted { signals: number; rejected: number; settled: number; pending: number; dayScores: number }
export type LedgerEvent =
  | { type: "RunStarted"; payload: RunStarted }
  | { type: "SignalEmitted"; payload: Signal }
  | { type: "SignalRejected"; payload: SignalRejected }
  | { type: "OutcomeSettled"; payload: Outcome }
  | { type: "PlaybookDayScored"; payload: PlaybookDayScore }
  | { type: "ArmDayScored"; payload: ArmDayScore }
  | { type: "RunCompleted"; payload: RunCompleted };
export type LedgerRecord = LedgerEvent & { seq: number; prevHash: string; hash: string };
```

- Produces（`#evaluation/ruler.ts`）：`SplitConfig`、`Ruler`、`RULER_R0_DRAFT`（深冻结）、`rulerHash(r: Ruler): string`。

```ts
export interface SplitConfig { historyStart: IsoDate; historyEnd: IsoDate; devFraction: number; valFraction: number; embargoTradingDays: number; sealedWeekSalt: string; sealedWeekShare: number }
export interface Ruler {
  id: string; slotsPerPlaybook: number; slippageBps: Record<SlippageProfile, number>;
  orderNotionalCny: number; maxHoldDays: number; referenceHoldDays: number;
  incompleteDayMaxRatio: number; split: SplitConfig;
  bootstrap: { blockLength: number; resamples: number; seed: number }; costTableId: string;
}
```

- [ ] **Step 1: 写失败的测试**

```ts
// packages/data/test/hash.test.ts
test("canonicalJson sorts keys recursively without whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }),
    '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
});
test("canonicalJson rejects non-finite numbers and undefined", () => {
  assert.throws(() => canonicalJson({ a: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ a: undefined }), /undefined/);
});
test("sha256Hex matches the standard vector", () => {
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// packages/evaluation/test/ruler.test.ts
test("r0-draft pins the E0 values from appendix C and this plan", () => {
  assert.equal(RULER_R0_DRAFT.id, "r0-draft");
  assert.equal(RULER_R0_DRAFT.slotsPerPlaybook, 2);
  assert.deepEqual(RULER_R0_DRAFT.slippageBps, { base: 30, conservative: 60, extreme: 120 });
  assert.equal(RULER_R0_DRAFT.orderNotionalCny, 12_500);
  assert.equal(RULER_R0_DRAFT.maxHoldDays, 10);
  assert.equal(RULER_R0_DRAFT.referenceHoldDays, 1);
  assert.equal(RULER_R0_DRAFT.incompleteDayMaxRatio, 0.1);
  assert.deepEqual(RULER_R0_DRAFT.split, {
    historyStart: "2018-01-02", historyEnd: "2026-11-27", devFraction: 0.6, valFraction: 0.25,
    embargoTradingDays: 10, sealedWeekSalt: "lunhui-r0", sealedWeekShare: 0.25,
  });
  assert.deepEqual(RULER_R0_DRAFT.bootstrap, { blockLength: 5, resamples: 10_000, seed: 20261127 });
  assert.equal(RULER_R0_DRAFT.costTableId, "cn-a-2015-08");
});
test("rulerHash is stable and sensitive to every field", () => {
  assert.equal(rulerHash(RULER_R0_DRAFT), rulerHash(structuredClone(RULER_R0_DRAFT)));
  const changed = structuredClone(RULER_R0_DRAFT);
  changed.split.embargoTradingDays = 11;
  assert.notEqual(rulerHash(changed), rulerHash(RULER_R0_DRAFT));
});
test("r0-draft cannot be mutated", () => {
  assert.throws(() => { (RULER_R0_DRAFT.split as { devFraction: number }).devFraction = 0.5; }, TypeError);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npm test`
Expected: FAIL，找不到 `#data/hash.ts` 与 `#evaluation/ruler.ts`。

- [ ] **Step 3: 实现上述四个文件**

`rulerHash` 为 `sha256Hex(canonicalJson(r))`。`sha256Hex` 用 `node:crypto`。

- [ ] **Step 4: 运行，确认通过**

Run: `npm test && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add packages/data packages/ledger packages/evaluation
git commit -m "feat: add shared types, canonical hashing and ruler r0-draft"
```

---

### Task 3: 交易所规则与入场资格

**Files:**
- Create: `packages/data/src/rules.ts`
- Test: `packages/data/test/rules.test.ts`

**Interfaces:**
- Consumes: `Code`、`IsoDate`、`DailyBar`、`Security`（Task 2）。
- Produces:

```ts
export class UnknownRuleError extends Error {}
export function boardOf(code: Code): Board;
export function limitPct(code: Code, date: IsoDate, riskWarning: boolean): number;   // 整数百分比
export function limitPrices(precloseCents: number, pct: number): { up: number; down: number };
export const NEW_LISTING_EXCLUSION_DAYS = 5;
export type IneligibleReason = "NO_SECURITY" | "NOT_STOCK" | "NOT_MAIN_BOARD" | "NO_BAR" | "SUSPENDED"
  | "RISK_WARNING" | "RISK_WARNING_UNKNOWN" | "NEW_LISTING" | "DELISTED";
export function isEntryEligible(input: { security: Security | undefined; bar: DailyBar | undefined; tradingDaysSinceListing: number; date: IsoDate }): { ok: true } | { ok: false; reason: IneligibleReason };
```

- [ ] **Step 1: 写失败的测试**

```ts
test("boardOf separates the sh000001 index from the sz000001 stock", () => {
  assert.equal(boardOf("sh000001"), "INDEX");
  assert.equal(boardOf("sz399006"), "INDEX");
  assert.equal(boardOf("sz000001"), "MAIN");
  assert.equal(boardOf("sz002594"), "MAIN");
  assert.equal(boardOf("sh605001"), "MAIN");
  assert.equal(boardOf("sz300750"), "CHINEXT");
  assert.equal(boardOf("sh688001"), "STAR");
  assert.equal(boardOf("bj430047"), "BSE");
});
test("limitPrices rounds half up in integer cents", () => {
  assert.deepEqual(limitPrices(1000, 10), { up: 1100, down: 900 });
  assert.deepEqual(limitPrices(999, 10), { up: 1099, down: 899 });
  assert.deepEqual(limitPrices(333, 5), { up: 350, down: 316 });
  assert.deepEqual(limitPrices(950, 5), { up: 998, down: 903 });
});
test("main-board limit pct depends on date and risk warning", () => {
  assert.equal(limitPct("sh600000", "2025-03-03", false), 10);
  assert.equal(limitPct("sh600000", "2026-07-03", true), 5);
  assert.equal(limitPct("sh600000", "2026-07-06", true), 10);
  assert.equal(limitPct("sz000001", "2026-07-03", true), 5);
  assert.throws(() => limitPct("sz000001", "2026-07-06", true), UnknownRuleError);
  assert.throws(() => limitPct("sz300750", "2025-03-03", false), UnknownRuleError);
  assert.throws(() => limitPct("sh600000", "2004-12-31", false), UnknownRuleError);
});
test("entry eligibility names every reason", () => {
  const sec = { code: "sh600010", kind: "STOCK", listDate: "2010-01-04", delistDate: null } as const;
  const bar = { code: "sh600010", date: "2025-03-03", open: 1000, high: 1010, low: 990, close: 1000,
    preclose: 1000, volume: 1, amount: 1000, status: "TRADED", riskWarning: false } as const;
  const base = { security: sec, bar, tradingDaysSinceListing: 100, date: "2025-03-03" };
  assert.deepEqual(isEntryEligible(base), { ok: true });
  assert.deepEqual(isEntryEligible({ ...base, security: undefined }), { ok: false, reason: "NO_SECURITY" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, kind: "INDEX" } }), { ok: false, reason: "NOT_STOCK" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, code: "sz300750" } }), { ok: false, reason: "NOT_MAIN_BOARD" });
  assert.deepEqual(isEntryEligible({ ...base, bar: undefined }), { ok: false, reason: "NO_BAR" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, status: "SUSPENDED" } }), { ok: false, reason: "SUSPENDED" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, riskWarning: true } }), { ok: false, reason: "RISK_WARNING" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, riskWarning: null } }), { ok: false, reason: "RISK_WARNING_UNKNOWN" });
  assert.deepEqual(isEntryEligible({ ...base, tradingDaysSinceListing: 5 }), { ok: false, reason: "NEW_LISTING" });
  assert.deepEqual(isEntryEligible({ ...base, tradingDaysSinceListing: 6 }), { ok: true });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, delistDate: "2025-03-03" } }), { ok: false, reason: "DELISTED" });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npm test` → Expected: FAIL，找不到 `#data/rules.ts`。

- [ ] **Step 3: 实现 `rules.ts`**

- 主板：`sh600/601/603/605`、`sz000/001/002/003`；指数：`sh000`、`sz399`；创业板 `sz300/301`；科创板 `sh688/689`；`bj` 开头为北交所；其余 `OTHER`。
- `limitPct`：只支持主板，其他板块抛 `UnknownRuleError`；日期早于 `2005-01-01` 抛错；非风险警示 10；风险警示在 `2026-07-06` 之前为 5，之后沪市为 10，深市抛 `UnknownRuleError`。
- 动手前读[深交所 2026 交易规则](https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf)第 3.4 节。若确认深市主板风险警示股也调整为 10%，改该分支并在注释里写出处，同时改测试。
- `limitPrices`：`up = floor((pc × (100 + pct) + 50) / 100)`，`down = floor((pc × (100 − pct) + 50) / 100)`，全程整数运算。
- `isEntryEligible` 按测试列出的顺序依次判断，第一个不满足的条件即为原因。新股判定为 `tradingDaysSinceListing <= NEW_LISTING_EXCLUSION_DAYS`。

- [ ] **Step 4: 运行，确认通过**

Run: `npm test && npm run typecheck` → Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add packages/data/src/rules.ts packages/data/test/rules.test.ts
git commit -m "feat: add exchange limit rules and entry eligibility"
```

---

### Task 4: D1 归一化格式与日线库

**Files:**
- Create: `contracts/d1-day-manifest.schema.json`、`packages/data/src/format.ts`、`packages/data/src/store.ts`
- Create: `packages/data/test/helpers.ts`（测试用的构造器与写库工具）
- Test: `packages/data/test/store.test.ts`

**归一化格式（Python 写、Node 读，两边必须一致）：**

```text
<store>/d1/calendar.csv                    表头 date；全部已知交易日，升序，可含尚无数据的未来日
<store>/d1/securities.csv                  表头 code,kind,list_date,delist_date；kind 为 STOCK|INDEX；delist_date 可空
<store>/d1/bars/YYYY/YYYY-MM-DD.csv        表头 code,open,high,low,close,preclose,volume,amount,status,risk_warning
<store>/d1/bars/YYYY/YYYY-MM-DD.json       当日清单
<store>/d1/certification.json              仅在用户签字后存在：{"certified": true, "doc": "...", "signed_at": "YYYY-MM-DD", "split_hash": "..."}
```

- CSV：UTF-8、`\n` 换行、无引号，行按 `code` 升序。价格为整数分，`volume` 为整数股，`amount` 为整数分，`status` 为 `T` 或 `S`，`risk_warning` 为 `1`、`0` 或空（未知）。
- 清单字段：`schema`（固定 `"d1-day/1"`）、`date`、`rows`、`sha256`（CSV 原始字节的十六进制摘要）、`source`、`source_version`、`fetched_at`（UTC ISO 时间）、`availability_basis`（`BACKFILL`、`LIVE_RECEIPT` 或 `SYNTHETIC`）。写法为 `json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=False) + "\n"`。
- 数据集哈希：`sha256Hex` 作用于按日期升序拼接的 `"<date>:<sha256>\n"`，再拼上 `calendar.csv` 与 `securities.csv` 的摘要。

**内存布局：**每个代码一组定型数组（日期、开高低收前收、量、额、状态、风险警示）。`bar()` 按需生成对象。完整历史（约 2,200 个交易日 × 约 5,500 个代码）加载后常驻内存不超过 2 GB。

**Interfaces:**
- Consumes: `DailyBar`、`Security`、`AvailabilityBasis`、`sha256Hex`（Task 2）。
- Produces（`#data/format.ts`）：`BARS_HEADER`、`formatBarsCsv(bars: readonly DailyBar[]): string`、`parseBarsCsv(text: string, date: IsoDate, file: string): DailyBar[]`、`DataContractError`。
- Produces（`#data/store.ts`）：

```ts
export interface DailyStore {
  readonly datasetHash: string;
  readonly firstDate: IsoDate;
  readonly lastDate: IsoDate;                 // 最后一个有日文件的交易日
  readonly certified: boolean;
  tradingDays(): readonly IsoDate[];          // 日历全量，可越过 lastDate
  nextTradingDay(d: IsoDate): IsoDate | null;
  prevTradingDay(d: IsoDate): IsoDate | null;
  bar(code: Code, date: IsoDate): DailyBar | undefined;
  barsBetween(code: Code, from: IsoDate, to: IsoDate): DailyBar[];   // 闭区间，升序
  lastBarBefore(code: Code, date: IsoDate): DailyBar | undefined;    // 严格早于 date
  codesOn(date: IsoDate): Code[];             // 当日有行的代码，升序
  security(code: Code): Security | undefined;
  availability(date: IsoDate): AvailabilityBasis | undefined;
}
export function loadStore(dir: string, opts?: { from?: IsoDate }): DailyStore;
export function storeFromBars(bars: readonly DailyBar[], securities: readonly Security[], tradingDays: readonly IsoDate[], opts?: { certified?: boolean; availability?: AvailabilityBasis }): DailyStore;
```

- Produces（`packages/data/test/helpers.ts`，后续任务的测试都用）：
  - `bar(code, date, p: { o: number; h: number; l: number; c: number; pc: number; v?: number; s?: BarStatus; rw?: boolean | null }): DailyBar`。默认 `v = 1_000_000`、`amount = v × c`、`s = "TRADED"`、`rw = false`。
  - `sec(code, listDate = "2010-01-04", delistDate = null, kind = "STOCK"): Security`。
  - `writeStoreDir(dir, spec: { calendar: IsoDate[]; securities: Security[]; days: Record<IsoDate, DailyBar[]> }): void`。按上面的格式写文件，清单的 `availability_basis` 为 `SYNTHETIC`。

- [ ] **Step 1: 写失败的测试**

测试数据：日历为 `2026-02-10, 11, 12, 13, 24, 25, 26, 27`（2026 年春节休市，与 `frontend/market-calendar.mjs` 一致），外加未来日 `2026-03-02`；日文件只写到 `2026-02-27`。证券为 `sh600010`、`sz000020`（2026-02-12 停牌）、`sh600030`（风险警示）、`sz000040`（2026-02-24 上市）和指数 `sh000001`。

```ts
test("round trip: written store loads with identical bars and calendar", () => {
  const dir = makeMiniStore();   // 本文件内的局部函数，用 writeStoreDir 写上述数据
  const store = loadStore(dir);
  assert.equal(store.firstDate, "2026-02-10");
  assert.equal(store.lastDate, "2026-02-27");
  assert.equal(store.nextTradingDay("2026-02-13"), "2026-02-24");
  assert.equal(store.prevTradingDay("2026-02-24"), "2026-02-13");
  assert.equal(store.nextTradingDay("2026-02-27"), "2026-03-02");
  assert.equal(store.nextTradingDay("2026-03-02"), null);
  assert.equal(store.bar("sz000020", "2026-02-12")?.status, "SUSPENDED");
  assert.equal(store.bar("sh600030", "2026-02-12")?.riskWarning, true);
  assert.equal(store.bar("sz000040", "2026-02-13"), undefined);
  assert.deepEqual(store.codesOn("2026-02-24"), ["sh000001", "sh600010", "sh600030", "sz000020", "sz000040"]);
  assert.equal(store.lastBarBefore("sh600010", "2026-02-24")?.date, "2026-02-13");
  assert.deepEqual(store.barsBetween("sh600010", "2026-02-12", "2026-02-24").map((b) => b.date),
    ["2026-02-12", "2026-02-13", "2026-02-24"]);
  assert.equal(store.availability("2026-02-10"), "SYNTHETIC");
  assert.equal(store.certified, false);
});
test("datasetHash is stable and changes when any day changes", () => { /* 重载一次哈希相同；改一行并重写清单后哈希不同 */ });
test("certification.json marks the store as certified", () => { /* 写入 {"certified": true, ...} 后 store.certified === true */ });
test("loadStore with from skips earlier day files", () => { /* from "2026-02-24" → firstDate "2026-02-24"，tradingDays() 仍为全量日历 */ });
for (const [name, mutate, pattern] of [
  ["duplicate code", dupCodeLine, /2026-02-12\.csv:\d+: duplicate code/],
  ["non-integer price", (t: string) => t.replace(",1000,", ",1000.5,"), /2026-02-12\.csv:\d+: /],
  ["high below low", swapHighLow, /2026-02-12\.csv:\d+: high/],
  ["suspended with volume", suspendedWithVolume, /2026-02-12\.csv:\d+: suspended/],
] as const) {
  test(`loader rejects ${name} with file and line`, () => {
    const dir = makeMiniStore({ mutateDay: ["2026-02-12", mutate] });   // 改 CSV 并同步清单哈希
    assert.throws(() => loadStore(dir), (e: unknown) => e instanceof DataContractError && pattern.test(String(e)));
  });
}
test("loader rejects a manifest hash or row-count mismatch and a missing manifest", () => { /* 三种情况各断言 DataContractError，消息含文件路径 */ });
```

`dupCodeLine`、`swapHighLow`、`suspendedWithVolume` 是本测试文件内的局部字符串变换函数。

- [ ] **Step 2: 运行，确认失败**

Run: `npm test` → Expected: FAIL，找不到 `#data/store.ts`。

- [ ] **Step 3: 写 `contracts/d1-day-manifest.schema.json`**

JSON Schema 2020-12，`additionalProperties: false`，字段与上面的清单一致，全部必填；`sha256` 为 64 位小写十六进制；`date` 为日期格式字符串。

- [ ] **Step 4: 实现 `format.ts`、`store.ts`、`test/helpers.ts`**

- 用 ajv 编译清单 schema（从 `contracts/` 用 `readFileSync` 读入，路径相对 `import.meta.url` 解析）。若 `ajv/dist/2020.js` 的具名导出 `Ajv2020` 在已安装版本中不存在，改用 `createRequire` 加载。
- 逐行校验：表头完全一致；整数字段为非负整数字面量；`TRADED` 行满足 `0 < low ≤ min(open, close)` 且 `max(open, close) ≤ high`；`SUSPENDED` 行 `volume = 0`；同日代码不重复；行数与清单 `rows` 一致；CSV 摘要与清单 `sha256` 一致；日期在日历中。
- 违约时抛 `DataContractError`，消息格式为 `<文件相对路径>:<行号>: <原因>`。

- [ ] **Step 5: 运行，确认通过**

Run: `npm test && npm run typecheck` → Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add contracts/d1-day-manifest.schema.json packages/data
git commit -m "feat: add the D1 normalized format and columnar daily store"
```

---

### Task 5: 时点视图

**Files:**
- Create: `packages/data/src/as-of-view.ts`
- Test: `packages/data/test/as-of-view.test.ts`

**Interfaces:**
- Consumes: `DailyStore`（Task 4）。
- Produces:

```ts
export class FutureDataAccessError extends Error {}
export interface AsOfView {
  readonly asOf: IsoDate;
  readonly snapshotId: string;                               // `snap:d1:${datasetHash.slice(0, 16)}:${asOf}`
  bar(code: Code, date?: IsoDate): DailyBar | undefined;     // date 缺省为 asOf；date > asOf 抛错
  history(code: Code, n: number): DailyBar[];                // 截至 asOf 的最后 n 行，升序
  universe(): Code[];                                        // asOf 当日有行的代码
  security(code: Code): Security | undefined;                // listDate > asOf 则不可见；delistDate > asOf 显示为 null
  tradingDays(n: number): IsoDate[];                         // 截至 asOf 的最后 n 个交易日
  tradingDaysSinceListing(code: Code): number;               // [listDate, asOf] 内的交易日数，上市当日计 1
}
export function asOf(store: DailyStore, date: IsoDate): AsOfView;
```

- [ ] **Step 1: 写失败的测试**

复用 Task 4 的迷你库，另加一只 `sh600050`：`delistDate = "2026-02-26"`，最后一行在 `2026-02-25`。

```ts
test("reading a future bar throws", () => {
  const v = asOf(store, "2026-02-13");
  assert.throws(() => v.bar("sh600010", "2026-02-24"), FutureDataAccessError);
});
test("history never includes days after asOf", () => {
  assert.deepEqual(asOf(store, "2026-02-13").history("sh600010", 3).map((b) => b.date),
    ["2026-02-11", "2026-02-12", "2026-02-13"]);
});
test("security master hides future listings and future delistings", () => {
  assert.equal(asOf(store, "2026-02-13").security("sz000040"), undefined);
  assert.equal(asOf(store, "2026-02-13").security("sh600050")?.delistDate, null);
  assert.equal(asOf(store, "2026-02-26").security("sh600050")?.delistDate, "2026-02-26");
});
test("tradingDaysSinceListing counts the listing day as 1", () => {
  assert.equal(asOf(store, "2026-02-24").tradingDaysSinceListing("sz000040"), 1);
  assert.equal(asOf(store, "2026-02-26").tradingDaysSinceListing("sz000040"), 3);
});
test("asOf rejects dates beyond lastDate", () => {
  assert.throws(() => asOf(store, "2026-03-02"), FutureDataAccessError);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `as-of-view.ts`**。视图只持有日线库引用与 `asOf`，每次访问都检查日期。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/data/src/as-of-view.ts packages/data/test/as-of-view.test.ts
git commit -m "feat: add the point-in-time view that refuses future data"
```

---

### Task 6: 数据角色、封存周与可见性

**Files:**
- Create: `packages/data/src/split.ts`
- Test: `packages/data/test/split.test.ts`

**Interfaces:**
- Consumes: `SplitConfig`（Task 2，从 `#evaluation/ruler.ts` 以 `import type` 导入）、`sha256Hex`。
- Produces:

```ts
export type DataRole = "DEV" | "VAL" | "SEALED" | "EMBARGO" | "FORWARD_PUBLIC" | "FORWARD_SEALED" | "OUT_OF_RANGE";
export const VISIBLE_ROLES: ReadonlySet<DataRole>;          // DEV、FORWARD_PUBLIC
export interface Split { readonly config: SplitConfig; roleOf(date: IsoDate): DataRole }
export function buildSplit(tradingDays: readonly IsoDate[], config: SplitConfig): Split;
export function isSealedWeek(date: IsoDate, salt: string, share: number): boolean;
export function visibilityOf(split: Split, dates: readonly IsoDate[]): DataRole;   // 取最严格者
export function splitHash(config: SplitConfig): string;     // sha256Hex(canonicalJson(config))
```

**规则：**
- 历史日为 `[historyStart, historyEnd]` 内的交易日，共 `n` 个，按序号划分：`[0, ⌊0.6n⌋)` 为 `DEV`；其后 `E` 个为 `EMBARGO`；到 `⌊0.85n⌋` 之前为 `VAL`；其后 `E` 个为 `EMBARGO`；余下为 `SEALED`。这里 `E = embargoTradingDays`，`0.85 = devFraction + valFraction`。
- `historyEnd` 之后的交易日按 ISO 周判定：`isSealedWeek` 为真则 `FORWARD_SEALED`，否则 `FORWARD_PUBLIC`。`historyStart` 之前为 `OUT_OF_RANGE`。
- `isSealedWeek`：键为 `` `${salt}|${isoWeekYear}-W${两位周号}` ``，取 `sha256` 摘要的首字节，小于 `256 × share` 为真。
- 严格程度从低到高：`DEV` = `FORWARD_PUBLIC` < `EMBARGO` = `OUT_OF_RANGE` < `VAL` < `SEALED` = `FORWARD_SEALED`。并列时 `visibilityOf` 返回列表中先出现的那个。

- [ ] **Step 1: 写失败的测试**

```ts
const days = /* 100 个合成交易日：从 2020-01-02 起逐个工作日 */;
const cfg = { historyStart: days[0]!, historyEnd: days[99]!, devFraction: 0.6, valFraction: 0.25,
  embargoTradingDays: 3, sealedWeekSalt: "t", sealedWeekShare: 0.25 };
test("history is cut into dev, embargo, val, embargo, sealed", () => {
  const s = buildSplit(days, cfg);
  assert.equal(s.roleOf(days[59]!), "DEV");
  assert.equal(s.roleOf(days[60]!), "EMBARGO");
  assert.equal(s.roleOf(days[62]!), "EMBARGO");
  assert.equal(s.roleOf(days[63]!), "VAL");
  assert.equal(s.roleOf(days[84]!), "VAL");
  assert.equal(s.roleOf(days[85]!), "EMBARGO");
  assert.equal(s.roleOf(days[88]!), "SEALED");
  assert.equal(s.roleOf(days[99]!), "SEALED");
  assert.equal(s.roleOf("2019-12-31"), "OUT_OF_RANGE");
});
test("sealed weeks are deterministic and about a quarter of all weeks", () => {
  assert.equal(isSealedWeek("2027-03-03", "lunhui-r0", 0.25), isSealedWeek("2027-03-05", "lunhui-r0", 0.25));
  const mondays = /* 从 2027-01-04 起连续 520 个周一 */;
  const share = mondays.filter((d) => isSealedWeek(d, "lunhui-r0", 0.25)).length / 520;
  assert.ok(share > 0.18 && share < 0.32, String(share));
});
test("an outcome touching a sealed or embargo day is not visible", () => {
  const s = buildSplit(days, cfg);
  assert.equal(visibilityOf(s, [days[58]!, days[61]!]), "EMBARGO");
  assert.equal(visibilityOf(s, [days[10]!, days[12]!]), "DEV");
  assert.ok(!VISIBLE_ROLES.has(visibilityOf(s, [days[87]!, days[90]!])));
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `split.ts`**。ISO 周年与周号用 UTC 日期计算，不依赖本机时区。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/data/src/split.ts packages/data/test/split.test.ts
git commit -m "feat: add data roles, sealed weeks and outcome visibility"
```

---

### Task 7: 费用表与日线成交模型

**Files:**
- Create: `packages/replay/src/costs.ts`、`packages/replay/src/fill.ts`
- Test: `packages/replay/test/costs.test.ts`、`packages/replay/test/fill.test.ts`

**Interfaces:**
- Consumes: `DailyBar`（Task 2）。
- Produces（`costs.ts`）：

```ts
export interface CostRow { from: IsoDate; to: IsoDate | null; commissionRate: number; commissionMinCny: number; stampDutySellRate: number; transferFeeRate: number; source: string }
export const COST_TABLE_CN_A: readonly CostRow[];          // id "cn-a-2015-08"
export class MissingCostModelError extends Error {}
export function costRowFor(date: IsoDate): CostRow;
export function buyCostRate(date: IsoDate, notionalCny: number): number;   // 名义金额的比例
export function sellCostRate(date: IsoDate, notionalCny: number): number;
```

| from | to | 佣金 | 最低佣金 | 印花税（卖） | 过户费（双向） |
|---|---|---|---|---|---|
| 2015-08-01 | 2022-04-28 | 0.00025 | 5 | 0.001 | 0.00002 |
| 2022-04-29 | 2023-08-27 | 0.00025 | 5 | 0.001 | 0.00001 |
| 2023-08-28 | （无） | 0.00025 | 5 | 0.0005 | 0.00001 |

佣金是本计划对模拟盘的假设，`source` 写 `"paper assumption"`。印花税与过户费的 `source` 写官方公告链接；若公告与此表不符，以公告为准并同步改测试。

- Produces（`fill.ts`）：

```ts
export type FillResult =
  | { filled: true; priceCents: number; basis: "OPEN_SLIPPED" | "PASSIVE_LIMIT" }
  | { filled: false; reason: "NO_BAR" | "SUSPENDED" | "LIMIT_UP_AT_OPEN" | "NEAR_LIMIT_UP" | "ABOVE_PLAN_BAND"
      | "LIMIT_DOWN_AT_OPEN" | "PASSIVE_OUT_OF_BAND" | "PASSIVE_NOT_REACHED" };
export interface Limits { up: number; down: number }
export function buyOpenMarketable(bar: DailyBar | undefined, limits: Limits, upperBoundCents: number | null, slipBps: number): FillResult;
export function sellOpenMarketable(bar: DailyBar | undefined, limits: Limits, slipBps: number): FillResult;
export function buyPassiveLimit(bar: DailyBar | undefined, limits: Limits, limitCents: number): FillResult;
export function sellPassiveLimit(bar: DailyBar | undefined, limits: Limits, limitCents: number): FillResult;
```

**成交规则**（按顺序判断；缺行先于停牌）：
- 开盘买：`open ≥ up` → `LIMIT_UP_AT_OPEN`；`p = ceil(open × (10000 + bps) / 10000)`，若 `p ≥ up` → `NEAR_LIMIT_UP`；若有上沿且 `p > 上沿` → `ABOVE_PLAN_BAND`；否则以 `p` 成交。
- 开盘卖：`open ≤ down` → `LIMIT_DOWN_AT_OPEN`；否则以 `max(floor(open × (10000 − bps) / 10000), down)` 成交。
- 被动买：限价不在 `[down, up]` 内 → `PASSIVE_OUT_OF_BAND`；`low < 限价` 才以限价成交，否则 `PASSIVE_NOT_REACHED`。
- 被动卖：`high > 限价` 才以限价成交，否则 `PASSIVE_NOT_REACHED`。
- 全部整数运算。

- [ ] **Step 1: 写失败的测试**

```ts
// costs.test.ts
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-15, `${a} vs ${b}`);
test("cost rates follow the dated table with the 5 yuan minimum", () => {
  close(buyCostRate("2025-03-03", 12_500), 0.00041);
  close(sellCostRate("2025-03-03", 12_500), 0.00091);
  close(sellCostRate("2023-08-25", 12_500), 0.00141);
  close(buyCostRate("2022-04-28", 12_500), 0.00042);
  close(buyCostRate("2025-03-03", 1_000_000), 0.00026);
  assert.throws(() => costRowFor("2015-07-31"), MissingCostModelError);
});

// fill.test.ts（bar 构造器来自 packages/data/test/helpers.ts）
const L = { up: 1100, down: 900 };
test("open buy: limit-up open, near limit-up and plan band are unfillable", () => {
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1100, h: 1100, l: 1100, c: 1100, pc: 1000 }), L, null, 30),
    { filled: false, reason: "LIMIT_UP_AT_OPEN" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1097, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: false, reason: "NEAR_LIMIT_UP" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1096, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: false, reason: "NEAR_LIMIT_UP" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1095, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: true, priceCents: 1099, basis: "OPEN_SLIPPED" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }), L, 1002, 30),
    { filled: false, reason: "ABOVE_PLAN_BAND" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }), L, null, 60),
    { filled: true, priceCents: 1006, basis: "OPEN_SLIPPED" });
});
test("missing and suspended bars are distinguished", () => {
  assert.deepEqual(buyOpenMarketable(undefined, L, null, 30), { filled: false, reason: "NO_BAR" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000, v: 0, s: "SUSPENDED" }), L, 30),
    { filled: false, reason: "SUSPENDED" });
});
test("open sell: limit-down open blocks; otherwise slipped but not below limit-down", () => {
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 900, h: 900, l: 900, c: 900, pc: 1000 }), L, 30),
    { filled: false, reason: "LIMIT_DOWN_AT_OPEN" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 1050, h: 1060, l: 1040, c: 1055, pc: 1000 }), L, 30),
    { filled: true, priceCents: 1046, basis: "OPEN_SLIPPED" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 901, h: 910, l: 900, c: 905, pc: 1000 }), L, 30),
    { filled: true, priceCents: 900, basis: "OPEN_SLIPPED" });
});
test("passive orders need the price to trade strictly through the limit", () => {
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 975, c: 990, pc: 1000 }), L, 980),
    { filled: true, priceCents: 980, basis: "PASSIVE_LIMIT" });
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 980, c: 990, pc: 1000 }), L, 980),
    { filled: false, reason: "PASSIVE_NOT_REACHED" });
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 975, c: 990, pc: 1000 }), L, 1101),
    { filled: false, reason: "PASSIVE_OUT_OF_BAND" });
  assert.deepEqual(sellPassiveLimit(bar("x", "d", { o: 1010, h: 1060, l: 1005, c: 1040, pc: 1005 }), L, 1054),
    { filled: true, priceCents: 1054, basis: "PASSIVE_LIMIT" });
  assert.deepEqual(sellPassiveLimit(bar("x", "d", { o: 1010, h: 1054, l: 1005, c: 1040, pc: 1005 }), L, 1054),
    { filled: false, reason: "PASSIVE_NOT_REACHED" });
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `costs.ts` 与 `fill.ts`**，按上表和上述规则。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/replay
git commit -m "feat: add dated cost table and the daily fill model"
```

---

### Task 8: 单信号结算

**Files:**
- Create: `packages/replay/src/settle.ts`
- Create: `packages/replay/test/fixtures.ts`（场景构造器）
- Test: `packages/replay/test/settle.test.ts`

**Interfaces:**
- Consumes: `DailyStore`（Task 4）、`limitPct`、`limitPrices`、`UnknownRuleError`（Task 3）、`Ruler`、`rulerHash`（Task 2）、`fill.ts` 与 `costs.ts`（Task 7）、`Signal`、`Outcome`（Task 2）。
- Produces:

```ts
export interface SettleContext { store: DailyStore; ruler: Ruler; rulerHash: string; profile: SlippageProfile }
export class InvalidSignalError extends Error {}
export function settleSignal(signal: Signal, ctx: SettleContext): Outcome;   // 返回的 b、a 为 null，由驱动补上
```

- Produces（`fixtures.ts`）：`scenario(rows: DailyBar[], opts?: { securities?: Security[]; days?: IsoDate[] }): DailyStore`，默认日历为 `2025-02-28, 2025-03-03, 04, 05, 06, 07, 10, 11`，默认证券为 `sec("sh600010")`；`sig(over: Partial<Signal> & { code?: Code }): Signal`，默认 `code "sh600010"`、`signalDate "2025-02-28"`、`decisionDate "2025-03-03"`、开盘可成交且无上沿、`exit = { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }`；`ctx(store, profile = "base"): SettleContext`，使用 `RULER_R0_DRAFT`。

**结算算法：**
1. 校验：`1 ≤ maxHoldDays ≤ ruler.maxHoldDays`，`stopLossPct ∈ (−1, 0)` 或为 null，`takeProfitPct > 0` 或为 null，否则抛 `InvalidSignalError`。
2. 若 `decisionDate` 为 null 或晚于 `store.lastDate`，返回 `OPEN`，`entry` 为 null。
3. 入场在决策日 `D`：无行为 `MISSING`（标签 `NO_BAR_AT_ENTRY`）。`riskWarning` 为 null，或 `limitPct` 抛 `UnknownRuleError`，均为 `MISSING`（标签 `RULE_INPUT_UNKNOWN`、`RULE_UNKNOWN`）。按入场方式调用成交函数；未成交记 `UNFILLABLE`，标签为未成交原因。
4. 持有：第 `k` 个交易日（`k = 1, 2, …`，决策日为 0）依次处理：
   a. 当日无行：证券已退市（`delistDate ≤` 当日）记 `MISSING`（标签 `DELISTED_WHILE_HELD`），否则记 `MISSING`（标签 `NO_BAR_DURING_HOLD`）。
   b. 当日涨跌停按当日前收盘与当日风险警示重算；规则未知同第 3 步，记 `MISSING`。
   c. 公司行动因子乘上 `前一行收盘 / 当日前收盘`；因子不为 1 时加标签 `CORPORATE_ACTION`。
   d. 若有待执行的开盘卖出（`k = H` 的期满退出，或前一日收盘触发的止损），调用 `sellOpenMarketable`。成交即结束，理由为 `TIME` 或 `STOP`。被阻则 `blockedDays + 1`，加标签 `EXIT_WAS_BLOCKED` 与阻断原因，次日重试。
   e. 否则若设了止盈且 `k < H`，调用 `sellPassiveLimit`，目标价为 `ceil(入场价 × (1 + takeProfitPct))`。成交即结束，理由 `TAKE_PROFIT`，标签 `TAKE_PROFIT_HIT`。
   f. 收盘后：若设了止损，且 `close × 因子 ≤ 入场价 × (1 + stopLossPct)`，安排次日开盘卖出，加标签 `STOP_HIT`。决策日收盘同样检查。
   g. 越过 `store.lastDate` 时停止：仍有待执行的被阻卖出为 `EXIT_BLOCKED`，否则为 `OPEN`。
5. 成交后：`r = 卖价 × 因子 × (1 − sellCostRate(卖出日)) / (买价 × (1 + buyCostRate(买入日))) − 1`，名义金额取 `ruler.orderNotionalCny`。若卖出日开盘 `≤ 前一行收盘 × 0.95`，加标签 `GAP_DOWN_AT_EXIT`。
6. `touchedDates` 为 `[D, 最后用到的交易日]`；只要有一条成交腿是 `OPEN_SLIPPED`，`fillModel` 即为 `D_OPEN_APPROX`，否则为 `D_PASSIVE`；`tags` 按字母排序并去重。

- [ ] **Step 1: 写失败的测试（逐条手算核对的样例）**

```ts
const BUY = 0.00041, SELL = 0.00091;   // 2025 年，名义 12,500 元
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
const D0 = "2025-03-03", D1 = "2025-03-04", D2 = "2025-03-05", D3 = "2025-03-06";

test("A: open buy, time exit next open", () => {
  const s = scenario([bar("sh600010", D0, { o: 1000, h: 1030, l: 995, c: 1020, pc: 1000 }),
    bar("sh600010", D1, { o: 1050, h: 1060, l: 1040, c: 1055, pc: 1020 })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.deepEqual(o.entry, { date: D0, priceCents: 1003, basis: "OPEN_SLIPPED" });
  assert.deepEqual(o.exit, { date: D1, priceCents: 1046, basis: "OPEN_SLIPPED", reason: "TIME" });
  assert.equal(o.fillModel, "D_OPEN_APPROX");
  assert.deepEqual(o.touchedDates, [D0, D1]);
  near(o.r, (1046 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});
test("blocked exit retries the next open and records the gap", () => {
  const s = scenario([bar("sh600010", D0, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }),
    bar("sh600010", D1, { o: 900, h: 900, l: 900, c: 900, pc: 1000 }),
    bar("sh600010", D2, { o: 850, h: 870, l: 840, c: 860, pc: 900 })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.blockedDays, 1);
  assert.equal(o.exit?.priceCents, 847);
  assert.deepEqual(o.tags, ["EXIT_WAS_BLOCKED", "GAP_DOWN_AT_EXIT", "LIMIT_DOWN_AT_OPEN"]);
  near(o.r, (847 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});
test("Review Focus 1: an ex-dividend day inside the holding period is adjusted", () => {
  const s = scenario([bar("sh600010", D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar("sh600010", D1, { o: 960, h: 965, l: 950, c: 960, pc: 950 }),
    bar("sh600010", D2, { o: 970, h: 975, l: 965, c: 972, pc: 960 })]);
  const o = settleSignal(sig({ exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null } }), ctx(s));
  near(o.corporateActionFactor, 1000 / 950);
  assert.ok(o.tags.includes("CORPORATE_ACTION"));
  near(o.r, (967 * (1000 / 950) * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
  assert.ok((o.r ?? -1) > 0);
});
test("stop on close sells at the next open", () => { /* exit {5, -0.05, null}；D0 收 950；D1 开 940 → 卖 937，理由 STOP，标签含 STOP_HIT */ });
test("take profit is a passive sell from day 1", () => { /* exit {5, null, 0.05}；目标 1054；D1 最高 1060 → 卖 1054，PASSIVE_LIMIT，TAKE_PROFIT */ });
test("passive entry fills only when low trades through", () => {
  /* 限价 980：D0 最低 975 → 入场 980 PASSIVE_LIMIT，D1 开 995 → 卖 992，fillModel D_OPEN_APPROX；
     D0 最低 980 → UNFILLABLE，标签 ["PASSIVE_NOT_REACHED"] */
});
test("suspended at entry is unfillable; no row at entry is missing", () => {
  /* D0 停牌行 → UNFILLABLE ["SUSPENDED"]；D0 无行 → MISSING ["NO_BAR_AT_ENTRY"] */
});
test("data ending before exit leaves the outcome open", () => {
  /* 只有 D0 一行 → OPEN，entry 有值，exit 与 r 为 null；decisionDate 晚于 lastDate → OPEN，entry 为 null */
});
test("Review Focus 2: suspension until the end of data stays EXIT_BLOCKED; delisting is missing", () => {
  /* D1、D2 停牌且库止于 D2 → EXIT_BLOCKED，blockedDays 2，r 为 null；
     sec delistDate D2，H=3，D2 起无行 → MISSING ["DELISTED_WHILE_HELD"]；
     未退市但 D1 无行 → MISSING ["NO_BAR_DURING_HOLD"] */
});
test("Review Focus 4: a risk warning during holding recomputes limits", () => {
  /* D1 rw=true、开 950、前收 1000 → 5% 跌停被阻；D2 rw=true、前收 950、开 920 → 卖 917，blockedDays 1 */
});
test("Review Focus 4: an unknown rule during holding is missing, not a crash", () => {
  /* 代码 sz000010，日历 2026-07-03、2026-07-06、2026-07-07，决策日 2026-07-06；
     07-07 rw=true → MISSING ["RULE_UNKNOWN"] */
});
test("unknown risk-warning flag at entry is missing", () => { /* D0 rw=null → MISSING ["RULE_INPUT_UNKNOWN"] */ });
test("holding period above the ruler maximum is rejected", () => {
  assert.throws(() => settleSignal(sig({ exit: { maxHoldDays: 11, stopLossPct: null, takeProfitPct: null } }), ctx(scenario([]))), InvalidSignalError);
});
```

注释里的样例由实施者照第一条的写法展开成完整断言，数值以注释为准。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `settle.ts` 与 `fixtures.ts`**，按上述算法。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/replay
git commit -m "feat: settle signals with tradable fills, blocking and corporate actions"
```

---

### Task 9: 强势组合与参考收益 `b`

**Files:**
- Create: `packages/replay/src/reference-pool.ts`
- Test: `packages/replay/test/reference-pool.test.ts`

**Interfaces:**
- Consumes: `AsOfView`（Task 5）、`isEntryEligible`、`limitPct`、`limitPrices`（Task 3）、`settleSignal`、`SettleContext`（Task 8）。
- Produces:

```ts
export function strongPortfolio(view: AsOfView): Code[];   // 升序
export interface Baseline { status: "SCORED" | "PENDING" | "NO_DATA"; b: number | null; members: number; filled: number; unfillable: number; missing: number; pending: number }
export function baselineReturn(pool: readonly Code[], signalDate: IsoDate, holdDays: number, ctx: SettleContext): Baseline;
export function referenceSignal(code: Code, signalDate: IsoDate, decisionDate: IsoDate | null, holdDays: number, snapshotId: string): Signal;
```

**规则：**
- 强势组合：信号日满足入场资格（`riskWarning === false`）、收盘价等于涨停价、且不是一字板（开高低收不全等于涨停价）的股票。
- `referenceSignal` 固定为 `playbookId "ref:strong-portfolio"`、`playbookHash "ref-v1"`、开盘可成交且无上沿、持有 `holdDays` 天、无止损止盈、`priority 0`。
- `baselineReturn`：组合为空时 `SCORED`、`b = 0`。有成员的结算为 `OPEN` 或 `EXIT_BLOCKED` 时 `PENDING`、`b = null`。否则剔除 `MISSING` 后取均值，`FILLED` 计 `r`，`UNFILLABLE` 计 0；剔除后为空则 `NO_DATA`、`b = null`。

- [ ] **Step 1: 写失败的测试**

```ts
test("strong portfolio keeps eligible non-one-word limit-up closes only", () => {
  /* 信号日 2025-02-28：
     sh600010 涨停收、非一字 → 入选；sh600020 一字涨停 → 落选；sh600030 风险警示 → 落选；
     sh600040 风险警示未知 → 落选；sz300750 → 落选；sz000050 上市第 3 天 → 落选；
     sh600060 收盘低于涨停价 → 落选。期望 ["sh600010"] */
});
test("baseline averages filled returns, counts unfillable as zero and excludes missing", () => {
  /* 三个成员：一个 FILLED r=x、一个开盘涨停 UNFILLABLE、一个决策日无行 MISSING
     → status SCORED、b = x / 2、members 3、filled 1、unfillable 1、missing 1 */
});
test("baseline is pending while any member is unsettled", () => { /* 一个成员 OPEN → PENDING、b null、pending 1 */ });
test("an empty pool is a zero baseline", () => {
  assert.deepEqual(baselineReturn([], "2025-02-28", 1, ctx(scenario([]))),
    { status: "SCORED", b: 0, members: 0, filled: 0, unfillable: 0, missing: 0, pending: 0 });
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `reference-pool.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/replay/src/reference-pool.ts packages/replay/test/reference-pool.test.ts
git commit -m "feat: add the strong-portfolio reference baseline"
```

---

### Task 10: 账本契约与哈希链账本

**Files:**
- Create: `contracts/signal.schema.json`、`contracts/outcome.schema.json`、`contracts/ledger-event.schema.json`
- Create: `packages/ledger/src/schemas.ts`、`packages/ledger/src/ledger.ts`
- Test: `packages/ledger/test/ledger.test.ts`

**Interfaces:**
- Consumes: `LedgerEvent`、`LedgerRecord`（Task 2）、`canonicalJson`、`sha256Hex`。
- Produces:

```ts
export const GENESIS_HASH: string;                         // 64 个 "0"
export class LedgerValidationError extends Error {}
export class LedgerIntegrityError extends Error {}
export class LedgerExistsError extends Error {}
export function validateEvent(event: LedgerEvent): void;   // 不合契约抛 LedgerValidationError
export class LedgerWriter {
  static create(path: string): LedgerWriter;               // 写到 path + ".tmp"；path 已存在抛 LedgerExistsError
  append(event: LedgerEvent): LedgerRecord;
  get head(): string;
  commit(): void;                                          // fsync 后改名为 path
  abort(): void;                                           // 删除临时文件
}
export function readLedger(path: string): LedgerRecord[];  // 校验 seq、prevHash、hash 与契约
```

**规则：**`seq` 从 1 起。`hash = sha256Hex(prevHash + canonicalJson({ seq, type, payload }))`。每行为 `canonicalJson({ seq, type, payload, prevHash, hash }) + "\n"`。三份 schema 与 Task 2 的类型字段一一对应，`additionalProperties: false`。`ledger-event.schema.json` 按 `type` 用 `oneOf` 指向各载荷定义，`Signal` 与 `Outcome` 以 `$ref` 引用另外两份。

- [ ] **Step 1: 写失败的测试**

```ts
test("records chain from the genesis hash and read back identically", () => {
  const p = tmpPath();
  const w = LedgerWriter.create(p);
  const r1 = w.append({ type: "SignalEmitted", payload: sampleSignal() });
  const r2 = w.append({ type: "OutcomeSettled", payload: sampleOutcome() });
  w.commit();
  assert.equal(r1.seq, 1);
  assert.equal(r1.prevHash, GENESIS_HASH);
  assert.equal(r2.prevHash, r1.hash);
  assert.equal(r1.hash, sha256Hex(GENESIS_HASH + canonicalJson({ seq: 1, type: "SignalEmitted", payload: sampleSignal() })));
  assert.deepEqual(readLedger(p), [r1, r2]);
});
test("an invalid payload is rejected and nothing is written", () => {
  const w = LedgerWriter.create(tmpPath());
  const bad = { ...sampleSignal(), env: "real" };
  assert.throws(() => w.append({ type: "SignalEmitted", payload: bad as never }), LedgerValidationError);
  assert.equal(w.head, GENESIS_HASH);
});
test("tampering is detected at the first broken record", () => {
  /* 写 3 条并提交；把第 2 行的一个数字改掉 → readLedger 抛 LedgerIntegrityError，消息含 "seq 2" */
});
test("an existing ledger is never overwritten and abort leaves nothing", () => {
  /* 已存在 path → create 抛 LedgerExistsError；create 后 abort → path 与 path.tmp 都不存在 */
});
```

`sampleSignal()`、`sampleOutcome()` 是本测试文件内返回合法对象的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现三份 schema、`schemas.ts`、`ledger.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add contracts packages/ledger
git commit -m "feat: add ledger contracts and the hash-chained append-only ledger"
```

---

### Task 11: 打法日分与臂日分

**Files:**
- Create: `packages/evaluation/src/day-score.ts`
- Test: `packages/evaluation/test/day-score.test.ts`

**Interfaces:**
- Consumes: `Signal`、`Outcome`、`DayStatus`（Task 2）。
- Produces:

```ts
export interface PlaybookDayResult { status: DayStatus; score: number | null; selected: string[] }
export function playbookDayScore(signals: readonly Signal[], outcomes: ReadonlyMap<string, Outcome>, k: number): PlaybookDayResult;
export function armDayScore(components: readonly { playbookId: string; share: number; day: PlaybookDayResult }[]): { status: DayStatus; score: number | null };
```

**规则：**`signals` 是同一打法、同一决策日的全部信号。按 `priority` 降序、`code` 升序取前 `k` 个作为 `selected`，不管之后能否成交。入选者有结果缺失、`OPEN` 或 `EXIT_BLOCKED` 即为 `PENDING`；否则有 `MISSING` 即为 `INCOMPLETE`，`score = null`；否则 `score = Σ (1/k) × (FILLED ? r : 0)`，求和按 `selected` 顺序进行。没有信号时为 `SCORED`、`score = 0`。臂日分只看份额大于 0 的组件：有 `PENDING` 即 `PENDING`，有 `INCOMPLETE` 即 `INCOMPLETE`，否则为 `Σ share × score`；份额之和超过 `1 + 1e-12` 抛错。

- [ ] **Step 1: 写失败的测试**

```ts
test("top-k by priority; unfillable keeps its slot and scores zero", () => {
  const sigs = [s("a", 5), s("b", 3), s("c", 1)];
  const res = playbookDayScore(sigs, outcomes({ a: ["FILLED", 0.04], b: ["UNFILLABLE", null], c: ["FILLED", 0.5] }), 2);
  assert.deepEqual(res, { status: "SCORED", score: 0.02, selected: ["id-a", "id-b"] });
});
test("priority ties break by code", () => {
  assert.deepEqual(playbookDayScore([s("b", 1), s("a", 1)], outcomes({ a: ["FILLED", 0], b: ["FILLED", 0] }), 1).selected, ["id-a"]);
});
test("an empty slot scores zero", () => {
  assert.equal(playbookDayScore([s("a", 1)], outcomes({ a: ["FILLED", 0.03] }), 2).score, 0.015);
});
test("missing among selected is incomplete; open is pending; unselected missing is ignored", () => {
  assert.equal(playbookDayScore([s("a", 2), s("b", 1)], outcomes({ a: ["MISSING", null], b: ["FILLED", 0] }), 1).status, "INCOMPLETE");
  assert.equal(playbookDayScore([s("a", 2)], outcomes({ a: ["OPEN", null] }), 2).status, "PENDING");
  assert.equal(playbookDayScore([s("a", 2), s("b", 1)], outcomes({ a: ["FILLED", 0.01], b: ["MISSING", null] }), 1).status, "SCORED");
});
test("no signals is a scored zero day", () => {
  assert.deepEqual(playbookDayScore([], new Map(), 2), { status: "SCORED", score: 0, selected: [] });
});
test("arm score weights playbook scores by share", () => {
  const day = (score: number): PlaybookDayResult => ({ status: "SCORED", score, selected: [] });
  const res = armDayScore([{ playbookId: "p1", share: 0.5, day: day(0.02) }, { playbookId: "p2", share: 0.3, day: day(-0.01) },
    { playbookId: "p3", share: 0, day: { status: "PENDING", score: null, selected: [] } }]);
  assert.equal(res.status, "SCORED");
  assert.ok(Math.abs((res.score ?? 0) - 0.007) < 1e-15);
  assert.throws(() => armDayScore([{ playbookId: "p1", share: 0.7, day: day(0) }, { playbookId: "p2", share: 0.5, day: day(0) }]));
});
```

`s(code, priority)` 生成 `signalId` 为 `id-<code>` 的信号；`outcomes(...)` 生成对应的结果映射。两者都是本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `day-score.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation/src/day-score.ts packages/evaluation/test/day-score.test.ts
git commit -m "feat: add playbook and arm day scores"
```

---

### Task 12: 配对日差与块自助区间

**Files:**
- Create: `packages/evaluation/src/prng.ts`、`packages/evaluation/src/paired.ts`
- Test: `packages/evaluation/test/paired.test.ts`

**Interfaces:**
- Produces:

```ts
export function mulberry32(seed: number): () => number;    // [0, 1)
export interface DailyScore { date: IsoDate; score: number | null; complete: boolean }
export interface PairedOptions { alpha: number; blockLength: number; resamples: number; seed: number; maxExcludedRatio: number }
export interface PairedResult { status: "OK" | "PAUSED" | "INSUFFICIENT" | "EMPTY"; n: number; excluded: number; mean: number | null; lower: number | null; upper: number | null }
export function pairedDailyDiff(a: readonly DailyScore[], b: readonly DailyScore[], opts: PairedOptions): PairedResult;
```

**规则：**取两边日期的并集；只在一边出现、或任一边不完整的日子计入 `excluded`。`excluded / 并集日数 > maxExcludedRatio` 时为 `PAUSED`，`mean` 等均为 null。配对日数 `n = 0` 为 `EMPTY`；`n < blockLength` 为 `INSUFFICIENT`，只给 `mean`。否则做移动块自助：每次从 `[0, n − L]` 中均匀抽块起点，拼接到长度 ≥ n 后截断到 n，求均值；`B` 个均值升序排列后，`lower = means[⌊α·B⌋]`，`upper = means[⌈(1−α)·B⌉ − 1]`。

- [ ] **Step 1: 写失败的测试**

```ts
const opts = { alpha: 0.05, blockLength: 5, resamples: 10_000, seed: 20261127, maxExcludedRatio: 0.1 };
test("identical series give a zero interval", () => {
  const a = series(30, (i) => (i % 3) * 0.01);
  assert.deepEqual(pairedDailyDiff(a, a, opts), { status: "OK", n: 30, excluded: 0, mean: 0, lower: 0, upper: 0 });
});
test("a constant difference gives a degenerate interval at that value", () => {
  const r = pairedDailyDiff(series(30, () => 0.02), series(30, () => 0.01), opts);
  for (const v of [r.mean, r.lower, r.upper]) assert.ok(Math.abs((v ?? 0) - 0.01) < 1e-15);
});
test("more than 10% excluded days pauses the comparison", () => {
  const a = series(30, () => 0.01).map((d, i) => (i < 4 ? { ...d, complete: false } : d));
  assert.equal(pairedDailyDiff(a, series(30, () => 0), opts).status, "PAUSED");
});
test("fewer pairs than one block is insufficient", () => {
  const r = pairedDailyDiff(series(4, () => 0.01), series(4, () => 0), opts);
  assert.equal(r.status, "INSUFFICIENT");
  assert.equal(r.lower, null);
});
test("results are reproducible for a seed and the interval brackets the mean", () => {
  const a = series(60, (i) => Math.sin(i) * 0.02), b = series(60, () => 0);
  const r1 = pairedDailyDiff(a, b, opts), r2 = pairedDailyDiff(a, b, opts);
  assert.deepEqual(r1, r2);
  assert.ok(r1.lower! <= r1.mean! && r1.mean! <= r1.upper!);
  assert.notDeepEqual(pairedDailyDiff(a, b, { ...opts, seed: 1 }).lower, r1.lower);
});
test("mulberry32 is deterministic and uniform enough", () => {
  const g1 = mulberry32(7), g2 = mulberry32(7);
  const xs = Array.from({ length: 10_000 }, () => g1());
  assert.deepEqual(Array.from({ length: 5 }, () => g2()), xs.slice(0, 5));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.02);
});
```

`series(n, f)` 生成从 `2025-01-02` 起 n 个连续工作日、`score = f(i)`、`complete: true` 的序列，是本文件内的局部函数。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `prng.ts` 与 `paired.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation
git commit -m "feat: add paired daily differences with a moving-block bootstrap"
```

---

### Task 13: 回放驱动

**Files:**
- Create: `packages/replay/src/signal-source.ts`、`packages/replay/src/driver.ts`、`packages/replay/src/fold.ts`、`packages/replay/src/demo-sources.ts`
- Test: `packages/replay/test/driver.test.ts`

**Interfaces:**
- Consumes: Task 4–11 的全部接口。
- Produces（`signal-source.ts`）：

```ts
export interface SignalDraft { code: Code; priority: number; entry: EntrySpec; exit: ExitPolicy }
export interface SignalSource { readonly playbookId: string; readonly playbookHash: string; emit(view: AsOfView): SignalDraft[] }
export interface ArmSpec { readonly armId: string; share(playbookId: string, state: MarketState): number }
```

- Produces（`driver.ts`）：

```ts
export interface ReplayOptions { store: DailyStore; ruler: Ruler; sources: readonly SignalSource[]; arms?: readonly ArmSpec[]; start: IsoDate; end: IsoDate; profile: SlippageProfile; ledgerPath: string; allowHiddenRoles?: boolean }
export interface ReplaySummary { runId: string; ledgerPath: string; headHash: string; signals: number; rejected: number; settled: number; pending: number; dayScores: number }
export class ReplayAbortedError extends Error {}
export class HiddenRoleRangeError extends Error {}
export function runReplay(opts: ReplayOptions): ReplaySummary;
```

- Produces（`fold.ts`）：`verifyFold(records: readonly LedgerRecord[], ruler: Ruler): { ok: boolean; mismatches: string[] }`。
- Produces（`demo-sources.ts`）：`DEMO_SOURCES: ReadonlyMap<string, SignalSource>`，只含 `demo:limit-up-follow`：信号日强势组合的每个成员；开盘可成交、无上沿；`maxHoldDays = 1`；`priority` 为信号日成交额（分）。`playbookHash = sha256Hex(canonicalJson({ id: "demo:limit-up-follow", version: 1 }))`。文件头注释写明"工程演示，不是打法"。

**驱动流程**（事件顺序固定，见第 3–7 条）：
1. `runId = sha256Hex(canonicalJson({ rulerHash, datasetHash, sources, start, end, profile })).slice(0, 16)`。
2. 用 `buildSplit(store.tradingDays(), ruler.split)` 检查 `[start, end]` 内每个信号日，以及它往后 `ruler.maxHoldDays` 个交易日的角色；有不在 `VISIBLE_ROLES` 的，且 `allowHiddenRoles` 不为真时，在创建账本之前抛 `HiddenRoleRangeError`。
3. 写 `RunStarted`。
4. 对每个信号日 `t`（`[start, end]` 内且不晚于 `store.lastDate`，升序）和每个信号源（按给定顺序）：调用 `emit(asOf(store, t))`。抛出 `FutureDataAccessError` 时调用 `abort()`，再抛 `ReplayAbortedError`，消息含信号源 id 与日期。草稿按 `code` 升序处理：不在当日可见代码中、入场资格不过、或退出参数越界的写 `SignalRejected`（原因为资格原因或 `INVALID_EXIT`），其余写 `SignalEmitted`。信号的 `signalId = sha256Hex(playbookHash + "|" + code + "|" + t).slice(0, 24)`，`decisionDate = store.nextTradingDay(t)`。
5. 按发出顺序结算每个信号。用 `baselineReturn(strongPortfolio(asOf(store, t)), t, H, ctx)` 补上 `b`；两者都有数时 `a = r − b`（同一 `(t, H)` 缓存结果）。只写终态结果（`FILLED`、`UNFILLABLE`、`MISSING`）的 `OutcomeSettled`，其余计入 `pending`。
6. 对每个信号源和每个决策日 `D = nextTradingDay(t)`（`D ≤ store.lastDate`）计算打法日分。`SCORED` 与 `INCOMPLETE` 写 `PlaybookDayScored`，`PENDING` 不写。没有信号的决策日也要写（分数为 0）。
7. 对每个臂按决策日写 `ArmDayScored`（状态取 `"UNKNOWN"`），然后写 `RunCompleted` 并 `commit()`。
8. `verifyFold`：从 `SignalEmitted` 与 `OutcomeSettled` 重算每个 `PlaybookDayScored`，与记录的分数严格相等（`===`）；并检查 `RunStarted.rulerHash` 与传入尺子一致。

- [ ] **Step 1: 写失败的测试**

使用 Task 8 的 `scenario`：日线行情只到 `2025-03-11`，日历则取 `2025-02-26` 至 `2025-12-31` 的全部工作日（日历可以越过最后一个有数据的日子）。测试用的尺子把 `split` 改成 `historyStart "2025-02-26"`、`historyEnd "2025-12-31"`、`embargoTradingDays 3`，这样开发段延伸到 2025 年 8 月，测试区间全部属于 `DEV`。测试源 `fixedSource(id, byDate: Record<IsoDate, SignalDraft[]>)` 是本文件内的局部函数。

```ts
test("a replay writes a valid ledger whose day scores fold back exactly", () => {
  const sum = runReplay(baseOpts());
  const recs = readLedger(sum.ledgerPath);
  assert.equal(recs[0]?.type, "RunStarted");
  assert.equal(recs.at(-1)?.type, "RunCompleted");
  assert.deepEqual(verifyFold(recs, testRuler), { ok: true, mismatches: [] });
  assert.ok(recs.some((r) => r.type === "PlaybookDayScored" && r.payload.score === 0));
});
test("the same inputs produce a byte-identical ledger", () => {
  const a = runReplay(baseOpts({ ledgerPath: tmpPath() })), b = runReplay(baseOpts({ ledgerPath: tmpPath() }));
  assert.equal(readFileSync(a.ledgerPath, "utf8"), readFileSync(b.ledgerPath, "utf8"));
  assert.equal(a.headHash, b.headHash);
});
test("a source that reads the future aborts the run and leaves no ledger", () => {
  const peek: SignalSource = { playbookId: "peek", playbookHash: "h", emit: (v) => { v.bar("sh600010", "2025-03-11"); return []; } };
  const p = tmpPath();
  assert.throws(() => runReplay(baseOpts({ sources: [peek], ledgerPath: p })), ReplayAbortedError);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
});
test("ineligible drafts are recorded as rejected, not dropped", () => {
  /* 草稿代码 sz300750 → 账本中有 SignalRejected，reason "NOT_MAIN_BOARD"；summary.rejected === 1 */
});
test("Review Focus 3: a signal on the last stored day stays pending", () => {
  /* 信号日等于 store.lastDate → 有 SignalEmitted、无对应 OutcomeSettled、该决策日无 PlaybookDayScored；summary.pending >= 1 */
});
test("a range touching hidden roles is refused before any file is written", () => {
  /* split 改为 historyEnd "2025-03-05"、embargo 1 → start..end 覆盖 VAL 或 SEALED → 抛 HiddenRoleRangeError，账本文件不存在；
     allowHiddenRoles: true 时可以运行 */
});
test("fold verification catches a changed day score", () => {
  /* 读出记录，改一个 PlaybookDayScored.score → verifyFold 返回 ok false，mismatches 非空 */
});
test("demo source follows the strong portfolio", () => {
  /* DEMO_SOURCES.get("demo:limit-up-follow").emit(asOf(store, t)) 的代码集合 === strongPortfolio(asOf(store, t)) */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现四个文件**，按上述流程。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/replay
git commit -m "feat: add the replay driver with fold verification and a demo source"
```

---

### Task 14: 回放报告与命令行

**Files:**
- Create: `packages/evaluation/src/report.ts`、`packages/replay/src/cli.ts`
- Test: `packages/evaluation/test/report.test.ts`、`packages/replay/test/cli.test.ts`

**Interfaces:**
- Consumes: `readLedger`（Task 10）、`buildSplit`、`visibilityOf`、`VISIBLE_ROLES`（Task 6）、`runReplay`、`DEMO_SOURCES`（Task 13）、`loadStore`（Task 4）。
- Produces（`report.ts`）：

```ts
export interface RoleStats { signals: number; filled: number; unfillable: number; missing: number; fillRate: number | null; meanR: number | null; meanA: number | null }
export interface ReplayReport {
  runId: string; rulerId: string; profile: SlippageProfile; dataCertified: boolean;
  byPlaybook: Record<string, { visible: Partial<Record<"DEV" | "FORWARD_PUBLIC", RoleStats>>; hiddenSignals: number }>;
  rejected: number; pending: number; scoredDays: number; incompleteDays: number;
}
export function buildReport(records: readonly LedgerRecord[], split: Split): ReplayReport;
export function renderReport(r: ReplayReport): string;
```

- 结果的角色用 `visibilityOf(split, touchedDates)` 判定；还没有结果的信号按决策日判定。只为可见角色给出统计，其余只计入 `hiddenSignals`。`fillRate = filled / (filled + unfillable)`。
- `renderReport` 第一行固定为 `工程报告：不作有效性声明`；`dataCertified` 为假时第二行为 `探索性结果：历史数据尚未认证`。
- 命令行（`node:util` 的 `parseArgs`）：
  - `replay --store <dir> --from <date> --to <date> --source <id> [--profile base] [--allow-hidden-roles]`：用 `loadStore(dir, { from: 起始日往前 400 个自然日 })` 加载，账本写到 `<dir>/ledger/<runId>-<profile>.jsonl`，向标准输出打印 `ReplaySummary` 的 JSON。
  - `report --store <dir> --ledger <path>`：打印 `renderReport`。账本的 `rulerHash` 与 `RULER_R0_DRAFT` 不符时退出码为 2。

- [ ] **Step 1: 写失败的测试**

```ts
// report.test.ts
test("hidden roles never appear in the report", () => {
  /* 合成记录：DEV、VAL、SEALED、FORWARD_SEALED 各有结果 → visible 只含 DEV 键；
     renderReport 输出不含 "VAL"、"SEALED"；hiddenSignals 等于后三者之和 */
});
test("an uncertified store is labelled exploratory", () => {
  const text = renderReport({ ...minimalReport(), dataCertified: false });
  assert.match(text, /^工程报告：不作有效性声明\n探索性结果：历史数据尚未认证/);
});
test("fill rate and means are computed from visible outcomes only", () => { /* 2 个 FILLED（r 0.02、0.04）+ 1 个 UNFILLABLE → fillRate 2/3、meanR 0.03 */ });

// cli.test.ts
test("cli replay then report round-trips on a written store", () => {
  /* writeStoreDir 写一个小库 → spawnSync(process.execPath, ["packages/replay/src/cli.ts", "replay", ...]) 退出码 0，
     标准输出 JSON 含 runId；再运行 report → 退出码 0，输出以 "工程报告" 开头 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `report.ts` 与 `cli.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evaluation packages/replay
git commit -m "feat: add the visibility-filtered replay report and CLI"
```

---

### Task 15: Python 数据摄取（baostock）

**Files:**
- Create: `tools/ingest/d1_format.py`、`tools/ingest/export.py`、`tools/ingest/baostock_client.py`、`tools/ingest/make_fixture.py`
- Create: `tools/ingest/requirements.txt`、`tools/ingest/SPIKE.md`
- Test: `tools/ingest/test_d1_format.py`、`tools/ingest/test_export.py`、`packages/data/test/python-interop.test.ts`

**Interfaces:**
- Consumes: Task 4 的归一化格式（逐字遵守）。
- Produces（Python）：

```python
def price_to_cents(text: str) -> int            # Decimal(text) × 100 必须是整数，否则 ValueError
def index_to_cents(text: str) -> int            # 四舍五入到 0.01（仅指数）
def amount_to_fen(text: str) -> int             # 四舍五入
def normalize_k_row(raw: dict[str, str], kind: str, last_close_cents: int | None) -> dict
def format_bars_csv(rows: list[dict]) -> bytes
def write_day(store: Path, date: str, rows: list[dict], *, source: str, source_version: str, fetched_at: str, basis: str) -> Path
def write_calendar(store: Path, dates: list[str]) -> None       # 与已有日历合并去重
def write_securities(store: Path, secs: list[dict]) -> None
class Client(Protocol):
    source_version: str
    def trade_dates(self, start: str, end: str) -> list[str]: ...
    def securities(self) -> list[dict]: ...                     # code, kind, list_date, delist_date
    def k_daily(self, code: str, start: str, end: str) -> list[dict[str, str]]: ...
def backfill(client: Client, store: Path, start: str, end: str, *, force: bool = False) -> dict
def capture(client: Client, store: Path, date: str, *, now: datetime, force: bool = False) -> dict
```

**规则：**
- 代码 `sh.600000` 转为 `sh600000`；`tradestatus` 的 `1`、`0` 转为 `T`、`S`；`isST` 的 `1`、`0`、空保持为 `1`、`0`、空。
- 范围：沪深 A 股（`sh60`、`sh68`、`sz00`、`sz30` 开头），外加指数 `sh000001`、`sz399001`、`sz399006`、`sh000300`；不含北交所。
- 停牌行若价格为空，开高低收与前收盘都填该代码最近一次收盘价，`volume` 为 0。因此每个代码的查询从区间起点前一个交易日开始。
- 股票价格必须恰好是整数分，否则整日写入失败并报出代码与原值；指数价格四舍五入到分。
- `backfill` 按自然年分块：先写日历与代码表，再对当年存续的每个代码查询一次，按日期汇总后逐日写入。已有清单的日子跳过（`force` 时重写）。清单的 `availability_basis` 为 `BACKFILL`。
- `capture` 只采一天。北京时间 `now` 落在 `[当日 18:00, 次日 09:00)` 内时清单为 `LIVE_RECEIPT`，否则为 `BACKFILL`；该日不是交易日时报错退出。
- 两个命令都是写临时文件再改名；同一输入重写后字节相同。
- `export.py` 命令行：`backfill --store DIR --start YYYY-MM-DD --end YYYY-MM-DD [--force]`、`capture --store DIR --date YYYY-MM-DD [--force]`。只有真实运行时才导入 `baostock_client.py`（它再导入 `baostock`），单元测试不导入。

- [ ] **Step 1: 摸底 baostock（联网，有闸门）**

Run: `uv run --with baostock python - <<'PY'`，脚本内容：登录；用 `adjustflag="3"` 和字段 `date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST` 查询三类样本，每类取 2025 年内 5 个交易日：一只普通主板股、一只 2025 年有停牌日的股票、一只 2025 年处于风险警示的股票；再查该普通股一个除息日前后各两天；调用 `query_stock_basic()` 与 `query_trade_dates()`。

把原始返回、`pip show baostock` 的版本号，以及以下核对结论写进 `tools/ingest/SPIKE.md`：
1. 停牌日是否返回行，价格字段是否为空。
2. `isST` 是否随日期变化。
3. 除息日的 `preclose` 是否为交易所除权参考价。
4. 退市股是否出现在 `query_stock_basic()` 中，并带有 `outDate`。

把版本号写进 `requirements.txt`（形如 `baostock==<版本>`）。

**闸门：**baostock 不可用，或缺少 `tradestatus`、`isST`、`preclose` 中任何一项，停在这一步，把结论报告给用户。数据源要由用户重新决定。

- [ ] **Step 2: 写失败的 Python 测试**

```python
# test_d1_format.py
class PriceTests(unittest.TestCase):
    def test_exact_cents(self):
        self.assertEqual(price_to_cents("10.0300"), 1003)
        with self.assertRaises(ValueError):
            price_to_cents("10.035")
    def test_index_rounding(self):
        self.assertEqual(index_to_cents("3245.1250"), 324513)
class RowTests(unittest.TestCase):
    def test_suspended_empty_prices_use_last_close(self):
        raw = {"date": "2026-02-12", "code": "sz.000020", "open": "", "high": "", "low": "", "close": "",
               "preclose": "", "volume": "", "amount": "", "tradestatus": "0", "isST": "0"}
        row = normalize_k_row(raw, "STOCK", 1530)
        self.assertEqual((row["open"], row["close"], row["preclose"], row["volume"], row["status"]), (1530, 1530, 1530, 0, "S"))
class WriteTests(unittest.TestCase):
    def test_manifest_matches_bytes_and_rewrite_is_identical(self): ...
    def test_unknown_risk_warning_stays_empty(self): ...

# test_export.py
class BackfillTests(unittest.TestCase):
    def test_backfill_writes_calendar_securities_and_days_from_fake_client(self): ...
    def test_backfill_skips_existing_days_unless_forced(self): ...
    def test_non_cent_stock_price_fails_the_day_with_code_and_value(self): ...
class CaptureTests(unittest.TestCase):
    def test_evening_capture_is_live_receipt(self):      # now = 当日北京时间 19:00
        ...
    def test_late_capture_is_backfill(self):             # now = 次日北京时间 10:00
        ...
    def test_non_trading_day_is_refused(self): ...
```

假客户端 `FakeClient` 放在 `make_fixture.py`。数据集为日历 `2026-02-12, 2026-02-13, 2026-02-24`；`sh.600010` 正常；`sz.000020` 于 2026-02-13 停牌且价格为空；`sh.600030` 处于风险警示；指数 `sh.000001` 价格带 4 位小数。`make_fixture.py <dir>` 用它对 `[2026-02-12, 2026-02-24]` 执行 `backfill`。

- [ ] **Step 3: 写跨语言测试**

```ts
// packages/data/test/python-interop.test.ts
test("a store written by the Python exporter loads in Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "d1-py-"));
  const r = spawnSync("python3", ["tools/ingest/make_fixture.py", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const store = loadStore(dir);
  assert.deepEqual(store.tradingDays(), ["2026-02-12", "2026-02-13", "2026-02-24"]);
  assert.equal(store.bar("sz000020", "2026-02-13")?.status, "SUSPENDED");
  assert.equal(store.bar("sh600030", "2026-02-12")?.riskWarning, true);
  assert.equal(store.availability("2026-02-12"), "BACKFILL");
});
```

- [ ] **Step 4: 运行，确认失败** — Run: `npm run test:py; npm test` → Expected: 两边都 FAIL。
- [ ] **Step 5: 实现 Python 文件**，按上述规则。
- [ ] **Step 6: 运行，确认通过** — Run: `npm run test:py && npm test` → Expected: PASS。
- [ ] **Step 7: Commit**

```bash
git add tools/ingest packages/data/test/python-interop.test.ts
git commit -m "feat: add baostock ingestion for D1 backfill and daily capture"
```

---

### Task 16: 库体检、交叉核对与认证材料

**Files:**
- Create: `packages/data/src/validate.ts`、`packages/data/scripts/validate-store.ts`、`packages/data/scripts/cross-check.ts`
- Create: `docs/data-certification/d1-certification.md`（模板）
- Test: `packages/data/test/validate.test.ts`

**Interfaces:**
- Consumes: `DailyStore`、`loadStore`（Task 4）、`splitHash`（Task 6）、`RULER_R0_DRAFT`（Task 2）。
- Produces:

```ts
export function findMissingRows(store: DailyStore): { date: IsoDate; codes: Code[] }[];   // 存续且在范围内却无行的股票
export interface ThirdPartyBar { date: IsoDate; open: number; high: number; low: number; close: number }   // 分
export function compareBars(ours: readonly DailyBar[], theirs: readonly ThirdPartyBar[]): { compared: number; matched: number; mismatches: { date: IsoDate; field: string; ours: number; theirs: number }[] };
```

- `validate-store.ts --store <dir>` 打印：交易日数、总行数、按 `availability_basis` 的天数、`findMissingRows` 的汇总（前 20 天的明细）、是否已认证、加载耗时与常驻内存峰值。
- `cross-check.ts --store <dir> --sample 50 --days 60 --seed 1`：用 `mulberry32` 从最后一个交易日在市的主板股票里抽样，请求腾讯未复权日 K（`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=<code>,day,<起>,<止>,<条数>,`），单次请求 7 秒超时、响应不超过 512 KiB，返回结构参照 `frontend/market-provider.mjs`，并用一次真实请求核对返回键名。用 `compareBars` 比对，结果写入 `docs/data-certification/<日期>-d1-crosscheck.md`。
- 认证材料模板的章节：认证对象（历史区间、数据源与版本、"每日数据于该交易日收盘后可用"的主张）；证据（摸底记录、体检输出、交叉核对报告）；已知局限（风险警示标记的来源、停牌行的表示、公司行动用前收盘推出、日线成交是近似）；待冻结的切分参数（`RULER_R0_DRAFT.split` 原样列出及其 `splitHash`）；签字栏（签字人、日期、结论：认证或不认证）。**签字栏只能由用户填写。**

- [ ] **Step 1: 写失败的测试**

```ts
test("missing rows are reported for listed stocks without a row", () => {
  /* 迷你库中 sh600010 在 2026-02-25 无行且未退市 → 结果含 { date: "2026-02-25", codes: ["sh600010"] }；
     停牌行不算缺行；上市前与退市后的日子不算缺行 */
});
test("compareBars counts exact cent matches and lists mismatches", () => {
  const ours = [bar("sh600010", "2025-03-03", { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 })];
  const res = compareBars(ours, [{ date: "2025-03-03", open: 1000, high: 1011, low: 990, close: 1005 }]);
  assert.deepEqual(res, { compared: 1, matched: 0, mismatches: [{ date: "2025-03-03", field: "high", ours: 1010, theirs: 1011 }] });
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `validate.ts`、两个脚本和认证模板**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/data docs/data-certification/d1-certification.md
git commit -m "feat: add store validation, Tencent cross-check and the certification template"
```

---

### Task 17: 真实数据验收与运行手册

**Files:**
- Create: `packages/README.md`
- Modify: `README.md`（"当前交付状态"一节加一句引擎入口与运行手册链接）

**Interfaces:**
- Consumes: 全部前序任务的命令。

- [ ] **Step 1: 写运行手册 `packages/README.md`**

内容：
- 环境要求。
- 测试与类型检查命令。
- 数据目录 `market-store/` 的结构（链接到 Task 4 的格式说明）。
- 回补、采集、体检、交叉核对、回放、报告的完整命令。
- 账本位置。
- 哪些结果属于探索性。
- 认证流程与签字后生成 `certification.json` 的方式。
- 每日采集要在北京时间 18:00 之后运行，调度由用户自行安排。

- [ ] **Step 2: 小切片回补**

Run: `uv run --with-requirements tools/ingest/requirements.txt python tools/ingest/export.py backfill --store market-store --start 2018-01-02 --end 2018-03-30`
Expected: 写入 2018 年第一季度的全部交易日文件，无报错。

- [ ] **Step 3: 体检**

Run: `npm run validate-store -- --store market-store`
Expected: 交易日数与上交所 2018 年第一季度一致；契约违约为 0；缺行明细逐条看过，并写进认证材料的"已知局限"。

- [ ] **Step 4: 两次回放，结果逐字节一致**

Run: `npm run replay -- --store market-store --from 2018-01-02 --to 2018-03-16 --source demo:limit-up-follow`（运行两次，第二次之前删掉第一次的账本）
Expected: 两次的 `headHash` 相同。区间在 `DEV` 内，不需要 `--allow-hidden-roles`。

- [ ] **Step 5: 报告**

Run: `npm run report -- --store market-store --ledger market-store/ledger/<runId>-base.jsonl`
Expected: 前两行为"工程报告：不作有效性声明"和"探索性结果：历史数据尚未认证"；只出现 `DEV`。

再用 `--profile conservative` 和 `--profile extreme` 各回放一次并出报告（设计第 8.3 节的三档滑点）。Expected: 三份账本的 `runId` 不同；成交率随滑点加大而不升。

- [ ] **Step 6: 完整回补（后台运行，可续跑）**

Run（后台）：`uv run --with-requirements tools/ingest/requirements.txt python tools/ingest/export.py backfill --store market-store --start 2018-01-02 --end 2026-11-27`
Expected: 结束后 `validate-store` 显示约 2,200 个交易日、契约违约为 0、内存峰值不超过 2 GB。中断后重跑同一命令会跳过已写的日子。

- [ ] **Step 7: 开始前向采集**

对 `2026-11-27` 之后、至今已收盘的每个交易日运行 `capture --date <日期>`。当天傍晚运行的会标为 `LIVE_RECEIPT`，补采的标为 `BACKFILL`。然后告诉用户每日采集命令，由用户决定如何调度。

- [ ] **Step 8: 交叉核对并准备认证材料**

Run: `npm run cross-check -- --store market-store --sample 50 --days 60 --seed 1`

把摸底记录、体检输出和交叉核对报告填进 `docs/data-certification/d1-certification.md`，交给用户签字。用户签字前不创建 `market-store/d1/certification.json`。

- [ ] **Step 9: 全量回归**

Run: `npm test && npm run test:py && npm run typecheck`
Expected: 全部通过。

- [ ] **Step 10: Commit**

```bash
git add packages/README.md README.md docs/data-certification
git commit -m "docs: add the E0 runbook and fill in the D1 certification evidence"
```

**E0 完成条件（设计第 18 节）与对应证据：**

| 条件 | 证据 |
|---|---|
| 未来数据使用次数为 0 | Task 5、Task 13 的越界访问测试；回放驱动对越界一律中止 |
| 一字涨停买入和跌停卖出不记成交 | Task 7、Task 8 的样例 |
| 没有任何结算使用集合竞价价 | 成交函数不接受收盘价参数；每条成交腿都带 `basis`，取值只有 `OPEN_SLIPPED` 和 `PASSIVE_LIMIT` |
| 同一输入重算逐位一致 | Task 13 的账本逐字节比对；Step 4 的真实数据复跑 |
| 缺失不被静默丢弃 | Task 4 的加载拒绝；Task 8 的 `MISSING`；Task 13 的 `SignalRejected` 与 `pending` 计数 |
| 手工构造的日线样例逐条核对通过 | Task 8 |
| D 层数据认证签字 | Step 8 交给用户；签字后才算 E0 完成 |

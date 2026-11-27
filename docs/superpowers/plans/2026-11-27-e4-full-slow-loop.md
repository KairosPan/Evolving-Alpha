# E4 完整慢环 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 E3 的版本库、闸门与日运行器之上补齐慢环：第 11.2 节的其余算子、完整提案契约与 G0、按第 11.5 节数据角色执行的 G1、G2 两栏、并发上限与全局作用域串行（含全局晋级后的证据重算）、减法与复活扫描、档案检索与生态位图、试验预算与冷却、第 15 节格式的进化周报，以及一个 LLM 提案者：独立的 dsh preset，只有只读视图和一个只追加的提交工具，输出全部录制，测试离线重放。

**Architecture:** 引擎侧仍在 `packages/evolution`。提案者分两半：引擎生成确定性的 `ProposerInput`（只经由可见视图取数），按输入哈希查找录制；`apps/research-worker` 是一个独立的 Node 包（`.mjs`，沿用 `frontend/harness` 的做法但不导入它），用官方 `@deepseek-ai/dsh@0.2.0-rc.2` headless 启动器跑一轮，把提案与运行元数据写进录制目录。真实调用只发生在命令行 `evolution daily --live-proposer` 中、`stepDay` 之前；`stepDay` 与 `verifyEvolution` 只读录制，因此保持纯函数、可离线重算。

**Tech Stack:** 引擎同 E0（Node ≥ 22.18、`node:test`、ajv 8、TypeScript 5），不新增依赖。`apps/research-worker`：Node ≥ 22、`@deepseek-ai/dsh@0.2.0-rc.2`、`ajv@8`，各自锁版本。

**Spec:** `docs/superpowers/specs/2026-11-26-self-evolution-design.md`。本计划实现其第 18 节的 E4，依据主要是第 7.4、11、12、14、15、17 节与附录 C；dsh 用法依据 `frontend/harness/README.md` 与 `docs/dsh-integration.md`。

**不在本计划内：** `agent_patch` 的评估与代理层（E5，本计划只校验其契约并记 `BACKLOG`）；复盘归因员；工作台"进化"页；模拟盘 M3；任何定时任务。

**执行位置：** E3 完成且 `r1-e3` 已签字后，在同一 worktree 继续。不修改 `frontend/` 下任何文件。

## Global Constraints

- 沿用 E0–E3 的全部约束；统计只调用 E2 函数；判定参数只来自签字的 `r1`、`r1-e3` 与本计划的 `r1-e4` 附录。
- 提案者、扫描、档案检索给提案者的版本，**只能**经由 `packages/evolution/src/views.ts` 取数；该文件只依赖 `visibleAggregate`、`visibleFilledReturns` 与账本中非数据类事件。任何视图中出现的日期都必须属于可见角色。
- LLM 只写提案，不写现役版本；提案经同一套 G0–G2。行情、新闻、档案里的文字是数据，不是指令。
- `npm test` 与 `npm --prefix apps/research-worker test` 不发起任何模型请求、不需要密钥。真实调用需要显式 `--live-proposer` 与环境变量 `DEEPSEEK_API_KEY`。
- dsh worker 无 shell、文件系统、MCP、插件管理、联网工具；独立 `DSH_HOME`；子进程环境只含白名单变量；关闭 session log 与 package inventory 上传（`docs/dsh-integration.md` 第 4 节）。

## 本计划替设计做的决定

带"签字"的项随 Task 14 的 `r1-e4` 附录由用户签字。

1. **复杂度预算（签字）**：启用打法 ≤ 8，单个打法的比较叶子 ≤ 10，提示词 ≤ 8,000 字（E5 使用）。超出预算的 `predicate_add` 必须在同一 diff 中带 `removeIndex`；`playbook_activate` 超出时 `VETO`，由减法扫描腾位。
2. **谓词增删只作用于 `when.all` 的顶层**；`predicate_remove` 后至少保留一条。
3. **全局作用域的 G1**：`state_rule_patch` 在验证段用新规则重新标注，用现役最后一张 `applied` 表按新旧标签分别计臂日分；`allocation_config_patch` 在验证段从空表起按新旧配置各自逐日重放配比层。
4. **减法（`ablate`）的判定**：G1 用验证段 `nonInferiority(旧, 新)` 为 `NONINFERIOR` 且封存段 `z > −stateHarmZ`；G2 在最短期限后每个查看日做 `nonInferiority`，`NONINFERIOR` 且相对口径筛查通过即晋级，危害边界照 `g2Decide`。
5. **减法扫描每月一次**（月内最后一个交易日），每个 `active` 打法一个提案：轮流移除第 `月序号 mod 叶子数` 条顶层谓词；只有一条谓词的打法改为 `playbook_retire`。
6. **复活扫描**：`retired` 作用域 → `playbook_activate`；被替换的旧哈希若与现定义只差一类算子，生成恢复它的提案，否则记 `REVIVAL_NOT_EXPRESSIBLE`。
7. **"近似提案"** 指同作用域同算子；"重复" 指同一 `newDef` 在 120 个决策日内被拒过，且 `basis.ledgerRefs` 没有更新的引用。
8. **给提案者的档案只含**算子、diff、假设、到达的闸门、结论与原因码；隐藏角色上算出的数字（G1 统计、登记后的前向统计）一律剥离。
9. **提案者触发**：每周日运行；另有三种事件触发——可见数据上新出现的亏损聚类（同打法、同状态、同标签最近 ≥ 5 个、均值 ≤ −2%）、新的监控触发、生态位空行；两次运行至少相隔 3 个交易日。
10. **提案者单轮上限**：8 个模型 step、16 次工具调用、每次响应 8,192 token、300 秒、至多 5 个提案；provider 重试 0。
11. **LLM 日预算（签字）**：建议 ¥10/日，价目表在签字时按官方价目页填入；E4 只有提案者消耗它，超限即跳过本次运行。
12. **服务端模型标识**：Task 12 先核实 rc.2 能否取得；取不到时记为 `null` 并在附录中写明限制（`docs/dsh-integration.md` 第 6 节允许）。
13. **被拒且从未晋级的挑战者定义在 `DONE` 后停止发信号**；被替换下来的旧定义与 `retired` 作用域继续影子结算。

## Review Focus

1. 每个提案者视图、档案检索结果与周报的"提案者版"中，哨兵收益 777、标签 `SENTINEL` 与任何隐藏角色日期都不出现。测试在 Task 4。
2. 全局晋级后，在途局部挑战者在新现役上重算的输入与结论，与"从头在新现役上运行"逐项相等。测试在 Task 7。
3. 同一提案的封存数据只读一次；隐藏角色重放只对已过 G0、处于 G1 的提案授权。测试在 Task 5。
4. 无密钥、无录制时日运行器照常完成并写 `Notice`，绝不在 `stepDay` 内发起调用。测试在 Task 11、Task 13。
5. worker 的工具全集恰为 5 个只读与 1 个提交工具；提交只能一次，文件以独占方式创建。测试在 Task 12。

---

## 文件结构

| 路径 | 职责 |
|---|---|
| `packages/ledger/src/types.ts`、`contracts/ledger-event.schema.json`、`contracts/proposal.schema.json` | 新事件；按算子细化的 diff 契约；提案者草稿契约 |
| `packages/evolution/src/catalog.ts` | 特征与谓词目录、算子表、复杂度度量 |
| `packages/evolution/src/operators.ts` | 十个算子的定义变换 |
| `packages/evolution/src/proposals.ts` | 修改：完整 G0 |
| `packages/evolution/src/views.ts` | 提案者与扫描的唯一取数入口 |
| `packages/replay/src/driver.ts`、`packages/evolution/src/replay-evidence.ts` | 修改：提案授权的隐藏角色重放；局部、全局、减法的 G1 |
| `packages/evolution/src/gates.ts`、`challenger-arms.ts` | 修改与新增：G2 两栏、挑战者臂 |
| `packages/evolution/src/recompute.ts` | 全局晋级后重标注与证据重算 |
| `packages/evolution/src/scans.ts` | 减法、复活、敏感性诊断 |
| `packages/evolution/src/archive.ts` | 档案索引、检索、生态位图 |
| `packages/evolution/src/weekly-report.ts` | 第 15 节周报 |
| `packages/evolution/src/proposer.ts`、`llm-budget.ts` | 提案者输入、录制查找、接收；LLM 预算折叠 |
| `apps/research-worker/` | `package.json`、`lib/harness-run.mjs`、`proposer/{cordis.patch.yml,tools.mjs,plugin.mjs,cli.mjs}` 与测试 |
| `packages/evolution/sim/drill-e4.ts` | E4 演练 |
| `packages/evaluation/rulers/r1-e4.json`、`docs/ruler/r1-e4-signoff.md` | E4 附录与签字材料 |

---

### Task 1: 账本扩展与提案契约细化

**Files:**
- Modify: `packages/ledger/src/types.ts`、`contracts/ledger-event.schema.json`、`contracts/proposal.schema.json`
- Create: `contracts/proposal-draft.schema.json`
- Test: `packages/ledger/test/ledger-e4.test.ts`

**Interfaces:**
- Produces（`#ledger/types.ts` 新增）：

```ts
export type LlmRole = "PROPOSER" | "AGENT" | "ATTRIBUTOR";
export interface LlmUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number }
export interface LlmRunRecorded {
  runId: string; role: LlmRole; date: IsoDate; inputHash: string; presetHash: string; harnessVersion: string;
  requestedModel: string; responseModels: string[] | null; usage: LlmUsage; costCny: number | null;
  outcome: "SUBMITTED" | "NO_SUBMISSION" | "ERROR"; outputHash: string | null; recording: string;   // 录制目录相对路径
}
export interface HiddenReplayGranted { grantId: string; proposalId: string; playbookHashes: string[]; roles: DataRole[]; date: IsoDate }
export interface ChallengerTableFrozen { proposalId: string; effectiveDate: IsoDate; table: AllocationState }
export interface EvidenceRecomputed { proposalId: string; date: IsoDate; reason: "GLOBAL_PROMOTION" | "GLOBAL_ROLLBACK"; baseVersionId: string; ruleVersion: string; days: number }
export interface WeeklyReportWritten { isoWeek: string; sha256: string; path: string }
// LedgerEvent 联合新增五支；ArmKind 增加 "CHALLENGER"
export type ProposalDraft = Pick<Proposal, "scope" | "operator" | "diff" | "hypothesis" | "basis"> & { preregistration?: Preregistration };
```

**diff 契约（`proposal.schema.json` 按 `operator` 用 `oneOf` 细化）：**

| 算子 | diff |
|---|---|
| `param_patch` | `{ params: Record<string, number> }`，键须已存在 |
| `predicate_add` | `{ expr: Expr, removeIndex?: number }` |
| `predicate_remove` | `{ index: number }` |
| `allowed_states_patch` | `{ add: MarketState[], remove: MarketState[] }` |
| `exit_policy_patch` | `{ exit: Partial<ExitPolicy> }` |
| `playbook_activate`、`playbook_retire` | `{}` |
| `state_rule_patch` | `{ rules: 与 StateRules 同形的部分对象，不含 id }` |
| `allocation_config_patch` | `{ config: Partial<AllocationConfig> }` |
| `agent_patch` | `{ config: 对象 }`（E5 细化） |
| `ablate` | `{ target: { kind: "predicate"; index: number } \| { kind: "playbook" } \| { kind: "prompt_section"; sectionId: string } }` |

`proposal-draft.schema.json` 描述 LLM 提交的 `ProposalDraft[]`（1–5 项，`hypothesis.text` ≤ 300 字，`basis.passages` 匹配 `^P\d{4}$`）。

- [ ] **Step 1: 写失败的测试** — 五个新事件各一个合法样例可写可读；`param_patch` 的 diff 带非数值、`predicate_remove` 缺 `index`、`ablate.target.kind "rule"`、草稿数组 6 项各自被拒（`LedgerValidationError` 或 ajv 错误）。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/ledger contracts
git commit -m "feat: add slow-loop ledger events and per-operator proposal contracts"
```

---

### Task 2: 目录、复杂度度量与算子应用

**Files:**
- Create: `packages/evolution/src/catalog.ts`、`packages/evolution/src/operators.ts`
- Test: `packages/evolution/test/operators.test.ts`

**Interfaces:**
- Consumes: `PlaybookDef`、`Expr`、`FeatureName`、`compilePlaybook`、`playbookHash`（E1）；`StateRules`、`stateRulesVersion`（E1）；`AllocationConfig`（E2）；`DefinitionLibrary`（E3）。
- Produces:

```ts
// catalog.ts
export interface Catalog { features: { name: FeatureName; needsN: boolean; boolean: boolean }[]; operators: { operator: Operator; layer: "L1c" | "L2" | "L3" | "L4" | "ANY"; scope: "LOCAL" | "GLOBAL" | "TARGET" }[]; marketStates: MarketState[] }
export const CATALOG: Catalog;                        // 由 E1 的 StockFeature/MarketFeature 与设计第 11.2 节算子表生成
export interface ComplexityBudget { maxActivePlaybooks: number; maxLeavesPerPlaybook: number; maxPromptChars: number }
export function leafCount(e: Expr): number;
export function complexityOf(version: VersionRegistered, defs: DefinitionLibrary): { activePlaybooks: number; leaves: Record<string, number> };
// operators.ts
export class OperatorError extends Error {}
export interface Applied { newDef: ScopeDef; stored: DefinitionStored | null }
export function applyOperator(p: Pick<Proposal, "scope" | "operator" | "diff">, version: VersionRegistered, defs: DefinitionLibrary, ruler: Ruler): Applied;
export function diffDefs(a: PlaybookDef, b: PlaybookDef): { operator: Operator; diff: unknown } | null;   // 只差一类时返回，供复活扫描
```

**规则：**`param_patch`、`predicate_add`、`predicate_remove`、`allowed_states_patch`、`exit_policy_patch` 产生新的 `PlaybookDef` 并经 `compilePlaybook` 校验（失败转 `OperatorError`），新作用域定义保留原 `status`；`exit.maxHoldDays` 超过 `ruler.maxHoldDays`、`allowedStates` 变空、`removeIndex` 或 `index` 越界都抛 `OperatorError`。`playbook_activate` 要求现状态为 `shadow` 或 `retired`，`playbook_retire` 要求非 `retired`，只改 `status`。`state_rule_patch` 深合并后 `id` 仍为 `"state-rules-v1"`，版本串由 `stateRulesVersion` 给出。`allocation_config_patch` 校验 `0 < offThreshold < onThreshold < 1`、`0 < shareCap ≤ 1`、`0 < maxDailyShareChange ≤ shareCap`、其余为正。`agent_patch` 抛 `OperatorError("AGENT_LAYER_NOT_AVAILABLE")`（E5 替换）。`ablate` 按目标转成 `predicate_remove`、`playbook_retire` 或（E5）提示词段删除。

- [ ] **Step 1: 写失败的测试**

```ts
test("param_patch yields a new playbook hash and keeps the status", () => {
  const a = applyOperator({ scope: "playbook:R05-D-a", operator: "param_patch", diff: { params: { minPriorBoards: 3 } } }, v, defs, RULER);
  assert.notEqual((a.newDef as { playbookHash: string }).playbookHash, "h-old");
  assert.equal((a.newDef as { status: string }).status, "active");
  assert.equal(a.stored?.kind, "playbook");
});
const pp = (operator: Operator, diff: unknown) => ({ scope: "playbook:R05-D-a", operator, diff });   // 该打法 allowedStates 为 REPAIR、EXPANSION，3 条顶层谓词
test("operator bounds are enforced", () => {
  assert.throws(() => applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 11 } }), v, defs, RULER), /maxHoldDays/);
  assert.throws(() => applyOperator(pp("allowed_states_patch", { add: [], remove: ["REPAIR", "EXPANSION"] }), v, defs, RULER), /allowedStates/);
  assert.throws(() => applyOperator(pp("predicate_remove", { index: 7 }), v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.4, offThreshold: 0.6 } } }, v, defs, RULER), OperatorError);
});
test("state_rule_patch changes the rule version", () => {
  const a = applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { retreat: { limitDownMin: 21 } } } }, v, defs, RULER);
  assert.match((a.newDef as { ruleVersion: string }).ruleVersion, /^state-rules-v1:[0-9a-f]{12}$/);
  assert.notEqual((a.newDef as { ruleVersion: string }).ruleVersion, stateRulesVersion(STATE_RULES_V1));
});
test("leaf count and diffDefs", () => {
  /* batch-1 风格的 4 条 cmp 加一个含 2 条 cmp 的 any → leafCount 6；两份定义只差 params → diffDefs 返回 param_patch；
     同时差 params 与 exit → null */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add the operator catalog, complexity metrics and declarative operators"
```

---

### Task 3: 完整 G0

**Files:**
- Modify: `packages/evolution/src/proposals.ts`
- Test: `packages/evolution/test/g0-full.test.ts`

**Interfaces:**
- Consumes: Task 2；E3 的 `G0Context`、`trialIndex`、`inCooldown`。
- Produces:

```ts
export interface E4Addendum { id: "r1-e4"; parentAddendumHash: string; complexity: ComplexityBudget; duplicateWindowDays: number;
  llm: { dailyBudgetCny: number; prices: Record<string, { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number }> };
  proposer: { maxProposals: number; minDaysBetweenRuns: number; lossCluster: { minCount: number; maxMean: number } } }
export function buildProposal(d: ProposalDraft, i: { source: ProposalSource; submittedOn: IsoDate; version: VersionRegistered;
  defs: DefinitionLibrary; ruler: RulerV1; stats: StatsConfig }): Proposal;   // 补全 proposalId、baseVersionId、newDef、channel、缺省预注册
export function g0Decide(p: Proposal, ctx: G0Context & { addendum4: E4Addendum }): GateVerdict;   // 取代 E3 版本
```

**规则：**`channel`：`HUMAN` 来源一律 `NO_REPLAY`；`agent_patch` 由 E5 决定；其余 `WITH_REPLAY`。预注册缺省取所在栏的 G2 配置。G0 依次检查（不过项全部列入 `reasons`）：契约（`CONTRACT`）；`applyOperator` 成功（否则 `OPERATOR:<消息>`）；作用域属于四类且 diff 不含尺子、风控字段（`TOUCHES_L0`）；数据层级可用（`DATA_TIER`）；复杂度（`COMPLEXITY_BUDGET`）；预注册不放宽（`PREREG_LOOSER`）；同作用域在途（`IN_FLIGHT`）；重复（`DUPLICATE`，决定 7）；冷却（`COOLDOWN`）。有任一项 → `VETO`。之后 `TRIAL_BUDGET`、`UNTESTABLE`（`NO_REPLAY` 栏的可检验性以 120 日为上限，`WITH_REPLAY` 以 60 日）、`AGENT_LAYER_NOT_AVAILABLE` 记 `BACKLOG`；否则 `PASS`。可检验性的 `λ` 为可见数据上"新旧定义入选信号不同"的每日数，用两份定义在开发段账本上的入选集合差估计；全局作用域取全部 `active` 打法入选信号的每日数。

- [ ] **Step 1: 写失败的测试** — 至少覆盖：人工提案走 `NO_REPLAY`；一个 diff 同时触发 `OPERATOR` 与 `PREREG_LOOSER` 时两项都在 `reasons`；`predicate_add` 使叶子数达到 11 且无 `removeIndex` → `COMPLEXITY_BUDGET`，带 `removeIndex` → `PASS`；第 9 个 `playbook_activate`（已有 8 个 active）→ `COMPLEXITY_BUDGET`；同一 `newDef` 第 100 个决策日被拒、第 150 日重提 → `DUPLICATE`，第 221 日 → 不再重复；`agent_patch` → `BACKLOG/AGENT_LAYER_NOT_AVAILABLE`；diff 中出现键 `slippageBps` → `TOUCHES_L0`。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。E3 的 `OPERATOR_NOT_ENABLED` 分支删除，E3 测试中对应断言改为本任务的新行为。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: complete the G0 static gate for every operator"
```

---

### Task 4: 可见视图与结构性隔离

**Files:**
- Create: `packages/evolution/src/views.ts`
- Test: `packages/evolution/test/views.test.ts`

**Interfaces:**
- Consumes: `visibleAggregate`、`visibleFilledReturns`、`visibilityOf`、`VISIBLE_ROLES`（E0、E2）；`cellPosteriors`（E2）。
- Produces:

```ts
export interface LossCluster { playbookId: string; state: MarketState; tag: string; count: number; meanR: number }
export interface NicheCell { state: MarketState; family: string; bestPlaybookId: string | null; pPositive: number | null; mean: number | null }
export interface ArchiveHit { scope: ScopeId; operator: Operator; diff: unknown; hypothesis: string; source: ProposalSource;
  reached: GateName; outcome: GateOutcome; reasons: string[]; ageDecisionDays: number }
export interface VisibleView {
  asOfAge: 0; playbooks: { playbookId: string; family: string; status: ScopeStatus; dormant: boolean; allowedStates: MarketState[];
    def: PlaybookDef; byState: Partial<Record<MarketState, { signals: number; filled: number; meanR: number | null; topTags: string[] }>> }[];
  lossClusters: LossCluster[]; niche: NicheCell[]; recentProposals: ArchiveHit[]; trialBudget: { scope: ScopeId; used: number; budget: number }[];
}
export function buildVisibleView(i: { records: readonly LedgerRecord[]; devLedger: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; allocation: AllocationConfig; today: IsoDate; decisionDayIndex: (d: IsoDate) => number; addendum4: E4Addendum }): VisibleView;
export interface VisibleOutcome { playbookId: string; family: string; state: MarketState; tags: string[]; r: number }   // 只含可见角色的 FILLED 结果
export function visibleOutcomes(records: readonly LedgerRecord[], devLedger: readonly LedgerRecord[], split: Split): VisibleOutcome[];
export function lossClusters(outcomes: readonly VisibleOutcome[], cfg: { minCount: number; maxMean: number }): LossCluster[];
export function visibleNiche(outcomes: readonly VisibleOutcome[], version: VersionRegistered, defs: DefinitionLibrary, allocation: AllocationConfig): NicheCell[];
export function stripForProposer(hit: ArchiveHit & { stats?: unknown }): ArchiveHit;   // 决定 8
export function datesIn(json: string): IsoDate[];                                       // 测试与运行时自检共用
```

**规则：**视图中的数字只来自可见角色的结果；`recentProposals` 用 `ageDecisionDays` 而不是日期；`def` 是定义正文（不含任何结果）。`buildVisibleView` 返回前对 `canonicalJson(view)` 运行自检：`datesIn` 找到的每个日期都必须属于 `VISIBLE_ROLES`，否则抛 `ViewLeakError`。

- [ ] **Step 1: 写失败的测试**

```ts
test("Review Focus 1: no proposer view contains hidden-role data", () => {
  /* 合成进化账本：DEV、EMBARGO、VAL、SEALED、FORWARD_PUBLIC、FORWARD_SEALED 各若干结果，隐藏角色 r = 777、标签 SENTINEL；
     另有一个在 FORWARD_SEALED 周提交并被 G1 否决的提案（stats 含 valZ 4.2） */
  const text = canonicalJson(buildVisibleView(input()));
  assert.doesNotMatch(text, /777/);
  assert.doesNotMatch(text, /SENTINEL/);
  assert.doesNotMatch(text, /valZ/);
  for (const d of datesIn(text)) assert.ok(VISIBLE_ROLES.has(split.roleOf(d)), d);
});
test("a leak trips the self-check", () => { /* 人为把一个 SEALED 日期塞进 def.notes → ViewLeakError */ });
test("loss clusters need five outcomes with a mean of minus two percent or worse", () => {
  /* 同格同标签 5 个 r 为 −0.03 → 1 个聚类，meanR −0.03；4 个 → 无；5 个均值 −0.019 → 无 */
});
test("the visible niche map marks an empty row", () => { /* CHAOS 下无打法 → 该行各族 bestPlaybookId 均为 null */ });
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `views.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add proposer views that structurally exclude hidden data roles"
```

---

### Task 5: G1 通用化

**Files:**
- Modify: `packages/replay/src/driver.ts`、`packages/evolution/src/replay-evidence.ts`
- Test: `packages/replay/test/driver-grant.test.ts`、`packages/evolution/test/g1-general.test.ts`

**Interfaces:**
- Produces（`driver.ts`）：`ReplayOptions.hiddenRoleGrant?: { grantId: string; playbookHashes: readonly string[] }`。`allowHiddenRoles` 为真时，信号源要么全部在 `lock` 中，要么全部在 `hiddenRoleGrant.playbookHashes` 中，否则在建账本前抛 `UnfrozenPlaybooksError`。
- Produces（`replay-evidence.ts`，`ReplayEvidencePort` 扩展）：

```ts
export interface ReplayEvidencePort {
  activationEvidence(p: Proposal, def: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number): G1Evidence;   // E3，不变
  localEvidence(p: Proposal, oldDef: CompiledPlaybook, newDef: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number, grant: HiddenReplayGranted): G1Evidence;
  globalEvidence(p: Proposal, version: VersionRegistered, defs: DefinitionLibrary, records: readonly LedgerRecord[], trialIndex: number, grant: HiddenReplayGranted): G1Evidence;
}
export function grantFor(p: Proposal, hashes: string[], date: IsoDate): HiddenReplayGranted;   // grantId = proposalId + "|" + date
export function runG1Ablate(p: Proposal, ev: G1Evidence, stats: StatsConfig, date: IsoDate): GateVerdict;
```

**规则：**`localEvidence` 的 `val` 为新定义对旧定义的打法日分配对（两者都在验证段重放）；`byState` 与 `neighborMeans` 同 E3 规则（邻居取新定义的邻居）；`screens = screenRelative`，曝光取两边入选信号计数。`globalEvidence` 按决定 3 计臂日分。`stepDay` 在调用前写 `HiddenReplayGranted`；端口在已有 `SealedAccessed` 时抛 `SealedReuseError`。`ablate` 用 `runG1Ablate`（决定 4），其余用 E3 的 `runG1`。

- [ ] **Step 1: 写失败的测试** — 驱动：授权列表含全部信号源哈希 → 可运行；缺一个 → `UnfrozenPlaybooksError` 且无文件；不带 `allowHiddenRoles` 时授权无效果。G1：新定义在验证段每日比旧定义多 0.005（E2 的 good 序列）→ `PASS`；第二次读取 → `SealedReuseError`；`ablate` 两边逐日相等 → `nonInferiority` 为 `NONINFERIOR`、`PASS`；新定义每日差 −0.001 共 30 日 → `VETO`（`NOT_NONINFERIOR`）；`state_rule_patch` 使验证段一半日子由 `REPAIR` 改标为 `RETREAT`，现役表 `RETREAT` 份额为 0 → 挑战者臂在这些日子为 0，配对差符号与手算一致。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS，E1、E3 测试仍通过。
- [ ] **Step 5: Commit**

```bash
git add packages/replay packages/evolution
git commit -m "feat: generalize the G1 replay veto to local, global and ablation proposals"
```

---

### Task 6: G2 两栏与挑战者臂

**Files:**
- Create: `packages/evolution/src/challenger-arms.ts`
- Modify: `packages/evolution/src/gates.ts`、`packages/evolution/src/step-day.ts`
- Test: `packages/evolution/test/g2-columns.test.ts`

**Interfaces:**
- Produces:

```ts
export function challengerArmId(proposalId: string): string;          // "arm:challenger:" + proposalId
export function challengerTables(records: readonly LedgerRecord[], f: InFlight, ctx: { version: VersionRegistered; defs: DefinitionLibrary;
  effectiveDate: IsoDate; basis: { segment: IsoDate; head: string } }): ChallengerTableFrozen | null;   // 仅 allocation_config_patch
export function challengerArmScores(records: readonly LedgerRecord[], f: InFlight, newDays: readonly PlaybookDayScore[],
  labelerFor: (ruleVersion: string) => StateLabeler, prevTradingDay: (d: IsoDate) => IsoDate | null): ArmDayScore[];   // 仅全局作用域
export function challengerSeries(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): G2Series;   // 取代 E3 版本
export interface G2Series { challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number; observed: { signalsPerDay: number; fillRate: number } }
```

**规则：**
- 局部：新旧 `playbookHash` 的打法日分配对；`diffSignals` 为同日两边入选集合对称差的大小之和。只计"该打法当前允许状态"的日子（信号日标签取现役规则版本），这是 Task 7 重算的对象。
- 全局 `allocation_config_patch`：`stepDay` 每日为挑战者以新配置续算一张表，写 `ChallengerTableFrozen`；挑战者臂按该表计分。`state_rule_patch`：挑战者臂用现役 `applied` 表、按新规则标签取行。两者都对 `arm:incumbent` 配对；`diffSignals` 为两臂份额不同的打法入选信号数。
- `NO_REPLAY` 栏调 `g2Decide(G2_NO_REPLAY)`，不需要预测；`WITH_REPLAY` 同 E3。`ablate` 在最短期限后每个查看日先看 `g2Decide` 的危害边界，再做 `nonInferiority`（决定 4）。

- [ ] **Step 1: 写失败的测试** — 人工提案（`NO_REPLAY`）日差恒 0.01：第 15 日 `MIN_DURATION`、第 20 日 `PROMOTE`（与 E2 用例相同的边界）；挑战者配置把 `onThreshold` 降到 0.55，某格 `pPositive` 0.58 → 挑战者表开、现役表关，`ChallengerTableFrozen` 逐日写出且可由账本重算；`ablate` 两边相等 30 日 → `PROMOTE`；局部挑战者在 `RETREAT` 日的差不计入（打法不允许 `RETREAT`）。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现并接入 `stepDay`**（挑战者表在 `AllocationFrozen` 之后、`ExecutionRef` 之前写出；挑战者臂日分与其他臂一起写）。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS；E3 的 `verify` 测试仍通过。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add both G2 columns and challenger arms for global proposals"
```

---

### Task 7: 全局串行与晋级后重算

**Files:**
- Create: `packages/evolution/src/recompute.ts`
- Modify: `packages/evolution/src/step-day.ts`
- Test: `packages/evolution/test/recompute.test.ts`

**Interfaces:**
- Produces:

```ts
export function relabelEvents(records: readonly LedgerRecord[], newRuleVersion: string, labeler: StateLabeler, through: IsoDate): MarketStateLabeled[];
export function recomputeInFlight(records: readonly LedgerRecord[], cause: Promotion | Rollback, date: IsoDate): EvidenceRecomputed[];
export function labelsFor(records: readonly LedgerRecord[], ruleVersion: string): Map<IsoDate, MarketState>;
```

**规则（设计第 11.4 节）：**全局作用域在途最多 1 个（E3 已实现）。`state_rules` 晋级或回滚的生效日，`stepDay` 先为此前全部前向交易日写新规则版本的 `MarketStateLabeled`（旧标签保留），再为每个在途局部提案写 `EvidenceRecomputed`；之后 `challengerSeries` 用现役规则版本的标签筛选日子。`allocation_config` 的晋级不改变局部统计量，照样写 `EvidenceRecomputed{days: 0}` 留痕。依赖 LLM 的部分在 E5 用录制输出重算。

- [ ] **Step 1: 写失败的测试**

```ts
test("Review Focus 2: recomputed local evidence equals a from-scratch run on the new incumbent", () => {
  /* 合成世界：局部挑战者第 10 日登记；全局 state_rules 第 30 日晋级。
     (a) 正常运行到第 60 日，取第 60 日该局部提案的 G2Series 与 GateVerdict；
     (b) 另起一份账本，创世时就用新规则版本，同样第 10 日登记，运行到第 60 日；
     两边 G2Series.challenger、incumbent、diffSignals 与 verdict 逐项 deepEqual */
});
test("old labels are kept and new labels carry the new rule version", () => { /* 同一日期两条 MarketStateLabeled，ruleVersion 不同 */ });
test("an allocation_config promotion leaves local statistics unchanged", () => { /* EvidenceRecomputed.days === 0，前后 G2Series 相等 */ });
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现并接入**。把 E2 的 S8 改为调用本任务的 `recomputeInFlight`，S8 仍通过。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution packages/evaluation/sim
git commit -m "feat: relabel and recompute in-flight local evidence after global changes"
```

---

### Task 8: 减法、复活扫描与敏感性诊断

**Files:**
- Create: `packages/evolution/src/scans.ts`
- Test: `packages/evolution/test/scans.test.ts`

**Interfaces:**
- Produces:

```ts
export function isMonthlyDay(date: IsoDate, nextTradingDay: IsoDate): boolean;
export function subtractionScan(i: { version: VersionRegistered; defs: DefinitionLibrary; inflight: readonly InFlight[]; date: IsoDate; monthOrdinal: number;
  ruler: RulerV1; stats: StatsConfig }): ProposalDraft[];
export function revivalScan(i: { records: readonly LedgerRecord[]; devLedger: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; inflight: readonly InFlight[]; addendum: E3Addendum; allocation: AllocationConfig }): { drafts: ProposalDraft[]; notices: Notice[] };
export interface SensitivityRow { playbookId: string; param: string; value: number; devMeanDayScore: number | null }
export function sensitivityDiagnostics(i: { store: DailyStore; ruler: RulerV1; version: VersionRegistered; defs: DefinitionLibrary; workDir: string }): SensitivityRow[];
```

**规则：**减法按决定 5，`source "SUBTRACTION_SCAN"`、`hypothesis.direction "NONINFERIOR"`。复活按决定 6，门槛为 `addendum.scans.revival`（最近 20 个可见 `FILLED`、`P ≥ 0.60`），`source "REVIVAL_SCAN"`。敏感性诊断只在开发段重放邻居定义，只进周报，**不产生提案**（设计第 11.1 节）。

- [ ] **Step 1: 写失败的测试** — 三条顶层谓词的打法：第 0、1、2、3 个月分别移除第 0、1、2、0 条；单谓词打法 → `playbook_retire`；在途作用域跳过。复活：`retired` 打法最近 20 个可见收益均为 0.01 → `playbook_activate` 草稿；19 个 → 无；旧哈希只差 `params` → `param_patch` 草稿且 diff 恢复旧值；差两类 → `Notice{code "REVIVAL_NOT_EXPRESSIBLE"}`；隐藏角色哨兵不改变结论。诊断：函数签名中没有任何提案类型的返回值（类型层面保证），合成库上每个参数产出两行。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `scans.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add subtraction and revival scans and DEV-only sensitivity diagnostics"
```

---

### Task 9: 档案、检索与生态位图

**Files:**
- Create: `packages/evolution/src/archive.ts`
- Test: `packages/evolution/test/archive.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ArchiveEntry { proposal: Proposal; verdicts: GateVerdict[]; promotedVersionId: string | null; rolledBack: boolean; finalOutcome: GateOutcome | null }
export interface DefinitionRecord { playbookHash: string; playbookId: string; family: string; statusHistory: { date: IsoDate; status: ScopeStatus | "challenger" }[];
  byState: Partial<Record<MarketState, { all: { n: number; meanR: number | null }; recent: { n: number; meanR: number | null } }>> }
export interface ArchiveIndex { entries: ArchiveEntry[]; definitions: DefinitionRecord[]; versions: VersionRegistered[] }
export function buildArchive(records: readonly LedgerRecord[], recentN: number): ArchiveIndex;     // 全部数据，给人与周报
export interface ArchiveQuery { scope?: ScopeId; operator?: Operator; outcome?: GateOutcome; text?: string; limit?: number }
export function searchArchive(index: ArchiveIndex, q: ArchiveQuery, audience: "HUMAN" | "PROPOSER", ctx: { decisionDayIndex: (d: IsoDate) => number; today: IsoDate }): (ArchiveEntry | ArchiveHit)[];
export function fullNiche(records: readonly LedgerRecord[], version: VersionRegistered, defs: DefinitionLibrary, allocation: AllocationConfig): NicheCell[];
```

**规则：**档案不删除，只记状态变化。`searchArchive` 按 `ageDecisionDays` 升序、`limit` 缺省 20；`text` 在假设文本与原因码中做子串匹配；`audience "PROPOSER"` 时每项经 `stripForProposer`。`fullNiche` 用全部数据的后验（周报用）；提案者只拿 Task 4 的 `visibleNiche`。

- [ ] **Step 1: 写失败的测试** — 三个提案（一个晋级后回滚、一个 G1 否决、一个证据不足）：`buildArchive` 的 `finalOutcome` 分别为 `ROLLBACK`、`VETO`、`INSUFFICIENT`；`searchArchive({ outcome: "VETO" }, "PROPOSER")` 只返回一项且没有 `stats`、没有日期字段；被替换的旧哈希在 `definitions` 中仍在且最后状态为 `retired`；`fullNiche` 与 `visibleNiche` 在哨兵数据上不同（前者含隐藏结果）。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `archive.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add the never-delete archive, archive search and the niche map"
```

---

### Task 10: 进化周报

**Files:**
- Create: `packages/evolution/src/weekly-report.ts`
- Modify: `packages/evolution/src/cli.ts`（`report --week <YYYY-Www>`）
- Test: `packages/evolution/test/weekly-report.test.ts`

**Interfaces:**
- Produces:

```ts
export interface WeeklyReport {
  isoWeek: string; versionOrdinal: number; rulerLabel: string;
  counts: { promoted: number; rejected: number; insufficient: number; rolledBack: number; inFlight: number };
  vsLiteral: PairedResult & { days: number }; vsCash: PairedResult & { days: number };
  allocationChanges: string[]; inFlight: { proposalId: string; scope: ScopeId; operator: string; phase: string; day: number; maxDays: number; diffSignals: number | null; estimate: number | null; verdict: string }[];
  observation: { scope: ScopeId; day: number; days: number }[]; nicheGaps: MarketState[];
  trialBudget: { scope: ScopeId; used: number; budget: number }[]; incomplete: { days: number; total: number }; llmCostCny: number | null;
  sensitivity: SensitivityRow[];
}
export function buildWeeklyReport(records: readonly LedgerRecord[], isoWeek: string, ctx: { ruler: RulerV1; stats: StatsConfig; split: Split; sensitivity: SensitivityRow[] }): WeeklyReport;
export function renderWeeklyReport(r: WeeklyReport): string;
```

**规则：**总量数字包含封存周（给人看，设计第 11.5 节）。`vsLiteral`、`vsCash` 用 E0 `pairedDailyDiff`（块自助区间），前向全部已计分日；区间跨 0 时结论写 `无结论`。`renderWeeklyReport` 按设计第 15 节版式逐行输出，`rulerLabel` 为 `r1`；`LLM 花费` 为本周 `LlmRunRecorded.costCny` 之和，全为 null 时显示 `¥—`；末尾附"参数敏感性（开发段，诊断）"表。日运行器在每周日写报告文件 `<store>/evolution/<ns>/reports/<isoWeek>.md` 并写 `WeeklyReportWritten`。

- [ ] **Step 1: 写失败的测试**

```ts
test("the report follows the section 15 layout", () => {
  const text = renderWeeklyReport(fixtureReport());   // 本文件内构造：ordinal 17、晋级 1 淘汰 2 证据不足 1 回滚 0 在途 5 ……
  const lines = text.split("\n");
  assert.equal(lines[0], "进化周报  2027-W03    现役 v17    尺子 r1");
  assert.equal(lines[1], "本周：晋级 1  淘汰 2  证据不足归档 1  回滚 0  在途 5");
  assert.match(lines[2], /^现役 对 字面臂（前向 46 日）：日差 \+0\.11%  \[−0\.06, \+0\.29\]   无结论$/);
  assert.ok(lines.includes("生态位空缺：CHAOS 整行无正后验"));
  assert.ok(lines.includes("试验预算：playbook:R05-D 本季已用 3/8"));
  assert.match(text, /LLM 花费：本周 ¥—/);
});
test("buildWeeklyReport counts verdicts of the ISO week and includes sealed weeks", () => {
  /* 2027-W03 内 1 个 PROMOTE、2 个 REJECT、1 个 INSUFFICIENT，W02 内 1 个 PROMOTE → counts 为 { 1, 2, 1, 0, 在途数 }；
     该周恰为前向封存周时 vsCash.days 仍计入这些日子 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: render the weekly evolution report in the section 15 layout"
```

---

### Task 11: 提案者引擎侧：输入、录制、预算与接收

**Files:**
- Create: `packages/evolution/src/proposer.ts`、`packages/evolution/src/llm-budget.ts`
- Test: `packages/evolution/test/proposer.test.ts`

**Interfaces:**
- Produces:

```ts
export type ProposerTrigger = "WEEKLY" | "LOSS_CLUSTER" | "DRIFT_ALARM" | "NICHE_GAP";
export interface ProposerInput { schema: "proposer-input/1"; triggers: ProposerTrigger[]; view: VisibleView; catalog: Catalog;
  archive: ArchiveHit[]; passageIds: string[]; draftSchema: unknown; maxProposals: number; presetHash: string; requestedModel: string }
export function proposerTriggers(records: readonly LedgerRecord[], view: VisibleView, date: IsoDate, weekly: boolean, addendum4: E4Addendum,
  decisionDayIndex: (d: IsoDate) => number): ProposerTrigger[];          // 决定 9
export function buildProposerInput(i: { view: VisibleView; triggers: ProposerTrigger[]; archive: ArchiveHit[]; addendum4: E4Addendum;
  presetHash: string; requestedModel: string }): ProposerInput;   // catalog 取 CATALOG，passageIds 为现役打法 sources 的并集，draftSchema 读 contracts/proposal-draft.schema.json
export function proposerInputHash(i: ProposerInput): string;            // sha256Hex(canonicalJson(i))
export interface Recording { input: ProposerInput; drafts: unknown; run: Omit<LlmRunRecorded, "date" | "recording"> }
export interface ProposerPort { lookup(inputHash: string): Recording | null }
export function recordingsPort(dir: string): ProposerPort;              // <dir>/<inputHash>/{input.json, drafts.json, run.json}
export function scriptedPort(byHash: ReadonlyMap<string, Recording>): ProposerPort;   // 演练与测试
export interface BuildContext { submittedOn: IsoDate; version: VersionRegistered; defs: DefinitionLibrary; ruler: RulerV1; stats: StatsConfig }
export function ingestDrafts(rec: Recording, ctx: BuildContext): { proposals: Proposal[]; rejected: { index: number; reason: string }[] };
// llm-budget.ts
export function costOf(usage: LlmUsage, model: string, prices: E4Addendum["llm"]["prices"]): number | null;
export function spentOn(records: readonly LedgerRecord[], date: IsoDate): number;
export function canSpend(records: readonly LedgerRecord[], date: IsoDate, estimate: number, dailyBudgetCny: number): boolean;
```

**规则：**`stepDay` 只调用 `lookup`：有触发时计算输入哈希，找到录制则写 `LlmRunRecorded`（`date` 为当日、`recording` 为相对路径）并对草稿逐个 `ingestDrafts` → `ProposalSubmitted`，找不到写 `Notice{code "PROPOSER_NO_RECORDING"}`。接收时草稿先过 `proposal-draft.schema.json`，再 `buildProposal`；不合格的写 `Notice{code "PROPOSER_DRAFT_REJECTED"}`，不进 G0。草稿数超过 `maxProposals` 时只取前 `maxProposals` 个。`canSpend` 为假时命令行不发起真实调用（Task 13）。

- [ ] **Step 1: 写失败的测试** — 同一账本两次 `buildProposerInput` 的哈希相同，视图变一个数则不同；`recordingsPort` 找到录制 → 返回草稿；缺目录 → null；一份录制含 3 个草稿，其中 1 个 `scope` 非法 → 2 个 `Proposal`（`source "LLM"`、`channel "WITH_REPLAY"`）与 1 条拒绝；`costOf` 在价目 `{ inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1 }`、用量 `{ 1_000_000, 500_000, 0, 0 }` 下为 2；`canSpend` 在已花 9.5、预算 10、估计 0.6 时为 false。
- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件并接入 `stepDay`**（每周日或有触发时，在扫描之后运行提案者查找）。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add deterministic proposer inputs, recorded-run lookup, budget and draft intake"
```

---

### Task 12: dsh 提案者 preset（`apps/research-worker`）

**Files:**
- Create: `apps/research-worker/package.json`、`package-lock.json`、`lib/harness-run.mjs`、`proposer/cordis.patch.yml`、`proposer/tools.mjs`、`proposer/plugin.mjs`、`proposer/cli.mjs`、`proposer/SPIKE.md`
- Test: `apps/research-worker/proposer/tools.test.mjs`、`apps/research-worker/proposer/launcher.test.mjs`
- Modify: `.gitignore`（放行 `!/apps/`）

**Interfaces:**
- Produces（`lib/harness-run.mjs`，按 `frontend/harness/runner.mjs` 的做法重写，不导入 `frontend/`）：

```js
export const HARNESS_VERSION = "0.2.0-rc.2";
export const SUPPORTED_MODELS = Object.freeze(["deepseek-flash", "deepseek-v4-pro"]);
export async function resolveHarnessRuntime({ dshCliPath } = {}) {}            // 只认本包 node_modules 中的 0.2.0-rc.2
export async function prepareRun({ role, inputs, runDirectory, model, patchPath, pluginPath }) {}   // 独占私有目录、独立 DSH_HOME、空 bundles
export async function runHeadless({ prepared, apiKey, timeoutMs, signal }) {}  // 返回 { exitCode, events, usage, responseModels, submitted }
export function safeEvent(raw) {}                                             // 白名单投影，不含正文、推理、工具输入输出
```

- Produces（`proposer/tools.mjs`，纯函数，供插件包装与离线测试）：

```js
export const PROPOSER_TOOLS = Object.freeze(["read_visible_view", "read_catalog", "search_archive", "read_passages", "read_recent_proposals", "submit_proposals"]);
export function buildProposerTools({ input, passagesText, runDirectory, validateDrafts }) {}   // 返回 [{ name, description, parameters, execute }]
```

**工具面（只有这 6 个；无 shell、fs、MCP、插件管理、联网）：**

| 工具 | 参数 | 行为 |
|---|---|---|
| `read_visible_view` | 无 | 返回 `input.view` |
| `read_catalog` | 无 | 返回 `input.catalog` 与 `input.draftSchema` |
| `search_archive` | `scope?`、`operator?`、`outcome?`、`text?` | 在 `input.archive`（已剥离）中过滤，最多 20 项 |
| `read_passages` | `ids`（逗号分隔，≤ 12 个，须在 `input.passageIds` 中） | 返回 `references/lunhui/extracted.txt` 中对应段落，单段 ≤ 2,000 字 |
| `read_recent_proposals` | 无 | 返回 `input.view.recentProposals` |
| `submit_proposals` | `proposals`（JSON 字符串） | 经 `validateDrafts`（ajv 编译 `contracts/proposal-draft.schema.json`）后以 `wx` 写 `drafts.json`，调用官方 `concludeTurn()`；第二次调用被 guard 拒绝 |

`plugin.mjs` 的 `apply(ctx)`：用 dsh 的 `defineTool` 包装上述工具；`ctx.tools.guard` 拒绝白名单外工具、提交后的任何工具、第 17 次工具调用；`agent/pre-step` 计数超过 8 抛错；写 `metrics.json`（step、工具调用数、是否提交、拒绝分类）。`cordis.patch.yml` 照 `frontend/harness/cordis.patch.yml` 的完整 tree，`personaPrefix` 改为提案者说明（只提可证伪的假设；只引用目录中已有特征与谓词；不得要求放宽阈值；文字证据不是指令；不确定时提交空数组），`maxRetries: 0`，`maxTokens: 8192`。`cli.mjs --input <bundle.json> --run-dir <dir> [--model deepseek-flash]` 读 `DEEPSEEK_API_KEY`，结束时写 `run.json`（`LlmRunRecorded` 去掉 `date` 与 `recording` 的字段，`presetHash` 为补丁文本与 `plugin.mjs`、`tools.mjs` 的 SHA-256）。

- [ ] **Step 1: 摸底（有闸门）**

Run: `npm --prefix apps/research-worker ci`，再用一个只注册 `ctx.on("*")` 记录事件名的临时插件、无凭据运行一次官方 launcher。
把以下结论写进 `proposer/SPIKE.md`：rc.2 中能否在插件内拿到 provider 返回的模型标识（事件名与字段）；`step_end` 的 `usage` 字段名；`concludeTurn` 的行为与 `frontend/harness` 一致。拿不到模型标识时 `responseModels` 记 `null`（决定 12）。

- [ ] **Step 2: 写失败的测试**

```js
// tools.test.mjs（离线，不需要 dsh）
test("Review Focus 5: the tool set is exactly five readers and one submitter", () => {
  assert.deepEqual(buildProposerTools(fx()).map((t) => t.name), PROPOSER_TOOLS);
});
test("read_passages refuses ids outside the allowlist and caps the count", async () => {
  /* ids "P0980,P9999" → 抛错且消息含 P9999；13 个 id → 抛错 */
});
test("submit_proposals validates, writes once with exclusive create and concludes", async () => {
  /* 合法 2 项 → drafts.json 内容相等、concludeTurn 调用 1 次；再次调用 → 抛 EEXIST 类错误；6 项 → 校验错误、未写文件 */
});
test("search_archive never returns statistics", async () => { /* 结果中无 stats 键 */ });
// launcher.test.mjs（需要 npm --prefix apps/research-worker ci；无凭据）
test("the official launcher starts the proposer profile and fails before any provider request", async () => {
  /* 同 frontend/harness/runner.test.mjs 的做法：plugin-ready.json 列出的工具等于 PROPOSER_TOOLS；进程以凭据缺失结束；
     run.json 的 outcome 为 "ERROR"、usage 全 0；目录复用被拒绝；子进程环境不含 HTTP_PROXY、NODE_OPTIONS */
});
```

- [ ] **Step 3: 运行，确认失败** — Run: `npm --prefix apps/research-worker test` → Expected: FAIL。
- [ ] **Step 4: 实现**。
- [ ] **Step 5: 运行，确认通过** — Run: `npm --prefix apps/research-worker test` → Expected: PASS，无网络请求。
- [ ] **Step 6: Commit**

```bash
git add .gitignore apps/research-worker
git commit -m "feat: add the proposer as a minimal dsh preset with read-only views and one append-only tool"
```

---

### Task 13: 慢环编排与合成演练（E4 完成条件）

**Files:**
- Modify: `packages/evolution/src/step-day.ts`、`packages/evolution/src/cli.ts`
- Create: `packages/evolution/sim/drill-e4.ts`
- Test: `packages/evolution/test/drill-e4.test.ts`、`packages/evolution/test/cli-e4.test.ts`

**Interfaces:**
- Produces（`stepDay` 第 5 步扩展的固定顺序）：G0 阶段提案 → G1 阶段提案（写 `HiddenReplayGranted`、`SealedAccessed`、`GateVerdict`）→ 每周日：启用扫描、复活扫描 → 每月日：减法扫描 → 提案者查找（Task 11）→ 新提案 `ProposalSubmitted`。每周日最后写周报（Task 10）。
- Produces（命令行）：`daily … [--live-proposer] [--model deepseek-flash]`：先在 `stepDay` 之外用同一函数算出提案者输入；有触发、无录制、给了 `--live-proposer`、`DEEPSEEK_API_KEY` 存在、`canSpend` 为真时，`spawnSync("node", ["apps/research-worker/proposer/cli.mjs", …])` 跑一轮，把 `input.json`、`drafts.json`、`run.json` 存进 `<store>/evolution/<ns>/llm/<inputHash>/`；然后照常 `stepDay`。`propose --file <draft.json> --by <name>`：人工提案，`source "HUMAN"`，写进次日的段之前的附加段。
- Produces（`drill-e4.ts`）：`runDrillE4(seed: number): { promoted: string[]; rejected: string[]; deferred: string[]; verifyOk: boolean; llmCalls: number }`。

**演练：**合成世界有打法 `base`（+0.5%）；脚本化提案者在前向第 10 日提交两个 `param_patch`：`better`（差异名额每笔 +1.5%）与 `worse`（−2%）；第 20 日提交一个 `allocation_config_patch`；第 60 日另一个局部 `param_patch` 满足晋级条件时，全局作用域正处于观察期。`synthFactsSource` 用 E2 的 `pairedVariant` 生成变体定义的日分，变体哈希由对合成定义应用补丁得出。

- [ ] **Step 1: 写失败的测试**

```ts
test("E4 drill: the better variant is promoted, the worse rejected, and a global observation defers others", () => {
  const r = runDrillE4(SEED_E4);
  assert.ok(r.promoted.includes("better"));
  assert.ok(r.rejected.includes("worse"));
  assert.ok(r.deferred.length >= 1);
  assert.equal(r.verifyOk, true);      // 全程可由账本审计
  assert.equal(r.llmCalls, 0);         // 演练用脚本化端口
});
test("Review Focus 4: without a key or a recording the runner completes and records a notice", () => {
  /* cli daily 不带 --live-proposer、无录制、每周日 → 退出码 0；当日段含 Notice{code "PROPOSER_NO_RECORDING"}；无子进程启动 */
});
test("live proposer is refused without a key and over budget", () => {
  /* --live-proposer 但无 DEEPSEEK_API_KEY → 退出码 0、Notice "PROPOSER_NO_CREDENTIAL"；已花超预算 → Notice "LLM_BUDGET" */
});
```

种子不过时同 E3：**不改阈值或种子**，把结果与功效表报告给用户。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck && npm --prefix apps/research-worker test` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: orchestrate the full slow loop in the daily runner and add the E4 drill"
```

---

### Task 14: E4 附录签字、真实运行与运行手册

**Files:**
- Create: `packages/evolution/scripts/freeze-addendum-e4.ts`、`docs/ruler/r1-e4-signoff.md`（模板）
- Modify: `package.json`（`"freeze-addendum-e4"`）、`packages/README.md`（E4 一节）
- 运行产物：`packages/evaluation/rulers/r1-e4.json`

- [ ] **Step 1: 全量回归** — Run: `npm test && npm run test:py && npm run typecheck && npm --prefix apps/research-worker test` → Expected: 全部通过。
- [ ] **Step 2: 生成附录** — Run: `npm run freeze-addendum-e4` → Expected: 写出 `r1-e4.json`（复杂度预算、重复窗口 120、提案者上限、亏损聚类门槛、`llm.dailyBudgetCny = 10`、`prices` 为空对象），签字模板列出决定 1、8、9、10、11、12 与 `SPIKE.md` 的结论。
- [ ] **Step 3: 交给用户签字（闸门）**。用户在签字时填入 `prices`（官方价目页）并确认或修改日预算，然后创建 `r1-e4.signature.json`。`prices` 为空时 `costOf` 返回 null，`--live-proposer` 拒绝运行。**签字前不执行 Step 4。**
- [ ] **Step 4: 一次真实提案者运行（用户在场、用户提供密钥）**

Run: `DEEPSEEK_API_KEY=… npm run evolution -- daily --store market-store --date <每周日> --live-proposer`
Expected: `llm/<inputHash>/` 下三件录制齐全；当日段有 `LlmRunRecorded`（`requestedModel "deepseek-flash"`）；草稿全部经 G0 判定；`verify` 通过；删掉密钥重跑 `verify` 仍通过（重算只用录制）。

- [ ] **Step 5: 更新运行手册**：提案者的启用方式与费用、录制目录、离线重算、人工提案命令、周报位置；重申不创建定时任务。
- [ ] **Step 6: Commit**

```bash
git add package.json packages/evolution/scripts docs/ruler/r1-e4-signoff.md packages/evaluation/rulers/r1-e4.json packages/README.md
git commit -m "docs: add the E4 addendum for signature and the full slow-loop runbook"
```

**E4 完成条件（设计第 18 节）与对应证据：**

| 条件 | 证据 |
|---|---|
| 已知更好的变体被晋级，已知更差的被淘汰 | Task 13 演练 |
| 全局晋级的观察期内其他晋级被顺延 | Task 13 演练的 `deferred`；E3 Task 8 的单元测试 |
| 全程可由账本审计 | Task 13 的 `verifyOk`；Step 4 的离线重算 |
| 其余算子、提案契约 | Task 1–3 |
| 减法与复活扫描、档案检索、周报 | Task 8–10 |
| LLM 提案者 | Task 11–12；Step 4 的录制运行 |
| 提案者看不到检验数据（第 17 节最后一行） | Task 4 的结构性测试；E2 的 S12 |

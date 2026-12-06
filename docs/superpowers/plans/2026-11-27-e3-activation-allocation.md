# E3 启用闸门与快环 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 E2 的纯统计判定接到真实账本上：策略版本库（每个作用域保留"上一份定义"）、`playbook_activate` 的 G0–G2 闸门、观察期与按作用域回滚、每周启用扫描、配比层（每日 `AllocationFrozen`）、静态配比臂、第 13.2 节全部监控与自动动作，以及一个由用户手动运行的前向影子日运行器：每个交易日采集之后，结算、计分、跑监控、推进闸门、冻结次日配比。

**Architecture:** 新增 `packages/evolution`，依赖方向扩展为 `data ← features ← playbooks ← replay ← evolution`，并依赖 `ledger`、`evaluation`。核心是纯函数 `stepDay(prior, facts, config, ports) → LedgerEvent[]`：输入是此前全部账本记录与当日"事实"（信号、结果、打法日分、状态标签），输出是当日要追加的事件。事实有两个来源：真实日线库（`storeFactsSource`，复用 E0/E1 的发信号、结算、日分函数）和 E2 的合成世界（`synthFactsSource`，供演练）。进化账本是按交易日分段的哈希链 JSONL：每段一个文件、整段原子提交、段间哈希相连；一切统计都由 `verifyEvolution` 从头重放 `stepDay` 逐字节核对。没有模拟盘内核（M3）：全部在影子里运行，预算份额经 `ExecutionPort` 交出，影子端口不执行任何东西。

**Tech Stack:** 同 E0：Node ≥ 22.18（原生类型擦除）、`node:test`、ajv 8、TypeScript 5（仅类型检查）。不新增依赖。

**Spec:** `docs/superpowers/specs/2026-11-26-self-evolution-design.md`。本计划实现其第 18 节的 E3，依据主要是第 7.2–7.3、9、10、11.1–11.6、12、13、15 节与附录 C。

**不在本计划内：** 除 `playbook_activate` 以外的算子、LLM 提案者、减法与复活扫描、档案检索、周报（E4）；代理层与规则臂（E5）；模拟盘内核 M3 本身与任何下单；任何定时任务。

**执行位置：** E1、E2 全部完成（含 `batch-1.lock.json` 与用户签字的 `r1.signature.json`）后，在同一 worktree（基于 `codex/lunhui-agent-design`）继续。主工作区里用户未提交的 `frontend/` 改动不要碰。

## Global Constraints

- 沿用 E0–E2 的全部约束：Node ≥ 22.18、只写可擦除语法、导入带 `.ts` 扩展名、`import type`；运行时依赖只有 `ajv@8`；价格整数分；日期为上海交易日 `YYYY-MM-DD`；账本事件不含墙钟时间，同一输入逐字节相同；随机过程只用 `mulberry32`；不创建定时任务。
- 统计判定只调用 E2 的函数（`g1Decide`、`g2Decide`、`observationDecide`、`screenAbsolute`、`runMonitor`、`rollbackAlarm`、`incompleteAlarm`、`divergenceAlarm`、`nonInferiority`、`cellPosteriors`、`nextAllocation`），不得另写统计。
- 判定参数只来自 `loadSignedRuler(…, "r1")` 与本计划的 E3 附录；真实运行拒绝未签字的尺子。测试使用 `buildR1Candidate(STATS_R1_INITIAL)` 构造的候选。
- 任何晋级、回滚、配比变化的 `effectiveDate` 都是 `store.nextTradingDay(当日)`，即次日开盘前生效；盘中不换版本。
- 提案与扫描只能读可见角色（`VISIBLE_ROLES`）的数据；监控、配比层、日分使用全部数据（设计第 11.5 节）。
- 账本只追加：已提交的段不改写；同一交易日重复运行日运行器不写任何文件。
- 影子环境 `env = "shadow"`；不产生 `paper` 事件。

## 本计划替设计做的决定

以下决定都可以被用户推翻。带"签字"的项属于 L0，随 Task 14 的 E3 附录由用户签字。

1. **进化账本按交易日分段**：`market-store/evolution/<namespace>/segments/<date>.jsonl`，段内用 E0 哈希链，首记录的 `prevHash` 为上一段末记录的 `hash`，`seq` 跨段连续。
2. **核心是纯函数 `stepDay`**，日运行器只负责取事实与写段；可重算核对等于从创世段起逐日重放 `stepDay` 并逐字节比较。
3. **`dormant` 是派生状态**：作用域定义只有 `shadow`、`active`、`retired`；`active` 且在全部状态下配比为关的打法报告为 `dormant`（设计第 7.2 节"配比层在所有状态下都已关闭"）。
4. **静态配比臂**：打法 `p` 在状态 `s` 的静态份额取 `p` 启用生效日那张冻结表中的自适应份额，此后不变（设计第 13.1 节"启用时刻的值"）。因日变动上限，该值最多 10%。若用户希望静态臂改为启用时等分，只改 `staticShares` 一处。
5. **启用的 G1** 用验证段的打法日分对 0；`sealed` 为历史封存段，以及提案登记前已有不少于 5 个决策日的前向封存周；保守成本为 `conservative` 档重放；相邻参数为每个参数整数 ±1、非整数 ×0.9 / ×1.1；`byState` 按信号日状态分组。
6. **启用的 G2** 走"有可信回放"左栏；差异信号数等于登记后该打法入选的信号数（对手为不启用）；观察期的"上一份定义"日分恒为 0。
7. **违规数**在影子里取"`INVALID_EXIT` 拒绝数"；接入 M3 后由 `ExecutionPort.violations` 叠加风控违规。
8. **每周任务**（启用扫描）在 ISO 周内最后一个交易日运行（`nextTradingDay(D)` 落在下一 ISO 周）。
9. **自适应对静态的恢复**：切到静态之后，用切换以来的日子做 `nonInferiority(static, adaptive)`，`NONINFERIOR` 即自动切回。
10. **现役对现金触发**：产生 `reason: "MONITOR"` 的新版本，所有 `active` 作用域改为 `shadow`；被替换的定义记为各作用域的上一份定义。
11. **试验预算超限与可检验性不足记 `BACKLOG`**（不占影子名额，可在下季度或有新依据后重提）。
12. **签字**：启用与复活扫描门槛（附录 C：30 个 `FILLED` 且 `P ≥ 0.60`；最近 20 个且 `P ≥ 0.60`）不在 E2 的 `r1` 里，连同 `riskPolicyVersion = "risk-paper-v0"`（日损 1%、回撤 5%、总敞口 30%）写入 `r1-e3` 附录。
13. **配比层的回放先验**取 E1 开发段账本中同一 `playbookHash`、同一状态的 `FILLED` 收益（只有 `DEV`），按 `{ mean, n }` 交给 `cellPosteriors`，由其封顶为 20 个伪信号。

## Review Focus

1. 回滚只恢复该作用域；其他作用域在此之后的晋级不受影响；回滚后的臂日分与"从未晋级"逐日 `===` 相等。测试在 Task 2、Task 13。
2. 全局作用域观察期内，局部 `PROMOTE` 被记为 `DEFERRED`，观察期结束后的下一个查看日再判。测试在 Task 8。
3. 配比表逐日冻结；从账本重放 `stepDay` 得到的段与已写的段逐字节相同；篡改一份配比表即核对失败。测试在 Task 12。
4. 数据不完整率超限时所有闸门判定为 `PAUSED`、不晋级不淘汰，比例回落后自动恢复。测试在 Task 9。
5. 扫描与 G1 预测只用可见数据；隐藏角色的哨兵收益不改变扫描结论；同一提案第二次读取封存数据抛错。测试在 Task 7、Task 10。

---

## 文件结构

| 路径 | 职责 |
|---|---|
| `package.json` | 子路径导入 `#evolution/*`；脚本 `evolution` |
| `packages/ledger/src/types.ts`、`contracts/ledger-event.schema.json`、`contracts/proposal.schema.json` | E3 事件与提案契约 |
| `packages/ledger/src/ledger.ts` | `LedgerWriter.create` 的续链选项；`readSegments` |
| `packages/evolution/src/config.ts` | `EvolutionConfig`、`E3Addendum`、签字加载 |
| `packages/evolution/src/versions.ts` | 策略版本库：创世、晋级、回滚、折叠 |
| `packages/evolution/src/definitions.ts` | 内容寻址定义库；按哈希编译打法 |
| `packages/evolution/src/facts.ts` | `DayFacts`、待结算簿、`storeFactsSource` |
| `packages/evolution/src/allocation-layer.ts` | 配比证据、三张配比表、臂日分 |
| `packages/evolution/src/proposals.ts`、`trials.ts` | 提案标识、G0、试验计数、冷却 |
| `packages/evolution/src/replay-evidence.ts` | `ReplayEvidencePort` 与日线库实现（G1 输入） |
| `packages/evolution/src/gates.ts` | 在途提案状态机：G1、G2、观察期、晋级、回滚、并发 |
| `packages/evolution/src/monitor-wiring.ts` | 第 13.2 节八个监控、自动动作、急停 |
| `packages/evolution/src/activation-scan.ts` | 每周启用扫描 |
| `packages/evolution/src/execution-port.ts` | 预算交付接口；影子端口；M3 接入约定 |
| `packages/evolution/src/step-day.ts`、`verify.ts`、`cli.ts` | 日步进、可重算核对、命令行 |
| `packages/evolution/sim/synth-facts.ts`、`drill-e3.ts` | 合成事实源与 E3 演练 |
| `packages/evaluation/src/visible-aggregate.ts` | 修改：新增 `visibleFilledReturns` |
| `packages/evaluation/sim/scenarios-struct.ts` | 修改：S7、S8 改用真实版本库；删除 `stub-versioning.ts` |
| `packages/evaluation/rulers/r1-e3.json`、`docs/ruler/r1-e3-signoff.md` | E3 附录与签字材料 |

---

### Task 1: 接线、E3 账本事件与分段账本

**Files:**
- Modify: `package.json`、`packages/ledger/src/types.ts`、`packages/ledger/src/ledger.ts`、`contracts/ledger-event.schema.json`
- Create: `contracts/proposal.schema.json`
- Test: `packages/ledger/test/ledger-e3.test.ts`

**Interfaces:**
- Consumes: E0 `LedgerWriter`、`readLedger`、`GENESIS_HASH`；E1 `ArmShareRow`、`ArmKind`、`PlaybookRegistered`。
- Produces（`#ledger/types.ts` 新增）：

```ts
export type ScopeId = string;   // "playbook:<id>" | "state_rules" | "allocation_config" | "agent"
export type ScopeStatus = "shadow" | "active" | "retired";
export type ScopeDef =
  | { kind: "playbook"; playbookId: string; playbookHash: string; status: ScopeStatus }
  | { kind: "state_rules"; ruleVersion: string }
  | { kind: "allocation_config"; configHash: string }
  | { kind: "agent"; configHash: string | null };          // null = 代理层关闭；E5 之前恒为 null
export interface VersionRegistered {
  versionId: string; ordinal: number; parentId: string | null; scopes: Record<ScopeId, ScopeDef>;
  previous: Record<ScopeId, ScopeDef | null>; changed: ScopeId[];
  reason: "GENESIS" | "PROMOTION" | "ROLLBACK" | "MONITOR"; proposalId: string | null;
  rulerHash: string; riskPolicyVersion: string; effectiveDate: IsoDate;
}
export interface DefinitionStored { defHash: string; kind: "playbook" | "state_rules" | "allocation_config" | "agent"; body: unknown }
export type Operator = "param_patch" | "predicate_add" | "predicate_remove" | "allowed_states_patch" | "exit_policy_patch"
  | "playbook_activate" | "playbook_retire" | "state_rule_patch" | "allocation_config_patch" | "agent_patch" | "ablate";
export type ProposalSource = "LLM" | "ACTIVATION_SCAN" | "SUBTRACTION_SCAN" | "REVIVAL_SCAN" | "HUMAN";
export interface Preregistration { minDays: number; minDiffSignals: number; maxDays: number }
export interface Proposal {
  proposalId: string; scope: ScopeId; operator: Operator; diff: unknown;
  hypothesis: { text: string; direction: "UP" | "NONINFERIOR"; magnitude: number | null; states: MarketState[] };
  basis: { ledgerRefs: string[]; tags: string[]; passages: string[] };
  preregistration: Preregistration; source: ProposalSource; submittedOn: IsoDate;
  baseVersionId: string; newDef: ScopeDef; channel: "WITH_REPLAY" | "NO_REPLAY";
}
export type GateName = "G0" | "G1" | "G2" | "OBSERVATION";
export type GateOutcome = "PASS" | "VETO" | "BACKLOG" | "PROMOTE" | "REJECT" | "CONTINUE" | "INSUFFICIENT"
  | "PAUSED" | "DEFERRED" | "ROLLBACK" | "PASSED";
export interface GateVerdict { proposalId: string; gate: GateName; date: IsoDate; outcome: GateOutcome; reasons: string[];
  stats: Record<string, number | null>; alphaUsed: number | null; trialIndex: number | null; prediction: Prediction | null }
export interface Promotion { proposalId: string; scope: ScopeId; fromVersionId: string; toVersionId: string; effectiveDate: IsoDate }
export interface Rollback { scope: ScopeId; fromVersionId: string; toVersionId: string; effectiveDate: IsoDate; cause: "OBSERVATION" | "MONITOR"; proposalId: string | null }
export type MonitorId = "OBSERVATION" | "AGENT_VS_RULE" | "ADAPTIVE_VS_STATIC" | "INCUMBENT_VS_CASH" | "ROLLBACK_COUNT"
  | "DIVERGENCE" | "PAPER_RISK_GATE" | "INCOMPLETE_RATE";
export interface MonitorChecked { monitor: MonitorId; date: IsoDate; status: "UNARMED" | "ARMED" | "TRIGGERED" | "NOT_APPLICABLE" | "RECOVERED";
  armedDays: number; stat: { n: number; mean: number; z: number } | null; action: string | null }
export type FreezeKind = "SLOW_LOOP" | "ALLOCATION" | "PROMOTIONS" | "GATES";
export interface EvolutionFrozen { kind: FreezeKind; on: boolean; cause: MonitorId | "MANUAL"; by: string | null; date: IsoDate }
export interface AllocationFrozen { effectiveDate: IsoDate; versionId: string; mode: "ADAPTIVE" | "STATIC" | "FROZEN";
  adaptive: AllocationState; static: AllocationState; applied: AllocationState; configHash: string; basis: { segment: IsoDate; head: string } }
export interface SealedAccessed { proposalId: string; scope: ScopeId; roles: ("SEALED" | "FORWARD_SEALED")[]; ranges: [IsoDate, IsoDate][]; date: IsoDate }
export interface SegmentStarted { date: IsoDate; rulerHash: string; addendumHash: string; datasetHash: string; stateRuleVersion: string; env: Env }
export interface ExecutionRef { date: IsoDate; port: "SHADOW" | "PAPER"; receipt: string; instructionHash: string }
export interface Notice { date: IsoDate; level: "INFO" | "WARN"; code: string; text: string }
// ArmKind 增加 "INCUMBENT" | "ADAPTIVE" | "STATIC"；LedgerEvent 联合新增上述 13 个事件（ProposalSubmitted 的载荷为 { proposal: Proposal }）
```

`Prediction`、`AllocationState` 从 `#evaluation/decide.ts`、`#evaluation/allocation.ts` 以 `import type` 引入（`ledger ← evaluation` 只有类型方向的引用，`npm run typecheck` 允许，运行时无导入）。

- Produces（`ledger.ts`）：`LedgerWriter.create(path, opts?: { prevHash: string; firstSeq: number })`；`readSegments(dir: string): { records: LedgerRecord[]; segments: { date: IsoDate; path: string; head: string }[] }`（按文件名日期升序，校验段内链与段间 `prevHash`、`seq` 连续，断链抛 `LedgerIntegrityError`，消息含文件名）；`segmentPath(dir: string, date: IsoDate): string`。
- Produces（`package.json`）：`imports` 增加 `"#evolution/*": "./packages/evolution/src/*"`；`scripts` 增加 `"evolution": "node packages/evolution/src/cli.ts"`。

- [ ] **Step 1: 写失败的测试**

```ts
test("segments chain across files and read back as one ledger", () => {
  const dir = tmpDir();
  const w1 = LedgerWriter.create(segmentPath(dir, "2026-12-01"));
  const a = w1.append({ type: "Notice", payload: { date: "2026-12-01", level: "INFO", code: "X", text: "t" } }); w1.commit();
  const w2 = LedgerWriter.create(segmentPath(dir, "2026-12-02"), { prevHash: a.hash, firstSeq: 2 });
  const b = w2.append({ type: "Notice", payload: { date: "2026-12-02", level: "INFO", code: "Y", text: "t" } }); w2.commit();
  const r = readSegments(dir);
  assert.deepEqual(r.records, [a, b]);
  assert.deepEqual(r.segments.map((s) => s.date), ["2026-12-01", "2026-12-02"]);
  assert.equal(b.prevHash, a.hash);
});
test("a broken link between segments names the file", () => {
  /* 第二段用 GENESIS_HASH 起链 → readSegments 抛 LedgerIntegrityError，消息含 "2026-12-02.jsonl" */
});
test("E3 payloads validate and bad ones are rejected", () => {
  /* 每种新事件各 append 一个合法样例；ScopeDef.status "dormant"、AllocationFrozen.mode "MANUAL"、
     Proposal.operator "rewrite"、MonitorChecked.monitor "OTHER" 各自抛 LedgerValidationError */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL，`segmentPath` 未定义。
- [ ] **Step 3: 实现**。`proposal.schema.json` 描述 `Proposal`，`diff` 为任意对象（按算子的细化校验在 Task 6 与 E4）；`ledger-event.schema.json` 以 `$ref` 引用它；`AllocationState` 的 `on` 与 `shares` 用 `patternProperties`，份额取 `[0, 1]`。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS，E0–E2 测试仍通过。
- [ ] **Step 5: Commit**

```bash
git add package.json packages/ledger contracts
git commit -m "feat: add evolution ledger events, the proposal contract and segmented ledgers"
```

---

### Task 2: 策略版本库

**Files:**
- Create: `packages/evolution/src/versions.ts`、`packages/evolution/src/definitions.ts`
- Modify: `packages/evaluation/sim/scenarios-struct.ts`（S7、S8 改用本任务的版本库）
- Delete: `packages/evaluation/sim/stub-versioning.ts`
- Test: `packages/evolution/test/versions.test.ts`

**Interfaces:**
- Consumes: Task 1 类型；`canonicalJson`、`sha256Hex`；`compilePlaybook`、`playbookHash`（E1）；`stateRulesVersion`（E1）。
- Produces:

```ts
export const LOCAL_PREFIX = "playbook:";
export function isGlobalScope(scope: ScopeId): boolean;            // state_rules | allocation_config | agent
export function versionIdOf(v: Omit<VersionRegistered, "versionId">): string;   // sha256Hex(canonicalJson(v)).slice(0, 16)
export function genesisVersion(i: { scopes: Record<ScopeId, ScopeDef>; rulerHash: string; riskPolicyVersion: string; effectiveDate: IsoDate }): VersionRegistered;
export function promoteScope(cur: VersionRegistered, scope: ScopeId, def: ScopeDef, i: { proposalId: string; effectiveDate: IsoDate }): VersionRegistered;
export function rollbackScope(cur: VersionRegistered, scope: ScopeId, i: { effectiveDate: IsoDate; proposalId: string | null }): VersionRegistered;
export function monitorVersion(cur: VersionRegistered, changes: Record<ScopeId, ScopeDef>, effectiveDate: IsoDate): VersionRegistered;
export class VersionError extends Error {}
export interface VersionIndex { versions: readonly VersionRegistered[]; at(date: IsoDate): VersionRegistered; current(): VersionRegistered; ordinalOf(versionId: string): number }
export function foldVersions(records: readonly LedgerRecord[]): VersionIndex;   // at(date) 取 effectiveDate ≤ date 的最后一个
// definitions.ts
export function defHashOf(kind: DefinitionStored["kind"], body: unknown): string;   // 打法用 E1 playbookHash，其余 sha256Hex(canonicalJson(body))
export interface DefinitionLibrary { playbook(hash: string): CompiledPlaybook; stateRules(version: string): StateRules; allocationConfig(hash: string): AllocationConfig; has(hash: string): boolean }
export function foldDefinitions(records: readonly LedgerRecord[]): DefinitionLibrary;   // 缺定义抛 VersionError
```

**规则：**`promoteScope` 把 `previous[scope]` 设为被替换的定义，其他作用域的 `previous` 原样带上，`ordinal = cur.ordinal + 1`，`parentId = cur.versionId`，`changed = [scope]`。`rollbackScope` 要求 `previous[scope]` 非空，否则抛 `VersionError("no previous definition")`；新版本的该作用域取回上一份定义，`previous[scope]` 设为被撤下的定义，`reason "ROLLBACK"`。`monitorVersion` 一次改多个作用域，`reason "MONITOR"`。`effectiveDate` 必须严格晚于 `cur.effectiveDate`，否则抛 `VersionError`。`rulerHash` 与 `riskPolicyVersion` 从 `cur` 继承，晋级不改变它们（L0 只能由人改）。

- [ ] **Step 1: 写失败的测试**

```ts
const pb = (id: string, h: string, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: h, status });
const g = genesisVersion({ scopes: { "playbook:A": pb("A", "a0", "shadow"), "playbook:B": pb("B", "b0", "shadow"),
  state_rules: { kind: "state_rules", ruleVersion: "state-rules-v1:abc" }, allocation_config: { kind: "allocation_config", configHash: "c0" },
  agent: { kind: "agent", configHash: null } }, rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-12-01" });
test("promotion keeps the replaced definition as the scope's previous definition", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  assert.deepEqual(v1.previous["playbook:A"], pb("A", "a0", "shadow"));
  assert.equal(v1.previous["playbook:B"], null);
  assert.deepEqual([v1.ordinal, v1.parentId, v1.changed, v1.rulerHash], [1, g.versionId, ["playbook:A"], "r"]);
});
test("Review Focus 1: rolling back one scope leaves later promotions of other scopes intact", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  const v2 = promoteScope(v1, "playbook:B", pb("B", "b0", "active"), { proposalId: "p2", effectiveDate: "2026-12-04" });
  const v3 = rollbackScope(v2, "playbook:A", { effectiveDate: "2026-12-05", proposalId: "p1" });
  assert.deepEqual(v3.scopes["playbook:A"], pb("A", "a0", "shadow"));
  assert.deepEqual(v3.scopes["playbook:B"], pb("B", "b0", "active"));
  assert.deepEqual(v3.previous["playbook:A"], pb("A", "a0", "active"));
  assert.throws(() => rollbackScope(g, "playbook:A", { effectiveDate: "2026-12-02", proposalId: null }), /no previous definition/);
});
test("effective dates must move forward and at(date) picks the version in force", () => {
  /* promoteScope(g, …, effectiveDate "2026-12-01") 抛 VersionError；写入 g、v1 两条 VersionRegistered 后
     foldVersions(...).at("2026-12-02").versionId === g.versionId，at("2026-12-03") === v1.versionId */
});
test("versionId is a content hash", () => { /* 同一输入两次 genesisVersion 的 versionId 相同；effectiveDate 不同则不同 */ });
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**；把 `scenarios-struct.ts` 的 S7、S8 改为用 `genesisVersion`、`promoteScope`、`rollbackScope` 与 `foldVersions`，删除桩文件与其导入。`sim/` 视同脚本，可以导入 `#evolution/*`。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS；E2 的 S7、S8 仍通过；`grep -r stub-versioning packages` 无输出。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution packages/evaluation/sim
git commit -m "feat: add the strategy version registry with per-scope previous definitions"
```

---

### Task 3: 配置、签字尺子与 E3 附录

**Files:**
- Create: `packages/evolution/src/config.ts`
- Test: `packages/evolution/test/config.test.ts`

**Interfaces:**
- Consumes: `RulerV1`、`loadSignedRuler`、`rulerV1Hash`、`UnsignedRulerError`、`buildR1Candidate`、`STATS_R1_INITIAL`（E2）；`AllocationConfig`、`ALLOCATION_CONFIG_INITIAL`（E2）；`loadCalibratedOrInitial`（E2）。
- Produces:

```ts
export const RISK_POLICY_PAPER_V0 = { id: "risk-paper-v0", dailyLossGate: 0.01, drawdownGate: 0.05, grossExposureCap: 0.30 } as const;
export interface E3Addendum {
  id: "r1-e3"; parentRulerHash: string; riskPolicyVersion: string;
  scans: { activation: { minFilled: number; pMin: number }; revival: { lastN: number; pMin: number } };
  forwardSealedMinDays: number; minPriorDaysForObservation: number;
}
export function e3AddendumInitial(parentRulerHash: string): E3Addendum;   // risk-paper-v0；{30, 0.60}；{20, 0.60}；5；20
export function addendumHash(a: E3Addendum): string;
export interface EvolutionConfig { ruler: RulerV1; rulerHash: string; addendum: E3Addendum; addendumHash: string;
  allocation: AllocationConfig; profile: SlippageProfile; namespace: string; storeDir: string }
export function loadEvolutionConfig(i: { rulersDir: string; storeDir: string; namespace: string }): EvolutionConfig;
export function testEvolutionConfig(over?: Partial<EvolutionConfig>): EvolutionConfig;   // 仅测试：未签字候选
export class UnsignedAddendumError extends Error {}
```

**规则：**`loadEvolutionConfig` 依次要求：`loadSignedRuler(rulersDir, "r1")` 成功；`<rulersDir>/r1-e3.json` 与 `r1-e3.signature.json` 存在，签字中的 `addendumHash` 与重算一致、`parentRulerHash` 等于 `rulerV1Hash(r1)`；`allocation` 取 `loadCalibratedOrInitial().allocation`，且 `calibrated` 必须为真。任一不满足抛 `UnsignedRulerError` 或 `UnsignedAddendumError`。`profile` 固定 `"base"`（三档滑点重复检验在 G1 内部完成）。

- [ ] **Step 1: 写失败的测试**

```ts
test("the addendum pins appendix C scan thresholds and the paper risk policy", () => {
  const a = e3AddendumInitial("h");
  assert.deepEqual(a.scans, { activation: { minFilled: 30, pMin: 0.6 }, revival: { lastN: 20, pMin: 0.6 } });
  assert.equal(a.riskPolicyVersion, "risk-paper-v0");
  assert.notEqual(addendumHash(a), addendumHash({ ...a, forwardSealedMinDays: 6 }));
});
test("a real config refuses an unsigned ruler or addendum", () => {
  /* 临时目录只有 r1.json → UnsignedRulerError；补上正确 r1 签字但无 r1-e3.signature.json → UnsignedAddendumError；
     签字的 parentRulerHash 改一位 → UnsignedAddendumError；全部正确 → 返回的 rulerHash === rulerV1Hash(r1) */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `config.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: load the signed ruler and the E3 addendum as the only source of thresholds"
```

---

### Task 4: 日事实：增量发信号、结算与日分

**Files:**
- Create: `packages/evolution/src/facts.ts`
- Test: `packages/evolution/test/facts.test.ts`

**Interfaces:**
- Consumes: `asOf`、`isEntryEligible`（E0）；`settleSignal`、`baselineReturn`、`strongPortfolio`（E0）；`playbookDayScore`（E0）；`StateLabeler`（E1）；`toSignalSource`（E1）；`DefinitionLibrary`（Task 2）。
- Produces:

```ts
export interface PendingBook { signals: readonly Signal[]; outcomes: ReadonlyMap<string, Outcome>; scoredDays: ReadonlySet<string> }   // 键 `${playbookHash}|${decisionDate}`
export function foldPending(records: readonly LedgerRecord[]): PendingBook;
export interface DayFacts {
  date: IsoDate; label: StateLabel; signals: Signal[]; rejected: SignalRejected[];
  outcomes: Outcome[];                 // 当日新成为终态的结果
  playbookDays: PlaybookDayScore[];    // 当日新成为 SCORED 或 INCOMPLETE 的打法日分
  referenceDays: ArmDayScore[];        // 参考池臂，同 E1 规则
}
export interface FactsSource { factsFor(date: IsoDate, emitting: readonly CompiledPlaybook[], pending: PendingBook): DayFacts }
export function storeFactsSource(i: { store: DailyStore; ruler: Ruler; rulerHash: string; profile: SlippageProfile; labeler: StateLabeler; env: Env }): FactsSource;
export class FactsDateError extends Error {}
```

**规则：**`factsFor(D)` 要求 `D === store.lastDate`（否则抛 `FactsDateError`）。发信号与 E0 驱动第 4 条完全相同（同样的 `signalId`、拒绝原因、`decisionDate`）；`emitting` 为当日应发信号的全部定义（Task 12 给出：状态为 `shadow`、`active`、`retired` 的作用域定义，加在途挑战者的新定义，按 `playbookHash` 去重、升序）。结算对 `pending.signals` 中尚无终态结果者与当日新信号逐个调用 `settleSignal`，只输出终态结果，并按 E0 第 5 条补 `b`、`a`。打法日分对每个 `(playbookHash, decisionDate)`（`decisionDate ≤ D`，且不在 `scoredDays` 中）调用 `playbookDayScore`，`PENDING` 不输出；没有信号的决策日输出分数 0。

- [ ] **Step 1: 写失败的测试**

```ts
test("ten daily steps produce the same signals, outcomes and day scores as one replay", () => {
  /* E0 Task 13 的测试库与尺子（全区间为 DEV）、E1 的两个局部打法：
     (a) runReplay(env "shadow") 一次跑完 [start, end]；
     (b) 对同一库按日截断（storeFromBars 只含 ≤ D 的行，日历不变），逐日 factsFor(D, emitting, foldPending(已累积记录))，
         把输出包成事件累积；
     比较两边 SignalEmitted、OutcomeSettled、PlaybookDayScored 的载荷集合（按 signalId 或 playbookHash|decisionDate 排序）deepEqual。
     这是设计第 8.1 节"回放与前向逐位一致"的检验 */
});
test("facts refuse a date other than the last stored day", () => {
  /* factsFor(store.prevTradingDay(store.lastDate)) 抛 FactsDateError */
});
test("a signal on the last day stays pending and is settled on a later day", () => {
  /* D 日的信号在 D 日无结果；D+1 截断库上的 factsFor 输出它的终态结果，且只输出一次 */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `facts.ts`**。不复制 E0 的逻辑：把 E0 `driver.ts` 中第 4–6 条的单日部分抽成 `emitDay`、`settlePending`、`scoreDecisionDays` 三个导出函数（`#replay/driver.ts`），驱动改为调用它们，E0、E1 测试保持通过。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution packages/replay/src/driver.ts
git commit -m "feat: produce daily facts incrementally with replay-forward consistency"
```

---

### Task 5: 配比层接线与臂日分

**Files:**
- Create: `packages/evolution/src/allocation-layer.ts`
- Test: `packages/evolution/test/allocation-layer.test.ts`

**Interfaces:**
- Consumes: `cellPosteriors`、`nextAllocation`、`AllocationState`、`AllocationConfig`（E2）；`armDayScore`（E0）；`VersionIndex`、`DefinitionLibrary`（Task 2）。
- Produces:

```ts
export const INCUMBENT_ARM_ID = "arm:incumbent", ADAPTIVE_ARM_ID = "arm:adaptive", STATIC_ARM_ID = "arm:static";
export const EMPTY_ALLOCATION: AllocationState;                         // { on: {}, shares: {} }
export function allocationEvidence(records: readonly LedgerRecord[], version: VersionRegistered, defs: DefinitionLibrary,
  replayPriors: ReadonlyMap<string, { mean: number; n: number }>): CellEvidence[];   // 键 `${playbookHash}|${state}`
export function staticShares(records: readonly LedgerRecord[], version: VersionRegistered): AllocationState;
export function freezeAllocation(i: { records: readonly LedgerRecord[]; version: VersionRegistered; defs: DefinitionLibrary;
  config: AllocationConfig; configHash: string; mode: AllocationFrozen["mode"]; effectiveDate: IsoDate; basis: { segment: IsoDate; head: string };
  replayPriors: ReadonlyMap<string, { mean: number; n: number }> }): AllocationFrozen;
export function sharesFor(state: AllocationState, playbookId: string, s: MarketState): number;
export function dynamicArmScores(records: readonly LedgerRecord[], newDays: readonly PlaybookDayScore[], labels: ReadonlyMap<IsoDate, MarketState>,
  version: VersionIndex, prevTradingDay: (d: IsoDate) => IsoDate | null): ArmDayScore[];   // 三个动态臂
export function devReplayPriors(devLedger: readonly LedgerRecord[] | null): Map<string, { mean: number; n: number }>;   // 决定 13
export function dormantPlaybooks(version: VersionRegistered, applied: AllocationState): string[];   // 决定 3
```

**规则：**
- 证据：`version` 中状态为 `active` 的打法作用域，取其 `playbookHash` 的全部 `FILLED` 结果（全部角色，按 `signalDate` 再 `signalId` 排序），按信号的 `state.state` 分格；`family` 取定义的 `family`。
- `freezeAllocation`：`prev` 为上一份 `AllocationFrozen.adaptive`（无则 `EMPTY_ALLOCATION`）；`adaptive = nextAllocation(prev, cellPosteriors(evidence), allowed, config)`，`allowed` 只含 `active` 打法的 `allowedStates`；`static = staticShares(...)`；`applied` 按模式取 `adaptive`、`static`，或 `FROZEN` 时取上一份 `applied`（无则空表）。
- `staticShares`：对每个 `active` 打法 `p`，找 `p` 的作用域状态变为 `active` 的版本生效日 `E`，取 `effectiveDate = E` 的那份 `AllocationFrozen.adaptive` 中 `p` 的各状态份额；尚无该冻结表时为 0；之后不变。
- 动态臂：决策日 `D` 的份额取 `effectiveDate = D` 的冻结表（`INCUMBENT` 用 `applied`、`ADAPTIVE` 用 `adaptive`、`STATIC` 用 `static`），状态取 `prevTradingDay(D)` 的标签；当日份额大于 0 的组件打法都有日分时才写；`armDayScore` 计分。

- [ ] **Step 1: 写失败的测试**

```ts
test("first frozen table for a new active playbook: on, equal split, capped by the daily change", () => {
  /* 打法 p（族 R05，allowedStates ["REPAIR"]）在 REPAIR 下 FILLED 收益 [0.02, −0.01, 0.03]，无先验：
     后验 pPositive 0.667581978775757 ≥ 0.60 → on.p.REPAIR === true；
     μ − 0.8416·sd < 0 → 等分 1 → 截到 0.5 → 日变动上限 → shares.p.REPAIR === 0.1 */
  const f = freezeAllocation(fixture());
  assert.equal(f.adaptive.on.p?.REPAIR, true);
  assert.ok(Math.abs(f.adaptive.shares.p!.REPAIR! - 0.1) < 1e-12);
  assert.deepEqual(f.applied, f.adaptive);
});
test("static shares stay at the activation-day value", () => {
  /* 启用生效日的冻结表 p.REPAIR = 0.1；之后两天自适应升到 0.2、0.3 → static.shares.p.REPAIR 始终为 0.1 */
});
test("shadow and retired playbooks get no share; a disallowed state stays off", () => {
  /* 同样的收益给 shadow 打法 q 与 retired 打法 r → adaptive.shares 无 q、r 键；
     p 在 EXPANSION 下也有同样收益但 allowedStates 只有 REPAIR → on.p.EXPANSION 为 false 或缺省、份额 0 */
});
test("incumbent arm weights the playbook day score by the frozen share", () => {
  /* 决策日 D 的冻结表 p.REPAIR 0.1，prevTradingDay(D) 标签 REPAIR，p 当日日分 0.02 → arm:incumbent 分数与 0.002 相差 < 1e-15 */
});
test("FROZEN mode repeats the last applied table", () => { /* mode "FROZEN" → applied deepEqual 上一份 applied */ });
test("dormant is derived: active but off in every state", () => {
  /* p 为 active，applied.on.p 各状态均为 false → dormantPlaybooks(version, applied) deepEqual ["p"]；p 在 REPAIR 开启 → [] */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `allocation-layer.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: wire the reference allocation estimator into daily frozen tables and arm scores"
```

---

### Task 6: 提案、G0、试验计数与冷却

**Files:**
- Create: `packages/evolution/src/proposals.ts`、`packages/evolution/src/trials.ts`
- Test: `packages/evolution/test/proposals.test.ts`

**Interfaces:**
- Consumes: Task 1、2；`AVAILABLE_TIERS`（E1）；`G2_WITH_REPLAY_INITIAL` 的字段形状（E2）。
- Produces:

```ts
export function proposalIdOf(p: Omit<Proposal, "proposalId">): string;   // "p-" + sha256Hex(canonicalJson(p)).slice(0, 12)
export function activationProposal(i: { scope: ScopeId; version: VersionRegistered; submittedOn: IsoDate; source: ProposalSource;
  basis: Proposal["basis"]; stats: StatsConfig }): Proposal;
export interface G0Context { version: VersionRegistered; defs: DefinitionLibrary; records: readonly LedgerRecord[]; stats: StatsConfig;
  decisionDayIndex: (d: IsoDate) => number; testability: (p: Proposal) => { expectedDays: number | null } }
export function g0Decide(p: Proposal, ctx: G0Context): GateVerdict;      // PASS | VETO | BACKLOG
// trials.ts
export function trialIndex(records: readonly LedgerRecord[], scope: ScopeId): number;            // 本作用域已进入 G1 的提案数 + 1
export function trialsThisQuarter(records: readonly LedgerRecord[], scope: ScopeId, date: IsoDate): number;
export function inCooldown(records: readonly LedgerRecord[], p: Proposal, today: IsoDate, cooldownDays: number,
  decisionDayIndex: (d: IsoDate) => number): boolean;
```

**G0 规则（E3 只放行 `playbook_activate`；其余算子 VETO，原因 `OPERATOR_NOT_ENABLED`，E4 解除）：**依次检查并把不过项全部列入 `reasons`：契约合法；`scope` 以 `playbook:` 开头且当前定义状态为 `shadow`（否则 `NOT_SHADOW`）；定义的 `dataTier ∈ AVAILABLE_TIERS`；`preregistration` 不比 `g2WithReplay` 默认值宽（`minDays`、`minDiffSignals` 不小、`maxDays` 不大，否则 `PREREG_LOOSER`）；同作用域在途（已过 G0 且未终结）则 `IN_FLIGHT`；`inCooldown`（同作用域同算子最近一次 G1 `VETO` 或 G2 `REJECT` 之后不足 `cooldownDays` 个决策日，且 `basis.ledgerRefs` 没有比该次失败更新的引用）则 `COOLDOWN`。任一以上不过 → `VETO`。全部通过后：`trialsThisQuarter ≥ quarterlyBudget` → `BACKLOG`（`TRIAL_BUDGET`）；`testability.expectedDays` 为 null 或大于 `maxDays` → `BACKLOG`（`UNTESTABLE`）；否则 `PASS`。可检验性用可见数据上该打法每决策日入选信号数 `λ` 估计 `expectedDays = max(minDays, ⌈minDiffSignals / λ⌉)`，`λ = 0` 为 null。

- [ ] **Step 1: 写失败的测试**

```ts
test("an activation proposal for a shadow playbook passes G0", () => {
  assert.deepEqual(pick(g0Decide(prop(), ctx()), "outcome", "reasons"), { outcome: "PASS", reasons: [] });
});
test("G0 lists every failed check", () => {
  /* 作用域已 active、preregistration.maxDays 90 → outcome VETO，reasons deepEqual ["NOT_SHADOW", "PREREG_LOOSER"] */
});
test("cooldown blocks a repeat within 20 decision days unless the basis is newer", () => {
  /* G1 VETO 于决策日 100；第 110 日重提 → COOLDOWN；第 121 日 → PASS；第 110 日但 ledgerRefs 含第 105 日的记录 → PASS */
});
test("the quarterly trial budget and untestable proposals go to the backlog", () => {
  /* 本季已有 8 次进入 G1 → BACKLOG/TRIAL_BUDGET；λ = 0 → BACKLOG/UNTESTABLE；λ = 0.5 → expectedDays 30 → PASS */
});
test("trial index counts prior G1 entries of the same scope", () => { /* 两条 G1 GateVerdict → trialIndex === 3；其他作用域不计 */ });
test("other operators are not enabled in E3", () => { /* operator "param_patch" → VETO/OPERATOR_NOT_ENABLED */ });
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add activation proposals, the G0 static gate, trial counting and cooldown"
```

---

### Task 7: G1 回放否决（启用）

**Files:**
- Create: `packages/evolution/src/replay-evidence.ts`
- Test: `packages/evolution/test/replay-evidence.test.ts`

**Interfaces:**
- Consumes: `runReplay`（E0/E1，`allowHiddenRoles: true` 加 `lock`）；`buildSplit`（E0）；`g1Decide`、`screenAbsolute`、`G1Input`（E2）；Task 6 的 `trialIndex`。
- Produces:

```ts
export interface G1Evidence { input: G1Input; sealedAccess: SealedAccessed; ledgers: string[] }
export interface ReplayEvidencePort { activationEvidence(p: Proposal, def: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number): G1Evidence }
export class SealedReuseError extends Error {}
export function storeReplayEvidence(i: { store: DailyStore; ruler: RulerV1; lock: PlaybookLock; workDir: string;
  labeler: StateLabeler; forwardSealedMinDays: number }): ReplayEvidencePort;
export function neighborDefs(def: PlaybookDef): PlaybookDef[];   // 决定 5
export function runG1(p: Proposal, ev: G1Evidence, stats: StatsConfig, date: IsoDate): GateVerdict;
```

**规则：**
- 验证区间：第一个 `VAL` 日至最后一个 `VAL` 日往前 `ruler.maxHoldDays` 个交易日；历史封存区间同理取 `SEALED`。重放账本写到 `<workDir>/g1/<proposalId>/<role>-<profile>.jsonl`，保留作审计。
- `val`：`base` 档验证段的打法日分（`SCORED` 为完整、`INCOMPLETE` 为不完整）对同日期全 0；`valConservative`：`conservative` 档同法；`sealed`：历史封存段一对，加上提案登记日之前 `FORWARD_SEALED` 决策日的进化账本日分（不少于 `forwardSealedMinDays` 个才加入）；`neighborMeans`：每个相邻定义在验证段 `base` 档的日分均值；`byState`：验证段日分按信号日状态分组；`screens = screenAbsolute({ violations, scores: 验证段日分, exposure })`；`valCounts` 取验证段入选信号的计数。
- 封存访问：调用前检查账本中该 `proposalId` 是否已有 `SealedAccessed`，有则抛 `SealedReuseError`；首次访问由返回的 `sealedAccess` 写入账本（Task 12）。
- `runG1` 调 `g1Decide`，输出 `gate "G1"`，`PASS` 时 `prediction` 照抄 E2 的预测。

- [ ] **Step 1: 写失败的测试**

```ts
test("G1 passes a good pair at trial 1 and tightens at trial 2", () => {
  /* 用 E2 decide.test 的 good 序列（X 加 0.005 重复两遍）构造 G1Evidence：
     trialIndex 1 → PASS，alphaUsed 0.05，prediction 非空；trialIndex 2 → alphaUsed 0.025 */
});
test("Review Focus 5: a second sealed read for the same proposal throws", () => {
  /* 账本已有该 proposalId 的 SealedAccessed → activationEvidence 抛 SealedReuseError，且未写任何重放账本 */
});
test("the store port replays VAL and SEALED with the lock and never without it", () => {
  /* 合成日线库 + 覆盖全部角色的 split：lock 含该打法 → 生成 val-base、val-conservative、sealed-base 三份账本；
     lock 缺该打法 → UnfrozenPlaybooksError，workDir 下无新文件 */
});
test("neighbors perturb integers by one and reals by ten percent", () => {
  /* params { minBoards: 2, drop: -0.05 } → 四个邻居：minBoards 1、3；drop −0.045、−0.055（容差 1e-15） */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `replay-evidence.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: run the G1 replay veto for activation with one-time sealed access"
```

---

### Task 8: G2、观察期、晋级与回滚

**Files:**
- Create: `packages/evolution/src/gates.ts`
- Test: `packages/evolution/test/gates.test.ts`

**Interfaces:**
- Consumes: `g2Decide`、`observationDecide`、`screenAbsolute`（E2）；Task 2、6、7。
- Produces:

```ts
export type ProposalPhase = "G0" | "G1" | "G2" | "OBSERVATION" | "DONE";
export interface InFlight { proposal: Proposal; phase: ProposalPhase; registeredOn: IsoDate; prediction: Prediction | null; promotedOn: IsoDate | null }
export function foldInFlight(records: readonly LedgerRecord[]): InFlight[];
export interface GateContext { records: readonly LedgerRecord[]; versions: VersionIndex; stats: StatsConfig; date: IsoDate;
  nextTradingDay: (d: IsoDate) => IsoDate; gatesPaused: boolean; promotionsPaused: boolean; slowLoopFrozen: boolean }
export function challengerSeries(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): { challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number;
  observed: { signalsPerDay: number; fillRate: number } };   // 启用：打法日分对 0
export function canPromote(scope: ScopeId, ctx: GateContext): { ok: true } | { ok: false; reason: "GLOBAL_OBSERVATION" | "SLOW_LOOP_FROZEN" | "PROMOTIONS_PAUSED" };
export function canEnterG2(scope: ScopeId, inflight: readonly InFlight[], stats: StatsConfig): { ok: true } | { ok: false; reason: "LOCAL_CAP" | "GLOBAL_IN_FLIGHT" };
export function advanceGates(ctx: GateContext): LedgerEvent[];   // GateVerdict、VersionRegistered、Promotion、Rollback
```

**规则：**
- 每日对每个 `G2` 阶段的提案：数据从 `registeredOn` 的次一决策日起算（登记前的日子不算前向证据）；`gatesPaused` 时写 `PAUSED` 不调用判定；否则调 `g2Decide`（`WITH_REPLAY` 配置，`prediction` 取 G1 的）。`PROMOTE`：`canPromote` 不通过则写 `DEFERRED`（原因写进 `reasons`），通过则写 `GateVerdict`、`promoteScope` 得新版本（`effectiveDate = nextTradingDay(date)`）、`VersionRegistered`、`Promotion`，阶段转 `OBSERVATION`。`REJECT`、`INSUFFICIENT` → `DONE`。
- 观察期：自 `promotedOn` 的生效日起，新定义日分对上一份定义日分（启用时为全 0），每日调 `observationDecide`；`ROLLBACK` → `rollbackScope` 新版本、`Rollback{cause "OBSERVATION"}`、该提案 `GateVerdict{gate "OBSERVATION", outcome "ROLLBACK"}`；`PASSED` → `DONE`。观察期判定不受 `slowLoopFrozen` 与 `promotionsPaused` 影响（回滚是安全动作），但受 `gatesPaused` 影响。
- 并发：`G2` 阶段的局部提案不超过 `stats.concurrency.local`，全局不超过 `global`；超过者停在 `G1` 已通过、等待名额（`GateVerdict{gate "G2", outcome "CONTINUE", reasons ["LOCAL_CAP"]}`）。全局作用域处于观察期时，任何其他晋级记 `DEFERRED`（设计第 11.4 节）。

- [ ] **Step 1: 写失败的测试**

```ts
const P: Prediction = { mean: [-0.001, 0.004], signalsPerDay: [1, 3], fillRate: [0.6, 0.9] };
test("an activation in G2 is promoted with next-day effect and enters observation", () => {
  /* 登记后 10 个决策日打法日分恒为 0.002、15 个入选信号、成交率 0.8 → GateVerdict PROMOTE；
     新版本 scopes["playbook:A"].status === "active"，effectiveDate === nextTradingDay(date)；InFlight.phase 变为 OBSERVATION */
});
test("days before registration are not forward evidence", () => {
  /* 登记前已有 30 天日分 0.01，登记后仅 4 天 → 判定的 n === 4、verdict CONTINUE */
});
test("observation rolls back a worsening activation at the first look", () => {
  /* 生效后 5 个决策日日分恒为 −0.01 → Rollback{cause "OBSERVATION"}，新版本该作用域回到 shadow */
});
test("Review Focus 2: a global observation defers local promotions until it ends", () => {
  /* allocation_config 于第 50 日晋级（测试中直接写版本与 Promotion），观察期 20 日；局部提案在第 55 日满足 PROMOTE →
     GateVerdict DEFERRED、reasons ["GLOBAL_OBSERVATION"]、无新版本；第 70 日观察期 PASSED 后的下一查看日 → PROMOTE */
});
test("local and global concurrency caps", () => { /* 第 13 个局部 → LOCAL_CAP；第二个全局 → GLOBAL_IN_FLIGHT */ });
test("frozen slow loop defers promotions but still rolls back", () => { /* slowLoopFrozen → PROMOTE 变 DEFERRED；观察期 ROLLBACK 照常 */ });
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `gates.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: advance G2, observation, promotion and per-scope rollback with concurrency limits"
```

---

### Task 9: 第 13.2 节监控、自动动作与急停

**Files:**
- Create: `packages/evolution/src/monitor-wiring.ts`
- Test: `packages/evolution/test/monitor-wiring.test.ts`

**Interfaces:**
- Consumes: `runMonitor`、`rollbackAlarm`、`incompleteAlarm`、`divergenceAlarm`、`nonInferiority`（E2）；`monitorVersion`（Task 2）；`ExecutionPort`、`SHADOW_EXECUTION`（Task 11，只用其读接口）。**Task 11 没有其他依赖，先于本任务执行。**
- Produces:

```ts
export interface FreezeState { slowLoop: boolean; allocation: boolean; promotions: boolean; gates: boolean }
export function foldFreezes(records: readonly LedgerRecord[]): FreezeState;
export function foldAllocationMode(records: readonly LedgerRecord[]): "ADAPTIVE" | "STATIC";
export interface MonitorContext { records: readonly LedgerRecord[]; versions: VersionIndex; stats: StatsConfig; date: IsoDate;
  nextTradingDay: (d: IsoDate) => IsoDate; port: ExecutionPort; decisionDayIndex: (d: IsoDate) => number }
export function runMonitors(ctx: MonitorContext): LedgerEvent[];     // 每个 MonitorId 一条 MonitorChecked，加动作事件
export function manualFreeze(kind: FreezeKind, on: boolean, by: string, date: IsoDate): LedgerEvent;
```

**八个监控（设计第 13.2 节；武装单位为已计分的决策日）：**

| 监控 | 输入序列 | 触发 → 动作 | 恢复 |
|---|---|---|---|
| `OBSERVATION` | 由 Task 8 判定；此处只汇总当日观察期作用域数与回滚数 | 回滚已由 Task 8 写出 | 不需要 |
| `AGENT_VS_RULE` | E5 接入；当前 `agent.configHash === null` | `NOT_APPLICABLE` | E5 |
| `ADAPTIVE_VS_STATIC` | `arm:adaptive − arm:static` 的日差，`runMonitor` | 写 `Notice{WARN}`；此后 `AllocationFrozen.mode = "STATIC"`，自适应表照常在影子里计算 | 切换以来 `nonInferiority(static, adaptive)` 为 `NONINFERIOR` → 写 `RECOVERED`，模式回 `ADAPTIVE` |
| `INCUMBENT_VS_CASH` | `arm:incumbent` 日分（对 0），`runMonitor` | `monitorVersion`：全部 `active` 作用域改 `shadow`；`Notice{WARN}` | 各打法重新过启用闸门 |
| `ROLLBACK_COUNT` | 全部 `Rollback` 的决策日序号，`rollbackAlarm` | `EvolutionFrozen{SLOW_LOOP, on: true}`；`Notice{WARN}` | 人工 `unfreeze` |
| `DIVERGENCE` | `port.accountReturns` 与 `arm:incumbent`；`stats.divergence` 为 null 或端口返回 null | `NOT_APPLICABLE` / `UNARMED`；武装后触发 → `EvolutionFrozen{PROMOTIONS}` | 人工确认（`unfreeze --kind PROMOTIONS`） |
| `PAPER_RISK_GATE` | `port.riskGate()`；影子端口返回 null | `NOT_APPLICABLE`；触发时只记录，风控由 M3 执行 | 人工确认 |
| `INCOMPLETE_RATE` | 每个决策日是否有任一 `active` 或 `shadow` 打法日分为 `INCOMPLETE`，`incompleteAlarm` | `EvolutionFrozen{GATES, on: true}` | 比例回落即写 `EvolutionFrozen{GATES, on: false}`、`RECOVERED` |

急停：`manualFreeze("SLOW_LOOP" | "ALLOCATION", …)`。`ALLOCATION` 冻结时 `AllocationFrozen.mode = "FROZEN"`。任何冻结下信号、结算、计分照常。解除只能人工（`INCOMPLETE_RATE` 的 `GATES` 自动解除除外）。

- [ ] **Step 1: 写失败的测试**

```ts
test("incumbent versus cash: twenty losing days send every active playbook back to shadow", () => {
  /* arm:incumbent 连续 20 个决策日 −0.01（MONITOR_INITIAL）→ MonitorChecked TRIGGERED；VersionRegistered reason "MONITOR"，
     两个 active 作用域都变 shadow，previous 记录原 active 定义；Notice level WARN */
});
test("adaptive versus static switches to static and back after non-inferiority", () => {
  /* 自适应比静态每日差 −0.01 共 20 日 → 之后的冻结表 mode STATIC；再 20 日两臂相等 → RECOVERED，mode 回 ADAPTIVE */
});
test("three rollbacks within 60 decision days freeze the slow loop until a human unfreezes it", () => {
  /* Rollback 落在决策日 10、40、69，今天 69 → EvolutionFrozen{SLOW_LOOP, on: true}；第 200 日 foldFreezes 仍为 true；
     manualFreeze("SLOW_LOOP", false, "user", d) 之后为 false */
});
test("Review Focus 4: an incomplete-rate alarm pauses gates and recovers automatically", () => {
  /* 最近 20 个决策日有 3 个不完整 → EvolutionFrozen{GATES, on: true}；之后连续 18 个完整日使比例 ≤ 10% → on: false */
});
test("divergence, paper risk gate and agent monitors are not applicable in shadow", () => {
  /* SHADOW_EXECUTION 端口、divergence null、agent null → 三者 status 分别为 NOT_APPLICABLE / NOT_APPLICABLE / NOT_APPLICABLE */
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `monitor-wiring.ts`**。监控误触发率已由 E2 的 S5 检定，本任务不重复。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: wire all section 13.2 monitors with automatic actions and emergency freezes"
```

---

### Task 10: 每周启用扫描

**Files:**
- Create: `packages/evolution/src/activation-scan.ts`
- Modify: `packages/evaluation/src/visible-aggregate.ts`
- Test: `packages/evolution/test/activation-scan.test.ts`

**Interfaces:**
- Consumes: `visibleAggregate`、`VISIBLE_ROLES`、`visibilityOf`、`cellPosteriors`（E0、E2）；Task 6。
- Produces:

```ts
// visible-aggregate.ts 新增
export function visibleFilledReturns(records: readonly LedgerRecord[], split: Split): Map<string, number[]>;   // 键 playbookHash，按 signalDate 升序
// activation-scan.ts
export function isWeeklyDay(date: IsoDate, nextTradingDay: IsoDate): boolean;   // ISO 周不同即为真
export interface ScanInput { devLedger: readonly LedgerRecord[]; records: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; inflight: readonly InFlight[]; addendum: E3Addendum; allocation: AllocationConfig; stats: StatsConfig; date: IsoDate }
export function activationScan(i: ScanInput): Proposal[];
```

**规则：**候选为状态 `shadow`、不在途的打法作用域；收益为 `visibleFilledReturns(devLedger ∪ 进化账本)` 中该 `playbookHash` 的序列；`P = cellPosteriors([{ playbookId, family, state: "UNKNOWN", returns }], allocation).get(...).pPositive`；`count ≥ minFilled` 且 `P ≥ pMin` 即产出 `activationProposal(source "ACTIVATION_SCAN")`，`basis.ledgerRefs` 为最后 5 个所用结果的 `signalId`，`basis.tags` 为这些结果中出现最多的 3 个标签。按作用域升序输出。

- [ ] **Step 1: 写失败的测试**

```ts
test("thirty visible FILLED outcomes with a positive posterior trigger an activation proposal", () => {
  /* 30 个 DEV 角色 FILLED，r 均为 0.01 → 1 个提案，source ACTIVATION_SCAN，operator playbook_activate */
});
test("twenty-nine are not enough", () => { /* 29 个 → [] */ });
test("Review Focus 5: hidden-role outcomes never count, whatever their value", () => {
  /* 29 个 DEV 加 10 个 VAL（r = 777，标签 SENTINEL）→ []；basis.tags 中从不出现 SENTINEL */
});
test("weekly day is the last trading day of the ISO week", () => {
  assert.equal(isWeeklyDay("2026-12-04", "2026-12-07"), true);
  assert.equal(isWeeklyDay("2026-12-03", "2026-12-04"), false);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS；E2 的 S12 仍通过。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution packages/evaluation/src/visible-aggregate.ts
git commit -m "feat: add the weekly activation scan on visible data only"
```

---

### Task 11: 执行端口（影子）与 M3 接入约定

**Files:**
- Create: `packages/evolution/src/execution-port.ts`
- Test: `packages/evolution/test/execution-port.test.ts`

**Interfaces:**
- Produces:

```ts
export interface BudgetLine { playbookId: string; playbookHash: string; state: MarketState; share: number }
export interface ProposedEntry { signalId: string; playbookId: string; code: Code; entry: EntrySpec; exit: ExitPolicy; slotShare: number }   // share / K
export interface BudgetInstruction { effectiveDate: IsoDate; versionId: string; mode: AllocationFrozen["mode"]; lines: BudgetLine[]; entries: ProposedEntry[] }
export interface ExecutionReceipt { port: "SHADOW" | "PAPER"; receipt: string }
export interface RiskGateStatus { tripped: boolean; reason: string | null; highWaterMarkKey: { accountId: string; rulerHash: string; riskPolicyVersion: string } }
export interface ExecutionPort {
  readonly kind: "SHADOW" | "PAPER";
  submitDailyBudget(i: BudgetInstruction): ExecutionReceipt;   // 幂等：同一 effectiveDate 与 instructionHash 返回同一回执
  accountReturns(from: IsoDate, to: IsoDate): { date: IsoDate; r: number }[] | null;   // 影子为 null
  riskGate(): RiskGateStatus | null;                                                    // 影子为 null
  violations(date: IsoDate): number;                                                    // 影子为 0
}
export const SHADOW_EXECUTION: ExecutionPort;
export function instructionHash(i: BudgetInstruction): string;
export function buildInstruction(frozen: AllocationFrozen, todaysSignals: readonly Signal[], k: number, labelOfSignalDate: MarketState): BudgetInstruction;
```

**M3 接入约定（写进文件头注释与 `packages/README.md`）：**M3 实现 `PaperExecutionPort`，接收 `BudgetInstruction`；手数、单票、题材、总敞口与日损、回撤闸门全部由风控内核决定，配比层只给份额（设计第 3 节非目标"组合优化"）。回撤高水位按 `highWaterMarkKey` 计，键中没有策略版本，接口也不提供重置方法：晋级与回滚不能重置高水位，重置只能由人工 L0 操作在 M3 内完成。M3 的订单与成交事实写在执行账本，进化账本只写 `ExecutionRef`。接入 M3 是一次 L0 变更：同时给定 `stats.divergence` 阈值并由用户签字。

**规则：**`buildInstruction` 的 `lines` 为 `applied` 中份额大于 0 的行；`entries` 为当日信号中所属打法在信号日状态下份额大于 0 者，按 E0 的 top-K 规则入选，`slotShare = share / k`。

- [ ] **Step 1: 写失败的测试**

```ts
test("the shadow port executes nothing and reports nothing", () => {
  const r = SHADOW_EXECUTION.submitDailyBudget(instr());
  assert.equal(r.port, "SHADOW");
  assert.equal(r.receipt, `shadow:${instructionHash(instr())}`);
  assert.equal(SHADOW_EXECUTION.accountReturns("2026-12-01", "2026-12-31"), null);
  assert.equal(SHADOW_EXECUTION.riskGate(), null);
});
test("instruction lists only positive shares and top-K entries with slot shares", () => {
  /* p.REPAIR 0.1、q.REPAIR 0；p 当日 3 个信号 → lines 1 行；entries 2 条，slotShare 各 0.05 */
});
test("the port interface offers no high-water-mark reset", () => {
  assert.deepEqual(Object.keys(SHADOW_EXECUTION).sort(), ["accountReturns", "kind", "riskGate", "submitDailyBudget", "violations"]);
});
```

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现 `execution-port.ts`**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add the execution port with a shadow implementation and the M3 contract"
```

---

### Task 12: `stepDay`、日运行器命令行与可重算核对

**Files:**
- Create: `packages/evolution/src/step-day.ts`、`packages/evolution/src/verify.ts`、`packages/evolution/src/cli.ts`
- Test: `packages/evolution/test/step-day.test.ts`、`packages/evolution/test/cli.test.ts`

**Interfaces:**
- Consumes: Task 1–11 的全部接口。
- Produces:

```ts
export interface Ports { facts: FactsSource; replay: ReplayEvidencePort; execution: ExecutionPort; split: Split;
  nextTradingDay: (d: IsoDate) => IsoDate; prevTradingDay: (d: IsoDate) => IsoDate | null;
  decisionDayIndex: (d: IsoDate) => number; devLedger: readonly LedgerRecord[]; datasetHash: string }
export function genesisEvents(i: { registry: Registry; lock: PlaybookLock; config: EvolutionConfig; effectiveDate: IsoDate; stateRuleVersion: string }): LedgerEvent[];
export function emittingDefinitions(version: VersionRegistered, inflight: readonly InFlight[], defs: DefinitionLibrary): CompiledPlaybook[];
export function stepDay(prior: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, ports: Ports): LedgerEvent[];
export function verifyEvolution(dir: string, config: EvolutionConfig, ports: (date: IsoDate) => Ports): { ok: boolean; firstMismatch: IsoDate | null };
```

**`stepDay` 的事件顺序（固定）：**
1. `SegmentStarted`。
2. `MarketStateLabeled`；`SignalEmitted` 与 `SignalRejected`（来自 `factsFor(date, emittingDefinitions(...), foldPending(prior))`）；`OutcomeSettled`；`PlaybookDayScored`；参考池、现金、字面臂与三个动态臂的 `ArmDayScored`。
3. `runMonitors`（动作事件紧随各自的 `MonitorChecked`）。
4. `advanceGates`，冻结状态取第 3 步之后的 `foldFreezes`。
5. 慢环未冻结时：`G0` 阶段的提案调 `g0Decide`；`G1` 阶段调 `replay.activationEvidence` 与 `runG1`（先写 `SealedAccessed` 再写 `GateVerdict`）；是每周日时运行 `activationScan`，新提案写 `ProposalSubmitted`，当日只做 G0。
6. `freezeAllocation`（`effectiveDate = nextTradingDay(date)`，模式按 `foldFreezes` 与 `foldAllocationMode`）→ `AllocationFrozen`。
7. `buildInstruction` → `execution.submitDailyBudget` → `ExecutionRef`。

**命令行**（`node:util` 的 `parseArgs`；`--namespace` 缺省 `main`，数据放在 `<store>/evolution/<namespace>/`）：
- `init --store <dir> --batch <id> --date <D>`：要求签字的尺子与附录、冻结锁、`D === store.lastDate`；写创世段（`genesisEvents`：`SegmentStarted`、每个打法的 `DefinitionStored` 与 `PlaybookRegistered`、状态规则与配比参数的 `DefinitionStored`、`VersionRegistered{GENESIS}`、全部 `ArmRegistered`），全部作用域为 `shadow`、代理为 null。已存在则退出码 4。
- `daily --store <dir> --date <D> [--dev-ledger <path>]`：`D` 必须等于 `store.lastDate`，且上一交易日的段必须存在（否则退出码 5，提示按顺序补跑）；该日段已存在时打印 `already processed <head>`，退出码 0，不写文件。成功时打印当日摘要的 JSON：`{ date, head, versionOrdinal, inflight, verdicts, monitorsTriggered, allocationMode }`。
- `status --store <dir>`：现役版本、在途提案与阶段、观察期、冻结状态、最近一张配比表、各监控状态。
- `freeze|unfreeze --store <dir> --kind <SLOW_LOOP|ALLOCATION|PROMOTIONS> --by <name> --date <D>`：写入 `D` 当日段之后的附加段 `<D>.manual-<n>.jsonl`（同样续链）。
- `verify --store <dir>`：`verifyEvolution`，不一致时退出码 2 并打印首个不一致日。

- [ ] **Step 1: 写失败的测试**

```ts
test("Review Focus 3: replaying stepDay from genesis reproduces every segment byte for byte", () => {
  /* 合成日线库 30 个前向交易日：init 后逐日 daily → verify ok；把某段中一份 AllocationFrozen 的份额改 0.1 并重算该段哈希链
     → verify 的 firstMismatch 为该日 */
});
test("an allocation table is frozen every day, even with no active playbook", () => {
  /* 30 个段每段恰有一条 AllocationFrozen，effectiveDate 为次一交易日，applied 为空表 */
});
test("the event order inside a segment is fixed", () => { /* 类型序列以 SegmentStarted 开头、以 ExecutionRef 结尾，监控在闸门之前 */ });
// cli.test.ts
test("daily refuses a gap and is a no-op when repeated", () => {
  /* 跳过一天直接跑 → 退出码 5；同一天跑两次 → 第二次退出码 0、输出含 "already processed"、目录文件列表不变 */
});
test("init refuses an unsigned ruler", () => { /* 无 r1.signature.json → 非零退出码，evolution 目录不存在 */ });
test("manual freeze and unfreeze are recorded and continue the chain", () => { /* … verify ok */ });
```

`verifyEvolution` 对每个段：用该段之前的全部记录与同一日期的端口重新运行 `stepDay`，把结果按 E0 规则编码后与段文件逐字节比较；手工冻结段原样跳过但参与续链校验。测试的端口用 `storeFactsSource` 加截断到当日的合成日线库（同 Task 4）。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现三个文件**。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "feat: add stepDay, the daily shadow runner and full recomputation checks"
```

---

### Task 13: 合成演练（E3 完成条件）

**Files:**
- Create: `packages/evolution/sim/synth-facts.ts`、`packages/evolution/sim/drill-e3.ts`
- Test: `packages/evolution/test/drill-e3.test.ts`

**Interfaces:**
- Consumes: `generateWorld`、`SynthConfig`、`dayScores`（E2）；`stepDay`（Task 12）。
- Produces:

```ts
export function synthFactsSource(world: SynthWorld, cfg: SynthConfig): FactsSource;     // 合成信号转 E0 Signal/Outcome，env "shadow"
export function synthReplayEvidence(world: SynthWorld, cfg: SynthConfig, valDays: [number, number], sealedDays: [number, number]): ReplayEvidencePort;
export interface DrillResult { activatedOn: Record<string, IsoDate | null>; rolledBack: string[]; offInState: Record<string, IsoDate | null>;
  revivedOn: Record<string, IsoDate | null>; verifyOk: boolean }
export function runDrillE3(seed: number): DrillResult;
```

**演练世界（单状态 `REPAIR`，900 个交易日；前 600 日只作"历史"：0–359 为 DEV，360–509 为 VAL，510–599 为 SEALED；600 日起为前向，逐日 `stepDay`）：**

| 打法 | 真实每笔期望 | 每日信号 |
|---|---|---|
| `good` | +2%，全程 | 2 |
| `null` | 0，全程 | 2 |
| `turn` | +2%；第 700 日起 −3%；第 800 日起回到 +2% | 2 |

单笔波动 6%、同日相关 0.3、t(5)、不可成交 20%。

- [ ] **Step 1: 写失败的测试**

```ts
test("E3 drill: good is activated, null is not, turn is switched off after reversal and revived after recovery", () => {
  const r = runDrillE3(SEED_E3);   // 种子写在 drill-e3.ts 中
  assert.ok(r.activatedOn.good !== null && dayIndex(r.activatedOn.good!) <= 600 + 7 + 60);
  assert.equal(r.activatedOn.null, null);
  assert.ok(r.activatedOn.turn !== null);
  assert.ok(r.rolledBack.includes("turn") || (r.offInState.turn !== null && dayIndex(r.offInState.turn!) <= 700 + 40));
  assert.ok(r.revivedOn.turn !== null && dayIndex(r.revivedOn.turn!) <= 800 + 60);
  assert.equal(r.verifyOk, true);
});
test("the drill is deterministic", () => { assert.deepEqual(runDrillE3(SEED_E3), runDrillE3(SEED_E3)); });
```

"复活"指：被配比层关闭后重新开启，或被回滚、退回 `shadow` 后由启用扫描再次提案并重新启用。若某个固定种子不过，**不要改阈值或种子**；把 `DrillResult` 与 E2 功效表中对应档的晋级概率一并报告给用户。

- [ ] **Step 2: 运行，确认失败** — Run: `npm test` → Expected: FAIL。
- [ ] **Step 3: 实现两个文件**。`synthReplayEvidence` 的 G1 输入由历史段的合成日分构成，`sealed` 为 SEALED 段。
- [ ] **Step 4: 运行，确认通过** — Run: `npm test && npm run typecheck` → Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add packages/evolution
git commit -m "test: add the E3 synthetic drill for activation, switch-off and revival"
```

---

### Task 14: E3 附录签字、真实影子运行与运行手册

**Files:**
- Create: `packages/evolution/scripts/freeze-addendum.ts`、`docs/ruler/r1-e3-signoff.md`（模板）
- Modify: `package.json`（`"freeze-addendum": "node packages/evolution/scripts/freeze-addendum.ts"`）、`packages/README.md`（E3 一节）
- 运行产物：`packages/evaluation/rulers/r1-e3.json`

- [ ] **Step 1: 全量回归** — Run: `npm test && npm run test:py && npm run typecheck` → Expected: 全部通过。
- [ ] **Step 2: 生成附录与签字材料**

Run: `npm run freeze-addendum`
Expected: 写出 `r1-e3.json`（`e3AddendumInitial(rulerV1Hash(r1))`），打印 `addendumHash`；签字模板列出附录全部字段、决定 4、6、9、10、12 的说明与 M3 接入约定。不写签字文件。

- [ ] **Step 3: 交给用户签字（闸门）**。用户签字后自行创建 `packages/evaluation/rulers/r1-e3.signature.json`：`{ "addendum": "r1-e3", "addendumHash": "<哈希>", "parentRulerHash": "<r1 哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }`。**签字前不执行 Step 4。**
- [ ] **Step 4: 创世**

Run: `npm run evolution -- init --store market-store --batch batch-1 --date <库内最后一日>`
Expected: 生成创世段；`status` 显示四个打法均为 `shadow`、代理关闭、配比为空表。

- [ ] **Step 5: 首个前向交易日**

当日采集（E0 的 `capture`）之后运行：`npm run evolution -- daily --store market-store --date <该日> --dev-ledger market-store/ledger/<E1 开发段 runId>-base.jsonl`
Expected: 输出摘要 JSON；`verify` 通过。

- [ ] **Step 6: 告知用户日常命令**

把"采集 → `evolution daily` → `evolution status`"三条命令交给用户，由用户决定何时运行与如何调度。**不创建定时任务。**完成条件"真实影子运行中至少完成一次启用判定"需要用户按日运行，直到 `status` 中出现第一个终态判定（G1 `VETO`，或 G2 `PROMOTE`、`REJECT`、`INSUFFICIENT`）；结论可以是"证据不足"。

- [ ] **Step 7: 更新运行手册**：E3 一节写明目录结构、四个命令、冻结与解冻、`verify`、"影子不是模拟盘盈亏"、M3 接入约定。
- [ ] **Step 8: Commit**

```bash
git add package.json packages/evolution/scripts docs/ruler/r1-e3-signoff.md packages/evaluation/rulers/r1-e3.json packages/README.md
git commit -m "docs: add the E3 addendum for signature and the shadow runner runbook"
```

**E3 完成条件（设计第 18 节）与对应证据：**

| 条件 | 证据 |
|---|---|
| 有效的打法被启用，无效的不被启用 | Task 13 的 `good` 与 `null` |
| 启用后变差的被回滚或被配比层关闭，并在恢复后复活 | Task 13 的 `turn`；Task 8 的观察期回滚测试 |
| 配比表逐日冻结且可由账本重算 | Task 12 的逐段重放核对与篡改测试 |
| 真实影子运行中至少完成一次启用判定 | Step 6；用户按日运行后 `status` 中的第一个终态判定 |
| 接入模拟盘内核后预算份额被风控正确执行 | **依赖 M3，本计划不交付**；接入点为 Task 11 的 `ExecutionPort` 与 `BudgetInstruction` |
| 第 13.2 节每个监控有触发与恢复路径 | Task 9 的八个监控测试 |

import type { Code, IsoDate } from "#data/types.ts";
import type { DataRole } from "#data/split.ts";
import type { Prediction } from "#evaluation/decide.ts";
import type { AllocationState } from "#evaluation/allocation.ts";

export type Env = "replay" | "shadow" | "paper";
export type SlippageProfile = "base" | "conservative" | "extreme";
export type MarketState = "UNKNOWN" | "CHAOS" | "IGNITION" | "EXPANSION" | "CLIMAX" | "RETREAT" | "REPAIR";

export type EntrySpec =
  | { mode: "OPEN_MARKETABLE"; upperBoundCents: number | null }
  | { mode: "PASSIVE_LIMIT"; limitCents: number };

export interface ExitPolicy {
  maxHoldDays: number;
  stopLossPct: number | null;
  takeProfitPct: number | null;
}

export interface Signal {
  signalId: string;
  playbookId: string;
  playbookHash: string;
  code: Code;
  signalDate: IsoDate;
  decisionDate: IsoDate | null; // null：日历里还没有下一个交易日
  priority: number;
  entry: EntrySpec;
  exit: ExitPolicy;
  state: { state: MarketState; ruleVersion: string }; // E0 一律 { "UNKNOWN", "none" }
  snapshotId: string;
  env: Env;
}

export type OutcomeStatus = "FILLED" | "UNFILLABLE" | "EXIT_BLOCKED" | "OPEN" | "MISSING";
export interface FillLeg {
  date: IsoDate;
  priceCents: number;
  basis: "OPEN_SLIPPED" | "PASSIVE_LIMIT";
}

export interface Outcome {
  signalId: string;
  rulerHash: string;
  profile: SlippageProfile;
  status: OutcomeStatus;
  fillModel: "D_OPEN_APPROX" | "D_PASSIVE" | null; // 任一成交腿是 OPEN_SLIPPED 即 D_OPEN_APPROX
  entry: FillLeg | null;
  exit: (FillLeg & { reason: "TIME" | "STOP" | "TAKE_PROFIT" }) | null;
  blockedDays: number;
  corporateActionFactor: number;
  r: number | null;
  b: number | null;
  a: number | null;
  tags: string[];
  touchedDates: [IsoDate, IsoDate] | null; // 结算用到的首末交易日
}

export type DayStatus = "SCORED" | "INCOMPLETE" | "PENDING";
export interface PlaybookDayScore {
  playbookId: string;
  playbookHash: string;
  decisionDate: IsoDate;
  profile: SlippageProfile;
  status: "SCORED" | "INCOMPLETE";
  score: number | null;
  selected: string[];
}
export interface ArmDayScore {
  armId: string;
  decisionDate: IsoDate;
  profile: SlippageProfile;
  state: MarketState;
  status: "SCORED" | "INCOMPLETE";
  score: number | null;
  components: { playbookId: string; share: number; score: number | null }[];
}
export interface RunStarted {
  runId: string;
  rulerId: string;
  rulerHash: string;
  datasetHash: string;
  dataCertified: boolean;
  env: Env;
  profile: SlippageProfile;
  start: IsoDate;
  end: IsoDate;
  sources: { playbookId: string; playbookHash: string }[];
}
export interface SignalRejected {
  playbookId: string;
  playbookHash: string;
  code: Code;
  signalDate: IsoDate;
  reason: string;
}
export interface RunCompleted {
  signals: number;
  rejected: number;
  settled: number;
  pending: number;
  dayScores: number;
}

export type Lifecycle = "research" | "shadow" | "active" | "dormant" | "retired";
export type DataTier = "D" | "M" | "E" | "T";
export type StateCandidate = MarketState | "HOLD";
export interface MarketStateLabeled { date: IsoDate; state: MarketState; candidate: StateCandidate; ruleVersion: string }
export interface PlaybookRegistered {
  playbookId: string; playbookHash: string; family: string; title: string; sources: string[];
  dataTier: DataTier; allowedStates: MarketState[]; lifecycle: Lifecycle; batchId: string; batchHash: string;
}
export type ArmKind = "CASH" | "REFERENCE_POOL" | "LITERAL" | "INCUMBENT" | "ADAPTIVE" | "STATIC" | "CHALLENGER" | "RULE";
export interface ArmShareRow { state: MarketState; playbookId: string; share: number }
export interface ArmRegistered { armId: string; kind: ArmKind; shares: ArmShareRow[]; holdDays: number | null }

export type ScopeId = string; // "playbook:<id>" | "state_rules" | "allocation_config" | "agent"
export type ScopeStatus = "shadow" | "active" | "retired";
export type ScopeDef =
  | { kind: "playbook"; playbookId: string; playbookHash: string; status: ScopeStatus }
  | { kind: "state_rules"; ruleVersion: string }
  | { kind: "allocation_config"; configHash: string }
  | { kind: "agent"; configHash: string | null }; // null = 代理层关闭；E5 之前恒为 null
/**
 * `rulerHash` is the genesis stamp: the r1 the version lineage was founded under, copied to every child version. It is not
 * the ruler in force: that is bound per segment (SegmentStarted.rulerHash) and changed only by a RulerRevised (§8.7), which
 * changes no scope definition and so registers no version.
 */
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
export interface GateVerdict {
  proposalId: string; gate: GateName; date: IsoDate; outcome: GateOutcome; reasons: string[];
  stats: Record<string, number | null>; alphaUsed: number | null; trialIndex: number | null; prediction: Prediction | null;
}
export interface Promotion { proposalId: string; scope: ScopeId; fromVersionId: string; toVersionId: string; effectiveDate: IsoDate }
export interface Rollback {
  scope: ScopeId; fromVersionId: string; toVersionId: string; effectiveDate: IsoDate; cause: "OBSERVATION" | "MONITOR"; proposalId: string | null;
}
export type MonitorId = "OBSERVATION" | "AGENT_VS_RULE" | "ADAPTIVE_VS_STATIC" | "INCUMBENT_VS_CASH" | "ROLLBACK_COUNT"
  | "DIVERGENCE" | "PAPER_RISK_GATE" | "INCOMPLETE_RATE";
export interface MonitorChecked {
  monitor: MonitorId; date: IsoDate; status: "UNARMED" | "ARMED" | "TRIGGERED" | "NOT_APPLICABLE" | "RECOVERED";
  armedDays: number; stat: { n: number; mean: number; z: number } | null; action: string | null;
}
export type FreezeKind = "SLOW_LOOP" | "ALLOCATION" | "PROMOTIONS" | "GATES";
export interface EvolutionFrozen { kind: FreezeKind; on: boolean; cause: MonitorId | "MANUAL"; by: string | null; date: IsoDate }
export interface AllocationFrozen {
  effectiveDate: IsoDate; versionId: string; mode: "ADAPTIVE" | "STATIC" | "FROZEN";
  adaptive: AllocationState; static: AllocationState; applied: AllocationState; configHash: string; basis: { segment: IsoDate; head: string };
}
export interface SealedAccessed { proposalId: string; scope: ScopeId; roles: ("SEALED" | "FORWARD_SEALED")[]; ranges: [IsoDate, IsoDate][]; date: IsoDate }
/**
 * `addendum4Hash` / `addendum5Hash` (final review I2): the r1-e4 and r1-e5 in force for an evolution segment (r1-e5 null
 * while unsigned), bound like r1-e3's `addendumHash`; absent on ledgers that have no addenda (replay).
 */
export interface SegmentStarted {
  date: IsoDate; rulerHash: string; addendumHash: string; addendum4Hash?: string; addendum5Hash?: string | null; datasetHash: string; stateRuleVersion: string; env: Env;
}
export interface ExecutionRef { date: IsoDate; port: "SHADOW" | "PAPER"; receipt: string; instructionHash: string }
export interface Notice { date: IsoDate; level: "INFO" | "WARN"; code: string; text: string }

export type LlmRole = "PROPOSER" | "AGENT" | "ATTRIBUTOR";
export interface LlmUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number }
export interface LlmRunRecorded {
  runId: string; role: LlmRole; date: IsoDate; inputHash: string; presetHash: string; harnessVersion: string;
  requestedModel: string; responseModels: string[] | null; usage: LlmUsage; costCny: number | null;
  outcome: "SUBMITTED" | "NO_SUBMISSION" | "ERROR"; outputHash: string | null; recording: string; // 录制目录相对路径
}
export interface HiddenReplayGranted { grantId: string; proposalId: string; playbookHashes: string[]; roles: DataRole[]; date: IsoDate }
export interface ChallengerTableFrozen { proposalId: string; effectiveDate: IsoDate; table: AllocationState }
export interface EvidenceRecomputed {
  proposalId: string; date: IsoDate; reason: "GLOBAL_PROMOTION" | "GLOBAL_ROLLBACK" | "RULER_REVISION"; baseVersionId: string; ruleVersion: string; days: number;
}
/** The signed ruler chain a segment runs under: r1 and the r1-e3, r1-e4 and r1-e5 addenda (r1-e5 null while unsigned). */
export interface RulerChain { rulerHash: string; addendumHash: string; addendum4Hash: string; addendum5Hash: string | null }
/**
 * Design §8.7: the user's signed change of the ruler chain, written by `revise-ruler` as a manual segment of the last runner
 * day `date`. From `effectiveFrom` (the next trading day) segments run under `to`; that day's segment recomputes every
 * forward settlement and day score under it as revision records (old settlements stay). `signatureRef` is the archived
 * chain (bodies and signature files' content) under the namespace, `rulers/<chainKey>.json`. A later RulerRevised written
 * before the next segment supersedes it (the last one wins; `to` equal to `from` withdraws a pending change).
 */
export interface RulerRevised {
  date: IsoDate; from: RulerChain; to: RulerChain; signatureRef: string; effectiveFrom: IsoDate; by: string;
  /** Head of the development ledger replayed under `to` (or the one in force when r1 is unchanged); "none" without one. */
  devLedgerHead: string;
}
export interface AgentConfig {
  schema: "agent-config/1"; systemPrompt: string; sections: { id: string; text: string }[];
  tools: string[]; requestedModel: string; modelCutoff: IsoDate | null; reasoningEffort: "low" | "medium" | "high" | "ultra";
  maxSteps: number; maxToolCalls: number;
}
export type AgentAction = "CONFIRM" | "VETO";
export interface AgentReviewed {
  signalId: string; decisionId: string; action: AgentAction; reason: string; agentConfigHash: string;
  role: "INCUMBENT" | "CHALLENGER"; proposalId: string | null; snapshotHash: string; runId: string; requestedModel: string; responseModel: string | null;
}
export interface AgentSnapshotArchived { date: IsoDate; decisionDate: IsoDate; snapshotHash: string; path: string; signalIds: string[] }
export interface AgentUnavailable {
  date: IsoDate; agentConfigHash: string; role: "INCUMBENT" | "CHALLENGER"; proposalId: string | null;
  reason: "NO_CREDENTIAL" | "NO_RECORDING" | "BUDGET" | "NO_SUBMISSION" | "ERROR";
}
export interface ModelIdentityObserved { agentConfigHash: string; requestedModel: string; responseModel: string; date: IsoDate; previous: string | null }
export interface WeeklyReportWritten { isoWeek: string; sha256: string; path: string }
/** What the LLM proposer submits: the system fills in the rest of Proposal. */
export type ProposalDraft = Pick<Proposal, "scope" | "operator" | "diff" | "hypothesis" | "basis"> & { preregistration?: Preregistration };

export type LedgerEvent =
  | { type: "RunStarted"; payload: RunStarted }
  | { type: "SignalEmitted"; payload: Signal }
  | { type: "SignalRejected"; payload: SignalRejected }
  | { type: "OutcomeSettled"; payload: Outcome }
  | { type: "PlaybookDayScored"; payload: PlaybookDayScore }
  | { type: "ArmDayScored"; payload: ArmDayScore }
  | { type: "RunCompleted"; payload: RunCompleted }
  | { type: "MarketStateLabeled"; payload: MarketStateLabeled }
  | { type: "PlaybookRegistered"; payload: PlaybookRegistered }
  | { type: "ArmRegistered"; payload: ArmRegistered }
  | { type: "ProposalSubmitted"; payload: { proposal: Proposal } }
  | { type: "VersionRegistered"; payload: VersionRegistered }
  | { type: "DefinitionStored"; payload: DefinitionStored }
  | { type: "GateVerdict"; payload: GateVerdict }
  | { type: "Promotion"; payload: Promotion }
  | { type: "Rollback"; payload: Rollback }
  | { type: "MonitorChecked"; payload: MonitorChecked }
  | { type: "EvolutionFrozen"; payload: EvolutionFrozen }
  | { type: "AllocationFrozen"; payload: AllocationFrozen }
  | { type: "SealedAccessed"; payload: SealedAccessed }
  | { type: "SegmentStarted"; payload: SegmentStarted }
  | { type: "ExecutionRef"; payload: ExecutionRef }
  | { type: "Notice"; payload: Notice }
  | { type: "LlmRunRecorded"; payload: LlmRunRecorded }
  | { type: "HiddenReplayGranted"; payload: HiddenReplayGranted }
  | { type: "ChallengerTableFrozen"; payload: ChallengerTableFrozen }
  | { type: "EvidenceRecomputed"; payload: EvidenceRecomputed }
  | { type: "WeeklyReportWritten"; payload: WeeklyReportWritten }
  | { type: "AgentReviewed"; payload: AgentReviewed }
  | { type: "AgentSnapshotArchived"; payload: AgentSnapshotArchived }
  | { type: "AgentUnavailable"; payload: AgentUnavailable }
  | { type: "ModelIdentityObserved"; payload: ModelIdentityObserved }
  | { type: "RulerRevised"; payload: RulerRevised };
export type LedgerRecord = LedgerEvent & { seq: number; prevHash: string; hash: string };

import type { Code, IsoDate } from "#data/types.ts";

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
export type ArmKind = "CASH" | "REFERENCE_POOL" | "LITERAL";
export interface ArmShareRow { state: MarketState; playbookId: string; share: number }
export interface ArmRegistered { armId: string; kind: ArmKind; shares: ArmShareRow[]; holdDays: number | null }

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
  | { type: "ArmRegistered"; payload: ArmRegistered };
export type LedgerRecord = LedgerEvent & { seq: number; prevHash: string; hash: string };

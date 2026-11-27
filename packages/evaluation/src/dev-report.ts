import type { IsoDate } from "#data/types.ts";
import type { DataRole, Split } from "#data/split.ts";
import { visibilityOf } from "#data/split.ts";
import type { Env, Lifecycle, LedgerRecord, MarketState, Outcome, Signal, SlippageProfile } from "#ledger/types.ts";

export interface CellStats {
  signals: number; filled: number; unfillable: number; missing: number; pending: number;
  fillRate: number | null; // filled / (filled + unfillable)
  missingRate: number | null; // missing / (filled + unfillable + missing)
  meanR: number | null; meanA: number | null;
  scoredDays: number; incompleteDays: number; meanDayScore: number | null;
}
export interface ArmStats { scoredDays: number; incompleteDays: number; meanScore: number | null }
export interface DevReport {
  runId: string; rulerId: string; profile: SlippageProfile; dataCertified: boolean; env: Env;
  roles: DataRole[]; // the roles whose results are counted; other signals only show up in hiddenSignals
  batchId: string | null; batchHash: string | null; stateRuleVersion: string | null;
  stateDays: Partial<Record<MarketState, number>>;
  playbooks: Record<string, { lifecycle: Lifecycle | null; total: CellStats; byState: Partial<Record<MarketState, CellStats>> }>;
  arms: Record<string, { total: ArmStats; byState: Partial<Record<MarketState, ArmStats>> }>;
  hiddenSignals: number;
}

const STATES: readonly MarketState[] = ["UNKNOWN", "CHAOS", "IGNITION", "EXPANSION", "CLIMAX", "RETREAT", "REPAIR"];

interface CellAcc {
  signals: number; filled: number; unfillable: number; missing: number; pending: number;
  rs: number[]; as: number[]; dayScores: number[]; incompleteDays: number;
}
const newCell = (): CellAcc => ({ signals: 0, filled: 0, unfillable: 0, missing: 0, pending: 0, rs: [], as: [], dayScores: [], incompleteDays: 0 });
interface ArmAcc { scores: number[]; incompleteDays: number }
const newArm = (): ArmAcc => ({ scores: [], incompleteDays: 0 });

const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length);
const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

function finishCell(a: CellAcc): CellStats {
  return {
    signals: a.signals, filled: a.filled, unfillable: a.unfillable, missing: a.missing, pending: a.pending,
    fillRate: ratio(a.filled, a.filled + a.unfillable),
    missingRate: ratio(a.missing, a.filled + a.unfillable + a.missing),
    meanR: mean(a.rs), meanA: mean(a.as),
    scoredDays: a.dayScores.length, incompleteDays: a.incompleteDays, meanDayScore: mean(a.dayScores),
  };
}
const finishArm = (a: ArmAcc): ArmStats => ({ scoredDays: a.scores.length, incompleteDays: a.incompleteDays, meanScore: mean(a.scores) });

function bucket<T>(map: Map<MarketState, T>, state: MarketState, make: () => T): T {
  let v = map.get(state);
  if (v === undefined) map.set(state, (v = make()));
  return v;
}
function inStateOrder<T>(map: Map<MarketState, T>, finish: (v: T) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of STATES) if (map.has(s)) out[s] = finish(map.get(s) as T);
  return out;
}

/** Counts only results whose role is in `roles` (default DEV); signals outside them are tallied in hiddenSignals alone. */
export function buildDevReport(records: readonly LedgerRecord[], split: Split, roles: readonly DataRole[] = ["DEV"]): DevReport {
  const started = records.find((r) => r.type === "RunStarted");
  if (started === undefined || started.type !== "RunStarted") throw new Error("buildDevReport: ledger has no RunStarted record");
  const counted = new Set<DataRole>(roles);
  const isCounted = (d: IsoDate): boolean => counted.has(split.roleOf(d));

  const signals: Signal[] = [];
  const outcomes = new Map<string, Outcome>();
  const lifecycles = new Map<string, Lifecycle>();
  const armIds: string[] = [];
  const labels: [IsoDate, MarketState][] = [];
  const stateDays = new Map<MarketState, number>();
  let batchId: string | null = null, batchHash: string | null = null, stateRuleVersion: string | null = null;
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.push(r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
    else if (r.type === "PlaybookRegistered") {
      lifecycles.set(r.payload.playbookId, r.payload.lifecycle);
      batchId ??= r.payload.batchId;
      batchHash ??= r.payload.batchHash;
    } else if (r.type === "ArmRegistered") armIds.push(r.payload.armId);
    else if (r.type === "MarketStateLabeled") {
      labels.push([r.payload.date, r.payload.state]);
      stateRuleVersion ??= r.payload.ruleVersion;
      if (isCounted(r.payload.date)) stateDays.set(r.payload.state, (stateDays.get(r.payload.state) ?? 0) + 1);
    }
  }
  labels.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  /** The label of the latest labelled day before `D`, which is the state the replay driver used for decision day D. */
  const stateBefore = (D: IsoDate): MarketState => {
    let state: MarketState = "UNKNOWN";
    for (const [date, s] of labels) {
      if (date >= D) break;
      state = s;
    }
    return state;
  };

  const cells = new Map<string, { total: CellAcc; byState: Map<MarketState, CellAcc> }>();
  const cellOf = (id: string) => {
    let c = cells.get(id);
    if (c === undefined) cells.set(id, (c = { total: newCell(), byState: new Map() }));
    return c;
  };
  for (const id of lifecycles.keys()) cellOf(id);

  let hiddenSignals = 0;
  for (const s of signals) {
    const o = outcomes.get(s.signalId);
    const role = visibilityOf(split, o?.touchedDates ?? [s.decisionDate ?? s.signalDate]);
    cellOf(s.playbookId);
    if (!counted.has(role)) {
      hiddenSignals++;
      continue;
    }
    const c = cellOf(s.playbookId);
    for (const a of [c.total, bucket(c.byState, s.state.state, newCell)]) {
      a.signals++;
      if (o === undefined || o.status === "OPEN" || o.status === "EXIT_BLOCKED") a.pending++;
      else if (o.status === "FILLED") {
        a.filled++;
        if (o.r !== null) a.rs.push(o.r);
        if (o.a !== null) a.as.push(o.a);
      } else if (o.status === "UNFILLABLE") a.unfillable++;
      else a.missing++;
    }
  }

  const arms = new Map<string, { total: ArmAcc; byState: Map<MarketState, ArmAcc> }>();
  const armOf = (id: string) => {
    let a = arms.get(id);
    if (a === undefined) arms.set(id, (a = { total: newArm(), byState: new Map() }));
    return a;
  };
  for (const id of armIds) armOf(id);

  for (const r of records) {
    if (r.type === "PlaybookDayScored") {
      const p = r.payload;
      if (!isCounted(p.decisionDate)) continue;
      const c = cellOf(p.playbookId);
      for (const a of [c.total, bucket(c.byState, stateBefore(p.decisionDate), newCell)]) {
        if (p.status === "SCORED" && p.score !== null) a.dayScores.push(p.score);
        else a.incompleteDays++;
      }
    } else if (r.type === "ArmDayScored") {
      const p = r.payload;
      if (!isCounted(p.decisionDate)) continue;
      const arm = armOf(p.armId);
      for (const a of [arm.total, bucket(arm.byState, p.state, newArm)]) {
        if (p.status === "SCORED" && p.score !== null) a.scores.push(p.score);
        else a.incompleteDays++;
      }
    }
  }

  const playbooks: DevReport["playbooks"] = {};
  for (const id of [...cells.keys()].sort()) {
    const c = cells.get(id)!;
    playbooks[id] = {
      lifecycle: lifecycles.get(id) ?? null,
      total: finishCell(c.total),
      byState: inStateOrder(c.byState, finishCell) as DevReport["playbooks"][string]["byState"],
    };
  }
  const armsOut: DevReport["arms"] = {};
  for (const id of [...arms.keys()].sort()) {
    const a = arms.get(id)!;
    armsOut[id] = { total: finishArm(a.total), byState: inStateOrder(a.byState, finishArm) as DevReport["arms"][string]["byState"] };
  }
  const p = started.payload;
  return {
    runId: p.runId, rulerId: p.rulerId, profile: p.profile, dataCertified: p.dataCertified, env: p.env,
    roles: [...roles], batchId, batchHash, stateRuleVersion,
    stateDays: inStateOrder(stateDays, (n) => n) as DevReport["stateDays"],
    playbooks, arms: armsOut, hiddenSignals,
  };
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(2)}%`);

function cellLine(label: string, s: CellStats): string {
  return `  ${label}: signals ${s.signals}  filled ${s.filled}  unfillable ${s.unfillable}  missing ${s.missing}  pending ${s.pending}`
    + `  fillRate ${pct(s.fillRate)}  missingRate ${pct(s.missingRate)}  meanR ${pct(s.meanR)}  meanA ${pct(s.meanA)}`
    + `  scoredDays ${s.scoredDays}  incompleteDays ${s.incompleteDays}  meanDayScore ${pct(s.meanDayScore)}`;
}
function armLine(label: string, s: ArmStats): string {
  return `  ${label}: scoredDays ${s.scoredDays}  incompleteDays ${s.incompleteDays}  meanScore ${pct(s.meanScore)}`;
}

export function renderDevReport(r: DevReport): string {
  const lines = ["工程报告：不作有效性声明"];
  if (!r.dataCertified) lines.push("探索性结果：历史数据尚未认证");
  lines.push(`统计范围：${r.roles.join("、")}`);
  lines.push(`run ${r.runId}  ruler ${r.rulerId}  profile ${r.profile}  env ${r.env}`);
  lines.push(`batch ${r.batchId ?? "n/a"}  batchHash ${r.batchHash ?? "n/a"}  stateRules ${r.stateRuleVersion ?? "n/a"}`);
  lines.push(`范围外信号 ${r.hiddenSignals}`);
  lines.push("状态天数");
  for (const [s, n] of Object.entries(r.stateDays)) lines.push(`  ${s}: ${n}`);
  for (const [id, pb] of Object.entries(r.playbooks)) {
    lines.push(`打法 ${id}（${pb.lifecycle ?? "n/a"}）`);
    lines.push(cellLine("总计", pb.total));
    for (const [s, c] of Object.entries(pb.byState)) lines.push(cellLine(s, c));
  }
  for (const [id, arm] of Object.entries(r.arms)) {
    lines.push(`臂 ${id}`);
    lines.push(armLine("总计", arm.total));
    for (const [s, a] of Object.entries(arm.byState)) lines.push(armLine(s, a));
  }
  return lines.join("\n") + "\n";
}

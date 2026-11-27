import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES, visibilityOf } from "#data/split.ts";
import type { LedgerRecord, Outcome, Signal, SlippageProfile } from "#ledger/types.ts";

export interface RoleStats {
  signals: number;
  filled: number;
  unfillable: number;
  missing: number;
  fillRate: number | null;
  meanR: number | null;
  meanA: number | null;
}
export interface ReplayReport {
  runId: string;
  rulerId: string;
  profile: SlippageProfile;
  dataCertified: boolean;
  byPlaybook: Record<string, { visible: Partial<Record<"DEV" | "FORWARD_PUBLIC", RoleStats>>; hiddenSignals: number }>;
  rejected: number;
  pending: number;
  scoredDays: number;
  incompleteDays: number;
}

interface Acc {
  signals: number;
  filled: number;
  unfillable: number;
  missing: number;
  rs: number[];
  as: number[];
}

const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length);

export function buildReport(records: readonly LedgerRecord[], split: Split): ReplayReport {
  const started = records.find((r) => r.type === "RunStarted");
  if (started === undefined || started.type !== "RunStarted") throw new Error("buildReport: ledger has no RunStarted record");
  const signals: Signal[] = [];
  const outcomes = new Map<string, Outcome>();
  let rejected = 0;
  let scoredDays = 0;
  let incompleteDays = 0;
  const visible = (d: IsoDate): boolean => VISIBLE_ROLES.has(split.roleOf(d));
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.push(r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
    // Totals only count records in visible roles (a rejection has no decision date, so its signal date decides).
    else if (r.type === "SignalRejected") {
      if (visible(r.payload.signalDate)) rejected++;
    } else if (r.type === "PlaybookDayScored" && visible(r.payload.decisionDate)) {
      r.payload.status === "SCORED" ? scoredDays++ : incompleteDays++;
    }
  }

  const acc = new Map<string, { visible: Map<"DEV" | "FORWARD_PUBLIC", Acc>; hidden: number }>();
  let pending = 0;
  for (const s of signals) {
    let entry = acc.get(s.playbookId);
    if (entry === undefined) acc.set(s.playbookId, (entry = { visible: new Map(), hidden: 0 }));
    const o = outcomes.get(s.signalId);
    const dates = o?.touchedDates ?? [s.decisionDate ?? s.signalDate];
    const role = visibilityOf(split, dates);
    if (!VISIBLE_ROLES.has(role)) {
      entry.hidden++;
      continue;
    }
    if (o === undefined) pending++;
    const key = role as "DEV" | "FORWARD_PUBLIC";
    let a = entry.visible.get(key);
    if (a === undefined) entry.visible.set(key, (a = { signals: 0, filled: 0, unfillable: 0, missing: 0, rs: [], as: [] }));
    a.signals++;
    if (o?.status === "FILLED") {
      a.filled++;
      if (o.r !== null) a.rs.push(o.r);
      if (o.a !== null) a.as.push(o.a);
    } else if (o?.status === "UNFILLABLE") a.unfillable++;
    else if (o?.status === "MISSING") a.missing++;
  }

  const byPlaybook: ReplayReport["byPlaybook"] = {};
  for (const id of [...acc.keys()].sort()) {
    const { visible, hidden } = acc.get(id)!;
    const out: ReplayReport["byPlaybook"][string] = { visible: {}, hiddenSignals: hidden };
    for (const [role, a] of visible) {
      const denom = a.filled + a.unfillable;
      out.visible[role] = {
        signals: a.signals, filled: a.filled, unfillable: a.unfillable, missing: a.missing,
        fillRate: denom === 0 ? null : a.filled / denom, meanR: mean(a.rs), meanA: mean(a.as),
      };
    }
    byPlaybook[id] = out;
  }
  const p = started.payload;
  return { runId: p.runId, rulerId: p.rulerId, profile: p.profile, dataCertified: p.dataCertified, byPlaybook, rejected, pending, scoredDays, incompleteDays };
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(2)}%`);

export function renderReport(r: ReplayReport): string {
  const lines = ["工程报告：不作有效性声明"];
  if (!r.dataCertified) lines.push("探索性结果：历史数据尚未认证");
  lines.push(`run ${r.runId}  ruler ${r.rulerId}  profile ${r.profile}`);
  lines.push(`rejected ${r.rejected}  pending ${r.pending}  scored days ${r.scoredDays}  incomplete days ${r.incompleteDays}`);
  for (const [id, pb] of Object.entries(r.byPlaybook)) {
    lines.push(`打法 ${id}（隐藏角色信号 ${pb.hiddenSignals}）`);
    for (const [role, s] of Object.entries(pb.visible) as [string, RoleStats][]) {
      lines.push(
        `  ${role}: signals ${s.signals}  filled ${s.filled}  unfillable ${s.unfillable}  missing ${s.missing}  fillRate ${pct(s.fillRate)}  meanR ${pct(s.meanR)}  meanA ${pct(s.meanA)}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

// Section 13.2 monitors, their automatic actions and the emergency freezes (E3 Task 9). The statistics are E2's
// runMonitor, rollbackAlarm, incompleteAlarm, divergenceAlarm and nonInferiority only (monitorCheck, the E2 primitive under
// runMonitor, supplies the reported window statistic); every threshold comes from the StatsConfig passed in. Monitors read
// every role of the ledger (design 11.5). Freezes never stop signals, settlement or scoring.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { nonInferiority } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { divergenceAlarm, incompleteAlarm, monitorCheck, rollbackAlarm, runMonitor } from "#evaluation/monitors.ts";
import type { MonitorConfig } from "#evaluation/monitors.ts";
import type { SeqStat } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type {
  EvolutionFrozen, FreezeKind, LedgerEvent, LedgerRecord, MonitorChecked, MonitorId, ScopeDef, ScopeId, VersionRegistered,
} from "#ledger/types.ts";
import { ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, RULE_ARM_ID, STATIC_ARM_ID, agentConfigHashOf } from "#evolution/allocation-layer.ts";
import { agentValueAdd } from "#evolution/agent-scoring.ts";
import type { ExecutionPort } from "#evolution/execution-port.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { LOCAL_PREFIX, monitorVersion } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

export interface FreezeState { slowLoop: boolean; allocation: boolean; promotions: boolean; gates: boolean }

const FREEZE_FIELD: Record<FreezeKind, keyof FreezeState> = {
  SLOW_LOOP: "slowLoop", ALLOCATION: "allocation", PROMOTIONS: "promotions", GATES: "gates",
};

/** The last EvolutionFrozen of each kind decides; no event means not frozen. */
export function foldFreezes(records: readonly LedgerRecord[]): FreezeState {
  const s: FreezeState = { slowLoop: false, allocation: false, promotions: false, gates: false };
  for (const r of records) if (r.type === "EvolutionFrozen") s[FREEZE_FIELD[r.payload.kind]] = r.payload.on;
  return s;
}

/**
 * STATIC after an ADAPTIVE_VS_STATIC trigger until its RECOVERED check, otherwise ADAPTIVE. An ALLOCATION freeze (mode
 * FROZEN) is read from foldFreezes by the caller.
 */
export function foldAllocationMode(records: readonly LedgerRecord[]): "ADAPTIVE" | "STATIC" {
  let mode: "ADAPTIVE" | "STATIC" = "ADAPTIVE";
  for (const r of records) {
    if (r.type !== "MonitorChecked" || r.payload.monitor !== "ADAPTIVE_VS_STATIC") continue;
    if (r.payload.status === "TRIGGERED") mode = "STATIC";
    else if (r.payload.status === "RECOVERED") mode = "ADAPTIVE";
  }
  return mode;
}

export interface MonitorContext {
  records: readonly LedgerRecord[]; versions: VersionIndex; stats: StatsConfig; date: IsoDate;
  nextTradingDay: (d: IsoDate) => IsoDate; port: ExecutionPort; decisionDayIndex: (d: IsoDate) => number;
  /** The signal day of a decision day (AGENT_VS_RULE: which days had the agent layer on, as agentValueAdd reads them). */
  prevTradingDay: (d: IsoDate) => IsoDate | null;
  /**
   * §8.7 fix I2: on a ruler revision's effective day, the decision days scored before the revision. Their rescored points
   * stay in the window, but a trigger on one is historical: a Notice{WARN, MONITOR_HISTORICAL_TRIGGER} and no action.
   */
  historical?: ReadonlySet<IsoDate>;
}

/** The notice of a trigger a ruler revision revealed on an earlier decision day (text: canonicalJson({ monitor, day, stat })). */
export const MONITOR_HISTORICAL_TRIGGER = "MONITOR_HISTORICAL_TRIGGER";

/** Emergency stop or its release by a person (cause MANUAL). Only a person can release a freeze, except GATES (INCOMPLETE_RATE). */
export function manualFreeze(kind: FreezeKind, on: boolean, by: string, date: IsoDate): LedgerEvent {
  if (by.trim() === "") throw new Error("manualFreeze: by must name the person");
  return { type: "EvolutionFrozen", payload: { kind, on, cause: "MANUAL", by, date } };
}

const MONITORS: readonly MonitorId[] = [
  "OBSERVATION", "AGENT_VS_RULE", "ADAPTIVE_VS_STATIC", "INCUMBENT_VS_CASH", "ROLLBACK_COUNT", "DIVERGENCE", "PAPER_RISK_GATE", "INCOMPLETE_RATE",
];

type Status = MonitorChecked["status"];
interface Result { status: Status; armedDays: number; stat: MonitorChecked["stat"]; action: string | null; events: LedgerEvent[] }
interface ResultInput { armedDays?: number; seq?: SeqStat | null; action?: string | null; events?: LedgerEvent[] }

/**
 * The ledger cannot hold a non-finite number. A zero-variance window (z = ±∞) is written with stat null, and its n, mean and
 * the sign of z are appended to `action` so the record still shows why the monitor fired.
 */
function result(status: Status, o: ResultInput = {}): Result {
  const s = o.seq ?? null;
  const finite = s !== null && Number.isFinite(s.mean) && Number.isFinite(s.z);
  let action = o.action ?? null;
  if (s !== null && !finite) {
    const note = `n=${s.n} mean=${Number.isFinite(s.mean) ? s.mean : "non-finite"} z=${s.z > 0 ? "+inf" : s.z < 0 ? "-inf" : "nan"}`;
    action = action === null ? note : `${action} ${note}`;
  }
  return { status, armedDays: o.armedDays ?? 0, stat: finite ? { n: s.n, mean: s.mean, z: s.z } : null, action, events: o.events ?? [] };
}

/** Index of this monitor's last MonitorChecked (optionally of one status) in `records`; -1 if none. */
function lastCheck(records: readonly LedgerRecord[], m: MonitorId, status?: Status): number {
  return records.findLastIndex((r) => r.type === "MonitorChecked" && r.payload.monitor === m && (status === undefined || r.payload.status === status));
}

interface ArmPoint { date: IsoDate; score: number | null; at: number }

/** Base-profile day scores of one arm in ledger order (`at` = record index); a repeated decision day is a broken ledger. */
function armSeries(records: readonly LedgerRecord[], armId: string): ArmPoint[] {
  const out: ArmPoint[] = [];
  const seen = new Set<IsoDate>();
  records.forEach((r, at) => {
    if (r.type !== "ArmDayScored" || r.payload.armId !== armId || r.payload.profile !== "base") return;
    const p = r.payload;
    if (seen.has(p.decisionDate)) throw new Error(`monitors: ${armId} scored twice for ${p.decisionDate}`);
    seen.add(p.decisionDate);
    out.push({ date: p.decisionDate, score: p.status === "SCORED" ? p.score : null, at });
  });
  return out;
}

interface Point { value: number | null; at: number; date: IsoDate }

/**
 * Rolling monitor over a series in ledger order (null = incomplete day, skipped by runMonitor). Only a trigger on a point
 * written after this monitor's previous check is new, so each trigger is acted on exactly once, even when several decision
 * days are scored at once or a check runs without new points.
 */
function rolling(points: readonly Point[], cfg: MonitorConfig, since: number, h: { ctx: MonitorContext; monitor: MonitorId }):
  { status: "UNARMED" | "ARMED" | "TRIGGERED"; armedDays: number; stat: SeqStat | null; notes: LedgerEvent[] } {
  const diffs = points.map((p) => p.value);
  const { triggers, armedDays } = runMonitor(diffs, cfg);
  const windowOf = (from: number, to: number) => diffs.slice(from, to).filter((d): d is number => d !== null);
  const statAt = (i: number): SeqStat | null => {
    const k = triggers.indexOf(i);
    return monitorCheck(windowOf((triggers[k - 1] ?? -1) + 1, triggers[k]! + 1), cfg).stat;
  };
  const fresh = triggers.filter((i) => points[i]!.at > since);
  // §8.7 fix I2: a fresh trigger on a decision day scored before a ruler revision is reported, never acted on.
  const historical = h.ctx.historical;
  const acting = historical === undefined ? fresh : fresh.filter((i) => !historical.has(points[i]!.date));
  const notes: LedgerEvent[] = fresh.filter((i) => !acting.includes(i)).map((i): LedgerEvent => {
    const s = statAt(i);
    const stat = s === null || !Number.isFinite(s.mean) || !Number.isFinite(s.z) ? null : { n: s.n, mean: s.mean, z: s.z };
    return { type: "Notice", payload: { date: h.ctx.date, level: "WARN", code: MONITOR_HISTORICAL_TRIGGER, text: canonicalJson({ monitor: h.monitor, day: points[i]!.date, stat, n: s?.n ?? null }) } };
  });
  if (acting.length > 0) return { status: "TRIGGERED", armedDays, stat: statAt(acting[acting.length - 1]!), notes };
  const c = monitorCheck(windowOf((triggers[triggers.length - 1] ?? -1) + 1, diffs.length), cfg);
  return { status: c.armed ? "ARMED" : "UNARMED", armedDays, stat: c.stat, notes };
}

function notice(date: IsoDate, m: MonitorId, text: string): LedgerEvent {
  return { type: "Notice", payload: { date, level: "WARN", code: `MONITOR_${m}`, text } };
}

function freeze(kind: FreezeKind, on: boolean, cause: MonitorId, date: IsoDate): LedgerEvent {
  const payload: EvolutionFrozen = { kind, on, cause, by: null, date };
  return { type: "EvolutionFrozen", payload };
}

/** Distinct decision days with a recorded day score (the arming unit of the count monitors). */
function decisionDays(records: readonly LedgerRecord[]): number {
  const days = new Set<IsoDate>();
  for (const r of records) if (r.type === "PlaybookDayScored" || r.type === "ArmDayScored") days.add(r.payload.decisionDate);
  return days.size;
}

/** Decided by the gates (Task 8); summarised here: scopes in observation and rollbacks written since the last check. */
function observation(ctx: MonitorContext): Result {
  const observing = foldInFlight(ctx.records).filter((f) => f.phase === "OBSERVATION").length;
  const since = lastCheck(ctx.records, "OBSERVATION");
  const rollbacks = ctx.records.filter((r, i) => i > since && r.type === "Rollback" && r.payload.cause === "OBSERVATION").length;
  return result(rollbacks > 0 ? "TRIGGERED" : observing > 0 ? "ARMED" : "UNARMED", { action: `scopes=${observing} rollbacks=${rollbacks}` });
}

/** The action and Notice code of an AGENT_VS_RULE trigger: the agent layer is switched off from the next trading day. */
export const AGENT_LAYER_OFF = "AGENT_LAYER_OFF";

/** Ledger index of the last base-profile ArmDayScored row of `armId` per decision date. */
function armIndex(records: readonly LedgerRecord[], armId: string): Map<IsoDate, number> {
  const out = new Map<IsoDate, number>();
  records.forEach((r, at) => {
    if (r.type === "ArmDayScored" && r.payload.armId === armId && r.payload.profile === "base") out.set(r.payload.decisionDate, at);
  });
  return out;
}

/**
 * NOT_APPLICABLE while the agent layer is off (no agent scope, or a null configuration in the current version). With it on,
 * runMonitor over the agent value-add (agentValueAdd: arm:incumbent − arm:rule on the decision days whose signal day had the
 * layer on; incomplete days are skipped, not armed), from the effective date of the configuration in force (E5 Task 9: the
 * window restarts at each agent configHash change). A new trigger writes a MONITOR version with agent.configHash null,
 * effective nextTradingDay(date), and Notice{WARN, AGENT_LAYER_OFF}; if the agent in force came from an agent-scope
 * proposal still in OBSERVATION, also Rollback{cause MONITOR} for that proposal (gates.ts's SCOPE_CHANGED guard then keeps
 * an observation ROLLBACK from re-installing it). Only a new agent-scope proposal through the gates switches it back on.
 */
function agentVsRule(ctx: MonitorContext): Result {
  const { records, stats, date } = ctx;
  const cur = ctx.versions.current();
  const agent = cur.scopes.agent;
  if (agent === undefined || agent.kind !== "agent" || agent.configHash === null) return result("NOT_APPLICABLE");
  const inc = armIndex(records, INCUMBENT_ARM_ID), rule = armIndex(records, RULE_ARM_ID);
  // Ruling (E5 Task 9): the window restarts at the effective date of each agent configHash change. The monitor judges the
  // agent in force: only decision days whose signal day is on or after the day the current configuration took effect
  // (the version that switched the agent scope to it) count, so a new agent never pays for its predecessor's days.
  const all = ctx.versions.versions;
  let since = all.length - 1;
  while (since > 0 && agentConfigHashOf(all[since - 1]!) === agent.configHash) since -= 1;
  const from = all[since]!.effectiveDate;
  const points = agentValueAdd(records, ctx.prevTradingDay)
    .filter((d) => { const t = ctx.prevTradingDay(d.date); return t !== null && t >= from; })
    .map((d) => ({ value: d.complete ? d.score : null, at: Math.max(inc.get(d.date)!, rule.get(d.date)!), date: d.date }))
    .sort((x, y) => x.at - y.at);
  const r = rolling(points, stats.monitor, lastCheck(records, "AGENT_VS_RULE"), { ctx, monitor: "AGENT_VS_RULE" });
  if (r.status !== "TRIGGERED") return result(r.status, { armedDays: r.armedDays, seq: r.stat, events: r.notes });
  const off: ScopeDef = { kind: "agent", configHash: null };
  const v = monitorVersion(cur, { agent: off }, ctx.nextTradingDay(date));
  const events: LedgerEvent[] = [...r.notes, { type: "VersionRegistered", payload: v }];
  const observing = foldInFlight(records).find((f) => f.phase === "OBSERVATION" && f.proposal.scope === "agent"
    && canonicalJson(f.proposal.newDef) === canonicalJson(agent));
  if (observing !== undefined) {
    events.push({ type: "Rollback", payload: {
      scope: "agent", fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate: v.effectiveDate, cause: "MONITOR", proposalId: observing.proposal.proposalId,
    } });
  }
  events.push({ type: "Notice", payload: {
    date, level: "WARN", code: AGENT_LAYER_OFF,
    text: `agent layer significantly worse than the rule arm: agent ${agent.configHash} switched off from ${v.effectiveDate}; only a new agent_patch through the gates switches it back on`,
  } });
  return result("TRIGGERED", { armedDays: r.armedDays, seq: r.stat, action: AGENT_LAYER_OFF, events });
}

function adaptiveVsStatic(ctx: MonitorContext): Result {
  const { records, stats, date } = ctx;
  const adaptive = new Map(armSeries(records, ADAPTIVE_ARM_ID).map((p) => [p.date, p]));
  const pairs: { date: IsoDate; a: ArmPoint; s: ArmPoint; at: number }[] = [];
  for (const s of armSeries(records, STATIC_ARM_ID)) {
    const a = adaptive.get(s.date);
    if (a !== undefined) pairs.push({ date: s.date, a, s, at: Math.max(a.at, s.at) });
  }
  pairs.sort((x, y) => x.at - y.at);
  const points = pairs.map((p) => ({ value: p.a.score !== null && p.s.score !== null ? p.a.score - p.s.score : null, at: p.at, date: p.date }));
  // runMonitor's window restarts after its last trigger, so after RECOVERED the rolling check resumes on the days since
  // that trigger (the static period included); triggers that fell while STATIC were consumed by those checks.
  const r = rolling(points, stats.monitor, lastCheck(records, "ADAPTIVE_VS_STATIC"), { ctx, monitor: "ADAPTIVE_VS_STATIC" });
  if (foldAllocationMode(records) === "STATIC") {
    // Decision 9: after the switch, nonInferiority(static, adaptive) on the days scored since; NONINFERIOR switches back.
    const switchedAt = lastCheck(records, "ADAPTIVE_VS_STATIC", "TRIGGERED");
    const after = pairs.filter((p) => p.at > switchedAt);
    const daily = (p: ArmPoint): DailyScore => ({ date: p.date, score: p.score, complete: p.score !== null });
    const ni = nonInferiority(after.map((p) => daily(p.s)), after.map((p) => daily(p.a)), stats.nonInferiority);
    const seq = ni.stat;
    if (ni.verdict === "NONINFERIOR") return result("RECOVERED", { armedDays: r.armedDays, seq, action: "ALLOCATION_ADAPTIVE", events: r.notes });
    return result(ni.verdict === "NOT_SHOWN" ? "ARMED" : "UNARMED", { armedDays: r.armedDays, seq, action: "ALLOCATION_STATIC_HELD", events: r.notes });
  }
  if (r.status !== "TRIGGERED") return result(r.status, { armedDays: r.armedDays, seq: r.stat, events: r.notes });
  return result("TRIGGERED", {
    armedDays: r.armedDays, seq: r.stat, action: "ALLOCATION_STATIC",
    events: [...r.notes, notice(date, "ADAPTIVE_VS_STATIC", "adaptive allocation significantly worse than static: applied table switches to static; adaptive keeps running in shadow")],
  });
}

function incumbentVsCash(ctx: MonitorContext): Result {
  const { records, stats, date } = ctx;
  const points = armSeries(records, INCUMBENT_ARM_ID).map((p) => ({ value: p.score, at: p.at, date: p.date }));
  const r = rolling(points, stats.monitor, lastCheck(records, "INCUMBENT_VS_CASH"), { ctx, monitor: "INCUMBENT_VS_CASH" });
  if (r.status !== "TRIGGERED") return result(r.status, { armedDays: r.armedDays, seq: r.stat, events: r.notes });
  // Decision 10: one MONITOR version moves every active playbook scope to shadow; `previous` keeps the active definitions.
  const cur = ctx.versions.current();
  const changes: Record<ScopeId, ScopeDef> = {};
  for (const [id, def] of Object.entries(cur.scopes)) if (def.kind === "playbook" && def.status === "active") changes[id] = { ...def, status: "shadow" };
  const events: LedgerEvent[] = [...r.notes];
  if (Object.keys(changes).length > 0) events.push({ type: "VersionRegistered", payload: monitorVersion(cur, changes, ctx.nextTradingDay(date)) });
  events.push(notice(date, "INCUMBENT_VS_CASH", "incumbent significantly worse than cash: every active playbook returns to shadow; each must pass the activation gates again"));
  return result("TRIGGERED", {
    armedDays: r.armedDays, seq: r.stat, action: Object.keys(changes).length > 0 ? "ALL_ACTIVE_TO_SHADOW" : "NO_ACTIVE_SCOPE", events,
  });
}

/**
 * Rollback days are decision-day indices of their effective dates (decided the trading day before). The alarm is checked
 * when a rollback is first seen, with the window anchored at the newest new rollback, so a rollback written after the
 * monitors ran (gates run after monitors) still counts in its own window. Release is manual only.
 */
function rollbackCount(ctx: MonitorContext, freezes: FreezeState): Result {
  const { records, stats, date } = ctx;
  const since = lastCheck(records, "ROLLBACK_COUNT");
  const days: number[] = [];
  let newest: number | null = null;
  records.forEach((r, i) => {
    if (r.type !== "Rollback") return;
    const d = ctx.decisionDayIndex(r.payload.effectiveDate);
    days.push(d);
    if (i > since && (newest === null || d > newest)) newest = d;
  });
  const armedDays = decisionDays(records);
  if (newest === null || !rollbackAlarm(days, newest, stats.rollbackAlarm)) return result(armedDays > 0 ? "ARMED" : "UNARMED", { armedDays });
  const events: LedgerEvent[] = [];
  if (!freezes.slowLoop) events.push(freeze("SLOW_LOOP", true, "ROLLBACK_COUNT", date));
  events.push(notice(date, "ROLLBACK_COUNT", `${stats.rollbackAlarm.count} or more rollbacks within ${stats.rollbackAlarm.windowDays} decision days: slow loop frozen until a person releases it`));
  return result("TRIGGERED", { armedDays, action: "SLOW_LOOP_FROZEN", events });
}

/**
 * Compounded incumbent day scores against the paper account over the last `window` scored days; release is manual. Only
 * days written after the last manual PROMOTIONS release count, so a person's confirmation is not overturned by the same
 * diverged days: the monitor re-arms once `window` new days have been scored.
 */
function divergence(ctx: MonitorContext, freezes: FreezeState): Result {
  const cfg = ctx.stats.divergence;
  if (cfg === null) return result("NOT_APPLICABLE");
  const releasedAt = ctx.records.findLastIndex((r) => r.type === "EvolutionFrozen" && r.payload.kind === "PROMOTIONS"
    && !r.payload.on && r.payload.cause === "MANUAL");
  const scored = armSeries(ctx.records, INCUMBENT_ARM_ID)
    .filter((p): p is ArmPoint & { score: number } => p.score !== null && p.at > releasedAt)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(-cfg.window);
  if (scored.length === 0) return result("UNARMED");
  const account = ctx.port.accountReturns(scored[0]!.date, ctx.date);
  if (account === null) return result("UNARMED");
  const byDate = new Map<IsoDate, number>();
  for (const a of account) {
    if (!Number.isFinite(a.r)) throw new RangeError(`DIVERGENCE: non-finite account return on ${a.date}`);
    byDate.set(a.date, a.r);
  }
  const pairs = scored.filter((p) => byDate.has(p.date));
  if (pairs.length < cfg.window) return result("UNARMED", { armedDays: pairs.length });
  const alarm = divergenceAlarm(pairs.map((p) => p.score), pairs.map((p) => byDate.get(p.date)!), cfg);
  if (!alarm || freezes.promotions) return result("ARMED", { armedDays: pairs.length });
  return result("TRIGGERED", {
    armedDays: pairs.length, action: "PROMOTIONS_FROZEN",
    events: [
      freeze("PROMOTIONS", true, "DIVERGENCE", ctx.date),
      notice(ctx.date, "DIVERGENCE", "day scores diverge from the paper account beyond tolerance: promotions paused until a person confirms"),
    ],
  });
}

/** M3 enforces the gate; the monitor only records it. */
function paperRiskGate(ctx: MonitorContext): Result {
  const g = ctx.port.riskGate();
  if (g === null) return result("NOT_APPLICABLE");
  return g.tripped ? result("TRIGGERED", { action: `RECORDED:${g.reason ?? "UNSPECIFIED"}` }) : result("ARMED");
}

/**
 * A decision day is incomplete when any day score of a non-retired playbook (the hash of the version in force that day) is
 * INCOMPLETE. The GATES freeze is released automatically only when this monitor set it.
 */
function incompleteRate(ctx: MonitorContext, freezes: FreezeState): Result {
  const { records, stats, date } = ctx;
  const flags = new Map<IsoDate, boolean>();
  for (const r of records) {
    if (r.type !== "PlaybookDayScored") continue;
    const p = r.payload;
    const scope = ctx.versions.at(p.decisionDate).scopes[`${LOCAL_PREFIX}${p.playbookId}`];
    // The hash in force only: a challenger or a replaced old definition shares the playbookId but is not in the version.
    if (scope === undefined || scope.kind !== "playbook" || scope.status === "retired" || scope.playbookHash !== p.playbookHash) continue;
    flags.set(p.decisionDate, (flags.get(p.decisionDate) ?? false) || p.status === "INCOMPLETE");
  }
  const series = [...flags.keys()].sort().map((d) => flags.get(d)!);
  const alarm = incompleteAlarm(series, stats.incompleteAlarm);
  const armedDays = series.length;
  if (alarm && !freezes.gates) {
    return result("TRIGGERED", { armedDays, action: "GATES_PAUSED", events: [freeze("GATES", true, "INCOMPLETE_RATE", date)] });
  }
  const lastGates = records.findLast((r) => r.type === "EvolutionFrozen" && r.payload.kind === "GATES");
  if (!alarm && freezes.gates && lastGates?.type === "EvolutionFrozen" && lastGates.payload.cause === "INCOMPLETE_RATE") {
    return result("RECOVERED", { armedDays, action: "GATES_RESUMED", events: [freeze("GATES", false, "INCOMPLETE_RATE", date)] });
  }
  return result(armedDays > 0 ? "ARMED" : "UNARMED", { armedDays });
}

/**
 * One MonitorChecked per MonitorId in a fixed order, each followed by its action events. Version changes take effect on
 * nextTradingDay(date). Call after the day's scores are written and before the gates run.
 */
export function runMonitors(context: MonitorContext): LedgerEvent[] {
  let ctx = context;
  const freezes = foldFreezes(ctx.records);
  const run: Record<MonitorId, () => Result> = {
    OBSERVATION: () => observation(ctx),
    AGENT_VS_RULE: () => agentVsRule(ctx),
    ADAPTIVE_VS_STATIC: () => adaptiveVsStatic(ctx),
    INCUMBENT_VS_CASH: () => incumbentVsCash(ctx),
    ROLLBACK_COUNT: () => rollbackCount(ctx, freezes),
    DIVERGENCE: () => divergence(ctx, freezes),
    PAPER_RISK_GATE: () => paperRiskGate(ctx),
    INCOMPLETE_RATE: () => incompleteRate(ctx, freezes),
  };
  const out: LedgerEvent[] = [];
  for (const monitor of MONITORS) {
    const r = run[monitor]();
    out.push({ type: "MonitorChecked", payload: { monitor, date: ctx.date, status: r.status, armedDays: r.armedDays, stat: r.stat, action: r.action } });
    out.push(...r.events);
    // A later monitor's version builds on one written earlier today (AGENT_VS_RULE and INCUMBENT_VS_CASH may both fire).
    for (const e of r.events) if (e.type === "VersionRegistered") ctx = { ...ctx, versions: withVersion(ctx.versions, e.payload) };
  }
  return out;
}

/** `index` with `v` appended as its current version (v must be the child of index.current()). */
function withVersion(index: VersionIndex, v: VersionRegistered): VersionIndex {
  if (v.parentId !== index.current().versionId) throw new Error(`monitors: version ${v.versionId} does not extend ${index.current().versionId}`);
  const versions = [...index.versions, v];
  return {
    versions,
    at(date) {
      const found = versions.findLast((x) => x.effectiveDate <= date);
      return found ?? index.at(date);
    },
    current: () => v,
    ordinalOf: (id) => (id === v.versionId ? v.ordinal : index.ordinalOf(id)),
  };
}

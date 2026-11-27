// In-flight proposal state machine after G1: G2 (shadow forward evidence), promotion, the observation period and its
// per-scope rollback, concurrency caps and the global-observation hold (design 11.4). The statistics are E2's g2Decide,
// observationDecide and screenAbsolute only; every threshold comes from the StatsConfig passed in.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { g2Decide, observationDecide } from "#evaluation/decide.ts";
import type { Prediction } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenAbsolute } from "#evaluation/screens.ts";
import type { ScreenResult } from "#evaluation/screens.ts";
import type { SeqStat } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { GateName, GateOutcome, GateVerdict, LedgerEvent, LedgerRecord, Outcome, PlaybookDayScore, Proposal, ScopeId } from "#ledger/types.ts";
import { isGlobalScope, promoteScope, rollbackScope } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

export type ProposalPhase = "G0" | "G1" | "G2" | "OBSERVATION" | "DONE";
export interface InFlight { proposal: Proposal; phase: ProposalPhase; registeredOn: IsoDate; prediction: Prediction | null; promotedOn: IsoDate | null }

export class GateStateError extends Error {}

/** Phase reached by a verdict of the proposal's current gate; null keeps the phase. */
function transition(gate: GateName, outcome: GateOutcome): ProposalPhase | null {
  switch (gate) {
    case "G0": return outcome === "PASS" ? "G1" : outcome === "VETO" || outcome === "BACKLOG" ? "DONE" : null;
    case "G1": return outcome === "PASS" ? "G2" : outcome === "VETO" ? "DONE" : null;
    case "G2": return outcome === "PROMOTE" ? "OBSERVATION" : outcome === "REJECT" || outcome === "INSUFFICIENT" ? "DONE" : null;
    case "OBSERVATION": return outcome === "ROLLBACK" || outcome === "PASSED" ? "DONE" : null;
  }
}

/**
 * Every submitted proposal with its phase, in submission order. registeredOn is the submission day; the prediction is
 * the G1 PASS one; promotedOn is the day of the G2 PROMOTE verdict. A verdict for a gate other than the proposal's
 * current phase is a broken ledger and throws; verdicts without a ProposalSubmitted are ignored.
 */
export function foldInFlight(records: readonly LedgerRecord[]): InFlight[] {
  const byId = new Map<string, InFlight>();
  for (const r of records) {
    if (r.type === "ProposalSubmitted") {
      const p = r.payload.proposal;
      if (!byId.has(p.proposalId)) byId.set(p.proposalId, { proposal: p, phase: "G0", registeredOn: p.submittedOn, prediction: null, promotedOn: null });
      continue;
    }
    if (r.type !== "GateVerdict") continue;
    const v = r.payload, f = byId.get(v.proposalId);
    if (f === undefined) continue;
    if (v.gate !== f.phase) throw new GateStateError(`proposal ${v.proposalId}: ${v.gate} verdict while in phase ${f.phase}`);
    const to = transition(v.gate, v.outcome);
    if (to === null) continue;
    if (v.gate === "G1" && to === "G2") {
      if (v.prediction === null) throw new GateStateError(`proposal ${v.proposalId}: G1 PASS without a prediction`);
      f.prediction = v.prediction;
    }
    if (to === "OBSERVATION") f.promotedOn = v.date;
    f.phase = to;
  }
  return [...byId.values()];
}

interface Forward { days: PlaybookDayScore[]; outcomes: Map<string, Outcome>; violations: number }

/** Base-profile day scores of the proposal's playbook with decisionDate > after, its selected outcomes and INVALID_EXIT rejections. */
function forward(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): Forward {
  const def = f.proposal.newDef;
  if (def.kind !== "playbook") throw new GateStateError(`proposal ${f.proposal.proposalId}: E3 only evaluates playbook activations, not ${def.kind}`);
  const days: PlaybookDayScore[] = [];
  const outcomes = new Map<string, Outcome>();
  let violations = 0;
  for (const r of records) {
    if (r.type === "PlaybookDayScored") {
      const s = r.payload;
      if (s.playbookHash === def.playbookHash && s.profile === "base" && s.decisionDate > after) days.push(s);
    } else if (r.type === "OutcomeSettled" && r.payload.profile === "base") outcomes.set(r.payload.signalId, r.payload);
    else if (r.type === "SignalRejected" && r.payload.reason === "INVALID_EXIT" && r.payload.playbookHash === def.playbookHash
      && r.payload.signalDate >= after) violations += 1; // signals of day `after` decide on the next day
  }
  days.sort((a, b) => (a.decisionDate < b.decisionDate ? -1 : a.decisionDate > b.decisionDate ? 1 : 0));
  return { days, outcomes, violations };
}

function selectedOutcomes(fw: Forward): (Outcome | undefined)[] {
  return fw.days.flatMap((d) => d.selected).map((id) => fw.outcomes.get(id));
}

/**
 * Activation: the playbook's day scores after `after` against 0 on the same dates. diffSignals = selected signals of those
 * days; observed = selected signals per scored day and filled / (filled + unfillable) of them.
 */
export function challengerSeries(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): {
  challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number; observed: { signalsPerDay: number; fillRate: number };
} {
  const fw = forward(f, records, after);
  const challenger = fw.days.map((d) => ({ date: d.decisionDate, score: d.score, complete: d.status === "SCORED" }));
  const incumbent = fw.days.map((d) => ({ date: d.decisionDate, score: 0, complete: true }));
  const selected = selectedOutcomes(fw);
  const filled = selected.filter((o) => o?.status === "FILLED").length;
  const unfillable = selected.filter((o) => o?.status === "UNFILLABLE").length;
  return {
    challenger, incumbent, diffSignals: selected.length,
    observed: {
      signalsPerDay: fw.days.length > 0 ? selected.length / fw.days.length : 0,
      fillRate: filled + unfillable > 0 ? filled / (filled + unfillable) : 0,
    },
  };
}

function forwardScreens(f: InFlight, records: readonly LedgerRecord[], after: IsoDate, stats: StatsConfig): ScreenResult {
  const fw = forward(f, records, after);
  const selected = selectedOutcomes(fw);
  const filled = selected.filter((o) => o?.status === "FILLED");
  return screenAbsolute({
    violations: fw.violations,
    scores: fw.days.flatMap((d) => (d.status === "SCORED" && d.score !== null ? [d.score] : [])),
    exposure: {
      filled: filled.length, unfillable: selected.filter((o) => o?.status === "UNFILLABLE").length,
      exitBlocked: filled.filter((o) => o!.blockedDays > 0).length,
    },
  }, stats.screens);
}

export interface GateContext {
  records: readonly LedgerRecord[]; versions: VersionIndex; stats: StatsConfig; date: IsoDate;
  nextTradingDay: (d: IsoDate) => IsoDate; gatesPaused: boolean; promotionsPaused: boolean; slowLoopFrozen: boolean;
}

/** True while `date` is within `days` trading days from effectiveDate (inclusive), or before the effective date. */
function withinWindow(effectiveDate: IsoDate, date: IsoDate, days: number, nextTradingDay: (d: IsoDate) => IsoDate): boolean {
  if (effectiveDate > date) return true;
  let d = effectiveDate, k = 1;
  while (d < date && k <= days) {
    d = nextTradingDay(d);
    k += 1;
  }
  return k <= days;
}

/**
 * Is a global scope in its observation period? A global Promotion counts until a later Rollback of that scope; if its
 * proposal is tracked, while that proposal is in OBSERVATION; otherwise (a promotion without a tracked proposal) for
 * stats.observation.days trading days from its effective date, inclusive, and also before it takes effect.
 */
function globalObservation(ctx: GateContext): boolean {
  const tracked = new Map(foldInFlight(ctx.records).map((f) => [f.proposal.proposalId, f]));
  const rolledBackAfter = new Map<ScopeId, number>(); // scope → index of its last Rollback
  ctx.records.forEach((r, i) => { if (r.type === "Rollback") rolledBackAfter.set(r.payload.scope, i); });
  return ctx.records.some((r, i) => {
    if (r.type !== "Promotion" || !isGlobalScope(r.payload.scope)) return false;
    if ((rolledBackAfter.get(r.payload.scope) ?? -1) > i) return false;
    const f = tracked.get(r.payload.proposalId);
    if (f !== undefined) return f.phase === "OBSERVATION";
    return withinWindow(r.payload.effectiveDate, ctx.date, ctx.stats.observation.days, ctx.nextTradingDay);
  });
}

export function canPromote(scope: ScopeId, ctx: GateContext):
  { ok: true } | { ok: false; reason: "GLOBAL_OBSERVATION" | "SLOW_LOOP_FROZEN" | "PROMOTIONS_PAUSED" } {
  void scope; // every promotion is held alike, including another promotion of a global scope under observation
  if (globalObservation(ctx)) return { ok: false, reason: "GLOBAL_OBSERVATION" };
  if (ctx.slowLoopFrozen) return { ok: false, reason: "SLOW_LOOP_FROZEN" };
  if (ctx.promotionsPaused) return { ok: false, reason: "PROMOTIONS_PAUSED" };
  return { ok: true };
}

/** May a proposal of `scope` take a G2 slot, given the proposals in `inflight` (only those in phase G2 hold slots)? */
export function canEnterG2(scope: ScopeId, inflight: readonly InFlight[], stats: StatsConfig):
  { ok: true } | { ok: false; reason: "LOCAL_CAP" | "GLOBAL_IN_FLIGHT" } {
  const global = isGlobalScope(scope);
  const held = inflight.filter((f) => f.phase === "G2" && isGlobalScope(f.proposal.scope) === global).length;
  if (global) return held >= stats.concurrency.global ? { ok: false, reason: "GLOBAL_IN_FLIGHT" } : { ok: true };
  return held >= stats.concurrency.local ? { ok: false, reason: "LOCAL_CAP" } : { ok: true };
}

/** Statistic fields of a verdict; non-finite values (a zero standard error) are written as null. */
function statFields(n: number | null, stat: SeqStat | null, look: number | null, extra: Record<string, number | null> = {}): Record<string, number | null> {
  const fin = (x: number | null | undefined): number | null => (x === null || x === undefined || !Number.isFinite(x) ? null : x);
  const out: Record<string, number | null> = { n, look, mean: fin(stat?.mean), se: fin(stat?.se), z: fin(stat?.z) };
  for (const [k, v] of Object.entries(extra)) out[k] = fin(v);
  return out;
}

const sameDef = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/**
 * One day of gate work, in this order: observation verdicts (with rollbacks), then G2 verdicts (with promotions) in G1
 * PASS order. Returns GateVerdict, VersionRegistered, Promotion and Rollback events; every version change takes effect
 * on nextTradingDay(date). gatesPaused writes PAUSED without deciding; slowLoopFrozen and promotionsPaused only hold
 * promotions (DEFERRED), never rollbacks.
 */
export function advanceGates(ctx: GateContext): LedgerEvent[] {
  const { stats, date } = ctx;
  const inflight = foldInFlight(ctx.records);
  const out: LedgerEvent[] = [];
  const effectiveDate = ctx.nextTradingDay(date);
  let cur = ctx.versions.current();
  const write = (f: InFlight, gate: GateName, outcome: GateOutcome, reasons: string[], st: Record<string, number | null> = {},
    alphaUsed: number | null = null): void => {
    const payload: GateVerdict = { proposalId: f.proposal.proposalId, gate, date, outcome, reasons, stats: st, alphaUsed, trialIndex: null, prediction: null };
    out.push({ type: "GateVerdict", payload });
  };

  for (const f of inflight) {
    if (f.phase !== "OBSERVATION") continue;
    if (ctx.gatesPaused) { write(f, "OBSERVATION", "PAUSED", ["GATES_PAUSED"]); continue; }
    const s = challengerSeries(f, ctx.records, f.promotedOn!);
    const d = observationDecide(s.challenger, s.incumbent, stats.observation);
    const st = statFields(d.stat?.n ?? null, d.stat, d.look);
    if (d.verdict !== "ROLLBACK") {
      write(f, "OBSERVATION", d.verdict, d.verdict === "PAUSED" ? ["EXCLUDED_RATIO"] : [], st, stats.observation.alpha);
      continue;
    }
    const scope = f.proposal.scope;
    // Guard against a double rollback: only undo the promoted definition if it is still the one in force.
    if (!sameDef(cur.scopes[scope], f.proposal.newDef)) {
      write(f, "OBSERVATION", "ROLLBACK", ["SCOPE_CHANGED"], st, stats.observation.alpha);
      continue;
    }
    write(f, "OBSERVATION", "ROLLBACK", [], st, stats.observation.alpha);
    const v = rollbackScope(cur, scope, { effectiveDate, proposalId: f.proposal.proposalId });
    out.push({ type: "VersionRegistered", payload: v });
    out.push({ type: "Rollback", payload: { scope, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate, cause: "OBSERVATION", proposalId: f.proposal.proposalId } });
    cur = v;
  }

  // G2 slots go by G1 PASS order, so a proposal holding a slot is never displaced by one that passed G1 later.
  const g1Pass = new Map<string, number>();
  ctx.records.forEach((r, i) => {
    if (r.type === "GateVerdict" && r.payload.gate === "G1" && r.payload.outcome === "PASS") g1Pass.set(r.payload.proposalId, i);
  });
  const g2 = inflight.filter((f) => f.phase === "G2").sort((a, b) => g1Pass.get(a.proposal.proposalId)! - g1Pass.get(b.proposal.proposalId)!);
  const admitted: InFlight[] = [];
  let globalPromotedToday = false;
  for (const f of g2) {
    if (ctx.gatesPaused) { write(f, "G2", "PAUSED", ["GATES_PAUSED"]); continue; }
    const slot = canEnterG2(f.proposal.scope, admitted, stats);
    if (!slot.ok) { write(f, "G2", "CONTINUE", [slot.reason]); continue; }
    admitted.push(f);

    const s = challengerSeries(f, ctx.records, f.registeredOn);
    const d = g2Decide({
      challenger: s.challenger, incumbent: s.incumbent, diffSignals: s.diffSignals,
      screens: forwardScreens(f, ctx.records, f.registeredOn, stats), prediction: f.prediction!, observed: s.observed,
    }, stats.g2WithReplay);
    const st = statFields(d.n, d.stat, d.look, { boundary: d.boundary, diffSignals: s.diffSignals, signalsPerDay: s.observed.signalsPerDay, fillRate: s.observed.fillRate });
    if (d.verdict !== "PROMOTE") { write(f, "G2", d.verdict, [d.reason], st, stats.g2WithReplay.alpha); continue; }

    const can = globalPromotedToday ? { ok: false as const, reason: "GLOBAL_OBSERVATION" as const } : canPromote(f.proposal.scope, ctx);
    if (!can.ok) { write(f, "G2", "DEFERRED", [can.reason], st, stats.g2WithReplay.alpha); continue; }
    write(f, "G2", "PROMOTE", [d.reason], st, stats.g2WithReplay.alpha);
    const v = promoteScope(cur, f.proposal.scope, f.proposal.newDef, { proposalId: f.proposal.proposalId, effectiveDate });
    out.push({ type: "VersionRegistered", payload: v });
    out.push({ type: "Promotion", payload: { proposalId: f.proposal.proposalId, scope: f.proposal.scope, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate } });
    cur = v;
    if (isGlobalScope(f.proposal.scope)) globalPromotedToday = true;
  }
  return out;
}

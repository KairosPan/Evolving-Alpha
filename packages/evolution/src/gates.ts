// In-flight proposal state machine after G1: G2 (shadow forward evidence), promotion, the observation period and its
// per-scope rollback, concurrency caps and the global-observation hold (design 11.4). The statistics are E2's g2Decide,
// observationDecide, nonInferiority and the screens only; every threshold comes from the StatsConfig passed in. The forward
// pairs come from challenger-arms.ts (E4 Task 6): activation against cash, local new against old, global arm against arm.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { g2Decide, nonInferiority, observationDecide } from "#evaluation/decide.ts";
import type { Decision, G2Config, Prediction } from "#evaluation/decide.ts";
import type { ScreenResult } from "#evaluation/screens.ts";
import type { SeqStat } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { AgentConfig, DefinitionStored, GateName, GateOutcome, GateVerdict, LedgerEvent, LedgerRecord, Proposal, ScopeDef, ScopeId } from "#ledger/types.ts";
import { challengerSeries, g2Entry, g2Screens } from "#evolution/challenger-arms.ts";
import { agentG2Series } from "#evolution/agent-scoring.ts";
import type { G2Series } from "#evolution/challenger-arms.ts";
import { isGlobalScope, promoteScope, rollbackScope } from "#evolution/versions.ts";
import { EVIDENCE_ERROR, EVIDENCE_FAILURE_NOTICE, errorName, isEvidenceError } from "#evolution/evidence-errors.ts";
import type { VersionIndex } from "#evolution/versions.ts";

// The E3 entry point, now for every kind of proposal.
export { challengerSeries };
export type { G2Series };

export type ProposalPhase = "G0" | "G1" | "G2" | "OBSERVATION" | "DONE";
export interface InFlight { proposal: Proposal; phase: ProposalPhase; registeredOn: IsoDate; prediction: Prediction | null; promotedOn: IsoDate | null }

export class GateStateError extends Error {}

/**
 * Phase reached by a verdict of the proposal's current gate; null keeps the phase. A NO_REPLAY proposal skips G1 (design
 * §11.3): its G0 PASS goes straight to G2, with no hidden replay, no sealed read and no trial.
 */
function transition(gate: GateName, outcome: GateOutcome, channel: Proposal["channel"]): ProposalPhase | null {
  switch (gate) {
    case "G0": return outcome === "PASS" ? (channel === "NO_REPLAY" ? "G2" : "G1") : outcome === "VETO" || outcome === "BACKLOG" ? "DONE" : null;
    case "G1": return outcome === "PASS" ? "G2" : outcome === "VETO" ? "DONE" : null;
    case "G2": return outcome === "PROMOTE" ? "OBSERVATION" : outcome === "REJECT" || outcome === "INSUFFICIENT" ? "DONE" : null;
    case "OBSERVATION": return outcome === "ROLLBACK" || outcome === "PASSED" ? "DONE" : null;
  }
}

/**
 * Every submitted proposal with its phase, in submission order. registeredOn is the submission day; the prediction is
 * the G1 PASS one (null for a NO_REPLAY proposal, which never has a G1); promotedOn is the day of the G2 PROMOTE verdict.
 * A verdict for a gate other than the proposal's current phase is a broken ledger and throws (a G1 verdict for a
 * NO_REPLAY proposal included); verdicts without a ProposalSubmitted are ignored.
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
    const to = transition(v.gate, v.outcome, f.proposal.channel);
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

export interface GateContext {
  records: readonly LedgerRecord[]; versions: VersionIndex; stats: StatsConfig; date: IsoDate;
  /**
   * The definition a promotion must store before its VersionRegistered (a new playbook hash, state rules or allocation
   * config); null when it is already stored or the change is a status change. Optional: without it nothing is stored
   * (gate-level tests with synthetic hashes); stepDay always passes it.
   */
  definitionFor?: (p: Proposal) => DefinitionStored | null;
  nextTradingDay: (d: IsoDate) => IsoDate; gatesPaused: boolean; promotionsPaused: boolean; slowLoopFrozen: boolean;
  /**
   * E5 Task 9: the agent configuration an agent-scope proposal puts forward (its model cutoff keeps unclean days out of its
   * pair). Required once such a proposal is in G2 or OBSERVATION; stepDay always passes it.
   */
  agentConfigFor?: (p: Proposal) => AgentConfig;
  /**
   * Final review C1: proposals whose challenger arm could not be scored today (step 2). Their G2 is REJECT EVIDENCE_ERROR,
   * their observation ROLLBACK EVIDENCE_ERROR; a forward pair that throws an evidence error here is treated the same.
   */
  evidenceFailed?: ReadonlySet<string>;
}

/** The MONITOR-rollback reason that ends an observation (E5 Task 9 ruling). */
export const MONITOR_ROLLBACK = "MONITOR_ROLLBACK";

const isAgentScope = (p: Proposal): boolean => p.scope === "agent" && p.newDef.kind === "agent";

/**
 * The forward pair and screens of a proposal: an agent-scope one from agent-scoring.ts (agentPair with its configuration;
 * challengerSeries has no agent kind), any other from challenger-arms.ts. `after` is the registration day in G2, the
 * promotion day in OBSERVATION (the agent pair takes its days from the promotion's effective date).
 */
function forwardOf(f: InFlight, ctx: GateContext, phase: "G2" | "OBSERVATION", after: IsoDate): { s: G2Series; screens: ScreenResult | null } {
  if (isAgentScope(f.proposal)) {
    if (ctx.agentConfigFor === undefined) throw new GateStateError(`proposal ${f.proposal.proposalId}: an agent-scope pair needs agentConfigFor`);
    const r = agentG2Series(ctx.records, f.proposal.proposalId, phase, ctx.agentConfigFor(f.proposal), ctx.stats);
    return { s: r.series, screens: r.screens };
  }
  return { s: challengerSeries(f, ctx.records, after), screens: phase === "G2" ? g2Screens(f, ctx.records, after, ctx.stats) : null };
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

/** Same basis: a playbook scope by hash (a status change by a monitor does not move it), any other scope by definition. */
function sameBasis(a: ScopeDef | undefined, b: ScopeDef | undefined): boolean {
  if (a?.kind === "playbook" && b?.kind === "playbook") return a.playbookHash === b.playbookHash;
  return sameDef(a, b);
}

/** g2Decide verdicts that stand for an ablation too: not a look, paused, past the horizon, harm, or before the minimum. */
const ABLATE_KEEPS = new Set(["NOT_A_LOOK_DAY", "EXCLUDED_RATIO", "BEYOND_HORIZON", "HARM", "MIN_DURATION"]);

/**
 * The G2 decision of one proposal on its column: NO_REPLAY → g2Decide(g2NoReplay) without a prediction; WITH_REPLAY →
 * g2Decide(g2WithReplay) with the G1 prediction (E3). An `ablate` (decision 4) first takes g2Decide's harm boundary and
 * minimum; on a look day past the minimum it is decided by nonInferiority(incumbent, challenger): NONINFERIOR with the
 * screens passing promotes ("NONINFERIOR"), otherwise CONTINUE, or INSUFFICIENT at the horizon. `alpha` is the alpha the
 * verdict used; `extra` adds the non-inferiority upper bound.
 */
function g2Verdict(f: InFlight, s: G2Series, screens: ScreenResult, stats: StatsConfig): { d: Decision; alpha: number; extra: Record<string, number | null> } {
  const noReplay = f.proposal.channel === "NO_REPLAY";
  // §11.2: the preregistration (minDays, minDiffSignals, maxDays; G0 refuses a looser one) overrides the column's values,
  // the boundary schedule included.
  const cfg: G2Config = { ...(noReplay ? stats.g2NoReplay : stats.g2WithReplay), ...f.proposal.preregistration };
  if (!noReplay && f.prediction === null) throw new GateStateError(`proposal ${f.proposal.proposalId}: a WITH_REPLAY proposal in G2 without a prediction`);
  const d = g2Decide({
    challenger: s.challenger, incumbent: s.incumbent, diffSignals: s.diffSignals, screens, observed: s.observed,
    ...(noReplay ? {} : { prediction: f.prediction! }),
  }, cfg);
  if (f.proposal.operator !== "ablate" || ABLATE_KEEPS.has(d.reason)) return { d, alpha: cfg.alpha, extra: {} };
  const ni = nonInferiority(s.incumbent, s.challenger, stats.nonInferiority);
  const extra = { niUpper: ni.upper };
  if (ni.verdict === "NONINFERIOR" && screens.pass) return { d: { ...d, verdict: "PROMOTE", reason: "NONINFERIOR" }, alpha: stats.nonInferiority.alpha, extra };
  const verdict = d.n >= cfg.maxDays ? "INSUFFICIENT" : "CONTINUE";
  return { d: { ...d, verdict, reason: verdict === "INSUFFICIENT" ? "MAX_DAYS" : `NI_${ni.verdict}` }, alpha: stats.nonInferiority.alpha, extra };
}

/**
 * One day of gate work (a promotion writes DefinitionStored from ctx.definitionFor, VersionRegistered, Promotion), in this order: observation verdicts (with rollbacks), then G2 verdicts (with promotions) in the
 * order the proposals entered G2, each on its column (g2Verdict). Returns GateVerdict, VersionRegistered, Promotion and Rollback events; every version change takes effect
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
  const failedWith = new Map<string, string>();
  /** The forward pair, or null when it throws an evidence error or step 2 could not score the proposal's arm today. */
  const forward = (f: InFlight, phase: "G2" | "OBSERVATION", after: IsoDate): { s: G2Series; screens: ScreenResult | null } | null => {
    if (ctx.evidenceFailed?.has(f.proposal.proposalId)) { failedWith.set(f.proposal.proposalId, "ArmScoring"); return null; }
    try {
      return forwardOf(f, ctx, phase, after);
    } catch (e) {
      if (!isEvidenceError(e)) throw e;
      failedWith.set(f.proposal.proposalId, errorName(e));
      return null;
    }
  };
  const noteEvidence = (f: InFlight, gate: GateName, reasons: readonly string[]): void => {
    if (!reasons.includes(EVIDENCE_ERROR)) return;
    const text = canonicalJson({ proposalId: f.proposal.proposalId, gate, reason: EVIDENCE_ERROR, error: failedWith.get(f.proposal.proposalId) ?? "Error" });
    out.push({ type: "Notice", payload: { date, level: "WARN", code: EVIDENCE_FAILURE_NOTICE, text } });
  };

  for (const f of inflight) {
    if (f.phase !== "OBSERVATION") continue;
    if (ctx.gatesPaused) { write(f, "OBSERVATION", "PAUSED", ["GATES_PAUSED"]); continue; }
    // Ruling (E5 Task 9): a monitor that rolled the proposal's definition back (AGENT_VS_RULE switching the agent off) ends
    // its observation at once, ROLLBACK MONITOR_ROLLBACK with no version change: the definition it watched is gone. Only
    // agentVsRule (monitor-wiring.ts) writes a Rollback{cause MONITOR} naming a proposal, and only for an agent-scope one;
    // the assertion keeps any other source from silently ending an observation.
    if (ctx.records.some((r) => r.type === "Rollback" && r.payload.cause === "MONITOR" && r.payload.proposalId === f.proposal.proposalId)) {
      if (!isAgentScope(f.proposal)) throw new GateStateError(`proposal ${f.proposal.proposalId}: a MONITOR rollback names a non-agent proposal (only AGENT_VS_RULE writes them)`);
      write(f, "OBSERVATION", "ROLLBACK", [MONITOR_ROLLBACK]);
      continue;
    }
    const fwo = forward(f, "OBSERVATION", f.promotedOn!);
    let st: Record<string, number | null> = {}, extraReasons: string[] = [];
    if (fwo === null) {
      extraReasons = [EVIDENCE_ERROR];
    } else {
      const d = observationDecide(fwo.s.challenger, fwo.s.incumbent, stats.observation);
      st = statFields(d.stat?.n ?? null, d.stat, d.look);
      if (d.verdict !== "ROLLBACK") {
        write(f, "OBSERVATION", d.verdict, d.verdict === "PAUSED" ? ["EXCLUDED_RATIO"] : [], st, stats.observation.alpha);
        continue;
      }
    }
    const alphaObs = fwo === null ? null : stats.observation.alpha;
    const scope = f.proposal.scope;
    // Guard against a double rollback: only undo the promoted definition if it is still the one in force. Identity is the
    // definition's (sameBasis: a playbook by hash), so a monitor that only moved the scope's status (INCUMBENT_VS_CASH
    // demoting it to shadow, final review I5) does not hide the rollback; a genuinely different definition does.
    const inForce = cur.scopes[scope];
    if (!sameBasis(inForce, f.proposal.newDef)) {
      write(f, "OBSERVATION", "ROLLBACK", [...extraReasons, "SCOPE_CHANGED"], st, alphaObs);
      noteEvidence(f, "OBSERVATION", extraReasons);
      continue;
    }
    // Same definition, other status: restore the definition the promotion replaced, keeping the status in force (the
    // monitor's demotion stands). `previous` would be the monitor's, i.e. the harmful definition itself.
    let to: ScopeDef | undefined;
    if (!sameDef(inForce, f.proposal.newDef)) {
      const promo = ctx.records.findLast((r) => r.type === "Promotion" && r.payload.proposalId === f.proposal.proposalId);
      const replaced = promo?.type === "Promotion" ? ctx.versions.versions.find((x) => x.versionId === promo.payload.fromVersionId)?.scopes[scope] : undefined;
      if (replaced === undefined) throw new GateStateError(`proposal ${f.proposal.proposalId}: no promotion to roll back on ${scope}`);
      to = replaced.kind === "playbook" && inForce?.kind === "playbook" ? { ...replaced, status: inForce.status } : replaced;
    }
    write(f, "OBSERVATION", "ROLLBACK", extraReasons, st, alphaObs);
    noteEvidence(f, "OBSERVATION", extraReasons);
    if (to !== undefined && sameDef(to, inForce)) continue; // already back on the replaced definition
    const v = rollbackScope(cur, scope, { effectiveDate, proposalId: f.proposal.proposalId, ...(to === undefined ? {} : { to }) });
    out.push({ type: "VersionRegistered", payload: v });
    out.push({ type: "Rollback", payload: { scope, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate, cause: "OBSERVATION", proposalId: f.proposal.proposalId } });
    cur = v;
  }

  // G2 slots go by the order of entering G2 (G1 PASS, or G0 PASS for NO_REPLAY), so a proposal holding a slot is never
  // displaced by one that entered later.
  const entered = new Map(inflight.filter((f) => f.phase === "G2").map((f) => [f.proposal.proposalId, g2Entry(ctx.records, f.proposal.proposalId)!.index]));
  const g2 = inflight.filter((f) => f.phase === "G2").sort((a, b) => entered.get(a.proposal.proposalId)! - entered.get(b.proposal.proposalId)!);
  const admitted: InFlight[] = [];
  let globalPromotedToday = false;
  for (const f of g2) {
    if (ctx.gatesPaused) { write(f, "G2", "PAUSED", ["GATES_PAUSED"]); continue; }
    const slot = canEnterG2(f.proposal.scope, admitted, stats);
    if (!slot.ok) { write(f, "G2", "CONTINUE", [slot.reason]); continue; }
    admitted.push(f);

    const fw = forward(f, "G2", f.registeredOn);
    if (fw === null) { write(f, "G2", "REJECT", [EVIDENCE_ERROR]); noteEvidence(f, "G2", [EVIDENCE_ERROR]); continue; }
    const s = fw.s, screens = fw.screens!;
    const { d, alpha, extra } = g2Verdict(f, s, screens, stats);
    const st = statFields(d.n, d.stat, d.look, { boundary: d.boundary, diffSignals: s.diffSignals, signalsPerDay: s.observed.signalsPerDay, fillRate: s.observed.fillRate, ...extra });
    if (d.verdict !== "PROMOTE") { write(f, "G2", d.verdict, [d.reason], st, alpha); continue; }

    const can = globalPromotedToday ? { ok: false as const, reason: "GLOBAL_OBSERVATION" as const } : canPromote(f.proposal.scope, ctx);
    if (!can.ok) { write(f, "G2", "DEFERRED", [can.reason], st, alpha); continue; }
    // A proposal is judged against the definition it was written for: if its scope moved since its base version (another
    // proposal of the scope promoted or rolled back meanwhile), it cannot be promoted — G2 REJECT BASE_MOVED, any column.
    const base = ctx.versions.versions.find((x) => x.versionId === f.proposal.baseVersionId)?.scopes[f.proposal.scope];
    if (!sameBasis(base, cur.scopes[f.proposal.scope])) { write(f, "G2", "REJECT", ["BASE_MOVED"], st, alpha); continue; }
    write(f, "G2", "PROMOTE", [d.reason], st, alpha);
    const stored = ctx.definitionFor?.(f.proposal) ?? null;
    if (stored !== null) out.push({ type: "DefinitionStored", payload: stored });
    const v = promoteScope(cur, f.proposal.scope, f.proposal.newDef, { proposalId: f.proposal.proposalId, effectiveDate });
    out.push({ type: "VersionRegistered", payload: v });
    out.push({ type: "Promotion", payload: { proposalId: f.proposal.proposalId, scope: f.proposal.scope, fromVersionId: cur.versionId, toVersionId: v.versionId, effectiveDate } });
    cur = v;
    if (isGlobalScope(f.proposal.scope)) globalPromotedToday = true;
  }
  return out;
}

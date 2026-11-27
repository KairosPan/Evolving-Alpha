// Agent scoring (E5 plan Task 6): the decision agent's approvals filter the rule's selection (decision 1: a vetoed slot
// scores 0 and is not refilled), arm:incumbent is the applied table on the incumbent agent's confirmed signals, arm:rule
// the same table on every rule signal, and the agent value-add is their daily difference on agent-on days. A challenger
// agent (an agent_patch in G2) gets its own arm arm:challenger:<proposalId> the same way; like every challenger arm it
// never feeds the live allocation, the monitors or the instruction. Statistics stay in E2 (callers use these series).
import type { IsoDate } from "#data/types.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts, ScreenResult } from "#evaluation/screens.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { AgentConfig, ArmDayScore, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Signal, SlippageProfile } from "#ledger/types.ts";
import { INCUMBENT_ARM_ID, RULE_ARM_ID, agentConfigHashOf, tableArmScores } from "#evolution/allocation-layer.ts";
import type { AgentScoring } from "#evolution/allocation-layer.ts";
import { challengerArmId, g2Entry } from "#evolution/challenger-arms.ts";
import type { G2Series } from "#evolution/challenger-arms.ts";
import { goLiveDate, isClean } from "#evolution/agent-snapshot.ts";
import { agentStance, approvalsFor } from "#evolution/agent-approvals.ts";
import { foldVersions } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

// approvalsFor lives in the leaf module agent-approvals.ts (read by the allocation layer too); re-exported here.
export { RULE_ARM_ID, approvalsFor };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * E0's day score with the agent's approvals (playbookDayScore's own selection; null = no filter, identical to
 * playbookDayScore). A selected signal outside `approved` keeps its slot and scores 0; no slot is refilled.
 */
export function agentPlaybookDayScore(signals: readonly Signal[], outcomes: ReadonlyMap<string, Outcome>, k: number,
  approved: ReadonlySet<string> | null): PlaybookDayResult {
  return playbookDayScore(signals, outcomes, k, approved);
}

/** Base-profile day scores of one arm by decision date (the comparison profile, as the monitors and G2 read). */
function armRows(records: readonly LedgerRecord[], armId: string): Map<IsoDate, ArmDayScore> {
  const out = new Map<IsoDate, ArmDayScore>();
  for (const r of records) {
    if (r.type !== "ArmDayScored" || r.payload.armId !== armId || r.payload.profile !== "base") continue;
    if (out.has(r.payload.decisionDate)) throw new Error(`agent scoring: ${armId} scored twice for ${r.payload.decisionDate}`);
    out.set(r.payload.decisionDate, r.payload);
  }
  return out;
}

const daily = (a: ArmDayScore): DailyScore => ({ date: a.decisionDate, score: a.score, complete: a.status === "SCORED" });

/**
 * The agent value-add: arm:incumbent − arm:rule per decision day both arms scored whose signal day had the agent layer on
 * (a non-null agent configuration in force on prevTradingDay(D), as the arms take it). A day either arm left INCOMPLETE
 * (an UNAVAILABLE incumbent, picks outside the review batch) is complete: false with a null score, so comparisons drop it.
 * Base profile, by decision date. `prevTradingDay` is not in the plan's signature (fix round 1: the arms' signal day).
 */
export function agentValueAdd(records: readonly LedgerRecord[], prevTradingDay: (d: IsoDate) => IsoDate | null): DailyScore[] {
  const versions = foldVersions(records);
  const inc = armRows(records, INCUMBENT_ARM_ID), rule = armRows(records, RULE_ARM_ID);
  const out: DailyScore[] = [];
  for (const D of [...inc.keys()].sort(cmp)) {
    const a = inc.get(D)!, b = rule.get(D);
    const t = prevTradingDay(D);
    if (b === undefined || t === null || agentConfigHashOf(versions.at(t)) === null) continue;
    const complete = a.status === "SCORED" && b.status === "SCORED";
    out.push({ date: D, score: complete ? (a.score as number) - (b.score as number) : null, complete });
  }
  return out;
}

/** The agent configuration an agent-scope proposal puts forward (its newDef). */
function proposedAgent(records: readonly LedgerRecord[], proposalId: string): string {
  const sub = records.find((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === proposalId);
  if (sub?.type !== "ProposalSubmitted") throw new Error(`agent scoring: no proposal ${proposalId}`);
  const nd = sub.payload.proposal.newDef;
  if (nd.kind !== "agent" || nd.configHash === null) throw new Error(`agent scoring: proposal ${proposalId} does not put forward an agent configuration`);
  return nd.configHash;
}

/**
 * The promotion of an agent-scope proposal (null before it): its effective date and the configuration it replaced (the
 * agent scope's `previous` in the version it registered; null when the layer was off).
 */
export function agentPromotion(records: readonly LedgerRecord[], proposalId: string): { effectiveDate: IsoDate; replaced: string | null } | null {
  const promo = records.findLast((r) => r.type === "Promotion" && r.payload.proposalId === proposalId);
  if (promo?.type !== "Promotion") return null;
  const v = records.find((r) => r.type === "VersionRegistered" && r.payload.versionId === promo.payload.toVersionId);
  const prev = v?.type === "VersionRegistered" ? v.payload.previous.agent : undefined;
  if (prev === undefined || prev === null || prev.kind !== "agent") throw new Error(`agent scoring: the promotion of ${proposalId} records no previous agent scope`);
  return { effectiveDate: promo.payload.effectiveDate, replaced: prev.configHash };
}

/**
 * Day scores of an agent challenger's arm arm:challenger:<proposalId>: the live applied table of every decision day D after
 * the proposal entered G2 (its batch reviewed in the agent phase of the entry day or later), components filtered by the
 * challenger's approvals; an UNAVAILABLE day (skipped for budget, failed), one without a stance, or one whose picks lie
 * outside the review batch is INCOMPLETE. Readiness and components as dynamicArmScores. Nothing live reads it.
 * In OBSERVATION (Task 9: the new configuration against the previous one, as E3) the arm is the side no longer in force: on a
 * decision day whose signal day is on or after the promotion's effective date it takes the replaced configuration's stance
 * (its CHALLENGER reviews under this proposal id), or no filter at all when the layer was off before (the rule arm).
 */
export function agentChallengerArmScores(records: readonly LedgerRecord[], proposalId: string, newDays: readonly PlaybookDayScore[],
  labels: ReadonlyMap<IsoDate, MarketState>, version: VersionIndex, prevTradingDay: (d: IsoDate) => IsoDate | null,
  profile: SlippageProfile, agent: AgentScoring): ArmDayScore[] {
  const hash = proposedAgent(records, proposalId);
  const entry = g2Entry(records, proposalId);
  if (entry === null) return [];
  const promo = agentPromotion(records, proposalId);
  const tables = new Map(records.flatMap((r) => (r.type === "AllocationFrozen" && r.payload.effectiveDate > entry.date ? [[r.payload.effectiveDate, r.payload.applied] as const] : [])));
  const approvals = (D: IsoDate) => {
    const t = prevTradingDay(D);
    if (promo !== null && t !== null && t >= promo.effectiveDate) {
      return promo.replaced === null ? null : agentStance(records, D, promo.replaced, "CHALLENGER", proposalId) ?? "UNAVAILABLE";
    }
    return agentStance(records, D, hash, "CHALLENGER", proposalId) ?? "UNAVAILABLE";
  };
  return tableArmScores(records, newDays, labels, version, prevTradingDay, profile, [{ armId: challengerArmId(proposalId), tables, approvals }], agent);
}

/** The Notice code of the decision days a recomputation invalidated (text: canonicalJson({ proposalId, invalidDays })). */
export const AGENT_EVIDENCE_INVALIDATED = "AGENT_EVIDENCE_INVALIDATED";

/** Decision days of `proposalId` that a recomputation (AGENT_EVIDENCE_INVALIDATED notices) declared invalid. */
export function invalidatedDays(records: readonly LedgerRecord[], proposalId: string): Set<IsoDate> {
  const out = new Set<IsoDate>();
  for (const r of records) {
    if (r.type !== "Notice" || r.payload.code !== AGENT_EVIDENCE_INVALIDATED) continue;
    const n = JSON.parse(r.payload.text) as { proposalId: string; invalidDays: IsoDate[] };
    if (n.proposalId === proposalId) for (const d of n.invalidDays) out.add(d);
  }
  return out;
}

export interface AgentPair {
  challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number;
  /** Signals each side traded on the complete paired days both sides reviewed (batch ∩ its approvals), for observed rates and screens. */
  traded: { challenger: string[]; incumbent: string[] };
}

/**
 * The pair of an agent challenger, base profile. G2 (default): its arm against arm:incumbent on the decision days after its
 * submission (registration) that both scored. OBSERVATION (Task 9, side swap): the new configuration, now arm:incumbent,
 * against arm:challenger:<proposalId>, the previous configuration (the rule arm when it was null), on the decision days
 * whose signal day is on or after the promotion's effective date. With `cfg` (the proposed configuration; the gates always
 * pass it) a day whose snapshot is not clean for it (isClean: after its model cutoff, else since go-live) never enters
 * (Review Focus 4). A day a recomputation invalidated (invalidatedDays) is incomplete. diffSignals = the batch signals on
 * which the two sides' stances differ, counted on complete paired days both reviewed (an unreviewed batch signal counts as
 * a veto; an agent that is off confirms every signal). Days either side was unavailable are incomplete in the series and
 * add no diff signals.
 */
export function agentPair(records: readonly LedgerRecord[], proposalId: string,
  o: { phase?: "G2" | "OBSERVATION"; cfg?: AgentConfig } = {}): AgentPair {
  const hash = proposedAgent(records, proposalId);
  const observing = o.phase === "OBSERVATION";
  const promo = agentPromotion(records, proposalId);
  if (observing && promo === null) throw new Error(`agent scoring: proposal ${proposalId} has no promotion to observe`);
  const sub = records.find((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === proposalId);
  const after = (sub as Extract<LedgerRecord, { type: "ProposalSubmitted" }>).payload.proposal.submittedOn;
  const armC = challengerArmId(proposalId);
  const ch = armRows(records, observing ? INCUMBENT_ARM_ID : armC), inc = armRows(records, observing ? armC : INCUMBENT_ARM_ID);
  const versions = foldVersions(records);
  const invalid = invalidatedDays(records, proposalId);
  const snaps = new Map<IsoDate, Extract<LedgerRecord, { type: "AgentSnapshotArchived" }>["payload"]>();
  for (const r of records) if (r.type === "AgentSnapshotArchived") snaps.set(r.payload.decisionDate, r.payload);
  const goLive = snaps.size === 0 ? null : goLiveDate(records);
  const challenger: DailyScore[] = [], incumbent: DailyScore[] = [], tradedC: string[] = [], tradedI: string[] = [];
  let diffSignals = 0;
  const stanceOf = (D: IsoDate, h: string | null, role: "INCUMBENT" | "CHALLENGER", id: string | null): ReadonlySet<string> | null | "NONE" => {
    if (h === null) return null; // the layer off: every batch signal passes
    const a = approvalsFor(records, D, h, role, id);
    return a === null || a === "UNAVAILABLE" ? "NONE" : a;
  };
  for (const D of [...ch.keys()].filter((d) => inc.has(d)).sort(cmp)) {
    const snap = snaps.get(D);
    if (observing) {
      if (snap === undefined || snap.date < promo!.effectiveDate) continue;
    } else if (D <= after || (promo !== null && (snap === undefined || snap.date >= promo.effectiveDate))) {
      continue; // G2 days: after registration, before the promotion took effect
    }
    if (o.cfg !== undefined && (snap === undefined || goLive === null || !isClean(snap.date, o.cfg, goLive))) continue;
    const a = daily(ch.get(D)!), b = daily(inc.get(D)!);
    if (invalid.has(D)) {
      challenger.push({ date: D, score: null, complete: false });
      incumbent.push({ date: D, score: null, complete: false });
      continue;
    }
    challenger.push(a);
    incumbent.push(b);
    if (snap === undefined || !a.complete || !b.complete) continue;
    const incHash = agentConfigHashOf(versions.at(snap.date));
    const c = observing ? stanceOf(D, incHash, "INCUMBENT", null) : stanceOf(D, hash, "CHALLENGER", proposalId);
    const i = observing ? stanceOf(D, promo!.replaced, "CHALLENGER", proposalId) : stanceOf(D, incHash, "INCUMBENT", null);
    if (c === "NONE" || i === "NONE") continue;
    for (const id of snap.signalIds) {
      const inC = c === null || c.has(id), inI = i === null || i.has(id);
      if (inC !== inI) diffSignals += 1;
      if (inC) tradedC.push(id);
      if (inI) tradedI.push(id);
    }
  }
  return { challenger, incumbent, diffSignals, traded: { challenger: tradedC, incumbent: tradedI } };
}

/**
 * The G2 (or observation) series and screens of an agent-scope proposal, from agentPair with its proposed configuration:
 * observed = the challenger side's traded signals per paired day and their fill rate (base outcomes); screens relative, as
 * a global change's (no definition changes, so no exit violations).
 */
export function agentG2Series(records: readonly LedgerRecord[], proposalId: string, phase: "G2" | "OBSERVATION", cfg: AgentConfig,
  stats: StatsConfig): { series: G2Series; screens: ScreenResult } {
  const pair = agentPair(records, proposalId, { phase, cfg });
  const outcomes = new Map<string, Outcome>();
  for (const r of records) if (r.type === "OutcomeSettled" && r.payload.profile === "base") outcomes.set(r.payload.signalId, r.payload);
  const exposure = (ids: readonly string[]): ExposureCounts => {
    const picked = ids.map((id) => outcomes.get(id));
    const filled = picked.filter((x) => x?.status === "FILLED");
    return { filled: filled.length, unfillable: picked.filter((x) => x?.status === "UNFILLABLE").length, exitBlocked: filled.filter((x) => x!.blockedDays > 0).length };
  };
  const ce = exposure(pair.traded.challenger), ie = exposure(pair.traded.incumbent);
  const days = pair.challenger.filter((d) => d.complete).length;
  const observed = { signalsPerDay: days > 0 ? pair.traded.challenger.length / days : 0, fillRate: ce.filled + ce.unfillable > 0 ? ce.filled / (ce.filled + ce.unfillable) : 0 };
  const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));
  const screens = screenRelative({
    violations: 0, challenger: usable(pair.challenger), incumbent: usable(pair.incumbent), challengerExposure: ce, incumbentExposure: ie,
  }, stats.screens);
  return { series: { challenger: pair.challenger, incumbent: pair.incumbent, diffSignals: pair.diffSignals, observed }, screens };
}

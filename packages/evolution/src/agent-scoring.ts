// Agent scoring (E5 plan Task 6): the decision agent's approvals filter the rule's selection (decision 1: a vetoed slot
// scores 0 and is not refilled), arm:incumbent is the applied table on the incumbent agent's confirmed signals, arm:rule
// the same table on every rule signal, and the agent value-add is their daily difference on agent-on days. A challenger
// agent (an agent_patch in G2) gets its own arm arm:challenger:<proposalId> the same way; like every challenger arm it
// never feeds the live allocation, the monitors or the instruction. Statistics stay in E2 (callers use these series).
import type { IsoDate } from "#data/types.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import type { AgentAction, ArmDayScore, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Signal, SlippageProfile } from "#ledger/types.ts";
import { INCUMBENT_ARM_ID, RULE_ARM_ID, agentConfigHashOf, tableArmScores } from "#evolution/allocation-layer.ts";
import type { AgentScoring } from "#evolution/allocation-layer.ts";
import { challengerArmId, g2Entry } from "#evolution/challenger-arms.ts";
import { foldVersions } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

export { RULE_ARM_ID };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * E0's day score with the agent's approvals (playbookDayScore's own selection; null = no filter, identical to
 * playbookDayScore). A selected signal outside `approved` keeps its slot and scores 0; no slot is refilled.
 */
export function agentPlaybookDayScore(signals: readonly Signal[], outcomes: ReadonlyMap<string, Outcome>, k: number,
  approved: ReadonlySet<string> | null): PlaybookDayResult {
  return playbookDayScore(signals, outcomes, k, approved);
}

/**
 * The signals one agent confirmed for decision day `decisionDate`, read from that day's agent segment (the
 * AgentSnapshotArchived whose decisionDate it is, its AgentReviewed rows by snapshotHash and the AgentUnavailable of its
 * date), matching configuration hash, role and proposal id.
 * - null: no agent run for that decision day, or a non-empty batch this agent left without any stance (no review, no
 *   unavailability) — "no agent" for this day;
 * - "UNAVAILABLE": an AgentUnavailable of this agent that day (decision 3; wins over any review);
 * - otherwise the CONFIRMed signals of the batch. A batch signal without a review counts as rejected (decisions 1 and 3:
 *   only what the agent confirmed is traded); a review of a signal outside the batch is ignored; an empty batch gives the
 *   empty set. Two stances of one agent on one signal throw.
 */
export function approvalsFor(records: readonly LedgerRecord[], decisionDate: IsoDate, agentConfigHash: string, role: "INCUMBENT" | "CHALLENGER",
  proposalId: string | null): ReadonlySet<string> | "UNAVAILABLE" | null {
  const snap = records.findLast((r) => r.type === "AgentSnapshotArchived" && r.payload.decisionDate === decisionDate);
  if (snap?.type !== "AgentSnapshotArchived") return null;
  const { date, snapshotHash, signalIds } = snap.payload;
  const mine = (p: { agentConfigHash: string; role: string; proposalId: string | null }): boolean =>
    p.agentConfigHash === agentConfigHash && p.role === role && p.proposalId === proposalId;
  if (records.some((r) => r.type === "AgentUnavailable" && r.payload.date === date && mine(r.payload))) return "UNAVAILABLE";
  if (signalIds.length === 0) return new Set();
  const batch = new Set(signalIds);
  const stance = new Map<string, AgentAction>();
  for (const r of records) {
    if (r.type !== "AgentReviewed" || r.payload.snapshotHash !== snapshotHash || !mine(r.payload) || !batch.has(r.payload.signalId)) continue;
    if (stance.has(r.payload.signalId)) throw new Error(`approvalsFor: ${agentConfigHash} (${role}) reviewed ${r.payload.signalId} twice on ${date}`);
    stance.set(r.payload.signalId, r.payload.action);
  }
  if (stance.size === 0) return null;
  return new Set([...stance].filter(([, a]) => a === "CONFIRM").map(([id]) => id));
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

/** The last runner (labelled) day before D: the day D's signals were emitted and reviewed. */
function signalDayOf(records: readonly LedgerRecord[]): (D: IsoDate) => IsoDate | null {
  const dates = [...new Set(records.flatMap((r) => (r.type === "MarketStateLabeled" ? [r.payload.date] : [])))].sort(cmp);
  return (D) => dates.findLast((d) => d < D) ?? null;
}

const daily = (a: ArmDayScore): DailyScore => ({ date: a.decisionDate, score: a.score, complete: a.status === "SCORED" });

/**
 * The agent value-add: arm:incumbent − arm:rule per decision day both arms scored whose signal day had the agent layer on
 * (a non-null agent configuration in force). A day either arm left INCOMPLETE (an UNAVAILABLE incumbent) is
 * complete: false with a null score, so comparisons drop it. Base profile, by decision date.
 */
export function agentValueAdd(records: readonly LedgerRecord[]): DailyScore[] {
  const versions = foldVersions(records), signalDay = signalDayOf(records);
  const inc = armRows(records, INCUMBENT_ARM_ID), rule = armRows(records, RULE_ARM_ID);
  const out: DailyScore[] = [];
  for (const D of [...inc.keys()].sort(cmp)) {
    const a = inc.get(D)!, b = rule.get(D);
    const t = signalDay(D);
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
 * Day scores of an agent challenger's arm arm:challenger:<proposalId>: the live applied table of every decision day D after
 * the proposal entered G2 (its batch reviewed in the agent phase of the entry day or later), components filtered by the
 * challenger's approvals; an UNAVAILABLE day (skipped for budget, failed) or one without a stance is INCOMPLETE. Readiness
 * and components as dynamicArmScores. The caller decides while it runs (G2 only; Task 9 routes it); nothing live reads it.
 */
export function agentChallengerArmScores(records: readonly LedgerRecord[], proposalId: string, newDays: readonly PlaybookDayScore[],
  labels: ReadonlyMap<IsoDate, MarketState>, version: VersionIndex, prevTradingDay: (d: IsoDate) => IsoDate | null,
  profile: SlippageProfile, agent: AgentScoring): ArmDayScore[] {
  const hash = proposedAgent(records, proposalId);
  const entry = g2Entry(records, proposalId);
  if (entry === null) return [];
  const tables = new Map(records.flatMap((r) => (r.type === "AllocationFrozen" && r.payload.effectiveDate > entry.date ? [[r.payload.effectiveDate, r.payload.applied] as const] : [])));
  return tableArmScores(records, newDays, labels, version, prevTradingDay, profile, [{
    armId: challengerArmId(proposalId), tables, approvals: (D) => approvalsFor(records, D, hash, "CHALLENGER", proposalId) ?? "UNAVAILABLE",
  }], agent);
}

/**
 * The pair of an agent challenger: its arm against arm:incumbent on the decision days both scored (base profile), and
 * diffSignals = the batch signals on which the two agents' stances differ, counted on paired days both reviewed (an
 * unreviewed batch signal counts as a veto; with the agent layer off the incumbent confirms every signal). Days either side
 * was unavailable are incomplete in the series and add no diff signals.
 */
export function agentPair(records: readonly LedgerRecord[], proposalId: string): { challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number } {
  const hash = proposedAgent(records, proposalId);
  const ch = armRows(records, challengerArmId(proposalId)), inc = armRows(records, INCUMBENT_ARM_ID);
  const versions = foldVersions(records);
  const challenger: DailyScore[] = [], incumbent: DailyScore[] = [];
  let diffSignals = 0;
  for (const D of [...ch.keys()].filter((d) => inc.has(d)).sort(cmp)) {
    challenger.push(daily(ch.get(D)!));
    incumbent.push(daily(inc.get(D)!));
    const snap = records.findLast((r) => r.type === "AgentSnapshotArchived" && r.payload.decisionDate === D);
    if (snap?.type !== "AgentSnapshotArchived") continue;
    const c = approvalsFor(records, D, hash, "CHALLENGER", proposalId);
    const incHash = agentConfigHashOf(versions.at(snap.payload.date));
    const i = incHash === null ? null : approvalsFor(records, D, incHash, "INCUMBENT", null);
    if (c === null || c === "UNAVAILABLE" || i === "UNAVAILABLE" || (incHash !== null && i === null)) continue;
    for (const id of snap.payload.signalIds) if ((i === null || i.has(id)) !== c.has(id)) diffSignals += 1;
  }
  return { challenger, incumbent, diffSignals };
}

// Global serialization and recomputation after a global change (design §11.4, E4 Task 7). At most one global proposal is
// in flight and a global promotion's observation period holds every other promotion (gates.ts, E3). On the effective day
// of a state_rules promotion or rollback, stepDay first relabels every earlier forward runner day with the rules now in
// force (old labels stay on the ledger), then writes an EvidenceRecomputed for each in-flight local proposal; from then on
// every reader takes the labels of the version in force (labels.ts). Local evidence is a fold of the ledger (playbook day
// scores, which do not depend on the state rules, filtered by labels), so recomputing it is relabelling plus refolding:
// the result equals a run that had the new rules from the start. An allocation_config change leaves local statistics
// alone; it still leaves an EvidenceRecomputed with days 0. Parts that depend on an LLM are recomputed from recorded output
// (E5 Task 9): an in-flight agent-scope proposal gets an EvidenceRecomputed whose days are the decision days
// agentInvalidations declares invalid (a changed review batch without a recording); stepDay lists them in a Notice.
import type { IsoDate } from "#data/types.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import type { EvidenceRecomputed, LedgerRecord, MarketStateLabeled, Promotion, Rollback } from "#ledger/types.ts";
import { challengerArmId, countedDays, seriesKind } from "#evolution/challenger-arms.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { agentInvalidations, isAgentProposal } from "#evolution/agent-gates.ts";
import { labelsFor, ruleVersionOf } from "#evolution/labels.ts";
import { foldVersions, isGlobalScope } from "#evolution/versions.ts";

export { labelsFor };

export class RecomputeError extends Error {}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The MarketStateLabeled to write for `newRuleVersion`: one per earlier labelled (runner) day up to `through` that has no
 * label of that version yet, in date order, from `labeler` (which must label with that version). Old labels are kept; a
 * rollback to rules that labelled a day before does not label it again.
 */
export function relabelEvents(records: readonly LedgerRecord[], newRuleVersion: string, labeler: StateLabeler, through: IsoDate): MarketStateLabeled[] {
  if (labeler.ruleVersion !== newRuleVersion) throw new RecomputeError(`the labeler uses ${labeler.ruleVersion}, not ${newRuleVersion}`);
  const have = labelsFor(records, newRuleVersion);
  const dates = new Set<IsoDate>();
  for (const r of records) if (r.type === "MarketStateLabeled" && r.payload.date <= through && !have.has(r.payload.date)) dates.add(r.payload.date);
  return [...dates].sort(cmp).map((date) => {
    const l = labeler.label(date);
    if (l.ruleVersion !== newRuleVersion || l.date !== date) throw new RecomputeError(`the labeler returned ${l.ruleVersion} for ${l.date}, not ${newRuleVersion} for ${date}`);
    return { date, state: l.state, candidate: l.candidate, ruleVersion: l.ruleVersion };
  });
}

/**
 * One EvidenceRecomputed per in-flight local proposal (a playbook scope in G2 or OBSERVATION, the phases with forward
 * evidence) after a global promotion or rollback `cause`, recorded on `date`. `records` must already hold the relabels of
 * the version the cause put in force. `baseVersionId` is that version, `ruleVersion` its state rules, and `days` the number
 * of decision days that entered or left the proposal's pair (after its registration in G2, after its promotion in
 * OBSERVATION) between the labels of the rules before and after the cause: 0 when the state rules did not change.
 */
export function recomputeInFlight(records: readonly LedgerRecord[], cause: Promotion | Rollback, date: IsoDate, k?: number,
  invalidations?: readonly { proposalId: string; invalidDays: IsoDate[] }[]): EvidenceRecomputed[] {
  if (!isGlobalScope(cause.scope)) throw new RecomputeError(`scope ${cause.scope} is not global: nothing to recompute`);
  const versions = foldVersions(records);
  const byId = (id: string) => {
    const v = versions.versions.find((x) => x.versionId === id);
    if (v === undefined) throw new RecomputeError(`version ${id} is not on the ledger`);
    return v;
  };
  const before = ruleVersionOf(byId(cause.fromVersionId)), after = ruleVersionOf(byId(cause.toVersionId));
  const reason = "cause" in cause ? "GLOBAL_ROLLBACK" : "GLOBAL_PROMOTION";
  // E5 Task 9: an agent-scope proposal's evidence is recomputed by agentInvalidations; its days are the invalidated ones.
  const agentInFlight = foldInFlight(records).some((f) => isAgentProposal(f.proposal) && (f.phase === "G2" || f.phase === "OBSERVATION"));
  if (agentInFlight && k === undefined) throw new RecomputeError("an agent-scope proposal is in flight: recomputing it needs k");
  // `invalidations`: agentInvalidations already computed by the caller (stepDay also lists the days), else computed here.
  const invalid = new Map((invalidations ?? (agentInFlight ? agentInvalidations(records, cause, k!) : [])).map((x) => [x.proposalId, x.invalidDays.length]));
  return foldInFlight(records).flatMap((f): EvidenceRecomputed[] => {
    if (f.phase !== "G2" && f.phase !== "OBSERVATION") return [];
    const invalidCount = invalid.get(f.proposal.proposalId);
    if (invalidCount !== undefined) return [{ proposalId: f.proposal.proposalId, date, reason, baseVersionId: cause.toVersionId, ruleVersion: after, days: invalidCount }];
    if (isGlobalScope(f.proposal.scope)) return [];
    let days = 0;
    if (before !== after) {
      const from = f.phase === "G2" ? f.registeredOn : f.promotedOn!;
      const was = new Set(countedDays(f, records, from, before)), now = new Set(countedDays(f, records, from, after));
      days = [...was].filter((d) => !now.has(d)).length + [...now].filter((d) => !was.has(d)).length;
    }
    return [{ proposalId: f.proposal.proposalId, date, reason, baseVersionId: cause.toVersionId, ruleVersion: after, days }];
  });
}

/**
 * §8.7: one EvidenceRecomputed{RULER_REVISION} per in-flight proposal with forward evidence (G2 or OBSERVATION) on the
 * effective day of a ruler revision that changed r1. `records` is stepDay's caliber view after step 2, so it holds the
 * revised playbook day scores and the rescored arms only. `days` is the number of decision days its pair now counts
 * (after its registration in G2, after its promotion in OBSERVATION): its counted days for an activation or local change,
 * its challenger arm's rows for a global or agent-scope change. G1 verdicts already issued stay (they are ruler-stamped
 * history); nothing here reads hidden data.
 */
export function rulerRevisionRecomputed(records: readonly LedgerRecord[], date: IsoDate, baseVersionId: string, ruleVersion: string): EvidenceRecomputed[] {
  return foldInFlight(records).flatMap((f): EvidenceRecomputed[] => {
    if (f.phase !== "G2" && f.phase !== "OBSERVATION") return [];
    const from = f.phase === "G2" ? f.registeredOn : f.promotedOn!;
    let days: number;
    if (isAgentProposal(f.proposal) || seriesKind(f.proposal) === "GLOBAL") {
      const arm = challengerArmId(f.proposal.proposalId);
      days = new Set(records.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === arm && r.payload.decisionDate > from ? [r.payload.decisionDate] : []))).size;
    } else {
      days = countedDays(f, records, from, ruleVersion).length;
    }
    return [{ proposalId: f.proposal.proposalId, date, reason: "RULER_REVISION", baseVersionId, ruleVersion, days }];
  });
}

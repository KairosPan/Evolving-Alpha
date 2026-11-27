// Trial counting and cooldown. Pure folds over the ledger records; thresholds come from the caller (EvolutionConfig).
import { canonicalJson } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { LedgerRecord, Proposal, ScopeId } from "#ledger/types.ts";

function submitted(records: readonly LedgerRecord[]): Map<string, Proposal> {
  const out = new Map<string, Proposal>();
  for (const r of records) if (r.type === "ProposalSubmitted") out.set(r.payload.proposal.proposalId, r.payload.proposal);
  return out;
}

export function quarterOf(date: IsoDate): string {
  return `${date.slice(0, 4)}Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

/**
 * Date of the first real G1 trial of every proposal of `scope`: a G1 verdict with a trialIndex, i.e. one that judged replay
 * evidence. A PAUSED or BASE_MOVED verdict (trialIndex null) revealed no data and is not a trial: it neither raises later
 * proposals' trial index nor uses the quarterly budget, and a proposal paused before its real G1 still counts once.
 */
function g1Entries(records: readonly LedgerRecord[], scope: ScopeId): Map<string, IsoDate> {
  const filed = submitted(records), out = new Map<string, IsoDate>();
  for (const r of records) {
    if (r.type !== "GateVerdict" || r.payload.gate !== "G1" || r.payload.trialIndex === null || out.has(r.payload.proposalId)) continue;
    if (filed.get(r.payload.proposalId)?.scope === scope) out.set(r.payload.proposalId, r.payload.date);
  }
  return out;
}

/** Number of proposals of this scope that already entered G1, plus one. */
export function trialIndex(records: readonly LedgerRecord[], scope: ScopeId): number {
  return g1Entries(records, scope).size + 1;
}

/** Proposals of this scope that entered G1 in the calendar quarter of `date`. */
export function trialsThisQuarter(records: readonly LedgerRecord[], scope: ScopeId, date: IsoDate): number {
  const q = quarterOf(date);
  let n = 0;
  for (const d of g1Entries(records, scope).values()) if (quarterOf(d) === q) n += 1;
  return n;
}

/** Date of a ledger record a basis reference may point at: a signal id or a record hash. */
function refDates(records: readonly LedgerRecord[], refs: readonly string[]): IsoDate[] {
  const want = new Set(refs), out: IsoDate[] = [];
  for (const r of records) {
    if (r.type === "SignalEmitted" && want.has(r.payload.signalId)) out.push(r.payload.signalDate);
    else if (want.has(r.hash)) {
      const p = r.payload as unknown as Record<string, unknown>;
      const d = p.signalDate ?? p.decisionDate ?? p.date;
      if (typeof d === "string") out.push(d);
    }
  }
  return out;
}

/**
 * Date of the latest G1 VETO / G2 REJECT of another proposal that `same` matches, if it is fewer than `windowDays` decision
 * days before `today` and `p` cites no ledger record newer than it; otherwise null.
 */
function recentRejection(records: readonly LedgerRecord[], p: Proposal, today: IsoDate, windowDays: number,
  decisionDayIndex: (d: IsoDate) => number, same: (q: Proposal) => boolean): IsoDate | null {
  const filed = submitted(records);
  let failedOn: IsoDate | null = null;
  for (const r of records) {
    if (r.type !== "GateVerdict" || r.payload.proposalId === p.proposalId) continue;
    const v = r.payload, q = filed.get(v.proposalId);
    if (q === undefined || !same(q)) continue;
    if ((v.gate === "G1" && v.outcome === "VETO") || (v.gate === "G2" && v.outcome === "REJECT")) {
      if (failedOn === null || v.date > failedOn) failedOn = v.date;
    }
  }
  if (failedOn === null || decisionDayIndex(today) - decisionDayIndex(failedOn) >= windowDays) return null;
  return refDates(records, p.basis.ledgerRefs).some((d) => d > failedOn!) ? null : failedOn;
}

/**
 * True while the latest G1 VETO / G2 REJECT of the same scope and operator is fewer than `cooldownDays` decision days old,
 * unless the proposal cites a ledger record newer than that failure.
 */
export function inCooldown(records: readonly LedgerRecord[], p: Proposal, today: IsoDate, cooldownDays: number,
  decisionDayIndex: (d: IsoDate) => number): boolean {
  return recentRejection(records, p, today, cooldownDays, decisionDayIndex, (q) => q.scope === p.scope && q.operator === p.operator) !== null;
}

/**
 * E4 decision 7: the same scope and `newDef` was rejected (G1 VETO / G2 REJECT) fewer than `windowDays` decision days ago,
 * and the proposal cites no ledger record newer than that rejection.
 */
export function isDuplicate(records: readonly LedgerRecord[], p: Proposal, today: IsoDate, windowDays: number,
  decisionDayIndex: (d: IsoDate) => number): boolean {
  const want = canonicalJson(p.newDef);
  return recentRejection(records, p, today, windowDays, decisionDayIndex, (q) => q.scope === p.scope && canonicalJson(q.newDef) === want) !== null;
}

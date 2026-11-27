// Trial counting and cooldown. Pure folds over the ledger records; thresholds come from the caller (EvolutionConfig).
import type { IsoDate } from "#data/types.ts";
import type { LedgerRecord, Operator, Proposal, ScopeId } from "#ledger/types.ts";

interface Filed { scope: ScopeId; operator: Operator }

function submitted(records: readonly LedgerRecord[]): Map<string, Filed> {
  const out = new Map<string, Filed>();
  for (const r of records) if (r.type === "ProposalSubmitted") out.set(r.payload.proposal.proposalId, { scope: r.payload.proposal.scope, operator: r.payload.proposal.operator });
  return out;
}

export function quarterOf(date: IsoDate): string {
  return `${date.slice(0, 4)}Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

/** Date of the first G1 verdict of every proposal that reached G1 in `scope`. */
function g1Entries(records: readonly LedgerRecord[], scope: ScopeId): Map<string, IsoDate> {
  const filed = submitted(records), out = new Map<string, IsoDate>();
  for (const r of records) {
    if (r.type !== "GateVerdict" || r.payload.gate !== "G1" || out.has(r.payload.proposalId)) continue;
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
 * True while the latest G1 VETO / G2 REJECT of the same scope and operator is fewer than `cooldownDays` decision days old,
 * unless the proposal cites a ledger record newer than that failure.
 */
export function inCooldown(records: readonly LedgerRecord[], p: Proposal, today: IsoDate, cooldownDays: number,
  decisionDayIndex: (d: IsoDate) => number): boolean {
  const filed = submitted(records);
  let failedOn: IsoDate | null = null;
  for (const r of records) {
    if (r.type !== "GateVerdict" || r.payload.proposalId === p.proposalId) continue;
    const v = r.payload, f = filed.get(v.proposalId);
    if (f === undefined || f.scope !== p.scope || f.operator !== p.operator) continue;
    if ((v.gate === "G1" && v.outcome === "VETO") || (v.gate === "G2" && v.outcome === "REJECT")) {
      if (failedOn === null || v.date > failedOn) failedOn = v.date;
    }
  }
  if (failedOn === null || decisionDayIndex(today) - decisionDayIndex(failedOn) >= cooldownDays) return false;
  return !refDates(records, p.basis.ledgerRefs).some((d) => d > failedOn!);
}

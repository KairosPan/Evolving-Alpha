import type { Ruler } from "#evaluation/ruler.ts";
import { rulerHash } from "#evaluation/ruler.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { LedgerRecord, Outcome, Signal } from "#ledger/types.ts";

/** Recomputes every PlaybookDayScored from the signals and outcomes in the ledger and compares exactly. */
export function verifyFold(records: readonly LedgerRecord[], ruler: Ruler): { ok: boolean; mismatches: string[] } {
  const mismatches: string[] = [];
  const first = records[0];
  if (first?.type !== "RunStarted") mismatches.push("first record is not RunStarted");
  else if (first.payload.rulerHash !== rulerHash(ruler)) mismatches.push("RunStarted.rulerHash differs from the supplied ruler");

  const outcomes = new Map<string, Outcome>();
  const signals = new Map<string, Signal[]>(); // `${playbookId}|${decisionDate}`
  for (const r of records) {
    if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
    else if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) {
      const key = `${r.payload.playbookId}|${r.payload.decisionDate}`;
      signals.set(key, [...(signals.get(key) ?? []), r.payload]);
    }
  }
  // Every (source, decision day) that is not pending must have exactly one record.
  const recorded = new Map<string, number>();
  const days = new Set<string>();
  for (const r of records) {
    if (r.type === "PlaybookDayScored") {
      const k = `${r.payload.playbookId}|${r.payload.decisionDate}`;
      recorded.set(k, (recorded.get(k) ?? 0) + 1);
      days.add(r.payload.decisionDate);
    } else if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) days.add(r.payload.decisionDate);
  }
  const playbooks = first?.type === "RunStarted" ? first.payload.sources.map((s) => s.playbookId) : [];
  const expected = new Set<string>();
  for (const id of playbooks) {
    for (const d of days) {
      const k = `${id}|${d}`;
      if (playbookDayScore(signals.get(k) ?? [], outcomes, ruler.slotsPerPlaybook).status !== "PENDING") expected.add(k);
    }
  }
  for (const k of expected) if (recorded.get(k) !== 1) mismatches.push(`${k}: expected one PlaybookDayScored, found ${recorded.get(k) ?? 0}`);
  for (const k of recorded.keys()) if (!expected.has(k)) mismatches.push(`${k}: unexpected PlaybookDayScored`);

  for (const r of records) {
    if (r.type !== "PlaybookDayScored") continue;
    const p = r.payload;
    const label = `seq ${r.seq} ${p.playbookId} ${p.decisionDate}`;
    const day = playbookDayScore(signals.get(`${p.playbookId}|${p.decisionDate}`) ?? [], outcomes, ruler.slotsPerPlaybook);
    if (day.status !== p.status) mismatches.push(`${label}: status ${p.status} recorded, ${day.status} recomputed`);
    if (day.score !== p.score) mismatches.push(`${label}: score ${p.score} recorded, ${day.score} recomputed`);
    if (day.selected.join(",") !== p.selected.join(",")) mismatches.push(`${label}: selected signals differ`);
  }
  return { ok: mismatches.length === 0, mismatches };
}

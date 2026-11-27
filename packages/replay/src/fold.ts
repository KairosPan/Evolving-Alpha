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

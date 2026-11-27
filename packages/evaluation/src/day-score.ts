import type { DayStatus, Outcome, Signal } from "#ledger/types.ts";

export interface PlaybookDayResult { status: DayStatus; score: number | null; selected: string[] }

/** Top-k signals by priority desc, code asc; unfillable picks keep their slot and score 0. */
export function playbookDayScore(signals: readonly Signal[], outcomes: ReadonlyMap<string, Outcome>, k: number): PlaybookDayResult {
  const selectedSignals = [...signals]
    .sort((x, y) => y.priority - x.priority || (x.code < y.code ? -1 : x.code > y.code ? 1 : 0))
    .slice(0, k);
  const selected = selectedSignals.map((sig) => sig.signalId);
  const picked = selectedSignals.map((sig) => outcomes.get(sig.signalId));
  if (picked.some((o) => o === undefined || o.status === "OPEN" || o.status === "EXIT_BLOCKED")) {
    return { status: "PENDING", score: null, selected };
  }
  if (picked.some((o) => o!.status === "MISSING")) return { status: "INCOMPLETE", score: null, selected };
  let score = 0;
  for (const o of picked) {
    if (o!.status !== "FILLED") continue;
    if (o!.r === null) throw new Error(`FILLED outcome ${o!.signalId} has null r`);
    score += (1 / k) * o!.r;
  }
  return { status: "SCORED", score, selected };
}

export function armDayScore(
  components: readonly { playbookId: string; share: number; day: PlaybookDayResult }[],
): { status: DayStatus; score: number | null } {
  const active = components.filter((c) => c.share > 0);
  if (active.reduce((sum, c) => sum + c.share, 0) > 1 + 1e-12) throw new Error("arm shares sum to more than 1");
  if (active.some((c) => c.day.status === "PENDING")) return { status: "PENDING", score: null };
  if (active.some((c) => c.day.status === "INCOMPLETE")) return { status: "INCOMPLETE", score: null };
  let score = 0;
  for (const c of active) score += c.share * (c.day.score as number);
  return { status: "SCORED", score };
}

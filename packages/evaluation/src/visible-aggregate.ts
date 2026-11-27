// The only door through which the proposer (E4) and its scans may read ledger results: roles outside VISIBLE_ROLES
// never contribute (design §11.5). Visibility of a signal is the strictest role among the days its result touched.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES, visibilityOf } from "#data/split.ts";
import type { LedgerRecord, Outcome, Signal } from "#ledger/types.ts";

export interface VisibleAggregate {
  byPlaybookState: Record<string, { signals: number; filled: number; sumR: number; tags: Record<string, number> }>;
  days: number;
}

/** Keys of byPlaybookState are `${playbookId}|${state}`; `days` counts distinct visible decision days. */
export function visibleAggregate(records: readonly LedgerRecord[], split: Split): VisibleAggregate {
  const signals: Signal[] = [];
  const outcomes = new Map<string, Outcome>();
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.push(r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
  }
  const byPlaybookState: VisibleAggregate["byPlaybookState"] = {};
  const days = new Set<IsoDate>();
  for (const s of signals) {
    const o = outcomes.get(s.signalId);
    const day = s.decisionDate ?? s.signalDate;
    if (!VISIBLE_ROLES.has(visibilityOf(split, o?.touchedDates ?? [day]))) continue;
    days.add(day);
    const key = `${s.playbookId}|${s.state.state}`;
    const cell = (byPlaybookState[key] ??= { signals: 0, filled: 0, sumR: 0, tags: {} });
    cell.signals++;
    if (o === undefined) continue;
    if (o.status === "FILLED") {
      cell.filled++;
      if (o.r !== null) cell.sumR += o.r;
    }
    for (const t of o.tags) cell.tags[t] = (cell.tags[t] ?? 0) + 1;
  }
  return { byPlaybookState, days: days.size };
}

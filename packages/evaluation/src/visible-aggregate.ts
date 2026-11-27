// The only door through which the proposer (E4) and its scans may read ledger results: roles outside VISIBLE_ROLES
// never contribute (design §11.5). Visibility of a signal is the strictest role among the days its result touched.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES, visibilityOf } from "#data/split.ts";
import type { LedgerRecord, MarketState, Outcome, Signal } from "#ledger/types.ts";

export interface VisibleAggregate {
  byPlaybookState: Record<string, { signals: number; filled: number; sumR: number; tags: Record<string, number> }>;
  days: number;
}

/**
 * Keys of byPlaybookState are `${playbookId}|${state}`; `days` counts distinct visible decision days. `labels` (E4 Task 7:
 * the labels of the state rules in force) re-key a signal by its signal day's label; without one it keeps its own state.
 */
export function visibleAggregate(records: readonly LedgerRecord[], split: Split, labels?: ReadonlyMap<IsoDate, MarketState>): VisibleAggregate {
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
    const key = `${s.playbookId}|${labels?.get(s.signalDate) ?? s.state.state}`;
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

export interface VisibleFilled { signalId: string; playbookHash: string; signalDate: IsoDate; r: number; tags: string[] }

/** Visible FILLED outcomes with a finite r, per playbookHash, signalDate ascending (ties by signalId); a repeated signalId counts once. */
export function visibleFilled(records: readonly LedgerRecord[], split: Split): Map<string, VisibleFilled[]> {
  const signals = new Map<string, Signal>();
  const outcomes = new Map<string, Outcome>();
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.set(r.payload.signalId, r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
  }
  const out = new Map<string, VisibleFilled[]>();
  for (const s of signals.values()) {
    const o = outcomes.get(s.signalId);
    if (o === undefined || o.status !== "FILLED" || o.r === null) continue;
    if (!VISIBLE_ROLES.has(visibilityOf(split, o.touchedDates ?? [s.decisionDate ?? s.signalDate]))) continue;
    const list = out.get(s.playbookHash) ?? [];
    list.push({ signalId: s.signalId, playbookHash: s.playbookHash, signalDate: s.signalDate, r: o.r, tags: [...o.tags] });
    out.set(s.playbookHash, list);
  }
  for (const list of out.values()) list.sort((a, b) => (a.signalDate < b.signalDate ? -1 : a.signalDate > b.signalDate ? 1 : a.signalId < b.signalId ? -1 : 1));
  return out;
}

/** Visible FILLED returns per playbookHash, signalDate ascending. */
export function visibleFilledReturns(records: readonly LedgerRecord[], split: Split): Map<string, number[]> {
  return new Map([...visibleFilled(records, split)].map(([h, l]) => [h, l.map((x) => x.r)] as const));
}

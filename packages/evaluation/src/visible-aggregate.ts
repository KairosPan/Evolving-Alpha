// The only door through which the proposer (E4) and its scans may read ledger results: roles outside VISIBLE_ROLES
// never contribute (design §11.5). Visibility of a signal is the strictest role among its signal day and the days its
// result touched (E4 Task 7: a signal emitted on a sealed day is hidden even when it is decided in a public week). The
// market-state labels a reader may use come from here too (visibleLabels), restricted to visible days.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES, visibilityOf } from "#data/split.ts";
import type { LedgerRecord, MarketState, Outcome, Signal } from "#ledger/types.ts";

export class VisibleLabelError extends Error {}

/** Is a signal visible: the strictest role over its signal day and its result's touched days (else its decision day). */
function admitted(split: Split, s: Signal, o: Outcome | undefined): boolean {
  return VISIBLE_ROLES.has(visibilityOf(split, [s.signalDate, ...(o?.touchedDates ?? [s.decisionDate ?? s.signalDate])]));
}

/**
 * The labels written with `ruleVersion` (E4 Task 7: the state rules in force, which relabel every forward day after a
 * state_rules change), on visible days only.
 */
export function visibleLabels(records: readonly LedgerRecord[], split: Split, ruleVersion: string): Map<IsoDate, MarketState> {
  const out = new Map<IsoDate, MarketState>();
  for (const r of records) {
    if (r.type === "MarketStateLabeled" && r.payload.ruleVersion === ruleVersion && VISIBLE_ROLES.has(split.roleOf(r.payload.date))) {
      out.set(r.payload.date, r.payload.state);
    }
  }
  return out;
}

/**
 * The state of an admitted signal. Without `labels`, the state it was emitted with. With them (visibleLabels), a forward
 * signal takes its signal day's label and must have one (VisibleLabelError otherwise); a development-ledger (DEV) signal
 * keeps its own state.
 */
function stateOf(s: Signal, split: Split, labels: ReadonlyMap<IsoDate, MarketState> | undefined): MarketState {
  if (labels === undefined || split.roleOf(s.signalDate) === "DEV") return s.state.state;
  const l = labels.get(s.signalDate);
  if (l === undefined) throw new VisibleLabelError(`signal ${s.signalId}: no label of the rules in force on ${s.signalDate}`);
  return l;
}

export interface VisibleAggregate {
  byPlaybookState: Record<string, { signals: number; filled: number; sumR: number; tags: Record<string, number> }>;
  days: number;
}

/**
 * Keys of byPlaybookState are `${playbookId}|${state}`; `days` counts distinct visible decision days. `labels`
 * (visibleLabels of the state rules in force) re-key a forward signal by its signal day's label (stateOf).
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
    if (!admitted(split, s, o)) continue;
    days.add(day);
    const key = `${s.playbookId}|${stateOf(s, split, labels)}`;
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

export interface VisibleFilled { signalId: string; playbookId: string; playbookHash: string; signalDate: IsoDate; state: MarketState; r: number; tags: string[] }

/**
 * Visible FILLED outcomes with a finite r, per playbookHash, signalDate ascending (ties by signalId); a repeated signalId
 * counts once. `state` is stateOf (with `labels`, the forward signal day's label of the rules in force).
 */
export function visibleFilled(records: readonly LedgerRecord[], split: Split, labels?: ReadonlyMap<IsoDate, MarketState>): Map<string, VisibleFilled[]> {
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
    if (!admitted(split, s, o)) continue;
    const list = out.get(s.playbookHash) ?? [];
    list.push({ signalId: s.signalId, playbookId: s.playbookId, playbookHash: s.playbookHash, signalDate: s.signalDate, state: stateOf(s, split, labels), r: o.r, tags: [...o.tags] });
    out.set(s.playbookHash, list);
  }
  for (const list of out.values()) list.sort((a, b) => (a.signalDate < b.signalDate ? -1 : a.signalDate > b.signalDate ? 1 : a.signalId < b.signalId ? -1 : 1));
  return out;
}

/** Visible FILLED returns per playbookHash, signalDate ascending. */
export function visibleFilledReturns(records: readonly LedgerRecord[], split: Split): Map<string, number[]> {
  return new Map([...visibleFilled(records, split)].map(([h, l]) => [h, l.map((x) => x.r)] as const));
}

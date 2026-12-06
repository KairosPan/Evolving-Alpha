import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { asOf } from "#data/as-of-view.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { StateLabel, StateLabeler } from "#features/state-labeler.ts";
import type { ArmDayScore, Env, LedgerRecord, Outcome, PlaybookDayScore, Signal, SignalRejected, SlippageProfile } from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import { REFERENCE_ARM_ID, REFERENCE_PLAYBOOK_ID } from "#replay/arms.ts";
import { emitDay, scoreDecisionDays, settlePending } from "#replay/driver.ts";
import type { PlaybookDayKey } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import type { Baseline } from "#replay/reference-pool.ts";
import { baselineReturn, strongPortfolio } from "#replay/reference-pool.ts";
import type { SettleContext } from "#replay/settle.ts";

/**
 * What the ledger still owes: signals without an emitted outcome or whose (playbook, decision day) is not yet scored,
 * their emitted outcomes, and the day keys already scored (`${playbookHash}|${decisionDate}`, and
 * `${REFERENCE_ARM_ID}|${decisionDate}` for the reference-pool arm).
 */
export interface PendingBook {
  signals: readonly Signal[];
  outcomes: ReadonlyMap<string, Outcome>;
  scoredDays: ReadonlySet<string>;
}

/**
 * Folds ledger records into the pending book. Settled and scored signals are dropped so a day's work does not grow
 * with history. `nextDay` resolves a signal whose decisionDate was null when it was emitted (calendar had no next day).
 */
export function foldPending(records: readonly LedgerRecord[], nextDay?: (d: IsoDate) => IsoDate | null): PendingBook {
  const emitted: Signal[] = [];
  const outcomes = new Map<string, Outcome>();
  const scoredDays = new Set<string>();
  for (const r of records) {
    if (r.type === "SignalEmitted") emitted.push(r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
    else if (r.type === "PlaybookDayScored") scoredDays.add(`${r.payload.playbookHash}|${r.payload.decisionDate}`);
    else if (r.type === "ArmDayScored" && r.payload.armId === REFERENCE_ARM_ID) scoredDays.add(`${REFERENCE_ARM_ID}|${r.payload.decisionDate}`);
  }
  const signals = emitted.filter((s) => {
    if (!outcomes.has(s.signalId)) return true;
    const dd = s.decisionDate ?? nextDay?.(s.signalDate) ?? null;
    return dd === null || !scoredDays.has(`${s.playbookHash}|${dd}`);
  });
  const kept = new Map<string, Outcome>();
  for (const s of signals) {
    const o = outcomes.get(s.signalId);
    if (o !== undefined) kept.set(s.signalId, o);
  }
  return { signals, outcomes: kept, scoredDays };
}

export interface DayFacts {
  date: IsoDate;
  label: StateLabel;
  signals: Signal[];
  rejected: SignalRejected[];
  outcomes: Outcome[]; // outcomes that became final today
  playbookDays: PlaybookDayScore[]; // day scores that became SCORED or INCOMPLETE today
  referenceDays: ArmDayScore[];
}

export interface FactsSource {
  /**
   * `emitting` are the definitions that emit today. `prevEmitting` are those that emitted on the previous trading day;
   * only they owe a score of 0 for a decision day without signals (a definition entering `emitting` today owes none).
   * `labeler` (E4 Task 7) labels the day with the state rules in force when they are not the source's own; omitted, the
   * source labels with its own labeler.
   */
  factsFor(date: IsoDate, emitting: readonly CompiledPlaybook[], pending: PendingBook, prevEmitting: readonly CompiledPlaybook[], labeler?: StateLabeler): DayFacts;
}

export class FactsDateError extends Error {}

const byDayThenHash = (a: PlaybookDayKey, b: PlaybookDayKey): number =>
  a.decisionDate < b.decisionDate ? -1 : a.decisionDate > b.decisionDate ? 1 : a.playbookHash < b.playbookHash ? -1 : a.playbookHash > b.playbookHash ? 1 : 0;

/** `referenceAfter`: reference-pool days are produced only for decision dates after it (the evolution genesis day). */
export function storeFactsSource(i: { store: DailyStore; ruler: Ruler; rulerHash: string; profile: SlippageProfile; labeler: StateLabeler; env: Env;
  referenceAfter?: IsoDate }): FactsSource {
  const { store, ruler, profile, env } = i;
  const ctx: SettleContext = { store, ruler, rulerHash: i.rulerHash, profile };
  return {
    factsFor(date, emitting, pending, prevEmitting, inForce) {
      const labeler = inForce ?? i.labeler;
      if (date !== store.lastDate) throw new FactsDateError(`facts are produced for the last stored day ${store.lastDate}, not ${date}`);
      const label = labeler.label(date);
      const sources = [...new Map(emitting.map((c) => [c.playbookHash, toSignalSource(c)])).values()]
        .sort((a, b) => (a.playbookHash < b.playbookHash ? -1 : a.playbookHash > b.playbookHash ? 1 : 0));
      const day = emitDay({ store, ruler, sources, date, tag: { state: label.state, ruleVersion: label.ruleVersion }, env });

      // Outcomes.
      const baselines = new Map<string, Baseline>(); // shared by outcome baselines and the reference arm
      const owed = [...pending.signals.filter((s) => !pending.outcomes.has(s.signalId)), ...day.signals];
      const settled = settlePending(owed, ctx, { requireBaseline: true, baselines });
      const outcomes = new Map(pending.outcomes);
      for (const o of settled.outcomes) outcomes.set(o.signalId, o);

      // Playbook day scores.
      const all: Signal[] = [];
      for (const s of [...pending.signals, ...day.signals]) {
        const decisionDate = s.decisionDate ?? store.nextTradingDay(s.signalDate);
        if (decisionDate !== null) all.push({ ...s, decisionDate });
      }
      const pairs = new Map<string, PlaybookDayKey>();
      const want = (playbookId: string, playbookHash: string, decisionDate: IsoDate): void => {
        const key = `${playbookHash}|${decisionDate}`;
        if (decisionDate <= date && !pending.scoredDays.has(key) && !pairs.has(key)) pairs.set(key, { playbookId, playbookHash, decisionDate });
      };
      for (const s of all) want(s.playbookId, s.playbookHash, s.decisionDate as IsoDate);
      const prev = store.prevTradingDay(date);
      if (prev !== null && prev >= store.firstDate) for (const c of prevEmitting) want(c.playbookId, c.playbookHash, date);
      const playbookDays: PlaybookDayScore[] = [];
      for (const { playbookId, playbookHash, decisionDate, day: d } of scoreDecisionDays([...pairs.values()].sort(byDayThenHash), all, outcomes, ruler.slotsPerPlaybook)) {
        if (d.status === "PENDING") continue;
        playbookDays.push({ playbookId, playbookHash, decisionDate, profile, status: d.status, score: d.score, selected: d.selected });
      }

      // Reference-pool arm: same rule as the E1 driver, over the decision days that can still be unresolved.
      const referenceDays: ArmDayScore[] = [];
      const calendar = store.tradingDays();
      const end = calendar.lastIndexOf(date);
      // Scan every day since the first data day (a Set lookup per scored day), so a day that stays PENDING is retried
      // every day even when a later day is already scored, and never ages out.
      // Nothing at or before `referenceAfter` is produced; nothing after it ages out.
      const firstIdx = calendar.findIndex((d) => d >= store.firstDate && (i.referenceAfter === undefined || d > i.referenceAfter));
      const startIdx = firstIdx < 0 ? calendar.length : firstIdx;
      for (let k = startIdx; k <= end; k++) {
        const D = calendar[k] as IsoDate;
        const t = store.prevTradingDay(D);
        if (t === null || t < store.firstDate || pending.scoredDays.has(`${REFERENCE_ARM_ID}|${D}`)) continue;
        const bkey = `${t}|${ruler.referenceHoldDays}`;
        let base = baselines.get(bkey);
        if (base === undefined) {
          base = baselineReturn(strongPortfolio(asOf(store, t)), t, ruler.referenceHoldDays, ctx);
          baselines.set(bkey, base);
        }
        if (base.status === "PENDING") continue;
        const scored = base.status === "SCORED";
        referenceDays.push({
          armId: REFERENCE_ARM_ID, decisionDate: D, profile, state: labeler.label(t).state, status: scored ? "SCORED" : "INCOMPLETE",
          score: scored ? base.b : null,
          components: [{ playbookId: REFERENCE_PLAYBOOK_ID, share: 1, score: scored ? base.b : null }],
        });
      }

      return { date, label, signals: day.signals, rejected: day.rejected, outcomes: settled.outcomes, playbookDays, referenceDays };
    },
  };
}

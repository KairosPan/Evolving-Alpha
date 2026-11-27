import type { IsoDate } from "#data/types.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import type { DailyStore } from "#data/store.ts";
import type { MarketState, StateCandidate } from "#ledger/types.ts";
import { MarketFeatureCache } from "#features/market.ts";
import { STATE_RULES_V1, classifySeries, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";

export interface StateLabel { date: IsoDate; state: MarketState; candidate: StateCandidate; ruleVersion: string }
export interface StateLabeler { readonly ruleVersion: string; label(date: IsoDate): StateLabel }

/**
 * Labels a date from the last `warmupDays + 1` trading days ending at it. Daily features come from a shared
 * per-date cache, so labelling every day computes each day's market features once; only the cheap series
 * pass is repeated per label.
 */
export function createStateLabeler(store: DailyStore, rules: StateRules = STATE_RULES_V1, cache: MarketFeatureCache = new MarketFeatureCache(store)): StateLabeler {
  const ruleVersion = stateRulesVersion(rules);
  const calendar = store.tradingDays();
  /** Index of the first element for which `pred` holds (calendar is ascending). */
  const lowerBound = (pred: (d: IsoDate) => boolean): number => {
    let lo = 0, hi = calendar.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pred(calendar[mid] as IsoDate)) hi = mid; else lo = mid + 1;
    }
    return lo;
  };
  const firstIdx = lowerBound((d) => d >= store.firstDate);
  return {
    ruleVersion,
    label(date) {
      if (date > store.lastDate) throw new FutureDataAccessError(`${date} is after the last data day ${store.lastDate}`);
      const end = lowerBound((d) => d > date); // exclusive
      if (end === 0 || calendar[end - 1] !== date || end - 1 < firstIdx) throw new RangeError(`${date} is not a trading day`);
      const days = calendar.slice(Math.max(firstIdx, end - (rules.warmupDays + 1)), end);
      const last = classifySeries(days.map((d) => cache.get(d)), rules).at(-1)!;
      return { date, state: last.state, candidate: last.candidate, ruleVersion };
    },
  };
}

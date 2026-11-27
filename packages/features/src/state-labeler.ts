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
  return {
    ruleVersion,
    label(date) {
      if (date > store.lastDate) throw new FutureDataAccessError(`${date} is after the last data day ${store.lastDate}`);
      const days = store.tradingDays().filter((d) => d <= date && d >= store.firstDate).slice(-(rules.warmupDays + 1));
      if (days[days.length - 1] !== date) throw new RangeError(`${date} is not a trading day`);
      const last = classifySeries(days.map((d) => cache.get(d)), rules).at(-1)!;
      return { date, state: last.state, candidate: last.candidate, ruleVersion };
    },
  };
}

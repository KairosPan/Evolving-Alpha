import type { Code, IsoDate } from "#data/types.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { asOf } from "#data/as-of-view.ts";
import type { DailyStore } from "#data/store.ts";
import { isEntryEligible } from "#data/rules.ts";
import {
  BOARD_LOOKBACK, consecutiveBoards, isBrokenBoard, isLimitDownClose, isLimitUpClose, isOneWordLimitUp, pctChange,
} from "#features/stock.ts";

export interface MarketDayFeatures {
  date: IsoDate;
  universe: number;
  limitUp: number;
  limitDown: number;
  oneWord: number;
  broken: number;
  brokenRate: number | null;
  maxHeight: number;
  breadth: number | null;
  prevStrongReturn: number | null;
  prevStrongCount: number;
}

interface DayPos {
  /** Trading days strictly after `date` up to and including the view's as-of. */
  delta: number;
  prev: IsoDate | null;
}

/** Locates `date` in the calendar visible to `view`; throws RangeError if it is not a trading day. */
function dayPos(view: AsOfView, date: IsoDate): DayPos {
  view.bar("", date); // as-of guard: throws FutureDataAccessError for a future date
  let n = 8;
  for (;;) {
    const days = view.tradingDays(n);
    const i = days.indexOf(date);
    if (i >= 0 && (i > 0 || days.length < n)) {
      return { delta: days.length - 1 - i, prev: i > 0 ? (days[i - 1] as IsoDate) : null };
    }
    if (days.length < n || (days[0] as IsoDate) < date) throw new RangeError(`${date} is not a trading day`);
    n *= 2;
  }
}

function memberAt(view: AsOfView, code: Code, date: IsoDate, delta: number): boolean {
  const bar = view.bar(code, date);
  if (bar === undefined) return false;
  const since = view.tradingDaysSinceListing(code);
  const ok = isEntryEligible({
    security: view.security(code),
    bar,
    // The view reports listing age as of its own as-of; step it back to `date`.
    tradingDaysSinceListing: since === Number.MAX_SAFE_INTEGER ? since : since - delta,
    date,
  });
  return ok.ok;
}

function strongAt(view: AsOfView, code: Code, date: IsoDate, delta: number): boolean {
  return memberAt(view, code, date, delta) && isLimitUpClose(view, code, date) === true && isOneWordLimitUp(view, code, date) === false;
}

/** Eligible stock that closed at the limit-up price without a one-word board on `date`. */
export function isStrongMember(view: AsOfView, code: Code, date: IsoDate): boolean {
  return strongAt(view, code, date, dayPos(view, date).delta);
}

/**
 * Strong-portfolio members on `date`, ascending. Candidates are the codes with a row on the view's as-of day,
 * so for an earlier `date` a stock without an as-of row is not considered.
 */
export function strongMembersOn(view: AsOfView, date: IsoDate): Code[] {
  const { delta } = dayPos(view, date);
  return view.universe().filter((code) => strongAt(view, code, date, delta)).sort();
}

/**
 * Trading days before a day that its market features may read: consecutiveBoards walks back over BOARD_LOOKBACK rows
 * ending at the day (BOARD_LOOKBACK − 1 earlier ones), and prevStrongReturn reads the strong members of the previous
 * trading day (one earlier day, without a streak). A store must hold this many trading days before a day for its
 * features to equal those over the full history (rows of a code are trading days; a code missing rows reads further back).
 */
export const MARKET_FEATURE_LOOKBACK_DAYS = Math.max(BOARD_LOOKBACK - 1, 1);

export function marketDay(view: AsOfView, date: IsoDate = view.asOf): MarketDayFeatures {
  const { delta, prev } = dayPos(view, date);
  let universe = 0, limitUp = 0, limitDown = 0, oneWord = 0, broken = 0, maxHeight = 0, up = 0, down = 0;
  for (const code of view.universe()) {
    if (!memberAt(view, code, date, delta)) continue;
    const bar = view.bar(code, date)!;
    universe++;
    if (isLimitUpClose(view, code, date) === true) {
      limitUp++;
      maxHeight = Math.max(maxHeight, consecutiveBoards(view, code, date) ?? 0);
    }
    if (isOneWordLimitUp(view, code, date) === true) oneWord++;
    if (isBrokenBoard(view, code, date) === true) broken++;
    if (isLimitDownClose(view, code, date) === true) limitDown++;
    if (bar.close > bar.preclose) up++;
    else if (bar.close < bar.preclose) down++;
  }
  let prevStrongCount = 0, sum = 0;
  if (prev !== null) {
    for (const code of strongMembersOn(view, prev)) {
      const r = pctChange(view, code, date);
      if (r === null) continue;
      prevStrongCount++;
      sum += r;
    }
  }
  return {
    date,
    universe,
    limitUp,
    limitDown,
    oneWord,
    broken,
    brokenRate: limitUp + broken === 0 ? null : broken / (limitUp + broken),
    maxHeight,
    breadth: up + down === 0 ? null : up / (up + down),
    prevStrongReturn: prevStrongCount === 0 ? null : sum / prevStrongCount,
    prevStrongCount,
  };
}

export class MarketFeatureCache {
  readonly #store: DailyStore;
  readonly #byDate = new Map<IsoDate, MarketDayFeatures>();

  constructor(store: DailyStore) {
    this.#store = store;
  }

  get(date: IsoDate): MarketDayFeatures {
    let f = this.#byDate.get(date);
    if (f === undefined) {
      f = marketDay(asOf(this.#store, date));
      this.#byDate.set(date, f);
    }
    return f;
  }
}

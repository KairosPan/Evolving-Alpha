import type { Code, DailyBar, IsoDate, Security } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";

export class FutureDataAccessError extends Error {}

export interface AsOfView {
  readonly asOf: IsoDate;
  readonly snapshotId: string;
  bar(code: Code, date?: IsoDate): DailyBar | undefined;
  history(code: Code, n: number): DailyBar[];
  universe(): Code[];
  security(code: Code): Security | undefined;
  tradingDays(n: number): IsoDate[];
  tradingDaysSinceListing(code: Code): number;
}

function checkCount(n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`n must be a non-negative integer, got ${n}`);
}

/** Number of calendar days <= d (or < d when `strict`); the calendar is ascending. */
function countThrough(days: readonly IsoDate[], d: IsoDate, strict = false): number {
  let lo = 0;
  let hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (strict ? (days[mid] as IsoDate) < d : (days[mid] as IsoDate) <= d) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A read-only window on the store that cannot see anything after `date`. */
export function asOf(store: DailyStore, date: IsoDate): AsOfView {
  if (date > store.lastDate) {
    throw new FutureDataAccessError(`asOf ${date} is beyond the last stored day ${store.lastDate}`);
  }
  const days = store.tradingDays();
  const upTo = countThrough(days, date); // calendar days <= asOf are days[0..upTo)

  return {
    asOf: date,
    snapshotId: `snap:d1:${store.datasetHash.slice(0, 16)}:${date}`,

    bar(code, d = date) {
      if (d > date) throw new FutureDataAccessError(`${code}: bar ${d} is after asOf ${date}`);
      return store.bar(code, d);
    },

    history(code, n) {
      checkCount(n);
      return store.lastBars(code, date, n);
    },

    universe() {
      return store.codesOn(date);
    },

    security(code) {
      const s = store.security(code);
      if (!s || s.listDate > date) return undefined;
      return { ...s, delistDate: s.delistDate !== null && s.delistDate > date ? null : s.delistDate };
    },

    tradingDays(n) {
      checkCount(n);
      return n === 0 ? [] : days.slice(Math.max(0, upTo - n), upTo);
    },

    tradingDaysSinceListing(code) {
      const s = store.security(code);
      if (!s || s.listDate > date) return 0;
      // Listed before the calendar begins: the true age is unknown but at least the calendar position, so treat as seasoned.
      if (days.length > 0 && s.listDate < (days[0] as IsoDate)) return Number.MAX_SAFE_INTEGER;
      return upTo - countThrough(days, s.listDate, true);
    },
  };
}

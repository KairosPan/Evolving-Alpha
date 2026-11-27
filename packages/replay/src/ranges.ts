import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";

/**
 * Signal days a DEV-only replay may cover: `warmupDays` trading days into the history (so state labels have
 * a full window) up to `maxHoldDays` trading days before the last DEV day (so no position reaches past DEV).
 */
export function devRange(split: Split, tradingDays: readonly IsoDate[], warmupDays: number, maxHoldDays: number): { from: IsoDate; to: IsoDate } {
  const { historyStart } = split.config;
  const first = tradingDays.findIndex((d) => d >= historyStart);
  let lastDev = -1;
  tradingDays.forEach((d, i) => {
    if (d >= historyStart && split.roleOf(d) === "DEV") lastDev = i;
  });
  const from = first < 0 ? undefined : tradingDays[first + warmupDays];
  const to = lastDev < 0 ? undefined : tradingDays[lastDev - maxHoldDays];
  if (from === undefined || to === undefined || from > to) {
    throw new RangeError(`no DEV range: warmup ${warmupDays} and hold ${maxHoldDays} leave no signal day`);
  }
  return { from, to };
}

/** The days after the history end up to `lastDate`; null when the calendar has none. */
export function forwardRange(split: Split, tradingDays: readonly IsoDate[], lastDate: IsoDate): { from: IsoDate; to: IsoDate } | null {
  const from = tradingDays.find((d) => d > split.config.historyEnd);
  return from === undefined || from > lastDate ? null : { from, to: lastDate };
}

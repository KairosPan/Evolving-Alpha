import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { UnknownRuleError, limitPct, limitPrices } from "#data/rules.ts";

export const FEATURE_LIBRARY_VERSION = "features-d1-v1";

export interface Limits {
  up: number;
  down: number;
}

/** Rows (ending at the day itself) consecutiveBoards walks back over. */
export const BOARD_LOOKBACK = 60;
const DEFAULT_INDEX: Code = "sh000001";

/** The last `n` rows with date <= `date`, ascending. Throws FutureDataAccessError when `date` is after the view's as-of. */
export function historyUntil(view: AsOfView, code: Code, date: IsoDate, n: number): DailyBar[] {
  view.bar(code, date); // enforces the as-of guard; the row itself may be absent
  if (n <= 0) return [];
  // Rows of `code` after `date` are at most the calendar days after `date`: over-fetch by that, then filter, in one read.
  return view.history(code, n + calendarDaysAfter(view, date)).filter((b) => b.date <= date).slice(-n);
}

/** Calendar days in (date, asOf]; zero on the hot path, otherwise a bounded read that grows with the distance. */
function calendarDaysAfter(view: AsOfView, date: IsoDate): number {
  if (date === view.asOf) return 0;
  for (let k = 8; ; k *= 2) {
    const days = view.tradingDays(k);
    if (days.length < k || (days[0] as IsoDate) <= date) return days.filter((d) => d > date).length;
  }
}

function limitsOfBar(bar: DailyBar): Limits | null {
  if (bar.status === "SUSPENDED" || bar.riskWarning === null) return null;
  try {
    return limitPrices(bar.preclose, limitPct(bar.code, bar.date, bar.riskWarning));
  } catch (e) {
    if (e instanceof UnknownRuleError) return null;
    throw e;
  }
}

function limitUpClose(bar: DailyBar): boolean | null {
  const l = limitsOfBar(bar);
  return l === null ? null : bar.close >= l.up;
}

function tradedBar(view: AsOfView, code: Code, date: IsoDate): DailyBar | null {
  const b = view.bar(code, date);
  return b === undefined || b.status === "SUSPENDED" ? null : b;
}

export function limitsAt(view: AsOfView, code: Code, date: IsoDate): Limits | null {
  const b = view.bar(code, date);
  return b === undefined ? null : limitsOfBar(b);
}

export function isLimitUpClose(view: AsOfView, code: Code, date: IsoDate): boolean | null {
  const b = view.bar(code, date);
  return b === undefined ? null : limitUpClose(b);
}

export function isOneWordLimitUp(view: AsOfView, code: Code, date: IsoDate): boolean | null {
  const b = view.bar(code, date);
  const l = b === undefined ? null : limitsOfBar(b);
  if (b === undefined || l === null) return null;
  return b.open === l.up && b.high === l.up && b.low === l.up && b.close === l.up;
}

export function isBrokenBoard(view: AsOfView, code: Code, date: IsoDate): boolean | null {
  const b = view.bar(code, date);
  const l = b === undefined ? null : limitsOfBar(b);
  if (b === undefined || l === null) return null;
  return b.high >= l.up && b.close < l.up;
}

export function isLimitDownClose(view: AsOfView, code: Code, date: IsoDate): boolean | null {
  const b = view.bar(code, date);
  const l = b === undefined ? null : limitsOfBar(b);
  if (b === undefined || l === null) return null;
  return b.close <= l.down;
}

/** Streak of limit-up closes ending at `date`, walking back over at most 60 rows; suspended rows are skipped. */
export function consecutiveBoards(view: AsOfView, code: Code, date: IsoDate): number | null {
  const today = view.bar(code, date);
  if (today === undefined || limitUpClose(today) === null) return null;
  if (limitUpClose(today) === false) return 0;
  const rows = historyUntil(view, code, date, BOARD_LOOKBACK);
  let streak = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as DailyBar;
    if (r.status === "SUSPENDED") continue;
    const up = limitUpClose(r);
    if (up === null) return null;
    if (!up) break;
    streak++;
  }
  return streak;
}

/** Max over the trailing `n` rows of the per-day streak; null if any traded row in the window has an unknown rule. */
export function maxBoardsWithin(view: AsOfView, code: Code, date: IsoDate, n: number): number | null {
  const rows = historyUntil(view, code, date, n + BOARD_LOOKBACK - 1);
  const windowStart = rows.length - Math.min(n, rows.length);
  if (windowStart === rows.length) return null;
  let streak: number | null = 0;
  let max = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as DailyBar;
    if (r.status === "SUSPENDED") continue;
    const up = limitUpClose(r);
    if (up === null) streak = null;
    else if (!up) streak = 0;
    else streak = streak === null ? null : streak + 1;
    if (i >= windowStart) {
      if (streak === null) return null;
      if (streak > max) max = streak;
    }
  }
  return max;
}

export function pctChange(view: AsOfView, code: Code, date: IsoDate): number | null {
  const b = tradedBar(view, code, date);
  return b === null ? null : b.close / b.preclose - 1;
}

export function upperShadowPct(view: AsOfView, code: Code, date: IsoDate): number | null {
  const b = tradedBar(view, code, date);
  return b === null ? null : (b.high - Math.max(b.open, b.close)) / b.preclose;
}

/** Backward-adjusted closes of the last `n` rows (ascending); null if the window has fewer than `n` traded rows or `date` is not traded. */
export function adjustedCloses(view: AsOfView, code: Code, date: IsoDate, n: number): number[] | null {
  if (!Number.isInteger(n) || n < 1) return null;
  const rows = historyUntil(view, code, date, n).filter((b) => b.status !== "SUSPENDED");
  if (rows.length < n || (rows[n - 1] as DailyBar).date !== date) return null;
  const adj = new Array<number>(n);
  adj[n - 1] = (rows[n - 1] as DailyBar).close;
  let factor = 1;
  for (let i = n - 2; i >= 0; i--) {
    const next = rows[i + 1] as DailyBar;
    const cur = rows[i] as DailyBar;
    factor *= next.preclose / cur.close;
    adj[i] = cur.close * factor;
  }
  return adj;
}

export function closeToMa(view: AsOfView, code: Code, date: IsoDate, n: number): number | null {
  const adj = adjustedCloses(view, code, date, n);
  if (adj === null) return null;
  return (adj[n - 1] as number) / (adj.reduce((s, x) => s + x, 0) / n) - 1;
}

export function drawdownFromPeak(view: AsOfView, code: Code, date: IsoDate, n: number): number | null {
  const adj = adjustedCloses(view, code, date, n);
  if (adj === null) return null;
  return (adj[n - 1] as number) / Math.max(...adj) - 1;
}

export function nDayReturn(view: AsOfView, code: Code, date: IsoDate, n: number): number | null {
  const adj = adjustedCloses(view, code, date, n + 1);
  if (adj === null) return null;
  return (adj[n] as number) / (adj[0] as number) - 1;
}

export function relStrength(view: AsOfView, code: Code, date: IsoDate, n: number, indexCode: Code = DEFAULT_INDEX): number | null {
  const a = nDayReturn(view, code, date, n);
  const b = nDayReturn(view, indexCode, date, n);
  return a === null || b === null ? null : a - b;
}

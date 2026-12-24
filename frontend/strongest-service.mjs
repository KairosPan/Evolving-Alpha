import { fetchLimitUpPool } from "./limit-up-provider.mjs";
import { getMarketSession } from "./market-calendar.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const NO_CALENDAR = "交易日历缺失，不知道该取哪一天。";
const POOL_DOWN = "涨停池暂时拿不到。";
const cutOff = (received, total) => `涨停的太多，这里只有前 ${received} 只（共 ${total} 只）。`;
// A pool from the second source (source-fallback.mjs) is not quite Eastmoney's.
export const FROM_THS = "东方财富没回应，这次用的是同花顺的涨停池：以前没见过的票行业记作“其他”。";
// Tonghuashun cannot count the run of a stock that sealed on an earlier day,
// missed a day and sealed again; it is counted from the kept days
// (source-fallback.mjs), and said only for those it could not count.
export const streakGapNote = (count) =>
  `有 ${count} 只前些天断过板的票缺前几天的涨停记录，连板数可能少算（至少按 1 算）。`;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const orNull = (value, check) => value === null || check(value);
// Code-unit order: the same on every machine, whatever its locale.
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

// Longest streak first, then the earliest first seal (an unknown time comes
// last), then the smaller code.
export const leaderOrder = (a, b) =>
  b.streak - a.streak ||
  (a.firstSealTime ?? Infinity) - (b.firstSealTime ?? Infinity) ||
  compareText(a.symbol, b.symbol);

/**
 * Group limit-up stocks by industry. Members are in leader order, so the
 * leader is the first member. Groups go by limit-up count, then the leader's
 * streak, then the industry name.
 */
export function rankIndustries(stocks) {
  const byIndustry = new Map();
  for (const stock of stocks) {
    const members = byIndustry.get(stock.industry) ?? [];
    members.push(stock);
    byIndustry.set(stock.industry, members);
  }
  return [...byIndustry].map(([industry, members]) => {
    members.sort(leaderOrder);
    return { industry, limitUpCount: members.length, leader: members[0], members };
  }).sort((a, b) =>
    b.limitUpCount - a.limitUpCount ||
    b.leader.streak - a.leader.streak ||
    compareText(a.industry, b.industry));
}

// What parseLimitUpPool produces; anything else from the provider is a failure.
function checkedPool(pool) {
  if (!isObject(pool) || !Number.isSafeInteger(pool.total) || pool.total < 0 || !Array.isArray(pool.stocks) ||
      !Number.isSafeInteger(pool.received) || pool.received < pool.stocks.length || typeof pool.truncated !== "boolean")
    throw new TypeError("Malformed limit-up pool");
  const seen = new Set();
  const stocks = pool.stocks.map((stock) => {
    if (!isObject(stock) || typeof stock.symbol !== "string" || !SYMBOL_RE.test(stock.symbol) || seen.has(stock.symbol) ||
        !orNull(stock.name, (name) => typeof name === "string") ||
        !orNull(stock.changePercent, Number.isFinite) ||
        !Number.isSafeInteger(stock.streak) || stock.streak < 1 ||
        !Number.isFinite(stock.brokenCount) ||
        !orNull(stock.firstSealTime, Number.isFinite) ||
        !orNull(stock.lastSealTime ?? null, Number.isFinite) ||
        !orNull(stock.boardType ?? null, (type) => typeof type === "string") ||
        typeof stock.industry !== "string" || !stock.industry ||
        !(stock.reasons === undefined || (Array.isArray(stock.reasons) && stock.reasons.every((tag) => typeof tag === "string"))))
      throw new TypeError("Malformed limit-up stock");
    seen.add(stock.symbol);
    const { symbol, name, changePercent, streak, brokenCount, firstSealTime, industry } = stock;
    // The last seal and the board type are new to the pool: older shapes lack them.
    // Turnover, seal amount and float cap are new to the pool as well: a number of at least 0, else null.
    const amount = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
    return { symbol, name, changePercent, streak, brokenCount, firstSealTime, lastSealTime: stock.lastSealTime ?? null, boardType: stock.boardType ?? null, industry, reasons: stock.reasons ? [...stock.reasons] : [],
      turnoverPercent: amount(stock.turnoverPercent), sealAmount: amount(stock.sealAmount), floatCap: amount(stock.floatCap) };
  });
  // The source's own trading day at the time, when it says it: not the day the pool is for.
  return { total: pool.total, received: pool.received, truncated: pool.truncated, stocks, sourceDate: validDate(pool.quoteDate) ? pool.quoteDate : null,
    source: pool.source === "ths" || pool.source === "eastmoney" ? pool.source : null,
    streakGaps: Number.isSafeInteger(pool.streakGaps) && pool.streakGaps > 0 ? pool.streakGaps : 0 };
}

/**
 * The day's limit-up pool grouped by industry, for the quote date the
 * trading calendar expects. At most one upstream request per window (60 s
 * while the session is open, 300 s otherwise), counted from when the request
 * starts, whatever its outcome or date (a look asks again after a failure, see
 * snapshot); concurrent callers share the request in flight. When the trading
 * day turns inside a window, the previous day's result is shown as stale until
 * the window passes.
 *
 * snapshot() never throws:
 * { date, state: "ok" | "empty" | "stale" | "unavailable", receivedAt, sourceDate, source, streakGaps?, total, truncated, groups, message }
 * `date` and `receivedAt` belong to the result shown. `sourceDate` is the
 * source's own trading day when it answered (null when it did not say): a
 * source still on an earlier day than `date` has not begun the new day.
 * `source` is "eastmoney", "ths" (the second source, source-fallback.mjs) or
 * null when the pool did not say. `streakGaps`, only when there are any, is
 * how many runs the second source could not count (each at least 1, see
 * source-fallback.mjs settleStreaks). `message` is set when unavailable, when the
 * pool was cut off at one page (`truncated`, which does not change the
 * state), and when it came from the second source; otherwise it is null.
 */
export function createStrongestService({
  fetchPoolImpl = fetchLimitUpPool,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  openTtlMs = 60_000,
  closedTtlMs = 300_000,
} = {}) {
  if (![openTtlMs, closedTtlMs].every((ms) => Number.isFinite(ms) && ms > 0))
    throw new RangeError("Invalid limit-up cache windows");
  let last = null; // the last good result: { date, total, received, truncated, groups, receivedAt }
  let lastFailed = false; // whether the latest request failed
  let requestedAt = -Infinity;
  let inFlight = null;

  function clock() {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
      throw new RangeError("Invalid clock");
    return value.getTime();
  }
  async function request(date) {
    try {
      const pool = checkedPool(await fetchPoolImpl(date.replaceAll("-", "")));
      const { total, received, truncated, stocks, sourceDate, source, streakGaps } = pool;
      last = { date, sourceDate, source, streakGaps, total, received, truncated, groups: rankIndustries(stocks), receivedAt: clock() };
      lastFailed = false;
    } catch {
      lastFailed = true;
    }
  }
  const unavailable = (date, message) =>
    ({ date, state: "unavailable", receivedAt: null, sourceDate: null, source: null, total: 0, truncated: false, groups: [], message });

  // `maxAgeMs`: a caller that needs fresh figures asks again once the last
  // request is that old, whatever the window. `retryFailed` (a look: ten minutes
  // apart, or the owner's 刷新) asks again at once when that request failed,
  // however recent: it may have been another caller's while the sources still
  // cooled. Not for a caller that comes every few seconds.
  async function snapshot({ maxAgeMs, retryFailed = false } = {}) {
    try {
      const time = clock();
      const session = getMarketSessionImpl(new Date(time));
      const date = session?.expectedQuoteDate;
      if (!validDate(date)) return unavailable(null, NO_CALENDAR);
      const windowMs = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : session.isOpen === true ? openTtlMs : closedTtlMs;
      if (!inFlight && (time - requestedAt >= windowMs || (retryFailed && lastFailed))) {
        requestedAt = time;
        inFlight = request(date).finally(() => { inFlight = null; });
      }
      await inFlight;
      if (!last) return unavailable(date, POOL_DOWN);
      const state = lastFailed || last.date !== date ? "stale" : last.groups.length ? "ok" : "empty";
      return {
        date: last.date,
        state,
        receivedAt: new Date(last.receivedAt).toISOString(),
        sourceDate: last.sourceDate,
        source: last.source,
        ...(last.streakGaps > 0 ? { streakGaps: last.streakGaps } : {}),
        total: last.total,
        truncated: last.truncated,
        groups: structuredClone(last.groups),
        message: [last.truncated ? cutOff(last.received, last.total) : null, last.source === "ths" ? FROM_THS : null,
          last.streakGaps > 0 ? streakGapNote(last.streakGaps) : null].filter(Boolean).join("") || null,
      };
    } catch {
      return unavailable(null, POOL_DOWN);
    }
  }
  return { snapshot };
}

// A second source behind each of the two that have shut this machine out
// before: the limit-up pools (Eastmoney first, Tonghuashun when Eastmoney
// does not answer or its gate holds the ask) and the daily bars (Tencent
// first, Sina when Tencent does not answer or its gate holds the read). The
// services that read them see one source; what came from the second one says
// so (`source` on a pool, `provider` on bars).
//
// The second source is asked only after the first has failed, through a gate
// of its own, so it is never asked more often than the first would be.

import { previousTradingDates } from "./market-calendar.mjs";

const INDUSTRY_FILE = "pool-industries.json";
const MAX_INDUSTRIES = 8000;
const UNLABELLED = "其他";

/**
 * The industry Eastmoney gave each stock in its limit-up pools, kept in the
 * cache directory: Tonghuashun's pools give none, and a stock's industry
 * rarely changes. `getStore` is called at each read and write; a store that
 * cannot be read or written leaves the book as it is in memory.
 */
export function createIndustryBook({ getStore = null, max = MAX_INDUSTRIES } = {}) {
  let book = null;
  function loaded() {
    if (book) return book;
    book = new Map();
    try {
      const saved = getStore?.()?.readJson(INDUSTRY_FILE, null);
      if (saved?.v === 1 && saved.industries && typeof saved.industries === "object")
        for (const [symbol, industry] of Object.entries(saved.industries))
          if (typeof industry === "string" && industry) book.set(symbol, industry);
    } catch { /* an empty book */ }
    return book;
  }
  return {
    industryOf: (symbol) => loaded().get(symbol) ?? null,
    /** Notes the industries of a pool's stocks; "其他" is not an industry. */
    note(stocks) {
      const map = loaded();
      let changed = false;
      for (const stock of Array.isArray(stocks) ? stocks : []) {
        if (typeof stock?.symbol !== "string" || typeof stock.industry !== "string" || !stock.industry || stock.industry === UNLABELLED) continue;
        if (map.get(stock.symbol) === stock.industry) continue;
        map.delete(stock.symbol); // the newest last, so the oldest go first when the book is full
        map.set(stock.symbol, stock.industry);
        changed = true;
      }
      while (map.size > max) map.delete(map.keys().next().value);
      if (!changed) return;
      try {
        getStore?.()?.writeJson(INDUSTRY_FILE, { v: 1, industries: Object.fromEntries(map) });
      } catch { /* kept in memory all the same */ }
    },
  };
}

// How far back a run is counted: no run on record is this long.
const MAX_RUN = 40;

/**
 * A stock's streak on a kept trading day, counted back through the kept day
 * records (role-days.mjs: `days` a Map of date -> { up: { symbol: { s } } }):
 * 0 when it did not seal that day; a streak above 1 kept on a day is taken as
 * the source said it (a run it could count), a 1 is the day itself plus the
 * day before. { streak, sure }: `sure` is false when a day of the run is not
 * kept, or the run ends on a kept day cut off at one page (`truncated`), and the streak is then what was counted, the least it can be. null
 * when `date` itself is not kept.
 */
export function streakOnDay(symbol, date, days) {
  if (!(days instanceof Map) || !days.get(date)?.up) return null;
  let streak = 0;
  let day = date;
  for (let i = 0; i < MAX_RUN && day; i += 1) {
    const record = days.get(day);
    if (!record?.up) return { streak, sure: false };
    const kept = record.up[symbol];
    // A day cut off at one page may have left the stock out.
    if (!kept) return { streak, sure: record.truncated !== true };
    if (Number.isSafeInteger(kept.s) && kept.s > 1) return { streak: streak + kept.s, sure: true };
    streak += 1;
    [day] = previousTradingDates(day, 1);
  }
  return { streak, sure: false };
}

/**
 * A Tonghuashun pool for `date` (YYYY-MM-DD) with each run it could not count
 * (`streakBoards`, see ths-pool-provider.mjs) counted from the kept days: the
 * streak on the trading day before plus today, never past the boards the
 * source says. `streakGaps` is how many it could not count for sure (the day
 * before not kept, or a day of the run missing); those keep what was counted,
 * at least 1.
 */
export function settleStreaks(pool, date, days) {
  if (!Array.isArray(pool?.stocks)) return pool;
  const [before] = previousTradingDates(date, 1);
  let gaps = 0;
  const stocks = pool.stocks.map((stock) => {
    if (!Number.isSafeInteger(stock?.streakBoards)) return stock;
    const { streakBoards, ...rest } = stock;
    const counted = before ? streakOnDay(stock.symbol, before, days) : null;
    // A run of one board ("3天1板") is 1 whatever was kept: no gap.
    if (streakBoards > 1 && !counted?.sure) gaps += 1;
    const streak = Math.min(streakBoards, Math.max(1, (counted?.streak ?? 0) + 1));
    return { ...rest, streak };
  });
  return { ...pool, stocks, streakGaps: gaps };
}

const ymdToIso = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`;
const beijingDay = (date) => new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * The pool fetchers the server hands its services, each trying Eastmoney
 * first and Tonghuashun second:
 * - up(dateYmd): the limit-up pool, `source` "eastmoney" or "ths". From
 *   Tonghuashun the industries are the book's (see createIndustryBook), and
 *   a run it cannot count is counted from `pastDays()`, the kept day records
 *   (role-days.mjs; see settleStreaks), with `streakGaps` on the pool.
 * - market(kind, dateYmd): the limit-down and 炸板 pools from either; for
 *   "yesterday" (yesterday's limit-ups with today's change) Tonghuashun has no
 *   pool, so it is the previous trading day's limit-up pool from Tonghuashun
 *   with today's change from the quotes (`quotes(symbols)`, at most 100 a
 *   call) — only for today, as the quotes are today's.
 * - coolingUntil(): while both sources are cooling, the earlier end; else null.
 *
 * `primary` and `backup` are { up, market, gate } with gates as in
 * eastmoney-gate.mjs. When both fail, the error is the first source's.
 */
export function createPoolSources({ primary, backup, industries = createIndustryBook(), pastDays = null, quotes = null, now = () => new Date() }) {
  // A pool from the second source with its runs counted from the kept days.
  const backupUp = async (dateYmd) => {
    const pool = await backup.up(dateYmd, { industryOf: industries.industryOf });
    let days = null;
    try { days = pastDays?.() ?? null; } catch { /* none kept */ }
    return settleStreaks(pool, ymdToIso(dateYmd), days);
  };
  async function either(fromPrimary, fromBackup) {
    try {
      return await primary.gate.run(fromPrimary);
    } catch (first) {
      try {
        return await backup.gate.run(fromBackup);
      } catch {
        throw first;
      }
    }
  }

  async function yesterdayFromBackup(dateYmd) {
    const date = ymdToIso(dateYmd);
    if (!quotes || date !== beijingDay(now())) throw new Error("同花顺没有昨日涨停池，只能拼今天的。");
    const [previous] = previousTradingDates(date, 1);
    if (!previous) throw new Error("不知道上一个交易日。");
    const pool = await backupUp(previous.replaceAll("-", ""));
    const changes = new Map();
    const symbols = pool.stocks.map((stock) => stock.symbol);
    for (let i = 0; i < symbols.length; i += 100)
      for (const quote of await quotes(symbols.slice(i, i + 100)))
        if (Number.isFinite(quote?.changePercent)) changes.set(quote.symbol, quote.changePercent);
    return {
      total: pool.total,
      quoteDate: null,
      stocks: pool.stocks.map((stock) => ({ symbol: stock.symbol, changePercent: changes.get(stock.symbol) ?? null, streak: stock.streak })),
      ...(pool.streakGaps > 0 ? { streakGaps: pool.streakGaps } : {}),
      source: "ths",
    };
  }

  return {
    up: (dateYmd) => either(
      async () => {
        const pool = await primary.up(dateYmd);
        industries.note(pool?.stocks);
        return { ...pool, source: "eastmoney" };
      },
      async () => ({ ...(await backupUp(dateYmd)), source: "ths" }),
    ),
    market: (kind, dateYmd) => either(
      async () => ({ ...(await primary.market(kind, dateYmd)), source: "eastmoney" }),
      kind === "yesterday"
        ? () => yesterdayFromBackup(dateYmd)
        : async () => ({ ...(await backup.market(kind, dateYmd)), source: "ths" }),
    ),
    coolingUntil() {
      const a = primary.gate.coolingUntil();
      const b = backup.gate.coolingUntil();
      return a && b ? (a < b ? a : b) : null;
    },
  };
}

/**
 * One stock's daily bars: `primary(symbol)` (Tencent), and when that fails,
 * `backup(symbol)` (Sina). When both fail, the error is the first one's.
 */
export function createDailyBarReader({ primary, backup }) {
  return async (symbol) => {
    try {
      return await primary(symbol);
    } catch (first) {
      try {
        return await backup(symbol);
      } catch {
        throw first;
      }
    }
  };
}

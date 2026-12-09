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

const ymdToIso = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`;
const beijingDay = (date) => new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * The pool fetchers the server hands its services, each trying Eastmoney
 * first and Tonghuashun second:
 * - up(dateYmd): the limit-up pool, `source` "eastmoney" or "ths". From
 *   Tonghuashun the industries are the book's (see createIndustryBook).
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
export function createPoolSources({ primary, backup, industries = createIndustryBook(), quotes = null, now = () => new Date() }) {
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
    const pool = await backup.up(previous.replaceAll("-", ""), { industryOf: industries.industryOf });
    const changes = new Map();
    const symbols = pool.stocks.map((stock) => stock.symbol);
    for (let i = 0; i < symbols.length; i += 100)
      for (const quote of await quotes(symbols.slice(i, i + 100)))
        if (Number.isFinite(quote?.changePercent)) changes.set(quote.symbol, quote.changePercent);
    return {
      total: pool.total,
      quoteDate: null,
      stocks: pool.stocks.map((stock) => ({ symbol: stock.symbol, changePercent: changes.get(stock.symbol) ?? null, streak: stock.streak })),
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
      async () => ({ ...(await backup.up(dateYmd, { industryOf: industries.industryOf })), source: "ths" }),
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

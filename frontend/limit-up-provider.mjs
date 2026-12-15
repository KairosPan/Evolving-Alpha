// The day's limit-up pool from Eastmoney's public limit-up page
// (https://quote.eastmoney.com/ztb/detail). This is the query that page sends,
// not a documented or promised API: it can change or go away without notice.
// Only the fixed query below and the date are sent; no cookies, no codes.

import { fetchBoundedJson } from "./bounded-fetch.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const POOL_URL = "https://push2ex.eastmoney.com/getTopicZTPool";
// One page only: on a day with more than 200 limit-ups the result is cut off
// and says so (`truncated`).
const POOL_QUERY = {
  ut: "7eea3edcaed734bea9cbfc24409ed989",
  dpt: "wz.ztzt",
  Pageindex: "0",
  pagesize: "200",
  sort: "fbt:asc",
};
const MAX_BYTES = 256 * 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const formatError = () => Object.assign(new Error("涨停池的数据格式不对。"), { code: "PROVIDER_FORMAT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// Number.isFinite does not coerce, so "10.01" is not a number here.
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);

function label(value) {
  if (typeof value !== "string" || value.length > 80 || CONTROL_RE.test(value)) return null;
  return value.trim() || null;
}

function validYmd(value) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso;
}

// The source's own trading day when it served the pool (`qdate`, YYYYMMDD as
// a number), as YYYY-MM-DD; null when the pool does not say. It is NOT the day
// the pool is for: asked on 2026-12-07 for 20261204, the source served the
// limit-ups of the 4th with qdate 20261207.
function quoteDateOf(value) {
  const ymd = Number.isSafeInteger(value) ? String(value) : value;
  return validYmd(ymd) ? `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}` : null;
}

/**
 * Field map: c code, m market (1 Shanghai, 0 Shenzhen, anything else dropped),
 * n name, zdp change %, lbc streak, zbc times the seal broke, fbt first seal
 * time (HHMMSS as a number), lbt last seal time (the same), hybk industry. Extra fields are ignored.
 * `quoteDate` is the source's trading day at the time (`qdate`), not the day
 * asked for; a pool cannot be for a day later than it.
 *
 * Only codes the workbench can quote are kept (SYMBOL_RE: sh60, sh68, sz00,
 * sz30); any other row is skipped like a Beijing one, and a repeated code
 * counts once. `total` is the pool's own count (`tc`), which includes the
 * skipped rows; without a usable `tc` it is the number of entries received.
 * `received` is the number of entries in this page, kept or not; `truncated`
 * is true when the pool holds more than that.
 *
 * @returns {{ total: number, received: number, truncated: boolean,
 * quoteDate: string|null,
 * stocks: Array<{ symbol: string, name: string|null, changePercent: number|null,
 * streak: number, brokenCount: number, firstSealTime: number|null,
 * lastSealTime: number|null, boardType: null, industry: string }> }}
 */
export function parseLimitUpPool(payload) {
  if (!isObject(payload)) throw formatError();
  const { data } = payload;
  // The pool answers data: null for a day with nothing in it.
  if (data === null) return { total: 0, received: 0, stocks: [], truncated: false, quoteDate: null };
  if (!isObject(data) || !Array.isArray(data.pool)) throw formatError();
  const seen = new Set();
  const stocks = [];
  for (const item of data.pool) {
    if (!isObject(item) || typeof item.c !== "string") continue;
    const market = item.m === 1 ? "sh" : item.m === 0 ? "sz" : null;
    const symbol = `${market}${item.c}`;
    if (!market || !SYMBOL_RE.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    stocks.push({
      symbol,
      name: label(item.n),
      changePercent: finiteOr(item.zdp, null),
      streak: Number.isSafeInteger(item.lbc) && item.lbc > 0 ? item.lbc : 1,
      brokenCount: finiteOr(item.zbc, 0),
      firstSealTime: finiteOr(item.fbt, null),
      lastSealTime: finiteOr(item.lbt, null),
      // Eastmoney's pool does not say the board type.
      boardType: null,
      industry: label(item.hybk) ?? "其他",
      // Eastmoney's pool has no limit-up reasons.
      reasons: [],
      // Nor does it give turnover, seal amount or float cap.
      turnoverPercent: null,
      sealAmount: null,
      floatCap: null,
    });
  }
  const received = data.pool.length;
  const total = Number.isSafeInteger(data.tc) && data.tc >= 0 ? data.tc : received;
  return { total, received, stocks, truncated: total > received, quoteDate: quoteDateOf(data.qdate) };
}

/**
 * One request for the pool of `dateYmd` (YYYYMMDD), bounded by `timeoutMs`
 * and never retried: a failure is the caller's to report.
 */
export async function fetchLimitUpPool(dateYmd, { fetchImpl = fetch, timeoutMs = 7000 } = {}) {
  if (!validYmd(dateYmd)) throw new RangeError("涨停池的日期不对。");
  const url = new URL(POOL_URL);
  url.search = new URLSearchParams({ ...POOL_QUERY, date: dateYmd }).toString();
  return parseLimitUpPool(await fetchBoundedJson(url.href, {
    fetchImpl, timeoutMs, maxBytes: MAX_BYTES, label: "涨停池",
    headers: { Accept: "application/json", Referer: "https://quote.eastmoney.com/ztb/detail", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
  }));
}

// The day's other pools on the same Eastmoney page: limit-downs, the stocks
// that touched the limit and fell back (炸板), and yesterday's limit-ups with
// today's change. Same host, same headers, same one-page query as the pool above.
const MARKET_POOLS = {
  down: { path: "getTopicDTPool", sort: "fund:asc" },
  broken: { path: "getTopicZBPool", sort: "fbt:asc" },
  yesterday: { path: "getYesterdayZTPool", sort: "zs:desc" },
};

// The data object of a pool answer; null for a day with nothing in it.
function poolData(payload) {
  if (!isObject(payload)) throw formatError();
  if (payload.data === null) return null;
  if (!isObject(payload.data) || !Array.isArray(payload.data.pool)) throw formatError();
  return payload.data;
}
const totalOf = (data) => (Number.isSafeInteger(data.tc) && data.tc >= 0 ? data.tc : data.pool.length);

// The quotable codes of a pool's rows, each once, in the pool's order.
function symbolsOf(rows) {
  const symbols = [];
  for (const item of rows) {
    if (!isObject(item) || typeof item.c !== "string") continue;
    const market = item.m === 1 ? "sh" : item.m === 0 ? "sz" : null;
    const symbol = `${market}${item.c}`;
    if (market && SYMBOL_RE.test(symbol) && !symbols.includes(symbol)) symbols.push(symbol);
  }
  return symbols;
}

/**
 * A pool read for its count and its codes: { total, quoteDate, symbols }
 * (quoteDate as in parseLimitUpPool; symbols the quotable codes).
 */
export function parseCountPool(payload) {
  const data = poolData(payload);
  return data ? { total: totalOf(data), quoteDate: quoteDateOf(data.qdate), symbols: symbolsOf(data.pool) } : { total: 0, quoteDate: null, symbols: [] };
}

/**
 * Yesterday's limit-ups: `zdp` today's change %, `ylbc` yesterday's streak.
 * Only quotable codes are kept; `total` is the pool's own count.
 */
export function parseYesterdayPool(payload) {
  const data = poolData(payload);
  if (!data) return { total: 0, quoteDate: null, stocks: [] };
  const seen = new Set();
  const stocks = [];
  for (const item of data.pool) {
    if (!isObject(item) || typeof item.c !== "string") continue;
    const market = item.m === 1 ? "sh" : item.m === 0 ? "sz" : null;
    const symbol = `${market}${item.c}`;
    if (!market || !SYMBOL_RE.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    stocks.push({ symbol, changePercent: finiteOr(item.zdp, null), streak: Number.isSafeInteger(item.ylbc) && item.ylbc > 0 ? item.ylbc : 1 });
  }
  return { total: totalOf(data), quoteDate: quoteDateOf(data.qdate), stocks };
}

/** One request for pool `kind` ("down", "broken" or "yesterday") of `dateYmd`; never retried. */
export async function fetchMarketPool(kind, dateYmd, { fetchImpl = fetch, timeoutMs = 7000 } = {}) {
  const pool = Object.hasOwn(MARKET_POOLS, kind) ? MARKET_POOLS[kind] : null;
  if (!pool) throw new RangeError("没有这种池子。");
  if (!validYmd(dateYmd)) throw new RangeError("池子的日期不对。");
  const url = new URL(`https://push2ex.eastmoney.com/${pool.path}`);
  url.search = new URLSearchParams({ ...POOL_QUERY, sort: pool.sort, date: dateYmd }).toString();
  const payload = await fetchBoundedJson(url.href, {
    fetchImpl, timeoutMs, maxBytes: MAX_BYTES, label: { down: "跌停池", broken: "炸板池", yesterday: "昨日涨停池" }[kind],
    headers: { Accept: "application/json", Referer: "https://quote.eastmoney.com/ztb/detail", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
  });
  return kind === "yesterday" ? parseYesterdayPool(payload) : parseCountPool(payload);
}

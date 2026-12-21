// The day's limit-up, limit-down and 炸板 pools from Tonghuashun's public
// limit-up page (https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html),
// the second source behind Eastmoney's (limit-up-provider.mjs): it is asked
// only when Eastmoney does not answer. This is the query that page sends, not
// a documented or promised API: it can change or go away without notice. Only
// the fixed query below and the date are sent; no cookies, no codes.
//
// What it does not have: an industry for each stock (the caller passes what
// it knows, `industryOf`, from Eastmoney's earlier answers; the rest are
// "其他"), the source's own trading day (`quoteDate` is null), and a
// consecutive-board count for a stock that sealed on an earlier day, missed a
// day and sealed again ("9天4板": 4 boards in 9 days). Such a stock reads a
// streak of 1 here and carries `streakBoards` (4), the most its run can be;
// source-fallback.mjs counts its run from the days kept before it.

import { fetchBoundedJson } from "./bounded-fetch.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const BASE = "https://data.10jqka.com.cn/dataapi/limit_up/";
const PATHS = { up: "limit_up_pool", down: "lower_limit_pool", broken: "open_limit_pool" };
const LABELS = { up: "同花顺涨停池", down: "同花顺跌停池", broken: "同花顺炸板池" };
// One page only, like Eastmoney's: on a day with more than 200 the result is
// cut off and says so (`truncated`).
const QUERY = {
  page: "1",
  limit: "200",
  field: "199112,10,9001,330323,330324,330325,9002,330329,133971,133970,1968584,3475914,9003,9004",
  filter: "HS,GEM2STAR",
  order_field: "330324",
  order_type: "0",
};
const MAX_BYTES = 1024 * 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UNLABELLED = "其他";

const formatError = (kind) => Object.assign(new Error(`${LABELS[kind] ?? "同花顺池子"}的数据格式不对。`), { code: "PROVIDER_FORMAT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);

function label(value) {
  if (typeof value !== "string" || value.length > 80 || CONTROL_RE.test(value)) return null;
  return value.trim() || null;
}

// The source's reason for a limit-up, "抗量子密码+AI安全+商用密码": its words
// joined by "+"; null when it gives none.
function reasonOf(value) {
  if (typeof value !== "string" || value.length > 200 || CONTROL_RE.test(value)) return null;
  return value.trim() || null;
}

function validYmd(value) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso;
}

// "600173" -> "sh600173"; codes the workbench cannot quote (Beijing, B shares) -> null.
function symbolOf(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const symbol = `${code.startsWith("6") ? "sh" : "sz"}${code}`;
  return SYMBOL_RE.test(symbol) ? symbol : null;
}

// "首板" 1; "3天3板" (or "3连板") 3. "6天4板" — 4 boards in 6 days, a day
// without one in between — says nothing of the run up to today (国光电器,
// with a board on 12-11, read 1 on each day of its run from 12-16 to 12-21,
// its fourth board in a row): it reads 1, and boardsOf gives the 4.
export function streakOf(highDays) {
  const said = typeof highDays === "string" ? highDays.trim() : "";
  const days = /^(\d{1,2})天(\d{1,2})板$/.exec(said);
  if (days && days[1] === days[2] && +days[1] > 0) return +days[1];
  const run = /^(\d{1,2})连板$/.exec(said);
  return run && +run[1] > 0 ? +run[1] : 1;
}

// The M of an "N天M板" with N > M (a run the source cannot count); else null.
export function boardsOf(highDays) {
  const said = typeof highDays === "string" ? highDays.trim() : "";
  const days = /^(\d{1,2})天(\d{1,2})板$/.exec(said);
  return days && +days[1] > +days[2] && +days[2] > 0 ? +days[2] : null;
}

// A Unix time in seconds (a string or a number) as Beijing HHMMSS, the way
// Eastmoney writes a first seal time (93448 for 09:34:48); null when not one.
export function sealTimeOf(seconds) {
  const value = typeof seconds === "string" && /^\d{9,11}$/.test(seconds) ? Number(seconds) : seconds;
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const d = new Date((value + 8 * 3600) * 1000);
  return d.getUTCHours() * 10000 + d.getUTCMinutes() * 100 + d.getUTCSeconds();
}

function rowsOf(payload, kind) {
  if (!isObject(payload) || payload.status_code !== 0) throw formatError(kind);
  const { data } = payload;
  if (data === null) return { rows: [], total: 0 };
  if (!isObject(data) || !Array.isArray(data.info)) throw formatError(kind);
  const total = Number.isSafeInteger(data.page?.total) && data.page.total >= 0 ? data.page.total : data.info.length;
  return { rows: data.info, total };
}

/**
 * The tags of a limit-up reason ("A+B+C"): split on + and the full-width ＋,
 * each NFKC-normalised with all whitespace removed; empty, over-20-character
 * or control-character tags dropped; first of each kept; at most 8.
 */
export function reasonTags(text) {
  if (typeof text !== "string") return [];
  const tags = [];
  for (const part of text.split(/[+＋]/)) {
    const tag = part.normalize("NFKC").replace(/\s+/gu, "");
    if (!tag || [...tag].length > 20 || /\p{Cc}/u.test(tag) || tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length === 8) break;
  }
  return tags;
}

// A finite number of at least 0, else null (turnover, seal amount, float cap).
const amountOf = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * The limit-up pool, in the shape of limit-up-provider's parseLimitUpPool:
 * { total, received, truncated, quoteDate: null, stocks: [{ symbol, name,
 * changePercent, streak, brokenCount, firstSealTime, industry, ... }] }. Field map:
 * code, name, change_rate, high_days (streak; for an "N天M板" with N > M a
 * streak of 1 and `streakBoards` M, see streakOf), open_num (times the seal
 * broke), first_limit_up_time and last_limit_up_time (Unix seconds, as
 * firstSealTime and lastSealTime), limit_up_type (boardType: 一字板, T字板,
 * 换手板; null when absent), reason_type (reason: the source's reason for
 * the limit-up, null when absent), turnover_rate, order_amount and
 * currency_value (turnoverPercent, sealAmount, floatCap: a number of at least 0,
 * null when absent or not a number). `industryOf(symbol)` gives the
 * industry where it is known; the rest are "其他".
 */
export function parseThsLimitUpPool(payload, { industryOf = () => null } = {}) {
  const { rows, total } = rowsOf(payload, "up");
  const seen = new Set();
  const stocks = [];
  for (const item of rows) {
    if (!isObject(item)) continue;
    const symbol = symbolOf(item.code);
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    const boards = boardsOf(item.high_days);
    stocks.push({
      symbol,
      name: label(item.name),
      changePercent: finiteOr(item.change_rate, null),
      streak: streakOf(item.high_days),
      brokenCount: Number.isSafeInteger(item.open_num) && item.open_num >= 0 ? item.open_num : 0,
      firstSealTime: sealTimeOf(item.first_limit_up_time),
      lastSealTime: sealTimeOf(item.last_limit_up_time),
      boardType: label(item.limit_up_type),
      reason: reasonOf(item.reason_type),
      industry: label(industryOf(symbol)) ?? UNLABELLED,
      reasons: reasonTags(item.reason_type),
      turnoverPercent: amountOf(item.turnover_rate),
      sealAmount: amountOf(item.order_amount),
      floatCap: amountOf(item.currency_value),
      ...(boards ? { streakBoards: boards } : {}),
    });
  }
  return { total, received: rows.length, truncated: total > rows.length, quoteDate: null, stocks };
}

/** The limit-down or 炸板 pool, as limit-up-provider's parseCountPool: { total, quoteDate: null, symbols }. */
export function parseThsCountPool(payload, kind) {
  const { rows, total } = rowsOf(payload, kind);
  const symbols = [];
  for (const item of rows) {
    const symbol = isObject(item) ? symbolOf(item.code) : null;
    if (symbol && !symbols.includes(symbol)) symbols.push(symbol);
  }
  return { total, quoteDate: null, symbols };
}

async function ask(kind, dateYmd, { fetchImpl, timeoutMs }) {
  if (!validYmd(dateYmd)) throw new RangeError("池子的日期不对。");
  const url = new URL(`${BASE}${PATHS[kind]}`);
  url.search = new URLSearchParams({ ...QUERY, date: dateYmd }).toString();
  return fetchBoundedJson(url.href, {
    fetchImpl, timeoutMs, maxBytes: MAX_BYTES, label: LABELS[kind],
    headers: { Accept: "application/json", Referer: "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
  });
}

/** One request for the limit-up pool of `dateYmd` (YYYYMMDD); never retried. */
export async function fetchThsLimitUpPool(dateYmd, { fetchImpl = fetch, timeoutMs = 7000, industryOf } = {}) {
  return parseThsLimitUpPool(await ask("up", dateYmd, { fetchImpl, timeoutMs }), { industryOf });
}

/** One request for pool `kind` ("down" or "broken") of `dateYmd`; never retried. */
export async function fetchThsMarketPool(kind, dateYmd, { fetchImpl = fetch, timeoutMs = 7000 } = {}) {
  if (kind !== "down" && kind !== "broken") throw new RangeError("同花顺没有这种池子。");
  return parseThsCountPool(await ask(kind, dateYmd, { fetchImpl, timeoutMs }), kind);
}

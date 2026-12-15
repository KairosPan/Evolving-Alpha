// Each closed trading day's limit-up, 炸板 and 跌停 pools, kept for the
// tracks of the market page (role-tracks.mjs): who sealed, when, how often the
// seal broke and the board type; who touched the limit and fell back; who
// closed at the limit-down; and the market's counts of each. A day is asked
// once, by date, from Tonghuashun's pools (ths-pool-provider.mjs), whose gate
// it goes through like every other ask there, and kept in the cache directory
// (role-days.json) for the last `keep` days.
//
// Filling runs in the background, one day at a time, oldest first, with
// `spacingMs` between asks: three asks a day. A failed ask stops the filling
// until `retryMs` has passed; a day is kept only once all three answered.
//
// A record also keeps each limit-up's name and the source's reason for it
// (`n`, `r`: "A+B+C" as the source wrote it), and says so (`reasons: true`)
// when the pool carried any: the market page finds a theme's limit-ups off
// its list by them (role-tracks.mjs) and the lines read their tags
// (reasonsOf). A day kept without reasons is topped up (its limit-up pool
// asked again), at most `topUpsPerFill` days a fill so the gate is not
// flooded; an answer that still carries no reasons is counted on the day
// (`rt`) and the filling moves on to the next date; after MAX_TOP_UPS such
// answers the day is left as it is.

import { reasonTags } from "./ths-pool-provider.mjs";

const FILE = "role-days.json";
const KEEP_DAYS = 40;
const SPACING_MS = 30_000;
const RETRY_MS = 30 * 60_000;
const TOP_UPS_PER_FILL = 5;
const MAX_TOP_UPS = 3;
const KINDS = ["up", "broken", "down"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const timeOrNull = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

// The source's reason for a stock, as one string: its `reason`, or its tags
// joined the way the source joins them; null when it has neither.
const reasonTextOf = (stock) => {
  if (typeof stock?.reason === "string" && stock.reason) return stock.reason;
  const tags = Array.isArray(stock?.reasons) ? stock.reasons.filter((tag) => typeof tag === "string" && tag) : [];
  return tags.length ? tags.join("+") : null;
};

// An empty pool has nothing to give reasons to (complete as it is); otherwise
// at least one stock must have a reason, or the source gave none at all.
const poolCarriesReasons = (stocks) => stocks.length === 0 || stocks.some((stock) => reasonTextOf(stock) !== null);

// A finite number >= 0, else null: turnover (%), seal amount, float cap.
const amountOrNull = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

// Same for the three facts (turnover, seal amount, float cap): an empty pool
// is complete; otherwise at least one stock must carry its turnover.
const poolCarriesFacts = (stocks) => stocks.length === 0 || stocks.some((stock) => amountOrNull(stock?.turnoverPercent) !== null);

/**
 * A day record from the three pools: { up: { symbol: { s, b, f, l, t } },
 * broken: [symbol], down: [symbol], totals: { up, broken, down }, truncated }.
 * s the pool's streak, b times the seal broke, f and l the first and last
 * seal (HHMMSS), t the board type (一字板, T字板, 换手板) or null; n the name
 * and r the source's reason, each a string or null; o the turnover (%), a the
 * seal amount and c the float cap, each a number or null. `reasons: true`
 * marks a record whose limit-up pool carried reasons, `facts: true` one whose
 * pool carried the three numbers (an empty pool counts for both).
 */
export function dayRecordOf({ up, broken, down }) {
  const ups = {};
  const stocks = Array.isArray(up?.stocks) ? up.stocks : [];
  for (const stock of stocks) {
    if (typeof stock?.symbol !== "string") continue;
    ups[stock.symbol] = {
      s: Number.isSafeInteger(stock.streak) && stock.streak > 0 ? stock.streak : 1,
      b: count(stock.brokenCount) ?? 0,
      f: timeOrNull(stock.firstSealTime),
      l: timeOrNull(stock.lastSealTime),
      t: typeof stock.boardType === "string" && stock.boardType ? stock.boardType : null,
      n: typeof stock.name === "string" && stock.name ? stock.name : null,
      r: reasonTextOf(stock),
      o: amountOrNull(stock.turnoverPercent),
      a: amountOrNull(stock.sealAmount),
      c: amountOrNull(stock.floatCap),
    };
  }
  const symbols = (pool) => (Array.isArray(pool?.symbols) ? pool.symbols.filter((symbol) => typeof symbol === "string") : []);
  const record = {
    up: ups,
    broken: symbols(broken),
    down: symbols(down),
    totals: { up: count(up?.total) ?? Object.keys(ups).length, broken: count(broken?.total) ?? symbols(broken).length, down: count(down?.total) ?? symbols(down).length },
    truncated: up?.truncated === true,
  };
  if (poolCarriesReasons(stocks)) record.reasons = true;
  if (poolCarriesFacts(stocks)) record.facts = true;
  return record;
}

const isRecord = (record) =>
  isObject(record) && isObject(record.up) && Array.isArray(record.broken) && Array.isArray(record.down) && isObject(record.totals);

// A kept day still to be topped up: kept without reasons or without the three
// facts, and not yet given up on.
const wantsTopUp = (record) => (record.reasons !== true || record.facts !== true) && (count(record.rt) ?? 0) < MAX_TOP_UPS;

/**
 * `getStore()` gives the cache store at each read and write; `fetchDay(kind,
 * dateYmd)` asks one pool ("up", "broken" or "down") of one day (null: no
 * source, nothing is filled). days() is the kept records by date; fill(dates)
 * starts filling the dates not kept yet and returns at once (its promise is
 * for tests); status() says what has been asked.
 */
export function createDayBook({
  getStore,
  fetchDay = null,
  now = () => new Date(),
  sleep = realSleep,
  spacingMs = SPACING_MS,
  retryMs = RETRY_MS,
  keep = KEEP_DAYS,
  topUpsPerFill = TOP_UPS_PER_FILL,
  log = () => {},
} = {}) {
  let saved = null; // { v, asked, days }
  let running = null;
  let retryAt = 0;
  let lastAskAt = -Infinity;

  function load() {
    if (saved) return saved;
    saved = { v: 1, asked: 0, days: {} };
    try {
      const file = getStore().readJson(FILE, null);
      if (file?.v === 1 && isObject(file.days)) {
        saved.asked = count(file.asked) ?? 0;
        for (const [date, record] of Object.entries(file.days)) if (DATE_RE.test(date) && isRecord(record)) saved.days[date] = record;
      }
    } catch { /* an empty book */ }
    return saved;
  }
  function write() {
    const book = load();
    const dates = Object.keys(book.days).sort();
    for (const date of dates.slice(0, Math.max(0, dates.length - keep))) delete book.days[date];
    try { getStore().writeJson(FILE, book); } catch { /* kept in memory all the same */ }
  }

  async function ask(kind, date) {
    const wait = lastAskAt + spacingMs - now().getTime();
    if (wait > 0) await sleep(wait);
    lastAskAt = now().getTime();
    load().asked += 1;
    return fetchDay(kind, date.replaceAll("-", ""));
  }

  // A day kept before reasons or the three facts were stored: ask the limit-up
  // pool alone and merge reasons, names and the facts in (what the answer
  // lacks keeps its old value); the kept streaks and times stay as they were.
  // False when the ask failed (the filling stops); an answer that leaves
  // reasons or facts still missing is counted on the day and the filling goes on.
  async function topUp(date) {
    let pool;
    try {
      pool = await ask("up", date);
    } catch (error) {
      retryAt = now().getTime() + retryMs;
      log(`轨迹回补 ${date} 补原因和换手封单没取到：${error?.message ?? error}`);
      write();
      return false;
    }
    const stocks = Array.isArray(pool?.stocks) ? pool.stocks : [];
    const record = load().days[date];
    // The kept day has up stocks, so an empty pool gives it nothing: counted, and the next date is asked.
    const kept = Object.keys(record.up).length > 0;
    const gotReasons = kept ? stocks.some((stock) => reasonTextOf(stock) !== null) : poolCarriesReasons(stocks);
    const gotFacts = kept ? stocks.some((stock) => amountOrNull(stock?.turnoverPercent) !== null) : poolCarriesFacts(stocks);
    const byStock = new Map(stocks.map((stock) => [stock?.symbol, stock]));
    for (const [symbol, entry] of Object.entries(record.up)) {
      const stock = byStock.get(symbol);
      entry.n = typeof stock?.name === "string" && stock.name ? stock.name : entry.n ?? null;
      entry.r = reasonTextOf(stock) ?? (typeof entry.r === "string" ? entry.r : null);
      entry.o = amountOrNull(stock?.turnoverPercent) ?? amountOrNull(entry.o);
      entry.a = amountOrNull(stock?.sealAmount) ?? amountOrNull(entry.a);
      entry.c = amountOrNull(stock?.floatCap) ?? amountOrNull(entry.c);
    }
    if (gotReasons) record.reasons = true;
    if (gotFacts) record.facts = true;
    if (record.reasons !== true || record.facts !== true) {
      record.rt = (count(record.rt) ?? 0) + 1;
      retryAt = now().getTime() + retryMs;
      const missing = [record.reasons !== true ? "原因" : null, record.facts !== true ? "换手、封单和流通市值" : null].filter(Boolean).join("和");
      log(record.rt >= MAX_TOP_UPS
        ? `轨迹回补 ${date} 补${missing}：问了 ${record.rt} 次都没带${missing}，这一天不再补`
        : `轨迹回补 ${date} 补${missing}：这次没带${missing}，先问后面的日子`);
      write();
      return true;
    }
    write();
    log(`轨迹回补 ${date} 补上了涨停原因和换手、封单、流通市值`);
    return true;
  }

  async function run(dates) {
    let toppedUp = 0;
    for (const date of dates) {
      const kept = load().days[date];
      if (kept) {
        if (!wantsTopUp(kept) || toppedUp >= topUpsPerFill) continue;
        toppedUp += 1;
        if (!(await topUp(date))) return;
        continue;
      }
      const pools = {};
      try {
        for (const kind of KINDS) pools[kind] = await ask(kind, date);
      } catch (error) {
        retryAt = now().getTime() + retryMs;
        log(`轨迹回补 ${date} 没取到：${error?.message ?? error}`);
        write();
        return;
      }
      // Kept even without reasons (streaks and times are useful); it is topped up later.
      load().days[date] = dayRecordOf(pools);
      write();
      log(`轨迹回补 ${date} 已存（累计问了 ${load().asked} 次）`);
    }
  }

  return {
    days() {
      return new Map(Object.entries(load().days));
    },
    // Symbol -> reason tags of a kept day; null when the day is not kept or
    // was kept without reasons.
    reasonsOf(date) {
      const record = load().days[date];
      if (!record || record.reasons !== true) return null;
      const tags = Object.entries(record.up).map(([symbol, entry]) => [symbol, reasonTags(entry?.r)]).filter(([, list]) => list.length);
      // A day marked as carrying reasons whose limit-ups have none was kept from a pool that gave none.
      return tags.length || !Object.keys(record.up).length ? new Map(tags) : null;
    },
    fill(dates) {
      if (!fetchDay || running || now().getTime() < retryAt) return running ?? Promise.resolve();
      const missing = [...new Set(dates)].filter((date) => DATE_RE.test(date) && (!load().days[date] || wantsTopUp(load().days[date]))).sort();
      if (!missing.length) return Promise.resolve();
      running = run(missing).finally(() => { running = null; });
      return running;
    },
    status: () => ({ filling: Boolean(running), asked: load().asked, kept: Object.keys(load().days).length, retryAt: retryAt || null }),
  };
}

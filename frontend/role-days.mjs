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

const FILE = "role-days.json";
const KEEP_DAYS = 40;
const SPACING_MS = 30_000;
const RETRY_MS = 30 * 60_000;
const KINDS = ["up", "broken", "down"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const timeOrNull = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

const reasonsOf = (stock) => (Array.isArray(stock?.reasons) ? stock.reasons.filter((tag) => typeof tag === "string" && tag) : []);

// An empty pool has nothing to give reasons to (complete as it is); otherwise
// at least one stock must have a reason, or the source gave none at all.
const poolCarriesReasons = (stocks) => stocks.length === 0 || stocks.some((stock) => reasonsOf(stock).length > 0);

/**
 * A day record from the three pools: { up: { symbol: { s, b, f, l, t } },
 * broken: [symbol], down: [symbol], totals: { up, broken, down }, truncated }.
 * s the pool's streak, b times the seal broke, f and l the first and last
 * seal (HHMMSS), t the board type (一字板, T字板, 换手板) or null, r the
 * stock's limit-up reasons (left out when it has none). `reasons: true` marks
 * a record whose limit-up pool was kept with its reasons.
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
    };
    const r = reasonsOf(stock);
    if (r.length) ups[stock.symbol].r = r;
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
  return record;
}

const isRecord = (record) =>
  isObject(record) && isObject(record.up) && Array.isArray(record.broken) && Array.isArray(record.down) && isObject(record.totals);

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

  // A day kept before reasons were stored: ask the limit-up pool alone and
  // merge the reasons in; the kept streaks and times stay as they were.
  async function topUp(date) {
    let pool;
    try {
      pool = await ask("up", date);
    } catch (error) {
      retryAt = now().getTime() + retryMs;
      log(`轨迹回补 ${date} 补原因没取到：${error?.message ?? error}`);
      write();
      return false;
    }
    const stocks = Array.isArray(pool?.stocks) ? pool.stocks : [];
    const record = load().days[date];
    // The kept day has up stocks, so an empty or reasonless pool is no answer: same as a failed ask.
    const carries = Object.keys(record.up).length ? stocks.some((stock) => reasonsOf(stock).length > 0) : poolCarriesReasons(stocks);
    if (!carries) {
      retryAt = now().getTime() + retryMs;
      log(`轨迹回补 ${date} 补原因：这次没带原因，先停一会儿`);
      write();
      return false;
    }
    const byStock = new Map(stocks.map((stock) => [stock?.symbol, reasonsOf(stock)]));
    for (const [symbol, entry] of Object.entries(record.up)) {
      const r = byStock.get(symbol);
      if (r?.length) entry.r = r;
    }
    record.reasons = true;
    write();
    log(`轨迹回补 ${date} 补上了涨停原因`);
    return true;
  }

  async function run(dates) {
    for (const date of dates) {
      if (load().days[date]) {
        if (load().days[date].reasons !== true && !(await topUp(date))) return;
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
      return new Map(Object.entries(record.up).filter(([, entry]) => Array.isArray(entry.r)).map(([symbol, entry]) => [symbol, [...entry.r]]));
    },
    fill(dates) {
      if (!fetchDay || running || now().getTime() < retryAt) return running ?? Promise.resolve();
      const missing = [...new Set(dates)].filter((date) => DATE_RE.test(date) && load().days[date]?.reasons !== true).sort();
      if (!missing.length) return Promise.resolve();
      running = run(missing).finally(() => { running = null; });
      return running;
    },
    status: () => ({ filling: Boolean(running), asked: load().asked, kept: Object.keys(load().days).length, retryAt: retryAt || null }),
  };
}

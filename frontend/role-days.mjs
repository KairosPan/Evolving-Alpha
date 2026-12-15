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
// Since 2026-12-15 a record also keeps each limit-up's name and the source's
// reason for it (`n`, `r`), and says so (`reasons: true`): the market page
// finds a theme's limit-ups off its list by them. A day kept before that has
// none; its limit-up pool is asked once more (one ask) and its record keeps
// the rest as it was.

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

/**
 * A day record from the three pools: { up: { symbol: { s, b, f, l, t } },
 * broken: [symbol], down: [symbol], totals: { up, broken, down }, truncated,
 * reasons: true }. s the pool's streak, b times the seal broke, f and l the
 * first and last seal (HHMMSS), t the board type (一字板, T字板, 换手板) or
 * null; n the name and r the source's reason, each a string or null.
 */
export function dayRecordOf({ up, broken, down }) {
  const ups = {};
  for (const stock of Array.isArray(up?.stocks) ? up.stocks : []) {
    if (typeof stock?.symbol !== "string") continue;
    ups[stock.symbol] = {
      s: Number.isSafeInteger(stock.streak) && stock.streak > 0 ? stock.streak : 1,
      b: count(stock.brokenCount) ?? 0,
      f: timeOrNull(stock.firstSealTime),
      l: timeOrNull(stock.lastSealTime),
      t: typeof stock.boardType === "string" && stock.boardType ? stock.boardType : null,
      n: typeof stock.name === "string" && stock.name ? stock.name : null,
      r: typeof stock.reason === "string" && stock.reason ? stock.reason : null,
    };
  }
  const symbols = (pool) => (Array.isArray(pool?.symbols) ? pool.symbols.filter((symbol) => typeof symbol === "string") : []);
  return {
    up: ups,
    broken: symbols(broken),
    down: symbols(down),
    totals: { up: count(up?.total) ?? Object.keys(ups).length, broken: count(broken?.total) ?? symbols(broken).length, down: count(down?.total) ?? symbols(down).length },
    truncated: up?.truncated === true,
    reasons: true,
  };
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

  async function run(dates) {
    for (const date of dates) {
      const kept = load().days[date];
      if (kept?.reasons === true) continue;
      if (kept) {
        // Kept before reasons were: the limit-up pool once more, the rest stays.
        let up;
        try {
          up = await ask("up", date);
        } catch (error) {
          retryAt = now().getTime() + retryMs;
          log(`轨迹回补 ${date} 的涨停原因没取到：${error?.message ?? error}`);
          write();
          return;
        }
        const again = dayRecordOf({ up });
        load().days[date] = { ...kept, up: again.up, totals: { ...kept.totals, up: again.totals.up }, truncated: again.truncated, reasons: true };
        write();
        log(`轨迹回补 ${date} 补上了涨停原因（累计问了 ${load().asked} 次）`);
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
      load().days[date] = dayRecordOf(pools);
      write();
      log(`轨迹回补 ${date} 已存（累计问了 ${load().asked} 次）`);
    }
  }

  return {
    days() {
      return new Map(Object.entries(load().days));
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

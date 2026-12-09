import { fetchDailyBars } from "./market-provider.mjs";
import { getMarketSession } from "./market-calendar.mjs";
import { CORE_GROUPS } from "./core-sector-config.mjs";
import { fetchSectorDailyBars } from "./sector-provider.mjs";

const DAY = 86_400_000;
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const chinaDate = (time) => new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
const validDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};

function normalize(raw, symbol, today, index) {
  if (!raw || raw.symbol !== symbol || !Array.isArray(raw.bars) || raw.bars.length > 1500)
    throw new Error("Invalid daily history");
  if (!index && !["qfq", "none"].includes(raw.adjustment))
    throw new Error("Invalid adjustment");
  const byDate = new Map();
  for (const bar of raw.bars) {
    if (!bar || !validDate(bar.date) || bar.date > today || !finite(bar.close) || bar.close <= 0)
      continue;
    if (!index && (
      !["open", "high", "low"].every((key) => finite(bar[key]) && bar[key] > 0) ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close, bar.high) ||
      !finite(bar.volumeShares) || bar.volumeShares < 0
    )) continue;
    byDate.set(bar.date, {
      date: bar.date,
      close: bar.close,
      volumeShares: finite(bar.volumeShares) && bar.volumeShares >= 0 ? bar.volumeShares : null,
    });
  }
  const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!bars.length) throw new Error("No valid daily history");
  return {
    bars,
    adjustment: index ? "none" : raw.adjustment,
    sourceUrl: typeof raw.sourceUrl === "string" && /^https:\/\//.test(raw.sourceUrl)
      ? raw.sourceUrl : null,
  };
}

const SECTOR_STOCK_RE = /^(?:sh60\d{4}|sh688\d{3}|sz00\d{4}|sz30\d{4})$/;
/** Stock codes the board fetches daily bars for: sh60, sh688, sz00, sz30. */
export const isSectorStockSymbol = (symbol) =>
  typeof symbol === "string" && SECTOR_STOCK_RE.test(symbol);
/** Themes one snapshot may show. */
export const MAX_SECTOR_GROUPS = 16;
/**
 * Daily-bar series one snapshot may need: distinct stocks plus distinct sector
 * indices. Each is read once a trading day, at most 40 an hour (the daily-bar
 * gate), so a full list takes some three hours after the close to be read.
 */
export const MAX_SECTOR_RESOURCES = 128;

// Checks a group list and copies it, with the daily-bar resources it needs,
// in the order they are read: every theme's index and leaders, then the
// followers. When one window cannot take them all, the followers wait.
function universeOf(groups, { allowEmpty = false } = {}) {
  if (!Array.isArray(groups) || (!groups.length && !allowEmpty) || groups.length > MAX_SECTOR_GROUPS)
    throw new RangeError("Invalid core-sector groups");
  const universe = structuredClone(groups);
  const resources = new Map();
  const addStocks = (stocks) => {
    for (const stock of stocks) {
      if (!isSectorStockSymbol(stock.symbol))
        throw new RangeError("Invalid observation symbol");
      resources.set(`stock:${stock.symbol}`, { ...stock, index: false });
    }
  };
  for (const group of universe) {
    if ((group.index !== null && !/^BK\d{4}$/.test(group.index?.symbol)) ||
        !Array.isArray(group.cores) || !Array.isArray(group.followers))
      throw new RangeError("Invalid core-sector group");
    if (group.index) resources.set(`index:${group.index.symbol}`, { ...group.index, index: true });
    addStocks(group.cores);
  }
  for (const group of universe) addStocks(group.followers);
  if (resources.size > MAX_SECTOR_RESOURCES) throw new RangeError("Observation universe too large");
  return { universe, resources };
}

const BAR_FILE = "daily-bars.json";
/**
 * Keeps the daily bars in a store (the server's is its cache directory), so a
 * restart reads them from disk instead of asking the sources again. `getStore`
 * is called at each read and write, so nothing is opened before the first snapshot.
 */
export const barCacheIn = (getStore) => ({
  read: () => getStore().readJson(BAR_FILE, null),
  write: (saved) => getStore().writeJson(BAR_FILE, saved),
});

const SAVED_KEY = /^(?:stock:(?:sh|sz)\d{6}|index:BK\d{4})$/;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// One series as normalize() leaves it: completed days, oldest first.
const isSavedSeries = (data) =>
  isRecord(data) && Array.isArray(data.bars) && data.bars.length <= 1500 &&
  data.bars.every((bar, i) =>
    isRecord(bar) && validDate(bar.date) && finite(bar.close) && bar.close > 0 &&
    (bar.volumeShares === null || (finite(bar.volumeShares) && bar.volumeShares >= 0)) &&
    (i === 0 || data.bars[i - 1].date < bar.date)) &&
  ["qfq", "none"].includes(data.adjustment) &&
  (data.sourceUrl === null || (typeof data.sourceUrl === "string" && /^https:\/\//.test(data.sourceUrl)));
// The saved series as [key, { receivedAt, data }] pairs; none when the file is
// not exactly what a save writes. It is a copy of what the sources gave, so a
// file that cannot be used is read from them again rather than repaired.
function savedSeries(saved) {
  if (!isRecord(saved) || saved.v !== 1 || !isRecord(saved.entries)) return [];
  const list = Object.entries(saved.entries);
  return list.every(([key, entry]) =>
    SAVED_KEY.test(key) && isRecord(entry) && finite(entry.receivedAt) && isSavedSeries(entry.data))
    ? list : [];
}

/**
 * Read-only observation universe; no user-provided upstream URLs. `groups` is
 * a fixed, non-empty list, checked here, or a function returning the current
 * list, read and checked on every snapshot; an empty current list gives an
 * empty snapshot. Daily bars are kept per symbol, so an edited list fetches
 * only the stocks it adds. A trading day counts once its close is `settleMs`
 * old: a series is read again only after the next such close, and holds no bar
 * for a later day. With `barCache` ({ read, write }, see barCacheIn) the series
 * outlive the process. A source that answers a request with an HTTP error, or
 * fails three reads in a row, is not asked again, for any symbol, until
 * `refusalCooldownMs` has passed. No source is asked more than `maxReads`
 * times in `readWindowMs`: on a long list the rest are read in later windows.
 */
export function createCoreSectorService({
  fetchDailyBarsImpl = fetchDailyBars,
  fetchSectorDailyBarsImpl = fetchSectorDailyBars,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  groups = CORE_GROUPS,
  settleMs = 300_000,
  retryDelayMs = 10_000,
  refusalCooldownMs = 600_000,
  maxReads = 40,
  readWindowMs = 2_400_000,
  concurrency = 8,
  barCache = null,
} = {}) {
  if (![settleMs, retryDelayMs, refusalCooldownMs, readWindowMs].every((n) => finite(n) && n >= 0) ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16 ||
      !Number.isInteger(maxReads) || maxReads < 1 ||
      (barCache !== null && !["read", "write"].every((name) => typeof barCache?.[name] === "function")))
    throw new RangeError("Invalid core-sector cache options");
  const fixed = typeof groups === "function" ? null : universeOf(groups);
  const entries = new Map();
  // When each source may be asked again. An HTTP error (Tencent's firewall
  // page is a 501) means the source is refusing this machine, not one symbol:
  // asking for the rest, and again on every snapshot, only keeps it refusing.
  // Three reads in a row with no answer (Eastmoney drops the connection
  // instead) are taken the same way; `failures` counts them per source.
  const refusedUntil = { stock: 0, index: 0 };
  const failures = { stock: 0, index: 0 };
  // When each source was asked within the last `readWindowMs`. Tencent's
  // firewall was seen to refuse this machine after some 50 daily-bar reads in
  // a few minutes (twice, at 51 and 53) and to take them again 39 minutes
  // later, so a round stays under `maxReads` and the series left over are
  // read once the window, 40 minutes, has passed.
  const reads = { stock: [], index: [] };
  function mayRead(source, time) {
    reads[source] = reads[source].filter((at) => time - at < readWindowMs);
    return reads[source].length < maxReads;
  }
  // Whether the saved series have been read (once, at the first snapshot), and
  // whether any series was read from a source since the last save.
  let restored = barCache === null;
  let unsaved = false;
  const queue = [];
  let running = 0;
  function clock() {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
      throw new RangeError("Invalid clock");
    return value.getTime();
  }
  // The latest trading day whose close is at least `settleMs` old. Before
  // that, the day's bar may still show the last price ahead of the closing auction.
  function latestCompleted(time) {
    const at = time - settleMs;
    const today = chinaDate(at);
    const session = getMarketSessionImpl(new Date(at));
    const complete = session.status === "postmarket"
      ? session.expectedQuoteDate
      : getMarketSessionImpl(new Date(Date.parse(`${today}T00:00:00+08:00`) - 1)).expectedQuoteDate;
    if (!validDate(complete)) throw new RangeError("当前日期超出已核实的交易日历。");
    return complete;
  }
  function validatedDate(input, time) {
    const defaultDate = latestCompleted(time);
    const date = input === undefined || input === "" ? defaultDate : input;
    if (!validDate(date)) throw new RangeError("请选择有效的 YYYY-MM-DD 日期。");
    if (date > defaultDate) throw new RangeError("只能观察最近已完成交易日及以前的数据。");
    if (date < chinaDate(time - 120 * DAY)) throw new RangeError("请选择最近 120 天内的交易日；日线源仅提供最近约 60 个交易日。");
    const session = getMarketSessionImpl(new Date(`${date}T16:00:00+08:00`));
    if (session.status !== "postmarket" || session.expectedQuoteDate !== date)
      throw new RangeError("所选日期不是已核实的交易日。");
    return { date, defaultDate };
  }
  function validateDate(input) { return validatedDate(input, clock()).date; }
  async function limited(task) {
    if (running >= concurrency) await new Promise((resolve) => queue.push(resolve));
    else running += 1;
    try { return await task(); }
    finally {
      const next = queue.shift();
      if (next) next();
      else running -= 1;
    }
  }
  async function load(key, resource) {
    let entry = entries.get(key);
    if (!entry) {
      entry = { data: null, receivedAt: null, retryAt: 0, error: false, pending: null };
      entries.set(key, entry);
    }
    if (entry.pending) return entry.pending;
    const time = clock();
    const day = latestCompleted(time);
    const source = resource.index ? "index" : "stock";
    // What is served without asking the source: the bars read earlier, if any.
    const held = () => ({ ...entry, error: true, cacheState: entry.data ? "stale" : "unavailable", pending: null });
    if (entry.error && time < entry.retryAt) return held();
    // Read since the latest settled close: nothing in it can have changed.
    if (entry.data && !entry.error && entry.day === day)
      return { ...entry, cacheState: "cached", pending: null };
    if (time < refusedUntil[source] || !mayRead(source, time)) return held();
    entry.pending = limited(async () => {
      // While this one waited its turn the source may have refused another
      // request, or the window may have filled.
      const started = clock();
      if (started < refusedUntil[source] || !mayRead(source, started)) return held();
      reads[source].push(started);
      let cacheState;
      try {
        const raw = await (resource.index ? fetchSectorDailyBarsImpl : fetchDailyBarsImpl)(resource.symbol);
        const at = clock();
        const through = latestCompleted(at);
        const data = normalize(raw, resource.symbol, chinaDate(at), resource.index);
        // A day still trading, or one whose close has not settled, has no bar yet.
        data.bars = data.bars.filter((bar) => bar.date <= through);
        entry.data = data;
        entry.receivedAt = at;
        entry.day = through;
        entry.error = false;
        entry.retryAt = 0;
        cacheState = "fresh";
        unsaved = true;
        failures[source] = 0;
      } catch (error) {
        entry.error = true;
        entry.retryAt = clock() + Math.max(10_000, retryDelayMs);
        failures[source] += 1;
        if (error?.code === "PROVIDER_HTTP_ERROR" || failures[source] >= 3) {
          refusedUntil[source] = clock() + refusalCooldownMs;
          failures[source] = 0;
        }
        cacheState = entry.data ? "stale" : "unavailable";
      }
      return { ...entry, cacheState, pending: null };
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  }
  function restore() {
    if (restored) return;
    restored = true;
    let saved;
    try { saved = barCache.read(); } catch { return; }
    for (const [key, { receivedAt, data }] of savedSeries(saved)) {
      let day;
      // A time the calendar does not cover: the series is read again.
      try { day = latestCompleted(receivedAt); } catch { continue; }
      if (!entries.has(key)) entries.set(key, { data, receivedAt, day, retryAt: 0, error: false, pending: null });
    }
  }
  // Writes the series of the current themes when any was read since the last
  // save. False when that write failed; the next snapshot tries again.
  function save(resources) {
    if (barCache === null || !unsaved) return true;
    const saved = {};
    for (const key of resources.keys()) {
      const entry = entries.get(key);
      if (entry?.data) saved[key] = { receivedAt: entry.receivedAt, data: entry.data };
    }
    try { barCache.write({ v: 1, entries: saved }); } catch { return false; }
    unsaved = false;
    return true;
  }
  function previousSession(date) {
    return getMarketSessionImpl(new Date(Date.parse(`${date}T00:00:00+08:00`) - 1)).expectedQuoteDate;
  }
  function observation(descriptor, entry, date, index = false) {
    const bars = (entry.data?.bars || []).filter((bar) => bar.date <= date).slice(-60);
    const last = bars.at(-1);
    const previous = bars.at(-2);
    const exact = last?.date === date;
    const expectedPreviousDate = previousSession(date);
    const previousMatches = previous?.date === expectedPreviousDate;
    const changePercent = exact && previousMatches ? (last.close / previous.close - 1) * 100 : null;
    const status = !exact ? "missing" : entry.cacheState === "stale" ? "stale" : "ok";
    return {
      ...descriptor,
      source: index ? descriptor.source || "eastmoney" : "tencent",
      sourceUrl: entry.data?.sourceUrl || (index
        ? `https://quote.eastmoney.com/bk/90.${descriptor.symbol}.html`
        : `https://gu.qq.com/${descriptor.symbol}`),
      adjustment: entry.data?.adjustment ?? null,
      bars: bars.map((bar) => ({ ...bar })),
      asOfDate: last?.date ?? null,
      close: exact ? last.close : null,
      changePercent,
      previousDate: exact ? previous?.date ?? null : null,
      volumeShares: exact ? last.volumeShares : null,
      receivedAt: entry.receivedAt == null ? null : new Date(entry.receivedAt).toISOString(),
      status,
      cache: { state: entry.cacheState },
      error: !entry.data ? "日线源暂不可用" : !exact ? "缺少所选交易日日线" : entry.error ? "更新失败，显示上次取得的日线" : !previousMatches ? "缺少上一交易日日线，无法计算当日涨跌幅" : null,
    };
  }
  function breadthOf(stocks) {
    const valid = stocks.filter((stock) => finite(stock.changePercent));
    return {
      up: valid.filter((stock) => stock.changePercent > 0).length,
      down: valid.filter((stock) => stock.changePercent < 0).length,
      flat: valid.filter((stock) => stock.changePercent === 0).length,
      valid: valid.length,
      total: stocks.length,
      averageChangePercent: valid.length
        ? valid.reduce((sum, stock) => sum + stock.changePercent, 0) / valid.length : null,
    };
  }
  function sampleTrend(stocks, date) {
    const prices = stocks.map((stock) => new Map(stock.bars.map((bar) => [bar.date, bar.close])));
    const dates = [];
    let cursor = date;
    while (prices.length && dates.length < 20 && prices.every((map) => map.has(cursor))) {
      dates.unshift(cursor);
      const prior = previousSession(cursor);
      if (!validDate(prior) || prior >= cursor) break;
      cursor = prior;
    }
    if (dates.length < 2) return [];
    return dates.map((date) => ({
      date,
      changePercent: prices.reduce((sum, map) => sum + (map.get(date) / map.get(dates[0]) - 1) * 100, 0) / prices.length,
    }));
  }
  async function snapshot({ date: input } = {}) {
    const time = clock();
    const { date, defaultDate } = validatedDate(input, time);
    const { universe, resources } = fixed ?? universeOf(groups(), { allowEmpty: true });
    restore();
    const loaded = new Map(await Promise.all([...resources].map(async ([key, resource]) => [key, await load(key, resource)])));
    const warnings = [];
    const resultGroups = universe.map((group) => {
      const index = group.index && observation(group.index, loaded.get(`index:${group.index.symbol}`), date, true);
      const coreSymbols = new Set(group.cores.map((stock) => stock.symbol));
      const stockObservation = (stock) => {
        const item = observation(stock, loaded.get(`stock:${stock.symbol}`), date);
        return { ...item, relativePercent: finite(item.changePercent) && finite(index?.changePercent)
          ? item.changePercent - index.changePercent : null };
      };
      const cores = group.cores.map(stockObservation);
      const seen = new Set();
      const followers = group.followers.filter((stock) => {
        if (coreSymbols.has(stock.symbol) || seen.has(stock.symbol)) return false;
        seen.add(stock.symbol); return true;
      }).map(stockObservation);
      const breadth = breadthOf(followers);
      for (const item of [index, ...cores, ...followers]) {
        if (item?.error) warnings.push(`${item.name}：${item.error}。`);
      }
      const result = { ...group, index, cores, followers, breadth };
      if (!index) {
        const members = [...cores, ...followers];
        result.sampleBreadth = breadthOf(members);
        result.sampleTrend = sampleTrend(members, date);
      }
      return result;
    });
    if (!save(resources)) warnings.push("日线没能存到数据目录，重启后要重新获取。");
    const loadedValues = [...loaded.values()];
    const available = loadedValues.filter((entry) => entry.data);
    const servedAt = new Date(clock()).toISOString();
    // An empty list (only a groups function can give one) is missing
    // nothing: it is fresh as of now.
    const empty = !loadedValues.length;
    const cacheState = empty ? "fresh"
      : !available.length ? "unavailable"
      : loadedValues.some((entry) => ["stale", "unavailable"].includes(entry.cacheState)) ? "stale"
      : loadedValues.some((entry) => entry.cacheState === "fresh") ? "fresh" : "cached";
    return {
      date,
      defaultDate,
      receivedAt: empty ? servedAt
        : available.length ? new Date(Math.min(...available.map((entry) => entry.receivedAt))).toISOString() : null,
      servedAt,
      cache: {
        state: cacheState,
        partial: loadedValues.some((entry) => entry.cacheState === "unavailable") && available.length > 0,
        hasStale: loadedValues.some((entry) => entry.cacheState === "stale"),
      },
      groups: resultGroups,
      warnings,
      priceNote: "涨跌幅按所选交易日与上一交易日日线收盘计算；股票优先使用前复权，可能与交易所当日涨跌幅略有差异。",
    };
  }
  return { snapshot, validateDate };
}

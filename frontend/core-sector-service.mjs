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
/** Daily-bar series one snapshot may need: distinct stocks plus distinct sector indices. */
export const MAX_SECTOR_RESOURCES = 64;

// Checks a group list and copies it, with the daily-bar resources it needs.
function universeOf(groups, { allowEmpty = false } = {}) {
  if (!Array.isArray(groups) || (!groups.length && !allowEmpty) || groups.length > 8)
    throw new RangeError("Invalid core-sector groups");
  const universe = structuredClone(groups);
  const resources = new Map();
  for (const group of universe) {
    if ((group.index !== null && !/^BK\d{4}$/.test(group.index?.symbol)) ||
        !Array.isArray(group.cores) || !Array.isArray(group.followers))
      throw new RangeError("Invalid core-sector group");
    if (group.index) resources.set(`index:${group.index.symbol}`, { ...group.index, index: true });
    for (const stock of [...group.cores, ...group.followers]) {
      if (!isSectorStockSymbol(stock.symbol))
        throw new RangeError("Invalid observation symbol");
      resources.set(`stock:${stock.symbol}`, { ...stock, index: false });
    }
  }
  if (resources.size > MAX_SECTOR_RESOURCES) throw new RangeError("Observation universe too large");
  return { universe, resources };
}

/**
 * Read-only observation universe; no user-provided upstream URLs. `groups` is
 * a fixed, non-empty list, checked here, or a function returning the current
 * list, read and checked on every snapshot; an empty current list gives an
 * empty snapshot. Daily bars are cached per symbol, so an edited list fetches
 * only the stocks it adds.
 */
export function createCoreSectorService({
  fetchDailyBarsImpl = fetchDailyBars,
  fetchSectorDailyBarsImpl = fetchSectorDailyBars,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  groups = CORE_GROUPS,
  ttlMs = 300_000,
  retryDelayMs = 10_000,
  concurrency = 8,
} = {}) {
  if (![ttlMs, retryDelayMs].every((n) => finite(n) && n >= 0) ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new RangeError("Invalid core-sector cache options");
  const fixed = typeof groups === "function" ? null : universeOf(groups);
  const entries = new Map();
  const queue = [];
  let running = 0;
  function clock() {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
      throw new RangeError("Invalid clock");
    return value.getTime();
  }
  function latestCompleted(time) {
    const today = chinaDate(time);
    const session = getMarketSessionImpl(new Date(time));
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
    if (entry.error && time < entry.retryAt)
      return { ...entry, cacheState: entry.data ? "stale" : "unavailable", pending: null };
    if (entry.data && !entry.error && time - entry.receivedAt < ttlMs)
      return { ...entry, cacheState: "cached", pending: null };
    entry.pending = limited(async () => {
      let cacheState;
      try {
        const raw = await (resource.index ? fetchSectorDailyBarsImpl : fetchDailyBarsImpl)(resource.symbol);
        entry.data = normalize(raw, resource.symbol, chinaDate(clock()), resource.index);
        entry.receivedAt = clock();
        entry.error = false;
        entry.retryAt = 0;
        cacheState = "fresh";
      } catch {
        entry.error = true;
        entry.retryAt = clock() + Math.max(10_000, retryDelayMs);
        cacheState = entry.data ? "stale" : "unavailable";
      }
      return { ...entry, cacheState, pending: null };
    }).finally(() => { entry.pending = null; });
    return entry.pending;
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

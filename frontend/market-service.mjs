import { fetchQuotes, fetchDailyBars, MAX_SYMBOLS } from "./market-provider.mjs";
import { getMarketSession } from "./market-calendar.mjs";
import { INDICES, DEFAULT_WATCH } from "./market-defaults.js";
import { CORE_GROUPS } from "./core-sector-config.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const INDEX_SYMBOLS = new Set(INDICES);
const QUOTE_FIELDS = [
  "last",
  "previousClose",
  "open",
  "high",
  "low",
  "change",
  "changePercent",
  "volumeShares",
  "amountCny",
];
const REQUIRED_FIELDS = ["last", "quotedAt"];
const QUOTE_ERROR = "行情获取失败，请稍后重试。";
const HISTORY_ERROR = "历史行情获取失败，请稍后重试。";
const BUSY_ERROR = "行情服务繁忙，请稍后重试。";

export const DEFAULT_SYMBOLS = Object.freeze([...INDICES, ...DEFAULT_WATCH]);

const MAIN_BOARD_RE = /^(?:sh60\d{4}|sz00\d{4})$/;

// Shared by both validators: the four indices plus `pattern`, trimmed,
// lower-cased, de-duplicated, sorted, at most `max`.
function checkSymbols(input, pattern, message, max) {
  const values =
    typeof input === "string" ? input.trim().split(/[\s,]+/) : input;
  if (!Array.isArray(values) || !values.length)
    throw new RangeError("请提供至少一个证券代码。");
  const result = [];
  for (const value of values) {
    if (typeof value !== "string")
      throw new RangeError("证券代码必须是字符串。");
    const symbol = value.trim().toLowerCase();
    if (!INDEX_SYMBOLS.has(symbol) && !pattern.test(symbol)) {
      throw new RangeError(message);
    }
    if (!result.includes(symbol)) result.push(symbol);
    if (result.length > max) throw new RangeError(`一次最多查询 ${max} 个证券。`);
  }
  return result.sort();
}

/** Indices plus main board only (snapshot, history, AI analysis). */
export function validateSymbols(input = DEFAULT_SYMBOLS) {
  return checkSymbols(input, MAIN_BOARD_RE, "仅支持指定指数及沪深主板证券代码。", 20);
}

/**
 * Indices plus main board, ChiNext and STAR (quotes()). No default list. Up to
 * what one request to the source carries, so a whole board is one request.
 */
export function validateQuoteSymbols(input) {
  return checkSymbols(
    input,
    SYMBOL_RE,
    "仅支持指定指数及沪深主板、创业板、科创板证券代码。",
    MAX_SYMBOLS,
  );
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function chinaDate(ms) {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return (
    Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
  );
}
function quoteTime(value) {
  if (typeof value !== "string") return null;
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (
    !match ||
    !validDate(match[1]) ||
    +match[2] > 23 ||
    +match[3] > 59 ||
    +match[4] > 59
  )
    return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeQuotes(raw, symbols, nowMs) {
  if (!Array.isArray(raw)) throw new Error("Invalid response");
  const bySymbol = Object.create(null);
  for (const item of raw) {
    if (item && typeof item === "object" && symbols.includes(item.symbol))
      bySymbol[item.symbol] = item;
  }
  if (!Object.keys(bySymbol).length) throw new Error("Empty response");
  const normalized = symbols.map((symbol) => {
    const item = bySymbol[symbol];
    const missingFields = [];
    const invalidFields = [];
    const quote = {
      symbol,
      name:
        typeof item?.name === "string" && item.name.trim()
          ? item.name.trim()
          : symbol,
      provider: "tencent",
      kind: INDEX_SYMBOLS.has(symbol) ? "index" : "equity",
    };
    for (const field of QUOTE_FIELDS) {
      const value = item?.[field];
      if (value == null) {
        missingFields.push(field);
        quote[field] = null;
      } else if (
        !finite(value) ||
        (["last", "previousClose", "open", "high", "low"].includes(field) &&
          value <= 0) ||
        (["volumeShares", "amountCny"].includes(field) && value < 0)
      ) {
        invalidFields.push(field);
        quote[field] = null;
      } else quote[field] = value;
    }
    quote.quotedAt = typeof item?.quotedAt === "string" ? item.quotedAt : null;
    if (item?.quotedAt == null || item.quotedAt === "")
      missingFields.push("quotedAt");
    else if (quoteTime(item.quotedAt) == null) invalidFields.push("quotedAt");
    return { quote, absent: !item, missingFields, invalidFields };
  });
  if (
    !normalized.some(({ quote }) => {
      const sourceMs = quoteTime(quote.quotedAt);
      return (
        finite(quote.last) &&
        quote.last > 0 &&
        sourceMs != null &&
        sourceMs - nowMs <= 60_000
      );
    })
  )
    throw new Error("No usable quotes");
  return normalized;
}

function missingQuote(symbol) {
  return {
    quote: {
      symbol,
      name: symbol,
      provider: "tencent",
      kind: INDEX_SYMBOLS.has(symbol) ? "index" : "equity",
      ...Object.fromEntries(QUOTE_FIELDS.map((field) => [field, null])),
      quotedAt: null,
    },
    absent: true,
    missingFields: [...QUOTE_FIELDS, "quotedAt"],
    invalidFields: [],
  };
}

function completedSessionBoundary(session, nowMs) {
  if (session.isOpen || !validDate(session.expectedQuoteDate)) return null;
  let threshold = "14:58:00";
  if (session.status === "lunch") threshold = "11:28:00";
  else if (
    session.status === "preopen" &&
    session.expectedQuoteDate === chinaDate(nowMs)
  ) {
    const local = new Date(nowMs + 8 * 3_600_000);
    const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
    if (minute >= 565 && minute < 570) threshold = "09:23:00";
  }
  return `${session.expectedQuoteDate}T${threshold}+08:00`;
}

function assessQuote(item, session, nowMs, forcedStale) {
  const { quote, absent, missingFields, invalidFields } = item;
  const sourceMs = quoteTime(quote.quotedAt);
  const sourceDate = sourceMs == null ? null : chinaDate(sourceMs);
  const expectedDate = validDate(session.expectedQuoteDate)
    ? session.expectedQuoteDate
    : null;
  const minimumSourceTime = completedSessionBoundary(session, nowMs);
  const boundaryMs =
    minimumSourceTime == null ? null : Date.parse(minimumSourceTime);
  const issues = [];
  let quality;
  let qualityLabel;
  if (absent) {
    quality = "missing";
    qualityLabel = "未返回行情";
    issues.push("证券行情缺失");
  } else if (REQUIRED_FIELDS.some((field) => invalidFields.includes(field))) {
    quality = "invalid";
    qualityLabel = "行情字段无效";
    issues.push("价格或行情时间无效");
  } else if (REQUIRED_FIELDS.some((field) => missingFields.includes(field))) {
    quality = "missing";
    qualityLabel = "价格或时间缺失";
    issues.push("缺少价格或行情时间");
  } else if (sourceMs - nowMs > 60_000) {
    quality = "invalid";
    qualityLabel = "行情时间异常";
    issues.push("行情时间超前超过 60 秒");
  } else if (!expectedDate || sourceDate !== expectedDate) {
    quality = "stale";
    qualityLabel = expectedDate ? "行情日期不匹配" : "行情日期未核验";
    issues.push(
      expectedDate
        ? "行情日期与应有交易日不符"
        : "交易日历无法确定应有行情日期",
    );
  } else if (session.isOpen && nowMs - sourceMs > 120_000) {
    quality = "stale";
    qualityLabel = "行情延迟";
    issues.push("开市期间行情延迟超过 120 秒");
  } else if (session.isOpen) {
    quality = "current";
    qualityLabel = "时点有效";
  } else if (boundaryMs != null && sourceMs < boundaryMs) {
    quality = "stale";
    qualityLabel = "时段末行情缺失";
    issues.push("报价未覆盖最近已完成交易时段");
  } else {
    quality = "close";
    qualityLabel = "收盘/休市行情";
  }
  if (forcedStale && (quality === "current" || quality === "close")) {
    quality = "stale";
    qualityLabel = "上次成功行情";
  }
  if (forcedStale) issues.push("上游请求失败，当前为缓存数据");
  return {
    ...quote,
    quality,
    qualityLabel,
    validity: {
      quoteDate: sourceDate,
      expectedQuoteDate: expectedDate,
      sourceAgeMs: sourceMs == null ? null : nowMs - sourceMs,
      priceValid: finite(quote.last) && quote.last > 0,
      timeValid: sourceMs != null && sourceMs - nowMs <= 60_000,
      dateMatches: expectedDate != null && sourceDate === expectedDate,
      minimumSourceTime,
      sessionBoundaryMet:
        boundaryMs == null || sourceMs == null ? null : sourceMs >= boundaryMs,
      missingFields: [...missingFields],
      invalidFields: [...invalidFields],
      issues,
    },
  };
}

function normalizeHistory(raw, symbol, today) {
  if (
    !raw ||
    raw.symbol !== symbol ||
    !["qfq", "none"].includes(raw.adjustment) ||
    !Array.isArray(raw.bars)
  ) {
    throw new Error("Invalid history response");
  }
  const byDate = Object.create(null);
  let rejected = 0;
  let duplicates = 0;
  for (const bar of raw.bars) {
    if (
      !bar ||
      !validDate(bar.date) ||
      bar.date > today ||
      !["open", "close", "high", "low"].every(
        (key) => finite(bar[key]) && bar[key] > 0,
      ) ||
      !finite(bar.volumeShares) ||
      bar.volumeShares < 0 ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close, bar.high)
    ) {
      rejected += 1;
      continue;
    }
    if (byDate[bar.date]) duplicates += 1;
    byDate[bar.date] = {
      date: bar.date,
      open: bar.open,
      close: bar.close,
      high: bar.high,
      low: bar.low,
      volumeShares: bar.volumeShares,
    };
  }
  const bars = Object.values(byDate).sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  if (!bars.length) throw new Error("Empty history response");
  const warnings = [];
  if (rejected) warnings.push(`已剔除 ${rejected} 条无效或未来日期的日线。`);
  if (duplicates) warnings.push(`已合并 ${duplicates} 条同日重复日线。`);
  // The second source (source-fallback.mjs): same forward-adjusted bars, but
  // today's bar comes only after Sina has closed the day.
  if (raw.provider === "sina") warnings.push("腾讯日线这次没读到，这份是新浪的（当天的那根收盘后才有）。");
  return { symbol, adjustment: raw.adjustment, bars, warnings };
}

/** Cache freshness measures retrieval; quote quality independently checks provider time. */
export function createMarketService({
  fetchQuotesImpl = fetchQuotes,
  fetchDailyBarsImpl = fetchDailyBars,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  quoteTtlMs = 15_000,
  historyTtlMs = 300_000,
  retryDelayMs = 10_000,
  maxCacheEntries = 30,
} = {}) {
  for (const value of [
    quoteTtlMs,
    historyTtlMs,
    retryDelayMs,
    maxCacheEntries,
  ]) {
    if (!finite(value) || value < 0)
      throw new RangeError("缓存参数必须是非负有限数值。");
  }
  const limit = Math.min(30, Math.floor(maxCacheEntries));
  if (limit < 1) throw new RangeError("至少保留一个缓存条目。");
  const retryMs = Math.max(10_000, retryDelayMs);
  // One bounded LRU holds data, in-flight promises, and failure cooldowns for both APIs.
  const entries = new Map();
  function clock() {
    const value = now();
    const ms = value instanceof Date ? value.getTime() : NaN;
    if (!Number.isFinite(ms)) throw new RangeError("时钟必须返回有效 Date。");
    return ms;
  }
  function entryFor(key, time) {
    if (entries.has(key)) {
      const entry = entries.get(key);
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    }
    if (entries.size >= limit) {
      const removable = [...entries].find(
        ([, entry]) => !entry.pending && entry.retryAt <= time,
      );
      if (!removable) return null;
      entries.delete(removable[0]);
    }
    const entry = {
      data: null,
      receivedAtMs: null,
      error: null,
      retryAt: 0,
      pending: null,
    };
    entries.set(key, entry);
    return entry;
  }
  async function resolveEntry(entry, ttl, loader, message) {
    if (entry.pending) return entry.pending;
    const time = clock();
    if (entry.error && time < entry.retryAt)
      return entry.data ? "stale" : "unavailable";
    if (entry.data && !entry.error && time - entry.receivedAtMs < ttl)
      return "cached";
    entry.pending = (async () => {
      try {
        entry.data = await loader();
        entry.receivedAtMs = clock();
        entry.error = null;
        entry.retryAt = 0;
        return "fresh";
      } catch {
        // Upstream messages may contain transport details or credentials; never return them.
        entry.error = message;
        entry.retryAt = clock() + retryMs;
        return entry.data ? "stale" : "unavailable";
      } finally {
        entry.pending = null;
      }
    })();
    return entry.pending;
  }
  function metadata(entry, state, time) {
    return {
      provider: "tencent",
      receivedAt:
        entry?.receivedAtMs == null
          ? null
          : new Date(entry.receivedAtMs).toISOString(),
      servedAt: new Date(time).toISOString(),
      cache: {
        state,
        ageMs:
          entry?.receivedAtMs == null
            ? null
            : Math.max(0, time - entry.receivedAtMs),
      },
      error: entry?.error ?? (entry ? null : BUSY_ERROR),
    };
  }

  async function snapshot(input) {
    return readQuotes(validateSymbols(input));
  }

  // Same reader and cache as snapshot(); only the admitted codes differ.
  async function quotes(input) {
    return readQuotes(validateQuoteSymbols(input));
  }

  async function readQuotes(symbols) {
    const entry = entryFor(`quotes:${symbols.join(",")}`, clock());
    const state = entry
      ? await resolveEntry(
          entry,
          quoteTtlMs,
          async () =>
            normalizeQuotes(await fetchQuotesImpl(symbols), symbols, clock()),
          QUOTE_ERROR,
        )
      : "unavailable";
    const time = clock();
    const session = getMarketSessionImpl(new Date(time));
    const source = entry?.data ?? symbols.map(missingQuote);
    const quotes = source.map((item) =>
      assessQuote(item, session, time, state === "stale"),
    );
    const warnings = [];
    if (state === "stale")
      warnings.push("行情源暂不可用，展示上次成功获取的数据。");
    if (state === "unavailable")
      warnings.push("暂无可用行情，不使用模拟价格替代。");
    for (const quote of quotes) {
      if (["missing", "invalid", "stale"].includes(quote.quality))
        warnings.push(`${quote.symbol}：${quote.qualityLabel}。`);
      if (
        !["missing", "invalid"].includes(quote.quality) &&
        (quote.validity.missingFields.length ||
          quote.validity.invalidFields.length)
      ) {
        warnings.push(`${quote.symbol}：部分辅助行情字段缺失或无效。`);
      }
    }
    return { ...metadata(entry, state, time), quotes, session, warnings };
  }

  async function yangQuotes() {
    const group = CORE_GROUPS.find((item) => item.id === "yang");
    const stocks = [...group.cores, ...group.followers];
    const { quotes, ...meta } = await readQuotes(stocks.map((stock) => stock.symbol));
    const members = quotes.map((quote, i) => {
      const timely = ["current", "close"].includes(quote.quality);
      const included = timely && finite(quote.previousClose) && finite(quote.changePercent);
      let qualityLabel = quote.qualityLabel;
      if (timely && !included) qualityLabel = "涨跌数据缺失";
      else if (quote.quality === "close" && meta.session.status === "preopen" &&
               meta.session.date === meta.session.expectedQuoteDate) qualityLabel = "开盘集合竞价报价";
      else if (quote.quality === "close" && meta.session.status === "lunch") qualityLabel = "午间休市报价";
      return {
        symbol: quote.symbol,
        name: stocks[i].name,
        last: timely ? quote.last : null,
        changePercent: included ? quote.changePercent : null,
        quotedAt: quote.quotedAt,
        included,
        qualityLabel,
      };
    });
    const valid = members.filter((item) => item.included);
    const up = valid.filter((item) => item.changePercent > 0).length;
    const down = valid.filter((item) => item.changePercent < 0).length;
    return {
      ...meta,
      coreSymbol: group.cores[0].symbol,
      members,
      quotedAt: valid.map((item) => item.quotedAt).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null,
      breadth: {
        valid: valid.length,
        total: members.length,
        up, down, flat: valid.length - up - down,
        averageChangePercent: valid.length
          ? valid.reduce((sum, item) => sum + item.changePercent, 0) / valid.length : null,
      },
    };
  }

  // `listed`: the server has checked the code is on a theme's list, so a
  // ChiNext or STAR stock may be read too (to look at; analysis and the
  // watchlist stay on the main board).
  async function history(input, { listed = false } = {}) {
    const symbols = listed ? validateQuoteSymbols(input) : validateSymbols(input);
    if (symbols.length !== 1)
      throw new RangeError("历史行情一次仅支持一个证券。");
    const symbol = symbols[0];
    const entry = entryFor(`history:${symbol}`, clock());
    const state = entry
      ? await resolveEntry(
          entry,
          historyTtlMs,
          async () =>
            normalizeHistory(
              await fetchDailyBarsImpl(symbol),
              symbol,
              chinaDate(clock()),
            ),
          HISTORY_ERROR,
        )
      : "unavailable";
    const time = clock();
    const data = entry?.data;
    const warnings = [...(data?.warnings ?? [])];
    if (state === "stale")
      warnings.push("历史行情源暂不可用，展示上次成功获取的日线。");
    if (state === "unavailable")
      warnings.push("暂无可用历史行情，不生成替代日线。");
    return {
      ...metadata(entry, state, time),
      symbol,
      adjustment: data?.adjustment ?? null,
      bars: data ? data.bars.map((bar) => ({ ...bar })) : [],
      warnings,
    };
  }
  return { snapshot, quotes, history, yangQuotes };
}

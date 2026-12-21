// Public Tencent quote and daily-bar adapters. Provider responses are data, never JS.
// Field order was checked against both endpoints on 2026-10-02:
// https://qt.gtimg.cn/q=sh000001,sh600519
// https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh600519,day,,,60,qfq
// Daily OHLCV order also matches AKShare's stock_zh_index_daily_tx implementation:
// https://github.com/akfamily/akshare/blob/main/akshare/index/index_stock_zh.py

const SYMBOL = /^(sh|sz)\d{6}$/;
export const MAX_SYMBOLS = 100;
const MAX_RESPONSE_BYTES = 512 * 1024;
const QUOTE_URL = "https://qt.gtimg.cn/q=";
const DAILY_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get";

function providerError(code, message) {
  return Object.assign(new Error(message), { code });
}

function validateSymbol(symbol) {
  if (typeof symbol !== "string" || !SYMBOL.test(symbol)) {
    throw providerError(
      "INVALID_SYMBOL",
      "证券代码必须为 sh 或 sz 加六位数字。",
    );
  }
  return symbol;
}

function validateSymbols(symbols) {
  if (!Array.isArray(symbols) || symbols.length > MAX_SYMBOLS) {
    throw providerError(
      "INVALID_SYMBOLS",
      `每次最多查询 ${MAX_SYMBOLS} 个证券代码。`,
    );
  }
  return [...new Set(symbols.map(validateSymbol))];
}

function numeric(value, { positive = false, nonnegative = false } = {}) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (
    typeof value === "string" &&
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())
  )
    return null;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER)
    return null;
  if (positive && number <= 0) return null;
  if (nonnegative && number < 0) return null;
  return number === 0 ? 0 : number;
}

function scaled(value, factor) {
  const number = numeric(value, { nonnegative: true });
  return number === null
    ? null
    : numeric(number * factor, { nonnegative: true });
}

function validDate(year, month, day) {
  if (
    year < 1970 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  )
    return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function quoteTime(value) {
  if (typeof value !== "string" || !/^\d{14}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  const second = Number(value.slice(12, 14));
  if (!validDate(year, month, day) || hour > 23 || minute > 59 || second > 59)
    return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12, 14)}+08:00`;
}

function dailyDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return null;
  const [year, month, day] = value.split("-").map(Number);
  return validDate(year, month, day) ? value : null;
}

function emptyQuote(symbol) {
  return {
    symbol,
    name: null,
    last: null,
    previousClose: null,
    open: null,
    high: null,
    low: null,
    change: null,
    changePercent: null,
    volumeShares: null,
    amountCny: null,
    quotedAt: null,
    provider: "tencent",
    kind: /^(?:sh000|sz399)/.test(symbol) ? "index" : "equity",
  };
}

/**
 * The quote records of already-decoded GB18030 text, as [symbol, fields] in
 * the order they appear; records of symbols not requested (when some are) and
 * records whose code field does not match their symbol are left out.
 */
function quoteRecords(text, requested) {
  if (typeof text !== "string")
    throw providerError("INVALID_RESPONSE", "报价响应必须为文本。");
  if (text.length > MAX_RESPONSE_BYTES)
    throw providerError("RESPONSE_TOO_LARGE", "报价响应超过大小限制。");
  const allowed = new Set(requested);
  const found = [];
  // Only accept literal assignments; no eval, Function, JSONP execution or escape interpretation.
  const records =
    /(?:^|[;\r\n])\s*(?:var\s+)?v_((?:sh|sz)\d{6})\s*=\s*"([^"\\\r\n]*)"\s*(?=;|$|[\r\n])/g;
  for (const match of text.matchAll(records)) {
    const [, symbol, payload] = match;
    if (requested.length && !allowed.has(symbol)) continue;
    const fields = payload.split("~");
    if (fields.length < 6 || fields[2] !== symbol.slice(2)) continue;
    found.push([symbol, fields]);
  }
  return found;
}

// Tencent's volume column counts lots (100 shares), except on STAR (sh688, and the
// CDRs' sh689), where it already counts shares: quotes and books (field 6, checked
// 2026-12-21 11:31 against amount / price: 盛邦安全 17,709,805 shares, 大业股份
// 416,295 lots) and daily bars alike. Book levels count lots on every board.
const STAR = /^sh68[89]/;
const volumeFactor = (symbol) => (STAR.test(symbol) ? 1 : 100);

function quoteName(value) {
  const name = value?.trim();
  return name && name.length <= 100 && !/[\u0000-\u001f\u007f\ufffd]/.test(name)
    ? name
    : null;
}

/** Parse already-decoded GB18030 text; requested symbols retain their order and missing fields. */
export function parseTencentQuotes(text, requestedSymbols = []) {
  const requested = validateSymbols(requestedSymbols);
  const quotes = new Map();
  for (const [symbol, fields] of quoteRecords(text, requested)) {
    const quote = emptyQuote(symbol);
    quote.name = quoteName(fields[1]);
    quote.last = numeric(fields[3], { positive: true });
    quote.previousClose = numeric(fields[4], { positive: true });
    quote.open = numeric(fields[5], { positive: true });
    quote.high = numeric(fields[33], { positive: true });
    quote.low = numeric(fields[34], { positive: true });
    quote.change = numeric(fields[31]);
    quote.changePercent = numeric(fields[32]);
    quote.volumeShares = scaled(fields[6], volumeFactor(symbol)); // Lots (shares on STAR) -> shares; index aggregates count lots.
    quote.amountCny = scaled(fields[37], 10000); // Provider ten-thousand CNY -> CNY.
    quote.quotedAt = quoteTime(fields[30]); // Provider time; never replace it with fetch time.
    quotes.set(symbol, quote);
  }
  return requested.length
    ? requested.map((symbol) => quotes.get(symbol) ?? emptyQuote(symbol))
    : [...quotes.values()];
}

/** A provider price in yuan as integer cents; unreadable or zero is null. */
function priceCents(value) {
  const yuan = numeric(value, { positive: true });
  return yuan === null ? null : Math.round(yuan * 100);
}

/** A provider count in lots (or ten-thousand yuan) scaled to an integer; unreadable is null. */
function wholeScaled(value, factor) {
  const number = scaled(value, factor);
  return number === null ? null : Math.round(number);
}

// Book levels: bid1..bid5 price/lots at fields 9..18, ask1..ask5 at 19..28.
// A level's 0.00 price stays 0 (in an auction look the second level shows the
// unmatched quantity at price 0.00); an unreadable level counts as {0, 0}.
function bookLevels(fields, first) {
  const levels = [];
  for (let i = 0; i < 5; i += 1) {
    const yuan = numeric(fields[first + 2 * i], { nonnegative: true });
    const qty = wholeScaled(fields[first + 2 * i + 1], 100);
    levels.push(
      yuan === null || qty === null
        ? { price: 0, qty: 0 }
        : { price: Math.round(yuan * 100), qty },
    );
  }
  return levels;
}

function emptyBook(symbol) {
  return {
    symbol,
    name: null,
    quotedAt: null,
    quotedMs: null,
    last: null,
    prevClose: null,
    open: null,
    high: null,
    low: null,
    limitUp: null,
    limitDown: null,
    volume: null,
    amountYuan: null,
    turnoverPct: null,
    bids: Array.from({ length: 5 }, () => ({ price: 0, qty: 0 })),
    asks: Array.from({ length: 5 }, () => ({ price: 0, qty: 0 })),
  };
}

/**
 * Five-level books from already-decoded GB18030 text, in the order of
 * `symbols`. Prices are integer cents (null when unreadable or zero), except
 * book levels, whose 0.00 is kept as 0; quantities are shares (levels lots x
 * 100; the day's volume lots x 100, or as given on STAR).
 * A requested stock that did not come back has null prices and zero levels.
 */
export function parseTencentBooks(text, symbols = []) {
  const requested = validateSymbols(symbols);
  const books = new Map();
  for (const [symbol, fields] of quoteRecords(text, requested)) {
    const quotedAt = quoteTime(fields[30]);
    books.set(symbol, {
      symbol,
      name: quoteName(fields[1]),
      quotedAt,
      quotedMs: quotedAt === null ? null : Date.parse(quotedAt),
      last: priceCents(fields[3]),
      prevClose: priceCents(fields[4]),
      open: priceCents(fields[5]),
      high: priceCents(fields[33]),
      low: priceCents(fields[34]),
      limitUp: priceCents(fields[47]),
      limitDown: priceCents(fields[48]),
      volume: wholeScaled(fields[6], volumeFactor(symbol)),
      amountYuan: wholeScaled(fields[37], 10000),
      turnoverPct: numeric(fields[38], { nonnegative: true }),
      bids: bookLevels(fields, 9),
      asks: bookLevels(fields, 19),
    });
  }
  return requested.length
    ? requested.map((symbol) => books.get(symbol) ?? emptyBook(symbol))
    : [...books.values()];
}

/** Parse JSON (or an already-decoded JSON object); no executable JSONP is accepted. */
export function parseTencentKlines(payload, symbol) {
  validateSymbol(symbol);
  let data = payload;
  if (typeof data === "string") {
    if (data.length > MAX_RESPONSE_BYTES)
      throw providerError("RESPONSE_TOO_LARGE", "日K响应超过大小限制。");
    try {
      data = JSON.parse(data.trim());
    } catch {
      throw providerError("INVALID_RESPONSE", "腾讯日K响应不是有效 JSON。");
    }
  }
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !data.data ||
    typeof data.data !== "object" ||
    Array.isArray(data.data)
  ) {
    throw providerError("INVALID_RESPONSE", "腾讯日K响应结构无效。");
  }
  if (data.code !== undefined && data.code !== 0 && data.code !== "0") {
    throw providerError("PROVIDER_ERROR", "腾讯日K接口返回错误状态。");
  }
  const node = Object.hasOwn(data.data, symbol) ? data.data[symbol] : null;
  if (node !== null && (typeof node !== "object" || Array.isArray(node))) {
    throw providerError("INVALID_RESPONSE", "腾讯证券日K结构无效。");
  }
  const field = node && Object.hasOwn(node, "qfqday") ? "qfqday" : "day";
  const rows = node?.[field] ?? [];
  if (!Array.isArray(rows) || rows.length > 1000) {
    throw providerError("INVALID_RESPONSE", "腾讯日K列表结构或长度无效。");
  }
  const bars = new Map();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const date = dailyDate(row[0]);
    if (!date) continue; // An untrusted date cannot be positioned on a time axis.
    bars.set(date, {
      date,
      open: numeric(row[1], { positive: true }),
      close: numeric(row[2], { positive: true }),
      high: numeric(row[3], { positive: true }),
      low: numeric(row[4], { positive: true }),
      // Lots, except on STAR, whose column already counts shares (checked
      // 2026-12-16 against turnover / price: 澜起科技 28,710,004 on 12-10).
      volumeShares: scaled(row[5], volumeFactor(symbol)),
    });
  }
  return {
    symbol,
    adjustment: field === "qfqday" ? "qfq" : "none",
    bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date)),
    provider: "tencent",
  };
}

async function fetchBytes(url, fetchImpl, timeoutMs) {
  if (
    typeof fetchImpl !== "function" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 120000
  ) {
    throw providerError("INVALID_OPTIONS", "fetchImpl 或超时设置无效。");
  }
  const controller = new AbortController();
  const timeoutError = providerError("PROVIDER_TIMEOUT", "腾讯行情请求超时。");
  let reader;
  const cancelReader = () => {
    reader?.cancel(controller.signal.reason).catch(() => {});
  };
  controller.signal.addEventListener("abort", cancelReader, { once: true });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  const request = async () => {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: "error",
      headers: {
        Accept: "*/*",
        Referer: "https://gu.qq.com/",
        "User-Agent": "Lunhui-Market-Dashboard/1.0",
      },
    });
    if (!response?.ok)
      throw providerError(
        "PROVIDER_HTTP_ERROR",
        `腾讯行情 HTTP ${response?.status ?? "unknown"}。`,
      );
    const declaredLength = response.headers?.get?.("content-length");
    if (
      declaredLength &&
      /^\d+$/.test(declaredLength) &&
      Number(declaredLength) > MAX_RESPONSE_BYTES
    ) {
      await response.body?.cancel?.().catch(() => {});
      throw providerError("RESPONSE_TOO_LARGE", "腾讯行情响应超过大小限制。");
    }
    if (!response.body?.getReader) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_RESPONSE_BYTES)
        throw providerError("RESPONSE_TOO_LARGE", "腾讯行情响应超过大小限制。");
      return bytes;
    }
    reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        if (controller.signal.aborted) throw timeoutError;
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw providerError(
            "RESPONSE_TOO_LARGE",
            "腾讯行情响应超过大小限制。",
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
      reader = undefined;
    }
    if (controller.signal.aborted) throw timeoutError;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  try {
    return await Promise.race([request(), timeout]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", cancelReader);
  }
}

/** The raw quote text for `symbols` from the fixed quote endpoint, decoded from GB18030. */
export async function fetchQuoteText(
  symbols,
  { fetchImpl = fetch, timeoutMs = 7000 } = {},
) {
  const requested = validateSymbols(symbols);
  const bytes = await fetchBytes(
    `${QUOTE_URL}${requested.join(",")}`,
    fetchImpl,
    timeoutMs,
  );
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  } catch {
    throw providerError("INVALID_ENCODING", "腾讯报价不是有效 GB18030 文本。");
  }
}

export async function fetchQuotes(symbols, options = {}) {
  const requested = validateSymbols(symbols);
  if (!requested.length) return [];
  return parseTencentQuotes(await fetchQuoteText(requested, options), requested);
}

const GATE_CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/**
 * One symbol's daily bars. With a `gate` (daily-bar-gate.mjs) the read is
 * counted there: when the gate holds it, nothing is sent and the error is
 * PROVIDER_PAUSED with `until`, the time a read may be admitted again; an HTTP
 * error from the source tells the gate to stop every read for its cool-down.
 * Without a gate the read is simply sent.
 */
export async function fetchDailyBars(
  symbol,
  { fetchImpl = fetch, timeoutMs = 7000, gate = null } = {},
) {
  validateSymbol(symbol);
  if (gate) {
    const admitted = gate.admit();
    if (!admitted.ok) {
      const at = GATE_CLOCK.format(new Date(admitted.until));
      const message = admitted.reason === "refused"
        ? `腾讯日线刚拒绝过请求，停读到 ${at}。`
        : `腾讯日线这一小时读得够多了，${at} 之后再读。`;
      throw Object.assign(providerError("PROVIDER_PAUSED", message), { until: admitted.until });
    }
  }
  const url = new URL(DAILY_URL);
  url.searchParams.set("param", `${symbol},day,,,60,qfq`);
  let bytes;
  try {
    bytes = await fetchBytes(url.href, fetchImpl, timeoutMs);
  } catch (error) {
    if (gate && error?.code === "PROVIDER_HTTP_ERROR") gate.refuse();
    throw error;
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw providerError("INVALID_ENCODING", "腾讯日K不是有效 UTF-8 文本。");
  }
  return parseTencentKlines(text, symbol);
}

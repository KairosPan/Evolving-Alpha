// Public Eastmoney board indices, separate from stock/trading symbol validation.
// Schema and host checked against AKShare's official adapter and live responses:
// https://github.com/akfamily/akshare/blob/main/akshare/stock/board/stock_board_concept_em.py
// Any board code of the shape a theme can carry (BK plus four digits) is
// fetched; the answer must name the same code on market 90 or it is refused.
// The seed themes' index identities: https://quote.eastmoney.com/bk/90.BK1090.html
// (机器人概念), 90.BK0486.html (传媒), 90.BK1460.html (照明设备Ⅲ), verified 2026-11-09.

const BOARD_RE = /^BK\d{4}$/;
const MAX_BYTES = 256 * 1024;
const KLINE_URL = "https://91.push2his.eastmoney.com/api/qt/stock/kline/get";
// AKShare's industry adapter uses this host; verified to return the same board data.
const FALLBACK_URL = "https://7.push2his.eastmoney.com/api/qt/stock/kline/get";

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function validateBoard(symbol) {
  if (typeof symbol !== "string" || !BOARD_RE.test(symbol))
    throw new RangeError("板块代码要是 BK 加 4 位数字。");
  return symbol;
}

function numeric(value, nonnegative = false) {
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const result = Number(value);
  return Number.isFinite(result) && Math.abs(result) <= Number.MAX_SAFE_INTEGER && (!nonnegative || result >= 0)
    ? result : null;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseSectorKlines(payload, symbol) {
  validateBoard(symbol);
  let result = payload;
  if (typeof result === "string") {
    if (Buffer.byteLength(result, "utf8") > MAX_BYTES) throw error("RESPONSE_TOO_LARGE", "板块行情响应超过大小限制。");
    try { result = JSON.parse(result); }
    catch { throw error("INVALID_RESPONSE", "板块行情响应不是有效 JSON。"); }
  }
  if (!result || result.rc !== 0 || !result.data || result.data.code !== symbol || result.data.market !== 90)
    throw error("INVALID_RESPONSE", "板块行情代码或响应结构不匹配。");
  const { name, klines } = result.data;
  if (!Array.isArray(klines) || klines.length > 1000)
    throw error("INVALID_RESPONSE", "板块日线列表无效。");
  const rows = new Map();
  for (const line of klines) {
    if (typeof line !== "string" || line.length > 2048) continue;
    const fields = line.split(",");
    if (fields.length < 11 || !validDate(fields[0])) continue;
    const [open, close, high, low] = fields.slice(1, 5).map(value => numeric(value, true));
    if (![open, close, high, low].every(value => value !== null && value > 0) || high < Math.max(open, close, low) || low > Math.min(open, close)) continue;
    const lots = numeric(fields[5], true);
    const volumeShares = lots !== null && lots * 100 <= Number.MAX_SAFE_INTEGER ? lots * 100 : null;
    rows.set(fields[0], {
      date: fields[0], open, close, high, low, volumeShares,
      amountCny: numeric(fields[6], true),
      changePercent: numeric(fields[8]),
      turnoverPercent: numeric(fields[10], true),
    });
  }
  return {
    symbol,
    name: typeof name === "string" && name.length <= 80 && !/[\u0000-\u001f\u007f]/.test(name) ? name : null,
    adjustment: "none",
    provider: "eastmoney",
    sourceUrl: `https://quote.eastmoney.com/bk/90.${symbol}.html`,
    bars: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

async function fetchFromHost(symbol, { fetchImpl = fetch, timeoutMs = 7000 } = {}, host = KLINE_URL) {
  validateBoard(symbol);
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
    throw new TypeError("板块行情请求设置无效。");
  const url = new URL(host);
  // Eastmoney may ignore lmt when beg=0; explicitly bound the history window.
  // This exceeds the existing Tencent stock adapter's 60 trading-day window.
  const startDate = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10).replaceAll("-", "");
  url.search = new URLSearchParams({
    secid: `90.${symbol}`, fields1: "f1,f2,f3,f4,f5,f6",
    fields2: "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
    klt: "101", fqt: "0", beg: startDate, end: "20500101", lmt: "120",
  }).toString();
  const controller = new AbortController();
  const timeoutError = error("PROVIDER_TIMEOUT", "板块指数行情请求超时。");
  let reader, timer;
  const cancelReader = () => { reader?.cancel(controller.signal.reason).catch(() => {}); };
  controller.signal.addEventListener("abort", cancelReader, { once: true });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(timeoutError); reject(timeoutError); }, timeoutMs);
  });
  const request = async () => {
    const response = await fetchImpl(url.href, {
      signal: controller.signal, redirect: "error",
      headers: { Accept: "application/json", Referer: "https://quote.eastmoney.com/", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
    });
    if (!response?.ok) throw error("PROVIDER_HTTP_ERROR", "板块指数数据源暂不可用。");
    if (Number(response.headers?.get?.("content-length")) > MAX_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw error("RESPONSE_TOO_LARGE", "板块行情响应超过大小限制。");
    }
    let bytes;
    if (response.body?.getReader) {
      reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (controller.signal.aborted) throw timeoutError;
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_BYTES) {
            await reader.cancel();
            throw error("RESPONSE_TOO_LARGE", "板块行情响应超过大小限制。");
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); reader = undefined; }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_BYTES) throw error("RESPONSE_TOO_LARGE", "板块行情响应超过大小限制。");
    }
    if (controller.signal.aborted) throw timeoutError;
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw error("INVALID_ENCODING", "板块行情文本编码无效。"); }
    return parseSectorKlines(text, symbol);
  };
  try { return await Promise.race([request(), timeout]); }
  finally { clearTimeout(timer); controller.signal.removeEventListener("abort", cancelReader); }
}

export async function fetchSectorDailyBars(symbol, options = {}) {
  validateBoard(symbol);
  const { fetchImpl = fetch, timeoutMs = 7000 } = options;
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
    throw new TypeError("板块行情请求设置无效。");
  try { return await fetchFromHost(symbol, options); }
  catch (cause) {
    // Exactly one alternate-host attempt, <=14 seconds total at default settings.
    // Malformed/oversized provider data is never retried or accepted as a fallback.
    if (!(cause instanceof TypeError) && !["PROVIDER_TIMEOUT", "PROVIDER_HTTP_ERROR"].includes(cause.code)) throw cause;
    return fetchFromHost(symbol, options, FALLBACK_URL);
  }
}

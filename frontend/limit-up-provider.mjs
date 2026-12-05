// The day's limit-up pool from Eastmoney's public limit-up page
// (https://quote.eastmoney.com/ztb/detail). This is the query that page sends,
// not a documented or promised API: it can change or go away without notice.
// Only the fixed query below and the date are sent; no cookies, no codes.

const POOL_URL = "https://push2ex.eastmoney.com/getTopicZTPool";
const POOL_QUERY = {
  ut: "7eea3edcaed734bea9cbfc24409ed989",
  dpt: "wz.ztzt",
  Pageindex: "0",
  pagesize: "200",
  sort: "fbt:asc",
};
const MAX_BYTES = 256 * 1024;
const CODE_RE = /^\d{6}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

const formatError = () => error("PROVIDER_FORMAT", "涨停池的数据格式不对。");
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

/**
 * Field map: c code, m market (1 Shanghai, 0 Shenzhen, anything else dropped),
 * n name, zdp change %, lbc streak, zbc times the seal broke, fbt first seal
 * time (HHMMSS as a number), hybk industry. `total` is the pool's own count
 * (`tc`), which includes the stocks dropped here; without a usable `tc` it is
 * the number of entries. Extra fields are ignored. A stock without a 6-digit
 * code or with another market is skipped, and a repeated code counts once.
 *
 * @returns {{ total: number, stocks: Array<{ symbol: string, name: string|null,
 * changePercent: number|null, streak: number, brokenCount: number,
 * firstSealTime: number|null, industry: string }> }}
 */
export function parseLimitUpPool(payload) {
  if (!isObject(payload)) throw formatError();
  const { data } = payload;
  // The pool answers data: null for a day with nothing in it.
  if (data === null) return { total: 0, stocks: [] };
  if (!isObject(data) || !Array.isArray(data.pool)) throw formatError();
  const seen = new Set();
  const stocks = [];
  for (const item of data.pool) {
    if (!isObject(item)) continue;
    const market = item.m === 1 ? "sh" : item.m === 0 ? "sz" : null;
    if (!market || typeof item.c !== "string" || !CODE_RE.test(item.c)) continue;
    const symbol = `${market}${item.c}`;
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    stocks.push({
      symbol,
      name: label(item.n),
      changePercent: finiteOr(item.zdp, null),
      streak: Number.isSafeInteger(item.lbc) && item.lbc > 0 ? item.lbc : 1,
      brokenCount: finiteOr(item.zbc, 0),
      firstSealTime: finiteOr(item.fbt, null),
      industry: label(item.hybk) ?? "其他",
    });
  }
  const total = Number.isSafeInteger(data.tc) && data.tc >= 0 ? data.tc : data.pool.length;
  return { total, stocks };
}

/**
 * One request for the pool of `dateYmd` (YYYYMMDD), bounded by `timeoutMs`
 * and never retried: a failure is the caller's to report.
 */
export async function fetchLimitUpPool(dateYmd, { fetchImpl = fetch, timeoutMs = 7000 } = {}) {
  if (!validYmd(dateYmd)) throw new RangeError("涨停池的日期不对。");
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
    throw new TypeError("涨停池请求设置无效。");
  const url = new URL(POOL_URL);
  url.search = new URLSearchParams({ ...POOL_QUERY, date: dateYmd }).toString();
  const controller = new AbortController();
  const timeoutError = error("PROVIDER_TIMEOUT", "涨停池请求超时。");
  let reader, timer;
  const cancelReader = () => { reader?.cancel(controller.signal.reason).catch(() => {}); };
  controller.signal.addEventListener("abort", cancelReader, { once: true });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(timeoutError); reject(timeoutError); }, timeoutMs);
  });
  const request = async () => {
    const response = await fetchImpl(url.href, {
      signal: controller.signal, redirect: "error",
      headers: { Accept: "application/json", Referer: "https://quote.eastmoney.com/ztb/detail", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
    });
    if (!response?.ok) throw error("PROVIDER_HTTP_ERROR", "涨停池数据源暂不可用。");
    if (Number(response.headers?.get?.("content-length")) > MAX_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw error("RESPONSE_TOO_LARGE", "涨停池响应超过大小限制。");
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
            throw error("RESPONSE_TOO_LARGE", "涨停池响应超过大小限制。");
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); reader = undefined; }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_BYTES) throw error("RESPONSE_TOO_LARGE", "涨停池响应超过大小限制。");
    }
    if (controller.signal.aborted) throw timeoutError;
    let payload;
    try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw formatError(); }
    return parseLimitUpPool(payload);
  };
  try { return await Promise.race([request(), timeout]); }
  finally { clearTimeout(timer); controller.signal.removeEventListener("abort", cancelReader); }
}

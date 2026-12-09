// One stock's daily bars from Sina's public quote pages, the second source
// behind Tencent's (market-provider.mjs fetchDailyBars): it is read only when
// Tencent does not answer or its gate holds the read. Two pages are read, the
// way Sina's own pages read them: the last 60 bars as traded
// (CN_MarketData.getKLineData), and the stock's forward-adjustment factors
// (qfq.js), so the bars come out forward-adjusted like Tencent's. Neither is a
// documented or promised API. Only the symbol is sent; no cookies.
//
// Every request is counted by a gate of its own (daily-bar-gate.mjs, its own
// file): Sina is not asked more than Tencent would be. The factors change
// only on an ex-rights day, so they are read once a day per stock.

import { fetchBoundedJson, fetchBoundedText } from "./bounded-fetch.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const KLINE_URL = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData";
const FACTOR_URL = (symbol) => `https://finance.sina.com.cn/realstock/company/${symbol}/qfq.js`;
const BARS = 60;
const MAX_BYTES = 256 * 1024;
const HEADERS = { Referer: "https://finance.sina.com.cn/", "User-Agent": "Lunhui-Market-Dashboard/1.0" };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const error = (code, message) => Object.assign(new Error(message), { code });
const formatError = (what) => error("PROVIDER_FORMAT", `新浪${what}的数据格式不对。`);
const positive = (value) => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};
const round = (n) => Math.round(n * 1000) / 1000;

/**
 * The factors in qfq.js ("var sz000001qfq={"total":33,"data":[{"d":"2026-09-24","f":"1.0"},...]}",
 * maybe followed by a comment)
 * as [{ date, factor }], newest first. A factor holds from its date until the next newer one.
 */
export function parseSinaFactors(text, symbol) {
  // The page may end with a comment (a signature, seen 2026-12-09): it is skipped.
  const match = new RegExp(`^\\s*var\\s+${symbol}qfq\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;?\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)*$`).exec(String(text ?? ""));
  if (!match) throw formatError("复权因子");
  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    throw formatError("复权因子");
  }
  if (!Array.isArray(data?.data) || data.data.length > 2000) throw formatError("复权因子");
  const factors = [];
  for (const row of data.data) {
    const factor = positive(row?.f);
    if (typeof row?.d === "string" && DATE_RE.test(row.d) && factor) factors.push({ date: row.d, factor });
  }
  if (!factors.length) throw formatError("复权因子");
  return factors.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/**
 * The bars as traded ([{ day, open, high, low, close, volume }], volume in
 * shares) divided by the factor in force on each day, in the shape of
 * market-provider's parseTencentKlines, with provider "sina". A bar before
 * the oldest factor, or not a whole bar, is left out.
 */
export function parseSinaKlines(rows, factors, symbol) {
  if (rows === null) return { symbol, adjustment: "qfq", bars: [], provider: "sina" };
  if (!Array.isArray(rows) || rows.length > 1000) throw formatError("日K");
  const bars = new Map();
  for (const row of rows) {
    if (typeof row?.day !== "string" || !DATE_RE.test(row.day)) continue;
    const factor = factors.find((entry) => entry.date <= row.day)?.factor;
    const [open, high, low, close] = ["open", "high", "low", "close"].map((key) => positive(row[key]));
    const volume = typeof row.volume === "string" && /^\d{1,15}$/.test(row.volume) ? Number(row.volume) : null;
    if (!factor || !open || !high || !low || !close || volume === null) continue;
    bars.set(row.day, {
      date: row.day,
      open: round(open / factor),
      close: round(close / factor),
      high: round(high / factor),
      low: round(low / factor),
      volumeShares: volume,
    });
  }
  return { symbol, adjustment: "qfq", bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date)), provider: "sina" };
}

/**
 * read(symbol) resolves to one stock's forward-adjusted daily bars from Sina.
 * Each request asks `gate` (daily-bar-gate.mjs) first; when it holds the
 * read, nothing is sent and the error is PROVIDER_PAUSED with `until`. An HTTP
 * error from Sina tells the gate to stop every read for its cool-down.
 */
export function createSinaDailyReader({ gate = null, fetchImpl = fetch, timeoutMs = 7000, now = () => new Date() } = {}) {
  const factorsKept = new Map(); // symbol -> { day, factors }

  async function send(load) {
    if (gate) {
      const admitted = gate.admit();
      if (!admitted.ok) {
        const at = CLOCK.format(new Date(admitted.until));
        throw Object.assign(error("PROVIDER_PAUSED", admitted.reason === "refused" ? `新浪日线刚拒绝过请求，停读到 ${at}。` : `新浪日线这一小时读得够多了，${at} 之后再读。`), { until: admitted.until });
      }
    }
    try {
      return await load();
    } catch (cause) {
      if (gate && cause?.code === "PROVIDER_HTTP_ERROR") gate.refuse();
      throw cause;
    }
  }

  async function factorsOf(symbol) {
    const day = new Date(now().getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const kept = factorsKept.get(symbol);
    if (kept?.day === day) return kept.factors;
    const text = await send(() => fetchBoundedText(FACTOR_URL(symbol), { fetchImpl, timeoutMs, maxBytes: MAX_BYTES, label: "新浪复权因子", headers: HEADERS }));
    const factors = parseSinaFactors(text, symbol);
    factorsKept.set(symbol, { day, factors });
    return factors;
  }

  return async function read(symbol) {
    if (typeof symbol !== "string" || !SYMBOL_RE.test(symbol)) throw new RangeError("证券代码不对。");
    const factors = await factorsOf(symbol);
    const url = new URL(KLINE_URL);
    url.search = new URLSearchParams({ symbol, scale: "240", ma: "no", datalen: String(BARS) }).toString();
    const rows = await send(() => fetchBoundedJson(url.href, { fetchImpl, timeoutMs, maxBytes: MAX_BYTES, label: "新浪日K", headers: HEADERS }));
    return parseSinaKlines(rows, factors, symbol);
  };
}

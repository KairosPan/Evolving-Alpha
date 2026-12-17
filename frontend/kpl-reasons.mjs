// The 开盘啦口径 limit-up reasons, as zzshare's open interface relays them
// (api.zizizaizai.com, anonymous), and our own copy of every answer, by day,
// in the cache directory (kpl-reasons-<date>.json). The source gives no time a
// reason was written, so what we kept, and when, is the only proof of when it
// was there. The text is a third party's: it is kept and quoted, never taken
// as fact.
//
// An answer is [{ date, stock_code, stock_name, reason }]; `reason` is "题材头；
// 催化和每家公司的依据……". A stock comes back many times, now and then worded
// differently: the versions are made one by NFKC, no \r, no trailing spaces,
// and the one seen most is the stock's main version.
import { fetchBoundedJson } from "./bounded-fetch.mjs";

const URL_BASE = "https://api.zizizaizai.com/v3/open/review/uplimit/reason?date1=";
const HEADERS = Object.freeze({ "sdk-key": "anonymous", "Accept-Encoding": "gzip" });
// 11-27 had 420 stocks in 2.8 MB.
const MAX_BYTES = 8 * 1024 * 1024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILE = (date) => `kpl-reasons-${date}.json`;
const FILE_RE = /^kpl-reasons-(\d{4}-\d{2}-\d{2})\.json$/;
const DAY_MS = 86_400_000;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const formatError = () => Object.assign(new Error("开盘啦口径的涨停原因格式不对。"), { code: "PROVIDER_FORMAT" });

/** One day's rows from the source; PROVIDER_FORMAT unless code 20000 and a list. */
export async function fetchKplReasons(date, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  if (typeof date !== "string" || !DATE_RE.test(date)) throw new RangeError("日期要写成 YYYY-MM-DD。");
  const body = await fetchBoundedJson(`${URL_BASE}${date}`, { fetchImpl, timeoutMs, maxBytes: MAX_BYTES, headers: { ...HEADERS }, label: "开盘啦口径涨停原因" });
  if (!isObject(body) || body.code !== 20000 || !Array.isArray(body.data)) throw formatError();
  return body.data;
}

/** A reason made one with its other spellings. */
export const normalizeReason = (text) =>
  String(text ?? "").normalize("NFKC").replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").trim();

/** The Beijing exchange's codes (4xxxxx, 8xxxxx, 92xxxx). */
export const isBeijingCode = (code) => /^(4|8|92)\d+$/.test(code);

// The head is what comes before the first "；" (or ";"), the body the rest.
export function splitReason(text) {
  const at = text.search(/[；;]/);
  return at < 0 ? { head: text.trim(), body: "" } : { head: text.slice(0, at).trim(), body: text.slice(at + 1).trim() };
}

/**
 * The rows for `date` by stock: { stocks: [{ code, name, bj, versions, main,
 * head, body }], otherDays } in the order first seen. `versions` in the order
 * first seen; `main` the one seen most, a tie to the first; head and body
 * are the main version's. `otherDays` counts rows of another date.
 */
export function kplDayOf(rows, date) {
  const byCode = new Map();
  let otherDays = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue;
    if (row.date !== date) { otherDays += 1; continue; }
    const code = typeof row.stock_code === "string" ? row.stock_code.trim() : "";
    const text = isText(row.reason) ? normalizeReason(row.reason) : "";
    if (!/^\d{6}$/.test(code) || !text) continue;
    const entry = byCode.get(code) ?? { code, name: isText(row.stock_name) ? row.stock_name.trim() : code, seen: new Map() };
    entry.seen.set(text, (entry.seen.get(text) ?? 0) + 1);
    byCode.set(code, entry);
  }
  const stocks = [...byCode.values()].map(({ code, name, seen }) => {
    const versions = [...seen.keys()];
    const main = versions.reduce((best, text) => (seen.get(text) > seen.get(best) ? text : best), versions[0]);
    return { code, name, bj: isBeijingCode(code), versions, main, ...splitReason(main) };
  });
  return { stocks, otherDays };
}

const beijingDate = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
const sameData = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The kept answers. record(date, { slot, at, ok, ms, error, data }) adds one
 * fetch, with how many rows were of another day (`otherDays`); data the same
 * as the day's last successful one is kept as `same: true`. dayOf(date) is the
 * day as had: `stocks` (kplDayOf) of the last successful fetch, `texts` every
 * version of every successful fetch (for "seen before"), `lastOkAt` and
 * `fetches`; null when no successful fetch had a stock of the day. fetches(date)
 * is the day's list. prune() empties files older than `keepDays` (the store has
 * no delete).
 *
 * The files and what is built from them are held in memory: this archive is
 * the one writer in its process, and the new words read twenty days of
 * several megabytes each, every minute of an evening. A second workbench's
 * writes are seen after a restart.
 */
export function createKplArchive({ getStore, now = () => new Date(), keepDays = 60 }) {
  const files = new Map();
  const days = new Map();
  const read = (date) => {
    if (files.has(date)) return files.get(date);
    let file = null;
    try {
      const saved = getStore().readJson(FILE(date), null);
      if (saved?.v === 1 && Array.isArray(saved.fetches)) file = saved;
    } catch { /* a damaged file counts as empty; the next record replaces it */ }
    file ??= { v: 1, date, fetches: [] };
    files.set(date, file);
    return file;
  };
  function record(date, { slot, at, ok, ms = null, error = null, data = null }) {
    if (!DATE_RE.test(date)) throw new RangeError("日期不对。");
    const file = structuredClone(read(date));
    const entry = { at, slot, ok: ok === true, ms: Number.isFinite(ms) ? Math.round(ms) : null };
    if (entry.ok) {
      entry.rows = Array.isArray(data) ? data.length : 0;
      entry.otherDays = kplDayOf(data, date).otherDays;
      const last = [...file.fetches].reverse().find((item) => item.ok && Array.isArray(item.data));
      if (last && sameData(last.data, data)) entry.same = true;
      else entry.data = data;
    } else entry.error = isText(error) ? error : "没取到";
    file.fetches.push(entry);
    getStore().writeJson(FILE(date), file);
    files.set(date, file);
    days.delete(date);
    return entry;
  }
  function build(date) {
    const file = read(date);
    let current = null;
    const texts = new Set();
    for (const item of file.fetches) {
      if (!item.ok) continue;
      if (Array.isArray(item.data)) current = item.data;
      if (!current) continue;
      for (const stock of kplDayOf(current, date).stocks) stock.versions.forEach((text) => texts.add(text));
    }
    const latest = current ? kplDayOf(current, date) : null;
    if (!latest?.stocks.length) return null;
    return { ...latest, texts: [...texts], lastOkAt: file.fetches.filter((item) => item.ok).at(-1).at, fetches: file.fetches };
  }
  function dayOf(date) {
    if (!days.has(date)) days.set(date, build(date));
    return days.get(date);
  }
  function prune() {
    const store = getStore();
    const cutoff = new Date(Date.parse(`${beijingDate(now().getTime())}T00:00:00Z`) - keepDays * DAY_MS).toISOString().slice(0, 10);
    for (const name of store.names("kpl-reasons-")) {
      const date = FILE_RE.exec(name)?.[1];
      if (!date || date >= cutoff) continue;
      files.delete(date);
      days.delete(date);
      try {
        const file = store.readJson(name, null);
        if (Array.isArray(file?.fetches) && file.fetches.length === 0) continue;
      } catch { /* damaged: emptied below */ }
      store.writeJson(name, { v: 1, date, fetches: [] });
    }
  }
  return { record, dayOf, fetches: (date) => read(date).fetches, prune };
}

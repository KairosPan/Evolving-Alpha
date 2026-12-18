// The new words after the close (稿子 2026-12-17《收盘后认新题材》第一段). On a
// timer of its own, apart from the review's queue: after each trading day's
// close it fetches the 开盘啦口径 limit-up reasons through the zzshare gate,
// keeps every answer (kpl-reasons-<date>.json, cache directory), runs the
// new-word rule (new-words.mjs) over both sources and appends each run to
// new-words.jsonl in the data directory. The 复盘 tab reads the day's latest
// run and works out, as it reads, where each word stands against the list
// and the lines ledger. Nothing here calls a model, touches the theme list or
// writes the ledger.
//
// When (Beijing time), for the latest trading day whose close has passed:
//   15:40, 17:30, twenty minutes before the review (it moves with the review's
//   time), and 08:40 the next morning (kept and compared only).
// Only the latest time due is fetched, once: a fetch that failed is not
// chased, and a service started late fetches the last time only. From 17:35,
// while the 开盘啦 history of the 20 trading days before is short, one missing
// day is fetched a minute, oldest first, ten a Beijing day at most.
import { randomUUID } from "node:crypto";
import { fetchKplReasons } from "./kpl-reasons.mjs";
import { getMarketSession, previousTradingDates } from "./market-calendar.mjs";
import { HISTORY_DAYS, destinationOf, findNewWords, historyFor, newWordsFor, newWordsLine, newWordsView, thsRowsOf } from "./new-words.mjs";

const FILE = "new-words.jsonl";
const BACKFILL_FILE = "kpl-backfill.json";
const BACKFILL_PER_DAY = 10;
const BACKFILL_FROM = "17:35";
const PRECLOSE_MS = 20 * 60_000;
const DAY_MS = 86_400_000;
const EARLIER_DAYS = 2;
// The session's hint names this many words at most.
const HINT_MAX = 3;
// A hint leaves out the words already placed.
const PLACED = new Set(["listed", "line", "fixed", "generic"]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const bj = (date, hm) => Date.parse(`${date}T${hm}:00+08:00`);
const CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const clockOf = (ms) => CLOCK.format(new Date(ms));
const beijingDay = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {{ readLines, appendLine }} o.store the data store (new-words.jsonl)
 * @param {() => { readJson, writeJson }} o.getCacheStore the cache store (kpl-backfill.json)
 * @param {{ run: Function, status?: Function }} o.gate the zzshare gate
 * @param {(date: string) => Promise<object[]>} [o.fetchKpl] one day's rows
 * @param {ReturnType<import("./kpl-reasons.mjs").createKplArchive>} o.archive
 * @param {(date: string) => object|null} o.thsOf a Tonghuashun day as role-days keeps it
 * @param {(date: string) => Promise<void>} [o.beforeRun] called before a slot's run (the
 *   server has the day book fetch the day's Tonghuashun pools); its failure is ignored
 * @param {() => string[]} [o.generic] the ledger's generic tags
 * @param {(date: string) => number|null} [o.reviewDueAt] when the day's review is due
 */
export function createNewWordsService({
  store,
  getCacheStore,
  gate,
  fetchKpl = (date) => fetchKplReasons(date),
  archive,
  thsOf,
  beforeRun = null,
  generic = () => [],
  reviewDueAt = () => null,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  log = (line) => console.log(line),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  tickMs = 60_000,
  newId = randomUUID,
} = {}) {
  if (typeof gate?.run !== "function" || typeof thsOf !== "function" || !archive) throw new RangeError("Invalid new words options");
  let timer = null;
  let running = null;
  let prunedOn = null;
  // The slots tried by this process ("date slot"), so an answer that could not be kept is not asked again.
  const tried = new Set();
  // The session's hint reads the history of its day once: { date, history }.
  let hintHistory = null;

  // The latest trading day whose close has passed at `at`.
  function targetDate(at) {
    const session = getMarketSessionImpl(new Date(at));
    if (!DATE_RE.test(session?.date ?? "")) return null;
    const date = session.status === "postmarket"
      ? session.expectedQuoteDate
      : getMarketSessionImpl(new Date(Date.parse(`${session.date}T00:00:00+08:00`) - 1))?.expectedQuoteDate;
    return DATE_RE.test(date ?? "") ? date : null;
  }
  function slotsOf(date) {
    const slots = [{ slot: "15:40", at: bj(date, "15:40") }, { slot: "17:30", at: bj(date, "17:30") }];
    let due = null;
    try { due = reviewDueAt(date); } catch { /* no third fetch */ }
    if (Number.isFinite(due)) slots.push({ slot: "preclose", at: due - PRECLOSE_MS });
    slots.push({ slot: "morning", at: bj(date, "08:40") + DAY_MS });
    return slots.sort((a, b) => a.at - b.at);
  }

  // Why a fetch did not come back, in the page's words.
  function failureWords(error, at) {
    if (error?.code === "ZZ_STOPPED") return `zzshare 今天停了（失败满 3 次或请求被拒），明天再取`;
    if (error?.code === "ZZ_DAY_FULL") return "zzshare 今天问够了 40 次";
    const cool = gate.status?.()?.coolUntil;
    const until = Number.isFinite(cool) ? `，冷却到 ${clockOf(cool)}` : "";
    if (error?.code === "ZZ_COOLING") return `zzshare 还在冷却${until}`;
    return `zzshare ${clockOf(at)} 没回应${until}`;
  }

  async function fetchDay(date, slot) {
    const at = now().getTime();
    try {
      const data = await gate.run(() => fetchKpl(date));
      try {
        archive.record(date, { slot, at: new Date(at).toISOString(), ok: true, ms: now().getTime() - at, data });
      } catch (error) {
        log(`盘后新词 ${date}（${slot}）开盘啦口径取到了但没存上：${error?.message ?? error}`);
        return { ok: false, error: "取到了但没存上" };
      }
      return { ok: true, error: null };
    } catch (error) {
      const words = failureWords(error, at);
      // A refusal by the gate asked nothing; only a slot's is kept, so the slot counts as done.
      if (slot !== "backfill" || !String(error?.code ?? "").startsWith("ZZ_")) {
        try {
          archive.record(date, { slot, at: new Date(at).toISOString(), ok: false, ms: now().getTime() - at, error: words });
        } catch { /* the slot is remembered in memory all the same */ }
      }
      log(`盘后新词 ${date}（${slot}）开盘啦口径没取到：${words}`);
      return { ok: false, error: words, refused: String(error?.code ?? "").startsWith("ZZ_") };
    }
  }

  function runs() {
    try { return store.readLines(FILE).records.filter((record) => record.kind === "run" && DATE_RE.test(record.date)); }
    catch { return []; }
  }
  const latestOf = (date, list = runs()) => list.filter((record) => record.date === date).at(-1) ?? null;

  function runRule(date, slot, fetched) {
    const list = runs();
    const earlier = previousTradingDates(date, EARLIER_DAYS).flatMap((day) =>
      (latestOf(day, list)?.result?.words ?? []).map((entry) => ({ date: day, word: entry.word, merged: entry.merged ?? [] })));
    let tags = [];
    try { tags = generic(); } catch { /* none */ }
    const kplOf = (day) => { try { return archive.dayOf(day); } catch { return null; } };
    const thsDay = (day) => { try { return thsOf(day) ?? null; } catch { return null; } };
    const result = newWordsFor({ date, kplOf, thsOf: thsDay, earlier, generic: tags });
    const kept = kplOf(date);
    const record = {
      v: 1, kind: "run", id: String(newId()), at: now().toISOString(), date, slot,
      kplAt: kept?.lastOkAt ?? null, kplOk: fetched.ok, kplError: fetched.ok ? null : fetched.error,
      total: result.total, version: result.version, result,
    };
    store.appendLine(FILE, record);
    log(`盘后新词 ${date}（${slot}）：${result.words.length ? result.words.map((entry) => `${entry.word} ${entry.holders.length} 家`).join("、") : "没有"}`);
    return record;
  }

  // The 开盘啦 days missing from the 20 before `date`, oldest first.
  const missingHistory = (date) => previousTradingDates(date, HISTORY_DAYS).reverse().filter((day) => {
    try { return !archive.dayOf(day); } catch { return true; }
  });

  async function backfill(date, at) {
    if (clockOf(at) < BACKFILL_FROM) return;
    const missing = missingHistory(date);
    if (!missing.length) return;
    const today = beijingDay(at);
    let book = null;
    try { book = getCacheStore().readJson(BACKFILL_FILE, null); } catch { /* a fresh count */ }
    const used = book?.v === 1 && book.day === today && Number.isSafeInteger(book.count) ? book.count : 0;
    if (used >= BACKFILL_PER_DAY) return;
    const day = missing[0];
    const fetched = await fetchDay(day, "backfill");
    if (fetched.refused) return;
    try { getCacheStore().writeJson(BACKFILL_FILE, { v: 1, day: today, count: used + 1 }); } catch { /* counted in the gate all the same */ }
    // The history just became whole: the day's words are read again with it.
    if (fetched.ok && missing.length === 1) {
      const last = latestOf(date);
      runRule(date, "backfill", last ? { ok: last.kplOk === true, error: last.kplError ?? null } : { ok: archive.dayOf(date) !== null, error: null });
    }
  }

  async function step() {
    const at = now().getTime();
    const today = beijingDay(at);
    if (prunedOn !== today) {
      prunedOn = today;
      try { archive.prune(); } catch { /* tried again tomorrow */ }
    }
    const date = targetDate(at);
    if (!date) return;
    const due = slotsOf(date).filter((slot) => slot.at <= at).at(-1);
    if (due && !tried.has(`${date} ${due.slot}`) && !archive.fetches(date).some((item) => item.slot === due.slot)) {
      tried.add(`${date} ${due.slot}`);
      if (beforeRun) {
        try { await beforeRun(date); } catch { /* the day book is an extra */ }
      }
      const fetched = await fetchDay(date, due.slot);
      runRule(date, due.slot, fetched);
    }
    await backfill(date, now().getTime());
  }

  // One step at a time; a tick while one runs is skipped.
  function tick() {
    if (running) return running;
    running = step().catch((error) => { console.error(error); }).finally(() => { running = null; });
    return running;
  }

  return {
    tick,
    latestOf: (date) => latestOf(date),
    /**
     * What the closing round of `date` hands the model from (new-word-candidates.mjs):
     * { record: the day's last run before the morning's, earlier: [{ date, record }] of
     * the two trading days before that have one }, null when the day has none.
     */
    closeInputOf(date) {
      const list = runs();
      const record = list.filter((r) => r.date === date && r.slot !== "morning").at(-1) ?? null;
      if (!record) return null;
      const earlier = previousTradingDates(date, EARLIER_DAYS).map((day) => ({ date: day, record: latestOf(day, list) })).filter((item) => item.record);
      return { record, earlier };
    },
    /** The 复盘 tab's lines for `date` (newWordsView), null when the day has no run. */
    viewOf(date, context = {}) {
      const record = latestOf(date);
      return record ? newWordsView(record, context) : null;
    },
    /**
     * During the session (稿子第四节): Tonghuashun's new words of the pool as it
     * stands, `tags` its reasons by symbol (what the reason book already holds),
     * against the history of both sources kept (read once a day). The 开盘啦
     * source is not asked. Words already placed (on the list, on a line, made
     * generic, undone by the owner) are left out; HINT_MAX at most. Only shown:
     * nothing is kept, nothing goes to the model. [{ word, count }]
     */
    intradayOf({ date, pool = [], tags = new Map(), themes = [], state = null }) {
      if (!DATE_RE.test(date ?? "")) return [];
      if (hintHistory?.date !== date) {
        const kplOf = (day) => { try { return archive.dayOf(day); } catch { return null; } };
        const thsDay = (day) => { try { return thsOf(day) ?? null; } catch { return null; } };
        hintHistory = { date, history: historyFor({ date, kplOf, thsOf: thsDay }) };
      }
      const up = {};
      for (const stock of Array.isArray(pool) ? pool : []) {
        const reason = (tags.get?.(stock?.symbol) ?? []).filter((tag) => typeof tag === "string" && tag).join("+");
        if (typeof stock?.symbol === "string" && reason)
          up[stock.symbol] = { s: Number.isSafeInteger(stock.streak) ? stock.streak : 1, f: Number.isSafeInteger(stock.firstSealTime) ? stock.firstSealTime : null, n: stock.name ?? null, r: reason };
      }
      let tagsOfLedger = [];
      try { tagsOfLedger = generic(); } catch { /* none */ }
      const result = findNewWords({ date, today: { kpl: null, ths: thsRowsOf({ up, reasons: true }) }, history: hintHistory.history,
        total: Array.isArray(pool) ? pool.length : 0, generic: tagsOfLedger });
      return result.words.filter((entry) => !PLACED.has(destinationOf(entry, { themes, state }).kind))
        .slice(0, HINT_MAX).map((entry) => ({ word: entry.word, count: entry.holders.length }));
    },
    /** The market line's half sentence for `date` (newWordsLine), null when the day has no run or no word. */
    lineOf(date, context = {}) {
      const record = latestOf(date);
      return record ? newWordsLine(record, context) : null;
    },
    start() {
      if (timer) return;
      timer = setIntervalImpl(tick, tickMs);
      timer?.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  };
}

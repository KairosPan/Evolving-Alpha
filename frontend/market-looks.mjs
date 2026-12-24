// Looking at the market (the owner's table, 2026-12-08): by itself only at the
// key times (look-schedule.mjs), otherwise when the owner presses 刷新. Each
// look is one line of its day's file (look-log.mjs). The auction's look reads
// quotes (auction-look.mjs); every other look is the cycle service's, read
// fresh. A complete key look is handed to the mode service, which decides
// whether a plan switches; without a plan the mode is read from the files.
import { randomUUID } from "node:crypto";
import { readAuction } from "./auction-look.mjs";
import { appendLook, foldLooks, lookDates, marketOn, openingOf, readLooks } from "./look-log.mjs";
import { KEY_LOOKS, RETRY_MS, dueLooks, msToNextKeyLook } from "./look-schedule.mjs";
import { getWorkbenchPhase, previousTradingDates } from "./market-calendar.mjs";
import { judgeStage } from "./cycle-reading.mjs";

const GAP_MS = 5 * 60_000;
const POOLS = ["涨停池", "跌停池", "炸板池", "昨日涨停池"];
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const CLOCK_S = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
// The close look's retries end then (look-schedule.mjs KEY_LOOKS).
const CLOSE_RETRIES_END = KEY_LOOKS.find((key) => key.keyTime === "15:00").until;

const realDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const refused = (message) => Object.assign(new Error(message), { httpStatus: 422, code: "REFRESH_REFUSED" });
const isAuctionTime = ({ session, date }) => session.status === "auction" || (session.status === "preopen" && session.expectedQuoteDate === date);

/**
 * @param {object} options
 * @param {object} options.store the workbench's data store
 * @param {{ look: Function, coolingUntil: Function }} options.cycle the cycle service
 * @param {{ quotes: Function }} options.market quotes for the auction's look
 * @param {(dateYmd: string) => Promise<{ stocks }>} options.fetchUpPool a past day's limit-up pool, through the Eastmoney gate
 * @param {(record) => Promise<unknown>} [options.judge] told of each complete key board look
 * @param {(date: string) => Promise<string|null>} [options.current] the mode in force on a day, which a look
 *   judges with (cycle-reading.mjs judgeStage); by default the looks' own mode (look-log.mjs marketOn)
 * @param {(record, pools: { members, brokenMembers }) => unknown} [options.seen] told of each key board
 *   look once it is written, with the limit-up and 炸板 pools it read (each null when not fresh); what it
 *   does or throws does not touch the look (the paper watch's tape list takes the codes)
 */
export function createMarketLooks({
  store, cycle, market, fetchUpPool, judge = async () => {}, current = async (date) => marketOn(store, date)?.mode ?? null,
  seen = () => {},
  now = () => new Date(), getPhase = getWorkbenchPhase, timers = globalThis,
  tickMs = 30_000, freshMs = 60_000, retryMs = RETRY_MS, waitMs = 20_000,
}) {
  let tail = Promise.resolve();
  const fetched = new Map(); // previous trading day -> its limit-up members, as asked of Eastmoney
  // A board look's pools, beside its record: the stored record keeps members at 15:00 only.
  const poolsOf = new WeakMap();
  let active = 0, manual = null, ticking = false, lastTick = null, resumedAt = now(), timer = null, on = false;

  // Looks are taken one at a time, key and manual alike.
  function inTurn(work) {
    active += 1;
    const turn = tail.then(work).finally(() => { active -= 1; });
    tail = turn.catch(() => {});
    return turn;
  }

  // The previous trading day's limit-up stocks: from its close's look, else asked by date.
  async function membersBefore(date) {
    const previous = previousTradingDates(date, 1)[0];
    if (!previous) return { previous: null, members: null };
    const kept = readLooks(store, previous).records.findLast((record) => Array.isArray(record.members));
    if (kept) return { previous, members: kept.members.map(({ symbol, name, streak }) => ({ symbol, name, streak })) };
    // A pool asked of Eastmoney is kept for the retries, so it is asked once.
    if (fetched.has(previous)) return { previous, members: fetched.get(previous) };
    try {
      const pool = await fetchUpPool(previous.replaceAll("-", ""));
      if (Array.isArray(pool?.stocks)) {
        const members = pool.stocks.map(({ symbol, name, streak }) => ({ symbol, name: name ?? null, streak }));
        fetched.clear();
        fetched.set(previous, members);
        return { previous, members };
      }
    } catch { /* said as missing */ }
    return { previous, members: null };
  }

  // One look, not yet written: null when there is no day to write it to.
  async function take({ kind, trigger, keyTime = null, date = null, attempt = 1 }) {
    const at = now();
    const base = { v: 1, id: randomUUID(), at: at.toISOString(), kind, trigger, keyTime, attempt, auction: null, snapshot: null, judged: null, members: null };
    if (kind === "auction") {
      const day = date ?? getPhase(at).date;
      const { previous, members } = await membersBefore(day);
      const { auction, complete, missing } = await readAuction({ quotes: (symbols) => market.quotes(symbols), members, date: previous });
      return { ...base, date: day, complete, missing, notes: [], auction };
    }
    const { snapshot, complete: whole, missing: gaps, members, brokenMembers } = await cycle.look({ maxAgeMs: freshMs });
    const day = date ?? snapshot?.date;
    if (!realDate(day)) return null;
    const missing = [...gaps];
    if (date && snapshot?.date !== date) missing.push("数据日不对");
    const complete = whole && missing.length === 0;
    let judged = null;
    if (complete && snapshot?.reading?.stage) {
      // The mode in force before this look; one that cannot be read is taken as none.
      let inForce = null;
      try {
        inForce = await current(day);
      } catch { /* none */ }
      judged = judgeStage(snapshot, inForce);
    }
    const record = {
      ...base, date: day, complete, missing, notes: snapshot?.notes ?? [], snapshot, judged,
      members: keyTime === "15:00" && complete ? members : null,
    };
    poolsOf.set(record, { members: members ?? null, brokenMembers: brokenMembers ?? null });
    return record;
  }

  // Hands a written key board look's pools to `seen`, never waiting on it nor failing the look.
  function handOver(record) {
    try {
      const answer = seen(record, poolsOf.get(record) ?? { members: null, brokenMembers: null });
      if (typeof answer?.then === "function") answer.then(undefined, () => {});
    } catch { /* the look is kept all the same */ }
  }

  const coolingAfter = (at) => {
    const until = cycle.coolingUntil?.();
    return until instanceof Date && until > at ? until : null;
  };

  /** One pass of the schedule: every key look due now, one at a time. Never rejects. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const at = now();
      if (lastTick !== null && at.getTime() - lastTick > GAP_MS) resumedAt = at;
      lastTick = at.getTime();
      const due = dueLooks({ at, records: (date) => readLooks(store, date).records, resumedAt, retryMs });
      for (const item of due) {
        if (item.kind === "board" && coolingAfter(at)) continue;
        await inTurn(async () => {
          const record = await take({ ...item, trigger: "key" });
          if (!record) return;
          appendLook(store, record);
          if (record.kind === "board") handOver(record);
          if (record.kind === "board" && record.complete) {
            try {
              await judge(record);
            } catch { /* the look is kept all the same */ }
          }
        });
      }
    } catch { /* the next tick tries again */ } finally {
      ticking = false;
    }
  }

  function start() {
    if (on) return;
    on = true;
    resumedAt = now();
    lastTick = null;
    const loop = async () => {
      await tick();
      // At a key look's own moment, not at the next 30 s after it: the plan's auction round
      // reads the 9:25 look at 09:25:35, and until 2026-12-24 it came ten seconds too late.
      if (on) timer = timers.setTimeout(loop, Math.min(tickMs, msToNextKeyLook(now())));
    };
    loop();
  }
  function stop() {
    on = false;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  }

  // Why 刷新 cannot be pressed now; null when it can.
  function refusal(read) {
    if (read.phase === "unknown") return "交易日历缺失，不能刷新。";
    if (["weekend", "holiday"].includes(read.session?.status)) return "今天休市。";
    if (read.phase === "pre") return "9:15 开始可以刷新。";
    if (read.phase === "post") return "已经收盘，收盘那次 15:05 自己会记。";
    return null;
  }
  const gotNothing = (record) =>
    record.kind === "board"
      ? POOLS.every((pool) => record.missing.includes(pool))
      : !record.auction.indices.some((index) => index.changePercent !== null) && !record.auction.yesterday?.quoted;

  /**
   * The owner's 刷新: { status: "saved" | "recent" | "running" | "nothing", look, message }.
   * Rejects with REFRESH_REFUSED outside 9:15–15:00 of a trading day.
   */
  async function refresh() {
    const at = now();
    const read = getPhase(at);
    const why = refusal(read);
    if (why) throw refused(why);
    const kind = isAuctionTime(read) ? "auction" : "board";
    if (!manual) {
      const recent = readLooks(store, read.date).records.findLast((record) => record.kind === kind && Date.parse(record.at) >= at.getTime() - freshMs);
      if (recent) return { status: "recent", look: recent, message: null };
      manual = inTurn(async () => {
        const record = await take({ kind, trigger: "manual" });
        if (!record) return { status: "nothing", look: null, message: "这次什么都没拿到。" };
        if (gotNothing(record)) {
          const cooling = coolingAfter(now());
          return { status: "nothing", look: null, message: cooling ? `涨停池的来源都没回应，${CLOCK.format(cooling)} 后再试。` : "这次什么都没拿到。" };
        }
        appendLook(store, record);
        return { status: "saved", look: record, message: null };
      }).finally(() => { manual = null; });
    }
    let wait;
    const late = new Promise((resolve) => { wait = setTimeout(() => resolve({ status: "running", look: null, message: null }), waitMs); });
    try {
      return await Promise.race([manual, late]);
    } finally {
      clearTimeout(wait);
    }
  }

  /**
   * The days to pick for the 复盘 tab, newest first: today when it is a
   * trading day, then the days with looks. { today, days }: `today` is today's
   * date whatever the day (null without a calendar), so the page can tell it apart.
   */
  function days() {
    const read = getPhase(now());
    const trading = read.phase !== "unknown" && !["weekend", "holiday"].includes(read.session?.status);
    return { today: read.phase !== "unknown" ? read.date ?? null : null, days: [...new Set([...(trading ? [read.date] : []), ...lookDates(store)])].slice(0, 20) };
  }

  // Today's close look: "done" once it is complete, "waiting" until then (its
  // retries end at 17:05), "missed" after; null for another day or a day off.
  function closeOf(date, read, records) {
    const trading = read.phase !== "unknown" && !["weekend", "holiday"].includes(read.session?.status);
    if (date !== read.date || !trading) return null;
    if (records.some((record) => record.kind === "board" && record.trigger === "key" && record.keyTime === "15:00" && record.complete)) return "done";
    return CLOCK_S.format(now()) < CLOSE_RETRIES_END ? "waiting" : "missed";
  }

  /** What the mode tab shows of one day. */
  function dayView(date) {
    if (!realDate(date)) throw new RangeError("日期不对。");
    const read = getPhase(now());
    const isToday = date === read.date;
    const { records, damaged } = readLooks(store, date);
    const opening = openingOf(store, date);
    const boardLook = records.findLast((record) => record.kind === "board") ?? null;
    const previous = isToday && !boardLook && opening
      ? readLooks(store, opening.date).records.findLast((record) => record.kind === "board") ?? null : null;
    const why = isToday ? refusal(read) : null;
    return {
      date, isToday, market: marketOn(store, date), opening,
      items: foldLooks(records, opening),
      board: boardLook, auction: records.findLast((record) => record.kind === "auction") ?? null, previous,
      refresh: { can: isToday && !why, why, running: active > 0, lastAt: isToday ? records.at(-1)?.at ?? null : null },
      close: closeOf(date, read, records),
      damaged,
    };
  }

  return { tick, start, stop, refresh, days, dayView };
}

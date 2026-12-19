// When the four plan rounds run (design §7.4; plan rules 21, 24–26; preflight
// S10, S12): close (盘后), pre (盘前), auction (竞价后) and midday (午间).
//
// A round starts only in its window [from, startBy) on a trading day, once
// for its target day: the close round makes the next trading day's plan, the
// other three today's. The close round waits for the day's naming and answers
// (closeSettled), but not past its latest start: a minute before it, it goes
// anyway. The auction round runs only after the 09:25:30 review (reviewed);
// without one (the service was down 09:25–09:30) there is no auction round and
// the version before it stands. A day with no version in force at 09:25:30 has
// nothing to review and its auction round runs without it. A round with a round record in the plans'
// ledger for its target day is never run again, after a restart too.
//
// What the model hands in (checked by the runner) is taken only when the host
// receives it before the round's deadline (09:28:59 yes, 09:29:00 no — S12):
// it becomes the day's next version, in force from the moment it was received
// (midday: from 13:00:00), and the executor takes it over at once (a midday
// version waits in the executor for 13:00:00). One received at or after the
// deadline is dropped: a round record ok:false "交晚了". A round that did not
// come through leaves the version before it in force. Evidence that could not
// be built, or a skip that says nothing about the round (the lane held, the
// count not written), is not a record: the next look in the window tries again,
// bounded only by the window (neither reaches the model nor counts a run).
// status() still says why from memory, and each is logged once a day.
//
// The clock is looked at on the wall-clock grid every 30 seconds and also at
// each window's opening and at the close round's forced start exactly, so the
// auction round starts at 09:25:35 and the close round at 21:29:00 at the
// latest. Every time is Beijing's (the machine clock is US Eastern); trading
// days come from the calendar, and past its end nothing runs.

import { beijing } from "./exchange-rules.mjs";
import { isKnownTradingDate } from "./market-calendar.mjs";
import { ROUNDS } from "./plan-contract.mjs";
import { inForce, nextVersion } from "./plan-ledger.mjs";
import { PASSING_SKIPS, planRunWords } from "./plan-model.mjs";

export const ROUND_TIMES = Object.freeze({
  close: Object.freeze({ from: "20:30:00", startBy: "21:30:00", deadline: "21:58:00", retry: true }),
  pre: Object.freeze({ from: "08:50:00", startBy: "09:08:00", deadline: "09:14:00", retry: true }),
  auction: Object.freeze({ from: "09:25:35", startBy: "09:28:00", deadline: "09:29:00", retry: false }),
  midday: Object.freeze({ from: "11:35:00", startBy: "12:45:00", deadline: "12:50:00", retry: true, effective: "13:00:00" }),
});

const GRID_MS = 30_000;
const REVIEW_AT = "09:25:30";
// The close round goes without waiting for the naming and answers any more a minute before its startBy
// (21:29:00), leaving time for its evidence and the lane before 21:30:00.
const FORCE_LEAD_MS = 60_000;
// How far ahead the next trading day is looked for (the longest holiday is well within it).
const LOOK_AHEAD_DAYS = 20;
const NO_CALENDAR = "交易日历缺失，预案停了";
const LATE = "交晚了";
const NO_EVIDENCE = "证据没做出来，这一轮还没跑。";

const instant = (date, clock) => new Date(`${date}T${clock}+08:00`);
const isoOf = (at) => {
  const { date, clock } = beijing(at);
  return `${date}T${clock}+08:00`;
};
const addDays = (date, n) => {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + n);
  return day.toISOString().slice(0, 10);
};

/**
 * The target trading day of a round run at `at`: for close the next trading
 * day after Beijing's date at `at`; for the others that date itself. null when
 * that day is not a trading day or the calendar does not cover it.
 */
export function targetOf(round, at, calendar = { isKnownTradingDate }) {
  if (!ROUNDS.includes(round)) throw new TypeError(`unknown round: ${round}`);
  const { date } = beijing(at);
  if (round !== "close") return calendar.isKnownTradingDate(date) === true ? date : null;
  for (let n = 1; n <= LOOK_AHEAD_DAYS; n += 1) {
    const day = addDays(date, n);
    const trading = calendar.isKnownTradingDate(day);
    if (trading === null || trading === undefined) return null;
    if (trading) return day;
  }
  return null;
}

/**
 * @param {object} options
 *   model: createPlanModel's ({ request }); book: the plans' ledger (createPlanBook);
 *   executor: createPlanExecutor's ({ adopt }); evidence: async (round, date, at ISO) → the round's evidence;
 *   closeSettled(date) → whether the day's close naming and answers are done;
 *   reviewed(date) → whether the 09:25:30 review was done that day;
 *   now; timers ({ setTimeout, clearTimeout }); calendar ({ isKnownTradingDate });
 *   auctionOn, bookIds: for the runner's check; log(message).
 */
export function createPlanRounds({
  model,
  book,
  executor,
  evidence,
  closeSettled = () => false,
  reviewed = () => false,
  now = () => new Date(),
  timers = globalThis,
  calendar = { isKnownTradingDate },
  auctionOn = true,
  bookIds,
  log = () => {},
} = {}) {
  let timer = null;
  let started = false;
  let note = null; // why nothing runs (the calendar, the ledger), as last seen
  let toldNote = null;
  const running = new Map(); // `${target}:${round}` → its promise
  // Passing troubles of a round (no record): said once a day per round and kind, kept for status().
  let toldDay = null;
  const told = new Set(); // `${round}:${code}` said on toldDay
  const passing = new Map(); // target → { at, why } of its latest passing trouble
  function passingTrouble(target, round, code, why, line) {
    const { date } = beijing(now());
    if (toldDay !== date) {
      toldDay = date;
      told.clear();
      for (const day of passing.keys()) if (day < date) passing.delete(day);
    }
    passing.set(target, { at: now(), why });
    if (told.has(`${round}:${code}`)) return;
    told.add(`${round}:${code}`);
    log(line);
  }

  // The ledger, started at first use; null when it cannot be read.
  function ledger() {
    try {
      book.readable();
    } catch {
      book.start();
    }
    return book.readable() ? book : null;
  }

  const ask = (fn, date) => {
    try {
      return fn(date) === true;
    } catch (error) {
      log(`预案轮次问不出来（${date}）：${error?.message ?? error}`);
      return false;
    }
  };

  // Whether the round already ran for its target day: a round record, or a version it made.
  const onRecord = (day, round) => day.rounds.some((r) => r.round === round) || day.versions.some((v) => v.round === round);

  // The rounds that may start at `at` → [{ round, target }]; sets the note.
  function due(at) {
    const { date, clock } = beijing(at);
    const trading = calendar.isKnownTradingDate(date);
    if (trading === null || trading === undefined) return stop(NO_CALENDAR);
    const plans = ledger();
    if (!plans) return stop(book.error() ?? "预案账本读不出来");
    note = null;
    if (!trading) return [];
    const out = [];
    for (const round of ROUNDS) {
      const times = ROUND_TIMES[round];
      if (clock < times.from || clock >= times.startBy) continue;
      const target = targetOf(round, at, calendar);
      if (target === null) {
        stop(NO_CALENDAR);
        continue;
      }
      if (running.has(`${target}:${round}`) || onRecord(plans.day(target), round)) continue;
      if (round === "close") {
        const forced = at.getTime() >= instant(date, times.startBy).getTime() - FORCE_LEAD_MS;
        if (!forced && !ask(closeSettled, date)) continue;
      }
      // No version in force at 09:25:30 has nothing to review: the auction round may still make one.
      if (round === "auction" && !ask(reviewed, date) && inForce(plans.day(date), instant(date, REVIEW_AT))) continue;
      out.push({ round, target });
    }
    return out;
  }

  function stop(why) {
    note = why;
    if (toldNote !== why) {
      toldNote = why;
      log(`预案：${why}`);
    }
    return [];
  }

  const roundRecord = (target, round, fields) => ({
    v: 1, kind: "round", id: `${target}:${round}:1`, at: isoOf(now()), date: target, round, try: 1, ...fields,
  });

  async function run(round, target, startAt) {
    const times = ROUND_TIMES[round];
    const { date } = beijing(startAt);
    const startBy = instant(date, times.startBy);
    const deadline = instant(date, times.deadline);
    let frozen;
    try {
      frozen = await evidence(round, target, isoOf(startAt));
    } catch (error) {
      // Not a record: the next look in the window builds it again.
      passingTrouble(target, round, "EVIDENCE", NO_EVIDENCE, `预案证据没做出来（${round} ${target}）：${error?.message ?? error}`);
      return;
    }
    const answer = await model.request({ round, evidence: frozen, startBy, deadline, retry: times.retry, auctionOn, bookIds });
    const received = now();
    if (answer?.status === "done") {
      if (received.getTime() >= deadline.getTime()) {
        log(`预案 ${round} 那一版 ${beijing(received).clock} 才交上来，过了 ${times.deadline}，不收`);
        book.append(roundRecord(target, round, { run: answer.run ?? null, ok: false, code: "LATE", why: LATE }));
        return;
      }
      const version = nextVersion(book.day(target));
      const record = {
        v: 1, kind: "version", id: `${target}:v${version}`, at: isoOf(received), date: target, version, round,
        run: answer.run ?? null,
        effectiveAt: times.effective ? `${date}T${times.effective}+08:00` : isoOf(received),
        plan: answer.output,
      };
      book.append(record);
      book.append(roundRecord(target, round, { run: answer.run ?? null, ok: true, code: null, why: null }));
      log(`预案 ${target} 第 ${version} 版（${round}）收下了`);
      try {
        executor.adopt(record);
      } catch (error) {
        log(`预案 ${target} 第 ${version} 版换版出错：${error?.message ?? error}`);
      }
      return;
    }
    // The lane held to the end of the window, or the count not written: nothing on record, the next look may ask again.
    if (answer?.status === "skipped" && PASSING_SKIPS.includes(answer.reason)) {
      passingTrouble(target, round, `SKIP${PASSING_SKIPS.indexOf(answer.reason)}`, answer.reason, `预案 ${round}（${target}）这一眼没跑：${answer.reason}`);
      return;
    }
    const why = answer?.status === "failed" ? `模型这一轮没成（${planRunWords(answer.code)}）` : answer?.reason ?? "模型这一轮没跑成。";
    book.append(roundRecord(target, round, { run: answer?.run ?? null, ok: false, code: answer?.code ?? null, why }));
    log(`预案 ${round}（${target}）：${why}`);
  }

  function tick() {
    const at = now();
    const begun = [];
    for (const { round, target } of due(at)) {
      const key = `${target}:${round}`;
      const going = run(round, target, at)
        .catch((error) => log(`预案 ${round}（${target}）出错：${error?.message ?? error}`))
        .finally(() => running.delete(key));
      running.set(key, going);
      begun.push(going);
    }
    return Promise.all(begun).then(() => undefined);
  }

  // A look from the timer: whatever goes wrong in it is said, and the next look still comes.
  function look() {
    try {
      tick();
    } catch (error) {
      log(`预案轮次这一眼出错：${error?.message ?? error}`);
    }
  }

  // The next look: the next 30-second grid point, or a window's opening or the
  // close round's forced start when one comes sooner.
  function nextWake(at) {
    const ms = at.getTime();
    let next = Math.floor(ms / GRID_MS) * GRID_MS + GRID_MS;
    const { date } = beijing(at);
    for (const day of [date, addDays(date, 1)]) {
      for (const round of ROUNDS) {
        const times = ROUND_TIMES[round];
        const points = [instant(day, times.from).getTime()];
        if (round === "close") points.push(instant(day, times.startBy).getTime() - FORCE_LEAD_MS);
        for (const point of points) if (point > ms && point < next) next = point;
      }
    }
    return next;
  }

  function schedule() {
    if (!started) return;
    const at = now();
    const delay = Math.max(0, nextWake(at) - at.getTime());
    timer = timers.setTimeout(() => {
      timer = null;
      look();
      schedule();
    }, delay);
    timer?.unref?.();
  }

  return {
    start() {
      if (started) return;
      started = true;
      look();
      schedule();
    },
    stop() {
      started = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    /** One look at the clock now; resolves when the rounds it started have ended (for tests). */
    tick,
    /**
     * { date: Beijing's today, note: why the rounds are stopped (null when they are not),
     *   running: [round], none: why today has no plan in force (null when one is) }.
     */
    status() {
      const at = now();
      const { date } = beijing(at);
      const rounds = [...running.keys()].map((key) => key.split(":")[1]);
      const trading = calendar.isKnownTradingDate(date);
      if (trading === null || trading === undefined) {
        stop(NO_CALENDAR);
        return { date, note, running: rounds, none: `今天没有预案：${NO_CALENDAR}` };
      }
      const plans = ledger();
      if (!plans) return { date, note: book.error() ?? note, running: rounds, none: `今天没有预案：${book.error() ?? "预案账本读不出来"}` };
      let none = null;
      if (trading && !inForce(plans.day(date), at)) {
        // The latest of: a round on record that did not come through, a passing trouble kept in memory.
        const failed = plans.day(date).rounds.filter((r) => !r.ok).at(-1);
        const trouble = passing.get(date);
        const why = trouble && (!failed || trouble.at.getTime() >= Date.parse(failed.at)) ? trouble.why : failed?.why;
        none = why ? `今天没有预案：${why}` : "今天还没有预案";
      }
      return { date, note, running: rounds, none };
    },
  };
}

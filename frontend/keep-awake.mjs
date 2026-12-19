// Keeps the Mac awake through the trading hours (plan Task 13 Step 4, the
// owner's option (a)): on a trading day from Beijing 09:05:00 until 15:35:00
// the service runs `caffeinate -i -w <its pid>`, so the machine does not
// idle-sleep while the paper account watches and the plan rounds run; at
// 15:35:00, and when the service stops, it is ended. `-w` also ends it if the
// service dies without stopping it.
//
// The clock is looked at at least every 60 seconds and exactly at each day's
// 09:05:00 and 15:35:00 (and once at start, so a service started mid-session
// starts it at once); every time is Beijing's (the machine clock is US Eastern)
// and trading days come from the calendar: on a day it does not cover nothing
// runs. A caffeinate that exits on its own is started again 60 seconds later,
// inside the window, at most 3 times a day; after that, and when it cannot be
// started at all, it is told once and not tried again that day.

import { spawn as spawnChild } from "node:child_process";
import { beijing } from "./exchange-rules.mjs";
import { isKnownTradingDate } from "./market-calendar.mjs";

export const KEEP_AWAKE_FROM = "09:05:00";
export const KEEP_AWAKE_UNTIL = "15:35:00";

// The longest wait between two looks at the clock.
const GRID_MS = 60_000;
// After caffeinate exits on its own: how long before it is started again, and how often a day.
const RESTART_AFTER_MS = 60_000;
const RESTARTS_A_DAY = 3;

const instant = (date, clock) => new Date(`${date}T${clock}+08:00`);
const nextDate = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * @param {object} options
 *   spawn: child_process.spawn's shape; pid: the process caffeinate waits on;
 *   now; timers ({ setTimeout, clearTimeout }); calendar ({ isKnownTradingDate }); log(message).
 */
export function createKeepAwake({
  spawn = spawnChild,
  pid = process.pid,
  now = () => new Date(),
  timers = globalThis,
  calendar = { isKnownTradingDate },
  log = () => {},
} = {}) {
  let started = false;
  let timer = null;
  let child = null;
  let doneOn = null; // the Beijing date caffeinate exited or failed on: not tried again that day
  let toldUnknown = null; // the date the calendar did not cover, told once
  let retry = null; // the timer of a restart after an early exit
  let restarts = { date: null, count: 0 }; // restarts done on a Beijing date

  function end() {
    if (child === null) return;
    const ending = child;
    child = null;
    try {
      ending.kill();
    } catch (error) {
      log(`防睡没关上：${error?.message ?? error}`);
    }
  }

  function begin(date) {
    let running;
    let told = false;
    const give = (why) => {
      if (child === running) child = null;
      doneOn = date;
      if (!told) log(why);
      told = true;
    };
    try {
      running = spawn("caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" });
    } catch (error) {
      doneOn = date;
      log(`防睡出错，今天不再开：${error?.message ?? error}`);
      return;
    }
    child = running;
    running.once("error", (error) => give(`防睡出错，今天不再开：${error?.message ?? error}`));
    running.once("exit", (code, signal) => {
      // Ended by us (15:35:00, stop): child was already let go.
      if (child !== running) return;
      child = null;
      const how = signal ?? code;
      if (restarts.date !== date) restarts = { date, count: 0 };
      if (restarts.count >= RESTARTS_A_DAY) {
        doneOn = date;
        log(`防睡又自己退出了（${how}），今天已重开 ${RESTARTS_A_DAY} 次，今天不再开`);
        return;
      }
      restarts.count += 1;
      log(`防睡自己退出了（${how}），60 秒后再开（今天第 ${restarts.count} 次）`);
      retry = timers.setTimeout(() => {
        retry = null;
        if (started) look();
      }, RESTART_AFTER_MS);
      retry?.unref?.();
    });
  }

  function look() {
    const { date, clock } = beijing(now());
    const trading = calendar.isKnownTradingDate(date);
    if (trading !== true || clock < KEEP_AWAKE_FROM || clock >= KEEP_AWAKE_UNTIL) {
      if ((trading === null || trading === undefined) && toldUnknown !== date) {
        toldUnknown = date;
        log(`交易日历不认得 ${date}，不防睡`);
      }
      end();
      return;
    }
    if (child === null && doneOn !== date && retry === null) begin(date);
  }

  // The next 09:05:00 or 15:35:00 strictly after now (today's or tomorrow's).
  function nextWake(at) {
    const { date } = beijing(at);
    const tomorrow = nextDate(date);
    const ms = at.getTime();
    return [instant(date, KEEP_AWAKE_FROM), instant(date, KEEP_AWAKE_UNTIL), instant(tomorrow, KEEP_AWAKE_FROM)]
      .map((point) => point.getTime())
      .find((point) => point > ms);
  }

  function schedule() {
    if (!started) return;
    const at = now();
    timer = timers.setTimeout(() => {
      timer = null;
      look();
      schedule();
    }, Math.min(GRID_MS, Math.max(0, nextWake(at) - at.getTime())));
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
      if (retry !== null) timers.clearTimeout(retry);
      retry = null;
      end();
    },
    /** Whether caffeinate is running now. */
    running: () => child !== null,
  };
}

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createKeepAwake } from "../keep-awake.mjs";
import { createWorkbenchServer, liveServerOptions } from "../server.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const at = (date, clock) => new Date(`${date}T${clock}+08:00`);

// A fake clock with fake timers: advance(to) fires every timer due by `to`, in order, at its own instant.
function fakeClock(start) {
  let ms = start.getTime();
  let seq = 0;
  const pending = new Map();
  return {
    now: () => new Date(ms),
    timers: {
      setTimeout(fn, delay) {
        const id = ++seq;
        pending.set(id, { due: ms + Math.max(0, delay), fn });
        return id;
      },
      clearTimeout(id) { pending.delete(id); },
    },
    pending: () => [...pending.values()].map((t) => new Date(t.due)),
    advance(to) {
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.due <= to.getTime()).sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        pending.delete(due[0]);
        ms = due[1].due;
        due[1].fn();
      }
      ms = to.getTime();
    },
  };
}

// A fake spawn: records each call and hands back a child that can be killed or made to exit.
function fakeSpawn(clock) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.killedAt = clock.now();
      queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
      return true;
    };
    calls.push({ command, args, options, child, at: clock.now() });
    return child;
  };
  return { spawn, calls };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("keep-awake runs caffeinate on trading days only, from 09:05 to 15:35", async () => {
  // Friday 2026-12-18 is a trading day; the weekend 12-19/20 is not; Monday 12-21 is.
  const clock = fakeClock(at("2026-12-18", "08:00:00"));
  const { spawn, calls } = fakeSpawn(clock);
  const logs = [];
  const awake = createKeepAwake({ spawn, now: clock.now, timers: clock.timers, pid: 4242, log: (m) => logs.push(m) });
  awake.start();
  assert.equal(calls.length, 0, "nothing before 09:05");
  assert.deepEqual(clock.pending(), [at("2026-12-18", "08:01:00")], "the clock is looked at every 60 s at most");

  clock.advance(at("2026-12-18", "09:04:59"));
  assert.equal(calls.length, 0);
  clock.advance(at("2026-12-18", "09:05:00"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "caffeinate");
  assert.deepEqual(calls[0].args, ["-i", "-w", "4242"]);
  assert.deepEqual(calls[0].at, at("2026-12-18", "09:05:00"));
  assert.equal(awake.running(), true);
  clock.advance(at("2026-12-18", "15:34:30"));
  assert.deepEqual(clock.pending(), [at("2026-12-18", "15:35:00")], "the last wait lands exactly on 15:35:00");

  clock.advance(at("2026-12-18", "15:34:59"));
  assert.equal(calls[0].child.killed, false);
  clock.advance(at("2026-12-18", "15:35:00"));
  assert.equal(calls[0].child.killed, true);
  assert.deepEqual(calls[0].child.killedAt, at("2026-12-18", "15:35:00"));
  await settle();
  assert.equal(awake.running(), false);

  // The weekend: no caffeinate, the clock is still looked at daily (no drift).
  clock.advance(at("2026-12-20", "23:00:00"));
  assert.equal(calls.length, 1, "no caffeinate on Saturday or Sunday");

  // Monday from 09:05:00 sharp again.
  clock.advance(at("2026-12-21", "09:05:00"));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].at, at("2026-12-21", "09:05:00"));
  awake.stop();
  assert.equal(calls[1].child.killed, true, "stopping the service ends it");
  assert.deepEqual(clock.pending(), [], "no timer left after stop");
  assert.deepEqual(logs.filter((m) => /出错|退出/.test(m)), []);
});

test("keep-awake started inside the window starts at once; outside it, not", () => {
  const clock = fakeClock(at("2026-12-21", "10:30:00"));
  const { spawn, calls } = fakeSpawn(clock);
  const awake = createKeepAwake({ spawn, now: clock.now, timers: clock.timers, pid: 1, log: () => {} });
  awake.start();
  assert.equal(calls.length, 1, "a service started mid-session keeps the Mac awake at once");
  assert.deepEqual(clock.pending(), [at("2026-12-21", "10:31:00")]);
  awake.stop();

  for (const [date, clock2] of [["2026-12-21", "15:35:00"], ["2026-12-21", "09:04:59"], ["2026-12-19", "10:00:00"]]) {
    const c = fakeClock(at(date, clock2));
    const s = fakeSpawn(c);
    const a = createKeepAwake({ spawn: s.spawn, now: c.now, timers: c.timers, pid: 1, log: () => {} });
    a.start();
    assert.equal(s.calls.length, 0, `${date} ${clock2}`);
    a.stop();
  }
});

test("keep-awake: a caffeinate that exits early is restarted 60 s later, at most 3 times a day", async () => {
  const clock = fakeClock(at("2026-12-21", "09:00:00"));
  const { spawn, calls } = fakeSpawn(clock);
  const logs = [];
  const awake = createKeepAwake({ spawn, now: clock.now, timers: clock.timers, pid: 1, log: (m) => logs.push(m) });
  awake.start();
  clock.advance(at("2026-12-21", "09:05:00"));
  assert.equal(calls.length, 1);
  clock.advance(at("2026-12-21", "10:00:00"));
  calls[0].child.emit("exit", 1, null);
  await settle();
  assert.equal(awake.running(), false);
  assert.equal(logs.filter((m) => /退出/.test(m)).length, 1, "the restart is told once");
  clock.advance(at("2026-12-21", "10:00:59"));
  assert.equal(calls.length, 1, "no restart before 60 s");
  clock.advance(at("2026-12-21", "10:01:00"));
  assert.equal(calls.length, 2, "restarted at 10:01:00");
  assert.deepEqual(calls[1].at, at("2026-12-21", "10:01:00"));
  // Exits 2 and 3 are restarted too; the 4th gives up for the day.
  for (const n of [2, 3]) {
    calls[n - 1].child.emit("exit", 1, null);
    await settle();
    clock.advance(new Date(clock.now().getTime() + 60_000));
    assert.equal(calls.length, n + 1);
  }
  calls[3].child.emit("exit", 1, null);
  await settle();
  assert.equal(logs.filter((m) => /退出/.test(m)).length, 4, "three restarts and one give-up, each told once");
  assert.match(logs.at(-1), /今天不再开/);
  clock.advance(at("2026-12-21", "15:40:00"));
  assert.equal(calls.length, 4, "off for the rest of the day");
  clock.advance(at("2026-12-22", "09:05:00"));
  assert.equal(calls.length, 5, "the next trading day it runs again");
  awake.stop();
  assert.deepEqual(clock.pending(), []);
});

test("keep-awake: a restart pending outside the window does nothing, and stop() clears it", async () => {
  const clock = fakeClock(at("2026-12-21", "15:34:30"));
  const { spawn, calls } = fakeSpawn(clock);
  const awake = createKeepAwake({ spawn, now: clock.now, timers: clock.timers, pid: 1, log: () => {} });
  awake.start();
  calls[0].child.emit("exit", 1, null);
  await settle();
  clock.advance(at("2026-12-21", "15:36:00"));
  assert.equal(calls.length, 1, "the restart falls after 15:35:00: none");

  const c2 = fakeClock(at("2026-12-21", "10:00:00"));
  const s2 = fakeSpawn(c2);
  const b = createKeepAwake({ spawn: s2.spawn, now: c2.now, timers: c2.timers, pid: 1, log: () => {} });
  b.start();
  s2.calls[0].child.emit("exit", 1, null);
  await settle();
  b.stop();
  assert.deepEqual(c2.pending(), [], "stop() clears the restart timer");
  c2.advance(at("2026-12-21", "10:05:00"));
  assert.equal(s2.calls.length, 1);
});

test("keep-awake: a spawn that fails is logged and never throws", async () => {
  const clock = fakeClock(at("2026-12-21", "10:00:00"));
  const logs = [];
  let tries = 0;
  const throwing = () => { tries += 1; throw new Error("no such file"); };
  const a = createKeepAwake({ spawn: throwing, now: clock.now, timers: clock.timers, pid: 1, log: (m) => logs.push(m) });
  assert.doesNotThrow(() => a.start());
  assert.equal(tries, 1);
  assert.equal(a.running(), false);
  assert.equal(logs.length, 1);
  clock.advance(at("2026-12-21", "15:00:00"));
  assert.equal(tries, 1, "no retry that day");
  a.stop();

  // The child's own "error" event (ENOENT comes this way).
  const clock2 = fakeClock(at("2026-12-21", "10:00:00"));
  const s = fakeSpawn(clock2);
  const logs2 = [];
  const b = createKeepAwake({ spawn: s.spawn, now: clock2.now, timers: clock2.timers, pid: 1, log: (m) => logs2.push(m) });
  b.start();
  s.calls[0].child.emit("error", Object.assign(new Error("spawn caffeinate ENOENT"), { code: "ENOENT" }));
  s.calls[0].child.emit("exit", null, null);
  await settle();
  assert.equal(b.running(), false);
  assert.equal(logs2.length, 1, "told once, error and exit together");
  b.stop();
});

test("keep-awake: past the calendar's end nothing runs", () => {
  const clock = fakeClock(at(PAST_CALENDAR, "10:00:00"));
  const { spawn, calls } = fakeSpawn(clock);
  const logs = [];
  const awake = createKeepAwake({ spawn, now: clock.now, timers: clock.timers, pid: 1, log: (m) => logs.push(m) });
  awake.start();
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
  awake.stop();
});

const NO_POOLS = { up: async () => { throw new Error("no pool in tests"); }, market: async () => { throw new Error("no pool in tests"); } };
const listen = (server) => new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const close = (server) => new Promise((resolve) => server.close(resolve));

test("it is off unless LUNHUI_KEEP_AWAKE=on", async () => {
  assert.equal(liveServerOptions({}).keepAwake, false, "off by default");
  assert.equal(liveServerOptions({ LUNHUI_KEEP_AWAKE: "off" }).keepAwake, false);
  assert.equal(liveServerOptions({ LUNHUI_KEEP_AWAKE: "1" }).keepAwake, false);
  assert.equal(liveServerOptions({ LUNHUI_KEEP_AWAKE: "on" }).keepAwake, true);

  // The server starts it when it listens and stops it when it closes; without the option, never.
  const calls = [];
  const stub = { start: () => calls.push("start"), stop: () => calls.push("stop") };
  const on = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, keepAwake: true, keepAwakeService: stub });
  await listen(on);
  assert.deepEqual(calls, ["start"]);
  await close(on);
  assert.deepEqual(calls, ["start", "stop"]);

  // A start that throws is logged, never fatal.
  const errors = [];
  const original = console.error;
  console.error = (m) => errors.push(String(m));
  try {
    const throwing = { start: () => { throw new Error("boom"); }, stop: () => calls.push("stop2") };
    const bad = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, keepAwake: true, keepAwakeService: throwing });
    await listen(bad);
    assert.equal(bad.listening, true);
    await close(bad);
  } finally {
    console.error = original;
  }
  assert.ok(errors.some((m) => /防睡没起来：boom/.test(m)), "the throw is logged");
  calls.splice(calls.indexOf("stop2"), 1);

  const off = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, keepAwakeService: stub });
  await listen(off);
  await close(off);
  assert.deepEqual(calls, ["start", "stop"], "off: never started");
});

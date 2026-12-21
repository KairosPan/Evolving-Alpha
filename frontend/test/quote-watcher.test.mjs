import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTape } from "../quote-tape.mjs";
import { createStore } from "../workbench-store.mjs";
import { ACCOUNT_FILE, orderId } from "../paper-ledger.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { WATCH_MAX, cadenceAt, createQuoteWatcher, nextTickAt, tapeListOf } from "../quote-watcher.mjs";
import { book, instant, quoteLine } from "./fixtures/paper-books.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const TODAY = "2026-12-21"; // a Monday
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const at = (clock, date = TODAY) => instant(`${date} ${clock}`);
const bjClock = (when) => new Date(when.getTime() + 8 * 3_600_000).toISOString().slice(11, 19);
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const codes = (n, from = 0, prefix = "sz000") => Array.from({ length: n }, (_, i) => `${prefix}${String(from + i).padStart(3, "0")}`);

// A paper account as the watcher sees it: the symbols it wants, the looks it is handed.
function stubAccount({ symbols = [], waitingClose = false } = {}) {
  const state = { symbols, waitingClose };
  const calls = { looks: [], rebuilt: [], gaps: [] };
  return {
    state, calls,
    symbols: () => state.symbols.map((symbol) => ({ symbol, why: "holding" })),
    onLook: (look) => calls.looks.push(look),
    rebuildDay: (looks) => calls.rebuilt.push(looks),
    noteGap: (from, to) => calls.gaps.push([from, to]),
    status: () => ({ readable: true, error: null, waitingClose: state.waitingClose }),
  };
}

// A Tencent answer: every symbol asked, quoted `quotedAt` (Beijing clock, or a function of the ask time).
function answering({ quotedAt = (when) => bjClock(when), ms = 0, fail = null } = {}) {
  return (ctx) => async (symbols, options) => {
    ctx.asks.push({ symbols, options, at: ctx.now() });
    const started = ctx.now();
    ctx.advance(typeof ms === "function" ? ms(ctx.asks.length) : ms);
    const failing = typeof fail === "function" ? fail(ctx.asks.length) : fail;
    if (failing) throw new Error(failing);
    const stamp = typeof quotedAt === "function" ? quotedAt(started) : quotedAt;
    const date = new Date(started.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    return symbols.map((symbol) => quoteLine(book({ symbol, at: `${date} ${stamp}`, last: 700, prev: 700 }))).join("\n");
  };
}

function make({ clock = "09:41:00", date = TODAY, account = stubAccount({ symbols: ["sz000796"] }), fetch = answering(), tapeDir, ...rest } = {}) {
  let now = /^\d{2}:\d{2}:\d{2}$/.test(clock) ? at(clock, date) : instant(clock);
  const ctx = {
    asks: [],
    now: () => now,
    advance: (ms) => { now = new Date(now.getTime() + ms); },
    set: (when, day = date) => { now = typeof when === "string" ? at(when, day) : instant(when); },
  };
  const dir = tapeDir ?? join(tempDir("wb-watch-"), "tape");
  const tape = createTape({ dir });
  const pending = [];
  const timers = {
    setTimeout: (fn, ms) => { pending.push({ fn, ms, cleared: false }); return pending.length; },
    clearTimeout: (id) => { if (pending[id - 1]) pending[id - 1].cleared = true; },
  };
  const watcher = createQuoteWatcher({ account, fetchText: fetch(ctx), tape, now: ctx.now, timers, ...rest });
  // Runs the armed timer: the clock moves on by its delay first.
  const fire = async () => {
    const live = pending.filter((t) => !t.cleared && !t.done);
    assert.equal(live.length, 1, "one timer armed");
    const timer = live[0];
    timer.done = true;
    ctx.advance(timer.ms);
    timer.fn();
    await settle();
    return timer.ms;
  };
  const armed = () => pending.filter((t) => !t.cleared && !t.done).map((t) => t.ms);
  // Fires the timers while `going()` holds; a test that would run on for ever fails instead.
  const fireWhile = async (going, max = 2000) => {
    for (let i = 0; going(); i += 1) {
      assert.ok(i < max, "the watch never got there");
      await fire();
    }
  };
  return { watcher, account, ctx, tape, dir, pending, fire, armed, fireWhile };
}

// ---- the cadence and the grid ----

test("the cadence", () => {
  assert.deepEqual(cadenceAt(at("09:15:00")), { stepMs: 3000, staleMs: 20000, from: "09:15:00" });
  assert.deepEqual(cadenceAt(at("09:24:59")), { stepMs: 3000, staleMs: 20000, from: "09:15:00" });
  assert.deepEqual(cadenceAt(at("09:25:00")), { stepMs: 10000, staleMs: null, from: "09:25:00" });
  assert.deepEqual(cadenceAt(at("09:30:00")), { stepMs: 1000, staleMs: 10000, from: "09:30:00" });
  assert.deepEqual(cadenceAt(at("09:31:00")), { stepMs: 3000, staleMs: 10000, from: "09:31:00" });
  assert.equal(cadenceAt(at("11:30:00")), null);
  assert.deepEqual(cadenceAt(at("13:00:00")), { stepMs: 3000, staleMs: 10000, from: "13:00:00" });
  assert.deepEqual(cadenceAt(at("14:57:00")), { stepMs: 3000, staleMs: 20000, from: "14:57:00" });
  assert.equal(cadenceAt(at("15:00:00")), null);
  assert.deepEqual(cadenceAt(at("15:00:10")), { stepMs: null, staleMs: null, from: "15:00:10" });
  assert.equal(cadenceAt(at("15:00:11")), null);
  assert.deepEqual(cadenceAt(at("15:05:00")), { stepMs: null, staleMs: null, from: "15:05:00" });
  assert.equal(cadenceAt(at("15:06:00")), null);
  assert.equal(cadenceAt(at("09:14:59")), null);
  assert.equal(cadenceAt(at("10:00:00", "2026-12-19")), null, "a Saturday");
});

test("the ticks fall on 09:19:45 and 09:30:00", () => {
  const next = (clock, step, date = TODAY) => {
    const when = nextTickAt(at(clock, date), step);
    return `${new Date(when.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)} ${bjClock(when)}`;
  };
  assert.equal(next("09:19:42", 3000), `${TODAY} 09:19:45`);
  assert.equal(next("09:19:42", 6000), `${TODAY} 09:19:45`, "the 6 s backoff still lands on 09:19:45");
  assert.equal(next("09:19:45", 6000), `${TODAY} 09:19:48`);
  assert.equal(next("09:29:55", 10000), `${TODAY} 09:30:00`);
  assert.equal(next("09:30:00", 1000), `${TODAY} 09:30:01`);
  assert.equal(next("11:29:58", 3000), `${TODAY} 13:00:00`);
  assert.equal(next("14:59:59", 3000), `${TODAY} 15:00:10`);
  assert.equal(next("15:00:10", null), `${TODAY} 15:05:00`);
  assert.equal(next("15:05:00", null, "2026-12-18"), "2026-12-21 09:10:00", "Friday's close → Monday's list");
  assert.equal(next("09:10:00", null), `${TODAY} 09:15:00`);
  assert.equal(next("08:00:00", null), `${TODAY} 09:10:00`);
  assert.equal(next("12:00:00", null, "2026-12-19"), "2026-12-21 09:10:00", "a Saturday");
});

// ---- backoff, down, staleness ----

test("a failed or slow reply backs off 3 → 6 → 15 s, 1 → 3 → 6 → 15 in the opening minute, and one success comes back", async () => {
  // 1 fails, 2 slow (2.5 s), 3 fails, 4 fine, then the opening minute: 5, 6, 7 fail, 8 fine.
  const fails = new Set([1, 3, 5, 6, 7]);
  const made = make({ fetch: answering({ fail: (n) => (fails.has(n) ? "timeout" : null), ms: (n) => (n === 2 ? 2500 : 100) }) });
  const { watcher, ctx } = made;
  await watcher.tick();
  assert.equal(ctx.asks[0].options.timeoutMs, 2500);
  assert.equal(watcher.status().stepMs, 6000);
  assert.equal(watcher.status().state, "slow");
  assert.equal(watcher.status().text, "盯盘变慢了");
  ctx.set("09:41:06");
  await watcher.tick();
  assert.equal(made.account.calls.looks.at(-1).ok, true, "a slow reply is still used");
  assert.equal(watcher.status().stepMs, 15000);
  ctx.set("09:41:21");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 15000, "15 s is the slowest");
  ctx.set("09:41:36");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 3000);
  assert.equal(watcher.status().state, "watching");
  assert.equal(watcher.status().text, "盯盘中");

  ctx.set("09:30:00");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 3000);
  ctx.set("09:30:03");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 6000);
  ctx.set("09:30:09");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 15000);
  ctx.set("09:30:24");
  await watcher.tick();
  assert.equal(watcher.status().stepMs, 1000);

  // In the 10 s stretch a request may wait 5 s.
  ctx.set("09:26:00");
  await watcher.tick();
  assert.equal(ctx.asks.at(-1).options.timeoutMs, 5000);
});

test("the timer follows the backed-off step on the grid", async () => {
  const made = make({ clock: "09:41:00", fetch: answering({ fail: (n) => (n <= 2 ? "timeout" : null) }) });
  made.watcher.start();
  await settle();
  assert.deepEqual(made.armed(), [6000]);
  assert.equal(await made.fire(), 6000);
  assert.equal(bjClock(made.ctx.now()), "09:41:06");
  assert.deepEqual(made.armed(), [9000], "the 15 s grid from 09:31:00: 09:41:15");
  await made.fire();
  assert.equal(bjClock(made.ctx.now()), "09:41:15");
  assert.deepEqual(made.armed(), [3000], "one success brings the step back");
  made.watcher.stop();
  assert.deepEqual(made.armed(), []);
});

test("three bad looks in a row: 盯盘断了，从 09:41:03 起", async () => {
  // 09:41:03 fails, 09:41:09 is stale, 09:41:24 fails.
  const made = make({
    clock: "09:41:03",
    fetch: answering({ fail: (n) => (n === 2 ? null : "timeout"), quotedAt: "09:40:00" }),
  });
  const { watcher, ctx } = made;
  await watcher.tick();
  ctx.set("09:41:09");
  await watcher.tick();
  assert.equal(made.account.calls.looks.at(-1).stale, true);
  assert.notEqual(watcher.status().state, "down");
  ctx.set("09:41:24");
  await watcher.tick();
  const status = watcher.status();
  assert.equal(status.state, "down");
  assert.equal(status.text, "盯盘断了，从 09:41:03 起");
  assert.equal(status.since, at("09:41:03").toISOString());
});

test("a look is stale when its newest quote is over 10 s old (20 s in the auctions); 09:25–09:30 and after 15:00 are not judged", async () => {
  const cases = [
    ["09:41:00", "09:40:49", true],
    ["09:41:00", "09:40:50", false],
    ["09:20:00", "09:19:39", true],
    ["09:20:00", "09:19:40", false],
    ["14:58:00", "14:57:39", true],
    ["09:27:00", "09:25:00", false],
    ["15:00:10", "14:59:59", false],
  ];
  for (const [clock, quoted, stale] of cases) {
    const made = make({ clock, fetch: answering({ quotedAt: quoted }) });
    await made.watcher.tick();
    const look = made.account.calls.looks.at(-1);
    assert.equal(look.ok, true);
    assert.equal(look.stale, stale, `${clock} quoted ${quoted}`);
  }
  // The age counts to when the answer came back.
  const slow = make({ clock: "09:41:00", fetch: answering({ quotedAt: "09:40:52", ms: 2500 }) });
  await slow.watcher.tick();
  assert.equal(slow.account.calls.looks.at(-1).stale, true);
});

test("a look hands the account parsed books, keyed by symbol", async () => {
  const made = make({ clock: "10:00:00" });
  await made.watcher.tick();
  const look = made.account.calls.looks[0];
  assert.equal(look.at.toISOString(), at("10:00:00").toISOString());
  assert.equal(look.fetched instanceof Date, true);
  assert.equal(look.ok, true);
  assert.equal(look.stale, false);
  assert.ok(look.books instanceof Map);
  const b = look.books.get("sz000796");
  assert.equal(b.last, 700);
  assert.equal(b.quotedMs, at("10:00:00").getTime());
});

// ---- what is asked ----

test("at most 40 codes in one request: orders, then holdings, then the tape list", async () => {
  const account = stubAccount({ symbols: [...codes(5, 0, "sh600"), ...codes(30, 100)] });
  const made = make({ clock: "10:00:00", account, recordOnly: true, previousUp: () => codes(30, 500).map((symbol, i) => ({ symbol, streak: 30 - i })) });
  await made.watcher.tick();
  const asked = made.ctx.asks[0].symbols;
  assert.equal(asked.length, WATCH_MAX);
  assert.deepEqual(asked, [...codes(5, 0, "sh600"), ...codes(30, 100), ...codes(5, 500)]);
  assert.equal(made.watcher.status().tapeSymbols.length, 30, "the list itself keeps them all");
});

test("nothing to watch: no request, yet the account still gets its ticks and its 15:05 settle", async () => {
  const made = make({ clock: "10:00:00", account: stubAccount({ symbols: [] }) });
  await made.watcher.tick();
  made.ctx.set("15:05:00");
  await made.watcher.tick();
  assert.equal(made.ctx.asks.length, 0);
  const looks = made.account.calls.looks;
  assert.equal(looks.length, 2);
  for (const look of looks) {
    assert.equal(look.fetched, false);
    assert.equal(look.ok, false);
    assert.equal(look.books.size, 0);
  }
  assert.equal(bjClock(looks[1].at), "15:05:00");
  assert.equal(made.tape.read(TODAY).lines.length, 0, "no request, no tape line");
  assert.equal(made.watcher.status().state, "idle");
});

test("while the account waits for the closes it looks every 15 s until 15:30, then stops", async () => {
  const account = stubAccount({ symbols: ["sz000796"], waitingClose: true });
  const made = make({ clock: "15:00:10", account });
  made.watcher.start();
  await settle();
  while (bjClock(made.ctx.now()) < "15:30:00") await made.fire();
  const clocks = account.calls.looks.map((look) => bjClock(look.at));
  assert.deepEqual(clocks.slice(0, 3), ["15:00:10", "15:00:25", "15:00:40"]);
  assert.ok(clocks.includes("15:05:00"));
  assert.deepEqual(clocks.slice(-2), ["15:29:55", "15:30:00"]);
  assert.equal(clocks.length, 122);
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl.gz`)), true, "closed after the last look");
  // Then nothing more today: the timer sleeps a minute at a time.
  assert.deepEqual(made.armed(), [60000]);
  await made.fire();
  assert.equal(account.calls.looks.length, 122);
  made.watcher.stop();
});

test("once the closes are in, 15:05 is the day's last look", async () => {
  const account = stubAccount({ symbols: ["sz000796"], waitingClose: false });
  const made = make({ clock: "15:00:10", account });
  made.watcher.start();
  await settle();
  assert.deepEqual(made.armed(), [60_000], "it sleeps a minute at most");
  while (bjClock(made.ctx.now()) < "15:05:00") await made.fire();
  assert.deepEqual(account.calls.looks.map((look) => bjClock(look.at)), ["15:00:10", "15:05:00"]);
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl.gz`)), true);
  made.watcher.stop();
});

test("a tick while a request is out is skipped", async () => {
  let release;
  const ctx = { asks: [] };
  const fetch = () => async (symbols) => {
    ctx.asks.push(symbols);
    await new Promise((resolve) => { release = resolve; });
    return quoteLine(book({ symbol: "sz000796", at: `${TODAY} 09:30:00` }));
  };
  const made = make({ clock: "09:30:00", fetch });
  const first = made.watcher.tick();
  await settle();
  made.ctx.set("09:30:01");
  assert.deepEqual(await made.watcher.tick(), { skipped: true });
  assert.equal(ctx.asks.length, 1);
  release();
  await first;
  assert.equal(made.account.calls.looks.length, 1);
  made.ctx.set("09:30:02");
  const third = made.watcher.tick();
  await settle();
  assert.equal(ctx.asks.length, 2, "the next tick asks again");
  release();
  await third;
});

// ---- the tape ----

test("every look and every failure goes on the day's tape; after the 15:05 settle the day is gzipped and old tapes pruned", async () => {
  const made = make({ clock: "14:59:57", fetch: answering({ fail: (n) => (n === 2 ? "HTTP 502" : null) }) });
  made.tape.append("2026-11-20", { v: 1, at: "2026-11-20T02:00:00.000Z", ms: 1, symbols: [], text: "" });
  made.tape.append("2026-11-21", { v: 1, at: "2026-11-21T02:00:00.000Z", ms: 1, symbols: [], text: "" });
  await made.watcher.tick();
  made.ctx.set("15:00:10");
  await made.watcher.tick();
  let { lines } = made.tape.read(TODAY);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].symbols, ["sz000796"]);
  assert.match(lines[0].text, /^v_sz000796="/);
  assert.equal(lines[0].at, at("14:59:57").toISOString());
  assert.equal(lines[1].error, "HTTP 502");
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl`)), true, "not closed before the settle");
  made.ctx.set("15:05:00");
  await made.watcher.tick();
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl`)), false);
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl.gz`)), true);
  ({ lines } = made.tape.read(TODAY));
  assert.equal(lines.length, 3);
  assert.equal(existsSync(join(made.dir, "2026-11-20.jsonl")), false, "over 30 days old");
  assert.equal(existsSync(join(made.dir, "2026-11-21.jsonl")), true);
});

test("a restart past the close finds the day closed and looks no more", async () => {
  const made = make({ clock: "15:05:00" });
  await made.watcher.tick();
  assert.equal(existsSync(join(made.dir, `${TODAY}.jsonl.gz`)), true);
  const again = make({ clock: "15:10:00", tapeDir: made.dir, account: stubAccount({ symbols: ["sz000796"], waitingClose: true }) });
  assert.equal((await again.watcher.tick()).looked, false, "the closed tape says the day is done");
  again.ctx.set("15:10:15");
  assert.equal((await again.watcher.tick()).looked, false);
  assert.equal(again.ctx.asks.length, 0, "no request");
  assert.equal(again.account.calls.rebuilt.length, 1, "the day's states are still rebuilt");
});

test("a day with no tape: the looks are handed over, nothing is logged, 15:05 is handled", async () => {
  const logs = [];
  const made = make({ clock: "14:59:57", tape: null, log: (m) => logs.push(m) });
  made.watcher.start();
  await settle();
  while (bjClock(made.ctx.now()) < "15:05:00") await made.fire();
  assert.deepEqual(made.account.calls.looks.map((look) => [bjClock(look.at), look.ok]), [["14:59:57", true], ["15:00:10", true], ["15:05:00", true]]);
  assert.deepEqual(logs, []);
  assert.deepEqual(made.armed(), [60_000], "the day is done");
  made.watcher.stop();
});

test("stopped and started while a request is out, one loop runs on", async () => {
  let release;
  const fetch = (ctx) => async (symbols) => {
    ctx.asks.push({ symbols, at: ctx.now() });
    await new Promise((resolve) => { release = resolve; });
    return quoteLine(book({ symbol: "sz000796", at: `${TODAY} ${bjClock(ctx.now())}` }));
  };
  const made = make({ clock: "10:00:00", fetch });
  made.watcher.start();
  await settle();
  made.watcher.stop();
  made.watcher.start(); // its first tick is skipped: the request is still out
  await settle();
  release();
  await settle();
  assert.equal(made.armed().length, 1, "one timer, not two");
  made.watcher.stop();
});

// ---- gaps ----

test("a gap of over 60 s inside the session, or a start in it, is noted from–to", async () => {
  const made = make({ clock: "10:30:00" });
  const { watcher, ctx, account } = made;
  await watcher.tick();
  assert.deepEqual(account.calls.gaps, [[at("09:15:00").toISOString(), at("10:30:00").toISOString()]]);
  ctx.set("10:30:50");
  await watcher.tick();
  assert.equal(account.calls.gaps.length, 1, "50 s is no gap");
  ctx.set("10:32:00");
  await watcher.tick();
  assert.deepEqual(account.calls.gaps[1], [at("10:30:50").toISOString(), at("10:32:00").toISOString()]);
  ctx.set("11:29:57");
  await watcher.tick();
  ctx.set("13:00:00");
  await watcher.tick();
  assert.equal(account.calls.gaps.length, 3, "the lunch break is no gap");
  assert.deepEqual(account.calls.gaps[2], [at("10:32:00").toISOString(), at("11:29:57").toISOString()]);
  assert.deepEqual(watcher.status().gaps.map((g) => [bjClock(new Date(g.from)), bjClock(new Date(g.to))]), [
    ["09:15:00", "10:30:00"], ["10:30:50", "10:32:00"], ["10:32:00", "11:29:57"],
  ]);
});

test("nothing watched before is no gap", async () => {
  const account = stubAccount({ symbols: [] });
  const made = make({ clock: "10:30:00", account });
  await made.watcher.tick();
  made.ctx.set("10:35:00");
  account.state.symbols = ["sz000796"];
  await made.watcher.tick();
  assert.deepEqual(account.calls.gaps, [], "nothing to ask at the start, nothing asked before the jump");
  made.ctx.set("10:37:00");
  await made.watcher.tick();
  assert.deepEqual(account.calls.gaps, [[at("10:35:00").toISOString(), at("10:37:00").toISOString()]]);
});

// ---- the tape list ----

test("the tape list: yesterday's limit-ups by streak then the cores, 30 before the open, filled to 40 at the key looks, nothing dropped", async () => {
  const up = [{ symbol: "sz000001", streak: 1 }, { symbol: "sz000003", streak: 3 }, { symbol: "sh600002", streak: 2 }, { symbol: "sz000005", streak: 1 }];
  assert.deepEqual(tapeListOf({ previousUp: up, cores: ["sz300750", "sh600002", "bad"] }), ["sz000003", "sh600002", "sz000001", "sz000005", "sz300750"]);
  const many = codes(50).map((symbol) => ({ symbol, streak: 1 }));
  assert.equal(tapeListOf({ previousUp: many, cores: [] }).length, 30);

  const asked = [];
  const made = make({
    clock: "09:10:00", account: stubAccount({ symbols: [] }), recordOnly: true,
    previousUp: (date) => { asked.push(date); return many; }, cores: () => ["sz300750"],
  });
  await made.watcher.tick();
  assert.deepEqual(asked, [TODAY]);
  assert.equal(made.ctx.asks.length, 0, "09:10 builds the list and asks nothing");
  assert.deepEqual(made.watcher.status().tapeSymbols, codes(30));
  made.ctx.set("10:00:30");
  const added = made.watcher.addToTape(["sz000001", ...codes(15, 900)]);
  assert.deepEqual(added, codes(10, 900));
  assert.deepEqual(made.watcher.status().tapeSymbols, [...codes(30), ...codes(10, 900)]);
  made.ctx.set("10:00:33");
  await made.watcher.tick();
  assert.deepEqual(made.ctx.asks[0].symbols, [...codes(30), ...codes(10, 900)]);
  assert.equal(made.watcher.status().recordOnly, true);
});

test("a list source that failed is asked again at most once a minute until it answers, logged once, and the list is only added to", async () => {
  let upFails = true;
  let asked = 0;
  const logged = [];
  const made = make({
    clock: "09:10:00", account: stubAccount({ symbols: [] }), recordOnly: true, log: (line) => logged.push(line),
    previousUp: () => { asked += 1; if (upFails) throw new Error("no file"); return [{ symbol: "sz000001", streak: 2 }]; },
    cores: () => ["sz300750"],
  });
  await made.watcher.tick();
  assert.deepEqual(made.watcher.status().tapeSymbols, ["sz300750"]);
  for (const clock of ["09:10:30", "09:10:59", "09:11:00", "09:11:30", "09:12:00", "09:15:00"]) {
    made.ctx.set(clock);
    await made.watcher.tick();
  }
  assert.equal(asked, 4, "09:10:00, 09:11:00, 09:12:00, 09:15:00");
  assert.equal(logged.length, 1, "one line for the source today, not one a tick");
  assert.match(logged[0], /上一个交易日的涨停股/);
  assert.deepEqual(made.watcher.status().tapeSymbols, ["sz300750"]);
  upFails = false;
  made.ctx.set("09:15:03");
  await made.watcher.tick();
  assert.equal(asked, 4, "not again within the minute");
  made.ctx.set("09:16:00");
  await made.watcher.tick();
  assert.deepEqual(made.watcher.status().tapeSymbols, ["sz300750", "sz000001"]);
  upFails = true;
  made.ctx.set("09:17:06");
  await made.watcher.tick();
  assert.equal(asked, 5, "asked no more once it answered");
  assert.deepEqual(made.watcher.status().tapeSymbols, ["sz300750", "sz000001"]);
});

test("recordOnly off: no tape list", async () => {
  const made = make({ clock: "10:00:00", previousUp: () => [{ symbol: "sz000001", streak: 2 }], cores: () => ["sz300750"] });
  await made.watcher.tick();
  assert.deepEqual(made.watcher.addToTape(["sz000002"]), []);
  assert.deepEqual(made.watcher.status().tapeSymbols, []);
  assert.equal(made.watcher.status().recordOnly, false);
  assert.deepEqual(made.ctx.asks[0].symbols, ["sz000796"]);
});

test("first started at 09:14:59, the list is built before the 09:15:00 look", async () => {
  const made = make({ clock: "09:14:59", account: stubAccount({ symbols: [] }), recordOnly: true, previousUp: () => [{ symbol: "sz000001", streak: 2 }] });
  made.watcher.start();
  await settle();
  assert.deepEqual(made.watcher.status().tapeSymbols, ["sz000001"]);
  assert.deepEqual(made.armed(), [1000]);
  await made.fire();
  assert.deepEqual(made.ctx.asks.map((a) => [bjClock(a.at), a.symbols]), [["09:15:00", ["sz000001"]]]);
  made.watcher.stop();
});

test("a restart rebuilds the day's states and the tape list from today's tape", async () => {
  const first = make({ clock: "09:40:00", recordOnly: true, previousUp: () => [{ symbol: "sz000001", streak: 2 }] });
  await first.watcher.tick();
  first.ctx.set("09:40:03");
  first.watcher.addToTape(["sh600010"]);
  await first.watcher.tick();
  first.ctx.set("09:40:06");
  await first.watcher.tick();
  const again = make({ clock: "09:40:30", tapeDir: first.dir, recordOnly: true, previousUp: () => { throw new Error("not asked again"); } });
  await again.watcher.tick();
  const rebuilt = again.account.calls.rebuilt;
  assert.equal(rebuilt.length, 1);
  assert.deepEqual(rebuilt[0].map((look) => bjClock(look.at)), ["09:40:00", "09:40:03", "09:40:06"]);
  assert.ok(rebuilt[0].every((look) => look.ok && !look.stale && look.books instanceof Map));
  assert.equal(rebuilt[0][2].books.get("sh600010").last, 700);
  assert.deepEqual(again.watcher.status().tapeSymbols, ["sz000796", "sz000001", "sh600010"]);
  assert.deepEqual(again.account.calls.gaps, [], "24 s down is no gap");
  assert.equal(again.account.calls.looks.length, 1);
});

// ---- the calendar and the clock ----

test("the watcher wakes for Monday's auction on Sunday evening in New York", async () => {
  const made = make({ clock: "2026-12-20T20:14:59-05:00", account: stubAccount({ symbols: ["sz000796"] }) });
  made.watcher.start();
  await settle();
  assert.equal(made.ctx.asks.length, 0);
  assert.deepEqual(made.armed(), [1000]);
  await made.fire();
  assert.equal(made.ctx.asks.length, 1);
  assert.equal(made.ctx.asks[0].at.toISOString(), "2026-12-21T01:15:00.000Z");
  assert.equal(existsSync(join(made.dir, "2026-12-21.jsonl")), true, "the tape is named by Beijing's date");
  made.watcher.stop();
});

test("past the calendar it does not look and says why", async () => {
  const made = make({ clock: "10:00:00", date: PAST_CALENDAR });
  made.watcher.start();
  await settle();
  assert.equal(made.ctx.asks.length, 0);
  assert.equal(made.account.calls.looks.length, 0);
  const status = made.watcher.status();
  assert.equal(status.state, "no-calendar");
  assert.equal(status.text, "交易日历缺失，盯盘停了");
  made.watcher.stop();
});

// ---- with the real account ----

test("the paper account takes the watcher's looks", async () => {
  const store = createStore({ dir: join(tempDir("wb-watch-acct-"), "data") });
  const date = "2026-12-18";
  const origin = `buy.p-20261218.e-sz000796`;
  const id = orderId(date, origin, 1);
  const iso = (clock) => `${date}T${clock}+08:00`;
  for (const record of [
    { v: 1, kind: "open", id: "open", at: iso("09:00:00"), date, capitalCents: 10_000_000, by: "system", opId: null },
    {
      v: 1, kind: "order", id, at: iso("10:00:00"), date, side: "buy", symbol: "sz000796", name: "凯撒旅业", priceCents: 700, qty: 1000,
      venue: "continuous", releaseAt: null, until: null, checkAt: null, reprice: false, how: "打板", by: "plan", origin, plan: null, params: null, quotedMs: 0, look: null,
    },
    { v: 1, kind: "fill", id: `${id}:f1`, at: iso("10:01:00"), date, orderId: id, priceCents: 700, qty: 1000, feesCents: { commission: 500, transfer: 7, stamp: 0 }, how: "吃卖盘", quotedMs: 0, look: null },
  ]) store.appendLine(ACCOUNT_FILE, record);
  const clock = at("10:00:00");
  const account = createPaperAccount({ store, now: () => clock });
  account.start();
  const tape = createTape({ dir: join(tempDir("wb-watch-"), "tape") });
  const watcher = createQuoteWatcher({
    account, tape, now: () => clock, timers: { setTimeout: () => 0, clearTimeout: () => {} },
    fetchText: async (symbols) => symbols.map((symbol) => quoteLine(book({ symbol, at: `${TODAY} ${bjClock(clock)}`, last: 710, prev: 700 }))).join("\n"),
  });
  await watcher.tick();
  assert.deepEqual(watcher.status().symbols, ["sz000796"]);
  assert.equal(account.view().asOf, at("10:00:00").toISOString());
});

// ---- Final review ----

test("09:30:00–09:30:10 and 13:00:00–13:00:10 with the newest quote from the auction or the morning close: not stale, not down", async () => {
  const cases = [
    ["09:30:00", "09:25:03", false],
    ["09:30:01", "09:25:03", false],
    ["09:30:10", "09:25:03", false],
    ["09:30:11", "09:25:03", true],
    ["09:30:00", "09:24:30", true], // the auction's feed stopped before 09:25: stale
    ["13:00:00", "11:30:02", false],
    ["13:00:09", "11:29:58", false],
    ["13:00:00", "11:20:00", true],
    ["13:00:11", "11:30:02", true],
  ];
  for (const [clock, quoted, stale] of cases) {
    const made = make({ clock, fetch: answering({ quotedAt: quoted }) });
    await made.watcher.tick();
    assert.equal(made.account.calls.looks.at(-1).stale, stale, `${clock} quoted ${quoted}`);
  }
  // The opening second by second: the first looks show 09:25, then the market prints.
  const made = make({ clock: "09:30:00", fetch: answering({ quotedAt: (when) => (bjClock(when) < "09:30:03" ? "09:25:03" : bjClock(when)) }) });
  for (const clock of ["09:30:00", "09:30:01", "09:30:02", "09:30:03"]) {
    made.ctx.set(clock);
    await made.watcher.tick();
  }
  assert.deepEqual(made.account.calls.looks.map((l) => l.stale), [false, false, false, false]);
  assert.equal(made.watcher.status().state, "watching");
});

test("four failed requests in a row (refused, or answered with nothing readable) stop the asking for 10 minutes, said once; then the normal cadence; a one-shot inside the pause is skipped", async () => {
  const logged = [];
  let failing = true;
  const made = make({ clock: "10:00:00", log: (line) => logged.push(line), fetch: (ctx) => async (symbols, options) => {
    ctx.asks.push({ symbols, options, at: ctx.now() });
    if (failing && ctx.asks.length === 2) return "<html>请求被拦截</html>"; // a refusal page: nothing in it can be read
    if (ctx.asks.length === 4) ctx.advance(1000); // the fourth answer takes a second: the pause ends off the 15 s grid
    if (failing) throw Object.assign(new Error("HTTP 501"), { code: "HTTP_501" });
    return symbols.map((symbol) => quoteLine(book({ symbol, at: `${TODAY} ${bjClock(ctx.now())}`, last: 700, prev: 700 }))).join("\n");
  } });
  made.watcher.start();
  await settle();
  while (made.ctx.asks.length < 4) await made.fire();
  assert.deepEqual(made.ctx.asks.map((a) => bjClock(a.at)), ["10:00:00", "10:00:06", "10:00:15", "10:00:30"]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /连着 4 次.*HTTP_501.*停 10 分钟.*10:10:31 再问/);
  const status = made.watcher.status();
  assert.equal(status.state, "down");
  assert.equal(status.pausedUntil, at("10:10:31").toISOString());
  assert.match(status.text, /盯盘断了，从 10:00:00 起；腾讯连着不回，10:10:31 再问/);
  // Asleep through the pause (in one-minute naps): nothing asked, nothing more logged; then the 3 s grid again.
  failing = false;
  while (made.ctx.asks.length === 4) await made.fire();
  assert.equal(bjClock(made.ctx.asks[4].at), "10:10:33", "the 3 s grid from 09:31:00, not the backed-off 15 s");
  assert.equal(made.watcher.status().state, "watching");
  assert.deepEqual(made.armed(), [3000], "back on the normal step");
  assert.equal(logged.length, 1);
  made.watcher.stop();

  // 15:05:00 inside a pause is skipped: no request and no look for the account until the pause ends.
  const late = make({ clock: "14:59:48", fetch: answering({ fail: "timeout" }) });
  late.watcher.start();
  await settle();
  while (late.ctx.asks.length < 4) await late.fire();
  assert.deepEqual(late.ctx.asks.map((a) => bjClock(a.at)), ["14:59:48", "14:59:54", "15:00:10", "15:00:25"]);
  const lookCount = late.account.calls.looks.length;
  while (late.ctx.asks.length === 4) await late.fire();
  assert.equal(bjClock(late.ctx.asks[4].at), "15:10:25", "15:05:00 skipped; the 15 s retries go on from the pause's end");
  assert.equal(late.account.calls.looks.length, lookCount + 1);
  late.watcher.stop();
});

// ---- A pause over the close ----

// The paper account holding 1,000 凯撒旅业 bought on Friday 12-18, in a fresh data directory.
function heldAccount(clock) {
  const store = createStore({ dir: join(tempDir("wb-watch-acct-"), "data") });
  const date = "2026-12-18";
  const origin = "buy.p-20261218.e-sz000796";
  const id = orderId(date, origin, 1);
  const iso = (c) => `${date}T${c}+08:00`;
  for (const record of [
    { v: 1, kind: "open", id: "open", at: iso("09:00:00"), date, capitalCents: 10_000_000, by: "system", opId: null },
    {
      v: 1, kind: "order", id, at: iso("10:00:00"), date, side: "buy", symbol: "sz000796", name: "凯撒旅业", priceCents: 700, qty: 1000,
      venue: "continuous", releaseAt: null, until: null, checkAt: null, reprice: false, how: "打板", by: "plan", origin, plan: null, params: null, quotedMs: 0, look: null,
    },
    { v: 1, kind: "fill", id: `${id}:f1`, at: iso("10:01:00"), date, orderId: id, priceCents: 700, qty: 1000, feesCents: { commission: 500, transfer: 7, stamp: 0 }, how: "吃卖盘", quotedMs: 0, look: null },
    {
      v: 1, kind: "settle", id: `${date}:settle`, at: iso("15:05:00"), date, closesCents: { sz000796: 700 }, cashCents: 9_299_493,
      valueCents: 700_000, equityCents: 9_999_493, peakCents: 10_000_000, owed: [], notes: [],
    },
  ]) store.appendLine(ACCOUNT_FILE, record);
  const account = createPaperAccount({ store, now: clock });
  assert.equal(account.start().readable, true);
  return { account, store };
}

test("a pause from 14:58 to 15:08:30 ends with a look at its end, and the account settles the day then", async () => {
  // Four failed requests from 14:58:00; Tencent answers again after the pause, the closes stamped 15:00:00.
  let clockRef = null;
  const fetch = (ctx) => {
    clockRef = ctx.now;
    return answering({ fail: (n) => (n <= 4 ? "timeout" : null), quotedAt: (when) => (bjClock(when) >= "15:00:00" ? "15:00:00" : bjClock(when)) })(ctx);
  };
  // The account reads the watcher's clock once the watcher exists; 14:58 before that.
  const { account, store } = heldAccount(() => (clockRef ? clockRef() : at("14:58:00")));
  const made = make({ clock: "14:58:00", account, fetch });
  made.watcher.start();
  await settle();
  await made.fireWhile(() => made.ctx.asks.length < 4);
  assert.deepEqual(made.ctx.asks.map((a) => bjClock(a.at)), ["14:58:00", "14:58:06", "14:58:15", "14:58:30"]);
  await made.fireWhile(() => made.ctx.asks.length === 4);
  assert.equal(made.ctx.asks[4].at.toISOString(), at("15:08:30").toISOString(), "the pause's end, not tomorrow");
  const { records } = store.readLines(ACCOUNT_FILE);
  const settled = records.find((r) => r.id === `${TODAY}:settle`);
  assert.ok(settled, "today is settled");
  assert.equal(settled.at, at("15:08:30").toISOString());
  assert.deepEqual(settled.closesCents, { sz000796: 700 });
  assert.ok(!records.some((r) => /没在跑/.test(r.text ?? "")), "no false 收盘后服务没在跑");
  assert.equal(account.status().waitingClose, false);
  assert.equal(made.tape.isClosed(TODAY), true, "the tape is closed today");
  assert.deepEqual(made.armed(), [60_000], "then nothing more today");
  made.watcher.stop();
});

test("a pause from 14:58 to 15:08:30 with the closes still missing: a look at its end, then the 15 s retries", async () => {
  const account = stubAccount({ symbols: ["sz000796"], waitingClose: true });
  const made = make({ clock: "14:58:00", account, fetch: answering({ fail: (n) => (n <= 4 ? "timeout" : null) }) });
  made.watcher.start();
  await settle();
  await made.fireWhile(() => made.ctx.asks.length < 4);
  const before = account.calls.looks.length;
  await made.fireWhile(() => made.ctx.asks.length === 4);
  account.state.waitingClose = false; // the account has its closes from that look and settles at the next
  await made.fire();
  assert.deepEqual(account.calls.looks.slice(before).map((l) => [bjClock(l.at), l.ok]), [["15:08:30", true], ["15:08:40", true]]);
  assert.equal(made.tape.isClosed(TODAY), true);
  made.watcher.stop();
});

test("a pause that ends at 15:39:40, past 15:30: one empty look at its end and the tape closed", async () => {
  // Started at 15:29:00 with the closes missing: 15:29:00, 15:29:10, 15:29:25, 15:29:40 all fail.
  const account = stubAccount({ symbols: ["sz000796"], waitingClose: true });
  const made = make({ clock: "15:29:00", account, fetch: answering({ fail: "timeout" }) });
  made.watcher.start();
  await settle();
  await made.fireWhile(() => made.ctx.asks.length < 4);
  assert.deepEqual(made.ctx.asks.map((a) => bjClock(a.at)), ["15:29:00", "15:29:10", "15:29:25", "15:29:40"]);
  assert.deepEqual(made.armed(), [60_000]);
  const before = account.calls.looks.length;
  await made.fireWhile(() => bjClock(made.ctx.now()) < "15:39:40");
  const after = account.calls.looks.slice(before);
  assert.equal(after.length, 1);
  assert.equal(after[0].at.toISOString(), at("15:39:40").toISOString());
  assert.equal(after[0].fetched, false, "no request past 15:30");
  assert.equal(made.ctx.asks.length, 4);
  assert.equal(made.tape.isClosed(TODAY), true);
  await made.fire();
  assert.equal(account.calls.looks.length, before + 1, "nothing more today");
  made.watcher.stop();
});

test("codes Tencent does not know (v_pv_none_match) are an answer: four of them do not pause the watch", async () => {
  const logged = [];
  const made = make({
    clock: "10:00:00", log: (line) => logged.push(line),
    fetch: (ctx) => async (symbols) => {
      ctx.asks.push({ symbols, at: ctx.now() });
      return symbols.map(() => 'v_pv_none_match="1";').join("\n");
    },
  });
  for (const clock of ["10:00:00", "10:00:03", "10:00:06", "10:00:09", "10:00:12"]) {
    made.ctx.set(clock);
    await made.watcher.tick();
  }
  assert.equal(made.ctx.asks.length, 5, "asked every time");
  assert.equal(made.watcher.status().pausedUntil, null);
  assert.equal(made.watcher.status().stepMs, 3000, "not backed off");
  assert.deepEqual(logged, []);
});

test("failed requests are counted afresh each day", async () => {
  const made = make({ clock: "14:59:51", fetch: answering({ fail: "timeout" }) });
  for (const clock of ["14:59:51", "14:59:54", "14:59:57"]) {
    made.ctx.set(clock);
    await made.watcher.tick();
  }
  assert.equal(made.watcher.status().pausedUntil, null, "three, not four");
  made.ctx.set("09:15:00", "2026-12-22");
  await made.watcher.tick();
  assert.equal(made.watcher.status().pausedUntil, null, "the next morning's first failure is the first of the day");
});

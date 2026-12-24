import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLook, readLooks } from "../look-log.mjs";
import { createMarketLooks } from "../market-looks.mjs";
import { createStore } from "../workbench-store.mjs";

const bj = (date, clock) => new Date(`${date}T${clock}+08:00`);
const POOLS = ["涨停池", "跌停池", "炸板池", "昨日涨停池"];
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };

// A board look as cycle.look() answers it.
const board = ({ date = "2026-12-07", stage = "退潮", complete = true, missing = complete ? [] : ["跌停池"], members = null, brokenMembers = null } = {}) => ({
  snapshot: { date, notes: complete ? [] : ["跌停池这次没取到，用的是 09:58 的。"], limitDown: { count: 3 }, reading: { stage, because: `${stage}的理由。` } },
  complete, missing, members, brokenMembers,
});
const quote = (symbol, open, previousClose = 10) => ({ symbol, open, last: open, previousClose, quality: "current" });

function make({ at = bj("2026-12-07", "10:00:05"), dir, looks = [], cooling = null, ...rest } = {}) {
  let clock = at;
  const store = createStore({ dir: dir ?? join(mkdtempSync(join(tmpdir(), "wb-market-looks-")), "data") });
  const calls = { look: 0, judge: [], up: [], quotes: [] };
  const queue = [...looks];
  const cycle = {
    look: async (options) => { calls.look++; calls.lookOptions = options; const next = queue.length > 1 ? queue.shift() : queue[0]; return typeof next === "function" ? next() : structuredClone(next ?? board()); },
    coolingUntil: () => (typeof cooling === "function" ? cooling() : cooling),
  };
  const market = {
    quotes: async (symbols) => {
      calls.quotes.push(symbols);
      return { quotes: symbols.map((symbol) => quote(symbol, symbol.startsWith("sh000") || symbol.startsWith("sz399") ? 3030 : 10.5, symbol.startsWith("sh000") || symbol.startsWith("sz399") ? 3000 : 10)) };
    },
  };
  const pending = [];
  const timers = { setTimeout: (fn, ms) => { pending.push({ fn, ms }); return pending.length; }, clearTimeout: (id) => { if (pending[id - 1]) pending[id - 1].cleared = true; } };
  const service = createMarketLooks({
    store, cycle, market, timers, now: () => clock,
    fetchUpPool: async (ymd) => { calls.up.push(ymd); return { stocks: [{ symbol: "sh600001", name: "甲", streak: 2, industry: "x" }] }; },
    judge: async (record) => { calls.judge.push(record); },
    ...rest,
  });
  return { service, store, calls, pending, setTime: (next) => { clock = next; }, setCooling: (value) => { cooling = value; } };
}
// Friday's close, done: so a Monday morning has nothing to catch up.
const fridayRecord = () => ({
  v: 1, id: "fri", date: "2026-12-04", at: bj("2026-12-04", "15:05:10").toISOString(), kind: "board", trigger: "key", keyTime: "15:00", attempt: 1,
  complete: true, missing: [], notes: [], auction: null, snapshot: board({ date: "2026-12-04", stage: "修复" }).snapshot,
  judged: { stage: "修复", mode: "REPAIR", because: "修复的理由。" }, members: [{ symbol: "sz000009", name: "九", streak: 3, industry: "x" }],
});
const fridayDone = (store) => appendLook(store, fridayRecord());

test("at a key time the look is taken, written to the day's file, and a complete board look is handed to the mode", async () => {
  const made = make();
  fridayDone(made.store);
  await made.service.tick();
  const { records } = readLooks(made.store, "2026-12-07");
  assert.deepEqual(records.map((r) => [r.kind, r.trigger, r.keyTime, r.attempt, r.complete]), [["auction", "key", "09:25", 1, true], ["board", "key", "10:00", 1, true]]);
  assert.deepEqual(records[1].judged, { stage: "退潮", mode: "RETREAT", because: "退潮的理由。" });
  assert.equal(records[1].members, null, "members only in the close's look");
  assert.deepEqual(made.calls.lookOptions, { maxAgeMs: 60000 });
  assert.equal(made.calls.judge.length, 1);
  assert.equal(made.calls.judge[0].id, records[1].id);
});

test("an incomplete key look is written, not handed to the mode, and taken again ten minutes later", async () => {
  const made = make({ looks: [board({ complete: false }), board()] });
  fridayDone(made.store);
  await made.service.tick();
  made.setTime(bj("2026-12-07", "10:05:00"));
  await made.service.tick();
  let boards = readLooks(made.store, "2026-12-07").records.filter((r) => r.kind === "board");
  assert.deepEqual(boards.map((r) => [r.attempt, r.complete, r.judged]), [[1, false, null]]);
  assert.equal(made.calls.judge.length, 0);
  made.setTime(bj("2026-12-07", "10:10:10"));
  await made.service.tick();
  boards = readLooks(made.store, "2026-12-07").records.filter((r) => r.kind === "board");
  assert.deepEqual(boards.map((r) => [r.attempt, r.complete]), [[1, false], [2, true]]);
  assert.equal(made.calls.judge.length, 1);
});

test("a fresh service over the same files does not take a complete key look again", async () => {
  const first = make();
  fridayDone(first.store);
  await first.service.tick();
  const second = make({ dir: first.store.dir, at: bj("2026-12-07", "10:01:00") });
  second.service.start();
  await settle();
  second.service.stop();
  assert.equal(second.calls.look, 0);
});

test("while Eastmoney cools a due board look waits; the auction look does not", async () => {
  const made = make({ cooling: bj("2026-12-07", "10:08:00") });
  fridayDone(made.store);
  await made.service.tick();
  assert.deepEqual(readLooks(made.store, "2026-12-07").records.map((r) => r.kind), ["auction"]);
  made.setTime(bj("2026-12-07", "10:08:30"));
  await made.service.tick();
  assert.deepEqual(readLooks(made.store, "2026-12-07").records.map((r) => r.kind), ["auction", "board"]);
});

test("the 15:00 look keeps the day's limit-up members, and the next morning's auction reads them without asking Eastmoney", async () => {
  const members = [{ symbol: "sh600001", name: "甲", streak: 2, industry: "x" }];
  const made = make({ at: bj("2026-12-04", "15:05:10"), looks: [board({ date: "2026-12-04", members })] });
  await made.service.tick();
  assert.deepEqual(readLooks(made.store, "2026-12-04").records.at(-1).members, members);
  made.setTime(bj("2026-12-07", "09:25:40"));
  await made.service.tick();
  const auction = readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "auction");
  assert.deepEqual([auction.auction.yesterday.date, auction.auction.yesterday.count, auction.auction.yesterday.up], ["2026-12-04", 1, 1]);
  assert.deepEqual(made.calls.up, []);
});

test("a key board look hands its limit-up and 炸板 members to seen", async () => {
  const members = [{ symbol: "sh600001", name: "甲", streak: 2, industry: "x" }];
  const seen = [];
  const made = make({ looks: [board({ members, brokenMembers: ["sz000005"] })], seen: (record, pools) => seen.push({ record, pools }) });
  fridayDone(made.store);
  await made.service.tick();
  assert.equal(seen.length, 1, "the board look only, not the auction's");
  const written = readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "board");
  assert.equal(seen[0].record.id, written.id);
  assert.deepEqual(seen[0].pools, { members, brokenMembers: ["sz000005"] });
  assert.equal(written.members, null, "the stored 10:00 record keeps no members");
  assert.equal(Object.hasOwn(written, "brokenMembers"), false);
});

test("a seen that throws does not stop the look", async () => {
  for (const seen of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }]) {
    const made = make({ looks: [board({ members: [], brokenMembers: [] })], seen });
    fridayDone(made.store);
    await made.service.tick();
    await settle();
    assert.equal(made.calls.judge.length, 1, "the mode is still told");
    assert.deepEqual(readLooks(made.store, "2026-12-07").records.map((r) => r.kind), ["auction", "board"]);
  }
});

test("the auction look asks the previous day's pool by date when no record has it", async () => {
  const made = make({ at: bj("2026-12-07", "09:25:40") });
  await made.service.tick();
  assert.deepEqual(made.calls.up, ["20261204"]);
  const auction = readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "auction");
  assert.equal(auction.auction.yesterday.count, 1);
});

test("refresh is refused outside 9:15–15:00 with the reason, and 9:15–9:30 takes an auction look", async () => {
  const refused = async (at, message) => {
    const made = make({ at });
    await assert.rejects(made.service.refresh(), (error) => error.httpStatus === 422 && error.code === "REFRESH_REFUSED" && error.message === message);
  };
  await refused(bj("2026-12-07", "09:00:00"), "9:15 开始可以刷新。");
  await refused(bj("2026-12-07", "15:01:00"), "已经收盘，收盘那次 15:05 自己会记。");
  await refused(bj("2026-12-05", "10:00:00"), "今天休市。");
  const made = make({ at: bj("2026-12-07", "09:20:00") });
  const answer = await made.service.refresh();
  assert.equal(answer.status, "saved");
  assert.deepEqual([answer.look.kind, answer.look.trigger, answer.look.keyTime], ["auction", "manual", null]);
  assert.equal(readLooks(made.store, "2026-12-07").records.length, 1);
});

test("clicks within a minute share one look; a look still going after 20 seconds answers running", async () => {
  const made = make({ at: bj("2026-12-07", "13:12:00") });
  const [a, b] = await Promise.all([made.service.refresh(), made.service.refresh()]);
  assert.equal(made.calls.look, 1);
  assert.equal(a.look.id, b.look.id);
  made.setTime(bj("2026-12-07", "13:12:30"));
  const again = await made.service.refresh();
  assert.deepEqual([again.status, again.look.id, made.calls.look], ["recent", a.look.id, 1]);
  let release;
  const slow = make({ at: bj("2026-12-07", "13:20:00"), waitMs: 50, looks: [() => new Promise((resolve) => { release = () => resolve(board()); })] });
  const running = await slow.service.refresh();
  assert.deepEqual([running.status, running.look], ["running", null]);
  assert.equal(slow.service.dayView("2026-12-07").refresh.running, true);
  release();
  await settle();
  assert.equal(readLooks(slow.store, "2026-12-07").records.length, 1);
  assert.equal(slow.service.dayView("2026-12-07").refresh.running, false);
});

test("a refresh that got nothing writes nothing and says why", async () => {
  const empty = { ...board({ complete: false }), missing: [...POOLS, "指数"] };
  const made = make({ at: bj("2026-12-07", "10:30:00"), looks: [empty], cooling: bj("2026-12-07", "10:40:00") });
  assert.deepEqual(await made.service.refresh(), { status: "nothing", look: null, message: "涨停池的来源都没回应，10:40 后再试。" });
  assert.equal(existsSync(made.store.dir), false);
  made.setCooling(null);
  made.setTime(bj("2026-12-07", "10:42:00"));
  assert.equal((await made.service.refresh()).message, "这次什么都没拿到。");
});

test("a manual look is never handed to the mode", async () => {
  const made = make({ at: bj("2026-12-07", "13:12:00") });
  await made.service.refresh();
  assert.equal(made.calls.judge.length, 0);
});

test("the day view: the market's mode, the opening carried from an earlier day, folded rows, the latest looks, the previous close before 10:00", async () => {
  const made = make({ at: bj("2026-12-07", "09:25:40") });
  fridayDone(made.store);
  await made.service.tick();
  made.setTime(bj("2026-12-07", "09:40:00"));
  const view = made.service.dayView("2026-12-07");
  assert.deepEqual([view.date, view.isToday, view.market.mode, view.market.carried, view.market.date], ["2026-12-07", true, "REPAIR", true, "2026-12-04"]);
  assert.equal(view.opening.keyTime, "15:00");
  assert.deepEqual(view.items.map((item) => [item.keyTime, item.kind]), [["09:25", "auction"]]);
  assert.equal(view.board, null);
  assert.equal(view.auction.kind, "auction");
  assert.equal(view.previous.id, "fri");
  assert.deepEqual(view.refresh, { can: true, why: null, running: false, lastAt: view.auction.at });
  const past = made.service.dayView("2026-12-04");
  assert.deepEqual([past.isToday, past.board.id, past.previous, past.refresh.can, past.refresh.why], [false, "fri", null, false, null]);
  assert.throws(() => made.service.dayView("2026-02-30"), RangeError);
  assert.deepEqual(made.service.days(), { today: "2026-12-07", days: ["2026-12-07", "2026-12-04"] });
});

test("on a weekend the days to pick start from Friday, and today's view still carries Friday's close", async () => {
  const made = make({ at: bj("2026-12-05", "10:00:00") });
  fridayDone(made.store);
  assert.deepEqual(made.service.days(), { today: "2026-12-05", days: ["2026-12-04"] });
  const view = made.service.dayView("2026-12-05");
  assert.deepEqual([view.isToday, view.market.mode, view.previous.id, view.refresh.can, view.refresh.why], [true, "REPAIR", "fri", false, "今天休市。"]);
});

test("a stock with no opening price does not hold the auction open, and a fetched pool is asked once", async () => {
  const made = make({ at: bj("2026-12-07", "09:25:40") });
  let asked = 0;
  const pool = { stocks: [{ symbol: "sh600001", name: "甲", streak: 1 }, { symbol: "sh600002", name: "停", streak: 1 }] };
  const looks = createMarketLooks({
    store: made.store, now: () => bj("2026-12-07", "09:25:40"), cycle: { look: async () => board(), coolingUntil: () => null },
    market: { quotes: async (symbols) => ({ quotes: symbols.filter((s) => s !== "sh600002").map((s) => quote(s, /^(sh000|sz399)/.test(s) ? 3030 : 11, /^(sh000|sz399)/.test(s) ? 3000 : 10)) }) },
    fetchUpPool: async () => { asked++; return pool; },
  });
  await looks.tick();
  const auction = readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "auction");
  assert.equal(auction.complete, true);
  assert.deepEqual([auction.auction.yesterday.quoted, auction.auction.yesterday.sealed], [1, 1]);
  assert.deepEqual(auction.missing, ["1 只没有报价"]);
  await looks.tick();
  assert.equal(asked, 1);
});

test("started, it ticks at once and every 30 s; stopped, it stops; a tick after a long gap counts as a restart", async () => {
  const made = make({ at: bj("2026-12-04", "17:10:00"), looks: [board({ date: "2026-12-04", complete: false })] });
  appendLook(made.store, { ...fridayRecord(), complete: false, judged: null, missing: ["跌停池"] });
  // Started after the retries' end, the close's look tried before the start is tried once more.
  made.service.start();
  await settle();
  assert.deepEqual(made.pending.map((timer) => timer.ms), [30000]);
  assert.equal(made.calls.look, 1);
  // A tick 30 s later does not try again: retries stopped at 17:05.
  made.setTime(bj("2026-12-04", "17:10:30"));
  await made.service.tick();
  assert.equal(made.calls.look, 1);
  // The Mac slept: the next tick comes six minutes later and counts as a restart.
  made.setTime(bj("2026-12-04", "17:16:30"));
  await made.service.tick();
  assert.equal(made.calls.look, 2);
  made.service.stop();
  assert.equal(made.pending.at(-1).cleared, true);
});

test("a key look is taken at its moment, not up to 30 s after: the plan reads the 9:25 one at 09:25:35", async () => {
  const made = make({ at: bj("2026-12-07", "09:25:13") });
  fridayDone(made.store);
  made.service.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(made.pending.at(-1).ms, 17_000);
  made.setTime(bj("2026-12-07", "09:25:30"));
  await made.pending.at(-1).fn();
  assert.deepEqual(readLooks(made.store, "2026-12-07").records.map((r) => [r.keyTime, r.at]), [["09:25", bj("2026-12-07", "09:25:30").toISOString()]]);
  // Nothing due soon: every 30 s as before.
  assert.equal(made.pending.at(-1).ms, 30_000);
  made.service.stop();
});

test("today's close look: waiting until it is done, missed after 17:05; none on a day off or another day", async () => {
  const made = make({ at: bj("2026-12-07", "15:02:00") });
  assert.equal(made.service.dayView("2026-12-07").close, "waiting");
  assert.equal(made.service.dayView("2026-12-04").close, null);
  made.setTime(bj("2026-12-07", "17:06:00"));
  assert.equal(made.service.dayView("2026-12-07").close, "missed");
  appendLook(made.store, { ...fridayRecord(), id: "mon", date: "2026-12-07", at: bj("2026-12-07", "15:05:10").toISOString() });
  assert.equal(made.service.dayView("2026-12-07").close, "done");
  made.setTime(bj("2026-12-05", "10:00:00"));
  assert.equal(made.service.dayView("2026-12-05").close, null);
});

// A look judges with the mode in force (design 2026-12-09).
const earning = () => ({
  snapshot: { date: "2026-12-07", notes: [], limitUp: { count: 50, maxHeight: 4 }, reading: { stage: "修复", effect: "赚钱", because: "赚钱效应，高标回落。" } },
  complete: true, missing: [], members: null,
});
const fridayJudged = (mode, stage) => ({ ...fridayRecord(), judged: { stage, mode, because: "x。" } });

test("a 修复 reading after a 退潮 close is 修复; after a 发酵 close it is 回踩 on the 发酵 row", async () => {
  const after = async (mode, stage) => {
    const made = make({ looks: [earning()] });
    appendLook(made.store, fridayJudged(mode, stage));
    await made.service.tick();
    return readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "board").judged;
  };
  assert.deepEqual(await after("RETREAT", "退潮"), { stage: "修复", mode: "REPAIR", because: "赚钱效应，高标回落。前面是退潮或修复，算修复。" });
  assert.deepEqual(await after("EXPANSION", "发酵"), { stage: "回踩", mode: "EXPANSION", because: "赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。" });
});

test("the mode in force comes from `current` when given; one that fails is taken as none", async () => {
  const asked = [];
  const made = make({ looks: [earning()], current: async (date) => { asked.push(date); return "RETREAT"; } });
  appendLook(made.store, fridayJudged("EXPANSION", "发酵"));
  await made.service.tick();
  assert.equal(readLooks(made.store, "2026-12-07").records.find((r) => r.kind === "board").judged.stage, "修复");
  assert.deepEqual(asked, ["2026-12-07"]);
  const failing = make({ looks: [earning()], current: async () => { throw new Error("no"); } });
  fridayDone(failing.store);
  await failing.service.tick();
  assert.equal(readLooks(failing.store, "2026-12-07").records.find((r) => r.kind === "board").judged.stage, "回踩");
});

test("a manual look judges the same way and is still not handed to the mode", async () => {
  const made = make({ at: bj("2026-12-07", "13:12:00"), looks: [earning()] });
  appendLook(made.store, fridayJudged("RETREAT", "退潮"));
  await made.service.refresh();
  const manual = readLooks(made.store, "2026-12-07").records.find((r) => r.trigger === "manual");
  assert.equal(manual.judged.stage, "修复");
  assert.equal(made.calls.judge.length, 0);
});

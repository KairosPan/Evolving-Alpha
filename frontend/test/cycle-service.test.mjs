import test from "node:test";
import assert from "node:assert/strict";
import { createCycleService } from "../cycle-service.mjs";
import { previousTradingDates } from "../market-calendar.mjs";

const MID = Date.parse("2026-12-07T10:30:00+08:00");
const member = (symbol, streak, name = symbol) => ({ symbol, name, streak });
// Today's pool as the strongest service gives it.
const todaySnap = (over = {}) => ({
  date: "2026-12-07", state: "ok", receivedAt: "2026-12-07T02:30:00.000Z", sourceDate: "2026-12-07", total: 51, truncated: false, message: null,
  groups: [
    { industry: "IT服务", limitUpCount: 6, leader: member("sz000001", 3, "格尔软件"), members: [member("sz000001", 3, "格尔软件"), member("sz000002", 2), member("sz000003", 1)] },
    { industry: "电网设备", limitUpCount: 4, leader: member("sh600001", 5, "甲"), members: [member("sh600001", 5, "甲"), member("sh600002", 2)] },
    { industry: "通信", limitUpCount: 2, leader: member("sz300001", 1), members: [member("sz300001", 1)] },
    { industry: "其他", limitUpCount: 1, leader: member("sz000009", 1), members: [member("sz000009", 1)] },
  ],
  ...over,
});
// A past day's pool as fetchLimitUpPool gives it.
const pastPool = (total, heights, quoteDate = "2026-12-07") => ({
  total, received: heights.length, truncated: false, quoteDate,
  stocks: heights.map((streak, i) => ({ symbol: `sz00${String(100 + i)}${streak}`.slice(0, 8), name: null, changePercent: 10, streak, brokenCount: 0, firstSealTime: null, industry: "x" })),
});
const quote = (symbol, changePercent, amountCny, quality = "current") => ({ symbol, changePercent, amountCny, quality });

function setup({ pools = {}, past = {}, snap = todaySnap(), quotes, gate, keptPool } = {}) {
  let clock = MID;
  const calls = { down: 0, broken: 0, yesterday: 0, up: [], strongest: [] };
  const state = { pools: { down: { total: 42, quoteDate: "2026-12-07" }, broken: { total: 23, quoteDate: "2026-12-07" },
    yesterday: { total: 4, quoteDate: "2026-12-07", stocks: [{ symbol: "sz000001", changePercent: 3, streak: 1 }, { symbol: "sz000002", changePercent: -1, streak: 2 }, { symbol: "sz000003", changePercent: 2, streak: 3 }, { symbol: "sz000004", changePercent: null, streak: 1 }] },
    ...pools }, snap, past: { "20261204": pastPool(37, [7, 2, 1]), "20261203": pastPool(40, [6, 1]), "20261202": pastPool(45, [5]), "20261201": pastPool(30, [4]), ...past } };
  const service = createCycleService({
    now: () => new Date(clock),
    gate,
    keptPool,
    strongest: { snapshot: async (options) => { calls.strongest.push(options); return structuredClone(state.snap); } },
    market: { quotes: async () => quotes ?? ({ cache: { state: "fresh" }, quotes: [quote("sh000001", -0.5, 7.3e11), quote("sz399001", -0.95, 8.4e11), quote("sz399006", -2.25, 3.8e11)] }) },
    fetchPoolImpl: async (kind, ymd) => {
      calls[kind]++;
      assert.equal(ymd, "20261207");
      const answer = state.pools[kind];
      if (answer instanceof Error) throw answer;
      return structuredClone(answer);
    },
    fetchUpPoolImpl: async (ymd) => {
      calls.up.push(ymd);
      const answer = state.past[ymd];
      if (!answer || answer instanceof Error) throw answer ?? new Error("none");
      return structuredClone(answer);
    },
  });
  return { service, calls, state, tick: (ms) => { clock += ms; } };
}

test("the calendar gives the trading days before a day, nearest first", () => {
  assert.deepEqual(previousTradingDates("2026-12-07", 4), ["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"]);
  assert.deepEqual(previousTradingDates("2026-01-05", 3), []);
  assert.deepEqual(previousTradingDates("bad", 2), []);
});

test("one snapshot puts the day's figures together and reads them", async () => {
  const { service } = setup();
  const snap = await service.snapshot();
  assert.equal(snap.date, "2026-12-07");
  assert.equal(snap.phase, "mid");
  assert.deepEqual(snap.limitUp.count, 51);
  assert.equal(snap.limitUp.maxHeight, 5);
  assert.deepEqual(snap.limitUp.ladder, [{ height: 5, count: 1 }, { height: 3, count: 1 }, { height: 2, count: 2 }]);
  assert.deepEqual(snap.limitUp.top.map((t) => [t.industry, t.count, t.leader, t.leaderStreak]), [["IT服务", 6, "格尔软件", 3], ["电网设备", 4, "甲", 5], ["通信", 2, "sz300001", 1]]);
  assert.deepEqual(snap.limitDown, { count: 42 });
  assert.equal(snap.broken.count, 23);
  assert.equal(snap.broken.rate, 23 / 74);
  assert.equal(snap.yesterday.count, 3);
  assert.equal(snap.yesterday.avg, 4 / 3);
  assert.equal(snap.yesterday.red, 2);
  assert.deepEqual(snap.yesterday.ladder, { count: 2, avg: 0.5, red: 1 });
  assert.deepEqual(snap.indices.map((i) => [i.name, i.changePercent]), [["上证指数", -0.5], ["深证成指", -0.95], ["创业板指", -2.25]]);
  assert.equal(snap.turnover, 7.3e11 + 8.4e11);
  assert.deepEqual(snap.history.map((d) => [d.date, d.limitUp, d.maxHeight]), [["2026-12-04", 37, 7], ["2026-12-03", 40, 6], ["2026-12-02", 45, 5], ["2026-12-01", 30, 4]]);
  assert.equal(snap.reading.stage, "退潮");
  assert.deepEqual(snap.notes, []);
});

test("in the session the pools are asked once in three minutes; past days once ever", async () => {
  const { service, calls, tick } = setup();
  await Promise.all([service.snapshot(), service.snapshot()]);
  await service.snapshot();
  assert.equal(calls.down, 1);
  tick(179_000);
  await service.snapshot();
  assert.equal(calls.down, 1);
  tick(2_000);
  await service.snapshot();
  assert.equal(calls.down, 2);
  assert.equal(calls.up.length, 4);
});

test("a pool that fails keeps the same day's last figure and says so; never obtained is null", async () => {
  const { service, state, tick } = setup();
  await service.snapshot();
  state.pools.down = new Error("timeout");
  state.pools.broken = new Error("timeout");
  tick(181_000);
  const snap = await service.snapshot();
  assert.deepEqual(snap.limitDown, { count: 42 });
  assert.ok(snap.notes.some((note) => /跌停池这次没取到，用的是 10:30 的/.test(note)));

  const fresh = setup({ pools: { down: new Error("timeout") } });
  const first = await fresh.service.snapshot();
  assert.equal(first.limitDown, null);
  assert.ok(first.notes.some((note) => /跌停池没取到/.test(note)));
});

test("a source still on an earlier day gives no figure for today", async () => {
  const { service } = setup({ pools: { down: { total: 30, quoteDate: "2026-12-04" } }, snap: todaySnap({ sourceDate: "2026-12-04" }) });
  const snap = await service.snapshot();
  assert.equal(snap.limitDown, null);
  assert.equal(snap.limitUp, null);
  assert.ok(snap.notes.some((note) => /跌停池.*今天还没有数/.test(note)));
  assert.ok(snap.notes.some((note) => /涨停池.*今天还没有数/.test(note)));
});

test("a past day that came back empty or as today's pool is not kept, and is asked again", async () => {
  const sameAsToday = pastPool(51, [3, 2, 1]);
  sameAsToday.stocks = [{ symbol: "sz000001", streak: 3 }, { symbol: "sz000002", streak: 2 }, { symbol: "sz000003", streak: 1 }];
  const { service, calls, tick } = setup({ past: { "20261204": pastPool(0, []), "20261203": sameAsToday } });
  const snap = await service.snapshot();
  assert.deepEqual(snap.history.map((d) => d.missing === true), [true, true, false, false]);
  // 4 and 3 missing, the 2nd at 5 and today at 5: not known to be falling, not known not to be.
  assert.equal(snap.reading.stage, null);
  // Not asked again for ten minutes, however many windows pass.
  tick(181_000);
  await service.snapshot();
  assert.deepEqual(calls.up.slice(4), []);
  tick(420_000);
  await service.snapshot();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls.up.slice(4), ["20261204", "20261203"]);
});

test("stale quotes give no index change and no turnover", async () => {
  const { service } = setup({ quotes: { cache: { state: "stale" }, quotes: [quote("sh000001", -0.5, 7e11, "stale"), quote("sz399001", -1, 8e11), quote("sz399006", -2, 3e11)] } });
  const snap = await service.snapshot();
  assert.equal(snap.indices[0].changePercent, null);
  assert.equal(snap.indices[1].changePercent, -1);
  assert.equal(snap.turnover, null);
});

test("the snapshot never throws", async () => {
  const service = createCycleService({
    now: () => new Date(MID),
    strongest: { snapshot: async () => { throw new Error("x"); } },
    market: { quotes: async () => { throw new Error("x"); } },
    fetchPoolImpl: async () => { throw new Error("x"); },
    fetchUpPoolImpl: async () => { throw new Error("x"); },
  });
  const snap = await service.snapshot();
  assert.equal(snap.limitUp, null);
  assert.equal(snap.turnover, null);
  assert.equal(snap.reading.stage, null);
});

test("a past day that shares a few first boards with today is still its own day", async () => {
  const earlier = pastPool(85, [6, 1, 1, 1, 1, 1]);
  // Three first boards on 12-02 that are first boards again today: normal for days apart.
  earlier.stocks.splice(1, 3, { symbol: "sz000003", streak: 1 }, { symbol: "sz000009", streak: 1 }, { symbol: "sz300001", streak: 1 });
  const { service } = setup({ past: { "20261202": earlier } });
  const snap = await service.snapshot();
  assert.deepEqual(snap.history[2], { date: "2026-12-02", limitUp: 85, maxHeight: 6 });
});

test("the answer does not wait for the past days; they come in a later read", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { state } = setup();
  const made = createCycleService({
    now: () => new Date(MID),
    strongest: { snapshot: async () => structuredClone(state.snap) },
    market: { quotes: async () => ({ quotes: [] }) },
    fetchPoolImpl: async (kind) => structuredClone(state.pools[kind]),
    fetchUpPoolImpl: async (day) => { await gate; return structuredClone(state.past[day]); },
  });
  const first = await made.snapshot();
  assert.deepEqual(first.limitDown, { count: 42 });
  assert.ok(first.history.every((day) => day.missing));
  assert.equal(first.reading.stage, null);
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const later = await made.snapshot();
  assert.deepEqual(later.history.map((day) => day.maxHeight), [7, 6, 5, 4]);
  assert.equal(later.reading.stage, "退潮");
});

test("while Eastmoney is cooling the snapshot says until when", async () => {
  const { service } = setup({ gate: { coolingUntil: () => new Date("2026-12-07T02:40:00Z") } });
  const snap = await service.snapshot();
  assert.ok(snap.notes.includes("涨停池的来源都没回应，10:40 后再试。"));
  const open = await setup({ gate: { coolingUntil: () => null } }).service.snapshot();
  assert.ok(!open.notes.some((note) => /涨停池的来源都没回应/.test(note)));
});

// ---- the day the figures are for, and what 高低切 needs ----

const AUCTION = Date.parse("2026-12-08T09:21:00+08:00");
function auctionSetup({ kept = false, start = kept ? "2026-12-08T09:10:00+08:00" : null, keptPool } = {}) {
  let clock = start ? Date.parse(start) : AUCTION;
  const calls = { down: 0, broken: 0, yesterday: 0, up: [], strongest: 0 };
  const service = createCycleService({
    now: () => new Date(clock),
    keptPool,
    strongest: { snapshot: async () => { calls.strongest++; return structuredClone(todaySnap()); } },
    market: { quotes: async () => ({ quotes: [] }) },
    fetchPoolImpl: async (kind, day) => {
      calls[kind]++;
      assert.equal(day, "20261207");
      return kind === "yesterday" ? { total: 1, quoteDate: "2026-12-07", stocks: [{ symbol: "sz000001", changePercent: 2, streak: 2 }] } : { total: 42, quoteDate: "2026-12-07", symbols: [] };
    },
    fetchUpPoolImpl: async (day) => {
      calls.up.push(day);
      const pools = { "20261207": pastPool(51, [4, 3, 1]), "20261204": pastPool(37, [7, 1]), "20261203": pastPool(40, [6]), "20261202": pastPool(45, [5]), "20261201": pastPool(30, [4]) };
      if (!pools[day]) throw new Error("none");
      return structuredClone(pools[day]);
    },
  });
  return { service, calls, toAuction: () => { clock = AUCTION; }, setClock: (iso) => { clock = Date.parse(iso); } };
}

test("from 9:15 to 9:30 the figures are the previous day's close, and the three pools are not asked", async () => {
  const { service, calls } = auctionSetup();
  await service.snapshot();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const snap = await service.snapshot();
  assert.equal(snap.date, "2026-12-07");
  assert.equal(snap.basis, "close");
  assert.equal(snap.waitingOpen, true);
  assert.equal(snap.limitUp.count, 51);
  assert.equal(snap.limitUp.maxHeight, 4);
  assert.deepEqual([calls.down, calls.broken, calls.yesterday], [0, 0, 0]);
  assert.equal(snap.limitDown, null);
  assert.ok(snap.notes.includes("9:30 开盘后才有今天的数。"));
  assert.deepEqual(snap.history.map((day) => day.maxHeight), [7, 6, 5, 4]);
  assert.equal(snap.turnover, null);
  assert.ok(snap.indices.every((index) => index.changePercent === null));
});

test("from 9:15 to 9:30 what was kept for the same day before 9:15 is used", async () => {
  const { service, calls, toAuction } = auctionSetup({ kept: true });
  const before = await service.snapshot();
  assert.equal(before.date, "2026-12-07");
  assert.equal(before.basis, "close");
  assert.equal(before.waitingOpen, false);
  assert.equal(calls.down, 1);
  toAuction();
  const snap = await service.snapshot();
  assert.deepEqual(snap.limitDown, { count: 42 });
  assert.equal(calls.down, 1, "nothing asked again for the same day");
  assert.ok(!snap.notes.includes("9:30 开盘后才有今天的数。"));
});

test("高低切 figures: the previous day's 3-board stocks today, and today's first boards by industry", async () => {
  const previous = { total: 5, received: 5, truncated: false, quoteDate: "2026-12-07", stocks: [
    { symbol: "sh600001", name: "甲", streak: 4, industry: "电网设备" },
    { symbol: "sz000011", name: "乙", streak: 3, industry: "IT服务" },
    { symbol: "sz000012", name: "丙", streak: 3, industry: "汽车零部件" },
    { symbol: "sz000013", name: "丁", streak: 2, industry: "IT服务" },
    { symbol: "sz000014", name: "戊", streak: 1, industry: "电网设备" },
  ] };
  const { service } = setup({
    past: { "20261204": previous },
    pools: {
      down: { total: 42, quoteDate: "2026-12-07", symbols: ["sz000011"] },
      yesterday: { total: 5, quoteDate: "2026-12-07", stocks: [
        { symbol: "sh600001", changePercent: 10, streak: 4 }, { symbol: "sz000011", changePercent: -10, streak: 3 }, { symbol: "sz000012", changePercent: -3, streak: 3 },
      ] },
    },
  });
  await service.snapshot();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const { highLow } = await service.snapshot();
  assert.deepEqual(highLow.high, [
    { symbol: "sh600001", name: "甲", streak: 4, industry: "电网设备", change: 10, sealed: true, limitDown: false },
    { symbol: "sz000011", name: "乙", streak: 3, industry: "IT服务", change: -10, sealed: false, limitDown: true },
    { symbol: "sz000012", name: "丙", streak: 3, industry: "汽车零部件", change: -3, sealed: false, limitDown: false },
  ]);
  assert.deepEqual(highLow.firstBoards, [
    { industry: "IT服务", count: 1, isNew: false },
    { industry: "其他", count: 1, isNew: true },
    { industry: "通信", count: 1, isNew: true },
  ]);
});

test("高低切 figures are null when the previous day's pool or today's is missing", async () => {
  const { service } = setup({ past: { "20261204": new Error("no answer") } });
  const { highLow } = await service.snapshot();
  assert.equal(highLow.high, null);
  assert.equal(highLow.firstBoards.length, 3);
  const none = await setup({ snap: { state: "unavailable", date: null, groups: [] } }).service.snapshot();
  assert.equal(none.highLow.firstBoards, null);
});

test("at 9:15 the previous day's own pool is asked at once, not after the window", async () => {
  const { service, calls, setClock } = auctionSetup({ start: "2026-12-08T09:13:00+08:00" });
  assert.equal((await service.snapshot()).limitUp.count, 51);
  setClock("2026-12-08T09:15:30+08:00");
  const snap = await service.snapshot();
  assert.equal(snap.waitingOpen, true);
  assert.equal(snap.limitUp?.count, 51);
  assert.ok(calls.up.includes("20261207"));
});

test("the snapshot says when its newest data was read, and a stale read does not move it", async () => {
  const { service, state, tick } = setup();
  const first = await service.snapshot();
  assert.equal(first.dataAt, "2026-12-07T02:30:00.000Z");
  // Three minutes on: every pool fails and the limit-up pool is the old one.
  state.pools.down = state.pools.broken = state.pools.yesterday = new Error("no answer");
  state.snap = todaySnap({ state: "stale" });
  tick(181_000);
  assert.equal((await service.snapshot()).dataAt, "2026-12-07T02:30:00.000Z");
  // A fresh limit-up pool moves it.
  state.snap = todaySnap({ receivedAt: "2026-12-07T02:33:01.000Z" });
  assert.equal((await service.snapshot()).dataAt, "2026-12-07T02:33:01.000Z");
});

// ---- a look: fresh figures, and whether it got them all ----

test("a look asks every pool once, waits for the past days, and says it got everything", async () => {
  const { service, calls } = setup();
  const { snapshot, complete, missing, members } = await service.look();
  assert.equal(complete, true);
  assert.deepEqual(missing, []);
  assert.deepEqual([calls.down, calls.broken, calls.yesterday], [1, 1, 1]);
  assert.deepEqual(calls.strongest, [{ maxAgeMs: 60000, retryFailed: true }]);
  assert.equal(snapshot.reading.stage, "退潮");
  assert.ok(snapshot.history.every((day) => !day.missing), "the past days are in this look, not the next");
  assert.equal(members.length, 7);
  assert.deepEqual(members[0], { symbol: "sz000001", name: "格尔软件", streak: 3, industry: "IT服务" });
});

test("a look within a minute of the last asks nothing again", async () => {
  const { service, calls, tick } = setup();
  await service.look();
  tick(30_000);
  await service.look();
  assert.equal(calls.down, 1);
  tick(31_000);
  await service.look();
  assert.equal(calls.down, 2);
});

test("a pool that failed this time leaves the look incomplete though an older figure is shown", async () => {
  const { service, state, tick } = setup();
  await service.look();
  tick(180_000);
  state.snap = todaySnap({ receivedAt: new Date(MID + 180_000).toISOString() });
  state.pools.down = new Error("no answer");
  const look = await service.look();
  assert.equal(look.complete, false);
  assert.deepEqual(look.missing, ["跌停池"]);
  assert.deepEqual(look.snapshot.limitDown, { count: 42 });
  assert.ok(look.snapshot.notes.some((note) => /跌停池这次没取到，用的是/.test(note)), look.snapshot.notes.join(" | "));
  // The limit-up pool not read again is as stale as any other.
  tick(61_000);
  state.pools.down = { total: 40, quoteDate: "2026-12-07" };
  const again = await service.look();
  assert.deepEqual(again.missing, ["涨停池"]);
  assert.equal(again.members, null);
});

test("look() gives the 炸板 pool's codes when that pool is fresh, else null", async () => {
  const { service, state, tick } = setup({ pools: { broken: { total: 2, quoteDate: "2026-12-07", symbols: ["sz000005", "sh600006"] } } });
  const look = await service.look();
  assert.deepEqual(look.brokenMembers, ["sz000005", "sh600006"]);
  tick(61_000);
  state.pools.broken = new Error("no answer");
  const again = await service.look();
  assert.ok(again.missing.includes("炸板池"));
  assert.equal(again.brokenMembers, null);
  assert.equal(Object.hasOwn(await service.snapshot(), "brokenMembers"), false, "a snapshot has no members");
});

test("a look says when a past day is missing", async () => {
  const { service } = setup({ past: { "20261203": new Error("none") } });
  const look = await service.look();
  assert.equal(look.complete, false);
  assert.deepEqual(look.missing, ["前几天的最高板"]);
});

// ---- the past days after a restart ----

const closeOf = (total, streaks) => ({ total, stocks: streaks.map((streak, i) => ({ symbol: `sh60000${i}`, name: `票${i}`, streak, industry: "通信" })) });
const CLOSES = { "2026-12-04": closeOf(37, [7, 2, 1]), "2026-12-03": closeOf(40, [6, 1]), "2026-12-02": closeOf(45, [5]), "2026-12-01": closeOf(30, [4]) };

test("the past days are read from the closes the workbench kept, nothing asked", async () => {
  const { service, calls } = setup({ keptPool: (date) => CLOSES[date] ?? null });
  const { snapshot, complete } = await service.look();
  assert.equal(complete, true);
  assert.deepEqual(calls.up, []);
  assert.deepEqual(snapshot.history, [
    { date: "2026-12-04", limitUp: 37, maxHeight: 7 }, { date: "2026-12-03", limitUp: 40, maxHeight: 6 },
    { date: "2026-12-02", limitUp: 45, maxHeight: 5 }, { date: "2026-12-01", limitUp: 30, maxHeight: 4 }]);
  assert.equal(snapshot.reading.stage, "退潮");
  // 高低切 needs the previous day's whole pool: it is there too.
  assert.deepEqual(snapshot.highLow.high.map(({ symbol, name, streak, industry }) => [symbol, name, streak, industry]), [["sh600000", "票0", 7, "通信"]]);
});

test("the day's figure says when it is not whole: boards the second source could not count, a pool cut off at one page", async () => {
  const limitUp = async (over) => (await setup({ snap: todaySnap(over) }).service.look()).snapshot.limitUp;
  assert.equal((await limitUp({ source: "ths", streakGaps: 2 })).streakGaps, 2);
  assert.equal((await limitUp({ truncated: true })).truncated, true);
  assert.deepEqual(Object.keys(await limitUp({ source: "ths", streakGaps: 0 })), ["count", "maxHeight", "ladder", "top"]);
});

test("a pool that is still the day before's is not taken for today's, the day before kept or asked", async () => {
  // Tonghuashun does not say what day it is on: only the day before's own pool tells.
  const before = todaySnap({ source: "ths", sourceDate: null });
  const own = { total: 51, received: 7, truncated: false, quoteDate: "2026-12-07", stocks: before.groups.flatMap((group) => group.members.map((stock) => ({ ...stock, industry: group.industry }))) };
  const kept = setup({ snap: before, keptPool: (date) => (date === "2026-12-04" ? own : CLOSES[date]) });
  const look = await kept.service.look();
  assert.deepEqual([look.complete, look.missing, look.members], [false, ["涨停池"], null]);
  assert.equal(look.snapshot.limitUp, null);
  assert.ok(look.snapshot.notes.includes("涨停池的行情源还没到今天，今天还没有数。"), look.snapshot.notes.join(" | "));
  assert.equal(look.snapshot.reading.stage, null);
  const asked = await setup({ snap: before, past: { "20261204": own } }).service.look();
  assert.equal(asked.complete, false);
  // Today's own pool the next time: a whole look.
  kept.state.snap = todaySnap({ groups: [{ industry: "通信", limitUpCount: 2, leader: member("sz300001", 2), members: [member("sz300001", 2), member("sz300002", 1)] }], total: 2 });
  assert.equal((await kept.service.look()).complete, true);
});

test("the page has them at its first read, today's pool obtained or not", async () => {
  for (const snap of [todaySnap(), { state: "unavailable", date: null, groups: [] }]) {
    const { service, calls } = setup({ snap, keptPool: (date) => CLOSES[date] ?? null });
    assert.deepEqual((await service.snapshot()).history.map((day) => day.maxHeight), [7, 6, 5, 4]);
    assert.deepEqual(calls.up, []);
    assert.deepEqual(calls.strongest, [undefined], "the page keeps to the shared window: only a look asks again after a failure");
  }
});

test("only a day without a kept close is asked for; closes that cannot be read are none", async () => {
  const one = setup({ keptPool: (date) => (date === "2026-12-02" ? null : CLOSES[date]) });
  assert.equal((await one.service.look()).complete, true);
  assert.deepEqual(one.calls.up, ["20261202"]);
  const broken = setup({ keptPool: () => { throw new Error("disk"); } });
  assert.equal((await broken.service.look()).complete, true);
  assert.deepEqual(broken.calls.up, ["20261204", "20261203", "20261202", "20261201"]);
});

test("from 9:15 to 9:30 the data day's own pool is still asked: a kept close has no seal times for its leaders", async () => {
  const { service, calls } = auctionSetup({ keptPool: (date) => ({ "2026-12-07": closeOf(51, [4]), ...CLOSES })[date] ?? null });
  const snap = await service.snapshot();
  assert.deepEqual(calls.up, ["20261207"]);
  assert.equal(snap.limitUp.count, 51);
  assert.deepEqual(snap.history.map((day) => day.maxHeight), [7, 6, 5, 4]);
});

test("a look asks again for a past day that failed for the page a moment ago; the page waits its ten minutes", async () => {
  const { service, calls, state, tick } = setup({ past: { "20261203": new Error("cooling") } });
  await service.snapshot();
  await new Promise((resolve) => setTimeout(resolve, 10));
  state.past["20261203"] = pastPool(40, [6, 1]);
  const asked = () => calls.up.filter((day) => day === "20261203").length;
  tick(200_000);
  state.snap = todaySnap({ receivedAt: new Date(MID + 200_000).toISOString() });
  await service.snapshot();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(asked(), 1);
  assert.equal((await service.look()).complete, true);
  assert.equal(asked(), 2);
});

test("coolingUntil is the gate's", () => {
  const until = new Date("2026-12-07T02:40:00Z");
  assert.equal(setup({ gate: { coolingUntil: () => until } }).service.coolingUntil(), until);
  assert.equal(setup().service.coolingUntil(), null);
});

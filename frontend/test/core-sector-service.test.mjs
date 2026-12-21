import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { barCacheIn, createCoreSectorService, MAX_SECTOR_GROUPS, MAX_SECTOR_RESOURCES } from "../core-sector-service.mjs";
import { CORE_GROUPS } from "../core-sector-config.mjs";
import { createStore } from "../workbench-store.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const groups = [{
  id: "robotics", name: "机器人", description: "测试观察组",
  index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
  cores: [{ symbol: "sh603278", name: "大业股份" }, { symbol: "sh688836", name: "宇树科技" }],
  followers: [{ symbol: "sh603278", name: "核心重复" }, { symbol: "sz002896", name: "中大力德" }, { symbol: "sz300718", name: "长盛轴承" }, { symbol: "sz002896", name: "样本重复" }],
  universeNote: "人工样本",
}];
const bar = (date, close) => ({ date, open: close, close, high: close + 1, low: close - 1, volumeShares: 1200 });
const history = (symbol, bars = [bar("2026-11-05", 10), bar("2026-11-06", 11)]) => ({ symbol, adjustment: "qfq", bars });
function fixture(options = {}) {
  let time = Date.parse("2026-11-09T10:00:00+08:00");
  const service = createCoreSectorService({
    groups,
    now: () => new Date(time),
    fetchDailyBarsImpl: async (symbol) => history(symbol),
    fetchSectorDailyBarsImpl: async (symbol) => history(symbol, [bar("2026-11-05", 100), bar("2026-11-06", 105)]),
    ...options,
  });
  return { service, advance: (ms) => { time += ms; }, setTime: (value) => { time = Date.parse(value); } };
}

test("default date follows completed Shanghai sessions and rejects non-trading/future/out-of-range dates", () => {
  const f = fixture();
  assert.equal(f.service.validateDate(), "2026-11-06", "Monday morning must retain Friday");
  f.setTime("2026-11-09T15:04:59+08:00");
  assert.equal(f.service.validateDate(), "2026-11-06", "Monday's close has not had its five minutes to settle");
  f.setTime("2026-11-09T15:05:00+08:00");
  assert.equal(f.service.validateDate(), "2026-11-09");
  for (const invalid of ["2026-11-07", "2026-11-10", "2026-02-30", "2026-07-01", "2026-10-01", "2026-11-06T00:00Z", null, 20261106])
    assert.throws(() => f.service.validateDate(invalid), RangeError);
  f.setTime("2026-10-08T12:00:00+08:00");
  assert.equal(f.service.validateDate(), "2026-09-30", "Golden Week calendar must be respected");
  f.setTime(`${PAST_CALENDAR}T12:00:00+08:00`);
  assert.throws(() => f.service.validateDate(), RangeError);
});

test("production groups include the Jiuyang theme and retain their provider board identities", () => {
  const [theme] = CORE_GROUPS;
  assert.equal(theme.id, "yang");
  assert.equal(theme.index, null);
  assert.ok(theme.cores.some((stock) => stock.symbol === "sz002242"));
  const boards = CORE_GROUPS.filter((group) => group.index);
  assert.deepEqual(boards.flatMap((group) => group.cores.map((stock) => stock.symbol)).sort(), ["sh600825", "sh603278", "sh688836", "sz002724"]);
  assert.deepEqual(boards.map((group) => group.index.symbol), ["BK1090", "BK0486", "BK1460"]);
});

test("custom sample uses available stocks with equal weight and keeps its own cores separate", async () => {
  let indexCalls = 0;
  const f = fixture({
    groups: [{ ...groups[0], index: null }],
    fetchSectorDailyBarsImpl() { indexCalls++; },
    fetchDailyBarsImpl: async (symbol) => history(symbol, [
      bar("2026-11-05", 10),
      ...(symbol === "sz300718" ? [] : [bar("2026-11-06", symbol === "sz002896" ? 9 : 12)]),
    ]),
  });
  const data = await f.service.snapshot();
  const group = data.groups[0];
  assert.equal(indexCalls, 0);
  assert.equal(group.index, null);
  assert.equal(group.sampleBreadth.total, 4);
  assert.equal(group.sampleBreadth.valid, 3);
  assert.equal(group.sampleBreadth.up, 2);
  assert.equal(group.sampleBreadth.down, 1);
  assert.deepEqual(group.sampleTrend, []);
  assert.ok(Math.abs(group.sampleBreadth.averageChangePercent - 10) < 1e-9);
  assert.equal(group.breadth.valid, 1);
  assert.equal(group.breadth.total, 2);
  assert.ok(Math.abs(group.breadth.averageChangePercent + 10) < 1e-9);
  assert.ok([...group.cores, ...group.followers].every((stock) => stock.relativePercent === null));
  assert.equal(data.warnings.length, 1);
  assert.match(data.warnings[0], /长盛轴承/);
});

test("sample history holds equal opening amounts and stops at the first missing trading date", async () => {
  const f = fixture({
    groups: [{ ...groups[0], index: null, followers: [], cores: groups[0].cores }],
    fetchDailyBarsImpl: async (symbol) => history(symbol, symbol === "sh603278" ? [
      bar("2026-10-30", 10), bar("2026-11-02", 10), bar("2026-11-04", 10), bar("2026-11-05", 20), bar("2026-11-06", 10),
    ] : [
      bar("2026-10-30", 20), bar("2026-11-02", 20), bar("2026-11-03", 20), bar("2026-11-04", 20), bar("2026-11-05", 20), bar("2026-11-06", 20),
    ]),
  });
  const [group] = (await f.service.snapshot()).groups;
  assert.deepEqual(group.sampleTrend, [
    { date: "2026-11-04", changePercent: 0 },
    { date: "2026-11-05", changePercent: 50 },
    { date: "2026-11-06", changePercent: 0 },
  ]);
  assert.equal(group.sampleBreadth.averageChangePercent, -25);
});

test("historical cutoffs discard future/invalid bars, compute independent breadth and expose actual dates", async () => {
  const f = fixture({ fetchDailyBarsImpl: async (symbol) => history(symbol, [
    bar("2026-11-05", 10), bar("2026-11-06", symbol === "sz300718" ? 9 : 11),
    bar("2026-11-09", 50), { ...bar("2026-11-06", 99), high: 1 },
    bar("2026-99-99", 99), bar("2026-11-10", 99),
  ]) });
  const data = await f.service.snapshot({ date: "2026-11-06" });
  assert.equal(data.date, "2026-11-06");
  assert.equal(data.defaultDate, "2026-11-06");
  assert.equal(data.groups[0].cores[0].close, 11);
  assert.equal(data.groups[0].cores[0].asOfDate, "2026-11-06");
  assert.equal(data.groups[0].cores[0].previousDate, "2026-11-05");
  assert.ok(Math.abs(data.groups[0].cores[0].relativePercent - 5) < 1e-9);
  assert.deepEqual(data.groups[0].cores[0].bars.map((item) => item.date), ["2026-11-05", "2026-11-06"]);
  const { breadth, followers } = data.groups[0];
  assert.equal(followers.length, 2, "core and duplicate samples excluded");
  assert.equal(breadth.up, 1);
  assert.equal(breadth.down, 1);
  assert.equal(breadth.flat, 0);
  assert.equal(breadth.valid, 2);
  assert.equal(breadth.total, 2);
  assert.ok(Math.abs(breadth.averageChangePercent) < 1e-9);
});

test("missing target and previous-trading-day bars never stand in for the selected day's return", async () => {
  const f = fixture({ fetchDailyBarsImpl: async (symbol) => history(symbol,
    symbol === "sz300718" ? [bar("2026-11-04", 10), bar("2026-11-06", 12)] : [bar("2026-11-04", 10), bar("2026-11-05", 11)]) });
  const data = await f.service.snapshot();
  const missing = data.groups[0].cores[0];
  assert.equal(missing.status, "missing");
  assert.equal(missing.asOfDate, "2026-11-05");
  assert.equal(missing.close, null);
  assert.equal(missing.changePercent, null);
  assert.equal(missing.relativePercent, null);
  const gap = data.groups[0].followers[1];
  assert.equal(gap.close, 12);
  assert.equal(gap.changePercent, null);
  assert.match(gap.error, /上一交易日/);
  assert.equal(data.groups[0].breadth.valid, 0);
  assert.equal(data.groups[0].breadth.averageChangePercent, null);
});

test("partial provider failure does not suppress usable stocks or invent index-relative returns", async () => {
  const f = fixture({ fetchSectorDailyBarsImpl: async () => { throw new Error("private transport detail"); } });
  const data = await f.service.snapshot();
  assert.equal(data.groups[0].index.status, "missing");
  assert.equal(data.groups[0].index.close, null);
  assert.deepEqual(data.groups[0].index.bars, []);
  assert.equal(data.groups[0].cores[0].close, 11);
  assert.equal(data.groups[0].cores[0].relativePercent, null);
  assert.equal(data.cache.state, "stale");
  assert.equal(data.cache.partial, true);
  assert.equal(data.cache.hasStale, false);
  assert.doesNotMatch(JSON.stringify(data), /private transport detail/);
});

test("stale cache survives failed updates, failures cool down, and returned values cannot mutate cache", async () => {
  let failing = false, calls = 0;
  const load = async (symbol) => { calls += 1; if (failing) throw new Error("unavailable"); return history(symbol); };
  const f = fixture({ fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  const original = await f.service.snapshot();
  assert.equal(calls, 5);
  original.groups[0].cores[0].bars[0].close = 999;
  const cached = await f.service.snapshot();
  assert.equal(cached.cache.state, "cached");
  assert.equal(cached.groups[0].cores[0].bars[0].close, 10);
  assert.equal(calls, 5);
  failing = true;
  f.setTime("2026-11-09T15:05:00+08:00"); // Monday's close has settled: every series is due again
  const friday = { date: "2026-11-06" };
  const stale = await f.service.snapshot(friday);
  assert.equal(calls, 10);
  assert.equal(stale.cache.state, "stale");
  assert.equal(stale.groups[0].cores[0].status, "stale");
  assert.equal(stale.groups[0].cores[0].close, 11);
  assert.equal(stale.groups[0].cores[0].receivedAt, cached.groups[0].cores[0].receivedAt);
  await f.service.snapshot(friday);
  assert.equal(calls, 10, "failure cooldown prevents repeated calls");
  f.advance(10_001);
  failing = false;
  await f.service.snapshot(friday);
  assert.equal(calls, 11, "the index failed once and is retried; the stocks failed in a row, so their source rests");
  f.advance(600_000);
  const recovered = await f.service.snapshot(friday);
  assert.equal(calls, 15);
  assert.equal(recovered.cache.state, "fresh");
  assert.equal(recovered.groups[0].cores[0].status, "ok");
});

// What a provider throws when the source answers with an HTTP error, as Tencent's firewall page does.
const refusal = () => Object.assign(new Error("腾讯行情 HTTP 501。"), { code: "PROVIDER_HTTP_ERROR" });

test("a source that refuses a request outright is left alone until its cool-down ends", async () => {
  const stockCalls = [];
  let refusing = true;
  const f = fixture({
    concurrency: 1,
    refusalCooldownMs: 600_000,
    fetchDailyBarsImpl: async (symbol) => { stockCalls.push(symbol); if (refusing) throw refusal(); return history(symbol); },
  });
  const first = await f.service.snapshot();
  assert.equal(stockCalls.length, 1, "after one refusal the other three stocks are not asked for");
  assert.equal(first.groups[0].index.status, "ok", "the index comes from another source and is still read");
  assert.equal(first.groups[0].cores[0].status, "missing");
  f.advance(60_000); // past each stock's own retry delay, inside the source's cool-down
  await f.service.snapshot();
  assert.equal(stockCalls.length, 1);
  f.advance(600_000);
  refusing = false;
  const recovered = await f.service.snapshot();
  assert.equal(stockCalls.length, 5, "once the cool-down ends every stock is read again");
  assert.equal(recovered.groups[0].cores[0].status, "ok");
  assert.equal(recovered.groups[0].cores[0].close, 11);
});

test("three failed reads in a row rest a source like a refusal; an answer in between clears the count", async () => {
  const down = new Set(["sh603278", "sz002896"]);
  const calls = [];
  const flaky = fixture({
    concurrency: 1,
    refusalCooldownMs: 600_000,
    fetchDailyBarsImpl: async (symbol) => { calls.push(symbol); if (down.has(symbol)) throw new TypeError("fetch failed"); return history(symbol); },
  });
  await flaky.service.snapshot();
  assert.equal(calls.length, 4, "failed, answered, failed, answered: never three in a row");
  flaky.advance(10_001);
  await flaky.service.snapshot();
  assert.equal(calls.length, 6, "each failed stock is retried after its own delay");

  const dead = [];
  const silent = fixture({
    concurrency: 1,
    refusalCooldownMs: 600_000,
    fetchDailyBarsImpl: async (symbol) => { dead.push(symbol); throw new TypeError("fetch failed"); },
  });
  const first = await silent.service.snapshot();
  assert.equal(dead.length, 3, "after three failures in a row the fourth stock is not asked for");
  assert.equal(first.groups[0].index.status, "ok", "the index source answered and is not rested");
  silent.advance(60_000);
  await silent.service.snapshot();
  assert.equal(dead.length, 3, "and nothing is asked again before the cool-down ends");
  silent.advance(600_000);
  await silent.service.snapshot();
  assert.equal(dead.length, 6, "after it, three more reads are tried");
});

test("one source is asked at most so many times in a window; the rest are read when the window has passed", async () => {
  const stockCalls = [];
  let indexCalls = 0;
  const f = fixture({
    maxReads: 2,
    readWindowMs: 60_000,
    fetchDailyBarsImpl: async (symbol) => { stockCalls.push(symbol); return history(symbol); },
    fetchSectorDailyBarsImpl: async (symbol) => { indexCalls += 1; return history(symbol, [bar("2026-11-05", 100), bar("2026-11-06", 105)]); },
  });
  const first = await f.service.snapshot();
  assert.deepEqual(stockCalls, ["sh603278", "sh688836"], "two of the four stocks, in the themes' order");
  assert.equal(indexCalls, 1, "the index source has a count of its own");
  assert.deepEqual(first.groups[0].cores.map((stock) => stock.status), ["ok", "ok"]);
  assert.deepEqual(first.groups[0].followers.map((stock) => stock.status), ["missing", "missing"], "the stocks left for later have no bars yet");
  f.advance(59_000);
  await f.service.snapshot();
  assert.equal(stockCalls.length, 2, "nothing more inside the window");
  f.advance(1_001);
  const second = await f.service.snapshot();
  assert.deepEqual(stockCalls.slice(2), ["sz002896", "sz300718"]);
  assert.deepEqual(second.groups[0].followers.map((stock) => stock.status), ["ok", "ok"]);
});

test("when a window cannot take every series, each theme's leaders are read before any follower", async () => {
  const calls = [];
  const two = [
    { id: "a", name: "甲", index: null, cores: [{ symbol: "sh603278", name: "大业股份" }], followers: [{ symbol: "sz002896", name: "中大力德" }, { symbol: "sz300718", name: "长盛轴承" }] },
    { id: "b", name: "乙", index: null, cores: [{ symbol: "sh688836", name: "宇树科技" }], followers: [{ symbol: "sz002050", name: "三花智控" }] },
  ];
  const f = fixture({ groups: two, maxReads: 2, readWindowMs: 60_000, fetchDailyBarsImpl: async (symbol) => { calls.push(symbol); return history(symbol); } });
  await f.service.snapshot();
  assert.deepEqual(calls, ["sh603278", "sh688836"]);
});

test("a read that fails counts against the window too", async () => {
  const calls = [];
  const f = fixture({
    maxReads: 2,
    readWindowMs: 60_000,
    fetchDailyBarsImpl: async (symbol) => { calls.push(symbol); throw new Error("unavailable"); },
  });
  await f.service.snapshot();
  f.advance(10_001); // past each stock's own retry delay, inside the window
  await f.service.snapshot();
  assert.equal(calls.length, 2);
  f.advance(60_000);
  await f.service.snapshot();
  assert.equal(calls.length, 4);
});

test("bars read before a source started refusing are still served, as stale, during its cool-down", async () => {
  const stockCalls = [];
  let refusing = false, indexCalls = 0, indexDown = false;
  const f = fixture({
    concurrency: 1,
    refusalCooldownMs: 600_000,
    fetchDailyBarsImpl: async (symbol) => { stockCalls.push(symbol); if (refusing) throw refusal(); return history(symbol); },
    fetchSectorDailyBarsImpl: async (symbol) => {
      indexCalls += 1;
      if (indexDown) throw new Error("socket closed");
      return history(symbol, [bar("2026-11-05", 100), bar("2026-11-06", 105)]);
    },
  });
  const friday = { date: "2026-11-06" };
  await f.service.snapshot(friday);
  assert.equal(stockCalls.length, 4);
  refusing = true;
  indexDown = true;
  f.setTime("2026-11-09T15:05:00+08:00"); // Monday's close has settled: every series is due again
  const during = await f.service.snapshot(friday);
  assert.equal(stockCalls.length, 5, "one refusal, then the other three are not asked for");
  for (const stock of [...during.groups[0].cores, ...during.groups[0].followers]) {
    assert.equal(stock.status, "stale", stock.symbol);
    assert.equal(stock.close, 11, stock.symbol);
    assert.ok(stock.error, `${stock.symbol} says its update failed`);
  }
  assert.equal(during.cache.hasStale, true);
  indexDown = false;
  f.advance(10_001); // past the index's own retry delay, inside the stock source's cool-down
  const later = await f.service.snapshot(friday);
  assert.equal(stockCalls.length, 5, "the stock source is still cooling down");
  assert.equal(indexCalls, 3, "the index source never refused, so its series is retried as usual");
  assert.equal(later.groups[0].index.status, "ok");
});

test("series already read are not asked for again until the next session's close has settled", async () => {
  let calls = 0;
  const load = async (symbol) => { calls += 1; return history(symbol); };
  const f = fixture({ fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  await f.service.snapshot();
  assert.equal(calls, 5);
  f.setTime("2026-11-09T15:04:59+08:00"); // five hours on, Monday's close not settled yet
  const sameDay = await f.service.snapshot();
  assert.equal(calls, 5, "Friday's bars cannot have changed");
  assert.equal(sameDay.cache.state, "cached");
  f.setTime("2026-11-09T15:05:00+08:00");
  await f.service.snapshot();
  assert.equal(calls, 10, "every series is read once Monday's close has settled");
  f.setTime("2026-11-10T14:00:00+08:00");
  await f.service.snapshot();
  assert.equal(calls, 10, "and not again before Tuesday's close");
});

test("a bar read while its day was still trading is not kept as that day's bar", async () => {
  let failing = false;
  const withMonday = (symbol) => history(symbol, [bar("2026-11-05", 10), bar("2026-11-06", 11), bar("2026-11-09", 12)]);
  const f = fixture({ fetchDailyBarsImpl: async (symbol) => { if (failing) throw new Error("unavailable"); return withMonday(symbol); } });
  await f.service.snapshot(); // Monday 10:00: the source already shows a bar for Monday
  failing = true;
  f.setTime("2026-11-09T15:05:00+08:00");
  const monday = await f.service.snapshot();
  assert.equal(monday.date, "2026-11-09");
  const [core] = monday.groups[0].cores;
  assert.equal(core.status, "missing", "the morning's price is not Monday's close");
  assert.equal(core.close, null);
  assert.equal(core.changePercent, null);
  assert.deepEqual(core.bars.map((item) => item.date), ["2026-11-05", "2026-11-06"]);
});

// A stand-in for the file the server keeps daily bars in.
const memoryCache = (saved = null) => ({
  saved,
  writes: 0,
  read() { return this.saved; },
  write(value) { this.saved = JSON.parse(JSON.stringify(value)); this.writes += 1; },
});

test("bars read in one run are served in the next without asking the source again", async () => {
  const barCache = memoryCache();
  const before = await fixture({ barCache }).service.snapshot();
  assert.equal(barCache.writes, 1, "one save for the whole snapshot");
  let calls = 0;
  const load = async (symbol) => { calls += 1; return history(symbol); };
  const next = fixture({ barCache, fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  const after = await next.service.snapshot();
  assert.equal(calls, 0);
  assert.equal(after.cache.state, "cached");
  assert.equal(after.groups[0].cores[0].close, 11);
  assert.equal(after.groups[0].index.close, 105);
  assert.equal(after.groups[0].cores[0].receivedAt, before.groups[0].cores[0].receivedAt);
  assert.equal(barCache.writes, 1, "nothing new to save");
});

test("bars saved before the latest settled close are read from the source again", async () => {
  const barCache = memoryCache();
  await fixture({ barCache }).service.snapshot(); // saved on Monday morning
  let calls = 0;
  const load = async (symbol) => { calls += 1; return history(symbol); };
  const evening = fixture({ barCache, fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  evening.setTime("2026-11-09T15:05:00+08:00");
  await evening.service.snapshot();
  assert.equal(calls, 5);
});

test("a saved file that cannot be used is ignored; a save that fails is reported, not thrown", async () => {
  const unusable = [
    { v: 2, entries: {} },
    { v: 1, entries: { "stock:sh603278": { receivedAt: "yesterday", data: { bars: [], adjustment: "qfq", sourceUrl: null } } } },
    { v: 1, entries: { "stock:sh603278": { receivedAt: 1, data: { bars: [{ date: "2026-11-06", close: -1, volumeShares: 0 }], adjustment: "qfq", sourceUrl: null } } } },
    [],
    "x",
  ];
  for (const saved of unusable) {
    let calls = 0;
    const load = async (symbol) => { calls += 1; return history(symbol); };
    const f = fixture({ barCache: memoryCache(saved), fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
    const data = await f.service.snapshot();
    assert.equal(calls, 5, JSON.stringify(saved));
    assert.equal(data.groups[0].cores[0].close, 11);
  }
  const broken = { read() { throw new SyntaxError("Unexpected end of JSON input"); }, write() { throw new Error("EACCES"); } };
  const data = await fixture({ barCache: broken }).service.snapshot();
  assert.equal(data.groups[0].cores[0].close, 11);
  assert.equal(data.cache.state, "fresh");
  assert.equal(data.warnings.length, 1, "the page is told the bars were not saved");
});

test("the saved file holds the series of the current themes only", async () => {
  const barCache = memoryCache();
  let list = groups;
  const f = fixture({ groups: () => list, barCache });
  await f.service.snapshot();
  assert.deepEqual(Object.keys(barCache.saved.entries).sort(), ["index:BK1090", "stock:sh603278", "stock:sh688836", "stock:sz002896", "stock:sz300718"]);
  list = [{ ...groups[0], index: null, followers: [{ symbol: "sz002050", name: "三花智控" }] }];
  await f.service.snapshot();
  assert.deepEqual(Object.keys(barCache.saved.entries).sort(), ["stock:sh603278", "stock:sh688836", "stock:sz002050"]);
});

test("a store keeps the bars in daily-bars.json, and a second run reads them from there", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "bars-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "workbench");
  await fixture({ barCache: barCacheIn(() => createStore({ dir })) }).service.snapshot();
  assert.equal(existsSync(join(dir, "daily-bars.json")), true);
  let calls = 0;
  const load = async (symbol) => { calls += 1; return history(symbol); };
  const restarted = fixture({ barCache: barCacheIn(() => createStore({ dir })), fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  const data = await restarted.service.snapshot();
  assert.equal(calls, 0);
  assert.equal(data.groups[0].cores[0].close, 11);
});

test("concurrent snapshots coalesce per resource and preserve the upstream concurrency bound", async () => {
  let running = 0, maxRunning = 0, calls = 0;
  const load = async (symbol) => {
    calls += 1; running += 1; maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    return history(symbol);
  };
  const f = fixture({ fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load, concurrency: 2 });
  const [first, second] = await Promise.all([f.service.snapshot(), f.service.snapshot()]);
  assert.equal(calls, 5);
  assert.equal(maxRunning, 2);
  assert.equal(first.groups[0].cores[0].close, second.groups[0].cores[0].close);
});

test("complete outage returns null values and no synthetic bars", async () => {
  const load = async () => { throw new Error("unavailable"); };
  const f = fixture({ fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load });
  const data = await f.service.snapshot();
  assert.equal(data.cache.state, "unavailable");
  assert.equal(data.receivedAt, null);
  assert.equal(data.groups[0].breadth.valid, 0);
  for (const item of [data.groups[0].index, ...data.groups[0].cores, ...data.groups[0].followers]) {
    assert.equal(item.close, null);
    assert.equal(item.changePercent, null);
    assert.deepEqual(item.bars, []);
  }
});

test("groups given as a function are read on every snapshot, so an edited list is served at once", async () => {
  const current = structuredClone(groups);
  let asked = 0;
  const requested = [];
  const f = fixture({
    groups: () => (asked += 1, current),
    fetchDailyBarsImpl: async (symbol) => (requested.push(symbol), history(symbol)),
  });
  assert.equal(asked, 0, "building the service does not read the list");
  const first = await f.service.snapshot();
  assert.equal(asked, 1);
  assert.equal(first.groups[0].followers.some((stock) => stock.symbol === "sz002050"), false);
  assert.equal(requested.includes("sz002050"), false);

  current[0].followers.push({ symbol: "sz002050", name: "三花智控" });
  requested.length = 0;
  const second = await f.service.snapshot();
  assert.equal(asked, 2);
  const added = second.groups[0].followers.find((stock) => stock.symbol === "sz002050");
  assert.equal(added?.name, "三花智控");
  assert.equal(added.close, 11);
  assert.equal(second.groups[0].breadth.total, 3);
  // Only the new stock is fetched; the others are still inside their cache window.
  assert.deepEqual(requested, ["sz002050"]);

  current[0].followers.push({ symbol: "sh689009", name: "九号公司" });
  await assert.rejects(() => f.service.snapshot(), RangeError, "a list that breaks the rules is refused at snapshot time");
});

test("a groups function that returns no groups gives a fresh empty snapshot without fetching; a fixed empty list is still refused", async () => {
  let fetches = 0;
  const count = async () => { fetches += 1; };
  const f = fixture({ groups: () => [], fetchDailyBarsImpl: count, fetchSectorDailyBarsImpl: count });
  const data = await f.service.snapshot();
  assert.equal(fetches, 0);
  assert.deepEqual(data.groups, []);
  assert.deepEqual(data.warnings, []);
  assert.equal(data.date, "2026-11-06");
  // Nothing is missing from an empty list: it is fresh as of now.
  assert.deepEqual(data.cache, { state: "fresh", partial: false, hasStale: false });
  assert.equal(data.receivedAt, "2026-11-09T02:00:00.000Z");
  assert.equal(data.servedAt, data.receivedAt);
  assert.throws(() => fixture({ groups: [] }), RangeError);
});

test("the board takes up to 16 themes and 192 series; one theme or one series more is refused", () => {
  assert.deepEqual([MAX_SECTOR_GROUPS, MAX_SECTOR_RESOURCES], [16, 192]);
  const stock = (n) => ({ symbol: `sz00${1000 + n}`, name: `股${n}` });
  const theme = (i, stocks) => ({ id: `t${i}`, name: `题材${i}`, index: null, cores: stocks.slice(0, 1), followers: stocks.slice(1) });
  // 16 themes of 12 different stocks: 192 series.
  const sixteen = Array.from({ length: 16 }, (_, i) => theme(i, Array.from({ length: 12 }, (_, j) => stock(i * 12 + j))));
  assert.doesNotThrow(() => createCoreSectorService({ groups: sixteen }));
  // A 17th theme of a stock already in the list adds no series, and is still one theme too many.
  assert.throws(() => createCoreSectorService({ groups: [...sixteen, theme(16, [stock(0)])] }), /Invalid core-sector groups/);
  const over = structuredClone(sixteen);
  over[15].followers.push(stock(500));
  assert.throws(() => createCoreSectorService({ groups: over }), /too large/);
});

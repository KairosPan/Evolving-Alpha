import test from "node:test";
import assert from "node:assert/strict";
import { createCoreSectorService } from "../core-sector-service.mjs";
import { CORE_GROUPS } from "../core-sector-config.mjs";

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
  f.setTime("2026-11-09T14:59:59+08:00");
  assert.equal(f.service.validateDate(), "2026-11-06");
  f.setTime("2026-11-09T15:00:00+08:00");
  assert.equal(f.service.validateDate(), "2026-11-09");
  for (const invalid of ["2026-11-07", "2026-11-10", "2026-02-30", "2026-07-01", "2026-10-01", "2026-11-06T00:00Z", null, 20261106])
    assert.throws(() => f.service.validateDate(invalid), RangeError);
  f.setTime("2026-10-08T12:00:00+08:00");
  assert.equal(f.service.validateDate(), "2026-09-30", "Golden Week calendar must be respected");
  f.setTime("2027-01-04T12:00:00+08:00");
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
  const f = fixture({ fetchDailyBarsImpl: load, fetchSectorDailyBarsImpl: load, ttlMs: 1000 });
  const original = await f.service.snapshot();
  assert.equal(calls, 5);
  original.groups[0].cores[0].bars[0].close = 999;
  const cached = await f.service.snapshot();
  assert.equal(cached.cache.state, "cached");
  assert.equal(cached.groups[0].cores[0].bars[0].close, 10);
  assert.equal(calls, 5);
  failing = true;
  f.advance(1001);
  const stale = await f.service.snapshot();
  assert.equal(calls, 10);
  assert.equal(stale.cache.state, "stale");
  assert.equal(stale.groups[0].cores[0].status, "stale");
  assert.equal(stale.groups[0].cores[0].close, 11);
  assert.equal(stale.groups[0].cores[0].receivedAt, cached.groups[0].cores[0].receivedAt);
  await f.service.snapshot();
  assert.equal(calls, 10, "failure cooldown prevents repeated calls");
  f.advance(10_001);
  failing = false;
  const recovered = await f.service.snapshot();
  assert.equal(calls, 15);
  assert.equal(recovered.cache.state, "fresh");
  assert.equal(recovered.groups[0].cores[0].status, "ok");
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

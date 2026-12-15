import test from "node:test";
import assert from "node:assert/strict";
import { createDayBook, dayRecordOf } from "../role-days.mjs";

const memoryStore = (initial = null) => {
  const files = new Map(initial ? [["role-days.json", initial]] : []);
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback), writeJson: (name, value) => files.set(name, structuredClone(value)) };
};
const pools = {
  up: { total: 37, truncated: false, stocks: [
    { symbol: "sz002268", name: "电科网安", streak: 2, brokenCount: 0, firstSealTime: 92500, lastSealTime: 92500, boardType: "一字板", reason: "后量子密码+央企背景", turnoverPercent: 5, sealAmount: 10, floatCap: 20 },
    { symbol: "sz002017", streak: 1, brokenCount: 2, firstSealTime: 132300, lastSealTime: null, boardType: null },
  ] },
  broken: { total: 12, symbols: ["sh603232"] },
  down: { total: 57, symbols: ["sz000555"] },
};

test("a day's record keeps who sealed and how, who touched, who closed at the limit-down, and the counts", () => {
  assert.deepEqual(dayRecordOf(pools), {
    up: { sz002268: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板", n: "电科网安", r: "后量子密码+央企背景", o: 5, a: 10, c: 20 }, sz002017: { s: 1, b: 2, f: 132300, l: null, t: null, n: null, r: null, o: null, a: null, c: null } },
    broken: ["sh603232"], down: ["sz000555"], totals: { up: 37, broken: 12, down: 57 }, truncated: false, reasons: true, facts: true,
  });
});

test("a day kept before reasons were is asked for its limit-up pool once more, and keeps the rest", async () => {
  const old = { up: { sz002268: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" } }, broken: ["sh603232"], down: ["sz000555"], totals: { up: 36, broken: 12, down: 57 }, truncated: false };
  const store = memoryStore({ v: 1, asked: 3, days: { "2026-12-04": old, "2026-12-05": dayRecordOf(pools) } });
  const asks = [];
  let fail = true;
  const book = createDayBook({
    getStore: () => store, now: () => new Date(0), sleep: async () => {}, retryMs: 0,
    fetchDay: async (kind, ymd) => { asks.push(`${ymd} ${kind}`); if (fail) throw new Error("没回应"); return pools[kind]; },
  });
  // The old record still serves while its reasons are missing.
  assert.equal(book.days().get("2026-12-04").reasons, undefined);
  await book.fill(["2026-12-04", "2026-12-05"]);
  assert.deepEqual(asks, ["20261204 up"]);
  assert.deepEqual(book.days().get("2026-12-04"), old, "a failed ask leaves the old record as it was");
  fail = false;
  await book.fill(["2026-12-04", "2026-12-05"]);
  assert.deepEqual(asks, ["20261204 up", "20261204 up"], "one ask; the day that has reasons is not asked again");
  assert.deepEqual(book.days().get("2026-12-04"), {
    up: { sz002268: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板", n: "电科网安", r: "后量子密码+央企背景", o: 5, a: 10, c: 20 } },
    broken: ["sh603232"], down: ["sz000555"], totals: { up: 36, broken: 12, down: 57 }, truncated: false, reasons: true, facts: true,
  });
  await book.fill(["2026-12-04"]);
  assert.equal(asks.length, 2);
});

test("filling asks three pools a day, oldest day first, spaced out, and keeps each day once all three answered", async () => {
  const store = memoryStore();
  const asks = [], slept = [];
  let clock = 0;
  const book = createDayBook({
    getStore: () => store, now: () => new Date(clock), spacingMs: 30_000,
    sleep: async (ms) => { slept.push(ms); clock += ms; },
    fetchDay: async (kind, ymd) => { asks.push(`${ymd} ${kind}`); return pools[kind]; },
  });
  await book.fill(["2026-12-04", "2026-12-03", "bad"]);
  assert.deepEqual(asks, ["20261203 up", "20261203 broken", "20261203 down", "20261204 up", "20261204 broken", "20261204 down"]);
  assert.deepEqual(slept, Array(5).fill(30_000));
  assert.deepEqual([...book.days().keys()], ["2026-12-03", "2026-12-04"]);
  assert.equal(store.files.get("role-days.json").asked, 6);
  // A day kept is never asked again.
  await book.fill(["2026-12-03", "2026-12-04"]);
  assert.equal(asks.length, 6);
  assert.deepEqual(book.status(), { filling: false, asked: 6, kept: 2, retryAt: null });
});

test("a failed ask stops the filling, keeps no half day, and waits before trying again", async () => {
  const store = memoryStore();
  let clock = 1_000_000, fail = true;
  const asks = [];
  const book = createDayBook({
    getStore: () => store, now: () => new Date(clock), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async (kind, ymd) => { asks.push(`${ymd} ${kind}`); if (fail && kind === "broken") throw Object.assign(new Error("同花顺没回应，先停一会儿。"), { code: "POOL_COOLING" }); return pools[kind]; },
  });
  await book.fill(["2026-12-03", "2026-12-04"]);
  assert.deepEqual(asks, ["20261203 up", "20261203 broken"]);
  assert.equal(book.days().size, 0);
  fail = false;
  await book.fill(["2026-12-03"]);
  assert.equal(asks.length, 2, "not before the wait is over");
  clock += 60_000;
  await book.fill(["2026-12-03"]);
  assert.deepEqual([...book.days().keys()], ["2026-12-03"]);
});

test("only the last days are kept; without a source nothing is asked; a damaged file is an empty book", async () => {
  const days = Object.fromEntries(["2026-12-01", "2026-12-02", "2026-12-03"].map((date) => [date, dayRecordOf(pools)]));
  const store = memoryStore({ v: 1, asked: 9, days });
  const book = createDayBook({ getStore: () => store, keep: 2, sleep: async () => {}, fetchDay: async (kind) => pools[kind] });
  await book.fill(["2026-12-04"]);
  assert.deepEqual(Object.keys(store.files.get("role-days.json").days), ["2026-12-03", "2026-12-04"]);
  assert.equal(store.files.get("role-days.json").asked, 12);
  const idle = createDayBook({ getStore: () => memoryStore() });
  await idle.fill(["2026-12-04"]);
  assert.equal(idle.days().size, 0);
  const broken = createDayBook({ getStore: () => memoryStore({ v: 1, days: { "2026-12-04": { up: "x" } } }) });
  assert.equal(broken.days().size, 0);
});

test("a day record keeps each stock's reasons", () => {
  const record = dayRecordOf({ up: { total: 1, stocks: [{ symbol: "sh600797", streak: 3, brokenCount: 0, firstSealTime: 92500, lastSealTime: 92500, boardType: "一字板", reasons: ["DeepSeek概念", "华为昇腾"] }] }, broken: { symbols: [] }, down: { symbols: [] } });
  assert.equal(record.up.sh600797.r, "DeepSeek概念+华为昇腾");
  assert.equal(record.reasons, true);
  const bare = dayRecordOf({ up: { total: 2, stocks: [{ symbol: "sh600797", streak: 1, reasons: [] }, { symbol: "sz000001", streak: 1, reasons: ["x"] }] }, broken: {}, down: {} });
  assert.equal(bare.up.sh600797.r, null, "no reasons");
  assert.equal(bare.up.sz000001.r, "x");
});

test("a day kept without reasons gets its limit-up pool asked once more, and only that pool", async () => {
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: "一字板" }, sz000001: { s: 1, b: 0, f: 93000, l: 93000, t: null } }, broken: ["sh603232"], down: [], totals: { up: 2, broken: 1, down: 0 }, truncated: false };
  const store = memoryStore({ v: 1, asked: 3, days: { "2026-12-11": old } });
  const asked = [];
  let clock = 1_000_000, fail = true;
  const book = createDayBook({
    getStore: () => store, now: () => new Date(clock), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async (kind, ymd) => {
      asked.push([kind, ymd]);
      if (fail) throw new Error("同花顺没回应");
      return { total: 2, stocks: [{ symbol: "sh600797", streak: 2, reasons: ["华为昇腾"] }, { symbol: "sz000001", streak: 1, reasons: [] }] };
    },
  });
  assert.equal(book.reasonsOf("2026-12-11"), null);
  assert.equal(book.reasonsOf("2026-12-10"), null, "a day not kept");
  await book.fill(["2026-12-11"]);
  assert.deepEqual(asked, [["up", "20261211"]]);
  assert.equal(book.reasonsOf("2026-12-11"), null, "a failed top-up leaves the record untouched");
  assert.deepEqual(book.days().get("2026-12-11"), old);
  fail = false;
  await book.fill(["2026-12-11"]);
  assert.equal(asked.length, 1, "not before the wait is over");
  clock += 60_000;
  await book.fill(["2026-12-11"]);
  assert.deepEqual(asked.at(-1), ["up", "20261211"]);
  assert.equal(asked.length, 2);
  assert.deepEqual(book.reasonsOf("2026-12-11").get("sh600797"), ["华为昇腾"]);
  assert.equal(book.reasonsOf("2026-12-11").has("sz000001"), false);
  const kept = book.days().get("2026-12-11");
  assert.equal(kept.up.sh600797.s, 3, "the kept streak stays");
  assert.equal(kept.up.sh600797.f, 92500);
  assert.equal(kept.up.sz000001.r, null);
  assert.deepEqual(kept.broken, ["sh603232"]);
  await book.fill(["2026-12-11"]);
  assert.equal(asked.length, 2, "topped up once");
});

test("a pool without any reasons never marks a day complete", async () => {
  const bare = { total: 1, stocks: [{ symbol: "sh600797", streak: 2, reasons: [] }] };
  assert.equal(dayRecordOf({ up: bare, broken: {}, down: {} }).reasons, undefined);
  assert.equal(dayRecordOf({ up: { total: 0, stocks: [] }, broken: {}, down: {} }).reasons, true, "an empty pool is complete as it is");
  // A fresh day whose up pool carries no reasons is kept, but reasonsOf says null.
  const store = memoryStore();
  const book = createDayBook({ getStore: () => store, sleep: async () => {}, fetchDay: async (kind) => (kind === "up" ? bare : { total: 0, symbols: [] }) });
  await book.fill(["2026-12-11"]);
  assert.equal(book.days().get("2026-12-11").up.sh600797.s, 2);
  assert.equal(book.reasonsOf("2026-12-11"), null);
  // A top-up that returns no reasons is counted on the day; the wait applies before the next try.
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: null } }, broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false };
  let clock = 0, asks = 0;
  const topped = createDayBook({
    getStore: () => memoryStore({ v: 1, asked: 0, days: { "2026-12-10": old } }), now: () => new Date(clock), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async () => { asks += 1; return bare; },
  });
  await topped.fill(["2026-12-10"]);
  assert.equal(asks, 1);
  assert.deepEqual(topped.days().get("2026-12-10"), { ...withNulls(old), rt: 1 });
  assert.equal(topped.reasonsOf("2026-12-10"), null);
  assert.equal(topped.status().retryAt, 60_000);
  await topped.fill(["2026-12-10"]);
  assert.equal(asks, 1, "not before the wait is over");
});

test("a top-up that returns an empty pool for a day with up stocks gives the day nothing", async () => {
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: null } }, broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false };
  const store = memoryStore({ v: 1, asked: 0, days: { "2026-12-10": old } });
  const book = createDayBook({ getStore: () => store, now: () => new Date(0), sleep: async () => {}, retryMs: 60_000, fetchDay: async () => ({ total: 0, stocks: [] }) });
  await book.fill(["2026-12-10"]);
  assert.deepEqual(book.days().get("2026-12-10"), { ...withNulls(old), rt: 1 });
  assert.equal(book.reasonsOf("2026-12-10"), null);
  assert.equal(book.status().retryAt, 60_000);
});

const withNulls = (record) => ({ ...record, up: Object.fromEntries(Object.entries(record.up).map(([symbol, entry]) => [symbol, { ...entry, n: entry.n ?? null, r: entry.r ?? null, o: null, a: null, c: null }])) });
const bareDay = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: null } }, broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false };

test("a day whose top-up keeps coming back without reasons does not hold newer days back, and is given up after three tries", async () => {
  const store = memoryStore({ v: 1, asked: 0, days: { "2026-12-10": bareDay } });
  const asked = [];
  let clock = 0;
  const book = createDayBook({
    getStore: () => store, now: () => new Date(clock), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async (kind, ymd) => {
      asked.push([kind, ymd]);
      if (ymd === "20261210") return { total: 1, stocks: [{ symbol: "sh600797", streak: 3, reasons: [] }] };
      return kind === "up" ? pools.up : pools[kind];
    },
  });
  await book.fill(["2026-12-10", "2026-12-11"]);
  assert.deepEqual(asked, [["up", "20261210"], ["up", "20261211"], ["broken", "20261211"], ["down", "20261211"]], "the newer day is asked after the reasonless answer");
  assert.deepEqual(book.reasonsOf("2026-12-11").get("sz002268"), ["后量子密码", "央企背景"]);
  assert.equal(book.days().get("2026-12-10").rt, 1);
  for (let i = 0; i < 4; i += 1) { clock += 60_000; await book.fill(["2026-12-10", "2026-12-11"]); }
  assert.equal(asked.filter(([, ymd]) => ymd === "20261210").length, 3, "three tries, then the day is left");
  assert.equal(book.days().get("2026-12-10").rt, 3);
  assert.equal(book.reasonsOf("2026-12-10"), null);
});

test("a failed top-up ask still stops the filling", async () => {
  const store = memoryStore({ v: 1, asked: 0, days: { "2026-12-10": bareDay } });
  const asked = [];
  const book = createDayBook({
    getStore: () => store, now: () => new Date(0), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async (kind, ymd) => { asked.push([kind, ymd]); throw new Error("同花顺没回应"); },
  });
  await book.fill(["2026-12-10", "2026-12-11"]);
  assert.deepEqual(asked, [["up", "20261210"]]);
  assert.equal("rt" in book.days().get("2026-12-10"), false);
});

test("one fill tops up at most five days", async () => {
  const days = Object.fromEntries(["01", "02", "03", "04", "07", "08", "09"].map((d) => [`2026-12-${d}`, structuredClone(bareDay)]));
  const store = memoryStore({ v: 1, asked: 0, days });
  const asked = [];
  const book = createDayBook({
    getStore: () => store, now: () => new Date(0), sleep: async () => {},
    fetchDay: async (kind, ymd) => { asked.push(ymd); return { total: 1, stocks: [{ symbol: "sh600797", streak: 3, reasons: ["算力"], turnoverPercent: 5 }] }; },
  });
  await book.fill(Object.keys(days));
  assert.deepEqual(asked, ["20261201", "20261202", "20261203", "20261204", "20261207"]);
  await book.fill(Object.keys(days));
  assert.deepEqual(asked.slice(5), ["20261208", "20261209"], "the rest on the next fill");
});

test("a day record keeps turnover, seal amount and float cap, and says so", () => {
  const record = dayRecordOf({ up: { total: 1, stocks: [{ symbol: "sh600797", name: "浙大网新", streak: 3, reason: "华为昇腾",
    turnoverPercent: 19.2, sealAmount: 8775885, floatCap: 3294629100 }] }, broken: {}, down: {} });
  assert.deepEqual([record.up.sh600797.o, record.up.sh600797.a, record.up.sh600797.c], [19.2, 8775885, 3294629100]);
  assert.equal(record.facts, true);
  const bare = dayRecordOf({ up: { total: 1, stocks: [{ symbol: "sh600797", streak: 1, reason: "x" }] }, broken: {}, down: {} });
  assert.deepEqual([bare.up.sh600797.o, bare.up.sh600797.a, bare.up.sh600797.c], [null, null, null]);
  assert.equal(bare.facts, undefined, "a pool that gave none of the three is not marked");
  assert.equal(dayRecordOf({ up: { total: 0, stocks: [] }, broken: {}, down: {} }).facts, true, "an empty pool is complete");
});

test("a day kept with reasons but without the three facts is topped up once, and keeps its streaks", async () => {
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: "一字板", n: "浙大网新", r: "华为昇腾" } },
    broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false, reasons: true };
  const store = memoryStore({ v: 1, asked: 3, days: { "2026-12-11": old } });
  const asked = [];
  const book = createDayBook({ getStore: () => store, now: () => new Date(0), sleep: async () => {}, retryMs: 0,
    fetchDay: async (kind, ymd) => { asked.push(`${ymd} ${kind}`);
      return { total: 1, stocks: [{ symbol: "sh600797", name: "浙大网新", streak: 2, reason: "华为昇腾", turnoverPercent: 4.5, sealAmount: 100, floatCap: 200 }] }; } });
  await book.fill(["2026-12-11"]);
  assert.deepEqual(asked, ["20261211 up"]);
  const kept = book.days().get("2026-12-11");
  assert.deepEqual([kept.up.sh600797.s, kept.up.sh600797.o, kept.up.sh600797.a, kept.up.sh600797.c, kept.facts], [3, 4.5, 100, 200, true]);
  await book.fill(["2026-12-11"]);
  assert.equal(asked.length, 1, "not asked again");
});

test("a top-up whose pool has reasons but no facts keeps the reasons, counts a try, and is given up after three", async () => {
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: null } }, broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false };
  const store = memoryStore({ v: 1, asked: 0, days: { "2026-12-10": old } });
  let clock = 0, asks = 0;
  const book = createDayBook({ getStore: () => store, now: () => new Date(clock), sleep: async () => {}, retryMs: 60_000,
    fetchDay: async () => { asks += 1; return { total: 1, stocks: [{ symbol: "sh600797", streak: 3, reason: "算力" }] }; } });
  for (let i = 0; i < 5; i += 1) { await book.fill(["2026-12-10"]); clock += 60_000; }
  const kept = book.days().get("2026-12-10");
  assert.equal(asks, 3);
  assert.deepEqual([kept.reasons, kept.facts, kept.rt, kept.up.sh600797.r, kept.up.sh600797.o], [true, undefined, 3, "算力", null]);
});

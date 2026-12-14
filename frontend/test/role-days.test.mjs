import test from "node:test";
import assert from "node:assert/strict";
import { createDayBook, dayRecordOf } from "../role-days.mjs";

const memoryStore = (initial = null) => {
  const files = new Map(initial ? [["role-days.json", initial]] : []);
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback), writeJson: (name, value) => files.set(name, structuredClone(value)) };
};
const pools = {
  up: { total: 37, truncated: false, stocks: [
    { symbol: "sz002268", streak: 2, brokenCount: 0, firstSealTime: 92500, lastSealTime: 92500, boardType: "一字板" },
    { symbol: "sz002017", streak: 1, brokenCount: 2, firstSealTime: 132300, lastSealTime: null, boardType: null },
  ] },
  broken: { total: 12, symbols: ["sh603232"] },
  down: { total: 57, symbols: ["sz000555"] },
};

test("a day's record keeps who sealed and how, who touched, who closed at the limit-down, and the counts", () => {
  assert.deepEqual(dayRecordOf(pools), {
    up: { sz002268: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" }, sz002017: { s: 1, b: 2, f: 132300, l: null, t: null } },
    broken: ["sh603232"], down: ["sz000555"], totals: { up: 37, broken: 12, down: 57 }, truncated: false,
  });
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

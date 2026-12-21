// Tonghuashun writes a run as "N天M板" (M boards in the last N days), so a
// stock that sealed on an earlier day, missed a day, then went on a run reads
// "7天5板": its streak cannot be had from that alone. 2026-12-21: 国光电器
// (3 boards to 12-18, a board on 12-11 before that) sealed again, read as
// 1 board in the fallback pool, and the day's highest board fell from 4 to 3.
import test from "node:test";
import assert from "node:assert/strict";
import { parseThsLimitUpPool, streakOf } from "../ths-pool-provider.mjs";
import { createPoolSources, streakOnDay } from "../source-fallback.mjs";
import { createStrongestService, FROM_THS, streakGapNote } from "../strongest-service.mjs";

const NOW = () => new Date("2026-12-21T03:30:00Z"); // 11:30 Beijing, a Monday
const open = { run: (task) => task(), coolingUntil: () => null };
const row = (code, name, highDays) => ({ code, name, high_days: highDays, change_rate: 10, open_num: 5, first_limit_up_time: "1797477000" });
const payload = (info) => ({ status_code: 0, data: { page: { total: info.length }, info } });
// Kept day records (role-days.mjs), Tonghuashun's own streaks in them: 国光电器 reads 1 on each day of its run.
const up = (entries) => ({ up: Object.fromEntries(entries.map(([symbol, s]) => [symbol, { s }])), broken: [], down: [], totals: {} });
const DAYS = new Map([
  ["2026-12-11", up([["sz002045", 1]])],
  ["2026-12-14", up([])],
  ["2026-12-15", up([["sz000586", 1]])],
  ["2026-12-16", up([["sz002045", 1], ["sz000586", 2]])],
  ["2026-12-17", up([["sz002045", 1], ["sz000586", 3]])],
  ["2026-12-18", up([["sz002045", 1], ["sz000586", 4]])],
]);

function sources({ days = DAYS, info }) {
  return createPoolSources({
    primary: { gate: open, up: async () => { throw new Error("eastmoney down"); }, market: async () => { throw new Error("eastmoney down"); } },
    backup: { gate: open, up: async () => parseThsLimitUpPool(payload(info)), market: async () => ({ total: 0, quoteDate: null, symbols: [] }) },
    pastDays: () => days,
    now: NOW,
  });
}

test("a run Tonghuashun writes as N天M板 is marked as not known from it", () => {
  assert.equal(streakOf("7天5板"), 1);
  const [stock, first] = parseThsLimitUpPool(payload([row("002045", "国光电器", "7天5板"), row("600505", "西昌电力", "首板")])).stocks;
  assert.equal(stock.streak, 1);
  assert.equal(stock.streakBoards, 5, "at most this many boards in a row");
  assert.equal(first.streakBoards, undefined);
});

test("a stock's streak on a kept day is counted back through the days before it", () => {
  assert.deepEqual(streakOnDay("sz002045", "2026-12-18", DAYS), { streak: 3, sure: true });
  assert.deepEqual(streakOnDay("sz000586", "2026-12-18", DAYS), { streak: 4, sure: true }, "a streak the source said is taken as said");
  assert.deepEqual(streakOnDay("sh600000", "2026-12-18", DAYS), { streak: 0, sure: true });
  assert.equal(streakOnDay("sz002045", "2026-12-21", DAYS), null, "a day not kept");
  const gap = new Map([...DAYS].filter(([date]) => date !== "2026-12-16"));
  assert.deepEqual(streakOnDay("sz002045", "2026-12-18", gap), { streak: 2, sure: false }, "a day missing in the run: at least what was counted");
});

test("sealed again after breaks, 3 boards the day before: the fallback pool counts 4", async () => {
  const pool = await sources({ info: [row("002045", "国光电器", "7天5板"), row("000586", "汇源通信", "5天5板"), row("600505", "西昌电力", "首板")] }).up("20261221");
  assert.equal(pool.source, "ths");
  assert.deepEqual(pool.stocks.map((stock) => [stock.symbol, stock.streak]), [["sz002045", 4], ["sz000586", 5], ["sh600505", 1]]);
  assert.equal(pool.streakGaps, 0);
  assert.equal(pool.stocks[0].streakBoards, undefined, "settled: the mark is gone");
});

test("the pool's highest board is 4 with it, and nothing is said of streaks counted as 1", async () => {
  const made = sources({ info: [row("002045", "国光电器", "7天5板"), row("600505", "西昌电力", "首板")] });
  const service = createStrongestService({ now: NOW, fetchPoolImpl: made.up });
  const snap = await service.snapshot();
  const streaks = snap.groups.flatMap((group) => group.members.map((stock) => stock.streak));
  assert.equal(Math.max(...streaks), 4);
  assert.equal(snap.streakGaps, undefined, "none to say");
  assert.equal(snap.message, FROM_THS);
  assert.doesNotMatch(snap.message, /按 1 算/);
});

test("without the day before kept, the streak stays 1 and the note says how many", async () => {
  const pool = await sources({ days: new Map(), info: [row("002045", "国光电器", "7天5板")] }).up("20261221");
  assert.deepEqual([pool.stocks[0].streak, pool.streakGaps], [1, 1]);
  const service = createStrongestService({ now: NOW, fetchPoolImpl: async () => pool });
  const snap = await service.snapshot();
  assert.equal(snap.streakGaps, 1);
  assert.equal(snap.message, FROM_THS + streakGapNote(1));
  assert.match(streakGapNote(1), /1 只/);
});

test("the counted run never goes past the boards the source says", async () => {
  const pool = await sources({ info: [row("002045", "国光电器", "9天3板")] }).up("20261221");
  assert.equal(pool.stocks[0].streak, 3);
});

test("yesterday's pool from Tonghuashun is counted the same way", async () => {
  const days = new Map([...DAYS].filter(([date]) => date < "2026-12-18"));
  const made = createPoolSources({
    primary: { gate: open, up: async () => { throw new Error("down"); }, market: async () => { throw new Error("down"); } },
    backup: { gate: open, up: async () => parseThsLimitUpPool(payload([row("002045", "国光电器", "6天4板")])), market: async () => ({}) },
    pastDays: () => days,
    quotes: async (symbols) => symbols.map((symbol) => ({ symbol, changePercent: 10 })),
    now: NOW,
  });
  const pool = await made.market("yesterday", "20261221");
  assert.deepEqual(pool.stocks, [{ symbol: "sz002045", changePercent: 10, streak: 3 }]);
});

test("the mode tab's look: 4 boards high, the day before's 3 counted too, and no 按 1 算 note", async () => {
  const { createCycleService } = await import("../cycle-service.mjs");
  const byDate = {
    "20261221": [row("002045", "国光电器", "7天5板"), row("600505", "西昌电力", "首板")],
    "20261218": [row("002045", "国光电器", "6天4板"), row("000586", "汇源通信", "4天4板")],
    "20261217": [row("000586", "汇源通信", "3天3板")],
    "20261216": [row("000586", "汇源通信", "2天2板")],
    "20261215": [row("000586", "汇源通信", "首板")],
  };
  const made = createPoolSources({
    primary: { gate: open, up: async () => { throw new Error("down"); }, market: async () => { throw new Error("down"); } },
    backup: {
      gate: open,
      up: async (ymd) => parseThsLimitUpPool(payload(byDate[ymd] ?? [])),
      market: async () => ({ total: 3, quoteDate: null, symbols: [] }),
    },
    pastDays: () => DAYS,
    quotes: async (symbols) => symbols.map((symbol) => ({ symbol, changePercent: 5 })),
    now: NOW,
  });
  const service = createCycleService({
    now: NOW,
    strongest: createStrongestService({ now: NOW, fetchPoolImpl: made.up }),
    market: { quotes: async () => ({ quotes: [] }) },
    gate: made,
    fetchPoolImpl: made.market,
    fetchUpPoolImpl: made.up,
  });
  const look = await service.look({ maxAgeMs: 60_000 });
  assert.equal(look.snapshot.limitUp.maxHeight, 4);
  assert.deepEqual(look.snapshot.history.find((day) => day.date === "2026-12-18"), { date: "2026-12-18", limitUp: 2, maxHeight: 4 });
  assert.deepEqual(look.snapshot.highLow.high.map((stock) => [stock.symbol, stock.streak]), [["sz000586", 4], ["sz002045", 3]]);
  assert.ok(look.snapshot.notes.some((note) => note.startsWith("东方财富没回应")));
  assert.ok(look.snapshot.notes.every((note) => !/按 1 算|少算/.test(note)), look.snapshot.notes.join(" | "));
});

test("a kept day cut off at one page that lacks the stock is not sure", () => {
  const days = new Map([...DAYS, ["2026-12-15", { ...up([]), truncated: true }]]);
  assert.deepEqual(streakOnDay("sz002045", "2026-12-18", days), { streak: 3, sure: false });
});

test("an N天1板 run leaves no gap, whatever is kept", async () => {
  const pool = await sources({ days: new Map(), info: [row("002045", "国光电器", "3天1板")] }).up("20261221");
  assert.deepEqual([pool.stocks[0].streak, pool.streakGaps], [1, 0]);
});

test("kept the day before without the stock, an N天M板 today is a first board, no gap", async () => {
  const days = new Map([...DAYS, ["2026-12-18", up([["sz000586", 4]])]]);
  const pool = await sources({ days, info: [row("002045", "国光电器", "7天5板")] }).up("20261221");
  assert.deepEqual([pool.stocks[0].streak, pool.streakGaps], [1, 0]);
});

test("the yesterday pool's uncounted runs are said in the look's notes", async () => {
  const { createCycleService } = await import("../cycle-service.mjs");
  const made = createPoolSources({
    primary: { gate: open, up: async () => { throw new Error("down"); }, market: async () => { throw new Error("down"); } },
    backup: {
      gate: open,
      up: async (ymd) => parseThsLimitUpPool(payload(ymd === "20261218" ? [row("002045", "国光电器", "6天4板")] : [row("600505", "西昌电力", "首板")])),
      market: async () => ({ total: 3, quoteDate: null, symbols: [] }),
    },
    pastDays: () => new Map(),
    quotes: async (symbols) => symbols.map((symbol) => ({ symbol, changePercent: 5 })),
    now: NOW,
  });
  const service = createCycleService({
    now: NOW, strongest: createStrongestService({ now: NOW, fetchPoolImpl: made.up }),
    market: { quotes: async () => ({ quotes: [] }) }, gate: made, fetchPoolImpl: made.market, fetchUpPoolImpl: made.up,
  });
  const look = await service.look({ maxAgeMs: 60_000 });
  assert.ok(look.snapshot.notes.includes(streakGapNote(1)), look.snapshot.notes.join(" | "));
});

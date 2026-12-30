import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createHoldingsService } from "../holdings-service.mjs";
import { PAST_CALENDAR, dayAfter } from "./fixtures/calendar-edge.mjs";

const quote = (symbol, last, previousClose) => ({ symbol, name: symbol, last, previousClose, changePercent: (last / previousClose - 1) * 100, quality: "current" });
const QUOTES = [quote("sz002242", 35.6, 37), quote("sz002696", 16.48, 16.3), quote("sh600261", 12.05, 12)];
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function setup(market) {
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  const calls = [];
  const fake = market ?? { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, quotes: QUOTES.filter((q) => symbols.includes(q.symbol)) }; } };
  let n = 0;
  let time = new Date("2026-12-04T10:42:00+08:00");
  const service = createHoldingsService({ store: createStore({ dir }), market: fake, now: () => time, newId: () => `id-${++n}` });
  service.recordOpening({ opId: uuid(1), cash: 160000, positions: [] });
  service.recordTrade({ opId: uuid(2), side: "buy", symbol: "sz002242", qty: 500, price: 37.2, tradeDate: "2026-11-26" });
  service.recordTrade({ opId: uuid(3), side: "buy", symbol: "sz002696", qty: 1200, price: 15.52, tradeDate: "2026-11-30" });
  service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 2000, price: 11.98 });
  return { service, dir, calls, setNow: (iso) => { time = new Date(iso); } };
}
const r2 = (x) => Math.round(x * 100) / 100;
// A market whose response names the quote day, as the real market service does.
const quotedOn = (expectedQuoteDate, calls = []) => ({
  quotes: async (symbols) => {
    calls.push(symbols);
    return { cache: { state: "fresh" }, session: { expectedQuoteDate }, quotes: QUOTES.filter((q) => symbols.includes(q.symbol)) };
  },
});
const SATURDAY = "2026-12-05T10:00:00+08:00";

test("view adds up value, today's result and floating result", async () => {
  const { service } = await setup();
  const v = await service.view();
  assert.deepEqual([v.cash, v.marketValue, r2(v.todayPnl), r2(v.floatingPnl), v.incomplete, v.quoteState], [98816, 61676, -344, 492, 0, "fresh"]);
  assert.equal(Math.round(v.positionRatio * 1000), 384);
  assert.deepEqual(v.positions.map((p) => [p.symbol, p.holdDays, p.boughtToday, p.reminders.map((r) => r.text)]), [
    ["sz002242", 6, false, []], ["sz002696", 4, false, []], ["sh600261", 0, true, ["今天买的，明天才能卖"]],
  ]);
  assert.equal(v.records[0].symbol, "sh600261");
});

test("only symbols ever reach the quote provider", async () => {
  const { service, calls } = await setup();
  await service.view();
  assert.ok(calls.length >= 1);
  for (const symbols of calls) assert.ok(symbols.every((s) => /^(sh|sz)\d{6}$/.test(s)));
  assert.doesNotMatch(JSON.stringify(calls), /2000|1200|11\.98|37\.2|160000|98816/);
});

test("quotes down: holdings still listed, results left blank", async () => {
  const { service } = await setup({ quotes: async () => { throw new Error("upstream down"); } });
  const v = await service.view();
  assert.deepEqual([v.quoteState, v.marketValue, v.todayPnl, v.floatingPnl, v.incomplete], ["unavailable", null, null, null, 3]);
  assert.deepEqual(v.positions.map((p) => [p.qty, p.avgCost, p.last]), [[500, 37.2, null], [1200, 15.52, null], [2000, 11.98, null]]);
});

test("the same opId records once; a different payload under it is refused", async () => {
  const { service, dir } = await setup();
  const again = service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 2000, price: 11.98 });
  assert.equal(again.duplicate, true);
  assert.equal((await readFile(join(dir, "trades.jsonl"), "utf8")).trim().split("\n").length, 4);
  assert.throws(() => service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 100, price: 11.98 }), { code: "OPERATION_CONFLICT" });
  assert.throws(() => service.recordTrade({ opId: "not-a-uuid", side: "buy", symbol: "sh600261", qty: 100, price: 1 }), { code: "INVALID_TRADE" });
});

test("void removes a record from the fold but keeps it in history", async () => {
  const { service } = await setup();
  const target = (await service.view()).records[0].id;
  service.voidRecord(target, { opId: uuid(9) });
  const v = await service.view();
  assert.deepEqual(v.positions.map((p) => p.symbol), ["sz002242", "sz002696"]);
  assert.equal(v.records.find((r) => r.id === target).voided, true);
});

// ---- beyond the brief's five: controller rulings and the formula's other terms ----

test("a stored trade is the cleaned input plus id, opId and time; a retry is compared after cleaning", async () => {
  const { service, dir } = await setup();
  const first = service.recordTrade({ opId: uuid(5), side: "buy", symbol: "002242", qty: 50, price: 35.5, fee: "", tradeDate: "2026-12-03" });
  assert.deepEqual(first, {
    record: { kind: "trade", id: "id-5", opId: uuid(5), recordedAt: "2026-12-04T02:42:00.000Z", side: "buy", symbol: "sz002242", name: "sz002242", qty: 50, price: 35.5, fee: 0, tradeDate: "2026-12-03" },
    duplicate: false,
    warnings: ["买入数量不是 100 的整数倍"],
  });
  const lines = (await readFile(join(dir, "trades.jsonl"), "utf8")).trim().split("\n");
  assert.deepEqual(JSON.parse(lines.at(-1)), first.record);
  const again = service.recordTrade({ opId: uuid(5), side: "buy", symbol: "sz002242", qty: 50, price: 35.5, tradeDate: "2026-12-03" });
  assert.deepEqual(again, { ...first, duplicate: true });
  assert.equal((await readFile(join(dir, "trades.jsonl"), "utf8")).trim().split("\n").length, 5);
});

test("a refused record leaves the file as it was", async () => {
  const { service, dir } = await setup();
  const before = await readFile(join(dir, "trades.jsonl"), "utf8");
  assert.throws(() => service.recordTrade({ opId: uuid(6), side: "sell", symbol: "sh600261", qty: 100, price: 12 }), { code: "INSUFFICIENT_SELLABLE" });
  assert.throws(() => service.recordOpening({ opId: uuid(7), cash: 1 }), { code: "OPENING_NOT_FIRST" });
  assert.throws(() => service.recordTrade({ opId: uuid(8), side: "buy", symbol: "sz002242", qty: 100, price: 35, tradeDate: "2026-11-28" }), { code: "NOT_TRADING_DAY" });
  assert.equal(await readFile(join(dir, "trades.jsonl"), "utf8"), before);
});

test("voiding twice under one opId is one void; another target under it is refused", async () => {
  const { service, dir } = await setup();
  const first = service.voidRecord("id-4", { opId: uuid(9) });
  assert.deepEqual(first, { record: { kind: "void", id: "id-5", opId: uuid(9), recordedAt: "2026-12-04T02:42:00.000Z", targetId: "id-4" }, duplicate: false, warnings: [] });
  const again = service.voidRecord("id-4", { opId: uuid(9) });
  assert.deepEqual(again, { ...first, duplicate: true });
  assert.equal((await readFile(join(dir, "trades.jsonl"), "utf8")).trim().split("\n").length, 5);
  assert.throws(() => service.voidRecord("id-3", { opId: uuid(9) }), { code: "OPERATION_CONFLICT" });
  assert.throws(() => service.voidRecord("id-3", { opId: "nope" }), { code: "INVALID_TRADE" });
  assert.throws(() => service.voidRecord("id-3"), { code: "INVALID_TRADE" });
});

test("percentages are ratios; changePercent is passed through as the quote gives it", async () => {
  const { service } = await setup();
  const v = await service.view();
  assert.equal(v.ledgerError, null);
  assert.equal(v.resultDate, v.today); // no session in the fake's response
  assert.equal(Math.round(v.todayPnlPct * 1e6), Math.round((-344 / (98816 + 61676 + 344)) * 1e6));
  assert.equal(Math.round(v.floatingPct * 1e6), Math.round((492 / (18600 + 18624 + 23960)) * 1e6));
  assert.equal(Math.round(v.positions[0].floatingPct * 1e6), Math.round(((35.6 - 37.2) / 37.2) * 1e6));
  assert.equal(v.positions[0].changePercent, QUOTES[0].changePercent);
  assert.deepEqual(v.positions[0], {
    symbol: "sz002242", name: "sz002242", qty: 500, sellableQty: 500, avgCost: 37.2, last: 35.6,
    changePercent: QUOTES[0].changePercent, floatingPct: v.positions[0].floatingPct, holdDays: 6, boughtToday: false,
    source: "自己买的", reminders: [],
  });
});

test("a stock sold out today is still quoted and counts toward today's result, fees included", async () => {
  const { service, calls } = await setup();
  service.recordTrade({ opId: uuid(5), side: "sell", symbol: "sz002242", qty: 500, price: 36, fee: 5 });
  const v = await service.view();
  assert.deepEqual(v.positions.map((p) => p.symbol), ["sz002696", "sh600261"]);
  assert.ok(calls.flat().includes("sz002242"));
  // sold (36 − 37) × 500 = −500; sz002696 +216; sh600261 +140; fee −5
  assert.deepEqual([v.cash, v.marketValue, r2(v.todayPnl), r2(v.floatingPnl), v.incomplete], [116811, 43876, -149, 1292, 0]);
});

test("a holding without a usable quote is left out of the totals and counted", async () => {
  const partial = {
    quotes: async (symbols) => ({
      cache: { state: "fresh" },
      quotes: [{ ...QUOTES[0], quality: "stale" }, { ...QUOTES[1], name: "钢琴样本" }, QUOTES[2]].filter((q) => symbols.includes(q.symbol)),
    }),
  };
  const { service } = await setup(partial);
  const v = await service.view();
  assert.deepEqual([v.quoteState, v.incomplete, v.marketValue, r2(v.todayPnl), r2(v.floatingPnl)], ["fresh", 1, 43876, 356, 1292]);
  assert.deepEqual(v.positions.map((p) => [p.symbol, p.name, p.last, p.changePercent, p.floatingPct]).slice(0, 1), [["sz002242", "sz002242", null, null, null]]);
  assert.equal(v.positions[1].name, "钢琴样本");

  const allStale = { quotes: async (symbols) => ({ cache: { state: "stale" }, quotes: QUOTES.map((q) => ({ ...q, quality: "stale" })).filter((q) => symbols.includes(q.symbol)) }) };
  const s = await (await setup(allStale)).service.view();
  assert.deepEqual([s.quoteState, s.incomplete, s.marketValue, s.positionRatio, s.todayPnl, s.todayPnlPct, s.floatingPnl, s.floatingPct], ["stale", 3, null, null, null, null, null, null]);
});

test("more than 20 holdings are quoted in groups of at most 20; one failing group blanks every result", async () => {
  const symbols = Array.from({ length: 21 }, (_, i) => `sh6000${String(i).padStart(2, "0")}`);
  const calls = [];
  const market = { quotes: async (group) => { calls.push(group); return { cache: { state: "cached" }, quotes: group.map((s) => quote(s, 10.5, 10)) }; } };
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  const big = createHoldingsService({ store: createStore({ dir }), market, now: () => new Date("2026-12-04T10:42:00+08:00") });
  big.recordOpening({ opId: uuid(1), cash: 10000, positions: symbols.map((symbol) => ({ symbol, qty: 100, cost: 10 })) });
  const v = await big.view();
  assert.ok(calls.length >= 2 && calls.every((group) => group.length <= 20));
  assert.deepEqual(calls.flat().sort(), symbols);
  assert.deepEqual([v.quoteState, v.incomplete, v.marketValue, v.positions.length], ["cached", 0, 22050, 21]);

  let seen = 0;
  const flaky = createHoldingsService({ store: createStore({ dir }), market: { quotes: async (group) => { if (++seen === 2) throw new Error("x"); return market.quotes(group); } }, now: () => new Date("2026-12-04T10:42:00+08:00") });
  const f = await flaky.view();
  assert.deepEqual([f.quoteState, f.incomplete, f.marketValue, f.todayPnl, f.positions.every((p) => p.last === null)], ["unavailable", 21, null, null, true]);
  assert.equal(f.resultDate, null);
});

test("a ledger that does not add up still gives a view that says so", async () => {
  const { service, dir, calls } = await setup();
  await appendFile(join(dir, "trades.jsonl"), `${JSON.stringify({ kind: "trade", id: "hand-1", opId: uuid(20), recordedAt: "2026-12-04T01:00:00.000Z", side: "sell", symbol: "sz000001", name: "sz000001", qty: 100, price: 10, fee: 0, tradeDate: "2026-12-03" })}\n`);
  const v = await service.view();
  assert.equal(v.ledgerError.code, "INSUFFICIENT_SELLABLE");
  assert.match(v.ledgerError.message, /sz000001/);
  assert.deepEqual(
    [v.positions, v.cash, v.marketValue, v.positionRatio, v.todayPnl, v.todayPnlPct, v.floatingPnl, v.floatingPct, v.quoteState],
    [[], null, null, null, null, null, null, null, "unavailable"],
  );
  assert.deepEqual(v.records.map((r) => r.id), ["hand-1", "id-4", "id-3", "id-2", "id-1"]);
  assert.equal(calls.length, 0);
  assert.equal(v.resultDate, null);
});

test("a line that cannot be read is counted and skipped", async () => {
  const { service, dir } = await setup();
  await appendFile(join(dir, "trades.jsonl"), "{half a line\n");
  const v = await service.view();
  assert.deepEqual([v.damagedLines, v.ledgerError, v.positions.length, v.cash], [1, null, 3, 98816]);
});

test("nothing in effect: an empty view, no quote request, nothing written", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  const calls = [];
  let n = 0;
  const service = createHoldingsService({ store: createStore({ dir }), market: { quotes: async (s) => { calls.push(s); throw new Error("not expected"); } }, now: () => new Date("2026-12-04T10:42:00+08:00"), newId: () => `id-${++n}` });
  const v = await service.view();
  assert.deepEqual(
    [v.empty, v.hasOpening, v.cash, v.cashNegative, v.positions, v.records, v.quoteState, v.ledgerError, v.damagedLines, v.today, v.resultDate, v.asOf],
    [true, false, 0, false, [], [], "fresh", null, 0, "2026-12-04", "2026-12-04", "2026-12-04T02:42:00.000Z"],
  );
  assert.equal(calls.length, 0);
  assert.equal(existsSync(dir), false);

  service.recordOpening({ opId: uuid(1), cash: 5000 });
  const opened = await service.view();
  assert.deepEqual([opened.empty, opened.hasOpening, opened.cash], [false, true, 5000]);

  // Everything voided: nothing is in effect, so a new opening can be recorded again.
  service.voidRecord("id-1", { opId: uuid(2) });
  const voided = await service.view();
  assert.deepEqual([voided.empty, voided.hasOpening, voided.cash], [true, false, 0]);
  assert.deepEqual(voided.records.map((r) => [r.id, r.kind, r.voided]), [["id-1", "opening", true]]);
});

// ---- fix round 1: today's result follows the quote day ----

test("on a closed day, today's result is the quote day's result", async () => {
  const { service, setNow } = await setup(quotedOn("2026-12-04"));
  setNow(SATURDAY);
  const v = await service.view();
  // Friday: (35.6 − 37) × 500 = −700; (16.48 − 16.3) × 1200 = +216; sh600261 bought Friday: 12.05 × 2000 − 23960 = +140
  assert.deepEqual([v.today, v.resultDate, r2(v.todayPnl)], ["2026-12-05", "2026-12-04", -344]);
  assert.equal(Math.round(v.todayPnlPct * 1e6), Math.round((-344 / (98816 + 61676 + 344)) * 1e6));
  const bought = v.positions.find((p) => p.symbol === "sh600261");
  assert.deepEqual([bought.boughtToday, bought.sellableQty, bought.reminders, bought.holdDays], [false, 2000, [], 0]);
  assert.deepEqual([v.cash, v.marketValue, r2(v.floatingPnl)], [98816, 61676, 492]);
});

test("viewed the next day, the quote day's sell and fee are inside its result", async () => {
  const { service, setNow } = await setup(quotedOn("2026-12-04"));
  service.recordTrade({ opId: uuid(5), side: "sell", symbol: "sz002242", qty: 200, price: 36, fee: 5 }); // Friday
  setNow(SATURDAY);
  const v = await service.view();
  // Friday: 300 kept (35.6 − 37) × 300 = −420; 200 sold (36 − 37) × 200 = −200; sz002696 +216; sh600261 +140; fee −5 → −269
  assert.deepEqual([v.resultDate, r2(v.todayPnl), v.cash], ["2026-12-04", -269, 98816 + 7200 - 5]);
});

test("a stock sold out on the quote day is still quoted the next day", async () => {
  const calls = [];
  const { service, setNow } = await setup(quotedOn("2026-12-04", calls));
  service.recordTrade({ opId: uuid(5), side: "sell", symbol: "sz002242", qty: 500, price: 36, fee: 5 }); // Friday
  setNow(SATURDAY);
  const v = await service.view();
  assert.deepEqual(v.positions.map((p) => p.symbol), ["sz002696", "sh600261"]);
  assert.ok(calls.flat().includes("sz002242"));
  // Friday: sold (36 − 37) × 500 = −500; sz002696 +216; sh600261 +140; fee −5 → −149
  assert.equal(r2(v.todayPnl), -149);
});

test("no known quote day: today's result is left blank, the rest is still priced", async () => {
  const { service } = await setup(quotedOn(null));
  const v = await service.view();
  assert.deepEqual([v.resultDate, v.todayPnl, v.todayPnlPct, v.marketValue, r2(v.floatingPnl), v.quoteState], [null, null, null, 61676, 492, "fresh"]);
});

test("a trade dated after the quote day blanks the day's result instead of mixing days", async () => {
  const { service, setNow } = await setup(quotedOn("2026-12-04"));
  setNow("2026-12-07T08:30:00+08:00"); // Monday before 09:15: quotes still describe Friday
  service.recordTrade({ opId: uuid(5), side: "buy", symbol: "sz002696", qty: 100, price: 16.5 });
  const v = await service.view();
  assert.deepEqual([v.today, v.resultDate, v.todayPnl, v.todayPnlPct], ["2026-12-07", "2026-12-04", null, null]);
  assert.equal(typeof v.floatingPnl, "number");
});

// ---- fix round 1b: no day result on or before the opening baseline ----

async function openedOn(iso, market, opening) {
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  let time = new Date(iso);
  let n = 0;
  const service = createHoldingsService({ store: createStore({ dir }), market, now: () => time, newId: () => `id-${++n}` });
  service.recordOpening({ opId: uuid(1), ...opening });
  return { service, setNow: (next) => { time = new Date(next); } };
}

test("the quote day on or before an opening position's asOf has no day result", async () => {
  // Entered on Saturday with asOf blank → 2026-12-04, the quote day itself.
  const { service } = await openedOn(SATURDAY, quotedOn("2026-12-04"), { cash: 1000, positions: [{ symbol: "sz002242", qty: 500, cost: 30 }] });
  const v = await service.view();
  assert.deepEqual([v.resultDate, v.todayPnl, v.todayPnlPct], ["2026-12-04", null, null]);
  // (35.6 − 30) × 500 = 2800 floating; 35.6 × 500 = 17800 market value
  assert.deepEqual([r2(v.floatingPnl), v.marketValue, v.positions[0].last], [2800, 17800, 35.6]);
});

test("the first quote day after the baseline has a day result", async () => {
  const { service, setNow } = await openedOn(SATURDAY, quotedOn("2026-12-07"), { cash: 1000, positions: [{ symbol: "sz002242", qty: 500, cost: 30 }] });
  setNow("2026-12-07T10:00:00+08:00");
  const v = await service.view();
  // Monday: (35.6 − 37) × 500 = −700
  assert.deepEqual([v.resultDate, r2(v.todayPnl)], ["2026-12-07", -700]);
});

// ---- final fix M3: the trading calendar has run out ----

// Quotes as market-service.mjs gives them once its calendar has run out: the
// session has no expected quote day, so every quote is "stale" with the label
// 行情日期未核验, and its validity carries the China date of its own time.
const AFTER_CALENDAR = `${PAST_CALENDAR}T10:00:00+08:00`;
const unverified = (dates = {}, overrides = {}) => ({
  quotes: async (symbols) => ({
    cache: { state: "fresh" },
    session: { date: PAST_CALENDAR, status: "unknown", label: "交易日历未知", expectedQuoteDate: null, isOpen: false },
    quotes: QUOTES.filter((q) => symbols.includes(q.symbol)).map((q) => ({
      ...q, quality: "stale", qualityLabel: "行情日期未核验",
      validity: { quoteDate: Object.hasOwn(dates, q.symbol) ? dates[q.symbol] : PAST_CALENDAR, expectedQuoteDate: null, dateMatches: false },
      ...overrides[q.symbol],
    })),
  }),
});

test("final fix M3: past the calendar, quotes dated today still value the holdings; the day's result stays blank", async () => {
  const { service, setNow } = await setup(unverified());
  setNow(AFTER_CALENDAR);
  const v = await service.view();
  assert.deepEqual(
    [v.calendarMissing, v.today, v.resultDate, v.quoteState, v.incomplete, v.marketValue, r2(v.floatingPnl), v.todayPnl, v.todayPnlPct],
    [true, PAST_CALENDAR, null, "fresh", 0, 61676, 492, null, null],
  );
  assert.equal(Math.round(v.positionRatio * 1000), 384);
  assert.equal(Math.round(v.floatingPct * 1e6), Math.round((492 / (18600 + 18624 + 23960)) * 1e6));
  assert.deepEqual(v.positions.map((p) => [p.symbol, p.last, p.changePercent]), QUOTES.map((q) => [q.symbol, q.last, q.changePercent]));
});

test("final fix M3: past the calendar, a quote counts only when it is dated within the 10 days up to today", async () => {
  for (const [label, dates, overrides, unused] of [
    ["30 days back", { sz002242: dayAfter(PAST_CALENDAR, -30) }, {}, ["sz002242"]],
    ["11 days back", { sz002242: dayAfter(PAST_CALENDAR, -11) }, {}, ["sz002242"]],
    ["10 days back", { sz002242: dayAfter(PAST_CALENDAR, -10) }, {}, []],
    ["tomorrow", { sz002242: dayAfter(PAST_CALENDAR) }, {}, ["sz002242"]],
    ["no date", { sz002242: null }, {}, ["sz002242"]],
    ["not a real date", { sz002242: "2027-02-30" }, {}, ["sz002242"]],
    ["no price", {}, { sz002242: { last: null } }, ["sz002242"]],
    ["a time too far ahead", {}, { sz002242: { quality: "invalid", qualityLabel: "行情时间异常" } }, ["sz002242"]],
    ["missing", {}, { sz002242: { quality: "missing", qualityLabel: "未返回行情" } }, ["sz002242"]],
  ]) {
    const { service, setNow } = await setup(unverified(dates, overrides));
    setNow(AFTER_CALENDAR);
    const v = await service.view();
    assert.deepEqual(v.positions.filter((p) => p.last === null).map((p) => p.symbol), unused, label);
    assert.equal(v.incomplete, unused.length, label);
    // Without sz002242 (35.6 × 500 = 17,800; floating −800) the rest add up to 43,876 and +1,292.
    assert.deepEqual([v.marketValue, r2(v.floatingPnl), v.todayPnl, v.calendarMissing], unused.length ? [43876, 1292, null, true] : [61676, 492, null, true], label);
  }
});

test("final fix M3: inside the calendar nothing changes, and calendarMissing is false", async () => {
  const { service, setNow } = await setup(quotedOn("2026-12-04"));
  setNow(SATURDAY);
  const v = await service.view();
  assert.deepEqual([v.calendarMissing, v.resultDate, r2(v.todayPnl), v.marketValue], [false, "2026-12-04", -344, 61676]);
  // While the session names the day, a quote rated stale is still left out, whatever its own date.
  const dated = await setup({ quotes: async (symbols) => ({ ...(await unverified().quotes(symbols)), session: { expectedQuoteDate: "2026-12-04" } }) });
  const d = await dated.service.view();
  assert.deepEqual([d.calendarMissing, d.incomplete, d.marketValue], [false, 3, null]);
  // No session in the response, no quotes at all, or a ledger that does not add up: not missing.
  assert.equal((await (await setup()).service.view()).calendarMissing, false);
  assert.equal((await (await setup({ quotes: async () => { throw new Error("down"); } })).service.view()).calendarMissing, false);
  const broken = await setup(unverified());
  await appendFile(join(broken.dir, "trades.jsonl"), `${JSON.stringify({ kind: "trade", id: "hand-1", opId: uuid(20), recordedAt: "2026-12-04T01:00:00.000Z", side: "sell", symbol: "sz000001", name: "sz000001", qty: 100, price: 10, fee: 0, tradeDate: "2026-12-03" })}\n`);
  const b = await broken.service.view();
  assert.deepEqual([b.ledgerError?.code, b.calendarMissing], ["INSUFFICIENT_SELLABLE", false]);
});

test("a cash-only opening never blanks the day result", async () => {
  const { service } = await openedOn(SATURDAY, quotedOn("2026-12-04"), { cash: 100000, positions: [] });
  service.recordTrade({ opId: uuid(2), side: "buy", symbol: "sz002242", qty: 500, price: 37.2, tradeDate: "2026-11-26" });
  const v = await service.view();
  // Friday: (35.6 − 37) × 500 = −700
  assert.deepEqual([v.resultDate, r2(v.todayPnl)], ["2026-12-04", -700]);
});

// ---- browser walk-through after the final fix wave ----

test("walk-through: the default trade date is the last trading day, never a weekend", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  let time = new Date("2026-12-06T06:25:00+08:00"); // Sunday
  let n = 0;
  const service = createHoldingsService({ store: createStore({ dir }), market: quotedOn("2026-12-04"), now: () => time, newId: () => `id-${++n}` });
  const empty = await service.view();
  assert.deepEqual([empty.empty, empty.today, empty.defaultTradeDate], [true, "2026-12-06", "2026-12-04"]);
  // A trading day stays itself; past the calendar the day is left alone.
  time = new Date("2026-12-07T08:00:00+08:00");
  assert.equal((await service.view()).defaultTradeDate, "2026-12-07");
  const sundayPast = dayAfter(PAST_CALENDAR, -1);
  time = new Date(`${sundayPast}T08:00:00+08:00`);
  assert.equal((await service.view()).defaultTradeDate, sundayPast);
});

test("walk-through: an opening's record carries the day its holdings stand as of", async () => {
  const { service } = await openedOn(SATURDAY, quotedOn("2026-12-04"), { cash: 1000, positions: [{ symbol: "sz002242", qty: 500, cost: 30 }] });
  assert.deepEqual((await service.view()).records.map((r) => [r.kind, r.asOf]), [["opening", "2026-12-04"]]);
  const cashOnly = await openedOn(SATURDAY, quotedOn("2026-12-04"), { cash: 1000 });
  assert.deepEqual((await cashOnly.service.view()).records.map((r) => [r.kind, r.asOf]), [["opening", null]]);
});

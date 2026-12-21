import test from "node:test";
import assert from "node:assert/strict";
import {
  RULES_2026, rulesOn, beijing, phaseAt, canCancel, limitPrices, inScope,
  basePrice, cage, checkPrice, lotsDown, feesFor, worstFees,
} from "../exchange-rules.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const at = (date, hms) => new Date(`${date}T${hms}+08:00`);
const levels = (prices) => Array.from({ length: 5 }, (_, i) => ({ price: prices[i] ?? 0, qty: prices[i] ? 1000 : 0 }));

// A book in the shape of market-provider's parseTencentBooks (cents, shares).
function book({ bids = [], asks = [], last = 300, prevClose = 307, limitUp = 338, limitDown = 276 } = {}) {
  return { symbol: "sh600376", name: "首开股份", last, prevClose, limitUp, limitDown, bids: levels(bids), asks: levels(asks) };
}

test("the 2026 rules start on 2026-07-06", () => {
  assert.equal(rulesOn("2026-07-06"), RULES_2026);
  assert.equal(rulesOn("2026-12-21"), RULES_2026);
  assert.throws(() => rulesOn("2026-07-03"), RangeError);
  assert.throws(() => rulesOn("2026/12/21"), TypeError);
  assert.ok(Object.isFrozen(RULES_2026));
});

test("beijing() gives Monday 09:15 for Sunday 20:15 in New York", () => {
  assert.deepEqual(beijing(new Date("2026-12-20T20:15:00-05:00")), { date: "2026-12-21", clock: "09:15:00" });
  assert.deepEqual(beijing(at("2026-12-21", "00:00:00")), { date: "2026-12-21", clock: "00:00:00" });
  assert.throws(() => beijing(new Date(Number.NaN)), RangeError);
});

test("the phases by the second", () => {
  const day = "2026-12-21";
  const table = [
    ["09:14:59", "pre"], ["09:15:00", "open-auction"], ["09:19:59", "open-auction"],
    ["09:20:00", "open-auction-locked"], ["09:24:59", "open-auction-locked"],
    ["09:25:00", "no-orders"], ["09:29:59", "no-orders"],
    ["09:30:00", "continuous"], ["11:29:59", "continuous"],
    ["11:30:00", "lunch"], ["12:59:59", "lunch"],
    ["13:00:00", "continuous"], ["14:56:59", "continuous"],
    ["14:57:00", "close-auction"], ["14:59:59", "close-auction"], ["15:00:00", "after"],
  ];
  for (const [clock, phase] of table) assert.equal(phaseAt(at(day, clock)), phase, clock);
  assert.equal(phaseAt(at("2026-12-19", "10:00:00")), "closed"); // a Saturday
  assert.equal(phaseAt(at(PAST_CALENDAR, "10:00:00")), "unknown"); // past the calendar
  assert.equal(phaseAt(at(day, "10:00:00"), () => false), "closed");
  assert.equal(phaseAt(at(day, "10:00:00"), () => null), "unknown");
});

test("orders can be cancelled only in the opening auction before 09:20 and in continuous trading", () => {
  const all = ["closed", "unknown", "pre", "open-auction", "open-auction-locked", "no-orders", "continuous", "lunch", "close-auction", "after"];
  assert.deepEqual(all.filter(canCancel), ["open-auction", "continuous"]);
});

test("limits are 10% of the previous close, half up to the cent", () => {
  assert.deepEqual(limitPrices(307), { up: 338, down: 276 });
  assert.deepEqual(limitPrices(349), { up: 384, down: 314 });
  assert.deepEqual(limitPrices(148640), { up: 163504, down: 133776 });
  assert.deepEqual(limitPrices(1023), { up: 1125, down: 921 });
  assert.deepEqual(limitPrices(1023, RULES_2026), { up: 1125, down: 921 });
});

test("the cage: buy up to max(102%, +0.10) of the base, sell down to min(98%, −0.10)", () => {
  for (const [base, top] of [[300, 310], [1000, 1020], [675, 689]]) {
    assert.equal(cage("buy", book({ asks: [base] })), top, `buy ${base}`);
  }
  for (const [base, bottom] of [[300, 290], [1000, 980], [650, 637]]) {
    assert.equal(cage("sell", book({ bids: [base] })), bottom, `sell ${base}`);
  }
  assert.equal(cage("buy", book({ last: null, prevClose: null })), null);
});

test("the base price falls back in order", () => {
  assert.equal(basePrice("buy", book({ bids: [318], asks: [320] })), 320);
  assert.equal(basePrice("buy", book({ bids: [318] })), 318);
  assert.equal(basePrice("buy", book({ last: 315 })), 315);
  assert.equal(basePrice("buy", book({ last: null })), 307);
  assert.equal(basePrice("sell", book({ bids: [318], asks: [320] })), 318);
  assert.equal(basePrice("sell", book({ asks: [320] })), 320);
  assert.equal(basePrice("sell", book({ last: 315 })), 315);
  assert.equal(basePrice("sell", book({ last: null })), 307);
  assert.equal(basePrice("sell", book({ last: null, prevClose: null })), null);
});

test("the auctions are bound by the limits only; continuous trading by the cage too", () => {
  const b = book({ bids: [318], asks: [320] });
  assert.deepEqual(checkPrice("buy", 338, b, "auction"), { ok: true, why: null });
  assert.deepEqual(checkPrice("buy", 338, b, "continuous"), { ok: false, why: "超出有效申报范围" });
  assert.deepEqual(checkPrice("buy", 338, b, "held"), { ok: false, why: "超出有效申报范围" });
  assert.deepEqual(checkPrice("buy", 330, b, "continuous"), { ok: true, why: null });
  for (const venue of ["auction", "held", "continuous"]) {
    assert.deepEqual(checkPrice("buy", 339, b, venue), { ok: false, why: "超出涨跌停" }, venue);
    assert.deepEqual(checkPrice("sell", 275, b, venue), { ok: false, why: "超出涨跌停" }, venue);
  }
  assert.deepEqual(checkPrice("sell", 276, b, "auction"), { ok: true, why: null });
  assert.deepEqual(checkPrice("sell", 307, b, "continuous"), { ok: false, why: "超出有效申报范围" });
  assert.deepEqual(checkPrice("sell", 308, b, "continuous"), { ok: true, why: null });
  // Limits fall back to the previous close when the quote has none.
  assert.deepEqual(checkPrice("buy", 339, book({ limitUp: null, limitDown: null }), "auction"), { ok: false, why: "超出涨跌停" });
  assert.equal(checkPrice("buy", 330.5, b, "auction").ok, false);
  assert.equal(checkPrice("buy", 330, book({ last: null, prevClose: null, limitUp: 338, limitDown: 276 }), "continuous").ok, false);
  assert.throws(() => checkPrice("buy", 330, b, "market"), TypeError);
});

test("scope: main board only, no ST, 退, N or C", () => {
  for (const symbol of ["sh600376", "sz000796", "sz001979"]) {
    assert.deepEqual(inScope({ symbol, name: "某某股份" }), { ok: true, why: null }, symbol);
  }
  for (const symbol of ["sz300750", "sh688981", "bj830799", "sh60037"]) {
    assert.equal(inScope({ symbol, name: "某某股份" }).ok, false, symbol);
  }
  for (const name of ["*ST张三", "ST李四", "退市李四", "N王五", "C赵六", null]) {
    assert.equal(inScope({ symbol: "sh600376", name }).ok, false, String(name));
  }
});

test("lots round down to 100", () => {
  assert.equal(lotsDown(4444), 4400);
  assert.equal(lotsDown(99), 0);
  assert.equal(lotsDown(100), 100);
  assert.equal(lotsDown(-50), 0);
});

test("fees: 0.025% with 5 yuan an order, 0.001% transfer, 0.05% stamp on sells", () => {
  assert.deepEqual(feesFor("buy", 0, 2_000_000), { commission: 500, transfer: 20, stamp: 0 });
  assert.deepEqual(feesFor("buy", 0, 3_037_500), { commission: 759, transfer: 30, stamp: 0 });
  assert.deepEqual(feesFor("sell", 0, 3_267_000), { commission: 817, transfer: 33, stamp: 1634 });
  // Two fills of one order: the 5 yuan minimum is charged once.
  assert.deepEqual(feesFor("buy", 0, 600_000), { commission: 500, transfer: 6, stamp: 0 });
  assert.deepEqual(feesFor("buy", 600_000, 600_000), { commission: 0, transfer: 6, stamp: 0 });
  assert.deepEqual(feesFor("buy", 0, 0), { commission: 0, transfer: 0, stamp: 0 });
  assert.equal(worstFees("buy", 1_931_800), 519);
  assert.equal(worstFees("sell", 3_267_000), 817 + 33 + 1634);
  assert.throws(() => feesFor("hold", 0, 100), TypeError);
});

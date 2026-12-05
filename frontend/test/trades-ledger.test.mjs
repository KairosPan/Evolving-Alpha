import test from "node:test";
import assert from "node:assert/strict";
import { LedgerError, assertAppendable, foldLedger, normalizeOpening, normalizeTrade } from "../trades-ledger.mjs";

const today = "2026-12-04";
const known = (d) => (d.startsWith("2026") ? !["2026-12-05", "2026-12-06"].includes(d) : null);
let seq = 0;
const rec = (kind, body) => ({ kind, id: `r${++seq}`, opId: `o${seq}`, recordedAt: new Date(Date.UTC(2026, 11, 4, 0, 0, seq)).toISOString(), ...body });
const buy = (symbol, qty, price, tradeDate) => rec("trade", { side: "buy", symbol, name: symbol, qty, price, fee: 0, tradeDate });
const sell = (symbol, qty, price, tradeDate) => rec("trade", { side: "sell", symbol, name: symbol, qty, price, fee: 0, tradeDate });
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof LedgerError, String(e)); return e.code; } return null; };
const base = () => [
  rec("opening", { cash: 160000, positions: [] }),
  buy("sz002242", 500, 37.2, "2026-11-26"),
  buy("sz002696", 1200, 15.52, "2026-11-30"),
  buy("sh600261", 2000, 11.98, "2026-12-04"),
];

test("folds cash, average cost and what can be sold today", () => {
  const s = foldLedger(base(), { today });
  assert.equal(s.cash, 98816);
  assert.deepEqual(s.positions.map((p) => [p.symbol, p.qty, p.sellableQty, p.avgCost, p.boughtTodayQty]), [
    ["sz002242", 500, 500, 37.2, 0], ["sz002696", 1200, 1200, 15.52, 0], ["sh600261", 2000, 0, 11.98, 2000],
  ]);
  assert.equal(s.positions[0].openedOn, "2026-11-26");
});

test("final fix S9: a stored sell dated after today never makes what can be sold today negative", () => {
  // 100 bought before today and 200 today; a sell of 250 is stored with a later date
  // (sellable on its own day: all 300). Folded for today, 50 are held, all bought today.
  const s = foldLedger([buy("sz002242", 100, 10, "2026-12-03"), buy("sz002242", 200, 10, today), sell("sz002242", 250, 11, "2026-12-07")], { today });
  assert.deepEqual(s.positions.map((p) => [p.symbol, p.qty, p.boughtTodayQty, p.sellableQty]), [["sz002242", 50, 200, 0]]);
});

test("moving average on buys, unchanged by sells", () => {
  const s = foldLedger([buy("sz002242", 1000, 10, "2026-12-01"), buy("sz002242", 1000, 12, "2026-12-02"), sell("sz002242", 500, 13, "2026-12-03")], { today });
  assert.deepEqual([s.positions[0].qty, s.positions[0].avgCost, s.cash], [1500, 11, -15500]);
  assert.equal(s.cashNegative, true);
});

test("selling everything closes the position with a realised result", () => {
  const s = foldLedger([buy("sz002696", 800, 9.12, "2026-11-20"), sell("sz002696", 800, 9.4, "2026-11-25")], { today });
  assert.deepEqual(s.positions, []);
  assert.deepEqual(s.realized.map((r) => [r.symbol, r.closedOn, Math.round(r.pnl * 100) / 100]), [["sz002696", "2026-11-25", 224]]);
});

test("rejections", () => {
  const opts = { today, isKnownTradingDate: known };
  assert.equal(code(() => assertAppendable(base(), sell("sh600261", 100, 12, today), opts)), "INSUFFICIENT_SELLABLE"); // bought today
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 1300, 16, today), opts)), "INSUFFICIENT_SELLABLE");
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 100, 16, "2026-11-27"), opts)), "INSUFFICIENT_SELLABLE"); // before the buy
  assert.equal(code(() => assertAppendable(base(), buy("sz002242", 100, 37, "2026-12-07"), opts)), "FUTURE_DATE");
  assert.equal(code(() => assertAppendable([], buy("sz002242", 100, 37, "2026-11-29"), { today, isKnownTradingDate: () => false })), "NOT_TRADING_DAY");
  assert.equal(code(() => assertAppendable(base(), rec("opening", { cash: 1, positions: [] }), opts)), "OPENING_NOT_FIRST");
  assert.equal(code(() => assertAppendable(base(), rec("void", { targetId: "nope" }), opts)), "VOID_TARGET_MISSING");
  const withSell = [...base(), sell("sz002696", 1200, 16.48, today)];
  assert.equal(code(() => assertAppendable(withSell, rec("void", { targetId: withSell[2].id }), opts)), "VOID_BREAKS_LATER");
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 500, 16.48, today), opts)), null);
});

test("unknown calendar does not block recording", () => {
  assert.equal(code(() => assertAppendable([], buy("sz002242", 100, 37, "2027-01-04"), { today: "2027-01-04", isKnownTradingDate: () => null })), null);
});

test("normalizeTrade cleans input and warns about odd lots", () => {
  assert.deepEqual(normalizeTrade({ side: "buy", symbol: "002242", qty: 150, price: 37.2 }, { today }), {
    side: "buy", symbol: "sz002242", name: "sz002242", qty: 150, price: 37.2, fee: 0, tradeDate: today,
    warnings: ["买入数量不是 100 的整数倍"],
  });
  for (const bad of [{ qty: 0 }, { qty: 1.5 }, { qty: "abc" }, { price: 0 }, { symbol: "bj830001" }, { side: "hold" }, { fee: -1 }])
    assert.equal(code(() => normalizeTrade({ side: "buy", symbol: "sz002242", qty: 100, price: 10, ...bad }, { today })), "INVALID_TRADE");
  // Controller ruling: a trade date must be a real YYYY-MM-DD day; the format is checked before "not after today".
  for (const tradeDate of ["2026-02-30", "2026-13-01", "12/04", "2026-12-4", " ", 20261204])
    assert.equal(code(() => normalizeTrade({ side: "buy", symbol: "sz002242", qty: 100, price: 10, tradeDate }, { today })), "INVALID_TRADE", String(tradeDate));
  assert.equal(code(() => normalizeTrade({ side: "sell", symbol: "sz002242", qty: 100, price: 10, tradeDate: "2026-12-07" }, { today })), "FUTURE_DATE");
  // Controller ruling: undefined, null and "" (an empty form box) all mean "not given" for the optional fields.
  for (const blank of [undefined, null, ""])
    assert.deepEqual(normalizeTrade({ side: "sell", symbol: "sz002242", qty: 100, price: 10, name: blank, fee: blank, tradeDate: blank }, { today }), {
      side: "sell", symbol: "sz002242", name: "sz002242", qty: 100, price: 10, fee: 0, tradeDate: today, warnings: [],
    }, String(blank));
  // Required fields stay strict; a name of only spaces is refused rather than guessed at.
  for (const bad of [{ side: "" }, { symbol: "" }, { symbol: null }, { qty: "" }, { qty: null }, { price: "" }, { price: null }, { name: "  " }])
    assert.equal(code(() => normalizeTrade({ side: "buy", symbol: "sz002242", qty: 100, price: 10, ...bad }, { today })), "INVALID_TRADE", JSON.stringify(bad));
});

test("normalizeOpening fills the defaults and refuses bad rows", () => {
  assert.deepEqual(normalizeOpening({ cash: 50000, positions: [{ symbol: "600261", qty: 300, cost: 12.5 }] }, { today }), {
    cash: 50000, positions: [{ symbol: "sh600261", name: "sh600261", qty: 300, cost: 12.5, asOf: "2026-12-03" }],
  });
  assert.equal(normalizeOpening({ cash: 0, positions: [{ symbol: "sz300750", qty: 100, cost: 1 }] }, { today: "2026-01-01" }).positions[0].asOf, "2025-12-31");
  // Controller ruling: blank optional fields take the defaults; missing or null positions mean none.
  for (const positions of [undefined, null])
    assert.deepEqual(normalizeOpening({ cash: 1000, positions }, { today }), { cash: 1000, positions: [] });
  for (const blank of [null, ""])
    assert.deepEqual(normalizeOpening({ cash: 1, positions: [{ symbol: "sz002242", qty: 100, cost: 10, name: blank, asOf: blank }] }, { today }).positions,
      [{ symbol: "sz002242", name: "sz002242", qty: 100, cost: 10, asOf: "2026-12-03" }]);
  const opening = (body) => code(() => normalizeOpening({ cash: 1000, positions: [], ...body }, { today }));
  const row = (extra) => ({ positions: [{ symbol: "sz002242", qty: 100, cost: 10, ...extra }] });
  for (const bad of [{ cash: -1 }, { cash: "1000" }, { cash: undefined }, { cash: null }, { cash: "" }, { positions: "" }, row({ cost: 0 }),
    row({ cost: "" }), row({ qty: 50.5 }), row({ qty: null }), row({ symbol: "" }), row({ asOf: "2026-02-30" }),
    { positions: [{ symbol: "sz002242", qty: 100, cost: 10 }, { symbol: "002242", qty: 200, cost: 11 }] }])
    assert.equal(opening(bad), "INVALID_TRADE", JSON.stringify(bad));
  assert.equal(opening(row({ asOf: "2026-12-05" })), "FUTURE_DATE");
});

test("opening holdings count as bought on their date; fees reach cash and the realised result", () => {
  const trade = (side, symbol, qty, price, fee, tradeDate) => rec("trade", { side, symbol, name: symbol, qty, price, fee, tradeDate });
  const opening = rec("opening", { cash: 10000, positions: [
    { symbol: "sz002242", name: "联化科技", qty: 1000, cost: 10, asOf: "2026-12-02" },
    { symbol: "sz002696", name: "sz002696", qty: 300, cost: 15.52, asOf: "2026-12-03" },
  ] });
  const closeOut = trade("sell", "sz002242", 1500, 10, 5, today); // recorded first, folded after the 12-03 trades
  const s = foldLedger([
    opening, closeOut,
    trade("buy", "sz002242", 1000, 12, 5, "2026-12-03"),
    trade("sell", "sz002242", 500, 13, 5, "2026-12-03"),
    trade("buy", "sh600261", 200, 11.98, 5, today),
    trade("buy", "sz002242", 100, 9, 0, today), // after the close: a new position, not blended into the old cost
  ], { today });
  assert.equal(s.cash, 16184);
  assert.equal(s.cashNegative, false);
  assert.equal(s.feesToday, 10);
  assert.deepEqual(s.soldToday, [{ symbol: "sz002242", qty: 1500, price: 10 }]);
  // (13 − 11) × 500 + (10 − 11) × 1500 − 15 in fees: every sell of the round trip counts, not only the last one.
  assert.deepEqual(s.realized, [{ symbol: "sz002242", name: "联化科技", closedOn: today, pnl: -515 }]);
  assert.deepEqual(s.positions.map((p) => [p.symbol, p.qty, p.sellableQty, p.avgCost, p.openedOn, p.boughtTodayQty, p.boughtTodayCost]), [
    ["sz002696", 300, 300, 15.52, "2026-12-03", 0, 0],
    ["sh600261", 200, 0, 11.98, today, 200, 2396],
    ["sz002242", 100, 0, 9, today, 100, 900],
  ]);
  // Money is summed in cents and averages drop binary noise: 0.3 − 3 × 0.1 is exactly 0, not negative.
  const dimes = foldLedger([rec("opening", { cash: 0.3, positions: [] }), ...[1, 2, 3].map(() => buy("sz002242", 1, 0.1, "2026-12-01"))], { today });
  assert.deepEqual([dimes.cash, dimes.cashNegative, dimes.positions[0].avgCost], [0, false, 0.1]);
});

test("the replay refuses what would break the ledger, and a void can repair it", () => {
  const opts = { today, isKnownTradingDate: known };
  const records = [...base(), sell("sz002696", 1200, 16.48, today)];
  // A backdated sell takes shares that the later sell needs.
  assert.equal(code(() => assertAppendable(records, sell("sz002696", 100, 16, "2026-12-01"), opts)), "INSUFFICIENT_SELLABLE");
  // Voiding a sell is fine; voiding it twice, or voiding the void, is not.
  const voidSell = rec("void", { targetId: records[4].id });
  assert.equal(code(() => assertAppendable(records, voidSell, opts)), null);
  const withVoid = [...records, voidSell];
  assert.equal(code(() => assertAppendable(withVoid, rec("void", { targetId: records[4].id }), opts)), "VOID_TARGET_MISSING");
  assert.equal(code(() => assertAppendable(withVoid, rec("void", { targetId: voidSell.id }), opts)), "VOID_TARGET_MISSING");
  assert.deepEqual(foldLedger(withVoid, { today }).active.map((r) => r.id), records.slice(0, 4).map((r) => r.id));
  // An opening can be recorded again only when nothing still in effect comes before it.
  const first = rec("opening", { cash: 1, positions: [] });
  assert.equal(code(() => assertAppendable([first, rec("void", { targetId: first.id })], rec("opening", { cash: 2, positions: [] }), opts)), null);
  const ledger = base();
  assert.equal(code(() => assertAppendable([...ledger, rec("void", { targetId: ledger[0].id })], rec("opening", { cash: 2, positions: [] }), opts)), "OPENING_NOT_FIRST");
  // Controller ruling: date checks apply to the new record only. A recorded trade on a day the calendar
  // now calls closed does not block a new valid trade; a new trade on that day is still refused.
  const closed = { today, isKnownTradingDate: (d) => d !== "2026-11-26" };
  assert.equal(code(() => assertAppendable(ledger, buy("sz002242", 100, 37, today), closed)), null);
  assert.equal(code(() => assertAppendable(ledger, buy("sz002242", 100, 37, "2026-11-26"), closed)), "NOT_TRADING_DAY");
  // Nor does a recorded date after today (the clock went back) block a new record or the fold.
  assert.equal(code(() => assertAppendable(ledger, buy("sz002242", 100, 37, "2026-12-03"), { today: "2026-12-03", isKnownTradingDate: known })), null);
  // Record ids must be unique, or a void could not say which record it means.
  assert.equal(code(() => assertAppendable(ledger, { ...buy("sz002242", 100, 37, today), id: ledger[1].id }, opts)), "INVALID_TRADE");
  // foldLedger refuses records that do not add up or were not stored in normalised form.
  assert.equal(code(() => foldLedger([sell("sz002242", 100, 10, "2026-12-01")], { today })), "INSUFFICIENT_SELLABLE");
  assert.equal(code(() => foldLedger([{ ...buy("sz002242", 100, 10, "2026-12-01"), symbol: "002242" }], { today })), "INVALID_TRADE");
  const { fee, ...noFee } = buy("sz002242", 100, 10, "2026-12-01");
  assert.equal(code(() => foldLedger([noFee], { today })), "INVALID_TRADE");
  assert.equal(code(() => foldLedger([{ ...buy("sz002242", 100, 10, "2026-12-01"), fee: null }], { today })), "INVALID_TRADE");
  assert.equal(code(() => foldLedger([rec("opening", { cash: 1, positions: null })], { today })), "INVALID_TRADE");
});

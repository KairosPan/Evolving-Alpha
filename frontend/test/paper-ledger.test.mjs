import test from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_FILE, PaperLedgerError, orderId, foldAccount, checkAppend, applyRecord, sellableOf, spentKey,
} from "../paper-ledger.mjs";

// Builders for ledger records; every record carries v, kind, id, at and date.
const at = (date, clock = "10:00:00") => `${date}T${clock}+08:00`;
const open = (date = "2026-12-18") => ({
  v: 1, kind: "open", id: "open", at: at(date, "15:10:00"), date, capitalCents: 10_000_000, by: "system", opId: null,
});
const order = (date, origin, fields) => ({
  v: 1, kind: "order", id: orderId(date, origin, 1), at: at(date), date,
  symbol: "sz000796", name: "凯撒旅业", venue: "continuous", releaseAt: null, until: `${date}T15:00:00+08:00`,
  checkAt: null, reprice: false, how: "打板买", by: "plan", origin, plan: null, params: {}, quotedMs: 0, look: null,
  ...fields,
});
const fill = (ord, k, date, priceCents, qty, feesCents) => ({
  v: 1, kind: "fill", id: `${ord.id}:f${k}`, at: at(date, "10:01:00"), date,
  orderId: ord.id, priceCents, qty, feesCents, how: "吃卖盘", quotedMs: 0, look: null,
});
const cancel = (ord, date, why = "过期", by = "system") => ({
  v: 1, kind: "cancel", id: `${ord.id}:x`, at: at(date, "15:00:05"), date, orderId: ord.id, why, by,
});
const control = (date, what, fields = {}) => ({
  v: 1, kind: "control", id: fields.opId ? `owner:${fields.opId}` : `${date}:${what}`, at: at(date), date,
  what, by: fields.opId ? "owner" : "system", why: "", opId: null, ...fields,
});
const settle = (date, equityCents, owed = [], peakCents = equityCents) => ({
  v: 1, kind: "settle", id: `${date}:settle`, at: at(date, "15:05:00"), date,
  closesCents: {}, cashCents: equityCents, valueCents: 0, equityCents, peakCents, owed, notes: [],
});

const buy21 = order("2026-12-21", "buy.p1.e1", { side: "buy", priceCents: 675, qty: 4_500 });
const boughtOn21 = [open(), buy21, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 })];
const sell22 = order("2026-12-22", "sell.sz000796.stop", { side: "sell", priceCents: 726, qty: 4_500, how: "跌到就卖", by: "rule" });

const brokenBy = (fn) => assert.throws(fn, (error) => error instanceof PaperLedgerError && error.code === "BROKEN");

test("the account file keeps to the store's names", () => {
  assert.equal(ACCOUNT_FILE, "paper-account.jsonl");
});

test("nothing recorded is not opened; the opening gives 10,000,000 cents of cash", () => {
  const empty = foldAccount([]);
  assert.equal(empty.opened, null);
  assert.equal(empty.cashCents, 0);
  const account = foldAccount([open()]);
  assert.deepEqual(account.opened, { date: "2026-12-18", capitalCents: 10_000_000 });
  assert.equal(account.cashCents, 10_000_000);
  assert.equal(account.availableCents, 10_000_000);
  assert.equal(account.frozenCents, 0);
  assert.equal(account.positions.size, 0);
  assert.equal(account.peakCents, 10_000_000);
});

test("a record before the opening is BROKEN", () => {
  brokenBy(() => foldAccount([buy21]));
});

test("a buy fill: cash down by the amount and the fees, a lot dated that day, the cost with the fees", () => {
  const account = foldAccount(boughtOn21);
  assert.equal(account.cashCents, 6_961_711);
  const position = account.positions.get("sz000796");
  assert.equal(position.qty, 4_500);
  assert.equal(position.costCents, 3_038_289);
  assert.deepEqual(position.lots, [{ date: "2026-12-21", qty: 4_500 }]);
  assert.equal(position.openedOn, "2026-12-21");
  assert.equal(position.buyOrderId, buy21.id);
  assert.equal(position.name, "凯撒旅业");
  const state = account.orders.get(buy21.id);
  assert.equal(state.state, "done");
  assert.equal(state.filled, 4_500);
  assert.equal(state.remaining, 0);
  assert.equal(state.amountCents, 3_037_500);
  assert.equal(state.feesCents, 789);
  assert.equal(account.frozenCents, 0);
});

test("a fill's fees are the ones recorded, not reckoned again", () => {
  const account = foldAccount([open(), buy21, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 1, transfer: 0, stamp: 0 })]);
  assert.equal(account.cashCents, 10_000_000 - 3_037_500 - 1);
});

test("a resting buy freezes price × remaining and the worst fees", () => {
  const resting = order("2026-12-21", "buy.p1.e1", { side: "buy", priceCents: 743, qty: 2_600, venue: "auction" });
  const account = foldAccount([open(), resting]);
  assert.equal(account.orders.get(resting.id).state, "open");
  assert.equal(account.frozenCents, 1_932_319);
  assert.equal(account.availableCents, 8_067_681);
  assert.equal(account.cashCents, 10_000_000);
});

test("a held buy freezes too, and a partly filled one freezes only what is left", () => {
  const held = order("2026-12-21", "buy.p1.e1", { side: "buy", priceCents: 743, qty: 2_600, venue: "held" });
  const heldAccount = foldAccount([open(), held]);
  assert.equal(heldAccount.orders.get(held.id).state, "held");
  assert.equal(heldAccount.frozenCents, 1_932_319);
  // 1,000 shares filled for 743,000 with the 5-yuan minimum paid: what is left
  // is 1,600 × 743 = 1,188,800 and the fees still due on it.
  const part = foldAccount([open(), held, fill(held, 1, "2026-12-21", 743, 1_000, { commission: 500, transfer: 7, stamp: 0 })]);
  const state = part.orders.get(held.id);
  assert.equal(state.state, "open");
  assert.equal(state.remaining, 1_600);
  // Commission on 1,931,800 in all is 483 < 500, so nothing more; transfer 19 − 7 = 12.
  assert.equal(part.frozenCents, 1_188_800 + 12);
});

test("today's shares are not sellable today", () => {
  const position = foldAccount(boughtOn21).positions.get("sz000796");
  assert.equal(sellableOf(position, "2026-12-21"), 0);
  assert.equal(sellableOf(position, "2026-12-22"), 4_500);
  assert.equal(sellableOf(undefined, "2026-12-22"), 0);
});

test("a sell that empties the position records the closed trade", () => {
  const account = foldAccount([
    ...boughtOn21, sell22, fill(sell22, 1, "2026-12-22", 726, 4_500, { commission: 817, transfer: 33, stamp: 1_634 }),
  ]);
  assert.equal(account.positions.has("sz000796"), false);
  assert.equal(account.cashCents, 10_226_227);
  assert.equal(account.closed.length, 1);
  assert.deepEqual(account.closed[0], {
    symbol: "sz000796", name: "凯撒旅业", boughtOn: "2026-12-21", soldOn: "2026-12-22", qty: 4_500,
    pnlCents: 226_227, buyOrderId: buy21.id, sellOrderId: sell22.id,
  });
});

test("a sell in two fills closes one trade; a partial sell keeps the cost of what is left", () => {
  const halfway = foldAccount([...boughtOn21, sell22, fill(sell22, 1, "2026-12-22", 726, 2_000, { commission: 500, transfer: 15, stamp: 726 })]);
  const position = halfway.positions.get("sz000796");
  assert.equal(position.qty, 2_500);
  assert.equal(position.costCents, 1_687_938); // 3,038,289 × 2,500 / 4,500, rounded
  assert.deepEqual(position.lots, [{ date: "2026-12-21", qty: 2_500 }]);
  assert.equal(halfway.closed.length, 0);
  const done = foldAccount([
    ...boughtOn21, sell22,
    fill(sell22, 1, "2026-12-22", 726, 2_000, { commission: 500, transfer: 15, stamp: 726 }),
    fill(sell22, 2, "2026-12-22", 726, 2_500, { commission: 317, transfer: 18, stamp: 908 }),
  ]);
  assert.equal(done.closed.length, 1);
  assert.equal(done.closed[0].pnlCents, 226_227);
  assert.equal(done.cashCents, 10_226_227);
});

test("the same id twice: checkAppend refuses the second and the fold keeps the first", () => {
  const account = foldAccount(boughtOn21);
  const again = fill(buy21, 1, "2026-12-21", 600, 100, { commission: 500, transfer: 1, stamp: 0 });
  assert.throws(() => checkAppend(account, again), (error) => error instanceof PaperLedgerError && error.code === "DUPLICATE_ID");
  const folded = foldAccount([...boughtOn21, again]);
  assert.equal(folded.cashCents, 6_961_711);
  assert.equal(folded.positions.get("sz000796").qty, 4_500);
  assert.equal(folded.ids.has(again.id), true);
});

test("checkAppend is silent when the record fits, and applyRecord folds it in", () => {
  const account = foldAccount([open()]);
  assert.equal(checkAppend(account, buy21), undefined);
  applyRecord(account, buy21);
  assert.equal(account.orders.get(buy21.id).state, "open");
  assert.equal(account.frozenCents > 0, true);
});

test("a fill beyond the order, after its cancel, or a sell beyond what is sellable is BROKEN", () => {
  const fees = { commission: 500, transfer: 1, stamp: 0 };
  // Beyond the order.
  brokenBy(() => foldAccount([open(), buy21, fill(buy21, 1, "2026-12-21", 675, 4_600, fees)]));
  brokenBy(() => foldAccount([...boughtOn21, fill(buy21, 2, "2026-12-21", 675, 100, fees)]));
  // After its cancel.
  brokenBy(() => foldAccount([open(), buy21, cancel(buy21, "2026-12-21"), fill(buy21, 1, "2026-12-21", 675, 100, fees)]));
  // A sell of today's shares, or more than the position.
  const sellSameDay = order("2026-12-21", "sell.sz000796.stop", { side: "sell", priceCents: 700, qty: 4_500 });
  brokenBy(() => foldAccount([...boughtOn21, sellSameDay]));
  const sellTooMany = order("2026-12-22", "sell.sz000796.stop", { side: "sell", priceCents: 700, qty: 4_600 });
  brokenBy(() => foldAccount([...boughtOn21, sellTooMany]));
  // Two live sells together beyond what is sellable.
  const first = order("2026-12-22", "sell.sz000796.stop", { side: "sell", priceCents: 700, qty: 3_000 });
  const second = order("2026-12-22", "sell.sz000796.owner", { side: "sell", priceCents: 700, qty: 3_000, by: "owner" });
  brokenBy(() => foldAccount([...boughtOn21, first, second]));
  // A fill for an order never placed, and a sell with nothing held.
  brokenBy(() => foldAccount([open(), fill(buy21, 1, "2026-12-21", 675, 100, fees)]));
  brokenBy(() => foldAccount([open(), sell22]));
});

test("the latest queue record of an order stands", () => {
  const queued = order("2026-12-21", "buy.p1.e1", { side: "buy", priceCents: 743, qty: 2_600 });
  const queue = (quotedMs, aheadShares, brokenCount = 0) => ({
    v: 1, kind: "queue", id: `${queued.id}:q${quotedMs}`, at: at("2026-12-21"), date: "2026-12-21",
    orderId: queued.id, aheadShares, volumeShares: 1_000, quotedMs, brokenCount,
  });
  const account = foldAccount([open(), queued, queue(1_000, 900_000), queue(2_000, 400_000, 1)]);
  const state = account.orders.get(queued.id);
  assert.deepEqual(state.queue, { aheadShares: 400_000, volumeShares: 1_000, quotedMs: 2_000, brokenCount: 1 });
  assert.equal(state.lastQuotedMs, 2_000);
});

test("settles give the equity history and the peak; drawdownResume restarts the peak from the latest settle", () => {
  const account = foldAccount([
    open(), settle("2026-12-21", 10_500_000), settle("2026-12-22", 8_800_000, [], 10_500_000),
    control("2026-12-22", "drawdownLock"),
  ]);
  assert.deepEqual(account.settles.map((s) => [s.date, s.equityCents]), [["2026-12-21", 10_500_000], ["2026-12-22", 8_800_000]]);
  assert.equal(account.lastSettle.date, "2026-12-22");
  assert.equal(account.peakCents, 10_500_000);
  const resumed = foldAccount([
    open(), settle("2026-12-21", 10_500_000), settle("2026-12-22", 8_800_000, [], 10_500_000),
    control("2026-12-22", "drawdownLock"), control("2026-12-23", "drawdownResume", { opId: "op-r1" }),
    settle("2026-12-23", 8_900_000),
  ]);
  assert.equal(resumed.peakCents, 8_900_000);
  assert.equal(resumed.controls.drawdownLocked, false);
});

test("stop holds until resume; a daily lock only on its date; a drawdown lock until resume; owed comes from the latest settle", () => {
  const stopped = foldAccount([open(), control("2026-12-21", "stop", { opId: "op-1", why: "看不懂" })]);
  assert.equal(stopped.controls.stopped, true);
  const later = foldAccount([
    open(), control("2026-12-21", "stop", { opId: "op-1" }), settle("2026-12-21", 10_000_000),
  ]);
  assert.equal(later.controls.stopped, true, "a stop is not lifted by the day ending");
  const resumed = foldAccount([open(), control("2026-12-21", "stop", { opId: "op-1" }), control("2026-12-22", "resume", { opId: "op-2" })]);
  assert.equal(resumed.controls.stopped, false);

  const daily = foldAccount([open(), control("2026-12-21", "dailyLock")]);
  assert.equal(daily.controls.dailyLockOn, "2026-12-21");

  const drawdown = foldAccount([open(), control("2026-12-21", "drawdownLock"), settle("2026-12-22", 8_000_000, [], 10_000_000)]);
  assert.equal(drawdown.controls.drawdownLocked, true);

  const owed = foldAccount([
    open(), settle("2026-12-21", 10_000_000, [{ symbol: "sz000796", why: "收盘没板" }]),
    settle("2026-12-22", 10_000_000, [{ symbol: "sh600000", why: "没卖掉" }]),
  ]);
  assert.deepEqual(owed.owed, [{ symbol: "sh600000", why: "没卖掉" }]);
});

test("a spent 到点卖 is keyed on its time, so two timed sells on one holding stay apart and a replaced list keeps it", () => {
  const account = foldAccount([
    open(), control("2026-12-22", "ruleSpent", {
      id: "2026-12-22:ruleSpent:sz000796:at@10:30:00", symbol: "sz000796", time: "10:30:00", rule: 1,
    }),
  ]);
  assert.equal(account.spent.has("2026-12-22:sz000796:at@10:30:00"), true);
  assert.equal(account.spent.has(spentKey("2026-12-22", "sz000796", "10:30:00")), true);
  assert.equal(account.spent.has("2026-12-22:sz000796:at@14:30:00"), false);
  assert.equal(account.spent.has("2026-12-22:sz000796:1"), false);
  brokenBy(() => foldAccount([open(), control("2026-12-22", "ruleSpent", { symbol: "sz000796" })]));
  brokenBy(() => foldAccount([open(), control("2026-12-22", "ruleSpent", { symbol: "sz000796", rule: 1 })]));
  brokenBy(() => foldAccount([open(), control("2026-12-22", "ruleSpent", { symbol: "sz000796", time: "10:30" })]));
  brokenBy(() => foldAccount([open(), control("2026-12-22", "ruleSpent", { symbol: "sz000796", time: "10:30:00", rule: -1 })]));
});

test("the owner's controls are found by their opId: cancelRequest marks the order, sellNow is kept", () => {
  const account = foldAccount([
    ...boughtOn21, control("2026-12-22", "sellNow", { opId: "op-s", symbol: "sz000796" }), sell22,
    control("2026-12-22", "cancelRequest", { opId: "op-c", orderId: sell22.id }),
  ]);
  assert.equal(account.ops.get("op-s").what, "sellNow");
  assert.equal(account.ops.get("op-s").symbol, "sz000796");
  assert.equal(account.orders.get(sell22.id).cancelRequested, true);
  assert.equal(account.ids.has("owner:op-c"), true);
  brokenBy(() => foldAccount([open(), control("2026-12-22", "cancelRequest", { opId: "op-c", orderId: "nope" })]));
  brokenBy(() => foldAccount([open(), control("2026-12-22", "sellNow", { opId: "op-s" })]));
  brokenBy(() => foldAccount([open(), control("2026-12-22", "jump")]));
});

test("sell rules wait for the holding and go with it", () => {
  const rules = {
    v: 1, kind: "sellRules", id: "2026-12-21:rules:sz000796:1", at: at("2026-12-21"), date: "2026-12-21",
    symbol: "sz000796", rules: [{ kind: "跌到就卖" }], from: null, origin: "buy.p1.e1",
  };
  const account = foldAccount([open(), buy21, rules, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 })]);
  assert.deepEqual(account.positions.get("sz000796").rules, { list: [{ kind: "跌到就卖" }], from: null, at: rules.at });
  const sold = foldAccount([
    open(), buy21, rules, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 }),
    sell22, fill(sell22, 1, "2026-12-22", 726, 4_500, { commission: 817, transfer: 33, stamp: 1_634 }),
    order("2026-12-23", "buy.p2.e1", { side: "buy", priceCents: 700, qty: 100 }),
  ]);
  const rebuy = sold.orders.get(orderId("2026-12-23", "buy.p2.e1", 1)).record;
  const again = foldAccount([
    open(), buy21, rules, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 }),
    sell22, fill(sell22, 1, "2026-12-22", 726, 4_500, { commission: 817, transfer: 33, stamp: 1_634 }),
    rebuy, fill(rebuy, 1, "2026-12-23", 700, 100, { commission: 500, transfer: 1, stamp: 0 }),
  ]);
  assert.equal(again.positions.get("sz000796").rules, null, "a closed holding's rules do not carry to the next buy");
});

test("notes and what was not placed are kept", () => {
  const account = foldAccount([
    open(),
    { v: 1, kind: "note", id: "2026-12-21:note:exRights:sz000796", at: at("2026-12-21"), date: "2026-12-21", what: "exRights", text: "除权", symbol: "sz000796" },
    { v: 1, kind: "notPlaced", id: "2026-12-21:buy.p1.e1:n6", at: at("2026-12-21"), date: "2026-12-21", side: "buy", symbol: "sh600519", origin: "buy.p1.e1", gate: 6, why: "不够 100 股", look: null },
  ]);
  assert.equal(account.notes.length, 1);
  assert.equal(account.notPlaced.length, 1);
});

test("a record of an unknown kind or version, or without its fields, is BROKEN", () => {
  brokenBy(() => foldAccount([open(), { ...buy21, v: 2 }]));
  brokenBy(() => foldAccount([open(), { ...buy21, kind: "teleport" }]));
  brokenBy(() => foldAccount([open(), { ...buy21, qty: 0 }]));
  brokenBy(() => foldAccount([open(), { ...buy21, side: "short" }]));
  brokenBy(() => foldAccount([open(), { ...buy21, venue: "immediate" }]));
  brokenBy(() => foldAccount([open(), { ...buy21, date: "20261221" }]));
});

test("orderId keeps to the date, the origin and the attempt", () => {
  assert.equal(orderId("2026-12-21", "sell.sz000796.stop", 1), "2026-12-21:sell.sz000796.stop:1");
  assert.throws(() => orderId("2026-12-21", "sell/sz000796", 1), RangeError);
  assert.throws(() => orderId("2026-12-21", "", 1), RangeError);
  assert.throws(() => orderId("2026-12-21", "Sell.x", 1), RangeError);
  assert.throws(() => orderId("2026-12-21", "sell.x", 0), RangeError);
  assert.throws(() => orderId("12/21", "sell.x", 1), RangeError);
});

test("a settle's stored peak must be the ledger's", () => {
  brokenBy(() => foldAccount([open(), settle("2026-12-21", 10_500_000, [], 10_400_000)]));
  brokenBy(() => foldAccount([open(), settle("2026-12-21", 9_000_000)])); // the peak stays at the capital
  const ok = foldAccount([open(), settle("2026-12-21", 9_000_000, [], 10_000_000)]);
  assert.equal(ok.peakCents, 10_000_000);
});

test("drawdownResume without a drawdown lock is BROKEN", () => {
  brokenBy(() => foldAccount([
    open(), settle("2026-12-21", 9_000_000, [], 10_000_000), control("2026-12-22", "drawdownResume", { opId: "op-r" }),
  ]));
});

test("a late settle for an earlier day does not roll back the latest settle or what is owed", () => {
  const account = foldAccount([
    open(), settle("2026-12-22", 10_000_000, [{ symbol: "sh600000", why: "没卖掉" }]),
    settle("2026-12-21", 10_200_000, [{ symbol: "sz000796", why: "收盘没板" }], 10_000_000),
  ]);
  assert.equal(account.lastSettle.date, "2026-12-22");
  assert.deepEqual(account.owed, [{ symbol: "sh600000", why: "没卖掉" }]);
  assert.equal(account.settles.length, 2);
  assert.equal(account.peakCents, 10_000_000, "nor the peak");
  // Its stored peak must be the unchanged one.
  brokenBy(() => foldAccount([
    open(), settle("2026-12-22", 10_000_000), settle("2026-12-21", 10_200_000),
  ]));
});

test("a late settle does not lift the peak past a drawdown resume", () => {
  const account = foldAccount([
    open(), settle("2026-12-22", 8_000_000, [], 10_000_000), control("2026-12-22", "drawdownLock"),
    control("2026-12-23", "drawdownResume", { opId: "op-r" }),
    settle("2026-12-21", 9_500_000, [], 8_000_000),
  ]);
  assert.equal(account.peakCents, 8_000_000);
});

const waitingRules = (date, origin) => ({
  v: 1, kind: "sellRules", id: `${date}:rules:sz000796:1`, at: at(date, "20:00:00"), date,
  symbol: "sz000796", rules: [{ kind: "跌到就卖" }], from: { planId: "p1", version: 1 }, origin,
});
const fees100 = { commission: 500, transfer: 1, stamp: 0 };

test("rules waiting for a buy pass only to a holding of that buy's origin", () => {
  const rules = waitingRules("2026-12-21", "buy.p1.e1");
  const later = order("2027-01-11", "buy.p9.e1", { side: "buy", priceCents: 700, qty: 100 });
  // The buy is cancelled with nothing held; a later buy of another origin gets the fallback.
  const cancelled = foldAccount([open(), buy21, rules, cancel(buy21, "2026-12-21"), later, fill(later, 1, "2027-01-11", 700, 100, fees100)]);
  assert.equal(cancelled.positions.get("sz000796").rules, null, "the later buy gets the fallback");
});

test("a buy that lapses with no cancel record frees its cash and leaves its rules behind", () => {
  const rules = waitingRules("2026-12-21", "buy.p1.e1");
  const later = order("2027-01-11", "buy.p9.e1", { side: "buy", priceCents: 700, qty: 100 });
  const before = foldAccount([open(), buy21, rules]);
  assert.equal(before.frozenCents > 0, true);
  const account = foldAccount([open(), buy21, rules, later]);
  const lapsed = account.orders.get(buy21.id);
  assert.equal(lapsed.state, "cancelled");
  assert.equal(lapsed.lapsed, true);
  assert.equal(account.live.has(buy21.id), false);
  // Only the 2027 buy is frozen now: 100 × 700 and the 5-yuan minimum and 1 cent.
  assert.equal(account.frozenCents, 70_000 + 500 + 1);
  applyRecord(account, fill(later, 1, "2027-01-11", 700, 100, fees100));
  assert.equal(account.positions.get("sz000796").rules, null, "the later buy gets the fallback");
  // The lapsed order cannot fill; the cancel that says why it ended is still taken.
  brokenBy(() => checkAppend(account, fill(buy21, 1, "2027-01-11", 675, 100, fees100)));
  assert.equal(checkAppend(account, cancel(buy21, "2027-01-11", "过期")), undefined);
});

test("a second attempt of the same buy takes the rules", () => {
  const rules = waitingRules("2026-12-21", "buy.p1.e1");
  const attempt2 = { ...buy21, id: orderId("2026-12-21", "buy.p1.e1", 2), at: at("2026-12-21", "10:30:00") };
  const account = foldAccount([
    open(), rules, buy21, cancel(buy21, "2026-12-21", "没封住"), attempt2,
    fill(attempt2, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 }),
  ]);
  assert.deepEqual(account.positions.get("sz000796").rules, { list: [{ kind: "跌到就卖" }], from: { planId: "p1", version: 1 }, at: rules.at });
});

test("rules registered the evening before their buy are kept for it", () => {
  const rules = waitingRules("2026-12-20", "buy.p1.e1");
  const account = foldAccount([
    open(), rules, buy21, fill(buy21, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 }),
  ]);
  assert.deepEqual(account.positions.get("sz000796").rules.list, [{ kind: "跌到就卖" }]);
  assert.equal(account.waitingRules.size, 0, "they moved to the holding");
});

test("rules for a symbol not held need their buy's origin", () => {
  brokenBy(() => foldAccount([open(), { ...waitingRules("2026-12-21", "buy.p1.e1"), origin: undefined }]));
});

test("waiting rules of a buy that died unfilled are dropped at the next day's record; one that filled became the position's", () => {
  const X = "buy.p-20261221.v1-b1";
  const buy = order("2026-12-21", X, { side: "buy", priceCents: 675, qty: 4_500 });
  const rules = waitingRules("2026-12-21", X);
  const nextDay = control("2026-12-22", "stop");
  // The buy expired unfilled on the 21st: still kept through the rest of that day, gone at the 22nd's first record.
  const sameDay = foldAccount([open(), buy, rules, cancel(buy, "2026-12-21")]);
  assert.equal(sameDay.waitingRules.has(X), true, "a later attempt the same day may still take them");
  const account = foldAccount([open(), buy, rules, cancel(buy, "2026-12-21"), nextDay]);
  assert.equal(account.waitingRules.has(X), false);
  // Lapsed with no cancel record: the same.
  assert.equal(foldAccount([open(), buy, rules, nextDay]).waitingRules.has(X), false);
  // Registered the evening before, with no order of that origin yet: kept for it.
  const early = waitingRules("2026-12-20", X);
  assert.equal(foldAccount([open(), early, nextDay]).waitingRules.has(X), true);
  // One that filled became the position's.
  const filled = foldAccount([open(), buy, rules, fill(buy, 1, "2026-12-21", 675, 4_500, { commission: 759, transfer: 30, stamp: 0 }), nextDay]);
  assert.equal(filled.waitingRules.has(X), false);
  assert.deepEqual(filled.positions.get("sz000796").rules.list, [{ kind: "跌到就卖" }]);
});

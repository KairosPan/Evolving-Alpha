import test from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { ACCOUNT_FILE, foldAccount, orderId } from "../paper-ledger.mjs";
import { SETTINGS_FILE } from "../paper-risk.mjs";
import { createPaperAccount, settleForTests } from "../paper-account.mjs";
import { book, instant, look } from "./fixtures/paper-books.mjs";

const TODAY = "2026-12-21"; // a Monday
const YESTERDAY = "2026-12-18"; // the Friday before

// ---- Ledger records written straight into the store, as an earlier run would have ----
const iso = (date, clock) => `${date}T${clock}+08:00`;
const rec = (kind, id, date, clock, fields) => ({ v: 1, kind, id, at: iso(date, clock), date, ...fields });
const opened = (date = YESTERDAY) => rec("open", "open", date, "09:00:00", { capitalCents: 10_000_000, by: "system", opId: null });
const STOP_DAYS = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];

// 4,500 凯撒旅业 bought at 6.75 on the Friday: cost 3,038,289 with the fees, stop line 6.41.
// rules: null registers none (the fallback applies).
function holding({ symbol = "sz000796", name = "凯撒旅业", qty = 4_500, priceCents = 675, rules = STOP_DAYS, date = YESTERDAY } = {}) {
  const origin = `buy.p-${date.replaceAll("-", "")}.e-${symbol}`;
  const id = orderId(date, origin, 1);
  return [
    rec("order", id, date, "10:00:00", {
      side: "buy", symbol, name, priceCents, qty, venue: "continuous", releaseAt: null, until: null, checkAt: null,
      reprice: false, how: "打板", by: "plan", origin, plan: null, params: null, quotedMs: 0, look: null,
    }),
    rec("fill", `${id}:f1`, date, "10:01:00", {
      orderId: id, priceCents, qty, feesCents: { commission: 759, transfer: 30, stamp: 0 }, how: "吃卖盘", quotedMs: 0, look: null,
    }),
    ...(rules ? [rec("sellRules", `${date}:rules:${symbol}:1`, date, "10:02:00", { symbol, rules, from: null })] : []),
  ];
}

// The closes the books below open from (their previous closes).
const PREV = { sz000796: 700, sh600100: 1000, sz000200: 500 };

// A ledger opened before today was settled on the Friday, as a running service
// would have done: without it, the first look of today catches that settle up.
function withFridaySettle(seed) {
  if (seed.some((r) => r.kind === "settle") || !seed.some((r) => r.kind === "open" && r.date < TODAY)) return seed;
  const before = seed.filter((r) => r.date <= YESTERDAY);
  const after = seed.filter((r) => r.date > YESTERDAY);
  const fold = foldAccount(before);
  const closesCents = {};
  let valueCents = 0;
  for (const [symbol, position] of fold.positions) {
    closesCents[symbol] = PREV[symbol];
    valueCents += PREV[symbol] * position.qty;
  }
  const equityCents = fold.cashCents + valueCents;
  return [
    ...before,
    rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
      closesCents, cashCents: fold.cashCents, valueCents, equityCents, peakCents: Math.max(fold.peakCents, equityCents), owed: [], notes: [],
    }),
    ...after,
  ];
}

// ---- Books of the three stocks the tests trade ----
const kaisa = (at, fields = {}) => book({ symbol: "sz000796", name: "凯撒旅业", at, prev: 700, last: 700, bids: [[699, 100_000]], asks: [[701, 100_000]], ...fields });
const jia = (at, fields = {}) => book({ symbol: "sh600100", name: "甲股份", at, prev: 1000, last: 1005, bids: [[1004, 10_000]], asks: [[1006, 10_000]], ...fields });
const yi = (at, fields = {}) => book({ symbol: "sz000200", name: "乙股份", at, prev: 500, last: 501, bids: [[500, 10_000]], asks: [[502, 10_000]], ...fields });
const sealedYi = (at, volume, bid = 1_000_000) => yi(at, { last: 550, bids: [[550, bid]], asks: [], volume });
// The opening auction's book of 乙 at its limit: matched 200,000 at 5.50, 3,000,000 unmatched bids.
const auctionYi = (at, fields = {}) => yi(at, {
  last: 500, open: 0, volume: 0, bids: [[550, 200_000], [0, 3_000_000]], asks: [[550, 200_000]], ...fields,
});

const NAMES = { sz000796: "凯撒旅业", sh600100: "甲股份", sz000200: "乙股份" };
const intent = (symbol, method, fields = {}) => ({
  origin: `buy.p-20261221.e-${symbol}`,
  plan: { planId: "p-20261221", version: 1, entryId: `e-${symbol}` },
  symbol, name: NAMES[symbol], method, fraction: 3, modes: ["发酵"], params: {}, ...fields,
});
const failedLook = (at) => ({ at: instant(at), fetched: instant(at), ok: false, stale: false, books: new Map() });
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A daily lock of 5%: the tests that drop 凯撒 to its limit down for other
// reasons (a 3% loss of the Friday's equity) are not about the lock.
const LOOSE_LOCK = { values: { maxNames: 3, nameShare: [1, 3], dailyLossPct: 5, drawdownPct: 15 }, at: iso(YESTERDAY, "20:00:00"), by: "owner", why: "测试", opId: "loose" };

function setup(t, { seed: given = [opened()], settled = true, fs = nodeFs, beforeSeed = () => {}, settings = null, ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paper-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  beforeSeed(dir);
  const store = createStore({ dir, fs });
  if (settings) store.appendLine(SETTINGS_FILE, settings);
  const seed = settled ? withFridaySettle(given) : given;
  for (const record of seed) store.appendLine(ACCOUNT_FILE, record);
  let clock = instant("09:00:00");
  const make = (more = {}) => {
    const account = createPaperAccount({ store, now: () => clock, stageNow: () => "发酵", ...options, ...more });
    account.start();
    return account;
  };
  const lines = () => store.readLines(ACCOUNT_FILE).records;
  let seen = seed.length;
  // The records appended since the last call (the seeded ones are not).
  const fresh = () => {
    const all = lines();
    const out = all.slice(seen);
    seen = all.length;
    return out;
  };
  return { dir, store, make, lines, fresh, setNow: (at) => { clock = instant(at); } };
}
const kinds = (records) => records.map((r) => r.kind);

test("the account opens itself once with 100,000", (t) => {
  const s = setup(t, { seed: [] });
  const account = s.make();
  assert.deepEqual(account.status(), { readable: true, error: null, opened: { date: TODAY, capitalCents: 10_000_000 }, waitingClose: false });
  const records = s.lines();
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, "open");
  assert.equal(records[0].capitalCents, 10_000_000);
  assert.equal(records[0].by, "system");
  s.make(); // a restart
  assert.equal(s.lines().length, 1);
});

test("symbols: the orders, then the holdings, then the plan's", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()], triggers: { symbols: () => ["sz000200", "sz000796"], intents: () => [] } });
  s.setNow("10:00:00");
  const account = s.make({ triggers: { symbols: () => ["sz000200", "sz000796"], intents: () => [] } });
  const l = look("10:00:00", [kaisa("10:00:00"), jia("10:00:00")]);
  account.onLook(l);
  account.submitBuy(intent("sh600100", "低吸", { params: { priceCents: 1000 } }), l);
  assert.deepEqual(account.symbols(), [
    { symbol: "sh600100", why: "order" }, { symbol: "sz000796", why: "holding" }, { symbol: "sz000200", why: "plan" },
  ]);
});

test("one look goes match → sells → buys → cancels, and its records are appended in that order", (t) => {
  const z = intent("sz000200", "低吸", { fraction: 1, params: { priceCents: 500 } });
  const s = setup(t, {
    seed: [opened(), ...holding()],
    triggers: { symbols: () => [], intents: (c) => (c.clock === "10:30:00" ? [z] : []) },
  });
  const account = s.make();
  const l0 = look("10:00:00", [kaisa("10:00:00"), jia("10:00:00")]);
  account.onLook(l0);
  const y = account.submitBuy(intent("sh600100", "低吸", { fraction: 2, params: { priceCents: 1000, windowEnd: "10:30:00" } }), l0);
  assert.equal(y.order.qty, 2_000);
  assert.equal(y.order.until, "10:30:00");
  s.fresh();

  account.onLook(look("10:30:00", [
    kaisa("10:30:00", { last: 640, bids: [[639, 100_000]], asks: [[641, 100_000]] }),
    jia("10:30:00", { last: 1000, asks: [[1000, 5_000]], bids: [[999, 10_000]] }),
    yi("10:30:00"),
  ]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill", "order", "order", "cancel"]);
  const [fill, sell, buy, cancel] = records;
  assert.deepEqual([fill.orderId, fill.qty, fill.priceCents, fill.how], [y.order.id, 1_000, 1000, "吃卖盘"]);
  assert.deepEqual([sell.side, sell.symbol, sell.priceCents, sell.qty, sell.how, sell.by, sell.origin],
    ["sell", "sz000796", 630, 4_500, "跌到就卖", "rule", "sell.sz000796.stop"]);
  assert.equal(sell.venue, "continuous");
  assert.equal(sell.reprice, true);
  assert.deepEqual([buy.side, buy.symbol, buy.priceCents, buy.qty, buy.how, buy.by], ["buy", "sz000200", 500, 1_900, "低吸", "plan"]);
  assert.deepEqual([cancel.orderId, cancel.why], [y.order.id, "时间窗到了"]);
});

test("a stale look neither triggers nor matches; a cancel due in it waits for the next good look, which matches first", (t) => {
  const s = setup(t);
  const account = s.make();
  const l0 = look("10:00:00", [jia("10:00:00")]);
  account.onLook(l0);
  const y = account.submitBuy(intent("sh600100", "低吸", { fraction: 2, params: { priceCents: 1000, windowEnd: "10:30:00" } }), l0);
  s.fresh();
  const due = (at) => [jia(at, { last: 1000, asks: [[1000, 5_000]] })];
  account.onLook(look("10:30:00", due("10:30:00"), { stale: true }));
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("10:30:03", due("10:30:03")));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill", "cancel"]);
  assert.equal(records[0].qty, 1_000);
  assert.equal(records[1].orderId, y.order.id);
});

test("the quotes come back: a queued buy fills on the volume traded in the gap, a 低吸 fills at its price if the day's low went below it (断档后补记), a sell that was due goes at the new look's prices", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()], settings: LOOSE_LOCK });
  const account = s.make();
  const l0 = look("10:00:00", [kaisa("10:00:00"), sealedYi("10:00:00", 5_000_000), jia("10:00:00", { low: 1002 })]);
  account.onLook(l0);
  const board = account.submitBuy(intent("sz000200", "打板", { fraction: 1 }), l0).order;
  const dip = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0).order;
  assert.equal(board.qty, 1_800);
  assert.equal(dip.qty, 1_000);
  account.onLook(look("10:00:03", [kaisa("10:00:03"), sealedYi("10:00:03", 5_000_000), jia("10:00:03", { low: 1002 })]));
  const queued = s.fresh().filter((r) => r.kind === "queue");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].aheadShares, 1_000_000);

  account.onLook(look("10:00:06", [kaisa("10:00:06", { last: 600 })], { stale: true }));
  account.onLook(failedLook("10:00:09"));
  assert.deepEqual(s.fresh(), []);

  account.onLook(look("10:00:30", [
    kaisa("10:00:30", { last: 630, bids: [[629, 100_000]], asks: [[631, 100_000]] }),
    sealedYi("10:00:30", 6_200_000, 900_000),
    jia("10:00:30", { last: 1003, low: 998, asks: [[1004, 10_000]] }),
  ]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill", "fill", "order"]);
  assert.deepEqual([records[0].orderId, records[0].qty, records[0].priceCents, records[0].how], [board.id, 1_800, 550, "排队排到"]);
  assert.deepEqual([records[1].orderId, records[1].qty, records[1].priceCents, records[1].how], [dip.id, 1_000, 1000, "断档后补记"]);
  assert.deepEqual([records[2].side, records[2].priceCents, records[2].qty], ["sell", 630, 4_500]);
});

// A 排板 for 乙 at 09:15:03; then the 09:19:45 look as given.
function boardAt0919(t, lookAt0919, { entryHolds, params = { minSealWan: 1000 } } = {}) {
  const s = setup(t, entryHolds ? { entryHolds } : {});
  const account = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  account.onLook(l1);
  const order = account.submitBuy(intent("sz000200", "排板", { params }), l1).order;
  s.fresh();
  account.onLook(lookAt0919);
  return { order, records: s.fresh() };
}

test("排板 at 09:19:45: cancelled before 09:20 when the auction is not at the limit, the seal is under minSealWan, entryHolds says no, or the quote is too old (没看清竞价)", (t) => {
  const kept = boardAt0919(t, look("09:19:45", [auctionYi("09:19:45")]));
  assert.equal(kept.order.checkAt, "09:19:45");
  assert.equal(kept.order.venue, "auction");
  assert.equal(kept.order.priceCents, 550);
  assert.equal(kept.order.qty, 5_400);
  assert.deepEqual(kept.records, []);

  const cancelled = (lookAt0919, options) => {
    const { order, records } = boardAt0919(t, lookAt0919, options);
    assert.deepEqual(kinds(records), ["cancel"]);
    assert.equal(records[0].orderId, order.id);
    assert.ok(records[0].at < iso(TODAY, "09:20:00"));
    return records[0].why;
  };
  assert.equal(cancelled(look("09:19:45", [auctionYi("09:19:45", { bids: [[540, 200_000], [0, 100_000]], asks: [[540, 200_000]] })])),
    "竞价价格不在涨停价");
  assert.equal(cancelled(look("09:19:45", [auctionYi("09:19:45", { bids: [[550, 200_000], [0, 1_000_000]] })])),
    "竞价封单不到 1000 万");
  assert.equal(cancelled(look("09:19:45", [auctionYi("09:19:45")]), { entryHolds: () => false }), "这一条的条件不再成立");
  assert.match(cancelled(look("09:19:45", [auctionYi("09:19:20")])), /没看清竞价/);
  assert.match(cancelled(look("09:19:45", [auctionYi("09:19:45")], { stale: true })), /没看清竞价/);
});

test("first up at 09:22 the 排板 stays in and it is noted (没能在 09:20 前决定)", (t) => {
  const s = setup(t);
  const first = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  first.onLook(l1);
  const order = first.submitBuy(intent("sz000200", "排板"), l1).order;
  s.fresh();
  const again = s.make(); // the service comes back at 09:22
  again.onLook(look("09:22:00", [auctionYi("09:22:00")]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["note"]);
  assert.equal(records[0].what, "undecided");
  assert.equal(records[0].symbol, "sz000200");
  assert.match(records[0].text, /没能在 09:20 前决定/);
  again.onLook(look("09:22:03", [auctionYi("09:22:03")]));
  assert.deepEqual(s.fresh(), []);
  assert.equal(order.venue, "auction");
});

test("from 09:20 to 09:30 nothing is cancelled; a cancel asked then goes at 09:30:00, after the open's fills", (t) => {
  const s = setup(t);
  const first = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  const l2 = look("09:15:06", [auctionYi("09:15:06")]);
  const l3 = look("09:19:45", [auctionYi("09:19:45")]);
  first.onLook(l1);
  const order = first.submitBuy(intent("sz000200", "排板"), l1).order;
  first.onLook(l2);
  first.onLook(l3);
  // The owner asks to cancel at 09:21; the service restarts.
  s.store.appendLine(ACCOUNT_FILE, rec("control", "owner:op-1", TODAY, "09:21:00", {
    what: "cancelRequest", orderId: order.id, by: "owner", why: "不要了", opId: "op-1",
  }));
  s.fresh();
  const account = s.make();
  account.rebuildDay([l1, l2, l3]);
  account.onLook(look("09:22:00", [auctionYi("09:22:00")]));
  assert.deepEqual(s.fresh(), []);

  const opening = (at, volume) => yi(at, { last: 550, open: 550, volume, bids: [[550, 2_000_000]], asks: [] });
  account.onLook(look("09:25:03", [opening("09:25:03", 3_201_000)]));
  const open = s.fresh();
  assert.deepEqual(kinds(open), ["fill", "queue"]);
  assert.deepEqual([open[0].qty, open[0].how], [1_000, "竞价排到"]);
  assert.equal(open[1].aheadShares, 0);
  account.onLook(look("09:29:50", [opening("09:25:03", 3_201_000)]));
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("09:30:00", [opening("09:30:00", 3_203_000)]));
  const at0930 = s.fresh();
  assert.deepEqual(kinds(at0930), ["fill", "cancel"]);
  assert.deepEqual([at0930[0].qty, at0930[0].how], [2_000, "排队排到"]);
  assert.deepEqual([at0930[1].orderId, at0930[1].by], [order.id, "owner"]);
});

// 乙 after the auction: open 5.05, ask 5.06.
const afterOpenYi = (at, fields = {}) => yi(at, { last: 505, open: 505, volume: 1_000_000, bids: [[505, 10_000]], asks: [[506, 10_000]], ...fields });

test("the view's orders carry a held order's release time and what is ahead of a 排板 in the opening auction", (t) => {
  const s = setup(t);
  const account = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  account.onLook(l1);
  const board = account.submitBuy(intent("sz000200", "排板"), l1).order;
  account.onLook(look("09:15:06", [auctionYi("09:15:06")]));
  s.setNow("09:15:07");
  const before = account.view().orders.find((o) => o.id === board.id);
  // Everything at the limit the first time it is seen there: 200,000 matched + 3,000,000 unmatched bids.
  assert.equal(before.auctionAheadShares, 3_200_000);
  assert.equal(before.releaseAt, null);

  // After the open's match the opening-auction count is gone (the queue says what is ahead).
  s.setNow("09:26:00");
  account.onLook(look("09:26:00", [yi("09:25:03", { last: 550, open: 550, volume: 200_000, bids: [[550, 3_000_000]], asks: [] })]));
  assert.equal(account.view().orders.find((o) => o.id === board.id).auctionAheadShares, null);

  // A 开盘买 is held until 09:30:00.
  const other = setup(t);
  const second = other.make();
  const l = look("09:26:00", [afterOpenYi("09:25:03")]);
  other.setNow("09:26:00");
  second.onLook(l);
  const held = second.submitBuy(intent("sz000200", "开盘买"), l).order;
  assert.equal(second.view().orders.find((o) => o.id === held.id).releaseAt, "09:30:00");
});

test("a held order recalled before 09:30:00 never goes out", (t) => {
  const s = setup(t);
  const account = s.make();
  const l = look("09:26:00", [afterOpenYi("09:25:03")]);
  account.onLook(l);
  const order = account.submitBuy(intent("sz000200", "开盘买"), l).order;
  assert.deepEqual([order.venue, order.priceCents, order.releaseAt, order.until], ["held", 510, "09:30:00", "09:35:00"]);
  s.fresh();
  s.setNow("09:28:00");
  const { record } = account.recall(order.id, { why: "换版收回" });
  assert.deepEqual([record.kind, record.orderId, record.why], ["cancel", order.id, "换版收回"]);
  account.onLook(look("09:30:00", [afterOpenYi("09:30:00", { last: 507, asks: [[506, 100_000]] })]));
  assert.deepEqual(kinds(s.fresh()), ["cancel"]);
});

test("held orders go out once at 09:30:00, also after a restart at 09:27", (t) => {
  const s = setup(t);
  const first = s.make();
  const l0 = look("09:26:00", [afterOpenYi("09:25:03")]);
  first.onLook(l0);
  const order = first.submitBuy(intent("sz000200", "开盘买"), l0).order;
  assert.equal(order.qty, 5_800);
  s.fresh();
  const account = s.make(); // restarted at 09:27
  account.rebuildDay([l0]);
  account.onLook(look("09:29:50", [afterOpenYi("09:25:03")]));
  assert.deepEqual(s.fresh(), []);
  const l930 = look("09:30:00", [afterOpenYi("09:30:00", { last: 507, volume: 1_100_000, bids: [[507, 10_000]], asks: [[508, 10_000]] })]);
  account.onLook(l930);
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill"]);
  assert.deepEqual([records[0].orderId, records[0].qty, records[0].priceCents], [order.id, 2_000, 508]);
  account.onLook(l930);
  s.make().onLook(l930); // and once more after another restart
  assert.deepEqual(s.fresh(), []);
});

test("the opening's leftovers: an unfilled 竞价买 is cancelled at 09:30; a 排板 carried on queues until its until", (t) => {
  const s = setup(t);
  const account = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  account.onLook(l1);
  const board = account.submitBuy(intent("sz000200", "排板", { params: { until: "10:00:00" } }), l1).order;
  account.onLook(look("09:15:06", [auctionYi("09:15:06")]));
  account.onLook(look("09:19:45", [auctionYi("09:19:45")]));
  const l2 = look("09:21:00", [jia("09:21:00", { last: 1000, open: 0, volume: 0, bids: [[1000, 50_000]], asks: [[1000, 50_000], [0, 20_000]] })]);
  account.onLook(l2);
  const auctionBuy = account.submitBuy(intent("sh600100", "竞价买"), l2).order;
  assert.deepEqual([auctionBuy.venue, auctionBuy.priceCents, auctionBuy.qty], ["auction", 1020, 2_900]);
  s.fresh();

  account.onLook(look("09:25:03", [
    yi("09:25:03", { last: 550, open: 550, volume: 3_000_000, bids: [[550, 2_000_000]], asks: [] }),
    jia("09:25:03", { last: 1020, open: 1020, volume: 200_000, bids: [[1019, 1_000]], asks: [[1021, 1_000]] }),
  ]));
  const open = s.fresh();
  assert.deepEqual(kinds(open), ["queue"]);
  assert.deepEqual([open[0].orderId, open[0].aheadShares], [board.id, 200_000]);

  account.onLook(look("09:30:00", [
    sealedYi("09:30:00", 3_050_000, 2_000_000),
    jia("09:30:00", { last: 1021, bids: [[1020, 1_000]], asks: [[1022, 1_000]] }),
  ]));
  const at0930 = s.fresh();
  assert.deepEqual(kinds(at0930), ["queue", "cancel"]);
  assert.equal(at0930[0].aheadShares, 150_000);
  assert.deepEqual([at0930[1].orderId, at0930[1].why], [auctionBuy.id, "竞价没成交"]);

  account.onLook(look("10:00:00", [sealedYi("10:00:00", 3_100_000, 2_000_000)]));
  const at1000 = s.fresh();
  assert.deepEqual(kinds(at1000), ["queue", "cancel"]);
  assert.equal(at1000[0].aheadShares, 100_000);
  assert.deepEqual([at1000[1].orderId, at1000[1].why], [board.id, "时间窗到了"]);
});

test("from 14:57 no new orders; the close auction is settled at the first look after 15:00, then what is left expires (过期)", (t) => {
  const late = intent("sz000796", "低吸", { fraction: 1, params: { priceCents: 300 } });
  const s = setup(t, { triggers: { symbols: () => [], intents: (c) => (c.clock === "14:58:00" ? [late] : []) } });
  const account = s.make();
  const l0 = look("14:00:00", [jia("14:00:00", { last: 1004, asks: [[1005, 10_000]] }), yi("14:00:00", { last: 495, asks: [[496, 10_000]], bids: [[494, 10_000]] })]);
  account.onLook(l0);
  const a = account.submitBuy(intent("sh600100", "低吸", { fraction: 2, params: { priceCents: 1000 } }), l0).order;
  const b = account.submitBuy(intent("sz000200", "低吸", { fraction: 2, params: { priceCents: 490 } }), l0).order;
  s.fresh();
  account.onLook(look("14:56:57", [jia("14:56:57", { last: 1004, asks: [[1005, 10_000]] }), yi("14:56:57", { last: 495, asks: [[496, 10_000]] })]));
  account.onLook(look("14:57:00", [jia("14:57:00", { last: 1004, bids: [], asks: [] }), yi("14:57:00", { last: 495, bids: [], asks: [] })]));
  account.onLook(look("14:58:00", [
    jia("14:58:00", { last: 1004, bids: [[999, 50_000]], asks: [[999, 50_000]] }),
    yi("14:58:00", { last: 495, bids: [[499, 50_000]], asks: [[499, 50_000]] }),
    book({ at: "14:58:00", asks: [[300, 10_000]], last: 300 }),
  ]));
  const late1458 = s.fresh();
  assert.deepEqual(kinds(late1458), ["notPlaced"]);
  assert.equal(late1458[0].gate, 3);

  account.onLook(look("15:00:05", [
    jia("15:00:05", { last: 999, volume: 10_500_000, bids: [], asks: [] }),
    yi("15:00:05", { last: 495, volume: 10_400_000, bids: [], asks: [] }),
  ]));
  const close = s.fresh();
  assert.deepEqual(kinds(close), ["fill", "cancel"]);
  assert.deepEqual([close[0].orderId, close[0].qty, close[0].priceCents, close[0].how], [a.id, 2_000, 999, "竞价成交"]);
  assert.deepEqual([close[1].orderId, close[1].why], [b.id, "过期"]);
});

test("stop: a new buy is not placed (gate 1) and the resting buys are cancelled", (t) => {
  const s = setup(t);
  const first = s.make();
  const l0 = look("10:00:00", [jia("10:00:00"), yi("10:00:00")]);
  first.onLook(l0);
  const resting = first.submitBuy(intent("sh600100", "低吸", { params: { priceCents: 1000 } }), l0).order;
  s.store.appendLine(ACCOUNT_FILE, rec("control", "owner:op-stop", TODAY, "10:00:01", { what: "stop", by: "owner", why: "看不懂", opId: "op-stop" }));
  s.fresh();
  const account = s.make();
  const l1 = look("10:00:03", [jia("10:00:03"), yi("10:00:03")]);
  account.onLook(l1);
  const refused = account.submitBuy(intent("sz000200", "打板"), l1);
  assert.equal(refused.notPlaced.gate, 1);
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["cancel", "notPlaced"]);
  assert.deepEqual([records[0].orderId, records[0].why], [resting.id, "停手"]);
});

test("submitBuy runs the gates and places the order its method says; a refusal is one notPlaced a day per gate, not one a look", (t) => {
  const s = setup(t);
  const account = s.make();
  const touching = (at) => yi(at, { last: 548, bids: [[548, 10_000]], asks: [[550, 10_000]] });
  const l0 = look("10:00:00", [touching("10:00:00"), jia("10:00:00")]);
  account.onLook(l0);
  const placed = account.submitBuy(intent("sz000200", "打板"), l0);
  assert.deepEqual(
    [placed.order.side, placed.order.venue, placed.order.priceCents, placed.order.qty, placed.order.how, placed.order.until, placed.order.by],
    ["buy", "continuous", 550, 5_400, "打板", "14:50:00", "plan"],
  );
  assert.equal(placed.order.id, `${TODAY}:buy.p-20261221.e-sz000200:1`);
  assert.deepEqual(placed.order.plan, { planId: "p-20261221", version: 1, entryId: "e-sz000200" });

  const wrongStage = intent("sh600100", "打板", { modes: ["退潮"] });
  const refused = account.submitBuy(wrongStage, l0);
  assert.equal(refused.notPlaced.gate, 4);
  const l1 = look("10:00:03", [touching("10:00:03"), jia("10:00:03")]);
  account.onLook(l1);
  assert.equal(account.submitBuy(wrongStage, l1).notPlaced.gate, 4);
  const records = s.fresh();
  assert.deepEqual(kinds(records).filter((kind) => kind !== "fill"), ["order", "notPlaced"]); // the 打板 eats the ask at 10:00:03

  assert.throws(() => account.submitBuy(intent("sh600100", "打板", { modes: "发酵" }), l1), RangeError);
  assert.throws(() => account.submitBuy(intent("sh600100", "打板", { origin: "buy.other.e-sh600100" }), l1), RangeError);
  assert.throws(() => account.submitBuy(intent("sh600100", "追高"), l1), RangeError);
});

test("two fills of one order pay one 5-yuan minimum", (t) => {
  const s = setup(t);
  const account = s.make();
  const asks = (at) => book({ at, last: 310, bids: [[309, 10_000]], asks: [[310, 10_000]] });
  const l0 = look("10:00:00", [asks("10:00:00")]);
  account.onLook(l0);
  const order = account.submitBuy(intent("sz000796", "低吸", { fraction: 1, params: { priceCents: 310 } }), l0).order;
  assert.equal(order.qty, 3_200);
  account.onLook(look("10:00:03", [asks("10:00:03")]));
  account.onLook(look("10:00:06", [asks("10:00:06")]));
  const fills = s.fresh().filter((r) => r.kind === "fill");
  assert.deepEqual(fills.map((f) => f.qty), [2_000, 1_200]);
  assert.deepEqual(fills.map((f) => f.feesCents), [{ commission: 500, transfer: 6, stamp: 0 }, { commission: 0, transfer: 4, stamp: 0 }]);
});

test("restart: the same look again records nothing, and the queue goes on from the recorded ahead and the cumulative volume", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()], settings: LOOSE_LOCK });
  const first = s.make();
  const l0 = look("10:00:00", [kaisa("10:00:00"), sealedYi("10:00:00", 5_000_000)]);
  first.onLook(l0);
  const board = first.submitBuy(intent("sz000200", "打板", { fraction: 1 }), l0).order;
  first.onLook(look("10:00:03", [kaisa("10:00:03"), sealedYi("10:00:03", 5_000_000)]));
  const l2 = look("10:00:06", [kaisa("10:00:06", { last: 630, bids: [[629, 100]], asks: [[631, 100]] }), sealedYi("10:00:06", 5_300_000)]);
  first.onLook(l2);
  const before = s.fresh();
  assert.deepEqual(before.filter((r) => r.kind === "queue").map((r) => r.aheadShares), [1_000_000, 700_000]);
  assert.equal(before.filter((r) => r.kind === "order" && r.side === "sell").length, 1);

  const account = s.make();
  account.onLook(l2);
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("10:00:09", [kaisa("10:00:09", { last: 630, bids: [[629, 100]], asks: [[631, 100]] }), sealedYi("10:00:09", 6_100_000)]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill"]);
  assert.deepEqual([records[0].orderId, records[0].qty, records[0].how], [board.id, 1_800, "排队排到"]);
});

test("an older quote of a stock is not processed again", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()], settings: LOOSE_LOCK });
  const account = s.make();
  account.onLook(look("10:00:03", [kaisa("10:00:03")]));
  account.onLook(look("10:00:06", [kaisa("10:00:00", { last: 630, bids: [[629, 100_000]] })]));
  account.onLook(look("10:00:09", [kaisa("10:00:03", { last: 630, bids: [[629, 100_000]] })]));
  assert.deepEqual(s.fresh(), []);
});

test("a stock lagging a fresh batch by more than 60 s neither triggers nor matches", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()], settings: LOOSE_LOCK });
  const account = s.make();
  const l0 = look("10:00:00", [kaisa("10:00:00"), jia("10:00:00")]);
  account.onLook(l0);
  account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  s.fresh();
  account.onLook(look("10:05:00", [
    yi("10:05:00"),
    jia("10:03:30", { last: 999, asks: [[1000, 10_000]] }),
    kaisa("10:03:30", { last: 630, bids: [[629, 100_000]] }),
  ]));
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("10:05:03", [yi("10:05:03"), jia("10:05:03", { last: 999, asks: [[1000, 10_000]] })]));
  assert.deepEqual(kinds(s.fresh()), ["fill"]);
});

test("a damaged ledger line: no new orders and status says it cannot be read", (t) => {
  const s = setup(t, { seed: [opened()] });
  writeFileSync(join(s.dir, ACCOUNT_FILE), `${readFileSync(join(s.dir, ACCOUNT_FILE), "utf8")}{"v":1,"kind":"ord\n`);
  const bytes = readFileSync(join(s.dir, ACCOUNT_FILE), "utf8");
  const account = s.make();
  const status = account.status();
  assert.equal(status.readable, false);
  assert.match(status.error, /读不出来/);
  const l = look("10:00:00", [yi("10:00:00", { last: 548, asks: [[550, 10_000]] })]);
  account.onLook(l);
  const refused = account.submitBuy(intent("sz000200", "打板"), l);
  assert.equal(refused.notPlaced.gate, null);
  assert.match(refused.notPlaced.why, /读不出来/);
  assert.throws(() => account.registerSellRules("sz000200", STOP_DAYS, null), /读不出来/);
  assert.deepEqual(account.symbols(), []);
  assert.equal(readFileSync(join(s.dir, ACCOUNT_FILE), "utf8"), bytes);
});

test("the quote's limits win over the computed ones, with one note a day; a held stock whose previous close is not its settle close gets one 除权 note", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711, owed: [], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const account = s.make();
  const exKaisa = (at) => kaisa(at, { prev: 650, last: 660, limitUp: 716, bids: [[659, 100_000]], asks: [[661, 100_000]] });
  account.onLook(look("10:00:00", [exKaisa("10:00:00")]));
  const notes = s.fresh();
  assert.deepEqual(notes.map((n) => [n.kind, n.what, n.symbol]), [["note", "limitMismatch", "sz000796"], ["note", "exRights", "sz000796"]]);
  const oddYi = (at) => yi(at, { last: 549, limitUp: 551, limitDown: 450, asks: [[551, 100]], bids: [[549, 10_000]] }); // too thin to eat
  const l1 = look("10:00:03", [exKaisa("10:00:03"), oddYi("10:00:03")]);
  account.onLook(l1);
  assert.deepEqual(s.fresh(), []);
  const placed = account.submitBuy(intent("sz000200", "打板", { fraction: 1 }), l1).order;
  assert.equal(placed.priceCents, 551);
  s.fresh();
  account.onLook(look("10:00:06", [exKaisa("10:00:06"), oddYi("10:00:06")]));
  account.onLook(look("10:00:09", [exKaisa("10:00:09"), oddYi("10:00:09")]));
  assert.deepEqual(s.fresh().map((n) => [n.kind, n.what, n.symbol]), [["note", "limitMismatch", "sz000200"]]);
});

test("the pool is asked at most once in 3 minutes, only with a queued limit order or a 炸板卖 holding; a pool that fails changes nothing", async (t) => {
  let broken = 0;
  const asked = [];
  const pool = { facts: async (symbols) => { asked.push(symbols); return new Map([["sz000200", { brokenCount: broken, inUpPool: true }]]); } };
  const s = setup(t, { pool });
  const account = s.make();
  const l0 = look("10:00:00", [sealedYi("10:00:00", 5_000_000)]);
  account.onLook(l0);
  assert.equal(asked.length, 0);
  const board = account.submitBuy(intent("sz000200", "打板", { fraction: 1 }), l0).order;
  account.onLook(look("10:00:03", [sealedYi("10:00:03", 5_000_000)]));
  await flush();
  assert.deepEqual(asked, [["sz000200"]]);
  account.onLook(look("10:01:00", [sealedYi("10:01:00", 5_000_000)]));
  await flush();
  assert.equal(asked.length, 1);
  broken = 1;
  account.onLook(look("10:03:03", [sealedYi("10:03:03", 5_000_000)]));
  await flush();
  assert.equal(asked.length, 2);
  s.fresh();
  account.onLook(look("10:03:06", [sealedYi("10:03:06", 5_000_000)]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["fill"]);
  assert.deepEqual([records[0].orderId, records[0].qty, records[0].how], [board.id, 1_800, "炸板时成交"]);

  const failing = { facts: async () => { throw new Error("pool down"); } };
  const other = setup(t, { pool: failing });
  const plain = setup(t);
  const run = (env) => {
    const acc = env.make();
    const first = look("10:00:00", [sealedYi("10:00:00", 5_000_000)]);
    acc.onLook(first);
    acc.submitBuy(intent("sz000200", "打板", { fraction: 1 }), first);
    acc.onLook(look("10:00:03", [sealedYi("10:00:03", 5_000_000)]));
    return acc;
  };
  const failedAcc = run(other);
  run(plain);
  await flush();
  failedAcc.onLook(look("10:03:06", [sealedYi("10:03:06", 5_200_000)]));
  const strip = (records) => records.map(({ at, ...rest }) => rest);
  plain.make().onLook(look("10:03:06", [sealedYi("10:03:06", 5_200_000)]));
  assert.deepEqual(strip(other.lines()).slice(1), strip(plain.lines()).slice(1));
});

test("an immediate sell that fires cancels a resting 涨到就卖 and goes instead", (t) => {
  const rules = [{ kind: "take", pct: 10 }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const s = setup(t, { seed: [opened(), ...holding({ rules })] });
  const account = s.make();
  account.onLook(look("10:00:00", [kaisa("10:00:00", { last: 750, bids: [[749, 100_000]], asks: [[751, 100_000]] })]));
  const take = s.fresh();
  assert.deepEqual(kinds(take), ["order"]);
  assert.deepEqual([take[0].priceCents, take[0].how, take[0].venue, take[0].reprice], [743, "涨到就卖", "continuous", false]);
  account.onLook(look("10:00:03", [kaisa("10:00:03", { last: 743, bids: [[742, 100]], asks: [[744, 100_000]] })]));
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("10:00:06", [kaisa("10:00:06", { last: 640, bids: [[639, 100_000]], asks: [[641, 100_000]] })]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["cancel", "order"]);
  assert.equal(records[0].orderId, take[0].id);
  assert.deepEqual([records[1].how, records[1].priceCents, records[1].qty], ["跌到就卖", 630, 4_500]);
});

test("registerSellRules records a list that checkRules passes, with the buy's origin when nothing is held yet", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()] });
  s.setNow("10:00:00");
  const account = s.make();
  const { record } = account.registerSellRules("sz000796", [{ kind: "stop", pct: 8 }, { kind: "days", n: 2 }], { planId: "p-20261221", version: 2 });
  assert.deepEqual([record.kind, record.id, record.symbol, record.from], ["sellRules", `${TODAY}:rules:sz000796:1`, "sz000796", { planId: "p-20261221", version: 2 }]);
  assert.throws(() => account.registerSellRules("sz000796", [{ kind: "stop", pct: 8 }], null), RangeError);
  assert.throws(() => account.registerSellRules("sz000200", STOP_DAYS, null), RangeError);
  const l0 = look("10:00:00", [jia("10:00:00")]);
  account.onLook(l0);
  const buy = account.submitBuy(intent("sh600100", "低吸", { params: { priceCents: 1000 } }), l0).order;
  const waiting = account.registerSellRules("sh600100", STOP_DAYS, null).record;
  assert.equal(waiting.origin, buy.origin);
});

test("what the last settle left owed goes into the 09:15 auction at the limit down", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const account = s.make();
  account.onLook(look("09:15:03", [kaisa("09:15:03", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 5_000]] })]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["order"]);
  assert.deepEqual([records[0].side, records[0].venue, records[0].priceCents, records[0].qty, records[0].how, records[0].origin],
    ["sell", "auction", 630, 4_500, "欠着的卖出", "sell.sz000796.owed"]);
  account.onLook(look("09:15:06", [kaisa("09:15:06", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 5_000]] })]));
  assert.deepEqual(s.fresh(), []);
});

// ---- Fix round 1 ----

test("an owed sell the owner cancelled stays cancelled that day", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const auctionKaisa = (at) => kaisa(at, { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 5_000]] });
  s.make().onLook(look("09:15:03", [auctionKaisa("09:15:03")]));
  const [owed] = s.fresh();
  s.store.appendLine(ACCOUNT_FILE, rec("control", "owner:op-1", TODAY, "09:15:04", {
    what: "cancelRequest", orderId: owed.id, by: "owner", why: "我自己处理", opId: "op-1",
  }));
  s.fresh();
  const account = s.make();
  account.onLook(look("09:15:06", [auctionKaisa("09:15:06")]));
  const cancelled = s.fresh();
  assert.deepEqual(kinds(cancelled), ["cancel"]);
  assert.deepEqual([cancelled[0].orderId, cancelled[0].by], [owed.id, "owner"]);
  account.onLook(look("09:15:09", [auctionKaisa("09:15:09")]));
  account.onLook(look("09:30:00", [kaisa("09:30:00")]));
  s.make().onLook(look("09:30:03", [kaisa("09:30:03")]));
  assert.deepEqual(s.fresh(), []);
});

test("a crash between the open's fill and its queue line does not fill the open twice", (t) => {
  const s = setup(t);
  const first = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  const l2 = look("09:19:45", [auctionYi("09:19:45")]);
  first.onLook(l1);
  first.submitBuy(intent("sz000200", "排板"), l1);
  first.onLook(l2);
  const opening = (at, volume) => yi(at, { last: 550, open: 550, volume, bids: [[550, 2_000_000]], asks: [] });
  const lo = look("09:25:03", [opening("09:25:03", 3_201_000)]);
  first.onLook(lo);
  const path = join(s.dir, ACCOUNT_FILE);
  writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((line) => !line.includes('"kind":"queue"')).join("\n"));
  s.fresh();
  const again = s.make();
  again.rebuildDay([l1, l2, lo]);
  again.onLook(look("09:25:13", [opening("09:25:03", 3_201_000)]));
  assert.deepEqual(s.fresh(), []);
  assert.equal(s.lines().filter((r) => r.kind === "fill").length, 1);
});

test("a crash between the close's fill and its 过期 does not fill the close twice", (t) => {
  const s = setup(t);
  const first = s.make();
  const l0 = look("10:00:00", [sealedYi("10:00:00", 5_000_000)]);
  first.onLook(l0);
  const board = first.submitBuy(intent("sz000200", "打板", { fraction: 1, params: { windowEnd: "15:00:00" } }), l0).order;
  const looks = [
    look("10:00:03", [sealedYi("10:00:03", 5_000_000)]),
    look("14:56:57", [sealedYi("14:56:57", 5_000_000)]),
    look("14:57:00", [yi("14:57:00", { last: 550, volume: 5_000_000, bids: [], asks: [] })]),
  ];
  for (const l of looks) first.onLook(l);
  const l1500 = look("15:00:05", [yi("15:00:05", { last: 550, volume: 6_001_000, bids: [], asks: [] })]);
  first.onLook(l1500);
  const close = s.fresh().filter((r) => r.kind === "fill" || r.kind === "cancel");
  assert.deepEqual(close.map((r) => [r.kind, r.qty ?? r.why]), [["fill", 1_000], ["cancel", "过期"]]);
  const path = join(s.dir, ACCOUNT_FILE);
  writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((line) => !line.includes('"kind":"cancel"')).join("\n"));
  s.fresh();
  const again = s.make();
  again.rebuildDay([l0, ...looks, l1500]);
  again.onLook(look("15:00:10", [yi("15:00:10", { last: 550, volume: 6_001_000, bids: [], asks: [] })]));
  const records = s.fresh();
  assert.deepEqual(records.map((r) => [r.kind, r.orderId, r.why]), [["cancel", board.id, "过期"]]);
});

test("after a restart at lunch a held order past its release is not taken back while cancelling is shut", (t) => {
  const origin = "buy.p-20261221.e-sz000200";
  const id = orderId(TODAY, origin, 1);
  const s = setup(t, {
    seed: [
      opened(),
      rec("order", id, TODAY, "09:26:00", {
        side: "buy", symbol: "sz000200", name: "乙股份", priceCents: 510, qty: 1_000, venue: "held", releaseAt: "09:30:00", until: null,
        checkAt: null, reprice: false, how: "开盘买", by: "plan", origin, plan: null, params: {}, quotedMs: 0, look: null,
      }),
      rec("control", "owner:op-2", TODAY, "11:45:00", { what: "cancelRequest", orderId: id, by: "owner", why: "不要了", opId: "op-2" }),
    ],
  });
  const account = s.make();
  account.onLook(look("12:00:00", [yi("11:30:00", { asks: [[512, 10_000]], last: 511 })]));
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("13:00:00", [yi("13:00:00", { asks: [[512, 10_000]], last: 511 })]));
  const records = s.fresh();
  assert.deepEqual(records.map((r) => [r.kind, r.orderId, r.by]), [["cancel", id, "owner"]]);
});

// ---- Task 11: the close's settle, the owner's controls, what the page shows ----

const NEXT = "2026-12-22"; // the Tuesday after
const on = (date, clock) => `${date} ${clock}`;
const emptyLook = (at) => ({ at: instant(at), fetched: false, ok: false, stale: false, books: new Map() });
// A book of the close: after 15:00 every level is zero.
const closing = (make, at, last, fields = {}) => make(at, { last, bids: [], asks: [], volume: 20_000_000, ...fields });
const refusedWith = (pattern) => (e) => e.httpStatus === 422 && e.code === "PAPER_REFUSED" && pattern.test(e.message);
const conflicted = (e) => e.httpStatus === 409 && e.code === "OPERATION_CONFLICT";
const NOSEAL = [{ kind: "noSeal" }, { kind: "stop", pct: 20 }, { kind: "days", n: 5 }];
const settles = (records) => records.filter((r) => r.kind === "settle");
const trading = (records) => records.filter((r) => ["order", "fill", "cancel", "queue", "settle"].includes(r.kind));

// 凯撒 4,500 and 甲 1,000, both bought on the Friday with a 收盘没板明天卖; settled Friday at 7.00 and 10.00.
// Cash 5,970,922; the Friday's equity 10,120,922.
function twoHoldings(t, options = {}) {
  return setup(t, {
    seed: [opened(), ...holding({ rules: NOSEAL }), ...holding({ symbol: "sh600100", name: "甲股份", qty: 1_000, priceCents: 990, rules: NOSEAL })],
    ...options,
  });
}

// The two holdings through the close of the Monday: 凯撒 closes at 6.90 (not the limit), 甲 at its limit 11.00.
function settledMonday(t) {
  const s = twoHoldings(t);
  const account = s.make();
  s.setNow("15:00:01");
  assert.equal(account.status().waitingClose, true);
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 690), closing(jia, "15:00:03", 1100)]));
  s.setNow("15:00:06");
  assert.equal(account.status().waitingClose, false); // the closes are in; the 15:05 look settles
  assert.deepEqual(settles(s.fresh()), []);
  account.onLook(emptyLook("15:05:00"));
  return { s, account, records: s.fresh() };
}

test("at 15:05 the day is settled from the first look after 15:00: closes, equity, peak and the owed sells", (t) => {
  const { s, account, records } = settledMonday(t);
  assert.deepEqual(kinds(records), ["settle"]);
  const [settle] = records;
  assert.equal(settle.id, `${TODAY}:settle`);
  assert.equal(settle.date, TODAY);
  assert.deepEqual(settle.closesCents, { sz000796: 690, sh600100: 1100 });
  assert.equal(settle.cashCents, 5_970_922);
  assert.equal(settle.valueCents, 4_500 * 690 + 1_000 * 1100);
  assert.equal(settle.equityCents, 10_175_922);
  assert.equal(settle.peakCents, 10_175_922);
  assert.deepEqual(settle.owed, [{ symbol: "sz000796", why: "收盘没板" }]);
  assert.deepEqual(settle.notes, []);
  account.onLook(emptyLook("15:05:15"));
  assert.deepEqual(s.fresh(), []);
  assert.equal(account.status().waitingClose, false);
  assert.equal(s.make().status().readable, true); // the peak written is the one the ledger folds to
});

test("the owed sells go into the next day's 09:15 auction at the limit down", (t) => {
  const { s, account } = settledMonday(t);
  s.setNow(on(NEXT, "09:15:00"));
  account.onLook(look(on(NEXT, "09:15:03"), [
    kaisa(on(NEXT, "09:15:03"), { prev: 690, last: 690, open: 0, volume: 0, bids: [[690, 1_000], [0, 0]], asks: [[690, 1_000], [0, 5_000]] }),
  ]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["order"]);
  assert.deepEqual(
    [records[0].id, records[0].side, records[0].venue, records[0].priceCents, records[0].qty, records[0].how],
    [`${NEXT}:sell.sz000796.owed:1`, "sell", "auction", 621, 4_500, "欠着的卖出"],
  );
});

test("a 一字 limit-down open: the opening sell queues on, expires at 15:00 and is owed again", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const account = s.make();
  account.onLook(look("09:15:03", [kaisa("09:15:03", { open: 0, volume: 0, bids: [[630, 1_000], [0, 0]], asks: [[630, 900_000], [0, 4_000_000]] })]));
  const [sell] = trading(s.fresh());
  assert.deepEqual([sell.venue, sell.priceCents, sell.how], ["auction", 630, "欠着的卖出"]);
  const downOpen = (at, volume, ahead) => kaisa(at, { last: 630, open: 630, high: 630, low: 630, volume, bids: [], asks: [[630, ahead]] });
  account.onLook(look("09:25:03", [downOpen("09:25:03", 100_000, 5_000_000)]));
  const opened925 = trading(s.fresh());
  assert.deepEqual(kinds(opened925), ["queue"]);
  assert.equal(opened925[0].aheadShares, 5_000_000);
  account.onLook(look("09:30:00", [downOpen("09:30:00", 100_000, 5_000_000)]));
  account.onLook(look("10:00:00", [downOpen("10:00:00", 300_000, 4_900_000)]));
  account.onLook(look("14:56:57", [downOpen("14:56:57", 400_000, 4_800_000)]));
  account.onLook(look("14:57:00", [kaisa("14:57:00", { last: 630, volume: 400_000, bids: [], asks: [] })]));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 630, { volume: 500_000 })]));
  const closed = trading(s.fresh());
  assert.deepEqual(closed.map((r) => [r.kind, r.orderId, r.why ?? r.aheadShares]), [
    ["queue", sell.id, 4_800_000], ["queue", sell.id, 4_700_000], ["cancel", sell.id, "过期"],
  ]);
  account.onLook(emptyLook("15:05:00"));
  const [settle] = settles(s.fresh());
  assert.deepEqual(settle.owed, [{ symbol: "sz000796", why: "没卖掉" }]);
  assert.deepEqual(settle.closesCents, { sz000796: 630 });

  account.onLook(look(on(NEXT, "09:15:03"), [
    kaisa(on(NEXT, "09:15:03"), { prev: 630, last: 630, open: 0, volume: 0, bids: [[567, 1_000], [0, 0]], asks: [[567, 900_000], [0, 0]] }),
  ]));
  const again = trading(s.fresh());
  assert.deepEqual(again.map((r) => [r.kind, r.id, r.venue, r.priceCents]), [["order", `${NEXT}:sell.sz000796.owed:1`, "auction", 567]]);
});

test("without the closes the settle tries again until 15:30, then settles with what it has and says so", (t) => {
  const s = twoHoldings(t);
  const account = s.make();
  account.onLook(look("14:56:57", [kaisa("14:56:57"), jia("14:56:57", { last: 1005 })]));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 690)]));
  for (const clock of ["15:05:00", "15:15:00", "15:29:45"]) {
    account.onLook(emptyLook(clock));
    s.setNow(clock);
    assert.equal(account.status().waitingClose, true, clock);
  }
  assert.deepEqual(settles(s.fresh()), []);
  s.setNow("15:30:00");
  account.onLook(emptyLook("15:30:00"));
  const [settle] = settles(s.fresh());
  assert.deepEqual(settle.closesCents, { sz000796: 690, sh600100: 1005 });
  assert.equal(settle.notes.length, 2);
  assert.match(settle.notes[0], /甲股份.*15:30.*14:56:57.*10\.05/);
  assert.match(settle.notes[1], /甲股份.*收盘没板明天卖.*定不了/); // its 收盘没板明天卖 cannot be decided without the close
  assert.deepEqual(settle.owed, [{ symbol: "sz000796", why: "收盘没板" }]);
  assert.equal(account.status().waitingClose, false);
});

test("a missed settle is caught up at the next start for the latest trading day only", (t) => {
  const s = setup(t, { settled: false, seed: [opened("2026-12-16"), ...holding({ date: "2026-12-16" })] });
  const account = s.make();
  account.onLook(emptyLook("09:10:00")); // nothing to price it with yet
  assert.deepEqual(s.fresh(), []);
  account.onLook(look("09:15:03", [kaisa("09:15:03", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 0]] })]));
  const records = s.fresh();
  assert.deepEqual(kinds(records), ["note", "settle"]);
  assert.deepEqual([records[0].what, records[0].from, records[0].to], ["noSettle", "2026-12-16", "2026-12-17"]);
  assert.match(records[0].text, /2026-12-16.*2026-12-17.*没结算/);
  const settle = records[1];
  assert.equal(settle.date, YESTERDAY);
  assert.deepEqual(settle.closesCents, { sz000796: 700 });
  assert.equal(settle.equityCents, 6_961_711 + 3_150_000);
  assert.match(settle.notes[0], /补结/);
  account.onLook(look("09:15:06", [kaisa("09:15:06", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 0]] })]));
  assert.deepEqual(s.fresh(), []);
});

test("the daily lock: at 97% of the last settle the day's new buys stop; the next day it is gone", (t) => {
  const s = setup(t, { seed: [opened(), ...holding({ rules: [{ kind: "stop", pct: 20 }, { kind: "days", n: 5 }] })] });
  const account = s.make();
  // The Friday's equity is 10,111,711: 6.32 puts the total at 9,805,711, under 97% of it (9,808,359.67).
  const l0 = look("10:00:00", [kaisa("10:00:00", { last: 632, bids: [[631, 10_000]], asks: [[633, 10_000]] }), jia("10:00:00")]);
  account.onLook(l0);
  assert.deepEqual(s.fresh().map((r) => [r.kind, r.what]), [["control", "dailyLock"]]);
  const refused = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  assert.equal(refused.notPlaced.gate, 1);
  assert.match(refused.notPlaced.why, /日亏损闸/);
  s.setNow("10:00:01");
  assert.equal(account.view().locks.daily, true);
  assert.ok(account.view().notices.some((n) => /日亏损闸锁了/.test(n)));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 632)]));
  account.onLook(emptyLook("15:05:00"));
  assert.equal(settles(s.fresh())[0].equityCents, 9_805_711);

  s.setNow(on(NEXT, "10:00:00"));
  const l1 = look(on(NEXT, "10:00:00"), [
    kaisa(on(NEXT, "10:00:00"), { prev: 632, last: 632, bids: [[631, 10_000]], asks: [[633, 10_000]] }), jia(on(NEXT, "10:00:00")),
  ]);
  account.onLook(l1);
  assert.deepEqual(s.fresh(), []);
  assert.ok(account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l1).order);
  assert.equal(account.view().locks.daily, false);
});

test("the drawdown lock holds until the owner resumes, and the peak starts again from there", (t) => {
  const peak = rec("settle", "2026-12-17:settle", "2026-12-17", "15:05:00", {
    closesCents: {}, cashCents: 12_000_000, valueCents: 0, equityCents: 12_000_000, peakCents: 12_000_000, owed: [], notes: [],
  });
  const friday = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 12_000_000, owed: [], notes: [],
  });
  const s = setup(t, { seed: [opened("2026-12-17"), peak, ...holding(), friday] });
  const account = s.make();
  s.setNow("09:00:00");
  assert.throws(() => account.resumeDrawdown({ opId: "r-0" }), refusedWith(/回撤闸没锁/));

  // 10,111,711 is under 85% of the 12,000,000 peak (10,200,000).
  const l0 = look("10:00:00", [kaisa("10:00:00"), jia("10:00:00")]);
  account.onLook(l0);
  assert.deepEqual(s.fresh().map((r) => [r.kind, r.what]), [["control", "drawdownLock"]]);
  assert.equal(account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0).notPlaced.gate, 1);
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 700)]));
  account.onLook(emptyLook("15:05:00"));
  const monday = settles(s.fresh())[0];
  assert.deepEqual([monday.equityCents, monday.peakCents], [10_111_711, 12_000_000]);

  s.setNow(on(NEXT, "10:00:00"));
  const l1 = look(on(NEXT, "10:00:00"), [kaisa(on(NEXT, "10:00:00")), jia(on(NEXT, "10:00:00"))]);
  account.onLook(l1);
  assert.equal(account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l1).notPlaced.gate, 1);
  assert.equal(account.view().locks.drawdown, true);
  assert.ok(account.view().notices.some((n) => /回撤闸锁了/.test(n)));
  s.fresh();

  s.setNow(on(NEXT, "10:00:01"));
  const resumed = account.resumeDrawdown({ opId: "r-1" });
  assert.deepEqual([resumed.record.kind, resumed.record.what, resumed.record.by, resumed.duplicate], ["control", "drawdownResume", "owner", false]);
  const l2 = look(on(NEXT, "10:00:03"), [kaisa(on(NEXT, "10:00:03")), jia(on(NEXT, "10:00:03"))]);
  account.onLook(l2);
  const buy = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l2);
  assert.ok(buy.order, JSON.stringify(buy.notPlaced));
  account.onLook(look(on(NEXT, "15:00:05"), [closing(kaisa, on(NEXT, "15:00:02"), 720), closing(jia, on(NEXT, "15:00:03"), 1010)]));
  account.onLook(emptyLook(on(NEXT, "15:05:00")));
  const tuesday = settles(s.fresh())[0];
  assert.deepEqual([tuesday.equityCents, tuesday.peakCents], [6_961_711 + 4_500 * 720, 6_961_711 + 4_500 * 720]);
  assert.equal(s.make().status().readable, true);
});

test("the same opId twice records once; another payload under it is a conflict", (t) => {
  const s = setup(t);
  const account = s.make();
  s.setNow("10:00:00");
  const first = account.stop({ opId: "op-a", why: "看不懂" });
  assert.deepEqual([first.record.id, first.record.what, first.record.by, first.record.why, first.duplicate], ["owner:op-a", "stop", "owner", "看不懂", false]);
  const again = account.stop({ opId: "op-a", why: "看不懂" });
  assert.deepEqual([again.record.id, again.duplicate], ["owner:op-a", true]);
  assert.equal(s.lines().filter((r) => r.kind === "control").length, 1);
  assert.throws(() => account.stop({ opId: "op-a", why: "别的" }), conflicted);
  assert.throws(() => account.resume({ opId: "op-a" }), conflicted);
  assert.throws(() => account.stop({}), refusedWith(/opId/));

  const values = { maxNames: 2, nameShare: [1, 3], dailyLossPct: 3, drawdownPct: 15 };
  assert.equal(account.saveSettings({ opId: "op-s", values, why: "先少做" }).duplicate, false);
  assert.equal(account.saveSettings({ opId: "op-s", values, why: "先少做" }).duplicate, true);
  assert.throws(() => account.saveSettings({ opId: "op-s", values: { ...values, maxNames: 1 }, why: "先少做" }), conflicted);
  assert.throws(() => account.saveSettings({ opId: "op-a", values, why: "先少做" }), conflicted);
  assert.throws(() => account.resume({ opId: "op-s" }), conflicted);
  assert.equal(s.store.readLines(SETTINGS_FILE).records.length, 1);

  const restarted = s.make();
  assert.equal(restarted.stop({ opId: "op-a", why: "看不懂" }).duplicate, true);
  assert.equal(restarted.saveSettings({ opId: "op-s", values: { ...values }, why: "先少做" }).duplicate, true);
  assert.equal(restarted.resume({ opId: "op-b" }).duplicate, false);
});

test("sellNow: not today's shares; into the auction at the limit down before 09:25; held to 09:30:00 or 13:00:00; refused before 09:15, from 14:57 and on a stale quote", (t) => {
  const today = holding({ symbol: "sz000200", name: "乙股份", qty: 1_000, priceCents: 500, date: TODAY });
  const make = (lookAt, nowAt, books) => {
    const s = setup(t, { seed: [opened(), ...holding(), ...today] });
    const account = s.make();
    if (lookAt) account.onLook(look(lookAt, books(lookAt)));
    s.fresh();
    s.setNow(nowAt);
    return { s, account };
  };
  const both = (at) => [kaisa(at), yi(at)];

  const a = make("10:00:00", "10:00:01", both);
  assert.throws(() => a.account.sellNow("sz000200", { opId: "s-1" }), refusedWith(/今天买的/));
  assert.throws(() => a.account.sellNow("sh600100", { opId: "s-2" }), refusedWith(/没有这只/));
  const sold = a.account.sellNow("sz000796", { opId: "s-3" });
  assert.deepEqual(a.s.fresh().map((r) => [r.kind, r.what ?? r.venue]), [["control", "sellNow"], ["order", "continuous"]]);
  assert.deepEqual([sold.record.symbol, sold.record.orderId, sold.order.by, sold.order.how, sold.order.qty, sold.order.reprice],
    ["sz000796", sold.order.id, "owner", "所有者卖掉", 4_500, true]);
  assert.equal(a.account.sellNow("sz000796", { opId: "s-3" }).order.id, sold.order.id);

  const auction = (at) => [kaisa(at, { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 0]] })];
  const b = make("09:16:00", "09:16:02", auction);
  const inAuction = b.account.sellNow("sz000796", { opId: "s-4" }).order;
  assert.deepEqual([inAuction.venue, inAuction.priceCents], ["auction", 630]);

  const c = make("09:26:00", "09:26:05", (at) => [kaisa(at, { open: 700, volume: 50_000 })]);
  const atOpen = c.account.sellNow("sz000796", { opId: "s-5" }).order;
  assert.deepEqual([atOpen.venue, atOpen.releaseAt], ["held", "09:30:00"]);

  const d = make("11:29:57", "12:00:00", (at) => [kaisa(at)]);
  const atLunch = d.account.sellNow("sz000796", { opId: "s-6" }).order;
  assert.deepEqual([atLunch.venue, atLunch.releaseAt], ["held", "13:00:00"]);

  const e = make(null, "09:10:00", null);
  assert.throws(() => e.account.sellNow("sz000796", { opId: "s-7" }), refusedWith(/09:15/));
  const f = make("14:56:57", "14:57:30", (at) => [kaisa(at)]);
  assert.throws(() => f.account.sellNow("sz000796", { opId: "s-8" }), refusedWith(/14:57/));
  const g = make("10:00:00", "10:00:30", (at) => [kaisa(at)]);
  assert.throws(() => g.account.sellNow("sz000796", { opId: "s-9" }), refusedWith(/报价不新/));
  assert.deepEqual(g.s.fresh(), []);
});

test("cancelOrder: at once in continuous trading; from 09:20 to 09:30 and at lunch it waits; a held order is recalled at once", (t) => {
  // In continuous trading.
  const a = setup(t);
  const one = a.make();
  const l0 = look("10:00:00", [jia("10:00:00")]);
  one.onLook(l0);
  const resting = one.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0).order;
  a.fresh();
  a.setNow("10:00:01");
  const done = one.cancelOrder(resting.id, { opId: "c-1" });
  assert.equal(done.cancelled, true);
  assert.deepEqual(a.fresh().map((r) => [r.kind, r.what ?? r.why, r.by]), [["control", "cancelRequest", "owner"], ["cancel", "所有者撤单", "owner"]]);
  assert.throws(() => one.cancelOrder(resting.id, { opId: "c-2" }), refusedWith(/不在场内/));
  assert.throws(() => one.cancelOrder("2026-12-21:buy.x.y:1", { opId: "c-3" }), refusedWith(/没有这张单/));

  // 09:20 to 09:30: a 排板 kept at 09:19:45, asked to go at 09:21, goes at 09:30:00.
  const b = setup(t);
  const two = b.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  two.onLook(l1);
  const board = two.submitBuy(intent("sz000200", "排板"), l1).order;
  two.onLook(look("09:19:45", [auctionYi("09:19:45")]));
  b.fresh();
  b.setNow("09:21:00");
  assert.equal(two.cancelOrder(board.id, { opId: "c-4" }).cancelled, false);
  // The view says the cancel waits, and so does an account started again on the same ledger.
  const asked = (account) => account.view().orders.find((o) => o.id === board.id);
  assert.deepEqual([asked(two).status, asked(two).cancelRequested], ["在竞价里", true]);
  assert.equal(asked(b.make()).cancelRequested, true);
  const sealedOpen = (at) => yi(at, { last: 550, open: 550, volume: 200_000, bids: [[550, 3_000_000]], asks: [] });
  two.onLook(look("09:25:03", [sealedOpen("09:25:03")]));
  assert.deepEqual(kinds(b.fresh()), ["control", "queue"]);
  two.onLook(look("09:30:00", [sealedOpen("09:30:00")]));
  assert.deepEqual(b.fresh().map((r) => [r.kind, r.orderId, r.by]), [["cancel", board.id, "owner"]]);

  // At lunch.
  const c = setup(t);
  const three = c.make();
  const l2 = look("11:29:57", [jia("11:29:57")]);
  three.onLook(l2);
  const morning = three.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l2).order;
  c.fresh();
  c.setNow("12:00:00");
  assert.equal(three.cancelOrder(morning.id, { opId: "c-5" }).cancelled, false);
  c.fresh();
  three.onLook(look("13:00:00", [jia("13:00:00", { last: 1000, asks: [[1000, 1_000]] })]));
  assert.deepEqual(c.fresh().map((r) => [r.kind, r.why ?? r.qty]), [["fill", 200], ["cancel", "所有者撤单"]]); // matched first, then cancelled

  // A held order.
  const origin = "buy.p-20261221.e-sz000200";
  const id = orderId(TODAY, origin, 1);
  const d = setup(t, {
    seed: [opened(), rec("order", id, TODAY, "09:26:00", {
      side: "buy", symbol: "sz000200", name: "乙股份", priceCents: 510, qty: 1_000, venue: "held", releaseAt: "09:30:00", until: null,
      checkAt: null, reprice: false, how: "开盘买", by: "plan", origin, plan: null, params: {}, quotedMs: 0, look: null,
    })],
  });
  const four = d.make();
  d.setNow("09:27:00");
  assert.equal(four.cancelOrder(id, { opId: "c-6" }).cancelled, true);
  assert.deepEqual(d.fresh().map((r) => [r.kind, r.by]), [["control", "owner"], ["cancel", "owner"]]);
});

test("reset needs confirm \"重开\", keeps the old ledger as paper-account-20261221-153000.jsonl and opens a new account", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()] });
  const account = s.make();
  s.setNow("15:30:00");
  const old = readFileSync(join(s.dir, ACCOUNT_FILE), "utf8");
  assert.throws(() => account.reset({ opId: "z-1" }), refusedWith(/重开/));
  const done = account.reset({ opId: "z-1", confirm: "重开" });
  assert.equal(done.duplicate, false);
  assert.equal(done.renamedTo, "paper-account-20261221-153000.jsonl");
  assert.equal(readFileSync(join(s.dir, "paper-account-20261221-153000.jsonl"), "utf8"), old);
  const now = s.lines();
  assert.deepEqual(now.map((r) => [r.kind, r.by, r.opId, r.capitalCents]), [["open", "owner", "z-1", 10_000_000]]);
  assert.deepEqual(account.status().opened, { date: TODAY, capitalCents: 10_000_000 });
  assert.equal(account.view().positions.length, 0);
  assert.equal(account.reset({ opId: "z-1", confirm: "重开" }).duplicate, true);
  assert.throws(() => account.reset({ opId: "z-2", confirm: "重开" }), refusedWith(/同一秒/));
  assert.equal(s.lines().length, 1);

  // A ledger that cannot be read is left behind the same way.
  const b = setup(t);
  writeFileSync(join(b.dir, ACCOUNT_FILE), `${readFileSync(join(b.dir, ACCOUNT_FILE), "utf8")}{"v":1,"kind":"ord\n`);
  const broken = b.make();
  assert.equal(broken.status().readable, false);
  assert.throws(() => broken.stop({ opId: "z-3" }), refusedWith(/读不出来/));
  b.setNow("15:31:00");
  broken.reset({ opId: "z-4", confirm: "重开" });
  assert.equal(broken.status().readable, true);
  assert.ok(existsSync(join(b.dir, "paper-account-20261221-153100.jsonl")));
});

test("saveSettings appends a line with who and why, and the next order uses it", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()] });
  const account = s.make();
  s.setNow("09:00:00");
  const values = { maxNames: 1, nameShare: [1, 3], dailyLossPct: 2.5, drawdownPct: 15 };
  assert.throws(() => account.saveSettings({ opId: "set-1", values }), refusedWith(/为什么/));
  assert.throws(() => account.saveSettings({ opId: "set-1", values: { ...values, dailyLossPct: 2.55 }, why: "试" }), refusedWith(/一位小数/));
  assert.throws(() => account.saveSettings({ opId: "set-1", values: { maxNames: 1 }, why: "试" }), refusedWith(/设置的数不对/));
  const saved = account.saveSettings({ opId: "set-1", values, why: "先只拿一只" });
  const lines = s.store.readLines(SETTINGS_FILE).records;
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].by, lines[0].why, lines[0].opId, lines[0].values], ["owner", "先只拿一只", "set-1", values]);
  assert.deepEqual(saved.record, lines[0]);
  assert.deepEqual(account.view().settings, values);
  const l0 = look("10:00:00", [kaisa("10:00:00"), jia("10:00:00")]);
  account.onLook(l0);
  const refused = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  assert.equal(refused.notPlaced.gate, 7);
  assert.match(refused.notPlaced.why, /已经 1 只/);
});

test("the view: simulated, capital, total, cash and available, T+1, the rules or the fallback, today's orders with their status, the closed count, the notices", (t) => {
  const s = setup(t, {
    seed: [opened(), ...holding(), ...holding({ symbol: "sh600100", name: "甲股份", qty: 1_000, priceCents: 990, rules: null })],
  });
  const account = s.make();
  // 凯撒's previous close is 6.50, not the Friday's 7.00: a 除权 note.
  const exKaisa = (at) => kaisa(at, { prev: 650, last: 660, bids: [[659, 100_000]], asks: [[661, 100_000]] });
  const l0 = look("10:00:00", [exKaisa("10:00:00"), jia("10:00:00"), yi("10:00:00", { last: 548, asks: [[550, 10_000]] })]);
  account.onLook(l0);
  const bought = account.submitBuy(intent("sz000200", "打板", { fraction: 1 }), l0).order; // eats 1,800 at 5.50 at the next look
  const resting = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  assert.equal(resting.notPlaced.gate, 7); // 甲 is held: one 没下单 row
  account.onLook(look("10:00:03", [exKaisa("10:00:03"), jia("10:00:03"), yi("10:00:03", { last: 549, bids: [[549, 1_000]], asks: [[550, 10_000]] })]));
  s.setNow("10:00:04");
  account.stop({ opId: "v-1", why: "看看再说" });

  const view = account.view();
  assert.equal(view.simulated, true);
  assert.equal(view.today, TODAY);
  assert.equal(view.readable, true);
  assert.equal(view.asOf, instant("10:00:03").toISOString());
  assert.equal(view.capitalCents, 10_000_000);
  const cash = 10_000_000 - 3_038_289 - 990_789 - 1_800 * 550 - 500 - 10;
  assert.equal(view.cashCents, cash);
  assert.equal(view.availableCents, cash); // nothing rests: the 打板 is filled
  assert.equal(view.totalCents, cash + 4_500 * 660 + 1_000 * 1005 + 1_800 * 549);
  assert.equal(view.positionPct, Math.round(((view.totalCents - cash) * 1000) / view.totalCents) / 10);
  assert.equal(view.todayPct, Math.round(((view.totalCents - 10_120_922) * 10_000) / 10_120_922) / 100);
  assert.equal(view.totalPct, Math.round(((view.totalCents - 10_000_000) * 10_000) / 10_000_000) / 100);
  assert.equal(view.closedCount, 0);
  assert.equal(view.stopped, true);
  assert.deepEqual(view.locks, { daily: false, drawdown: false });

  const [k, j, y] = ["sz000796", "sh600100", "sz000200"].map((symbol) => view.positions.find((p) => p.symbol === symbol));
  assert.deepEqual([k.qty, k.sellableQty, k.boughtToday, k.costCents, k.lastCents, k.fallback], [4_500, 4_500, false, 675, 660, false]);
  assert.deepEqual(k.rules, [{ kind: "stop", text: "跌到 6.41 就卖" }, { kind: "days", text: "最多拿 3 天" }]);
  assert.equal(j.fallback, true);
  assert.deepEqual(j.rules.map((r) => r.text), ["跌到 8.92 就卖", "最多拿 5 天"]);
  assert.deepEqual([y.qty, y.sellableQty, y.boughtToday], [1_800, 0, true]);

  assert.deepEqual(view.orders.map((o) => [o.side, o.symbol, o.status]), [["buy", "sz000200", "已成交"], ["buy", "sh600100", "没下单"]]);
  assert.equal(view.orders[0].id, bought.id);
  assert.deepEqual(view.orders.map((o) => o.cancelRequested), [false, false]);
  assert.deepEqual(view.orders[0].fills.map((f) => [f.qty, f.priceCents, f.how]), [[1_800, 550, "吃卖盘"]]);
  assert.match(view.orders[1].why, /已经拿着/);

  for (const pattern of [/停手开着/, /甲股份 没登记卖法/, /除权/]) assert.ok(view.notices.some((n) => pattern.test(n)), String(pattern));

  // A resting buy holds cash back; the account that cannot be read says so.
  const b = setup(t);
  const two = b.make();
  const l1 = look("10:00:00", [jia("10:00:00")]);
  two.onLook(l1);
  const order = two.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l1).order;
  b.setNow("10:00:01");
  const v2 = two.view();
  assert.equal(v2.availableCents, v2.cashCents - order.qty * 1000 - 500 - 10);
  assert.deepEqual(v2.orders.map((o) => o.status), ["挂着"]);
  writeFileSync(join(b.dir, ACCOUNT_FILE), `${readFileSync(join(b.dir, ACCOUNT_FILE), "utf8")}{"v":1,"kind":"ord\n`);
  const v3 = b.make().view();
  assert.deepEqual([v3.readable, v3.simulated, v3.totalCents, v3.damagedLines.ledger], [false, true, null, 1]);
  assert.ok(v3.notices.some((n) => /1 行读不出来/.test(n)));
});

test("the owner's trades.jsonl is never read or changed", (t) => {
  const touched = [];
  let calls = 0;
  const guard = new Proxy(nodeFs, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args) => {
        calls += 1;
        if (args.some((arg) => typeof arg === "string" && arg.includes("trades.jsonl"))) {
          touched.push(String(prop));
          throw new Error(`trades.jsonl touched by fs.${String(prop)}`);
        }
        return value.apply(target, args);
      };
    },
  });
  const trades = '{"id":"t-1","symbol":"sz000796","side":"buy","qty":100}\n';
  const old = new Date("2026-12-01T00:00:00Z");
  const s = setup(t, {
    seed: [], fs: guard,
    beforeSeed: (dir) => {
      writeFileSync(join(dir, "trades.jsonl"), trades);
      utimesSync(join(dir, "trades.jsonl"), old, old);
    },
  });
  const path = join(s.dir, "trades.jsonl");
  const before = statSync(path).mtimeMs;
  const account = s.make();
  const l0 = look("10:00:00", [jia("10:00:00", { asks: [[1000, 10_000]] })]);
  account.onLook(l0);
  account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  account.onLook(look("10:00:03", [jia("10:00:03", { asks: [[1000, 10_000]] })]));
  account.onLook(look("15:00:05", [closing(jia, "15:00:02", 1010)]));
  account.onLook(emptyLook("15:05:00"));
  s.setNow("15:30:00");
  account.saveSettings({ opId: "g-1", values: { maxNames: 3, nameShare: [1, 3], dailyLossPct: 3, drawdownPct: 15 }, why: "照旧" });
  account.reset({ opId: "g-2", confirm: "重开" });
  s.make().view();
  assert.ok(s.lines().length >= 1);
  assert.ok(calls > 20, `the guarded fs saw ${calls} calls`); // the account did go through it
  assert.deepEqual(touched, []);
  assert.equal(readFileSync(path, "utf8"), trades);
  assert.equal(statSync(path).mtimeMs, before);
});

// ---- Task 11, fix round 1 ----

test("停手 in the opening auction before 09:20 takes the auction buys back at once, as the owner's cancel", (t) => {
  const s = setup(t);
  const account = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  account.onLook(l1);
  const board = account.submitBuy(intent("sz000200", "排板"), l1).order;
  account.onLook(look("09:16:00", [auctionYi("09:16:00")]));
  s.fresh();
  s.setNow("09:17:00");
  account.stop({ opId: "st-1", why: "先停" });
  assert.deepEqual(s.fresh().map((r) => [r.kind, r.what ?? r.orderId, r.why, r.by]), [
    ["control", "stop", "先停", "owner"], ["cancel", board.id, "停手", "owner"],
  ]);
  account.onLook(look("09:25:03", [yi("09:25:03", { last: 550, open: 550, volume: 3_000_000, bids: [[550, 100_000]], asks: [] })]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "fill"), []);
});

test("an expired 涨到就卖 line is not owed; a buy whose window closed shows as 过期", (t) => {
  const rules = [{ kind: "take", pct: 5 }, { kind: "stop", pct: 20 }, { kind: "days", n: 5 }];
  const s = setup(t, { seed: [opened(), ...holding({ rules })] });
  const account = s.make();
  // At 7.10 the price is over the 7.09 line: the line goes in; 买一 7.05 does not reach it, so it rests.
  const l0 = look("10:00:00", [kaisa("10:00:00", { last: 710, bids: [[705, 100_000]], asks: [[711, 100_000]] }), jia("10:00:00")]);
  account.onLook(l0);
  const [line] = s.fresh().filter((r) => r.kind === "order");
  assert.deepEqual([line.how, line.priceCents], ["涨到就卖", 709]);
  const dip = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 990, windowEnd: "10:30:00" } }), l0).order;
  account.onLook(look("10:30:00", [kaisa("10:30:00"), jia("10:30:00")]));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 700)]));
  account.onLook(emptyLook("15:05:00"));
  const records = s.fresh();
  assert.deepEqual(records.filter((r) => r.kind === "cancel").map((r) => [r.orderId, r.why]), [[dip.id, "时间窗到了"], [line.id, "过期"]]);
  assert.deepEqual(settles(records)[0].owed, []);
  s.setNow("15:05:01");
  const statuses = Object.fromEntries(account.view().orders.map((o) => [o.id, o.status]));
  assert.deepEqual([statuses[line.id], statuses[dip.id]], ["过期", "过期"]);
});

test("a day of failed looks still settles the day before it first, at 15:30", (t) => {
  const s = setup(t, { settled: false, seed: [opened(), ...holding()] });
  const account = s.make();
  account.onLook(failedLook("10:00:00"));
  account.onLook(emptyLook("15:05:00"));
  assert.deepEqual(s.fresh(), []);
  account.onLook(emptyLook("15:30:00"));
  const records = s.fresh();
  assert.deepEqual(records.map((r) => [r.kind, r.date]), [["settle", YESTERDAY], ["settle", TODAY]]);
  assert.deepEqual([records[0].closesCents, records[1].closesCents], [{ sz000796: 675 }, { sz000796: 675 }]);
  assert.match(records[0].notes.join(" "), /成本 6\.75/);
  assert.match(records[1].notes.join(" "), /上一次结算（2026-12-18）的 6\.75/);
});

test("at 15:30 an order still in the market expires, and a sell decided that day is owed", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()] });
  const account = s.make();
  const down = (at) => kaisa(at, { last: 630, bids: [], asks: [[630, 5_000_000]], volume: 1_000_000 });
  account.onLook(look("10:00:00", [down("10:00:00")])); // under the 6.41 stop line: the sell is decided
  const [sell] = s.fresh().filter((r) => r.kind === "order");
  assert.deepEqual([sell.how, sell.priceCents], ["跌到就卖", 630]);
  account.onLook(look("10:00:03", [down("10:00:03")]));
  account.onLook(failedLook("14:00:00"));
  s.fresh();
  account.onLook(emptyLook("15:30:00"));
  const records = trading(s.fresh());
  assert.deepEqual(records.map((r) => [r.kind, r.orderId ?? r.date, r.why]), [["cancel", sell.id, "过期"], ["settle", TODAY, undefined]]);
  assert.deepEqual(records[1].owed, [{ symbol: "sz000796", why: "没卖掉" }]);
  assert.match(records[1].notes.join(" "), /凯撒旅业.*10:00:03.*6\.30/);
});

test("a retried sellNow after a crash between its control and its order places the order once; a reset cut off is finished by its retry", (t) => {
  const id = `${TODAY}:sell.sz000796.owner:1`;
  const s = setup(t, {
    seed: [opened(), ...holding(), rec("control", "owner:k-1", TODAY, "10:00:01", {
      what: "sellNow", by: "owner", why: "所有者卖掉", opId: "k-1", symbol: "sz000796", orderId: id,
    })],
  });
  const account = s.make();
  account.onLook(look("10:00:00", [kaisa("10:00:00")]));
  s.fresh();
  s.setNow("10:00:02");
  const retried = account.sellNow("sz000796", { opId: "k-1" });
  assert.equal(retried.order.id, id);
  assert.equal(retried.duplicate, false, "the order went out now: not a duplicate");
  const again = account.sellNow("sz000796", { opId: "k-1" });
  assert.deepEqual([again.order.id, again.duplicate], [id, true]);
  assert.deepEqual(s.fresh().map((r) => [r.kind, r.id]), [["order", id]]);

  // The reset renamed the ledger, then the service died before the opening.
  s.store.rename(ACCOUNT_FILE, "paper-account-20261221-100003.jsonl");
  const after = s.make();
  assert.equal(after.status().readable, false);
  assert.match(after.status().error, /重开只做了一半/);
  s.setNow("10:00:05");
  const done = after.reset({ opId: "k-2", confirm: "重开" });
  assert.equal(done.renamedTo, null);
  assert.deepEqual(s.lines().map((r) => [r.kind, r.by, r.opId]), [["open", "owner", "k-2"]]);
  assert.deepEqual(s.store.names("paper-account-"), ["paper-account-20261221-100003.jsonl"]);
});

test("settle is the account's own: not on its interface, only a test hook", (t) => {
  const s = setup(t);
  const account = s.make();
  assert.equal(account.settle, undefined);
  assert.equal(settleForTests(account, instant("15:04:00")), null);
  assert.equal(settleForTests(account, instant("15:05:00")).date, TODAY);
});

// ---- Final review ----

test("a 开盘买 out at 09:30 is matched by the first continuous book, never filled 断档后补记 off a look that only waited for the first print", (t) => {
  for (const stale of [false, true]) {
    const s = setup(t);
    const account = s.make();
    const l0 = look("09:26:00", [afterOpenYi("09:25:03")]);
    account.onLook(l0);
    const order = account.submitBuy(intent("sz000200", "开盘买"), l0).order;
    s.fresh();
    // 09:30:00: the market has not printed since 09:25 (the old watch judged this look stale).
    account.onLook(look("09:30:00", [afterOpenYi("09:25:03")], { stale }));
    // The first print dipped to 5.00; the book asks 5.02.
    account.onLook(look("09:30:03", [afterOpenYi("09:30:03", { last: 502, low: 500, volume: 1_100_000, bids: [[501, 10_000]], asks: [[502, 10_000]] })]));
    const fills = s.fresh().filter((r) => r.kind === "fill");
    assert.deepEqual(fills.map((f) => [f.orderId, f.qty, f.priceCents, f.how]), [[order.id, 2_000, 502, "吃卖盘"]], `stale ${stale}`);
  }
});

test("a book still quoted the day before is not fresh: no owed sell priced off Friday's limits; today's book places it at today's limit down", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const account = s.make();
  // 凯撒 (Shenzhen) still shows the Friday's close (prev 7.70, limits 8.47/6.93); 甲 already quotes Monday's auction.
  const friday = kaisa(on(YESTERDAY, "15:00:03"), { prev: 770, last: 700, bids: [], asks: [] });
  account.onLook(look("09:15:03", [friday, jia("09:15:03", { open: 0, volume: 0, bids: [[1000, 100]], asks: [[1000, 100]] })]));
  assert.deepEqual(trading(s.fresh()), []);
  account.onLook(look("09:15:06", [kaisa("09:15:06", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 5_000]] })]));
  const [sell] = trading(s.fresh());
  assert.deepEqual([sell.kind, sell.venue, sell.priceCents, sell.how], ["order", "auction", 630, "欠着的卖出"]);
});

// The owed 凯撒 of the Friday, as the Monday shows it: a suspension (no open, no trade all day), or the owner's cancel at 09:15:04.
function owedMonday(t, { ownerCancels }) {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  const account = s.make();
  const still = (at) => kaisa(at, { open: 0, volume: 0, bids: [[690, 1_000]], asks: [[700, 1_000]] });
  account.onLook(look("09:15:03", [still("09:15:03")]));
  const [owed] = trading(s.fresh());
  assert.equal(owed.how, "欠着的卖出");
  if (ownerCancels) {
    s.setNow("09:15:04");
    assert.equal(account.cancelOrder(owed.id, { opId: "o-1" }).cancelled, true);
  }
  for (const clock of ["09:25:03", "09:30:00", "09:30:03", "10:00:00"]) account.onLook(look(clock, [still(clock)]));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 700, { volume: 0 })]));
  account.onLook(emptyLook("15:05:00"));
  return { s, owed, records: s.fresh() };
}

test("an owed sell that went unsold for any reason but the owner's cancel (没开盘, then refused at gate 2) is owed again; the owner's cancel ends it", (t) => {
  const kept = owedMonday(t, { ownerCancels: false });
  const cancels = kept.records.filter((r) => r.kind === "cancel");
  assert.deepEqual(cancels.map((c) => [c.orderId, c.why, c.by]), [[kept.owed.id, "没开盘", "system"]]);
  assert.deepEqual(kept.records.filter((r) => r.kind === "notPlaced").map((r) => [r.origin, r.gate]), [["sell.sz000796.owed", 2]]);
  const [settle] = settles(kept.records);
  assert.deepEqual(settle.owed, [{ symbol: "sz000796", why: "收盘没板" }]);

  const dropped = owedMonday(t, { ownerCancels: true });
  assert.deepEqual(settles(dropped.records)[0].owed, []);
});

test("a caught-up settle of a missed day carries the owed sells still unsold, and the next open sells them", (t) => {
  const settled = rec("settle", `${YESTERDAY}:settle`, YESTERDAY, "15:05:00", {
    closesCents: { sz000796: 700 }, cashCents: 6_961_711, valueCents: 3_150_000, equityCents: 10_111_711, peakCents: 10_111_711,
    owed: [{ symbol: "sz000796", why: "收盘没板" }], notes: [],
  });
  const s = setup(t, { seed: [opened(), ...holding(), settled] });
  s.setNow(on(NEXT, "09:15:00"));
  const account = s.make(); // the service missed all of Monday
  account.onLook(look(on(NEXT, "09:15:03"), [
    kaisa(on(NEXT, "09:15:03"), { prev: 690, last: 690, open: 0, volume: 0, bids: [[690, 1_000], [0, 0]], asks: [[690, 1_000], [0, 5_000]] }),
  ]));
  const records = trading(s.fresh());
  assert.deepEqual(records.map((r) => [r.kind, r.date]), [["settle", TODAY], ["order", NEXT]]);
  assert.deepEqual(records[0].owed, [{ symbol: "sz000796", why: "收盘没板" }]);
  assert.deepEqual([records[1].how, records[1].venue, records[1].priceCents], ["欠着的卖出", "auction", 621]);
});

// A 低吸 of 甲 at 10.00 resting into the close, the looks up to 14:57; then the close at 9.99 with 500,000 traded.
function restingIntoClose(t) {
  const s = setup(t);
  const account = s.make();
  const l0 = look("14:00:00", [jia("14:00:00", { last: 1004, asks: [[1005, 10_000]] })]);
  account.onLook(l0);
  const order = account.submitBuy(intent("sh600100", "低吸", { fraction: 2, params: { priceCents: 1000 } }), l0).order;
  const looks = [
    l0,
    look("14:56:57", [jia("14:56:57", { last: 1004, asks: [[1005, 10_000]] })]),
    look("14:57:00", [jia("14:57:00", { last: 1004, bids: [], asks: [] })]),
  ];
  for (const l of looks.slice(1)) account.onLook(l);
  s.fresh();
  const close = look("15:00:05", [jia("15:00:05", { last: 999, volume: 10_500_000, bids: [], asks: [] })]);
  return { s, account, order, looks, close };
}

test("restarted after 15:30 with the close on today's tape: the close auction is settled from it before the day is", (t) => {
  const { s, order, looks, close } = restingIntoClose(t);
  s.setNow("15:31:00");
  const again = s.make(); // the service was down from 14:58 to 15:31; the tape has the 15:00:05 look
  again.rebuildDay([...looks, close]);
  again.onLook(emptyLook("15:31:00"));
  const records = trading(s.fresh());
  assert.deepEqual(records.map((r) => [r.kind, r.orderId ?? r.date, r.qty ?? null, r.priceCents ?? null, r.how ?? null]), [
    ["fill", order.id, 2_000, 999, "竞价成交"], ["settle", TODAY, null, null, null],
  ]);
  assert.deepEqual(records[1].closesCents, { sh600100: 999 });
});

test("restarted after 15:30 without the close: what is left expires untried and the settle says 没看到收盘", (t) => {
  const { s, order, looks } = restingIntoClose(t);
  s.setNow("15:31:00");
  const again = s.make();
  again.rebuildDay(looks);
  again.onLook(emptyLook("15:31:00"));
  const records = trading(s.fresh());
  assert.deepEqual(records.map((r) => [r.kind, r.orderId ?? r.date, r.why ?? null]), [["cancel", order.id, "过期"], ["settle", TODAY, null]]);
  assert.match(records[1].notes.join(" "), /甲股份 没看到收盘/);
});

test("an owner's cancel asked from 14:57 to 15:00 that the close does not fill ends as the owner's cancel, not 过期", (t) => {
  const { s, account, order } = restingIntoClose(t);
  s.setNow("14:58:00");
  assert.equal(account.cancelOrder(order.id, { opId: "c-1" }).cancelled, false);
  s.fresh();
  account.onLook(look("15:00:05", [jia("15:00:05", { last: 1004, volume: 10_500_000, bids: [], asks: [] })]));
  assert.deepEqual(trading(s.fresh()).map((r) => [r.kind, r.orderId, r.why, r.by]), [["cancel", order.id, "所有者撤单", "owner"]]);
});

// An fs that fails the ledger's reads or writes while `broken` says so.
function breakable() {
  const broken = { read: false, write: false };
  const fs = new Proxy(nodeFs, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args) => {
        const onLedger = typeof args[0] === "string" && args[0].endsWith(ACCOUNT_FILE);
        if (onLedger && broken.read && prop === "readFileSync") throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
        if (onLedger && broken.write && prop === "openSync" && args[1] !== "r") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        return value.apply(target, args);
      };
    },
  });
  return { broken, fs };
}

test("a ledger that cannot be read or opened: start does not throw, the account says 账本打不开, the looks pass, and a later start opens it", (t) => {
  const { broken, fs } = breakable();
  const s = setup(t, { seed: [], fs });
  broken.read = true;
  const account = s.make();
  assert.equal(account.status().readable, false);
  assert.match(account.status().error, /账本打不开：EIO/);
  assert.match(account.view().error, /账本打不开/);
  account.onLook(look("10:00:00", [jia("10:00:00")]));
  assert.deepEqual(account.symbols(), []);
  broken.read = false;
  account.start();
  assert.equal(account.status().readable, true);
  assert.deepEqual(kinds(s.lines()), ["open"]);

  // The opening cannot be written: no empty account to trade on.
  const t2 = breakable();
  const other = setup(t, { seed: [], fs: t2.fs });
  t2.broken.write = true;
  const unopened = other.make();
  assert.equal(unopened.status().readable, false);
  assert.match(unopened.status().error, /账本打不开：ENOSPC/);
  unopened.onLook(look("10:00:00", [jia("10:00:00")]));
  t2.broken.write = false;
  unopened.start();
  assert.equal(unopened.status().opened.capitalCents, 10_000_000);
});

test("a reset whose opening cannot be written leaves 账本打不开, not an empty account; its retry opens it", (t) => {
  const { broken, fs } = breakable();
  const s = setup(t, { fs });
  const account = s.make();
  s.setNow("15:30:00");
  broken.write = true;
  assert.throws(() => account.reset({ opId: "r-1", confirm: "重开" }), /ENOSPC/);
  assert.equal(account.status().readable, false);
  assert.match(account.status().error, /账本打不开/);
  assert.throws(() => account.stop({ opId: "s-1" }), refusedWith(/账本打不开/));
  broken.write = false;
  s.setNow("15:30:01");
  const done = account.reset({ opId: "r-1", confirm: "重开" });
  assert.equal(done.renamedTo, null);
  assert.equal(account.status().readable, true);
});

test("first up at 09:25:03, an undecided 排板 is noted before its open is settled", (t) => {
  const s = setup(t);
  const first = s.make();
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  first.onLook(l1);
  first.submitBuy(intent("sz000200", "排板"), l1);
  s.fresh();
  const again = s.make();
  again.onLook(look("09:25:03", [yi("09:25:03", { last: 550, open: 550, volume: 3_201_000, bids: [[550, 2_000_000]], asks: [] })]));
  const records = s.fresh();
  assert.deepEqual(records.map((r) => [r.kind, r.what ?? null]), [["note", "undecided"], ["queue", null]]);
  assert.match(records[0].text, /没能在 09:20 前决定/);
});

test("an order id an owner's sellNow control reserved is not given to another order; a sellNow retried on a later day is a 409", (t) => {
  const reserved = `${TODAY}:sell.sz000796.owner:1`;
  const s = setup(t, {
    seed: [opened(), ...holding(), rec("control", "owner:k-1", TODAY, "10:00:01", {
      what: "sellNow", by: "owner", why: "所有者卖掉", opId: "k-1", symbol: "sz000796", orderId: reserved,
    })],
  });
  const account = s.make();
  account.onLook(look("10:00:00", [kaisa("10:00:00")]));
  s.fresh();
  s.setNow("10:00:02");
  assert.equal(account.sellNow("sz000796", { opId: "k-2" }).order.id, `${TODAY}:sell.sz000796.owner:2`);

  const fridayId = `${YESTERDAY}:sell.sz000796.owner:1`;
  const later = setup(t, {
    seed: [opened(), ...holding(), rec("control", "owner:f-1", YESTERDAY, "14:00:01", {
      what: "sellNow", by: "owner", why: "所有者卖掉", opId: "f-1", symbol: "sz000796", orderId: fridayId,
    })],
  });
  const monday = later.make();
  monday.onLook(look("10:00:00", [kaisa("10:00:00")]));
  later.fresh();
  later.setNow("10:00:02");
  assert.throws(() => monday.sellNow("sz000796", { opId: "f-1" }), conflicted);
  assert.deepEqual(later.fresh(), []);
});

// ---- Stage 2, Task 3: the account's hooks for the plan ----

// 丙 first seen at 10:00 below its limit; 甲 first seen at 10:00 at its limit, with no pool count.
const bing = (at, fields = {}) => book({ symbol: "sz000301", name: "丙股份", at, prev: 1000, last: 1010, open: 1005, high: 1020, bids: [[1009, 1_000]], asks: [[1011, 1_000]], ...fields });
const jiaAtLimit = (at) => jia(at, { last: 1080, high: 1100, bids: [[1079, 1_000]], asks: [[1081, 1_000]] });
const PLAN_SYMBOLS = ["sz000796", "sz000200", "sh600100", "sz000301", "sh600200"];

test("the hooks see the stage, the books, the open and whether a break can be known", (t) => {
  const seen = [];
  const capture = (ctx) => {
    seen.push({
      clock: ctx.clock, phase: ctx.phase, date: ctx.date, stage: ctx.stage, account: ctx.account,
      kaisa: ctx.bookOf("sz000796"), yi: ctx.bookOf("sz000200"), lagging: ctx.bookOf("sh600200"), never: ctx.bookOf("sz000999"),
      kaisaOpen: ctx.openOf("sz000796"), bingOpen: ctx.openOf("sz000301"),
      breaks: Object.fromEntries(["sz000200", "sh600100", "sz000301", "sz000796", "sz000999"].map((s) => [s, ctx.breakKnown(s)])),
      fresh: ctx.fresh("sz000796"), state: ctx.state("sz000301"),
    });
    return [];
  };
  const s = setup(t);
  const account = s.make({ stageNow: () => "修复", triggers: { symbols: () => PLAN_SYMBOLS, intents: capture } });
  account.onLook(look("09:20:00", [auctionYi("09:20:00")]));
  account.onLook(look("09:25:03", [kaisa("09:25:03", { open: 705, last: 705, volume: 50_000 })]));
  const at10 = kaisa("10:00:03", { open: 710, last: 712, bids: [[711, 1_000]], asks: [[713, 1_000]] });
  account.onLook(look("10:00:03", [at10, jiaAtLimit("10:00:03"), bing("10:00:03"), book({ symbol: "sh600200", name: "丁股份", at: "09:58:00", prev: 800, last: 801 })]));

  const ten = seen.find((x) => x.clock === "10:00:03");
  assert.equal(ten.stage, "修复");
  assert.equal(ten.phase, "continuous");
  assert.equal(ten.date, TODAY);
  assert.equal(ten.account.opened.capitalCents, 10_000_000);
  assert.equal(ten.kaisa.last, 712, "this look's book");
  assert.equal(ten.kaisa, at10);
  assert.equal(ten.yi, null, "乙 is not in this look: cut from the 40");
  assert.equal(ten.lagging, null, "丁 lags the batch's newest by more than 60 s");
  assert.equal(ten.never, null);
  assert.equal(ten.kaisaOpen.open, 705, "the open is the 09:25 look's");
  assert.equal(ten.bingOpen.open, 1005, "first seen after 09:25: the open of the book seen");
  assert.equal(ten.fresh, true);
  assert.equal(ten.state.breaks, 0);
  assert.deepEqual(ten.breaks, {
    sz000200: false, // seen at 09:20, but cut from this look: a break could be missed (for the rest of the day)
    sh600100: false, // first seen after 09:30 with its high at the limit, no pool count
    sz000301: true, // first seen after 09:30 with its high below the limit
    sz000796: true, // seen at 09:25 and in every look since
    sz000999: false, // never seen
  });
  // Before 09:25 there is no open; the 09:20 auction book is this look's.
  const auction = seen.find((x) => x.clock === "09:20:00");
  assert.equal(auction.yi.quotedMs, instant("09:20:00").getTime());
  assert.equal(auction.kaisaOpen, null);
  assert.equal(seen.find((x) => x.clock === "09:25:03").kaisaOpen.open, 705);

  // A gap after 丙 was first seen: whether it broke in between cannot be known.
  account.noteGap(iso(TODAY, "10:00:04"), iso(TODAY, "10:20:00"));
  account.onLook(look("10:20:03", [bing("10:20:03"), jiaAtLimit("10:20:03")]));
  const later = seen.find((x) => x.clock === "10:20:03");
  assert.equal(later.breaks.sz000301, false);
  assert.equal(later.breaks.sz000200, false, "lost sight of at 10:00:03: not known again that day");
  assert.equal(later.breaks.sz000796, false, "seen at 09:25, but the gap could hide a break");
});

test("breakKnown: the pool's 炸板 count makes it known, and the pool is asked for the plan's stocks not seen before 09:30", async (t) => {
  const asked = [];
  const pool = { facts: async (symbols) => { asked.push(symbols); return new Map([["sh600100", { brokenCount: 0, inUpPool: true }]]); } };
  const seen = [];
  const s = setup(t, { pool });
  const account = s.make({ triggers: { symbols: () => ["sz000200", "sh600100"], intents: (ctx) => { seen.push(ctx.breakKnown("sh600100")); return []; } } });
  account.onLook(look("09:20:00", [auctionYi("09:20:00")]));
  account.onLook(look("10:00:03", [jiaAtLimit("10:00:03"), yi("10:00:03")]));
  await flush();
  assert.deepEqual(asked, [["sh600100"]], "乙 was seen at 09:20: not asked");
  account.onLook(look("10:00:06", [jiaAtLimit("10:00:06"), yi("10:00:06")]));
  assert.deepEqual(seen.slice(-2), [false, true]);
});

test("a 竞价卖 on another stock is read through the account's books; the stocks it watches are watched after the plan's", (t) => {
  const rules = [{ kind: "auction", when: [{ kind: "openChange", max: -3, symbol: "sh600100" }] }, { kind: "stop", pct: 20 }];
  const s = setup(t, { seed: [opened(), ...holding({ rules })] });
  const account = s.make({ triggers: { symbols: () => ["sz000200"], intents: () => [] } });
  s.setNow("09:20:00");
  assert.deepEqual(account.symbols(), [
    { symbol: "sz000796", why: "holding" }, { symbol: "sz000200", why: "plan" }, { symbol: "sh600100", why: "watch" },
  ]);
  const kaisaAuction = (at) => kaisa(at, { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 0]] });
  // 甲 matches at 9.60 against 10.00: −4 %.
  const jiaAuction = (at, price) => jia(at, { open: 0, volume: 0, last: 1000, bids: [[price, 5_000], [0, 0]], asks: [[price, 5_000], [0, 0]] });
  account.onLook(look("09:20:03", [kaisaAuction("09:20:03"), jiaAuction("09:20:03", 990)]));
  assert.deepEqual(kinds(s.fresh()), [], "−1 %: not yet");
  account.onLook(look("09:20:06", [kaisaAuction("09:20:06"), jiaAuction("09:20:06", 960)]));
  const records = s.fresh();
  assert.deepEqual(records.map((r) => [r.kind, r.side, r.symbol, r.how, r.venue]), [["order", "sell", "sz000796", "竞价卖", "auction"]]);
});

test("a viewOf that throws does not escape into the look", (t) => {
  const rules = [{ kind: "auction", when: [{ kind: "openChange", max: -3, symbol: "sh600100" }] }, { kind: "stop", pct: 20 }];
  const s = setup(t, { seed: [opened(), ...holding({ rules })] });
  const logged = [];
  const account = s.make({ log: (m) => logged.push(m) });
  // 甲's limit up reads once when the book is first seen (two reads), then throws: reading its auction for the 竞价卖 fails.
  let reads = 0;
  const broken = Object.defineProperty(
    { ...jia("09:20:03", { open: 0, volume: 0, bids: [[960, 5_000]], asks: [[960, 5_000]] }), prevClose: 0 },
    "limitUp", { get() { reads += 1; if (reads > 2) throw new Error("bad limit"); return 1100; } },
  );
  const kaisaAuction = kaisa("09:20:03", { open: 0, volume: 0, bids: [[700, 1_000], [0, 0]], asks: [[700, 1_000], [0, 0]] });
  assert.doesNotThrow(() => account.onLook(look("09:20:03", [kaisaAuction, broken])));
  assert.ok(reads > 2, "the 竞价卖 tried to read 甲");
  assert.deepEqual(kinds(s.fresh()), []);
  assert.ok(logged.some((m) => /sh600100.*bad limit/.test(m)), logged.join("\n"));
});

test("placed hears every submitBuy's result, also a refusal", (t) => {
  const heard = [];
  // 1 成 of 100,000 at 1,635.04 is under 100 shares: gate 6.
  const maotai = (at) => book({ symbol: "sh600519", name: "贵州茅台", at, prev: 163_504, last: 163_504, bids: [[163_503, 1_000]], asks: [[163_505, 1_000]] });
  const dear = intent("sh600519", "低吸", {
    origin: "buy.p-20261221.v1-b1", plan: { planId: "p-20261221", version: 1, entryId: "v1-b1" }, name: "贵州茅台", fraction: 1, params: { priceCents: 160_000 },
  });
  const cheap = intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } });
  const s = setup(t);
  let once = [dear, cheap];
  const account = s.make({
    triggers: {
      symbols: () => ["sh600519", "sh600100"],
      intents: () => { const out = once; once = []; return out; },
      placed: (i, result) => { heard.push([i.origin, result]); throw new Error("the executor broke"); },
    },
  });
  account.onLook(look("10:00:03", [maotai("10:00:03"), jia("10:00:03")]));
  assert.equal(heard.length, 2);
  assert.equal(heard[0][0], "buy.p-20261221.v1-b1");
  assert.equal(heard[0][1].notPlaced.gate, 6);
  assert.equal(heard[1][1].order.symbol, "sh600100");
  // The throw changed nothing: the refusal and the order are both on the ledger.
  assert.deepEqual(kinds(s.lines().filter((r) => r.date === TODAY)), ["notPlaced", "order"]);
});

test("planCancel cancels a plan's resting buy in continuous trading, waits through lunch, and never touches the opening auction", (t) => {
  const askedBy = new Set();
  let why = null;
  const planCancel = (order, ctx) => {
    askedBy.add(`${order.by}:${order.side}`);
    assert.equal(typeof ctx.bookOf, "function");
    return why;
  };
  // 凯撒 at 7.00 reaches its 涨到就卖 line: the line rests at 7.00 against bids at 6.99.
  const rules = [{ kind: "take", priceCents: 700 }, { kind: "stop", pct: 20 }];
  const s = setup(t, { seed: [opened(), ...holding({ rules }), ...holding({ symbol: "sz000200", name: "乙股份", qty: 1_000, priceCents: 500 })] });
  const account = s.make({ planCancel });

  // 10:00: a resting 低吸; the rule's 涨到就卖 line and the owner's sell rest beside it.
  const thin = (at) => yi(at, { bids: [[400, 100]] });
  const l0 = look("10:00:00", [jia("10:00:00"), kaisa("10:00:00"), thin("10:00:00")]);
  account.onLook(l0);
  const dip = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0).order;
  s.setNow("10:00:01");
  account.sellNow("sz000200", { opId: "own-1" });
  s.fresh();
  why = "这条暂停（现在是退潮）";
  account.onLook(look("10:00:03", [jia("10:00:03"), kaisa("10:00:03"), thin("10:00:03")]));
  const cancelled = s.fresh().filter((r) => r.kind === "cancel");
  assert.deepEqual(cancelled.map((r) => [r.orderId, r.why, r.by]), [[dip.id, "这条暂停（现在是退潮）", "system"]]);
  const views = account.view().orders;
  assert.ok(views.some((o) => o.by === "rule" && o.how === "涨到就卖" && o.status === "挂着"), "a rule's sell rests");
  assert.ok(views.some((o) => o.by === "owner" && o.status === "挂着"), "the owner's sell rests");
  assert.deepEqual([...askedBy], ["plan:buy"], "the rule's and the owner's sells are never asked");

  // At lunch it waits; the 13:00:00 look cancels.
  why = null;
  const l1 = look("11:29:57", [jia("11:29:57")]);
  account.onLook(l1);
  const morning = account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l1).order;
  s.fresh();
  why = "还要满足的条件不再成立";
  account.onLook(look("11:31:00", [jia("11:30:00")]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "cancel"), []);
  account.onLook(look("13:00:00", [jia("13:00:00")]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "cancel").map((r) => [r.orderId, r.why]), [[morning.id, "还要满足的条件不再成立"]]);

  // An auction order is left alone from 09:15 to 09:30.
  const a = setup(t);
  why = "这条作废了：换了新一版";
  const auction = a.make({ planCancel });
  const l2 = look("09:16:00", [auctionYi("09:16:00")]);
  auction.onLook(l2);
  const bid = auction.submitBuy(intent("sz000200", "竞价买", { params: { markupPct: 2, until: "09:24:50" } }), l2).order;
  assert.ok(bid, "the 竞价买 is in");
  auction.onLook(look("09:18:00", [auctionYi("09:18:00")]));
  auction.onLook(look("09:21:00", [auctionYi("09:21:00")]));
  assert.deepEqual(a.fresh().filter((r) => r.kind === "cancel" && r.orderId === bid.id), []);
});

test("a planCancel that throws counts as no reason, and is logged", (t) => {
  const logged = [];
  const s = setup(t);
  const account = s.make({ planCancel: () => { throw new Error("executor down"); }, log: (m) => logged.push(m) });
  const l0 = look("10:00:00", [jia("10:00:00")]);
  account.onLook(l0);
  account.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l0);
  s.fresh();
  account.onLook(look("10:00:03", [jia("10:00:03")]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "cancel"), []);
  assert.ok(logged.some((m) => /executor down/.test(m)));
});

test("entryHolds at 09:19:45 gets bookOf for the other stocks", (t) => {
  let got = null;
  const entryHolds = (ctx) => {
    got = { order: ctx.order, auction: ctx.auction, jia: ctx.bookOf("sh600100"), stage: ctx.stage, clock: ctx.clock, date: ctx.date };
    return true;
  };
  const jiaAuction = jia("09:19:44", { open: 0, volume: 0, bids: [[1010, 5_000], [0, 0]], asks: [[1010, 5_000], [0, 0]] });
  const { order, records } = boardAt0919(t, look("09:19:45", [auctionYi("09:19:45"), jiaAuction]), { entryHolds });
  assert.deepEqual(records, []);
  assert.equal(got.order.id, order.id);
  assert.equal(got.auction.atLimitUp, true);
  assert.equal(got.jia, jiaAuction);
  assert.deepEqual([got.stage, got.clock, got.date], ["发酵", "09:19:45", TODAY]);
});

test("the view's orders carry their origin", (t) => {
  const s = setup(t);
  const account = s.make();
  const l0 = look("10:00:00", [jia("10:00:00")]);
  account.onLook(l0);
  const placed = account.submitBuy(intent("sh600100", "低吸", {
    origin: "buy.p-20261221.v1-b1", plan: { planId: "p-20261221", version: 1, entryId: "v1-b1" }, fraction: 1, params: { priceCents: 1000 },
  }), l0).order;
  s.setNow("10:00:01");
  assert.equal(account.view().orders.find((o) => o.id === placed.id).origin, "buy.p-20261221.v1-b1");
});

test("a held sell released before a restart at 14:58 is priced again from the last book before 14:57", (t) => {
  const origin = "sell.sz000796.owner";
  const id = orderId(TODAY, origin, 1);
  const s = setup(t, {
    seed: [opened(), ...holding(), rec("order", id, TODAY, "12:00:00", {
      side: "sell", symbol: "sz000796", name: "凯撒旅业", priceCents: 686, qty: 4_500, venue: "held", releaseAt: "13:00:00", until: null,
      checkAt: null, reprice: true, how: "所有者卖掉", why: "所有者卖掉", fallback: false, by: "owner", origin, plan: null, params: null,
      quotedMs: 0, look: null,
    })],
  });
  const account = s.make();
  // Today's tape up to 14:56:59: the last continuous book bids 6.60, so the price is max(6.47, 6.30) = 6.47.
  account.rebuildDay([
    look("13:00:00", [kaisa("13:00:00", { last: 700, bids: [[700, 1_000]], asks: [[701, 1_000]] })]),
    look("14:56:59", [kaisa("14:56:59", { last: 660, bids: [[660, 1_000]], asks: [[661, 1_000]] })]),
  ]);
  s.setNow("14:58:00");
  account.onLook(look("14:58:00", [kaisa("14:58:00", { last: 660, bids: [[660, 1_000]], asks: [[661, 1_000]] })]));
  account.onLook(look("15:00:05", [closing(kaisa, "15:00:02", 660)]));
  const fills = s.fresh().filter((r) => r.kind === "fill");
  // At 6.86 it would not fill at a 6.60 close; at 6.47 it fills in full.
  assert.deepEqual(fills.map((r) => [r.orderId, r.qty, r.priceCents, r.how]), [[id, 4_500, 660, "竞价成交"]]);
});

// ---- Task 3 fix round 1 ----

test("a plan whose symbols throw does not stop the look: a holding's 跌到就卖 still goes out", (t) => {
  const logged = [];
  const pool = { facts: async () => new Map() };
  const s = setup(t, { seed: [opened(), ...holding()], pool });
  const account = s.make({
    log: (m) => logged.push(m),
    triggers: { symbols: () => { throw new Error("plan down"); }, intents: () => [] },
  });
  s.setNow("10:00:00");
  assert.deepEqual(account.symbols(), [{ symbol: "sz000796", why: "holding" }]);
  account.onLook(look("10:00:00", [kaisa("10:00:00", { last: 630, bids: [[629, 100_000]], asks: [[631, 100_000]] })]));
  const orders = s.fresh().filter((r) => r.kind === "order");
  assert.deepEqual(orders.map((r) => [r.side, r.how]), [["sell", "跌到就卖"]]);
  assert.ok(logged.some((m) => /plan down/.test(m)));
});

test("an entryHolds that throws at 09:19:45 cannot tell, and the 排板 is cancelled", (t) => {
  const { order, records } = boardAt0919(t, look("09:19:45", [auctionYi("09:19:45")]), { entryHolds: () => { throw new Error("executor down"); } });
  assert.deepEqual(records.map((r) => [r.kind, r.orderId, r.why]), [["cancel", order.id, "这一条的条件看不清，按撤算"]]);
});

test("breakKnown: a stock quoted more than 60 s behind the batch may have broken unseen", (t) => {
  let known = null;
  const s = setup(t);
  const account = s.make({ triggers: { symbols: () => ["sz000301", "sh600100"], intents: (ctx) => { known = ctx.breakKnown("sz000301"); return []; } } });
  account.onLook(look("10:00:03", [bing("10:00:03"), jia("10:00:03")]));
  assert.equal(known, true);
  // Unchanged since the last look: it traded nothing in between.
  account.onLook(look("10:00:06", [bing("10:00:03"), jia("10:00:06")]));
  assert.equal(known, true);
  account.onLook(look("10:02:00", [bing("10:00:30"), jia("10:02:00")]));
  assert.equal(known, false);
});

test("a plan's reason given in 09:20–09:30 is carried out at the first look from 09:30; one given from 14:57 never is", (t) => {
  const why = "这条作废了：换了新一版";
  // A 排板 kept at 09:19:45, queued at the open behind 3,000,000.
  const s = setup(t);
  let reason = null;
  const account = s.make({ planCancel: () => reason });
  const l1 = look("09:15:03", [auctionYi("09:15:03")]);
  account.onLook(l1);
  const board = account.submitBuy(intent("sz000200", "排板"), l1).order;
  account.onLook(look("09:19:45", [auctionYi("09:19:45")]));
  reason = why;
  account.onLook(look("09:21:00", [auctionYi("09:21:00")]));
  const sealedOpen = (at) => yi(at, { last: 550, open: 550, volume: 200_000, bids: [[550, 3_000_000]], asks: [] });
  account.onLook(look("09:25:03", [sealedOpen("09:25:03")]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "cancel"), []);
  account.onLook(look("09:30:00", [sealedOpen("09:30:00")]));
  assert.deepEqual(s.fresh().filter((r) => r.kind === "cancel").map((r) => [r.orderId, r.why, r.by]), [[board.id, why, "system"]]);

  // A resting 低吸 the plan turns against at 14:58: the close auction keeps it, and it expires.
  const c = setup(t);
  let late = null;
  const closing2 = c.make({ planCancel: () => late });
  const l2 = look("14:56:00", [jia("14:56:00")]);
  closing2.onLook(l2);
  const dip = closing2.submitBuy(intent("sh600100", "低吸", { fraction: 1, params: { priceCents: 1000 } }), l2).order;
  c.fresh();
  late = why;
  closing2.onLook(look("14:58:00", [jia("14:58:00")]));
  closing2.onLook(look("14:59:30", [jia("14:59:30")]));
  assert.deepEqual(c.fresh().filter((r) => r.kind === "cancel"), []);
  closing2.onLook(look("15:00:05", [closing(jia, "15:00:02", 1005)]));
  assert.deepEqual(c.fresh().filter((r) => r.kind === "cancel").map((r) => [r.orderId, r.why]), [[dip.id, "过期"]]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { ACCOUNT_FILE, orderId } from "../paper-ledger.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { book, instant, look } from "./fixtures/paper-books.mjs";

const TODAY = "2026-12-21"; // a Monday
const YESTERDAY = "2026-12-18"; // the Friday before

// ---- Ledger records written straight into the store, as an earlier run would have ----
const iso = (date, clock) => `${date}T${clock}+08:00`;
const rec = (kind, id, date, clock, fields) => ({ v: 1, kind, id, at: iso(date, clock), date, ...fields });
const opened = (date = YESTERDAY) => rec("open", "open", date, "09:00:00", { capitalCents: 10_000_000, by: "system", opId: null });
const STOP_DAYS = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];

// 4,500 凯撒旅业 bought at 6.75 on the Friday: cost 3,038,289 with the fees, stop line 6.41.
function holding({ symbol = "sz000796", name = "凯撒旅业", qty = 4_500, priceCents = 675, rules = STOP_DAYS } = {}) {
  const origin = `buy.p-20261218.e-${symbol}`;
  const id = orderId(YESTERDAY, origin, 1);
  return [
    rec("order", id, YESTERDAY, "10:00:00", {
      side: "buy", symbol, name, priceCents, qty, venue: "continuous", releaseAt: null, until: null, checkAt: null,
      reprice: false, how: "打板", by: "plan", origin, plan: null, params: null, quotedMs: 0, look: null,
    }),
    rec("fill", `${id}:f1`, YESTERDAY, "10:01:00", {
      orderId: id, priceCents, qty, feesCents: { commission: 759, transfer: 30, stamp: 0 }, how: "吃卖盘", quotedMs: 0, look: null,
    }),
    rec("sellRules", `${YESTERDAY}:rules:${symbol}:1`, YESTERDAY, "10:02:00", { symbol, rules, from: null }),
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

function setup(t, { seed = [opened()], ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paper-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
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
  assert.deepEqual(account.status(), { readable: true, error: null, opened: { date: TODAY, capitalCents: 10_000_000 } });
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
  const s = setup(t, { seed: [opened(), ...holding()] });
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
  const s = setup(t, { seed: [opened(), ...holding()] });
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
  const s = setup(t, { seed: [opened(), ...holding()] });
  const account = s.make();
  account.onLook(look("10:00:03", [kaisa("10:00:03")]));
  account.onLook(look("10:00:06", [kaisa("10:00:00", { last: 630, bids: [[629, 100_000]] })]));
  account.onLook(look("10:00:09", [kaisa("10:00:03", { last: 630, bids: [[629, 100_000]] })]));
  assert.deepEqual(s.fresh(), []);
});

test("a stock lagging a fresh batch by more than 60 s neither triggers nor matches", (t) => {
  const s = setup(t, { seed: [opened(), ...holding()] });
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

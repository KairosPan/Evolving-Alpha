import test from "node:test";
import assert from "node:assert/strict";
import { buyOrder, sellOrder, matchContinuous } from "../paper-match.mjs";
import { readAuction, readOpen } from "../paper-book.mjs";
import { book, instant } from "./fixtures/paper-books.mjs";

// 凯撒旅业's prices: previous close 307, limit up 338. A second stock at
// previous close 667: limit up 734, limit down 600.
const ms = (at) => instant(at).getTime();
const buy = (priceCents, qty) => ({ side: "buy", priceCents, qty, venue: "continuous", reprice: false });
const placed = (order, at, priceCents = order.priceCents) => ({
  priceCents, filled: 0, remaining: order.qty, queue: null, lastQuotedMs: ms(at),
});
const sealed = (at, bidQty, volume) => book({ at, last: 338, volume, bids: [[338, bidQty], [337, 10_000]] });
const queued = (order, aheadShares, { volumeShares = 10_000_000, brokenCount = null } = {}) => ({
  ...placed(order, "10:00:00"),
  queue: { aheadShares, volumeShares, quotedMs: ms("10:00:00"), brokenCount },
});
const ofSecond = (opts) => book({ symbol: "sh600001", name: "第二只", prev: 667, ...opts });

test("the order never matches the look that placed it, and a look with the same quote time is not the next one", () => {
  const order = buy(338, 4_500);
  const state = placed(order, "10:00:00");
  const asks = { last: 338, bids: [[337, 50_000]], asks: [[338, 10_000]] };
  for (const at of ["10:00:00", "09:59:57"]) {
    const result = matchContinuous(order, state, book({ at, ...asks }), {});
    assert.deepEqual(result.fills, []);
    assert.equal(result.state, state);
  }
  assert.equal(matchContinuous(order, state, book({ at: "10:00:03", ...asks }), {}).fills.length, 1);
});

test("eating the asks takes at most 20% of each level, in lots", () => {
  const order = buy(338, 4_500);
  const result = matchContinuous(order, placed(order, "10:00:00"),
    book({ at: "10:00:03", last: 338, bids: [[337, 50_000]], asks: [[338, 10_000]] }), {});
  assert.deepEqual(result.fills, [{ qty: 2_000, priceCents: 338, how: "吃卖盘" }]);
  assert.equal(result.state.remaining, 2_500);
  assert.equal(result.state.filled, 2_000);
  assert.equal(result.queue, null);
  // levels of 1,499 shares give 200 (whole lots); asks above the price are not eaten
  const small = matchContinuous(buy(337, 4_500), placed(buy(337, 4_500), "10:00:00"),
    book({ at: "10:00:03", last: 337, bids: [[336, 50_000]], asks: [[336, 1_499], [337, 1_499], [338, 50_000]] }), {});
  assert.deepEqual(small.fills, [
    { qty: 200, priceCents: 336, how: "吃卖盘" },
    { qty: 200, priceCents: 337, how: "吃卖盘" },
  ]);
});

test("then the board seals: the rest queues behind the whole first sealed bid", () => {
  const order = buy(338, 4_500);
  const first = matchContinuous(order, placed(order, "10:00:00"),
    book({ at: "10:00:03", last: 338, bids: [[337, 50_000]], asks: [[338, 10_000]] }), {});
  const second = matchContinuous(order, first.state, sealed("10:00:06", 5_000_000, 10_100_000), {});
  assert.deepEqual(second.fills, []);
  assert.equal(second.queue.aheadShares, 5_000_000);
  assert.equal(second.queue.volumeShares, 10_100_000);
  assert.equal(second.queue.quotedMs, ms("10:00:06"));
  assert.equal(second.state.remaining, 2_500);
  assert.deepEqual(second.state.queue, second.queue);
});

test("a board sealed at first sight is not reached (秒封排不到)", () => {
  const order = buy(338, 4_500);
  let { state, queue } = matchContinuous(order, placed(order, "10:00:00"), sealed("10:00:03", 30_000_000, 10_000_000), {});
  assert.equal(queue.aheadShares, 30_000_000);
  for (let i = 1; i <= 10; i += 1) {
    const at = `10:00:${String(3 + 3 * i).padStart(2, "0")}`;
    const result = matchContinuous(order, state, sealed(at, 30_000_000, 10_000_000 + i * 1_000_000), {});
    assert.deepEqual(result.fills, []);
    state = result.state;
  }
  assert.equal(state.queue.aheadShares, 20_000_000);
  assert.equal(state.remaining, 4_500);
});

test("the queue's turn comes (排队排到)", () => {
  const order = buy(338, 2_500);
  const first = matchContinuous(order, queued(order, 1_000_000), sealed("10:00:03", 5_000_000, 10_800_000), {});
  assert.deepEqual(first.fills, []);
  assert.equal(first.queue.aheadShares, 200_000);
  const second = matchContinuous(order, first.state, sealed("10:00:06", 5_000_000, 11_300_000), {});
  assert.deepEqual(second.fills, [{ qty: 2_500, priceCents: 338, how: "排队排到" }]);
  assert.equal(second.state.remaining, 0);
  assert.equal(second.queue, null);
  // only what is past the queue is ours, in whole lots
  const part = matchContinuous(buy(338, 4_500), queued(buy(338, 4_500), 1_000_000), sealed("10:00:03", 5_000_000, 11_002_050), {});
  assert.deepEqual(part.fills, [{ qty: 2_000, priceCents: 338, how: "排队排到" }]);
  assert.equal(part.queue.aheadShares, 0);
  assert.equal(part.state.remaining, 2_500);
});

test("a smaller bid1 shrinks what is ahead", () => {
  const order = buy(338, 2_500);
  const result = matchContinuous(order, queued(order, 1_000_000), sealed("10:00:03", 600_000, 10_000_000), {});
  assert.deepEqual(result.fills, []);
  assert.equal(result.queue.aheadShares, 600_000);
});

test("the board opens: the rest fills at the limit (炸板时成交)", () => {
  const order = buy(338, 2_500);
  const result = matchContinuous(order, queued(order, 5_000_000),
    book({ at: "10:00:03", last: 338, volume: 10_000_000, bids: [[337, 10_000]], asks: [[338, 50_000]] }), {});
  assert.deepEqual(result.fills, [{ qty: 2_500, priceCents: 338, how: "炸板时成交" }]);
  assert.equal(result.state.remaining, 0);
  assert.equal(result.queue, null);
});

test("opened and resealed between looks", () => {
  const order = buy(338, 2_500);
  const reached = matchContinuous(order, queued(order, 100_000), sealed("10:00:03", 5_000_000, 10_400_000), {});
  assert.deepEqual(reached.fills, [{ qty: 2_500, priceCents: 338, how: "排队排到" }]);
  const broke = matchContinuous(order, queued(order, 10_000_000, { brokenCount: 1 }),
    sealed("10:00:03", 5_000_000, 10_100_000), { brokenCount: 2 });
  assert.deepEqual(broke.fills, [{ qty: 2_500, priceCents: 338, how: "炸板时成交" }]);
  // the same count, or no count from the pool, is not a break
  const same = matchContinuous(order, queued(order, 10_000_000, { brokenCount: 1 }),
    sealed("10:00:03", 5_000_000, 10_100_000), { brokenCount: 1 });
  assert.deepEqual(same.fills, []);
  assert.equal(same.queue.brokenCount, 1);
  const unknown = matchContinuous(order, queued(order, 10_000_000, { brokenCount: 1 }),
    sealed("10:00:03", 5_000_000, 10_100_000), { brokenCount: null });
  assert.deepEqual(unknown.fills, []);
  assert.equal(unknown.queue.brokenCount, 1);
});

test("低吸 fills when the last trades strictly below its price; equal is not (回落成交)", () => {
  const order = buy(650, 2_000);
  const equal = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 650, bids: [[650, 10_000]], asks: [[651, 10_000]] }), {});
  assert.deepEqual(equal.fills, []);
  assert.equal(equal.queue, null);
  const below = matchContinuous(order, equal.state,
    ofSecond({ at: "10:00:06", last: 649, bids: [[648, 10_000]], asks: [[651, 10_000]] }), {});
  assert.deepEqual(below.fills, [{ qty: 2_000, priceCents: 650, how: "回落成交" }]);
  assert.equal(below.state.remaining, 0);
});

test("an immediate sell is priced at max(cage low, limit down) and eats bids at 20% a level (吃买盘)", () => {
  const bids = [[700, 10_000], [699, 50_000]];
  const spec = sellOrder({ venue: "immediate" }, { book: ofSecond({ at: "10:00:00", last: 700, bids, asks: [[701, 10_000]] }) });
  assert.equal(spec.priceCents, 686);
  assert.equal(spec.venue, "continuous");
  assert.equal(spec.reprice, true);
  const order = { side: "sell", qty: 4_500, ...spec };
  const result = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 700, bids, asks: [[701, 10_000]] }), {});
  assert.deepEqual(result.fills, [
    { qty: 2_000, priceCents: 700, how: "吃买盘" },
    { qty: 2_500, priceCents: 699, how: "吃买盘" },
  ]);
  assert.equal(result.state.remaining, 0);
  // the cage never goes below the limit down
  assert.equal(sellOrder({ venue: "immediate" }, { book: ofSecond({ last: 601, bids: [[601, 10_000]] }) }).priceCents, 600);
});

test("what is left of it is repriced at the next look", () => {
  const bids = [[700, 10_000], [699, 50_000]];
  const order = { side: "sell", qty: 20_000, ...sellOrder({ venue: "immediate" }, { book: ofSecond({ last: 700, bids }) }) };
  const first = matchContinuous(order, placed(order, "10:00:00"), ofSecond({ at: "10:00:03", last: 700, bids }), {});
  assert.equal(first.state.remaining, 8_000); // the rest is not sold below the bids, it waits
  const next = matchContinuous(order, first.state,
    ofSecond({ at: "10:00:06", last: 650, bids: [[650, 1_000], [640, 1_000]], asks: [[651, 10_000]] }), {});
  assert.equal(next.state.priceCents, 637);
  assert.deepEqual(next.fills, [
    { qty: 200, priceCents: 650, how: "吃买盘" },
    { qty: 200, priceCents: 640, how: "吃买盘" },
  ]);
  assert.equal(next.state.remaining, 7_600);
});

test("a sealed limit down: the sell queues behind the whole ask; when it opens the rest goes at the limit down (开板时成交)", () => {
  const down = (at, askQty, volume) => ofSecond({ at, last: 600, volume, asks: [[600, askQty], [601, 10_000]] });
  const order = { side: "sell", qty: 4_500, ...sellOrder({ venue: "immediate" }, { book: down("10:00:00", 8_000_000, 10_000_000) }) };
  assert.equal(order.priceCents, 600);
  const first = matchContinuous(order, placed(order, "10:00:00"), down("10:00:03", 8_000_000, 10_000_000), {});
  assert.deepEqual(first.fills, []);
  assert.equal(first.queue.aheadShares, 8_000_000);
  const second = matchContinuous(order, first.state, down("10:00:06", 9_000_000, 11_000_000), {});
  assert.deepEqual(second.fills, []);
  assert.equal(second.queue.aheadShares, 7_000_000);
  const smaller = matchContinuous(order, second.state, down("10:00:09", 3_000_000, 11_000_000), {});
  assert.equal(smaller.queue.aheadShares, 3_000_000);
  const opened = matchContinuous(order, smaller.state,
    ofSecond({ at: "10:00:12", last: 601, volume: 11_500_000, bids: [[601, 20_000]], asks: [[602, 10_000]] }), {});
  assert.deepEqual(opened.fills, [{ qty: 4_500, priceCents: 600, how: "开板时成交" }]);
  assert.equal(opened.queue, null);
});

test("涨到就卖 eats bids at or above its line, else waits for a last strictly above (冲高成交)", () => {
  const spec = sellOrder({ venue: "take", lineCents: 700 }, { book: ofSecond({ last: 695, bids: [[695, 10_000]] }) });
  assert.deepEqual(spec, { priceCents: 700, venue: "continuous", releaseAt: null, until: null, checkAt: null, reprice: false, how: "涨到就卖" });
  const order = { side: "sell", qty: 3_000, ...spec };
  const first = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 700, bids: [[701, 5_000], [700, 5_000], [699, 50_000]], asks: [[702, 10_000]] }), {});
  assert.deepEqual(first.fills, [
    { qty: 1_000, priceCents: 701, how: "吃买盘" },
    { qty: 1_000, priceCents: 700, how: "吃买盘" },
  ]);
  assert.equal(first.state.remaining, 1_000);
  assert.equal(first.state.priceCents, 700);
  const below = matchContinuous(order, first.state,
    ofSecond({ at: "10:00:06", last: 698, bids: [[698, 50_000]], asks: [[699, 10_000]] }), {});
  assert.deepEqual(below.fills, []);
  const above = matchContinuous(order, below.state,
    ofSecond({ at: "10:00:09", last: 701, bids: [[699, 50_000]], asks: [[702, 10_000]] }), {});
  assert.deepEqual(above.fills, [{ qty: 1_000, priceCents: 700, how: "冲高成交" }]);
  assert.equal(above.state.remaining, 0);
});

test("an all-zero book matches nothing", () => {
  const order = buy(338, 4_500);
  const zero = book({ at: "15:00:10", last: 338, volume: 20_000_000 });
  for (const state of [placed(order, "10:00:00"), queued(order, 0, { volumeShares: 1_000 })]) {
    const result = matchContinuous(order, state, zero, { brokenCount: 5 });
    assert.deepEqual(result.fills, []);
    assert.equal(result.state, state);
  }
  const sell = { side: "sell", qty: 4_500, priceCents: 686, reprice: true };
  const result = matchContinuous(sell, placed(sell, "10:00:00"), book({ at: "15:00:10", last: 0 }), {});
  assert.deepEqual(result.fills, []);
});

test("buyOrder prices each method", () => {
  const at0915 = book({ at: "09:15:03" });
  assert.deepEqual(buyOrder({ method: "排板", params: {} }, { book: at0915 }), {
    priceCents: 338, venue: "auction", releaseAt: null, until: "14:50:00", checkAt: "09:19:45", reprice: false,
  });
  const auctionAt = (price) => readAuction(book({ at: "09:20:00", bids: [[price, 100_000], [0, 5_000]], asks: [[price, 100_000], [0, 0]] }));
  const bid330 = buyOrder({ method: "竞价买", params: {} }, { book: at0915, auction: auctionAt(330) });
  assert.equal(bid330.priceCents, 336);
  assert.equal(bid330.venue, "auction");
  assert.equal(buyOrder({ method: "竞价买" }, { book: at0915, auction: auctionAt(333) }).priceCents, 338);
  assert.equal(buyOrder({ method: "竞价买", params: { markupPct: 1 } }, { book: at0915, auction: auctionAt(330) }).priceCents, 333);
  const openAt = (open) => readOpen(book({ at: "09:25:03", open, last: open, bids: [[open, 10_000]], asks: [[open + 1, 10_000]] }));
  assert.deepEqual(buyOrder({ method: "开盘买", params: {} }, { book: at0915, open: openAt(330) }), {
    priceCents: 333, venue: "held", releaseAt: "09:30:00", until: "09:35:00", checkAt: null, reprice: false,
  });
  assert.equal(buyOrder({ method: "开盘买" }, { book: at0915, open: openAt(336) }).priceCents, 338);
  assert.deepEqual(buyOrder({ method: "打板", params: { windowEnd: "11:00:00" } }, { book: at0915 }), {
    priceCents: 338, venue: "continuous", releaseAt: null, until: "11:00:00", checkAt: null, reprice: false,
  });
  assert.equal(buyOrder({ method: "打板" }, { book: at0915 }).until, "14:50:00");
  assert.equal(buyOrder({ method: "低吸", params: { priceCents: 300 } }, { book: at0915 }).priceCents, 300);
  assert.equal(buyOrder({ method: "低吸", params: { prevPct: -3 } }, { book: at0915 }).priceCents, 298); // 297.79
  assert.equal(buyOrder({ method: "低吸", params: { prevPct: -3, windowEnd: "10:30:00" } }, { book: at0915 }).until, "10:30:00");
  // not priceable yet
  assert.equal(buyOrder({ method: "竞价买" }, { book: at0915, auction: null }), null);
  assert.equal(buyOrder({ method: "开盘买" }, { book: at0915, open: null }), null);
  assert.throws(() => buyOrder({ method: "瞎买" }, { book: at0915 }), TypeError);
});

test("sellOrder: an auction sell at the limit down, a held one repriced at release", () => {
  const b = ofSecond({ last: 700, bids: [[700, 10_000]] });
  const auction = sellOrder({ venue: "auction" }, { book: b });
  assert.equal(auction.priceCents, 600);
  assert.equal(auction.venue, "auction");
  assert.equal(auction.reprice, false);
  const held = sellOrder({ venue: "held" }, { book: b });
  assert.equal(held.priceCents, 686);
  assert.equal(held.venue, "held");
  assert.equal(held.releaseAt, "09:30:00");
  assert.equal(held.reprice, true);
  assert.equal(sellOrder({ venue: "held", releaseAt: "13:00:00" }, { book: b }).releaseAt, "13:00:00");
});

test("打板 at the limit with ask1 at 338 and the last at 337 eats 20% and leaves the rest waiting", () => {
  const order = buy(338, 4_500);
  const result = matchContinuous(order, placed(order, "10:00:00"),
    book({ at: "10:00:03", last: 337, bids: [[337, 50_000]], asks: [[338, 10_000]] }), {});
  assert.deepEqual(result.fills, [{ qty: 2_000, priceCents: 338, how: "吃卖盘" }]);
  assert.equal(result.state.remaining, 2_500);
  assert.equal(result.queue, null);
});

test("低吸 above the market eats only 20% a level, no pull-back fill", () => {
  const order = buy(650, 20_000);
  const result = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 640, bids: [[640, 10_000]], asks: [[641, 10_000], [642, 10_000]] }), {});
  assert.deepEqual(result.fills, [
    { qty: 2_000, priceCents: 641, how: "吃卖盘" },
    { qty: 2_000, priceCents: 642, how: "吃卖盘" },
  ]);
  assert.equal(result.state.remaining, 16_000);
});

test("涨到就卖 below the market eats only 20% a level, no spike fill", () => {
  const order = { side: "sell", qty: 20_000, ...sellOrder({ venue: "take", lineCents: 700 }, { book: ofSecond({ last: 700, bids: [[700, 10_000]] }) }) };
  const result = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 706, bids: [[705, 10_000]], asks: [[706, 10_000]] }), {});
  assert.deepEqual(result.fills, [{ qty: 2_000, priceCents: 705, how: "吃买盘" }]);
  assert.equal(result.state.remaining, 18_000);
});

test("an auction sell carried into continuous trading never fills all at the limit down", () => {
  const order = { side: "sell", qty: 20_000, ...sellOrder({ venue: "auction" }, { book: ofSecond({ last: 650 }) }) };
  assert.equal(order.priceCents, 600);
  const result = matchContinuous(order, placed(order, "10:00:00"),
    ofSecond({ at: "10:00:03", last: 655, bids: [[650, 10_000]], asks: [[656, 10_000]] }), {});
  assert.deepEqual(result.fills, [{ qty: 2_000, priceCents: 650, how: "吃买盘" }]);
  assert.equal(result.state.remaining, 18_000);
});

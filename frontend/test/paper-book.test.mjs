import test from "node:test";
import assert from "node:assert/strict";
import { parseTencentBooks } from "../market-provider.mjs";
import {
  isEmptyBook,
  readContinuous,
  readAuction,
  readOpen,
  seedDayState,
  nextDayState,
  holds,
} from "../paper-book.mjs";
import { book, instant, look, quoteLine, sample } from "./fixtures/paper-books.mjs";

const KAISA = "sz000796";
const SHOUKAI = "sh600376";
const recorded = (hhmmss, symbol) => parseTencentBooks(sample(hhmmss), [KAISA, SHOUKAI]).find((b) => b.symbol === symbol);

// 凯撒旅业's prices: previous close 307, limit up 338, limit down 276.
const sealedAt = (at, bidQty = 5_000_000) => book({ at, last: 338, bids: [[338, bidQty], [337, 10_000]] });
const openAt = (at) => book({ at, last: 337, bids: [[337, 10_000]], asks: [[338, 20_000]] });
const ms = (at) => instant(at).getTime();

test("a sealed board: no asks and bid1 at the limit", () => {
  const kaisa = readContinuous(recorded("145635", KAISA));
  assert.equal(kaisa.sealed, true);
  assert.equal(kaisa.sealQty, 32_369_600);
  assert.equal(kaisa.touching, false);
  assert.equal(kaisa.ask1, null);
  assert.deepEqual(kaisa.bid1, { price: 338, qty: 32_369_600 });
  const shoukai = readContinuous(recorded("145635", SHOUKAI));
  assert.equal(shoukai.sealed, false);
  assert.equal(shoukai.sealQty, 0);
  assert.equal(shoukai.touching, false);
});

test("touching: the last or ask1 at the limit, not sealed", () => {
  const byAsk = readContinuous(book({ last: 337, bids: [[337, 1_000]], asks: [[338, 2_000]] }));
  assert.equal(byAsk.touching, true);
  assert.equal(byAsk.sealed, false);
  const byLast = readContinuous(book({ last: 338, bids: [[337, 1_000]], asks: [[338, 2_000]], limitUp: 339 }));
  assert.equal(byLast.touching, false); // 338 is not the limit when the quote says 339
  const lastAtLimit = readContinuous(book({ last: 338, bids: [[337, 1_000]], asks: [[338, 2_000], [339, 0]] }));
  assert.equal(lastAtLimit.touching, true);
  const belowLimit = readContinuous(book({ last: 330, bids: [[329, 1_000]], asks: [[330, 2_000]] }));
  assert.equal(belowLimit.touching, false);
  // bid1 at the limit with an ask left is touching, not sealed.
  const notYet = readContinuous(book({ last: 338, bids: [[338, 1_000_000]], asks: [[338, 100]] }));
  assert.equal(notYet.sealed, false);
  assert.equal(notYet.touching, true);
});

test("sealed limit down: no bids and ask1 at the limit down", () => {
  const down = readContinuous(book({ last: 276, asks: [[276, 9_000_000], [277, 1_000]] }));
  assert.equal(down.sealedDown, true);
  assert.equal(down.downQty, 9_000_000);
  assert.equal(down.sealed, false);
  assert.equal(down.bid1, null);
  const notSealed = readContinuous(book({ last: 276, bids: [[276, 100]], asks: [[276, 9_000_000]] }));
  assert.equal(notSealed.sealedDown, false);
  assert.equal(notSealed.downQty, 0);
});

test("an all-zero book reads as nothing, not as a seal or a break", () => {
  const zero = recorded("145708", KAISA);
  assert.equal(isEmptyBook(zero), true);
  assert.equal(readContinuous(zero), null);
  assert.equal(readAuction(zero), null);
  // 首开股份 at the same look already shows its auction (M1): not empty.
  assert.equal(isEmptyBook(recorded("145708", SHOUKAI)), false);
  assert.equal(isEmptyBook(recorded("150004", KAISA)), true);
  assert.equal(isEmptyBook(recorded("150004", SHOUKAI)), true);
  const state = nextDayState(undefined, sealedAt("10:00:00"), { at: instant("10:00:00") });
  assert.equal(state.sealedNow, true);
  const after = nextDayState(state, book({ at: "10:00:03", last: 338 }), { at: instant("10:00:03") });
  assert.deepEqual(after, state);
});

test("the auction from the 12-18 record", () => {
  const kaisa = readAuction(recorded("145719", KAISA));
  const { changePct, ...rest } = kaisa;
  assert.deepEqual(rest, {
    price: 338,
    matched: 110_200,
    unmatchedBuy: 27_527_000,
    unmatchedSell: 0,
    atLimitUp: true,
    atLimitDown: false,
    amountCents: 37_247_600,
    sealCents: 9_304_126_000,
  });
  assert.equal(changePct.toFixed(2), "10.10");
  const shoukai = readAuction(recorded("145836", SHOUKAI));
  assert.equal(shoukai.price, 367);
  assert.equal(shoukai.matched, 3_829_500);
  assert.equal(shoukai.unmatchedBuy, 0);
  assert.equal(shoukai.unmatchedSell, 39_100);
  assert.equal(shoukai.atLimitUp, false);
  assert.equal(shoukai.sealCents, 0);
  // 首开股份 five seconds into the close auction (M1).
  const early = readAuction(recorded("145708", SHOUKAI));
  assert.equal(early.price, 366);
  assert.equal(early.matched, 302_100);
  assert.equal(early.unmatchedBuy, 328_900);
});

test("the same 14:57:18 look read as continuous would look like a broken board", () => {
  const asContinuous = readContinuous(recorded("145719", KAISA));
  assert.equal(asContinuous.sealed, false);
});

test("the open's first look gives the open, the auction volume and a 一字 seal", () => {
  const first = book({ at: "09:25:03", last: 338, open: 338, volume: 3_000_000, bids: [[338, 15_000_000]] });
  assert.deepEqual(readOpen(first), {
    open: 338,
    volume: 3_000_000,
    oneWord: true,
    oneWordDown: false,
    sealQty: 15_000_000,
    downQty: 0,
  });
  const notOneWord = readOpen(book({ at: "09:25:03", last: 330, open: 330, volume: 3_000_000, bids: [[330, 1_000]], asks: [[331, 1_000]] }));
  assert.equal(notOneWord.oneWord, false);
  assert.equal(notOneWord.sealQty, 0);
  const down = readOpen(book({ at: "09:25:03", last: 276, open: 276, volume: 1_000_000, asks: [[276, 4_000_000]] }));
  assert.equal(down.oneWordDown, true);
  assert.equal(down.downQty, 4_000_000);
  assert.equal(readOpen(book({ at: "09:25:03", last: null, open: null, volume: 0 })), null);
});

test("day state: sealed, broken at the look it opened, resealed clears brokeAt, breaks counts", () => {
  let state = nextDayState(undefined, sealedAt("10:00:00"), { at: instant("10:00:00") });
  assert.deepEqual(state, {
    sealedOnce: true, sealedNow: true, touchedOnce: true, brokeAt: null, breaks: 0, sealedDownNow: false,
  });
  state = nextDayState(state, openAt("10:01:03"), { at: instant("10:01:03") });
  assert.equal(state.sealedNow, false);
  assert.equal(state.brokeAt, ms("10:01:03"));
  assert.equal(state.breaks, 1);
  const stillOpen = nextDayState(state, openAt("10:01:30"), { at: instant("10:01:30") });
  assert.equal(stillOpen.brokeAt, ms("10:01:03"));
  assert.equal(stillOpen.breaks, 1);
  state = nextDayState(stillOpen, sealedAt("10:02:00"), { at: instant("10:02:00") });
  assert.equal(state.brokeAt, null);
  assert.equal(state.sealedOnce, true);
  assert.equal(state.sealedNow, true);
  state = nextDayState(state, openAt("10:05:00"), { at: instant("10:05:00") });
  assert.equal(state.breaks, 2);
  const never = nextDayState(undefined, book({ last: 320, bids: [[319, 100]], asks: [[320, 100]] }), { at: instant("10:00:00") });
  assert.deepEqual(never, {
    sealedOnce: false, sealedNow: false, touchedOnce: false, brokeAt: null, breaks: 0, sealedDownNow: false,
  });
  const down = nextDayState(undefined, book({ last: 276, asks: [[276, 1_000_000]] }), { at: instant("10:00:00") });
  assert.equal(down.sealedDownNow, true);
});

test("seeded late: the pool or a high at the limit count as sealed once", () => {
  const unsealed = { at: "10:40:00", last: 330, bids: [[330, 1_000]], asks: [[331, 1_000]] };
  const byHigh = seedDayState(book({ ...unsealed, high: 338 }), null);
  assert.equal(byHigh.sealedOnce, true);
  assert.equal(byHigh.sealedNow, false);
  assert.equal(byHigh.breaks, 1);
  assert.equal(byHigh.brokeAt, ms("10:40:00"));
  const byCount = seedDayState(book({ ...unsealed, high: 335 }), { brokenCount: 2 });
  assert.equal(byCount.sealedOnce, true);
  assert.equal(byCount.breaks, 2);
  const byPool = seedDayState(book({ ...unsealed, high: 335 }), { inUpPool: true });
  assert.equal(byPool.sealedOnce, true);
  const none = seedDayState(book({ ...unsealed, high: 335 }), {});
  assert.equal(none.sealedOnce, false);
  assert.equal(none.breaks, 0);
  assert.equal(none.brokeAt, null);
  const sealedNow = seedDayState(sealedAt("10:40:00"), { inUpPool: true, brokenCount: 0 });
  assert.equal(sealedNow.sealedNow, true);
  assert.equal(sealedNow.breaks, 0);
  assert.equal(sealedNow.brokeAt, null);
  // A seeded state goes on with the next look without counting the same break twice.
  const seeded = seedDayState(book({ ...unsealed, high: 338 }), null);
  assert.deepEqual(nextDayState(seeded, book({ ...unsealed, high: 338 }), { at: instant("10:40:00") }), seeded);
});

test("conditions: the auction price in the auction, the open after 09:25, the continuous ones only in continuous trading", () => {
  const auctionAt = (price, extra = {}) => ({
    phase: "open-auction-locked",
    auction: readAuction(book({ at: "09:21:00", last: null, open: null, volume: 0, bids: [[price, 100_000]], asks: [[price, 100_000]], ...extra })),
  });
  assert.equal(holds({ kind: "openChange", min: -2 }, auctionAt(301)), true);
  assert.equal(holds({ kind: "openChange", min: -2 }, auctionAt(300)), false);
  assert.equal(holds({ kind: "openChange", min: -2, max: 3 }, auctionAt(317)), false);
  assert.equal(holds({ kind: "oneWord", is: false }, auctionAt(338)), false);
  assert.equal(holds({ kind: "oneWord", is: true }, auctionAt(338)), true);
  const kaisa = { phase: "open-auction-locked", auction: readAuction(recorded("145719", KAISA)) };
  assert.equal(holds({ kind: "auctionSeal", minWan: 10000 }, kaisa), false);
  assert.equal(holds({ kind: "auctionSeal", minWan: 9000 }, kaisa), true);
  assert.equal(holds({ kind: "auctionAmount", minWan: 37 }, kaisa), true);
  assert.equal(holds({ kind: "auctionAmount", minWan: 38 }, kaisa), false);
  assert.equal(holds({ kind: "sealedNow" }, kaisa), null);
  assert.equal(holds({ kind: "openChange", min: -2 }, { phase: "open-auction", auction: null }), null);
  assert.equal(holds({ kind: "openChange", min: -2 }, { phase: "pre", auction: readAuction(sealedAt("09:10:00")) }), null);

  const open = readOpen(book({ at: "09:25:03", last: 338, open: 338, volume: 3_000_000, bids: [[338, 15_000_000]] }));
  const afterOpen = { phase: "continuous", open, book: sealedAt("09:31:00"), state: undefined };
  assert.equal(holds({ kind: "openChange", min: 10 }, afterOpen), true);
  assert.equal(holds({ kind: "oneWord", is: true }, afterOpen), true);
  assert.equal(holds({ kind: "auctionAmount", minWan: 1014 }, afterOpen), true); // 3,000,000 x 3.38 = 1,014万
  assert.equal(holds({ kind: "auctionSeal", minWan: 5070 }, afterOpen), true); // 15,000,000 x 3.38 = 5,070万
  assert.equal(holds({ kind: "openChange", min: 10 }, { phase: "no-orders", open: null }), null);

  const continuous = (last, state) => ({
    phase: "continuous",
    book: book({ last, bids: [[last - 1, 1_000]], asks: [[last, 1_000]] }),
    state,
  });
  assert.equal(holds({ kind: "changeNow", min: 5 }, continuous(322)), false);
  assert.equal(holds({ kind: "changeNow", min: 4.8 }, continuous(322)), true);
  assert.equal(holds({ kind: "changeNow", max: -1 }, continuous(300)), true);
  assert.equal(holds({ kind: "brokeToday" }, continuous(322, undefined)), null);
  assert.equal(holds({ kind: "brokeToday" }, continuous(322, { breaks: 1, sealedOnce: true })), true);
  assert.equal(holds({ kind: "brokeToday" }, continuous(322, { breaks: 0, sealedOnce: false })), false);
  assert.equal(holds({ kind: "sealedNow" }, { phase: "continuous", book: sealedAt("10:00:00") }), true);
  assert.equal(holds({ kind: "sealedNow" }, continuous(322)), false);
  assert.equal(holds({ kind: "sealedNow" }, { phase: "continuous", book: recorded("145708", KAISA) }), null);
  assert.equal(holds({ kind: "changeNow", min: 5 }, { ...continuous(322), phase: "close-auction" }), null);
  assert.throws(() => holds({ kind: "nope" }, continuous(322)), TypeError);
});

test("the fixtures: quoteLine reads back as the same book, and look keys books by symbol", () => {
  const auction = book({ symbol: SHOUKAI, name: "首开股份", at: "2026-12-18 14:57:18", prev: 349, last: 368, bids: [[366, 302_100], [0, 328_900]], asks: [[366, 302_100]] });
  const noOpen = book({ at: "09:15:00", last: null, open: null, volume: 0 });
  for (const b of [auction, noOpen, sealedAt("10:00:00")]) {
    assert.deepEqual(parseTencentBooks(quoteLine(b), [b.symbol])[0], b);
  }
  assert.equal(quoteLine(auction).slice(quoteLine(auction).indexOf('"') + 1, -2).split("~").length, 88);
  const one = look("09:30:00", [auction, noOpen], { stale: true });
  assert.equal(one.stale, true);
  assert.equal(one.at.getTime(), instant("2026-12-21 09:30:00").getTime());
  assert.equal(one.books.get(SHOUKAI), auction);
});

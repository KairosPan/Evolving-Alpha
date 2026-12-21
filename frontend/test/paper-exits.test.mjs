import test from "node:test";
import assert from "node:assert/strict";
import {
  SELL_KINDS, FALLBACK_RULES, checkRules, lineOf, openingVenue, exitFor, closeDecisions,
} from "../paper-exits.mjs";
import { readAuction } from "../paper-book.mjs";
import { phaseAt } from "../exchange-rules.mjs";
import { spentKey } from "../paper-ledger.mjs";
import { book, instant } from "./fixtures/paper-books.mjs";

// 4,500 shares bought 12-21 at a cost of 3,038,289 cents with the fees.
// Previous close 6.75: limit up 7.43, limit down 6.08.
const DATE = "2026-12-22";
const COST = 3_038_289;
const QTY = 4_500;
const holding = (list, { bought = "2026-12-21", qty = QTY } = {}) => ({
  symbol: "sz000796", name: "凯撒旅业", qty, costCents: COST, openedOn: bought,
  lots: [{ date: bought, qty }], rules: list === null ? null : { list, from: null, at: "2026-12-21T15:05:00+08:00" },
});
const at = (clock, date = DATE) => `${date} ${clock}`;
const quote = (clock, opts = {}, date = DATE) => book({ at: at(clock, date), prev: 675, ...opts });
// The DayState a look would have; brokeAt in epoch ms.
const blank = { sealedOnce: false, sealedNow: false, touchedOnce: false, brokeAt: null, breaks: 0, sealedDownNow: false };
const ctxAt = (clock, { date = DATE, b = quote(clock, {}, date), state = blank, auction = null, spent = new Set() } = {}) => ({
  date, clock, phase: phaseAt(instant(at(clock, date))), book: b, state, auction, spent,
});
const sealedBook = (clock) => quote(clock, { last: 743, bids: [[743, 500_000]], asks: [] });

test("SELL_KINDS and FALLBACK_RULES are the design's", () => {
  assert.deepEqual(SELL_KINDS, ["open", "auction", "at", "break", "stop", "take", "noSeal", "days"]);
  assert.deepEqual(FALLBACK_RULES, [{ kind: "stop", pct: 10 }, { kind: "days", n: 5 }]);
  assert.ok(Object.isFrozen(SELL_KINDS) && Object.isFrozen(FALLBACK_RULES) && Object.isFrozen(FALLBACK_RULES[0]));
});

test("nothing fires for shares bought today", () => {
  const h = holding([{ kind: "stop", pct: 5 }, { kind: "open" }, { kind: "days", n: 0 }], { bought: DATE });
  assert.equal(exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 600 }) })), null);
  assert.equal(exitFor(h, ctxAt("09:15:00")), null);
});

test("开盘卖 goes into the auction from 09:15; missed, it goes held or at once", () => {
  const h = holding([{ kind: "open" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(h, ctxAt("09:14:57")), null);
  assert.equal(exitFor(h, ctxAt("09:15:00")).venue, "auction");
  assert.equal(exitFor(h, ctxAt("09:26:00")).venue, "held");
  const late = exitFor(h, ctxAt("09:40:00"));
  assert.equal(late.kind, "open");
  assert.equal(late.venue, "immediate");
});

test("openingVenue: auction before 09:25, held before 09:30, then at once", () => {
  assert.equal(openingVenue("09:15:00"), "auction");
  assert.equal(openingVenue("09:24:59"), "auction");
  assert.equal(openingVenue("09:25:00"), "held");
  assert.equal(openingVenue("09:29:59"), "held");
  assert.equal(openingVenue("09:30:00"), "immediate");
});

test("竞价卖 fires on the first look from 09:20:00 to 09:24:50 whose conditions hold", () => {
  const h = holding([
    { kind: "auction", when: [{ kind: "openChange", max: -3 }] },
    { kind: "stop", pct: 5 }, { kind: "days", n: 3 },
  ]);
  // The auction at 6.50: -3.7% from 6.75.
  const auctionAt = (clock) => {
    const b = quote(clock, { last: 675, bids: [[650, 20_000], [0, 3_000]], asks: [[650, 20_000]] });
    return ctxAt(clock, { b, auction: readAuction(b) });
  };
  assert.equal(exitFor(h, auctionAt("09:19:57")), null);
  const fired = exitFor(h, auctionAt("09:20:00"));
  assert.equal(fired.kind, "auction");
  assert.equal(fired.venue, "auction");
  assert.equal(exitFor(h, auctionAt("09:24:50")).venue, "auction");
  assert.equal(exitFor(h, auctionAt("09:24:51")), null);
  // Conditions not holding: nothing.
  const up = quote("09:21:00", { last: 675, bids: [[680, 20_000]], asks: [[680, 20_000]] });
  assert.equal(exitFor(h, ctxAt("09:21:00", { b: up, auction: readAuction(up) })), null);
  // A condition that cannot be told (no auction price) does not fire it.
  assert.equal(exitFor(h, ctxAt("09:21:00", { auction: null })), null);
});

test("到点卖 fires at its time; with 只在没封板时卖 a sealed board spends it for the day", () => {
  const h = holding([
    { kind: "stop", pct: 5 }, { kind: "at", time: "10:30", onlyUnsealed: true }, { kind: "days", n: 3 },
  ]);
  assert.equal(exitFor(h, ctxAt("10:29:59")), null);
  const open = exitFor(h, ctxAt("10:30:00"));
  assert.equal(open.kind, "at");
  assert.equal(open.venue, "immediate");
  assert.equal(open.rule, 1);
  const sealedState = { ...blank, sealedOnce: true, sealedNow: true, touchedOnce: true };
  const spent = exitFor(h, ctxAt("10:30:00", { b: sealedBook("10:30:00"), state: sealedState }));
  assert.equal(spent.spend, true);
  assert.equal(spent.kind, "at");
  assert.equal(spent.rule, 1);
  assert.equal(spent.venue, undefined);
  assert.equal(spent.time, "10:30:00");
  assert.equal(open.time, "10:30:00");
  const spentSet = new Set([spentKey(DATE, "sz000796", "10:30:00")]);
  assert.equal(exitFor(h, ctxAt("10:31:00", { spent: spentSet })), null);
  // Spent on another day does not count today.
  assert.equal(exitFor(h, ctxAt("10:31:00", { spent: new Set([spentKey("2026-12-21", "sz000796", "10:30:00")]) })).kind, "at");
  // Another 到点卖 on the same holding is not spent with it.
  const two = holding([
    { kind: "stop", pct: 5 }, { kind: "at", time: "10:30", onlyUnsealed: true }, { kind: "at", time: "10:31" },
    { kind: "days", n: 3 },
  ]);
  const second = exitFor(two, ctxAt("10:31:00", { spent: spentSet }));
  assert.equal(second.rule, 2);
  assert.equal(second.time, "10:31:00");
  // Without 只在没封板时卖 a sealed board is sold all the same.
  const plain = holding([{ kind: "at", time: "10:30" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(plain, ctxAt("10:30:00", { b: sealedBook("10:30:00"), state: sealedState })).venue, "immediate");
});

test("a spent 到点卖 is known by its time: a list replaced the same day keeps it spent and loses no other rule", () => {
  const spent = new Set([spentKey(DATE, "sz000796", "10:30:00")]); // spent while it sat at index 1
  const low = quote("10:31:00", { last: 600 });
  // The new list puts a 跌到就卖 at index 1: it still fires.
  const replaced = holding([{ kind: "take", pct: 10 }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const fired = exitFor(replaced, ctxAt("10:31:00", { b: low, spent }));
  assert.equal(fired.kind, "stop");
  assert.equal(fired.rule, 1);
  // The same 到点卖 moved to index 0 stays spent.
  const moved = holding([{ kind: "at", time: "10:30", onlyUnsealed: true }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(moved, ctxAt("10:31:00", { spent })), null);
});

test("到点卖 09:30 is decided from 09:25 and goes held", () => {
  const h = holding([{ kind: "at", time: "09:30" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(h, ctxAt("09:24:57")), null);
  const fired = exitFor(h, ctxAt("09:25:00"));
  assert.equal(fired.kind, "at");
  assert.equal(fired.venue, "held");
  assert.equal(exitFor(h, ctxAt("09:31:00")).venue, "immediate");
  // 只在没封板时卖 on a sealed post-auction book (no asks, bid1 at the limit up): spent.
  const unsealed = holding([{ kind: "at", time: "09:30", onlyUnsealed: true }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const oneWord = quote("09:26:00", { last: 743, open: 743, bids: [[743, 800_000]], asks: [] });
  const spent = exitFor(unsealed, ctxAt("09:26:00", { b: oneWord }));
  assert.equal(spent.spend, true);
  assert.equal(spent.time, "09:30:00");
  assert.equal(exitFor(unsealed, ctxAt("09:26:00")).venue, "held");
});

test("sealed now falls back to the day state when the book reads nothing", () => {
  const h = holding([{ kind: "at", time: "10:30", onlyUnsealed: true }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const empty = quote("10:30:00", { last: 743 }); // ten zero levels
  const sealedState = { ...blank, sealedOnce: true, sealedNow: true, touchedOnce: true };
  assert.equal(exitFor(h, ctxAt("10:30:00", { b: empty, state: sealedState })).spend, true);
  assert.equal(exitFor(h, ctxAt("10:30:00", { b: empty })).venue, "immediate");
});

test("炸板卖 after the wait without a reseal", () => {
  const h = holding([{ kind: "break", waitMin: 3 }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const brokeAt = instant(at("10:00:00")).getTime();
  const broken = { ...blank, sealedOnce: true, touchedOnce: true, brokeAt, breaks: 1 };
  const open = (clock) => quote(clock, { last: 735, bids: [[735, 10_000]], asks: [[736, 10_000]] });
  assert.equal(exitFor(h, ctxAt("10:02:59", { b: open("10:02:59"), state: broken })), null);
  const fired = exitFor(h, ctxAt("10:03:00", { b: open("10:03:00"), state: broken }));
  assert.equal(fired.kind, "break");
  assert.equal(fired.venue, "immediate");
  // Sealed again at 10:01: brokeAt is cleared.
  const resealed = { ...blank, sealedOnce: true, sealedNow: true, touchedOnce: true, brokeAt: null, breaks: 1 };
  assert.equal(exitFor(h, ctxAt("10:03:00", { b: sealedBook("10:03:00"), state: resealed })), null);
  // Never sealed: nothing.
  assert.equal(exitFor(h, ctxAt("10:03:00", { b: open("10:03:00") })), null);
  // waitMin defaults to 0.
  const now = holding([{ kind: "break" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(now, ctxAt("10:00:00", { b: open("10:00:00"), state: broken })).kind, "break");
});

test("lineOf: a price as given, a percent of the cost with the fees per share, half up to the cent", () => {
  assert.equal(lineOf({ kind: "stop", pct: 5 }, COST, QTY), 641);
  assert.equal(lineOf({ kind: "take", pct: 10 }, COST, QTY), 743);
  assert.equal(lineOf({ kind: "stop", pct: 10 }, COST, QTY), 608);
  assert.equal(lineOf({ kind: "stop", priceCents: 620 }, COST, QTY), 620);
  // 1,000 / 3 = 333.33 → 333; 1,000 × 1.05 / 2 = 525 exactly; 1,001 / 2 = 500.5 → 501.
  assert.equal(lineOf({ kind: "take", pct: 0.5 }, 1_000, 3), 335);
  assert.equal(lineOf({ kind: "stop", pct: 50 }, 2_002, 2), 501);
});

test("跌到就卖 at or below the line, from the cost with the fees", () => {
  const h = holding([{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const fired = exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 641 }) }));
  assert.equal(fired.kind, "stop");
  assert.equal(fired.venue, "immediate");
  assert.equal(fired.lineCents, 641);
  assert.equal(exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 642 }) })), null);
  const priced = holding([{ kind: "stop", priceCents: 620 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(priced, ctxAt("10:00:00", { b: quote("10:00:00", { last: 619 }) })).lineCents, 620);
});

test("涨到就卖 at or above the line, priced at the line", () => {
  const h = holding([{ kind: "take", pct: 10 }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 742 }) })), null);
  const fired = exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 743 }) }));
  assert.equal(fired.kind, "take");
  assert.equal(fired.venue, "take");
  assert.equal(fired.lineCents, 743);
});

test("最多拿几天 on day N at 14:50, or at the first look after", () => {
  const h = holding([{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }], { bought: "2026-12-14" });
  const on = (clock, date) => exitFor(h, ctxAt(clock, { date }));
  assert.equal(on("14:49:59", "2026-12-17"), null);
  const fired = on("14:50:00", "2026-12-17");
  assert.equal(fired.kind, "days");
  assert.equal(fired.venue, "immediate");
  assert.equal(on("09:31:00", "2026-12-18").kind, "days");
  assert.equal(on("14:55:00", "2026-12-16"), null);
  // Not in the opening auction, and not from 14:57.
  assert.equal(on("09:20:00", "2026-12-18"), null);
  assert.equal(on("14:57:00", "2026-12-17"), null);
  // With no openedOn the first lot's date is the buying day.
  const lotOnly = { ...h, openedOn: undefined };
  assert.equal(exitFor(lotOnly, ctxAt("14:50:00", { date: "2026-12-17" })).kind, "days");
  assert.equal(exitFor(lotOnly, ctxAt("14:49:59", { date: "2026-12-17" })), null);
  // The calendar comes from ctx when given.
  const days = { ...ctxAt("10:00:00", { date: "2026-12-16" }), tradingDaysBetween: () => 4 };
  assert.equal(exitFor(h, days).kind, "days");
});

test("the first rule that holds wins, in the order written", () => {
  const b = quote("10:00:00", { last: 600 });
  const stopFirst = holding([{ kind: "stop", pct: 5 }, { kind: "at", time: "09:45" }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(stopFirst, ctxAt("10:00:00", { b })).kind, "stop");
  const atFirst = holding([{ kind: "at", time: "09:45" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  assert.equal(exitFor(atFirst, ctxAt("10:00:00", { b })).kind, "at");
  // A rule that does not hold is passed over.
  const takeFirst = holding([{ kind: "take", pct: 10 }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]);
  const fired = exitFor(takeFirst, ctxAt("10:00:00", { b }));
  assert.equal(fired.kind, "stop");
  assert.equal(fired.rule, 1);
  assert.equal(fired.fallback, false);
});

test("no registered rules: the fallback, flagged", () => {
  const h = holding(null);
  assert.equal(exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 609 }) })), null);
  const fired = exitFor(h, ctxAt("10:00:00", { b: quote("10:00:00", { last: 608 }) }));
  assert.equal(fired.kind, "stop");
  assert.equal(fired.lineCents, 608);
  assert.equal(fired.fallback, true);
  // At most 5 days: 12-21 + 5 trading days = 12-28.
  const old = holding(null, { bought: "2026-12-21" });
  assert.equal(exitFor(old, ctxAt("14:50:00", { date: "2026-12-25" })), null);
  assert.equal(exitFor(old, ctxAt("14:50:00", { date: "2026-12-28" })).fallback, true);
  // An empty registered list is the fallback too.
  assert.equal(exitFor(holding([]), ctxAt("10:00:00", { b: quote("10:00:00", { last: 608 }) })).fallback, true);
});

test("in the opening auction only 开盘卖, 竞价卖 and 到点卖 09:30 are looked at", () => {
  const h = holding([
    { kind: "stop", pct: 5 }, { kind: "take", pct: 1 }, { kind: "break" }, { kind: "at", time: "09:31" },
    { kind: "days", n: 0 },
  ]);
  const below = quote("09:21:00", { last: 600, bids: [[600, 10_000]], asks: [[600, 10_000]] });
  const broken = { ...blank, sealedOnce: true, brokeAt: instant(at("09:00:00")).getTime(), breaks: 1 };
  assert.equal(exitFor(h, ctxAt("09:21:00", { b: below, auction: readAuction(below), state: broken })), null);
  assert.equal(exitFor(h, ctxAt("09:27:00", { b: quote("09:27:00", { last: 600 }), state: broken })), null);
  // Before 09:15 and lunch: nothing.
  assert.equal(exitFor(holding([{ kind: "open" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }]), ctxAt("09:10:00")), null);
  assert.equal(exitFor(h, ctxAt("12:00:00", { b: quote("12:00:00", { last: 600 }) })), null);
  // From 09:30 the same look fires the stop.
  assert.equal(exitFor(h, ctxAt("09:30:00", { b: quote("09:30:00", { last: 600 }) })).kind, "stop");
});

test("checkRules refuses an unknown kind, bad numbers, and a list without 跌到就卖 or 最多拿几天", () => {
  const base = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  assert.equal(checkRules(base), base);
  checkRules([
    { kind: "open" }, { kind: "auction", when: [{ kind: "oneWord", is: false }] },
    { kind: "at", time: "09:30", onlyUnsealed: true }, { kind: "break", waitMin: 5 }, { kind: "break" },
    { kind: "stop", priceCents: 620 }, { kind: "take", pct: 10 }, { kind: "noSeal" }, { kind: "days", n: 1 },
  ]);
  checkRules(FALLBACK_RULES);
  const bad = [
    null, "x", [], [{ kind: "stop", pct: 5 }], [{ kind: "days", n: 3 }],
    [...base, { kind: "sell" }],
    [{ kind: "stop", pct: 0 }, { kind: "days", n: 3 }],
    [{ kind: "stop", pct: 100 }, { kind: "days", n: 3 }],
    [{ kind: "stop", pct: Number.NaN }, { kind: "days", n: 3 }],
    [{ kind: "stop", priceCents: 6.2 }, { kind: "days", n: 3 }],
    [{ kind: "stop", priceCents: 620, pct: 5 }, { kind: "days", n: 3 }],
    [{ kind: "stop" }, { kind: "days", n: 3 }],
    [...base, { kind: "take", pct: -1 }],
    [{ kind: "stop", pct: 5 }, { kind: "days", n: 0 }],
    [{ kind: "stop", pct: 5 }, { kind: "days", n: 1.5 }],
    [...base, { kind: "at", time: "9:30" }],
    [...base, { kind: "at", time: "09:29" }],
    [...base, { kind: "at", time: "14:57" }],
    [...base, { kind: "at", time: "10:30", onlyUnsealed: "yes" }],
    [...base, { kind: "at", time: "10:30", onlyUnsealed: true }, { kind: "at", time: "10:30" }],
    [...base, { kind: "break", waitMin: -1 }],
    [...base, { kind: "auction", when: [] }],
    [...base, { kind: "auction", when: [{ kind: "oneWord", is: true }, { kind: "oneWord", is: true },
      { kind: "oneWord", is: true }, { kind: "oneWord", is: true }] }],
    [...base, { kind: "auction", when: [{ kind: "sealedNow" }] }],
    [...base, { kind: "auction", when: [{ kind: "auctionAmount", minWan: 0 }] }],
    [...base, { kind: "auction", when: [{ kind: "auctionSeal" }] }],
    [...base, { kind: "auction", when: [{ kind: "openChange", min: 2, max: -3 }] }],
    [...base, { kind: "auction", when: [{ kind: "openChange" }] }],
    [...base, { kind: "auction", when: [{ kind: "oneWord", is: false, symbol: "000001" }] }],
  ];
  for (const rules of bad) assert.throws(() => checkRules(rules, "sz000796"), RangeError, JSON.stringify(rules));
  // A condition naming the holding itself is taken, with or without the holding given.
  const own = [...base, { kind: "auction", when: [{ kind: "auctionAmount", minWan: 3000, symbol: "sz000796" }] }];
  assert.equal(checkRules(own, "sz000796"), own);
  assert.equal(checkRules(own), own);
});

test("checkRules takes another stock in a 竞价卖 but not a malformed code", () => {
  const base = [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }];
  const other = [...base, { kind: "auction", when: [{ kind: "auctionSeal", minWan: 10000, symbol: "sz300750" }] }];
  assert.equal(checkRules(other, "sz000796"), other);
  for (const symbol of ["宁德时代", "300750", "SZ300750", "sz30075", "bj830000", "sz3007500", 300750, null]) {
    const rules = [...base, { kind: "auction", when: [{ kind: "openChange", max: -3, symbol }] }];
    assert.throws(() => checkRules(rules, "sz000796"), RangeError, String(symbol));
  }
});

test("a 竞价卖 may watch another stock, read through viewOf", () => {
  const h = holding([
    { kind: "auction", when: [{ kind: "openChange", symbol: "sh600376", max: -3 }] },
    { kind: "stop", pct: 10 }, { kind: "days", n: 3 },
  ]);
  // 首开股份 closed at 3.72 yesterday; its auction at `price`.
  const otherAt = (clock, price) => {
    const b = book({ symbol: "sh600376", name: "首开股份", at: at(clock), prev: 372, last: 372,
      bids: [[price, 50_000], [0, 8_000]], asks: [[price, 50_000]] });
    return { book: b, auction: readAuction(b), open: null, state: null };
  };
  // The holding's own auction is flat: only the other stock can fire it.
  const ownAt = (clock) => {
    const b = quote(clock, { last: 675, bids: [[675, 20_000]], asks: [[675, 20_000]] });
    return ctxAt(clock, { b, auction: readAuction(b) });
  };
  const asked = [];
  const withView = (clock, price) => ({
    ...ownAt(clock),
    viewOf: (symbol) => { asked.push(symbol); return symbol === "sh600376" && price !== null ? otherAt(clock, price) : null; },
  });
  // 3.60 is −3.23% from 3.72: sold into the auction.
  const fired = exitFor(h, withView("09:20:03", 360));
  assert.equal(fired.kind, "auction");
  assert.equal(fired.venue, "auction");
  assert.deepEqual(asked, ["sh600376"]);
  // 3.65 is −1.88%: nothing.
  assert.equal(exitFor(h, withView("09:20:03", 365)), null);
  // The other stock has no view this look (or no viewOf at all): cannot be told, nothing.
  assert.equal(exitFor(h, withView("09:20:03", null)), null);
  assert.equal(exitFor(h, ownAt("09:20:03")), null);
  // A condition on the holding itself still reads the look's own book, not viewOf.
  const own = holding([
    { kind: "auction", when: [{ kind: "openChange", symbol: "sz000796", min: 0 }] },
    { kind: "stop", pct: 10 }, { kind: "days", n: 3 },
  ]);
  asked.length = 0;
  assert.equal(exitFor(own, withView("09:20:03", 360)).kind, "auction");
  assert.deepEqual(asked, []);
});

test("closeDecisions: a 收盘没板明天卖 holding not sealed at the close is owed; sealed is not; an expired sell is owed", () => {
  const position = (symbol, list) => ({ ...holding(list), symbol });
  const account = {
    positions: new Map([
      ["sz000796", position("sz000796", [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }])],
      ["sh600001", position("sh600001", [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }])],
      ["sh600002", position("sh600002", [{ kind: "stop", pct: 5 }, { kind: "days", n: 3 }])],
      ["sh600003", position("sh600003", null)],
    ]),
  };
  const closes = { sz000796: 700, sh600001: 743, sh600002: 700, sh600003: 700 };
  const limits = { sz000796: 743, sh600001: 743, sh600002: 743, sh600003: 743 };
  assert.deepEqual(closeDecisions(account, closes, limits, []), { owed: [{ symbol: "sz000796", why: "收盘没板" }], unknown: [] });
  assert.deepEqual(closeDecisions(account, new Map(Object.entries(closes)), new Map(Object.entries(limits)), ["sh600002"]), {
    owed: [{ symbol: "sz000796", why: "收盘没板" }, { symbol: "sh600002", why: "没卖掉" }],
    unknown: [],
  });
  // A close or limit not known: not owed (no sell at the open), listed apart for the account to note.
  assert.deepEqual(closeDecisions(account, { sh600001: 743 }, limits, []), { owed: [], unknown: ["sz000796"] });
  assert.deepEqual(closeDecisions(account, closes, { sz000796: 743 }, []), {
    owed: [{ symbol: "sz000796", why: "收盘没板" }], unknown: ["sh600001"],
  });
  // One entry a symbol, 没卖掉 first; a sell that expired for a stock no longer held owes nothing.
  assert.deepEqual(closeDecisions(account, closes, limits, [{ symbol: "sz000796" }, "sh600999"]), {
    owed: [{ symbol: "sz000796", why: "没卖掉" }], unknown: [],
  });
});

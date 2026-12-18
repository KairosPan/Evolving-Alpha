import test from "node:test";
import assert from "node:assert/strict";
import { RULES_2026 } from "../exchange-rules.mjs";
import { foldAccount, orderId } from "../paper-ledger.mjs";
import {
  DEFAULT_SETTINGS, SETTINGS_FILE, checkSettings, readSettings, totalAssets, lockState, checkBuy, checkSell,
} from "../paper-risk.mjs";
import { book } from "./fixtures/paper-books.mjs";

// Ledger records, as paper-ledger.mjs writes them.
const at = (date, clock = "10:00:00") => `${date}T${clock}+08:00`;
const open = (capitalCents = 10_000_000, date = "2026-12-18") => ({
  v: 1, kind: "open", id: "open", at: at(date, "15:10:00"), date, capitalCents, by: "system", opId: null,
});
const order = (date, origin, fields) => ({
  v: 1, kind: "order", id: orderId(date, origin, 1), at: at(date), date,
  symbol: "sz000796", name: "凯撒旅业", venue: "continuous", releaseAt: null, until: null,
  checkAt: null, reprice: false, how: "打板买", by: "plan", origin, plan: null, params: {}, quotedMs: 0, look: null,
  side: "buy", ...fields,
});
const fill = (ord, date, priceCents, qty, feesCents = { commission: 500, transfer: 0, stamp: 0 }) => ({
  v: 1, kind: "fill", id: `${ord.id}:f1`, at: at(date, "10:01:00"), date,
  orderId: ord.id, priceCents, qty, feesCents, how: "吃卖盘", quotedMs: 0, look: null,
});
const control = (date, what, fields = {}) => ({
  v: 1, kind: "control", id: `${date}:${what}`, at: at(date), date, what, by: "system", why: "", opId: null, ...fields,
});
const settle = (date, equityCents, peakCents, closesCents = {}) => ({
  v: 1, kind: "settle", id: `${date}:settle`, at: at(date, "15:05:00"), date,
  closesCents, cashCents: 0, valueCents: 0, equityCents, peakCents, owed: [], notes: [],
});
// A holding of `symbol` bought on `date`.
const holding = (symbol, date = "2026-12-18", qty = 1_000, priceCents = 1_000) => {
  const ord = order(date, `buy.${symbol}`, { symbol, name: "某股", priceCents, qty });
  return [ord, fill(ord, date, priceCents, qty)];
};

const TODAY = "2026-12-21";
const kaisa = (fields = {}) => book({ asks: [[307, 100_000]], bids: [[306, 100_000]], ...fields });
const intent = (fields = {}) => ({
  symbol: "sz000796", name: "凯撒旅业", fraction: 3, priceCents: 307, modes: ["发酵"], ...fields,
});
const ctx = (fields = {}) => ({
  account: foldAccount([open()]),
  date: TODAY,
  phase: "continuous",
  venue: "continuous",
  book: kaisa(),
  fresh: true,
  settings: DEFAULT_SETTINGS,
  totalCents: 10_000_000,
  locks: { dailyLocked: false, drawdownLocked: false },
  stage: "发酵",
  soldToday: new Set(),
  rules: RULES_2026,
  ...fields,
});
const refused = (result, gate, why) => {
  assert.equal(result.ok, false, `expected gate ${gate} to refuse, got ${JSON.stringify(result)}`);
  assert.equal(result.gate, gate, `refused at gate ${result.gate}: ${result.why}`);
  if (why) assert.match(result.why, why);
};

test("gates run in order and the first that fails is the one said", () => {
  // Fails gates 2 (stale), 4 (no stage) and 6 (too little): gate 2 is said.
  const tooSmall = intent({ fraction: 1, priceCents: 163_504, symbol: "sh600519", name: "贵州茅台" });
  const moutai = book({ symbol: "sh600519", name: "贵州茅台", prev: 163_504, asks: [[163_504, 1_000]] });
  refused(checkBuy(tooSmall, ctx({ book: moutai, fresh: false, stage: null })), 2);
  refused(checkBuy(tooSmall, ctx({ book: moutai, stage: null })), 4);
  refused(checkBuy(tooSmall, ctx({ book: moutai })), 6);
  // Stopped and stale: gate 1 first.
  const stopped = foldAccount([open(), control(TODAY, "stop")]);
  refused(checkBuy(intent(), ctx({ account: stopped, fresh: false })), 1);
});

test("gate 1: stop, the daily lock and the drawdown lock refuse buys, never sells", () => {
  const stopped = foldAccount([open(), control(TODAY, "stop")]);
  refused(checkBuy(intent(), ctx({ account: stopped })), 1, /停手/);
  refused(checkBuy(intent(), ctx({ locks: { dailyLocked: true, drawdownLocked: false } })), 1, /日亏损闸/);
  refused(checkBuy(intent(), ctx({ locks: { dailyLocked: false, drawdownLocked: true } })), 1, /回撤闸/);
  const held = foldAccount([open(), ...holding("sz000796"), control(TODAY, "stop")]);
  const allLocked = { dailyLocked: true, drawdownLocked: true };
  assert.deepEqual(checkSell({ symbol: "sz000796", priceCents: 306, venue: "continuous" }, ctx({ account: held, locks: allLocked })),
    { ok: true, qty: 1_000 });
});

test("gate 2: a stale quote, out of scope, or no trade yet in continuous trading; in the auction only the code, the name and the limits", () => {
  refused(checkBuy(intent(), ctx({ fresh: false })), 2, /不新/);
  refused(checkBuy(intent(), ctx({ book: null })), 2, /没有报价/);
  refused(checkBuy(intent({ name: "*ST凯撒" }), ctx({ book: kaisa({ name: "*ST凯撒" }) })), 2, /ST/);
  refused(checkBuy(intent({ symbol: "sh688001", name: "华兴源创" }),
    ctx({ book: kaisa({ symbol: "sh688001", name: "华兴源创" }) })), 2, /主板/);
  // The quote's name is the one that counts: a stock turned ST today.
  refused(checkBuy(intent(), ctx({ book: kaisa({ name: "ST凯撒" }) })), 2, /ST/);
  // Continuous trading needs a trade today.
  refused(checkBuy(intent(), ctx({ book: kaisa({ volume: 0 }) })), 2, /没成交/);
  // An auction order at 09:15:00: nothing traded, an all-zero book, the limits there: placed.
  const auctionCtx = { phase: "open-auction", venue: "auction" };
  const quiet = book({ at: "09:15:00", volume: 0, last: 0, open: 0 });
  const placed = checkBuy(intent({ priceCents: 338 }), ctx({ ...auctionCtx, book: quiet }));
  assert.equal(placed.ok, true, JSON.stringify(placed));
  // ...but not without the previous close and the limits.
  const blind = { ...quiet, prevClose: null, limitUp: null, limitDown: null };
  refused(checkBuy(intent({ priceCents: 338 }), ctx({ ...auctionCtx, book: blind })), 2, /涨跌停/);
  // A held order decided at 09:26 needs the stock to have traded (opened) today.
  const at0926 = { phase: "no-orders", venue: "held" };
  refused(checkBuy(intent(), ctx({ ...at0926, book: kaisa({ at: "09:26:00", volume: 0 }) })), 2, /没成交/);
  const held = checkBuy(intent(), ctx({ ...at0926, book: kaisa({ at: "09:26:00" }) }));
  assert.equal(held.ok, true, JSON.stringify(held));
  // So does the owner's sell held over lunch.
  const lunchSell = { symbol: "sz000796", priceCents: 306, venue: "held" };
  const holder = foldAccount([open(), ...holding("sz000796")]);
  refused(checkSell(lunchSell, ctx({ account: holder, phase: "lunch", book: kaisa({ volume: 0 }) })), 2, /没成交/);
  // Sells: a stale quote and a suspended stock refuse; a holding turned ST still sells.
  const account = foldAccount([open(), ...holding("sz000796")]);
  const sell = { symbol: "sz000796", priceCents: 306, venue: "continuous" };
  refused(checkSell(sell, ctx({ account, fresh: false })), 2, /不新/);
  refused(checkSell(sell, ctx({ account, book: kaisa({ volume: 0 }) })), 2, /没成交/);
  assert.equal(checkSell(sell, ctx({ account, book: kaisa({ name: "ST凯撒" }) })).ok, true);
});

test("gate 3: nothing new from 14:57, at lunch, before 09:15 or after 15:00; the opening auction takes auction orders, 09:25–09:30 held ones only", () => {
  for (const phase of ["pre", "close-auction", "after", "lunch", "closed", "unknown"])
    for (const venue of ["auction", "held", "continuous"])
      refused(checkBuy(intent(), ctx({ phase, venue })), 3);
  for (const phase of ["open-auction", "open-auction-locked"]) {
    assert.equal(checkBuy(intent(), ctx({ phase, venue: "auction" })).ok, true);
    refused(checkBuy(intent(), ctx({ phase, venue: "held" })), 3, /竞价/);
    refused(checkBuy(intent(), ctx({ phase, venue: "continuous" })), 3, /竞价/);
  }
  assert.equal(checkBuy(intent(), ctx({ phase: "no-orders", venue: "held" })).ok, true);
  refused(checkBuy(intent(), ctx({ phase: "no-orders", venue: "auction" })), 3, /09:30/);
  refused(checkBuy(intent(), ctx({ phase: "no-orders", venue: "continuous" })), 3, /09:30/);
  assert.equal(checkBuy(intent(), ctx({ phase: "continuous", venue: "continuous" })).ok, true);
  refused(checkBuy(intent(), ctx({ phase: "continuous", venue: "auction" })), 3);
  refused(checkBuy(intent(), ctx({ phase: "continuous", venue: "held" })), 3);
  // Sells: the same, except that the owner's sell at lunch is held to 13:00.
  const account = foldAccount([open(), ...holding("sz000796")]);
  const sell = (venue) => ({ symbol: "sz000796", priceCents: 306, venue });
  assert.equal(checkSell(sell("held"), ctx({ account, phase: "lunch" })).ok, true);
  refused(checkSell(sell("continuous"), ctx({ account, phase: "lunch" })), 3);
  refused(checkSell(sell("held"), ctx({ account, phase: "close-auction" })), 3);
  refused(checkSell(sell("auction"), ctx({ account, phase: "pre" })), 3);
  assert.equal(checkSell({ ...sell("auction"), priceCents: 276 }, ctx({ account, phase: "open-auction" })).ok, true);
});

test("gate 4: the stage in force must be one of the modes; no stage refuses; 分歧 is a stage like the others", () => {
  const none = checkBuy(intent(), ctx({ stage: null }));
  refused(none, 4, /模式读不出来/);
  assert.equal(none.pause, true);
  const other = checkBuy(intent({ modes: ["发酵"] }), ctx({ stage: "退潮" }));
  refused(other, 4, /退潮/);
  assert.equal(other.pause, true);
  assert.equal(checkBuy(intent({ modes: ["分歧", "发酵"] }), ctx({ stage: "分歧" })).ok, true);
  // Every entry names at least one known stage: anything else is refused.
  for (const modes of [null, undefined, "发酵", [], ["乱写"], ["分歧", 3]]) {
    const result = checkBuy(intent({ modes }), ctx({ stage: "分歧" }));
    refused(result, 4, /哪些模式/);
    assert.equal(result.pause, true);
  }
});

test("gate 5: over the cage in continuous trading is refused, in the auction only the limits count", () => {
  // Ask 1 at 3.20: the cage tops at max(3.264 → 3.26, 3.30) = 3.30; 3.38 is the limit up.
  const asks320 = kaisa({ asks: [[320, 10_000]], bids: [[319, 10_000]] });
  refused(checkBuy(intent({ priceCents: 338 }), ctx({ book: asks320 })), 5, /有效申报范围/);
  assert.equal(checkBuy(intent({ priceCents: 330 }), ctx({ book: asks320 })).ok, true);
  const auction = { phase: "open-auction", venue: "auction", book: asks320 };
  assert.equal(checkBuy(intent({ priceCents: 338 }), ctx(auction)).ok, true);
  refused(checkBuy(intent({ priceCents: 339 }), ctx(auction)), 5, /涨跌停/);
  // Sells too: bid 1 at 3.19 floors the cage at min(3.126 → 3.13, 3.09) = 3.09.
  const account = foldAccount([open(), ...holding("sz000796")]);
  refused(checkSell({ symbol: "sz000796", priceCents: 308, venue: "continuous" }, ctx({ account, book: asks320 })), 5);
  refused(checkSell({ symbol: "sz000796", priceCents: 276, venue: "continuous" }, ctx({ account, book: asks320 })), 5);
  assert.equal(checkSell({ symbol: "sz000796", priceCents: 276, venue: "auction" },
    ctx({ account, book: asks320, phase: "open-auction" })).ok, true);
});

test("gate 6: three tenths of 100,000 at 6.75 is 4,400 shares; under 100 shares is not placed", () => {
  const at675 = book({ prev: 675, asks: [[675, 100_000]], bids: [[674, 100_000]] });
  assert.deepEqual(checkBuy(intent({ priceCents: 675 }), ctx({ book: at675 })), { ok: true, qty: 4_400, priceCents: 675 });
  // 1 tenth of 茅台 at 1,635.04 is 6 shares.
  const moutai = book({ symbol: "sh600519", name: "贵州茅台", prev: 163_504, asks: [[163_504, 1_000]] });
  refused(checkBuy(intent({ symbol: "sh600519", name: "贵州茅台", fraction: 1, priceCents: 163_504 }), ctx({ book: moutai })),
    6, /不够 100 股/);
  // The position is a whole number of tenths, 1 to 10.
  for (const fraction of [2.5, 0, 15, "3", undefined])
    refused(checkBuy(intent({ priceCents: 675, fraction }), ctx({ book: at675 })), 6, /1 到 10 成/);
  // No order is over 1,000,000 shares.
  const penny = book({ prev: 100, asks: [[100, 9_000_000]] });
  const huge = checkBuy(intent({ fraction: 10, priceCents: 100 }),
    ctx({ account: foldAccount([open(2_000_000_000)]), book: penny, totalCents: 4_000_000_000, settings: { ...DEFAULT_SETTINGS, nameShare: [1, 1] } }));
  assert.equal(huge.qty, RULES_2026.maxQty);
});

test("gate 7: a third of the total at most, three names at most counting resting buys, no adding, nothing bought back the day it was sold", () => {
  const at1000 = book({ prev: 1_000, asks: [[1_000, 100_000]], bids: [[999, 100_000]] });
  // Five tenths at 10.00 would be 5,000 shares; a third of 10,000,000 is 3,333 → 3,300.
  assert.deepEqual(checkBuy(intent({ fraction: 5, priceCents: 1_000 }), ctx({ book: at1000 })),
    { ok: true, qty: 3_300, priceCents: 1_000 });
  // Trimmed under a lot: refused.
  refused(checkBuy(intent({ fraction: 10, priceCents: 1_000 }), ctx({ book: at1000, totalCents: 200_000 })), 7, /不够 100 股/);
  // Two holdings and a resting buy today are three names.
  const resting = order(TODAY, "buy.sz000001", { symbol: "sz000001", name: "平安银行", priceCents: 1_000, qty: 1_000 });
  const three = foldAccount([open(), ...holding("sh600000"), ...holding("sh600036"), resting]);
  refused(checkBuy(intent(), ctx({ account: three })), 7, /3 只/);
  // A resting buy from an earlier day has lapsed: it is no name.
  const stale = order("2026-12-18", "buy.sz000001", { symbol: "sz000001", name: "平安银行", priceCents: 1_000, qty: 1_000 });
  const two = foldAccount([open(), ...holding("sh600000"), ...holding("sh600036"), stale]);
  assert.equal(checkBuy(intent(), ctx({ account: two })).ok, true);
  // No adding: held already, or a buy of it resting today.
  const held = foldAccount([open(), ...holding("sz000796")]);
  refused(checkBuy(intent(), ctx({ account: held })), 7, /已经拿着/);
  const buying = foldAccount([open(), order(TODAY, "buy.sz000796", { priceCents: 307, qty: 1_000 })]);
  refused(checkBuy(intent(), ctx({ account: buying })), 7, /买单/);
  refused(checkBuy(intent(), ctx({ soldToday: new Set(["sz000796"]) })), 7, /今天卖掉/);
});

test("gate 8: available cash trims by lots and nothing left refuses", () => {
  const at675 = book({ prev: 675, asks: [[675, 100_000]], bids: [[674, 100_000]] });
  // 9,000,000 went into another stock: 1,000,000 is left.
  const other = order("2026-12-18", "buy.sh600000", { symbol: "sh600000", name: "浦发银行", priceCents: 899, qty: 10_000 });
  const account = foldAccount([open(), other, fill(other, "2026-12-18", 899, 10_000, { commission: 7_662, transfer: 2_338, stamp: 0 })]);
  assert.equal(account.availableCents, 1_000_000);
  // 4,400 wanted; 1,400 cost 945,000 + 509 in fees, 1,500 would not fit.
  assert.deepEqual(checkBuy(intent({ priceCents: 675 }), ctx({ account, book: at675 })), { ok: true, qty: 1_400, priceCents: 675 });
  // A resting buy today holds cash back; one from an earlier day has lapsed and does not.
  const todays = order(TODAY, "buy.sz000001", { symbol: "sz000001", name: "平安银行", priceCents: 1_000, qty: 1_000 });
  const short = foldAccount([open(), other, fill(other, "2026-12-18", 899, 10_000, { commission: 7_662, transfer: 2_338, stamp: 0 }), todays]);
  refused(checkBuy(intent({ priceCents: 675 }), ctx({ account: short, book: at675 })), 8, /现金不够/);
  const lapsed = order("2026-12-18", "buy.sz000001", { symbol: "sz000001", name: "平安银行", priceCents: 1_000, qty: 1_000 });
  const freed = foldAccount([open(), lapsed, other, fill(other, "2026-12-18", 899, 10_000, { commission: 7_662, transfer: 2_338, stamp: 0 })]);
  assert.ok(freed.availableCents < 100_000, "the fold still counts the lapsed buy until a dated record comes");
  assert.equal(checkBuy(intent({ priceCents: 675 }), ctx({ account: freed, book: at675 })).qty, 1_400);
});

test("gate 9: a sell takes every share bought before today and none bought today", () => {
  const before = order("2026-12-18", "buy.a", { priceCents: 675, qty: 4_500 });
  const todays = order(TODAY, "buy.b", { priceCents: 307, qty: 1_000 });
  const account = foldAccount([open(), before, fill(before, "2026-12-18", 675, 4_500), todays, fill(todays, TODAY, 307, 1_000)]);
  const sell = { symbol: "sz000796", priceCents: 306, venue: "continuous" };
  assert.deepEqual(checkSell(sell, ctx({ account })), { ok: true, qty: 4_500 });
  const onlyToday = foldAccount([open(), todays, fill(todays, TODAY, 307, 1_000)]);
  refused(checkSell(sell, ctx({ account: onlyToday })), 9, /今天买的不卖/);
  refused(checkSell(sell, ctx()), 9, /没有持仓/);
  // A sell already resting takes the shares.
  const selling = order(TODAY, "sell.sz000796.stop", { side: "sell", priceCents: 306, qty: 4_500, by: "rule" });
  const busy = foldAccount([open(), before, fill(before, "2026-12-18", 675, 4_500), selling]);
  refused(checkSell(sell, ctx({ account: busy })), 9, /卖单/);
});

test("total assets use the last settle's close before 09:25 and the last price after", () => {
  const buy = order(TODAY, "buy.p1.e1", { priceCents: 675, qty: 4_500 });
  const records = [open(), buy, fill(buy, TODAY, 675, 4_500, { commission: 759, transfer: 30, stamp: 0 })];
  const cash = 10_000_000 - 3_037_500 - 789;
  const equity = cash + 3_267_000;
  const account = foldAccount([...records, settle(TODAY, equity, equity, { sz000796: 726 })]);
  const books = new Map([["sz000796", book({ at: "2026-12-22 09:31:00", prev: 726, last: 700 })]]);
  assert.equal(totalAssets(account, { phase: "open-auction", books }), cash + 3_267_000);
  assert.equal(totalAssets(account, { phase: "pre", books, settleCloses: { sz000796: 726 } }), cash + 3_267_000);
  assert.equal(totalAssets(account, { phase: "continuous", books }), cash + 3_150_000);
  assert.equal(totalAssets(account, { phase: "no-orders", books }), cash + 3_150_000);
  // No settle close for it: the quote's previous close.
  const books720 = new Map([["sz000796", book({ at: "2026-12-22 09:20:00", prev: 720, last: 700 })]]);
  assert.equal(totalAssets(account, { phase: "open-auction", books: books720, settleCloses: {} }), cash + 4_500 * 720);
  // Cash a resting buy holds back still counts.
  const resting = foldAccount([open(), order(TODAY, "buy.x", { priceCents: 1_000, qty: 1_000 })]);
  assert.equal(totalAssets(resting, { phase: "continuous", books: new Map() }), 10_000_000);
});

test("the daily lock at 97% of the last settle: 9,700,000 locks, 9,700,001 does not", () => {
  const account = foldAccount([open(), settle(TODAY, 10_000_000, 10_000_000)]);
  const next = "2026-12-22";
  assert.deepEqual(lockState(account, 9_700_000, DEFAULT_SETTINGS, next), { dailyLocked: true, drawdownLocked: false });
  assert.deepEqual(lockState(account, 9_700_001, DEFAULT_SETTINGS, next), { dailyLocked: false, drawdownLocked: false });
  // Before any settle, the capital is the base.
  assert.equal(lockState(foldAccount([open()]), 9_700_000, DEFAULT_SETTINGS, TODAY).dailyLocked, true);
  // Today's own settle is not the base: the one before is.
  const settledToday = foldAccount([open(), settle(TODAY, 10_000_000, 10_000_000), settle(next, 9_000_000, 10_000_000)]);
  assert.equal(lockState(settledToday, 9_700_001, DEFAULT_SETTINGS, next).dailyLocked, false);
  // Locked once today, it stays locked today, and is gone tomorrow.
  const locked = foldAccount([open(), settle(TODAY, 10_000_000, 10_000_000), control(next, "dailyLock")]);
  assert.equal(lockState(locked, 10_000_000, DEFAULT_SETTINGS, next).dailyLocked, true);
  assert.equal(lockState(locked, 10_000_000, DEFAULT_SETTINGS, "2026-12-23").dailyLocked, false);
  // The percentage comes from the settings.
  assert.equal(lockState(account, 9_800_000, { ...DEFAULT_SETTINGS, dailyLossPct: 2 }, next).dailyLocked, true);
});

test("the drawdown lock at 85% of the peak", () => {
  const account = foldAccount([open(), settle(TODAY, 10_000_000, 10_000_000)]);
  const next = "2026-12-22";
  const loose = { ...DEFAULT_SETTINGS, dailyLossPct: 20 };
  assert.deepEqual(lockState(account, 8_500_000, loose, next), { dailyLocked: false, drawdownLocked: true });
  assert.deepEqual(lockState(account, 8_500_001, loose, next), { dailyLocked: false, drawdownLocked: false });
  // Locked, it stays locked until the owner resumes; then the peak restarts from the latest settle.
  const down = [open(), settle(TODAY, 8_400_000, 10_000_000), control(TODAY, "drawdownLock")];
  assert.equal(lockState(foldAccount(down), 10_000_000, loose, next).drawdownLocked, true);
  const resumed = foldAccount([...down, control(next, "drawdownResume")]);
  assert.equal(lockState(resumed, 8_400_000, loose, next).drawdownLocked, false);
  assert.equal(lockState(resumed, 7_140_000, loose, next).drawdownLocked, true);
});

test("settings: defaults without a file, the last good line wins, bad values are refused", () => {
  assert.equal(SETTINGS_FILE, "paper-settings.jsonl");
  assert.deepEqual(DEFAULT_SETTINGS, { maxNames: 3, nameShare: [1, 3], dailyLossPct: 3, drawdownPct: 15 });
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS) && Object.isFrozen(DEFAULT_SETTINGS.nameShare));
  assert.deepEqual(readSettings([]), { values: DEFAULT_SETTINGS, at: null, by: null, why: null });

  const line = (values, n) => ({ values, at: `2026-12-21T10:0${n}:00+08:00`, by: "owner", why: `第 ${n} 次`, opId: `op-${n}` });
  const first = { maxNames: 2, nameShare: [1, 2], dailyLossPct: 2.5, drawdownPct: 10 };
  const second = { maxNames: 4, nameShare: [1, 4], dailyLossPct: 3, drawdownPct: 20 };
  const bad = { ...second, maxNames: 11 };
  assert.deepEqual(readSettings([line(first, 1), line(second, 2), line(bad, 3), null, { nonsense: true }]),
    { values: second, at: "2026-12-21T10:02:00+08:00", by: "owner", why: "第 2 次" });

  assert.deepEqual(checkSettings(first), first);
  for (const wrong of [
    null, [], { ...first, maxNames: 0 }, { ...first, maxNames: 2.5 }, { ...first, maxNames: "3" },
    { ...first, nameShare: [0, 3] }, { ...first, nameShare: [4, 3] }, { ...first, nameShare: [1, 11] },
    { ...first, nameShare: [1] }, { ...first, nameShare: [1.5, 3] },
    { ...first, dailyLossPct: 0.4 }, { ...first, dailyLossPct: 21 }, { ...first, dailyLossPct: 2.55 },
    { ...first, drawdownPct: 0.9 }, { ...first, drawdownPct: 51 }, { ...first, drawdownPct: Number.NaN },
    { maxNames: 3, nameShare: [1, 3], dailyLossPct: 3 }, { ...first, extra: 1 },
  ]) assert.throws(() => checkSettings(wrong), RangeError, JSON.stringify(wrong));
});

// ---- Final review ----

test("gate 2: a book still quoted the day before is not fresh, in the auction too, for buys and sells", () => {
  const friday = kaisa({ at: "2026-12-18 15:00:03" });
  refused(checkBuy(intent(), ctx({ book: friday })), 2, /不是今天/);
  refused(checkBuy(intent(), ctx({ book: friday, phase: "open-auction", venue: "auction" })), 2, /不是今天/);
  const held = foldAccount([open(), ...holding("sz000796")]);
  refused(checkSell({ symbol: "sz000796", priceCents: 307, venue: "auction" },
    { account: held, date: TODAY, phase: "open-auction", book: friday, fresh: true, rules: RULES_2026 }), 2, /不是今天/);
  assert.equal(checkSell({ symbol: "sz000796", priceCents: 307, venue: "auction" },
    { account: held, date: TODAY, phase: "open-auction", book: kaisa({ at: "09:15:03" }), fresh: true, rules: RULES_2026 }).ok, true);
});

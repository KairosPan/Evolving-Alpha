// The paper account (design §7.2, §7.5–§7.8): it folds paper-account.jsonl
// once, then takes each look of the quote watch in order — the day state of
// each stock, matching the orders in the market, the holdings' ways to sell,
// the buys stage 2 hands in, cancelling what is due — and appends what came of
// it, record by record. A look has no await in it: the owner's operations land
// between two looks, never inside one.
//
// Stage 1 never buys on its own: buys come only through `submitBuy` (stage 2's
// triggers call it; so do the tests). `recall` takes back a held order before
// it goes out (stage 2 swaps versions with it).
//
// The close is settled by the account itself (design §7.2, plan rule 29): from
// the first look at or after 15:05 once every holding has its close and no
// order is left, else at the first look from 15:30 with what it has. A
// trading day the service missed is settled at the first look of a later day,
// or before today's settle (only the latest; the ones before it are noted).
// The watch never settles (preflight M5); `settleForTests` is for the tests.
//
// The owner's operations (design §7.9) are in paper-owner.mjs, wired here.
//
// What is kept only in memory, and rebuilt on a restart: each stock's day state
// and the last quote time processed (from today's looks, `rebuildDay`), the
// opening auction's queue tracking, which 排板 were decided at 09:19:45, and the
// books a held order is released against or the close auction is frozen with.
// What the ledger holds is never guessed: a ledger that cannot be read places
// nothing.
import { ACCOUNT_FILE, PaperLedgerError, applyRecord, checkAppend, foldAccount, liveOn, orderId, sellableOf } from "./paper-ledger.mjs";
import { SETTINGS_FILE, checkBuy, checkSell, lockState, readSettings, totalAssets } from "./paper-risk.mjs";
import { beijing, canCancel, feesFor, limitPrices, phaseAt, rulesOn } from "./exchange-rules.mjs";
import { isEmptyBook, limitsOf, nextDayState, readAuction, readOpen, seedDayState } from "./paper-book.mjs";
import {
  buyOrder, freezeForClose, matchContinuous, releaseHeld, sellOrder, settleCloseAuction, settleOpenAuction, trackOpenAuction,
} from "./paper-match.mjs";
import { checkRules, closeDecisions, exitFor, openingVenue } from "./paper-exits.mjs";
import { paperView } from "./paper-view.mjs";
import { createOwnerOps } from "./paper-owner.mjs";
import { isKnownTradingDate, previousTradingDates, tradingDaysBetween } from "./market-calendar.mjs";
import { marketOn } from "./look-log.mjs";
import { STAGE_TO_MODE } from "./mode-words.js";

export const CAPITAL_CENTS = 10_000_000;

const LAG_MS = 60_000; // a stock this far behind the batch's newest quote is taken as not quoted
const AUCTION_OLD_MS = 20_000; // the 09:19:45 decision needs a quote at most this old
const POOL_EVERY_MS = 180_000;
// A stock lost sight of: how long a 首封才买 waits for the pool's answer before a break counts as unknowable.
const BREAK_WAIT_MS = 60_000;
// More continuous trading than this between two looks in today's tape: a break could have been missed (the watch's GAP_MS).
const REBUILD_GAP_MS = 60_000;
const CONTINUOUS = Object.freeze([["09:30:00", "11:30:00"], ["13:00:00", "14:57:00"]]);
const RELEASES = ["09:30:00", "13:00:00"];
const AUCTION = new Set(["open-auction", "open-auction-locked"]);
const AFTER_0925 = new Set(["no-orders", "continuous", "lunch", "close-auction", "after"]);
const SELLING = new Set(["open-auction", "open-auction-locked", "no-orders", "continuous"]);
const METHODS = new Set(["排板", "竞价买", "开盘买", "打板", "低吸"]);
const STAGES = new Set(Object.keys(STAGE_TO_MODE));
const SELL_HOW = Object.freeze({
  open: "开盘卖", auction: "竞价卖", at: "到点卖", break: "炸板卖", stop: "跌到就卖", take: "涨到就卖", days: "最多拿几天", owed: "欠着的卖出",
});
const ID_PART = /^[a-z0-9-]+$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const SETTLE_FROM = "15:05:00";
const SETTLE_BY = "15:30:00"; // past it the day is settled with the prices it has

const positive = (n) => Number.isInteger(n) && n > 0;
const yuan = (cents) => (cents / 100).toFixed(2);
const quoteOf = (book) => beijing(book.quotedMs); // the quote's own Beijing date and clock

/**
 * @param {object} options
 *   store: the workbench store of the data directory; now: the clock;
 *   calendar: { isKnownTradingDate, tradingDaysBetween, previousTradingDates };
 *   pool: { facts(symbols) → Promise<Map<symbol, { brokenCount, inUpPool, receivedAt? (ISO, when the pool data was fetched) }>> } or null;
 *   triggers: { symbols() → symbol[], intents(ctx) → intent[], placed?(intent, result) } (stage 2's plan):
 *     placed hears each submitBuy the intents led to, { order } or { notPlaced };
 *   entryHolds(ctx) → boolean: a 排板 still wanted at 09:19:45 (ctx also has order, book, auction);
 *   planCancel(order record, ctx) → null | why: a plan's buy in the market to cancel now;
 *   stageNow(date) → the stage the look log judged, or null; log(message).
 *
 * The hooks share one ctx a look (`hooksOf`): { date, clock, phase, look,
 * account, stage, state(symbol), bookOf(symbol), openOf(symbol) (readOpen's,
 * with fromAuction), breakKnown(symbol), brokenCount(symbol) (the pool's, or null),
 * fresh(symbol), openCurrent(symbol) (09:25–09:30: its quote is the open, moved or not),
 * breakWait(symbol) (sight lost: "wait" for the pool's answer, "lost" past BREAK_WAIT_MS, else null) }.
 * bookOf gives a stock's book only when it is current in this look (preflight S1), else null.
 */
export function createPaperAccount({
  store,
  now = () => new Date(),
  calendar = {},
  pool = null,
  triggers = {},
  entryHolds = () => true,
  planCancel = () => null,
  stageNow = (date) => marketOn(store, date)?.stage ?? null,
  log = () => {},
} = {}) {
  const cal = { isKnownTradingDate, tradingDaysBetween, previousTradingDates, ...calendar };
  const plan = { symbols: () => [], intents: () => [], ...triggers };
  let tried = false; // start() was called
  let started = false; // the ledger was read and the account is open (or found unreadable): start() is done
  let account = null; // the fold; null when the ledger cannot be read
  let error = null;
  let settings = readSettings([]).values;
  let day = null; // what today has shown
  let gapOn = null; // the date a gap was noted for before its first look
  let lastLookAt = null;
  const damaged = { ledger: 0, settings: 0 };
  const mems = new Map(); // order id → its matching state today
  let poolCache = { askedMs: -Infinity, facts: new Map() };
  let contexts = new WeakMap(); // look → what was worked out about it, once
  // From the ledger, kept beside the fold: each order's cancel and its fills.
  const cancelsById = new Map();
  const fillsById = new Map();
  const settingsOps = new Map(); // opId → its line in paper-settings.jsonl
  const reservedIds = new Set(); // order ids an owner's control took before its order was written

  const requireStarted = () => {
    if (!tried) throw new Error("paper account not started");
  };

  // The ledger or the settings could not be read or written: nothing is placed,
  // the looks pass, and the view and the status say so.
  function cannotOpen(e) {
    account = null;
    error = `账本打不开：${e?.message ?? e}。不下新单；修好以后重启服务再试`;
    log(`paper account: ${error}`);
  }

  // ---- Records ----

  const base = (kind, id, at) => ({ v: 1, kind, id, at: at.toISOString(), date: beijing(at).date });

  // Appends a record and folds it in. A repeated id is skipped (false): a
  // restart that sees the same thing again records nothing.
  function append(record) {
    try {
      checkAppend(account, record);
    } catch (e) {
      if (e instanceof PaperLedgerError && e.code === "DUPLICATE_ID") return false;
      throw e;
    }
    store.appendLine(ACCOUNT_FILE, record);
    applyRecord(account, record);
    keep(record);
    return true;
  }

  function keep(record) {
    if (record.kind === "control" && typeof record.orderId === "string") reservedIds.add(record.orderId);
    if (record.kind === "cancel") cancelsById.set(record.orderId, record);
    else if (record.kind === "fill") {
      if (!fillsById.has(record.orderId)) fillsById.set(record.orderId, []);
      fillsById.get(record.orderId).push(record);
    }
  }

  // The next free order id: not written, and not taken by an owner's control (a sellNow cut off before its order).
  const nextOrderId = (date, origin) => {
    let n = 1;
    while (account.ids.has(orderId(date, origin, n)) || reservedIds.has(orderId(date, origin, n))) n += 1;
    return orderId(date, origin, n);
  };

  const cancel = (order, why, at, by = "system") =>
    append({ ...base("cancel", `${order.record.id}:x`, at), orderId: order.record.id, why, by });

  // What the close leaves in the market expires (过期), except what the owner
  // asked to cancel when cancelling was shut (14:57–15:00): that ends as the owner's cancel.
  const expire = (order, at) => (order.cancelRequested ? cancel(order, "所有者撤单", at, "owner") : cancel(order, "过期", at));

  // One "没下单" a day for each source and gate.
  function notPlaced(side, symbol, origin, refusal, book, at) {
    const record = {
      ...base("notPlaced", `${beijing(at).date}:${origin}:n${refusal.gate}`, at),
      side, symbol, origin, gate: refusal.gate, why: refusal.why, look: book ?? null,
    };
    append(record);
    return record;
  }

  function note(what, key, text, at, fields = {}) {
    const date = beijing(at).date;
    append({ ...base("note", `${date}:note:${what}:${key}`, at), what, text, ...fields });
  }

  // ---- Today ----

  const liveOrders = () => [...account.live].map((id) => account.orders.get(id)).filter((order) => liveOn(order, day.date));

  function rollDay(date) {
    if (day?.date === date) return;
    day = { date, syms: new Map(), gapped: gapOn === date };
    mems.clear();
    poolCache = { askedMs: -Infinity, facts: new Map() }; // the pool's counts are the day's
  }

  // Nobody looked for a while: a break in that time could have been missed.
  function markGap(atMs) {
    day.gapped = true;
    loseAll(atMs);
  }

  // Every stock watched loses sight at `atMs` (lostMs: a pool answer counts only when asked from then on).
  function loseAll(atMs) {
    for (const sd of day.syms.values()) loseOne(sd, atMs);
  }

  function loseOne(sd, atMs) {
    if (!sd.breaksVisible && sd.lostMs === null) return; // never in sight: nothing lost
    sd.breaksVisible = false;
    sd.lostMs = Math.max(sd.lostMs ?? -Infinity, atMs);
  }

  function symDay(symbol) {
    let sd = day.syms.get(symbol);
    if (!sd) {
      sd = {
        state: null, lastMs: -Infinity, seenEarly: false, lastBook: null, before: {}, openBook: null, preCloseBook: null, volumeBefore: null,
        lastSeen: null, lastPrice: null, close: null, closeBook: null,
        // First seen today below its limit up and watched without a gap since: any break would have been seen.
        breaksVisible: false,
        // When sight was last lost (a gap, a lag), null when never; the latest pool ask that covered it; a wait for it.
        lostMs: null, askMs: null, waitFor: null, waitFromMs: null,
      };
      day.syms.set(symbol, sd);
    }
    return sd;
  }

  // The matching state of an order, from the fold the first time it is needed today.
  function memOf(order) {
    const { record } = order;
    let mem = mems.get(record.id);
    if (!mem) {
      const last = Math.max(order.lastQuotedMs ?? -Infinity, record.quotedMs ?? -Infinity);
      mem = {
        priceCents: record.priceCents, filled: order.filled, remaining: order.remaining, queue: order.queue,
        lastQuotedMs: Number.isFinite(last) ? last : null,
        auction: null,
        // A fill or a queue means the open was settled (a crash may have lost the queue line).
        openSettled: record.venue !== "auction" || order.queue !== null || order.filled > 0,
        released: order.state !== "held",
        expire: null, decided: false, closeAuction: false,
      };
      mems.set(record.id, mem);
    }
    return mem;
  }

  // What a look comes to: its time, phase, and which stocks in it are fresh —
  // quoted today (a book still showing the day before carries its limits),
  // newer than the last quote processed and, in continuous trading, not 60 s
  // behind the batch's newest. Worked out once a look.
  function contextOf(look, { keep = true } = {}) {
    let ctx = keep ? contexts.get(look) : null;
    if (ctx) return ctx;
    const at = look.at instanceof Date ? look.at : new Date(look.at);
    const { date, clock } = beijing(at);
    const books = look.books instanceof Map ? look.books : new Map();
    let newest = -Infinity;
    for (const b of books.values()) if (Number.isFinite(b?.quotedMs)) newest = Math.max(newest, b.quotedMs);
    ctx = {
      look, at, date, clock, phase: phaseAt(at, cal.isKnownTradingDate), good: Boolean(look.ok) && !look.stale,
      books, newest, fresh: null, total: null, locks: null, hooks: null,
    };
    if (keep) contexts.set(look, ctx);
    return ctx;
  }

  function freshOf(ctx) {
    if (ctx.fresh) return ctx.fresh;
    ctx.fresh = new Set();
    if (!ctx.good) return ctx.fresh;
    for (const [symbol, b] of ctx.books) {
      if (!b || !Number.isFinite(b.quotedMs) || quoteOf(b).date !== ctx.date) continue;
      if (b.quotedMs <= symDay(symbol).lastMs) continue;
      if (ctx.phase === "continuous" && ctx.newest - b.quotedMs > LAG_MS) continue;
      ctx.fresh.add(symbol);
    }
    return ctx.fresh;
  }

  // 09:25–09:30 the open does not move: a stock whose quote in this look is
  // the open (quoted from 09:25:00 today, its open book seen) is current for a
  // held order even when its quote time has not moved since the last look.
  function openCurrent(ctx, symbol) {
    if (ctx.phase !== "no-orders" || !ctx.good) return false;
    const b = ctx.books.get(symbol);
    const opened = day?.date === ctx.date ? day.syms.get(symbol)?.openBook ?? null : null;
    if (!b || !opened || !Number.isFinite(b.quotedMs) || isEmptyBook(b) || b.quotedMs < opened.quotedMs) return false;
    const q = quoteOf(b);
    return q.date === ctx.date && q.clock >= "09:25:00" && q.clock < "09:30:00";
  }

  // What the hooks see of a look, built once (preflight S1, S2).
  function hooksOf(ctx) {
    if (ctx.hooks) return ctx.hooks;
    const sdOf = (symbol) => (day?.date === ctx.date ? day.syms.get(symbol) ?? null : null);
    // Today's last book of the stock, only while it is current: in this look's
    // batch (not cut from the watch), quoted today, within 60 s of the batch's
    // newest in continuous trading and 20 s of the look in the auctions.
    const bookOf = (symbol) => {
      const b = ctx.good && ctx.books.has(symbol) ? sdOf(symbol)?.lastSeen ?? null : null;
      if (!b || !Number.isFinite(b.quotedMs) || quoteOf(b).date !== ctx.date) return null;
      if (ctx.phase === "continuous" && ctx.newest - b.quotedMs > LAG_MS) return null;
      if (AUCTION.has(ctx.phase) && ctx.at.getTime() - b.quotedMs > AUCTION_OLD_MS) return null;
      return b;
    };
    // fromAuction: the open read from a book quoted 09:25–09:30, whose volume
    // is the auction's (a later book's is the day's, preflight S6).
    const openOf = (symbol) => {
      const opened = sdOf(symbol)?.openBook;
      const b = opened ?? (ctx.clock >= "09:25:00" ? bookOf(symbol) : null);
      const open = readOpen(b);
      if (!open) return null;
      const quoted = quoteOf(b).clock;
      return { ...open, fromAuction: quoted >= "09:25:00" && quoted < "09:30:00" };
    };
    // Whether today's 炸板 can be told (design §7.11): the pool has its count,
    // or the stock was watched without a gap or a lag since before 09:30 or
    // since it was first seen below the limit up.
    const breakKnown = (symbol) => freshBrokenCountOf(symbol) !== null || Boolean(sdOf(symbol)?.breaksVisible);
    let stage = null;
    try {
      stage = stageNow(ctx.date);
    } catch (e) {
      log(`paper account: the stage could not be read: ${e?.message ?? e}`);
    }
    ctx.hooks = {
      date: ctx.date, clock: ctx.clock, phase: ctx.phase, look: ctx.look, account, stage,
      state: (symbol) => sdOf(symbol)?.state ?? null,
      bookOf, openOf, breakKnown, brokenCount: brokenCountOf,
      fresh: (symbol) => freshOf(ctx).has(symbol),
      openCurrent: (symbol) => openCurrent(ctx, symbol),
      breakWait: (symbol) => breakWait(ctx, symbol),
    };
    return ctx.hooks;
  }

  // The stocks other than the holding itself that its registered 竞价卖 watch (preflight S3).
  function watchedBy(position) {
    const out = [];
    for (const rule of position.rules?.list ?? []) {
      if (rule?.kind !== "auction") continue;
      for (const condition of rule.when ?? []) {
        if (typeof condition?.symbol === "string" && condition.symbol !== position.symbol) out.push(condition.symbol);
      }
    }
    return out;
  }

  // The plan's stocks; a plan that fails names none, and the look goes on.
  function planSymbols() {
    try {
      const symbols = plan.symbols() ?? [];
      return Array.isArray(symbols) ? symbols : [];
    } catch (e) {
      log(`paper account: the plan's symbols failed: ${e?.message ?? e}`);
      return [];
    }
  }

  // The symbols the account trades or holds on `date`, the plan's, and the ones the holdings' 竞价卖 watch.
  function interest(date) {
    const out = new Map();
    for (const id of account.live) {
      const order = account.orders.get(id);
      if (liveOn(order, date) && !out.has(order.record.symbol)) out.set(order.record.symbol, "order");
    }
    for (const symbol of account.positions.keys()) if (!out.has(symbol)) out.set(symbol, "holding");
    for (const symbol of planSymbols()) if (!out.has(symbol)) out.set(symbol, "plan");
    for (const position of account.positions.values()) {
      for (const symbol of watchedBy(position)) if (!out.has(symbol)) out.set(symbol, "watch");
    }
    return out;
  }

  // ---- 1. What each stock shows today ----

  // Updates the day states from a good look's fresh books; shared with rebuildDay.
  function observe(ctx) {
    for (const symbol of ctx.fresh) {
      const b = ctx.books.get(symbol);
      const sd = symDay(symbol);
      if (ctx.clock < "09:30:00") sd.seenEarly = true;
      if (ctx.phase === "continuous") {
        // A stock first seen after 09:30 is seeded from the pool and today's high.
        sd.state = sd.state === null && !sd.seenEarly
          ? seedDayState(b, poolCache.facts.get(symbol) ?? null)
          : nextDayState(sd.state, b, { at: b.quotedMs });
      }
      if (sd.lastSeen === null) {
        // Watched from before the open, or first seen below the limit up: a
        // break from now on is seen, until a gap or a lag (markGap, loseSight).
        const { up } = limitsOf(b);
        sd.breaksVisible = ctx.clock < "09:30:00" || (up !== null && positive(b.high) && b.high < up);
      }
      const q = quoteOf(b);
      if (!sd.openBook && !isEmptyBook(b) && q.date === ctx.date && q.clock >= "09:25:00" && q.clock < "09:30:00") sd.openBook = b;
      sd.lastSeen = b;
      if (positive(b.last) && q.date === ctx.date) {
        sd.lastPrice = { cents: b.last, clock: q.clock };
        if (q.clock >= "15:00:00") {
          sd.close = { cents: b.last, limitUp: b.limitUp };
          sd.closeBook = b;
        }
      }
    }
  }

  // In continuous trading, a stock out of this look (cut from the 40) or quoted
  // more than 60 s behind the batch could break unseen. One whose quote did not
  // move since the last look traded nothing in between and stays visible.
  function loseSight(ctx) {
    if (ctx.phase !== "continuous") return;
    for (const [symbol, sd] of day.syms) {
      if (!sd.breaksVisible && sd.lostMs === null) continue;
      const b = ctx.books.get(symbol);
      if (!b || !Number.isFinite(b.quotedMs) || ctx.newest - b.quotedMs > LAG_MS) loseOne(sd, ctx.at.getTime());
    }
  }

  // After a good look: the last quote processed, and the books later steps are priced against.
  function remember(ctx) {
    for (const symbol of ctx.fresh) {
      const b = ctx.books.get(symbol);
      const sd = symDay(symbol);
      sd.lastMs = b.quotedMs;
      const q = quoteOf(b);
      if (q.date === ctx.date && q.clock < "15:00:00" && b.volume > 0) sd.volumeBefore = b.volume;
      if (isEmptyBook(b)) continue;
      sd.lastBook = b;
      for (const release of RELEASES) if (ctx.clock < release) sd.before[release] = b;
      if (ctx.clock < "14:57:00") sd.preCloseBook = b;
    }
    if (ctx.phase === "continuous") day.gapped = false;
  }

  function takeNotes(ctx) {
    const rules = rulesOn(ctx.date);
    const symbols = interest(ctx.date);
    for (const symbol of ctx.fresh) {
      if (!symbols.has(symbol)) continue;
      const b = ctx.books.get(symbol);
      if (positive(b.prevClose) && positive(b.limitUp) && positive(b.limitDown)) {
        const own = limitPrices(b.prevClose, rules);
        if (own.up !== b.limitUp || own.down !== b.limitDown) {
          note("limitMismatch", symbol,
            `报价的涨跌停价 ${yuan(b.limitUp)}/${yuan(b.limitDown)} 和按昨收 ${yuan(b.prevClose)} 算的 ${yuan(own.up)}/${yuan(own.down)} 对不上，按报价的`,
            ctx.at, { symbol });
        }
      }
      const settled = account.lastSettle;
      const close = settled?.closesCents?.[symbol];
      if (account.positions.has(symbol) && positive(close) && positive(b.prevClose) && close !== b.prevClose
        && cal.previousTradingDates(ctx.date, 1)[0] === settled.date) {
        note("exRights", symbol, `报价的昨收 ${yuan(b.prevClose)} 和上次结算的收盘价 ${yuan(close)} 不一样（多半除权除息），不调整`, ctx.at, { symbol });
      }
    }
  }

  // A 排板 still waiting for the open that nobody decided at 09:19:45. Taken
  // before matching: the first look from 09:25 settles the open and the order
  // would no longer show it waited.
  function noteUndecided(ctx) {
    if (ctx.clock < "09:20:00") return;
    for (const order of liveOrders()) {
      const mem = memOf(order);
      if (!isBoard(order) || mem.decided || mem.openSettled || beijing(new Date(order.record.at)).clock >= "09:20:00") continue;
      mem.decided = true;
      note("undecided", order.record.symbol, "没能在 09:20 前决定排板撤不撤，单子留在竞价里", ctx.at, { symbol: order.record.symbol });
    }
  }

  const isBoard = (order) => order.record.side === "buy" && order.record.venue === "auction" && CLOCK.test(order.record.checkAt ?? "");

  // ---- The pool's 炸板 counts, fetched in the background ----

  function askPool(ctx) {
    if (!pool || ctx.phase !== "continuous" || ctx.at.getTime() - poolCache.askedMs < POOL_EVERY_MS) return;
    const symbols = new Set();
    for (const order of liveOrders()) if (order.record.side === "buy" && memOf(order).queue) symbols.add(order.record.symbol);
    for (const [symbol, position] of account.positions) {
      if ((position.rules?.list ?? []).some((rule) => rule.kind === "break")) symbols.add(symbol);
    }
    // The plan's stocks not watched without a gap since before 09:30 or below the limit: whether they broke is the pool's to tell (preflight S2).
    for (const symbol of planSymbols()) if (!day.syms.get(symbol)?.breaksVisible) symbols.add(symbol);
    if (symbols.size === 0) return;
    poolCache.askedMs = ctx.at.getTime();
    askPoolFor(ctx, symbols);
  }

  // One request to the pool for `symbols`; each answer keeps when it was asked.
  function askPoolFor(ctx, symbols) {
    const cache = poolCache;
    const askedMs = ctx.at.getTime();
    for (const symbol of symbols) {
      const sd = day.syms.get(symbol);
      if (sd) sd.askMs = askedMs;
    }
    Promise.resolve()
      .then(() => pool.facts([...symbols]))
      .then((facts) => {
        if (facts instanceof Map) for (const [symbol, fact] of facts) cache.facts.set(symbol, { ...fact, askedMs });
      })
      .catch((e) => log(`paper account: the limit-up pool could not be read: ${e?.message ?? e}`));
  }

  const brokenCountOf = (symbol) => {
    const count = poolCache.facts.get(symbol)?.brokenCount;
    return Number.isInteger(count) ? count : null;
  };

  // The pool's count only when the pool data was received since the stock was
  // last lost sight of (an older one may miss a break in the gap). When the
  // data was received is its receivedAt (the pool may serve one a few minutes
  // old); a pool that does not say is taken as of the ask.
  const freshBrokenCountOf = (symbol) => {
    const count = brokenCountOf(symbol);
    const lostMs = day?.syms.get(symbol)?.lostMs ?? null;
    if (count === null || lostMs === null) return count;
    const fact = poolCache.facts.get(symbol);
    const received = fact.receivedAt == null ? fact.askedMs : Date.parse(fact.receivedAt);
    return received >= lostMs ? count : null;
  };

  // A stock whose breaks are unknown only because sight of it was lost: the
  // pool is asked for it (once a loss) and its answer awaited up to
  // BREAK_WAIT_MS from the first time asked about. → null when not that
  // case, "wait" while waiting, "lost" when no answer came in time (or no pool).
  function breakWait(ctx, symbol) {
    const sd = day?.date === ctx.date ? day.syms.get(symbol) ?? null : null;
    if (!sd || sd.lostMs === null || freshBrokenCountOf(symbol) !== null) return null;
    if (!pool) return "lost";
    const nowMs = ctx.at.getTime();
    if (sd.waitFor !== sd.lostMs) [sd.waitFor, sd.waitFromMs] = [sd.lostMs, nowMs];
    if (!(sd.askMs >= sd.lostMs)) askPoolFor(ctx, [symbol]);
    return nowMs - sd.waitFromMs < BREAK_WAIT_MS ? "wait" : "lost";
  }

  // ---- 2. Matching ----

  function writeFills(order, fills, book, at) {
    const rules = rulesOn(day.date);
    for (const fill of fills) {
      let k = 1;
      while (account.ids.has(`${order.record.id}:f${k}`)) k += 1;
      const feesCents = feesFor(order.record.side, order.amountCents, fill.priceCents * fill.qty, rules);
      append({
        ...base("fill", `${order.record.id}:f${k}`, at), orderId: order.record.id, priceCents: fill.priceCents, qty: fill.qty,
        feesCents, how: fill.how, quotedMs: book?.quotedMs ?? null, look: book ?? null,
      });
    }
  }

  // A queue is recorded when what is ahead or the 炸板 count changes (preflight D3).
  function writeQueue(order, queue, at) {
    const before = order.queue;
    if (before && before.aheadShares === queue.aheadShares && (before.brokenCount ?? null) === (queue.brokenCount ?? null)) return;
    append({
      ...base("queue", `${order.record.id}:q${queue.quotedMs}`, at), orderId: order.record.id,
      aheadShares: queue.aheadShares, volumeShares: queue.volumeShares, quotedMs: queue.quotedMs, brokenCount: queue.brokenCount ?? null,
    });
  }

  // The fold's filled and remaining are the truth after the fills are written.
  const sync = (order, mem, next) => Object.assign(mem, next, { filled: order.filled, remaining: order.remaining });

  function settleOpen(order, mem, ctx) {
    const book = symDay(order.record.symbol).openBook;
    if (!book) {
      if (ctx.clock >= "09:30:30") mem.expire = "没看到开盘的结果";
      return;
    }
    const result = settleOpenAuction(order.record, mem, book, rulesOn(day.date));
    if (result.pending) return;
    writeFills(order, result.fills, book, ctx.at);
    sync(order, mem, { ...result.state, openSettled: true });
    if (result.carry && liveOn(order, day.date)) writeQueue(order, mem.queue, ctx.at);
    if (result.expire) mem.expire = result.why;
  }

  function release(order, mem, ctx) {
    const { record } = order;
    const pre = symDay(record.symbol).before[record.releaseAt] ?? null;
    const first = ctx.books.get(record.symbol) ?? null;
    if (!pre && !first) return;
    mem.released = true;
    if (record.releaseAt === "09:30:00" && !readOpen(first ?? pre)) {
      cancel(order, "没开盘", ctx.at);
      return;
    }
    const result = releaseHeld({ ...record, priceCents: mem.priceCents }, pre, first, rulesOn(day.date));
    if (!result.ok) {
      cancel(order, result.why, ctx.at);
      return;
    }
    mem.priceCents = result.priceCents;
    const last = Math.max(order.lastQuotedMs ?? -Infinity, result.lastQuotedMs ?? -Infinity);
    mem.lastQuotedMs = Number.isFinite(last) ? last : null;
  }

  // After a gap: a buy resting below the book fills at its price when the day's
  // low went under it while nobody looked (断档后补记). Only a buy last seen
  // resting in continuous trading: one whose last quote is the auction's or the
  // lunch break's never rested in the book the low was made in.
  function catchUpGap(order, mem, book, ctx) {
    const { record } = order;
    if (!day.gapped || record.side !== "buy" || mem.queue || !(mem.remaining > 0) || isEmptyBook(book)) return;
    if (!Number.isFinite(mem.lastQuotedMs) || phaseAt(new Date(mem.lastQuotedMs), cal.isKnownTradingDate) !== "continuous") return;
    if (!(book.quotedMs > mem.lastQuotedMs)) return;
    const { up } = limitsOf(book);
    if (up === null || mem.priceCents >= up) return;
    const before = symDay(record.symbol).lastBook?.low ?? record.look?.low;
    if (!positive(book.low) || !positive(before) || !(book.low < mem.priceCents && book.low < before)) return;
    writeFills(order, [{ qty: mem.remaining, priceCents: mem.priceCents, how: "断档后补记" }], book, ctx.at);
    sync(order, mem, { lastQuotedMs: book.quotedMs });
  }

  function matchOne(order, mem, book, ctx) {
    const result = matchContinuous(order.record, mem, book, { rules: rulesOn(day.date), brokenCount: brokenCountOf(order.record.symbol) });
    writeFills(order, result.fills, book, ctx.at);
    sync(order, mem, result.state);
    if (result.queue && liveOn(order, day.date)) writeQueue(order, result.queue, ctx.at);
  }

  function settleClose(order, mem, ctx) {
    const b = ctx.books.get(order.record.symbol);
    const q = b && Number.isFinite(b.quotedMs) ? quoteOf(b) : null;
    if (q && q.date === ctx.date && q.clock >= "15:00:00") {
      const sd = symDay(order.record.symbol);
      const volumeBefore = sd.volumeBefore ?? sd.preCloseBook?.volume ?? b.volume;
      // A fill quoted from 15:00 is the close's, written before a crash cut off its 过期.
      const last = order.lastQuotedMs;
      const settled = Number.isFinite(last) && beijing(last).date === ctx.date && beijing(last).clock >= "15:00:00";
      if (!settled) {
        const { fills } = settleCloseAuction(order.record, mem, volumeBefore, b, rulesOn(day.date));
        writeFills(order, fills, b, ctx.at);
        sync(order, mem, {});
      }
    } else if (ctx.clock < "15:30:00") {
      return; // the close is not in yet
    }
    if (liveOn(order, day.date)) expire(order, ctx.at);
  }

  // 14:57: the order stops matching until the close. A sell that reprices is
  // priced off the last book before 14:57 first: after a restart in the close
  // auction no continuous look priced it (a held one still has its placing price).
  function freeze(order, mem, preCloseBook) {
    const { record } = order;
    if (record.side === "sell" && record.reprice && preCloseBook && !isEmptyBook(preCloseBook)) {
      const result = releaseHeld({ ...record, priceCents: mem.priceCents }, preCloseBook, null, rulesOn(day.date));
      if (result.ok) Object.assign(mem, { priceCents: result.priceCents, released: true });
    }
    sync(order, mem, freezeForClose(record, mem, preCloseBook, rulesOn(day.date)));
  }

  // Still held back at `clock`: a held order whose release time has not come.
  // One past it has gone out, even when a restart lost the release (lunch, 14:57).
  const heldBackAt = (order, mem, clock) =>
    order.record.venue === "held" && !mem.released && !(CLOCK.test(order.record.releaseAt ?? "") && clock >= order.record.releaseAt);

  function match(ctx) {
    const { phase, clock } = ctx;
    for (const order of liveOrders()) {
      const { record } = order;
      const mem = memOf(order);
      const book = ctx.books.get(record.symbol);
      const fresh = ctx.fresh.has(record.symbol);
      if (AUCTION.has(phase)) {
        if (record.venue === "auction" && fresh && book.quotedMs > (record.quotedMs ?? -Infinity)) {
          mem.auction = trackOpenAuction(record, mem, book).auction ?? mem.auction;
        }
        continue;
      }
      if (!AFTER_0925.has(phase)) continue;
      if (record.venue === "auction" && !mem.openSettled) settleOpen(order, mem, ctx);
      if (!liveOn(order, day.date)) continue;
      const heldBack = heldBackAt(order, mem, clock);
      if (phase === "continuous") {
        if (record.venue === "held" && !mem.released) {
          if (clock < record.releaseAt) continue;
          release(order, mem, ctx);
          if (!mem.released || !liveOn(order, day.date)) continue;
        }
        if (mem.expire || !mem.openSettled || !fresh) continue;
        catchUpGap(order, mem, book, ctx);
        if (mem.remaining > 0) matchOne(order, mem, book, ctx);
      } else if (phase === "close-auction" || phase === "after") {
        if (heldBack || mem.expire) {
          if (phase === "after") expire(order, ctx.at);
          continue;
        }
        if (!mem.closeAuction) freeze(order, mem, symDay(record.symbol).preCloseBook);
        if (phase === "after") settleClose(order, mem, ctx);
      }
    }
  }

  // ---- 3. Selling ----

  function totalsOf(ctx) {
    if (ctx.locks) return;
    ctx.total = totalAssets(account, { phase: ctx.phase, books: ctx.books });
    ctx.locks = lockState(account, ctx.total, settings, ctx.date);
    if (ctx.phase === "pre" || ctx.phase === "unknown" || ctx.phase === "closed") return;
    if (ctx.locks.dailyLocked && account.controls.dailyLockOn !== ctx.date) {
      append({
        ...base("control", `${ctx.date}:dailyLock`, ctx.at), what: "dailyLock", by: "system", opId: null,
        why: `总资产 ${yuan(ctx.total)} 到了上一次结算净值的 ${100 - settings.dailyLossPct}% 以下，今天不开新仓`,
      });
    }
    if (ctx.locks.drawdownLocked && !account.controls.drawdownLocked) {
      append({
        ...base("control", `${ctx.date}:drawdownLock:${ctx.clock}`, ctx.at), what: "drawdownLock", by: "system", opId: null,
        why: `总资产 ${yuan(ctx.total)} 到了最高结算净值的 ${100 - settings.drawdownPct}% 以下，等所有者恢复`,
      });
    }
  }

  function originOf(symbol, exit) {
    if (exit.kind === "at") return `sell.${symbol}.at-${exit.time.slice(0, 5).replace(":", "")}`;
    return `sell.${symbol}.${exit.kind}`;
  }

  // The exit the rules call for, spending each 到点卖 that finds the board sealed on the way.
  function exitOf(position, book, ctx) {
    const sd = symDay(position.symbol);
    // Another stock a 竞价卖 watches: what this look shows of it, null when it cannot be read.
    const viewOf = (symbol) => {
      try {
        const hooks = hooksOf(ctx);
        const other = hooks.bookOf(symbol);
        if (!other) return null;
        return {
          book: other, auction: AUCTION.has(ctx.phase) ? readAuction(other) : null, open: hooks.openOf(symbol), state: hooks.state(symbol),
        };
      } catch (e) {
        log(`paper account: ${symbol}, watched by a 竞价卖 of ${position.symbol}, could not be read: ${e?.message ?? e}`);
        return null;
      }
    };
    for (let guard = 0; guard <= (position.rules?.list?.length ?? 2); guard += 1) {
      const exit = exitFor(position, {
        date: ctx.date, clock: ctx.clock, phase: ctx.phase, book, state: sd.state,
        auction: AUCTION.has(ctx.phase) ? readAuction(book) : null,
        open: AFTER_0925.has(ctx.phase) ? readOpen(book) : null,
        spent: account.spent, tradingDaysBetween: cal.tradingDaysBetween, viewOf,
      });
      if (!exit?.spend) return exit;
      append({
        ...base("control", `${ctx.date}:ruleSpent:${position.symbol}:${exit.time}`, ctx.at),
        what: "ruleSpent", by: "system", why: exit.why, opId: null, symbol: position.symbol, time: exit.time, rule: exit.rule,
      });
    }
    return null;
  }

  function placeSell(position, exit, book, ctx) {
    const { symbol } = position;
    const origin = originOf(symbol, exit);
    const rules = rulesOn(ctx.date);
    let spec;
    try {
      spec = sellOrder({ venue: exit.venue, lineCents: exit.lineCents }, { book, rules });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      notPlaced("sell", symbol, origin, { gate: 2, why: "昨收和涨跌停价读不出来" }, book, ctx.at);
      return;
    }
    const check = checkSell({ symbol, priceCents: spec.priceCents, venue: spec.venue },
      { account, date: ctx.date, phase: ctx.phase, book, fresh: true, rules });
    if (!check.ok) {
      notPlaced("sell", symbol, origin, check, book, ctx.at);
      return;
    }
    append({
      ...base("order", nextOrderId(ctx.date, origin), ctx.at),
      side: "sell", symbol, name: position.name, priceCents: spec.priceCents, qty: check.qty, venue: spec.venue,
      releaseAt: spec.releaseAt, until: spec.until, checkAt: null, reprice: spec.reprice, how: SELL_HOW[exit.kind],
      why: exit.why, fallback: Boolean(exit.fallback), by: "rule", origin, plan: null, params: null, quotedMs: book.quotedMs, look: book,
    });
  }

  function ownerCancelledOwed(symbol, date) {
    const origin = `sell.${symbol}.owed`;
    for (const [id, record] of cancelsById) {
      if (record.by !== "owner") continue;
      const order = account.orders.get(id);
      if (order?.record.origin === origin && order.record.date === date) return true;
    }
    return false;
  }

  function sells(ctx) {
    if (!SELLING.has(ctx.phase)) return;
    const owedFrom = account.lastSettle && account.lastSettle.date < ctx.date ? account.owed : [];
    for (const position of [...account.positions.values()]) {
      const { symbol } = position;
      if (!ctx.fresh.has(symbol) || sellableOf(position, ctx.date) <= 0) continue;
      const book = ctx.books.get(symbol);
      const resting = liveOrders().filter((o) => o.record.side === "sell" && o.record.symbol === symbol);
      // A resting 涨到就卖 line does not hold back the other ways to sell (preflight M2).
      if (resting.some((o) => o.record.how !== SELL_HOW.take)) continue;
      const take = resting[0] ?? null;
      // Only the owner cancels an owed sell (design §7.2), and then it stays cancelled today.
      const owed = take || ownerCancelledOwed(symbol, ctx.date) ? null : owedFrom.find((item) => item.symbol === symbol);
      const exit = owed
        ? { kind: "owed", venue: openingVenue(ctx.clock), why: `欠着的卖出（${owed.why}）`, fallback: false }
        : exitOf(position, book, ctx);
      if (!exit) continue;
      if (take) {
        if (exit.venue === "take") continue;
        cancel(take, `改按“${exit.why}”卖`, ctx.at);
      }
      placeSell(position, exit, book, ctx);
    }
  }

  // ---- 4. Buying (stage 2's intents) ----

  function soldToday(date) {
    const sold = new Set();
    for (const order of account.orders.values()) {
      if (order.record.side === "sell" && order.record.date === date && order.filled > 0) sold.add(order.record.symbol);
    }
    return sold;
  }

  function checkIntent(intent) {
    const fail = (why) => { throw new RangeError(`买的条目不对：${why}`); };
    if (!intent || typeof intent !== "object") fail("不是一条");
    const { planId, entryId } = intent.plan ?? {};
    if (!ID_PART.test(planId ?? "") || !ID_PART.test(entryId ?? "")) fail("planId、entryId 只许小写字母、数字和 -");
    if (intent.origin !== `buy.${planId}.${entryId}`) fail(`origin 要是 buy.${planId}.${entryId}`);
    if (typeof intent.symbol !== "string" || !intent.symbol) fail("没有代码");
    if (!METHODS.has(intent.method)) fail(`不认识的买法 ${intent.method}`);
    if (!Array.isArray(intent.modes) || intent.modes.length === 0 || !intent.modes.every((mode) => STAGES.has(mode)))
      fail("modes 要写至少一个阶段名");
  }

  function buys(ctx) {
    totalsOf(ctx);
    let intents = [];
    try {
      intents = plan.intents(hooksOf(ctx)) ?? [];
    } catch (e) {
      log(`paper account: the plan's intents failed: ${e?.message ?? e}`);
    }
    for (const intent of intents) {
      let result;
      try {
        result = submitBuy(intent, ctx.look);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        log(`paper account: ${e.message}`);
        result = { notPlaced: { gate: null, why: e.message } };
      }
      try {
        plan.placed?.(intent, result);
      } catch (e) {
        log(`paper account: the plan could not take a buy's result: ${e?.message ?? e}`);
      }
    }
  }

  function submitBuy(intent, look) {
    requireStarted();
    if (!account) return { notPlaced: { gate: null, why: error } };
    checkIntent(intent);
    const ctx = contextOf(look);
    if (ctx.phase === "unknown") return { notPlaced: { gate: null, why: "交易日历缺失，不下单" } };
    rollDay(ctx.date);
    freshOf(ctx);
    const { symbol, origin } = intent;
    const book = ctx.books.get(symbol) ?? null;
    if (!book) return { notPlaced: notPlaced("buy", symbol, origin, { gate: 2, why: "没有报价" }, null, ctx.at) };
    const rules = rulesOn(ctx.date);
    let spec;
    try {
      spec = buyOrder(intent, {
        book, rules, auction: AUCTION.has(ctx.phase) ? readAuction(book) : null, open: AFTER_0925.has(ctx.phase) ? readOpen(book) : null,
      });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return { notPlaced: notPlaced("buy", symbol, origin, { gate: 2, why: "昨收和涨跌停价读不出来" }, book, ctx.at) };
    }
    if (!spec) return { notPlaced: { gate: null, why: "价格还定不了（竞价价格或开盘价还没出来）" } };
    totalsOf(ctx);
    const check = checkBuy(
      { symbol, name: intent.name, fraction: intent.fraction, priceCents: spec.priceCents, modes: intent.modes },
      {
        account, date: ctx.date, phase: ctx.phase, venue: spec.venue, book, settings,
        fresh: ctx.fresh.has(symbol) || (spec.venue === "held" && openCurrent(ctx, symbol)),
        totalCents: ctx.total, locks: ctx.locks, stage: stageNow(ctx.date), soldToday: soldToday(ctx.date), rules,
      },
    );
    if (!check.ok) return { notPlaced: notPlaced("buy", symbol, origin, check, book, ctx.at) };
    const record = {
      ...base("order", nextOrderId(ctx.date, origin), ctx.at),
      side: "buy", symbol, name: book.name || intent.name, priceCents: spec.priceCents, qty: check.qty, venue: spec.venue,
      releaseAt: spec.releaseAt, until: spec.until, checkAt: spec.checkAt, reprice: spec.reprice, how: intent.method,
      by: "plan", origin, plan: intent.plan, params: intent.params ?? null, quotedMs: book.quotedMs, look: book,
    };
    append(record);
    return { order: record };
  }

  // ---- 5. Cancelling what is due ----

  // 排板 decided once, at the first look from its checkAt to 09:20 (preflight M12):
  // kept only when the auction is seen at the limit with the seal it asks for.
  function decideBoards(ctx) {
    if (ctx.phase !== "open-auction") return;
    for (const order of liveOrders()) {
      const { record } = order;
      const mem = memOf(order);
      if (!isBoard(order) || mem.decided || ctx.clock < record.checkAt || Date.parse(record.at) > ctx.at.getTime()) continue;
      mem.decided = true;
      const book = ctx.good ? ctx.books.get(record.symbol) : null;
      const seen = Boolean(book) && !isEmptyBook(book) && ctx.at.getTime() - book.quotedMs <= AUCTION_OLD_MS;
      let why = null;
      if (!seen) why = "没看清竞价，按撤算";
      else {
        const auction = readAuction(book);
        const minSealWan = record.params?.minSealWan;
        if (!auction?.atLimitUp) why = "竞价价格不在涨停价";
        else if (Number.isFinite(minSealWan) && minSealWan > 0 && auction.sealCents < minSealWan * 1_000_000) why = `竞价封单不到 ${minSealWan} 万`;
        else why = boardReason(record, book, auction, ctx);
      }
      if (why) cancel(order, why, ctx.at);
    }
  }

  // A 排板's own conditions at 09:19:45: a plan that cannot tell cancels it (design §7.11).
  function boardReason(record, book, auction, ctx) {
    try {
      return entryHolds({ ...hooksOf(ctx), order: record, book, auction }) ? null : "这一条的条件不再成立";
    } catch (e) {
      log(`paper account: the plan could not say whether to keep ${record.id}: ${e?.message ?? e}`);
      return "这一条的条件看不清，按撤算";
    }
  }

  const untilOf = (until) => (typeof until === "string" && CLOCK.test(until) ? until : null);

  // The plan's reason to cancel one of its buys now, or null; a plan that fails gives none.
  function planReason(record, ctx) {
    try {
      const why = planCancel(record, hooksOf(ctx));
      return typeof why === "string" && why ? why : null;
    } catch (e) {
      log(`paper account: the plan could not say whether to cancel ${record.id}: ${e?.message ?? e}`);
      return null;
    }
  }

  function cancels(ctx) {
    decideBoards(ctx);
    const cancellable = canCancel(ctx.phase);
    for (const order of liveOrders()) {
      const { record } = order;
      const mem = memOf(order);
      const heldBack = heldBackAt(order, mem, ctx.clock);
      const buying = record.side === "buy";
      let why = null;
      let by = "system";
      if (order.cancelRequested) [why, by] = ["所有者撤单", "owner"];
      else if (buying && account.controls.stopped) [why, by] = ["停手", "owner"]; // the owner's cancel
      else if (buying && ctx.locks?.dailyLocked) why = "日亏损闸锁了";
      else if (buying && ctx.locks?.drawdownLocked) why = "回撤闸锁了";
      // The plan's own reason (an entry paused, voided, dropped) comes before the auction's leftovers and the window.
      if (!why && buying && record.by === "plan") why = planReason(record, ctx);
      if (!why && mem.expire && ctx.clock >= "09:30:00") why = mem.expire;
      if (!why && !heldBack && untilOf(record.until) && ctx.clock >= untilOf(record.until)) why = "时间窗到了";
      if (!why) continue;
      // A held order is taken back at any time. In the opening auction only
      // the owner's cancel goes before 09:20; the system's reasons wait for 09:30.
      if (!heldBack && (!cancellable || (ctx.phase === "open-auction" && by !== "owner"))) continue;
      cancel(order, why, ctx.at, by);
    }
  }

  // ---- 6. The close's settle ----

  // Settles `date` at `at`: what is still in the market from that day expires,
  // the holdings are valued at `prices` (symbol → { cents, real, limitUp, note }),
  // and the close decides what is owed at the next open. The peak is the one
  // the ledger folds to (a settle for an earlier day than the latest keeps it).
  function settleDay(date, at, prices, notes) {
    for (const order of [...account.orders.values()]) {
      if (order.record.date !== date || account.ids.has(`${order.record.id}:x`)) continue;
      if (account.live.has(order.record.id) || order.lapsed) expire(order, at);
    }
    const closesCents = {};
    const realCloses = {};
    const limitsUp = {};
    let valueCents = 0;
    for (const [symbol, position] of account.positions) {
      const price = prices.get(symbol);
      closesCents[symbol] = price.cents;
      valueCents += price.cents * position.qty;
      if (price.real) realCloses[symbol] = price.cents;
      if (positive(price.limitUp)) limitsUp[symbol] = price.limitUp;
      if (price.note) notes.push(price.note);
    }
    const expired = [];
    for (const order of account.orders.values()) {
      const { record } = order;
      // A 涨到就卖 line is placed again each day while its rule stands: its expiry is not a sale owed (design §7.2).
      if (record.side === "sell" && record.date === date && record.how !== SELL_HOW.take && cancelsById.get(record.id)?.why === "过期")
        expired.push(record.symbol);
    }
    const { owed, unknown } = closeDecisions(account, realCloses, limitsUp, expired);
    // What the settle before left owed stays owed until it is sold (design §7.2): an
    // owed sell refused, not placed, or cancelled for any reason but the owner's.
    for (const item of owedBefore(date)) {
      if (!account.positions.has(item.symbol) || owed.some((o) => o.symbol === item.symbol) || ownerCancelledOwed(item.symbol, date)) continue;
      owed.push({ symbol: item.symbol, why: item.why });
    }
    for (const symbol of unknown) {
      notes.push(`${account.positions.get(symbol).name || symbol} 的收盘价或涨停价不知道，“收盘没板明天卖”定不了，明天不按它卖`);
    }
    const equityCents = account.cashCents + valueCents;
    const latest = !account.lastSettle || date >= account.lastSettle.date;
    const record = {
      v: 1, kind: "settle", id: `${date}:settle`, at: at.toISOString(), date,
      closesCents, cashCents: account.cashCents, valueCents, equityCents,
      peakCents: latest ? Math.max(account.peakCents, equityCents) : account.peakCents,
      owed, notes,
    };
    append(record);
    return record;
  }

  // The owed list of the latest settle before `date`.
  function owedBefore(date) {
    let prior = null;
    for (const settle of account.settles) if (settle.date < date && (!prior || settle.date > prior.date)) prior = settle;
    return prior?.owed ?? [];
  }

  // Orders still in the market when today is settled. When the day's close was
  // seen (a restart after 15:30 rebuilt it from the tape) the close auction is
  // settled from it first; else they expire untried, and the settle says so.
  function closeLeftovers(ctx, notes) {
    for (const order of liveOrdersOn(ctx.date)) {
      const { record } = order;
      const mem = memOf(order);
      if (heldBackAt(order, mem, ctx.clock) || mem.expire || (record.venue === "auction" && !mem.openSettled)) continue;
      const sd = day.syms.get(record.symbol);
      if (!sd?.closeBook) {
        notes.push(`${record.name || record.symbol} 没看到收盘，${record.how}的单没按收盘集合竞价撮合，按过期算`);
        continue;
      }
      if (!mem.closeAuction) freeze(order, mem, sd.preCloseBook);
      settleClose(order, mem, { ...ctx, books: new Map([[record.symbol, sd.closeBook]]) });
    }
  }

  // What a holding is valued at when its close is not known.
  function fallbackPrice(symbol, position) {
    const settled = account.lastSettle?.closesCents?.[symbol];
    if (positive(settled)) return { cents: settled, how: `上一次结算（${account.lastSettle.date}）的 ${yuan(settled)}` };
    const cost = Math.round(position.costCents / position.qty);
    return { cents: cost, how: `成本 ${yuan(cost)}` };
  }

  const settledOn = (date) => account.ids.has(`${date}:settle`);

  // Whether today still waits for its settle: a holding without its close, or an order still in the market.
  function closesMissing(date) {
    if (day?.date !== date) return account.positions.size > 0 || liveOrdersOn(date).length > 0;
    for (const symbol of account.positions.keys()) if (!day.syms.get(symbol)?.close) return true;
    return liveOrdersOn(date).length > 0;
  }

  const liveOrdersOn = (date) => [...account.live].map((id) => account.orders.get(id)).filter((order) => liveOn(order, date));

  // Today's settle, from 15:05 when everything is in, at 15:30 with what there is.
  function settleToday(ctx) {
    if (ctx.phase !== "after" || ctx.clock < SETTLE_FROM || settledOn(ctx.date)) return null;
    const force = ctx.clock >= SETTLE_BY;
    if (!force && closesMissing(ctx.date)) return null;
    // A day still unsettled before today (a day of failed looks) is settled first, never skipped.
    catchUp(ctx, { force: true });
    const notes = [];
    closeLeftovers(ctx, notes);
    const prices = new Map();
    for (const [symbol, position] of account.positions) {
      const sd = day.syms.get(symbol);
      if (sd?.close) prices.set(symbol, { cents: sd.close.cents, real: true, limitUp: sd.close.limitUp });
      else if (sd?.lastPrice) {
        const { cents, clock } = sd.lastPrice;
        prices.set(symbol, { cents, note: `${position.name || symbol} 到 15:30 还没拿到 15:00 以后的收盘价，按 ${clock} 的 ${yuan(cents)} 结` });
      } else {
        const fallback = fallbackPrice(symbol, position);
        prices.set(symbol, { cents: fallback.cents, note: `${position.name || symbol} 今天没拿到报价，按${fallback.how}结` });
      }
    }
    return settleDay(ctx.date, ctx.at, prices, notes);
  }

  // The latest trading day before `date` that the account was open on and has not settled.
  function missedDay(date) {
    const [latest] = cal.previousTradingDates(date, 1);
    if (!latest || latest < account.opened.date || (account.lastSettle && account.lastSettle.date >= latest)) return null;
    return latest;
  }

  // A trading day the service missed is settled at a later day's first look
  // that prices every holding (its close quoted after 15:00 that day, or a
  // later day's previous close), or at the first good look from 09:15 with
  // what it has. The days before it are only noted (plan rule 29).
  function catchUp(ctx, { force }) {
    const missed = missedDay(ctx.date);
    if (!missed) return null;
    const prices = new Map();
    let all = true;
    for (const [symbol, position] of account.positions) {
      const b = ctx.books.get(symbol);
      const q = b && Number.isFinite(b.quotedMs) ? quoteOf(b) : null;
      let price = null;
      if (q && q.date === missed && q.clock >= "15:00:00" && positive(b.last)) price = { cents: b.last, real: true, limitUp: b.limitUp };
      else if (q && q.date > missed && positive(b.prevClose)) {
        // That day's limit up is known only from the close of the day before it.
        const before = account.lastSettle;
        const close = before?.closesCents?.[symbol];
        const limitUp = positive(close) && cal.previousTradingDates(missed, 1)[0] === before.date ? limitPrices(close, rulesOn(missed)).up : null;
        price = { cents: b.prevClose, real: true, limitUp };
      }
      if (!price) {
        all = false;
        const fallback = fallbackPrice(symbol, position);
        price = { cents: fallback.cents, note: `${position.name || symbol} 没有 ${missed} 的收盘价，按${fallback.how}结` };
      }
      prices.set(symbol, price);
    }
    if (!all && !force) return null;
    const earlier = cal.previousTradingDates(missed, 400)
      .filter((d) => d >= account.opened.date && (!account.lastSettle || d > account.lastSettle.date))
      .sort();
    if (earlier.length > 0) {
      const [from, to] = [earlier[0], earlier[earlier.length - 1]];
      note("noSettle", from, `${from} 到 ${to} 这 ${earlier.length} 个交易日没结算（服务没在跑），只补结了最近的 ${missed}`, ctx.at, { from, to });
    }
    return settleDay(missed, ctx.at, prices, [`${missed} 收盘后服务没在跑，${ctx.date} 补结`]);
  }

  // ---- The looks ----

  function onLook(look) {
    requireStarted();
    if (!account) return;
    const ctx = contextOf(look);
    if (ctx.phase === "unknown" || ctx.phase === "closed") return;
    rollDay(ctx.date);
    lastLookAt = ctx.at;
    catchUp(ctx, { force: ctx.good && ctx.phase !== "pre" });
    if (!ctx.good) {
      if (look.fetched !== false && ctx.phase === "continuous") markGap(ctx.at.getTime());
      if (look.fetched === false && ctx.phase === "no-orders") idleForPlan(ctx);
      decideBoards(ctx); // a 排板 not seen at its decision is cancelled (design §7.11)
      settleToday(ctx);
      return;
    }
    // Worked out anew: the same look handed in twice finds nothing fresh the second time.
    Object.assign(ctx, { fresh: null, total: null, locks: null, hooks: null });
    freshOf(ctx);
    observe(ctx);
    loseSight(ctx);
    noteUndecided(ctx);
    match(ctx);
    askPool(ctx);
    sells(ctx);
    buys(ctx);
    cancels(ctx);
    remember(ctx);
    takeNotes(ctx);
    settleToday(ctx);
  }

  // How much continuous trading lies between two instants of `date`.
  function continuousBetween(date, fromMs, toMs) {
    let total = 0;
    for (const [from, to] of CONTINUOUS) {
      const start = Math.max(fromMs, Date.parse(`${date}T${from}+08:00`));
      const end = Math.min(toMs, Date.parse(`${date}T${to}+08:00`));
      if (end > start) total += end - start;
    }
    return total;
  }

  // Nothing to watch 09:25–09:30 (no look was fetched): the plan still hears
  // the time, so its 09:25:30 review marks the day reviewed (S13). Nothing it
  // names can be placed without a quote.
  function idleForPlan(ctx) {
    try {
      plan.intents(hooksOf(ctx));
    } catch (e) {
      log(`paper account: the plan's intents failed: ${e?.message ?? e}`);
    }
  }

  // Today's looks again after a restart: day states, the last quote processed,
  // the opening auction's queues and the 09:19:45 decisions. Nothing is matched
  // and nothing recorded.
  function rebuildDay(looks) {
    requireStarted();
    if (!account) return;
    let prevMs = null;
    for (const look of looks ?? []) {
      const ctx = contextOf(look, { keep: false });
      if (ctx.phase === "unknown" || ctx.phase === "closed") continue;
      if (day?.date !== ctx.date) prevMs = null;
      rollDay(ctx.date);
      // The gaps of the tape (a failed look, a long stretch of trading between
      // two looks) are lost sight again; the day is not marked gapped by them.
      const atMs = ctx.at.getTime();
      if (prevMs !== null && continuousBetween(ctx.date, prevMs, atMs) > REBUILD_GAP_MS) loseAll(atMs);
      if (!ctx.good && look.fetched !== false && ctx.phase === "continuous") loseAll(atMs);
      prevMs = Math.max(prevMs ?? -Infinity, atMs);
      if (ctx.phase === "open-auction") {
        for (const order of liveOrders()) {
          if (isBoard(order) && ctx.clock >= order.record.checkAt && Date.parse(order.record.at) <= ctx.at.getTime()) memOf(order).decided = true;
        }
      }
      if (!ctx.good) continue;
      freshOf(ctx);
      observe(ctx);
      loseSight(ctx);
      if (AUCTION.has(ctx.phase)) {
        for (const order of liveOrders()) {
          const { record } = order;
          const book = ctx.books.get(record.symbol);
          if (record.venue !== "auction" || !ctx.fresh.has(record.symbol) || !(book.quotedMs > (record.quotedMs ?? -Infinity))) continue;
          const mem = memOf(order);
          mem.auction = trackOpenAuction(record, mem, book).auction ?? mem.auction;
        }
      }
      remember(ctx);
    }
    if (day) day.gapped = false;
  }

  // ---- The owner's operations (paper-owner.mjs) ----

  // Cancels now when the exchange takes a cancel now (a held order any time);
  // otherwise the look that first can does it. False when it has to wait.
  function cancelIfAllowed(order, why, at, by) {
    const { date, clock } = beijing(at);
    rollDay(date);
    const phase = phaseAt(at, cal.isKnownTradingDate);
    const allowed = heldBackAt(order, memOf(order), clock) || (canCancel(phase) && (phase !== "open-auction" || by === "owner"));
    if (allowed) cancel(order, why, at, by);
    return allowed;
  }

  const owner = createOwnerOps({
    store, now, capitalCents: CAPITAL_CENTS,
    isTradingDate: cal.isKnownTradingDate,
    requireStarted,
    ledger: () => ({ account, error }),
    base, append, liveOrdersOn, nextOrderId, cancelIfAllowed,
    lastSeen(symbol, date) {
      rollDay(date);
      const book = day.syms.get(symbol)?.lastSeen ?? null;
      return book && quoteOf(book).date === date ? book : null;
    },
    settingsOps,
    setSettings(values) {
      settings = values;
    },
    cannotOpen,
    freshLedger() {
      account = foldAccount([]);
      error = null;
      damaged.ledger = 0;
      cancelsById.clear();
      fillsById.clear();
      reservedIds.clear();
      mems.clear();
      day = null;
      gapOn = null;
      contexts = new WeakMap();
      poolCache = { askedMs: -Infinity, facts: new Map() };
    },
  });

  // Settles what is due at `at`; the looks do this themselves (M5), the tests call it.
  function settleAt(at = now()) {
    requireStarted();
    if (!account) return null;
    const when = at instanceof Date ? at : new Date(at);
    const { date, clock } = beijing(when);
    const phase = phaseAt(when, cal.isKnownTradingDate);
    if (phase === "unknown") return null;
    rollDay(date);
    const ctx = { at: when, date, clock, phase, books: new Map() };
    const caught = phase === "closed" ? null : catchUp(ctx, { force: true });
    return settleToday(ctx) ?? caught;
  }

  // Reads the settings and the ledger, and opens a new account on an empty one.
  function load() {
    error = null;
    const saved = store.readLines(SETTINGS_FILE);
    settings = readSettings(saved.records).values;
    damaged.settings = saved.damaged;
    for (const line of saved.records) if (typeof line?.opId === "string" && !settingsOps.has(line.opId)) settingsOps.set(line.opId, line);
    const { records, damaged: bad } = store.readLines(ACCOUNT_FILE);
    damaged.ledger = bad;
    if (bad > 0) {
      account = null;
      error = `账本有 ${bad} 行读不出来（写到一半断电或崩溃会留下这样的行）。不下新单，也不自己修；要重开账户才能接着用`;
      return;
    }
    let folded;
    try {
      folded = foldAccount(records);
    } catch (e) {
      if (!(e instanceof PaperLedgerError)) throw e;
      account = null;
      error = `账本读不出来：${e.message}。不下新单，也不自己修；要重开账户才能接着用`;
      return;
    }
    account = folded;
    cancelsById.clear();
    fillsById.clear();
    reservedIds.clear();
    const kept = new Set();
    for (const r of records) {
      if (!r || kept.has(r.id)) continue;
      kept.add(r.id);
      keep(r);
    }
    if (!account.opened) {
      // No ledger but a kept one: a reset was cut off between the rename and
      // the opening. The owner's retry opens it, as the owner's.
      if (records.length === 0 && store.names("paper-account-").length > 0) {
        account = null;
        error = "上次重开只做了一半：旧账本已经改名留着，新账户还没开。再点一次重开就好";
        return;
      }
      append({ ...base("open", "open", now()), capitalCents: CAPITAL_CENTS, by: "system", opId: null });
    }
  }

  const api = {
    // Started only once the ledger is read and the account open; a start that
    // could not read or write the ledger leaves "账本打不开" and may be tried again.
    start() {
      if (started) return this.status();
      tried = true;
      try {
        load();
        started = true;
      } catch (e) {
        cannotOpen(e);
      }
      return this.status();
    },

    symbols() {
      requireStarted();
      if (!account) return [];
      return [...interest(beijing(now()).date)].map(([symbol, why]) => ({ symbol, why }));
    },

    rebuildDay,
    onLook,

    noteGap(fromIso, toIso) {
      requireStarted();
      if (!account) return;
      const to = new Date(toIso);
      const { date } = beijing(to);
      note("gap", fromIso, `这段时间没盯盘：${beijing(fromIso).clock}–${beijing(to).clock}`, to, { from: fromIso, to: toIso });
      if (day?.date === date) markGap(to.getTime());
      else gapOn = date;
    },

    submitBuy,

    // Takes back a held order before it goes out; held orders can be recalled at any time.
    recall(id, { why = "收回" } = {}) {
      requireStarted();
      if (!account) throw new RangeError(error);
      const order = account.orders.get(id);
      const date = beijing(now()).date;
      rollDay(date);
      if (!order || !liveOn(order, date) || order.state !== "held" || !heldBackAt(order, memOf(order), beijing(now()).clock))
        throw new RangeError(`这张单不是压着没报出的：${id}`);
      const record = { ...base("cancel", `${id}:x`, now()), orderId: id, why, by: "system" };
      append(record);
      return { record };
    },

    registerSellRules(symbol, rules, from, { origin = null } = {}) {
      requireStarted();
      if (!account) throw new RangeError(error);
      checkRules(rules, symbol);
      const at = now();
      const { date } = beijing(at);
      let buyOrigin = origin;
      if (!account.positions.has(symbol) && !buyOrigin) {
        const buy = [...account.live].map((id) => account.orders.get(id))
          .find((o) => o.record.side === "buy" && o.record.symbol === symbol && liveOn(o, date));
        if (!buy) throw new RangeError(`${symbol} 没有持仓也没有买单，卖法挂不上`);
        buyOrigin = buy.record.origin;
      }
      let k = 1;
      while (account.ids.has(`${date}:rules:${symbol}:${k}`)) k += 1;
      const record = {
        ...base("sellRules", `${date}:rules:${symbol}:${k}`, at), symbol, rules, from: from ?? null,
        ...(account.positions.has(symbol) ? {} : { origin: buyOrigin }),
      };
      append(record);
      return { record };
    },

    ...owner,

    // waitingClose: past 15:00 of a trading day, not settled, and a holding
    // still lacks its close or an order is still in the market (until 15:30).
    status() {
      let waitingClose = false;
      if (account?.opened) {
        const at = now();
        const { date, clock } = beijing(at);
        waitingClose = phaseAt(at, cal.isKnownTradingDate) === "after" && clock < SETTLE_BY && !settledOn(date) && closesMissing(date);
      }
      return { readable: account !== null, error, opened: account?.opened ?? null, waitingClose };
    },

    view() {
      requireStarted();
      const at = now();
      const { date, clock } = beijing(at);
      const today = day?.date === date ? day : null;
      const books = new Map();
      const states = new Map();
      for (const [symbol, sd] of today?.syms ?? []) {
        if (sd.lastSeen) books.set(symbol, sd.lastSeen);
        if (sd.state) states.set(symbol, sd.state);
      }
      // What is ahead of each order at its limit in the opening auction, as tracked today (before the match).
      const auctionAhead = new Map();
      for (const [id, mem] of mems) if (!mem.openSettled && Number.isFinite(mem.auction?.aheadShares)) auctionAhead.set(id, mem.auction.aheadShares);
      return paperView({
        today: date, clock, phase: phaseAt(at, cal.isKnownTradingDate), account, error, settings, books, states,
        cancels: cancelsById, fills: fillsById, lastLookAt, damaged, auctionAhead,
      });
    },
  };
  testHooks.set(api, { settle: settleAt });
  return api;
}

const testHooks = new WeakMap();

/** Tests only: runs the account's settle at `at`. The watch never settles (preflight M5). */
export function settleForTests(account, at) {
  return testHooks.get(account).settle(at);
}

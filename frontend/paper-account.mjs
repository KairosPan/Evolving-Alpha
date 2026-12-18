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
import { checkRules, exitFor, openingVenue } from "./paper-exits.mjs";
import { isKnownTradingDate, previousTradingDates, tradingDaysBetween } from "./market-calendar.mjs";
import { marketOn } from "./look-log.mjs";
import { STAGE_TO_MODE } from "./mode-words.js";

export const CAPITAL_CENTS = 10_000_000;

const LAG_MS = 60_000; // a stock this far behind the batch's newest quote is taken as not quoted
const AUCTION_OLD_MS = 20_000; // the 09:19:45 decision needs a quote at most this old
const POOL_EVERY_MS = 180_000;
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

const positive = (n) => Number.isInteger(n) && n > 0;
const yuan = (cents) => (cents / 100).toFixed(2);
const quoteOf = (book) => beijing(book.quotedMs); // the quote's own Beijing date and clock

/**
 * @param {object} options
 *   store: the workbench store of the data directory; now: the clock;
 *   calendar: { isKnownTradingDate, tradingDaysBetween, previousTradingDates };
 *   pool: { facts(symbols) → Promise<Map<symbol, { brokenCount, inUpPool }>> } or null;
 *   triggers: { symbols() → symbol[], intents(ctx) → intent[] } (stage 2; none in stage 1);
 *   entryHolds(ctx) → boolean: a 排板 still wanted at 09:19:45 (stage 2);
 *   stageNow(date) → the stage the look log judged, or null; log(message).
 */
export function createPaperAccount({
  store,
  now = () => new Date(),
  calendar = {},
  pool = null,
  triggers = {},
  entryHolds = () => true,
  stageNow = (date) => marketOn(store, date)?.stage ?? null,
  log = () => {},
} = {}) {
  const cal = { isKnownTradingDate, tradingDaysBetween, previousTradingDates, ...calendar };
  const plan = { symbols: () => [], intents: () => [], ...triggers };
  let started = false;
  let account = null; // the fold; null when the ledger cannot be read
  let error = null;
  let settings = readSettings([]).values;
  let day = null; // what today has shown
  let gapOn = null; // the date a gap was noted for before its first look
  const mems = new Map(); // order id → its matching state today
  const poolCache = { askedMs: -Infinity, facts: new Map() };
  const contexts = new WeakMap(); // look → what was worked out about it, once
  const ownerCancels = new Set(); // ids of the orders the owner cancelled

  const requireStarted = () => {
    if (!started) throw new Error("paper account not started");
  };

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
    if (record.kind === "cancel" && record.by === "owner") ownerCancels.add(record.orderId);
    return true;
  }

  const nextOrderId = (date, origin) => {
    let n = 1;
    while (account.ids.has(orderId(date, origin, n))) n += 1;
    return orderId(date, origin, n);
  };

  const cancel = (order, why, at, by = "system") =>
    append({ ...base("cancel", `${order.record.id}:x`, at), orderId: order.record.id, why, by });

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
  }

  function symDay(symbol) {
    let sd = day.syms.get(symbol);
    if (!sd) {
      sd = {
        state: null, lastMs: -Infinity, seenEarly: false, lastBook: null, before: {}, openBook: null, preCloseBook: null, volumeBefore: null,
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
      books, newest, fresh: null, total: null, locks: null,
    };
    if (keep) contexts.set(look, ctx);
    return ctx;
  }

  function freshOf(ctx) {
    if (ctx.fresh) return ctx.fresh;
    ctx.fresh = new Set();
    if (!ctx.good) return ctx.fresh;
    for (const [symbol, b] of ctx.books) {
      if (!b || !Number.isFinite(b.quotedMs)) continue;
      if (b.quotedMs <= symDay(symbol).lastMs) continue;
      if (ctx.phase === "continuous" && ctx.newest - b.quotedMs > LAG_MS) continue;
      ctx.fresh.add(symbol);
    }
    return ctx.fresh;
  }

  // The symbols the account trades or holds on `date`, and the plan's.
  function interest(date) {
    const out = new Map();
    for (const id of account.live) {
      const order = account.orders.get(id);
      if (liveOn(order, date) && !out.has(order.record.symbol)) out.set(order.record.symbol, "order");
    }
    for (const symbol of account.positions.keys()) if (!out.has(symbol)) out.set(symbol, "holding");
    for (const symbol of plan.symbols() ?? []) if (!out.has(symbol)) out.set(symbol, "plan");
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
      if (!sd.openBook && !isEmptyBook(b)) {
        const q = quoteOf(b);
        if (q.date === ctx.date && q.clock >= "09:25:00" && q.clock < "09:30:00") sd.openBook = b;
      }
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
    // A 排板 still waiting for the open that nobody decided at 09:19:45.
    if (ctx.clock >= "09:20:00") {
      for (const order of liveOrders()) {
        const mem = memOf(order);
        if (!isBoard(order) || mem.decided || mem.openSettled || beijing(new Date(order.record.at)).clock >= "09:20:00") continue;
        mem.decided = true;
        note("undecided", order.record.symbol, "没能在 09:20 前决定排板撤不撤，单子留在竞价里", ctx.at, { symbol: order.record.symbol });
      }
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
    if (symbols.size === 0) return;
    poolCache.askedMs = ctx.at.getTime();
    Promise.resolve()
      .then(() => pool.facts([...symbols]))
      .then((facts) => {
        if (facts instanceof Map) for (const [symbol, fact] of facts) poolCache.facts.set(symbol, fact);
      })
      .catch((e) => log(`paper account: the limit-up pool could not be read: ${e?.message ?? e}`));
  }

  const brokenCountOf = (symbol) => {
    const count = poolCache.facts.get(symbol)?.brokenCount;
    return Number.isInteger(count) ? count : null;
  };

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
  // low went under it while nobody looked (断档后补记).
  function catchUpGap(order, mem, book, ctx) {
    const { record } = order;
    if (!day.gapped || record.side !== "buy" || mem.queue || !(mem.remaining > 0) || isEmptyBook(book)) return;
    if (!(book.quotedMs > (mem.lastQuotedMs ?? -Infinity))) return;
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
    if (liveOn(order, day.date)) cancel(order, "过期", ctx.at);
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
          if (phase === "after") cancel(order, "过期", ctx.at);
          continue;
        }
        if (!mem.closeAuction) {
          sync(order, mem, freezeForClose(record, mem, symDay(record.symbol).preCloseBook, rulesOn(day.date)));
        }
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
    for (let guard = 0; guard <= (position.rules?.list?.length ?? 2); guard += 1) {
      const exit = exitFor(position, {
        date: ctx.date, clock: ctx.clock, phase: ctx.phase, book, state: sd.state,
        auction: AUCTION.has(ctx.phase) ? readAuction(book) : null,
        open: AFTER_0925.has(ctx.phase) ? readOpen(book) : null,
        spent: account.spent, tradingDaysBetween: cal.tradingDaysBetween,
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
    for (const id of ownerCancels) {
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
      intents = plan.intents({ date: ctx.date, clock: ctx.clock, phase: ctx.phase, look: ctx.look, account, state: (symbol) => symDay(symbol).state }) ?? [];
    } catch (e) {
      log(`paper account: the plan's intents failed: ${e?.message ?? e}`);
    }
    for (const intent of intents) {
      try {
        submitBuy(intent, ctx.look);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        log(`paper account: ${e.message}`);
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
        account, date: ctx.date, phase: ctx.phase, venue: spec.venue, book, fresh: ctx.fresh.has(symbol), settings,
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
        else if (!entryHolds({ order: record, book, auction, date: ctx.date, clock: ctx.clock })) why = "这一条的条件不再成立";
      }
      if (why) cancel(order, why, ctx.at);
    }
  }

  const untilOf = (until) => (typeof until === "string" && CLOCK.test(until) ? until : null);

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
      else if (buying && account.controls.stopped) why = "停手";
      else if (buying && ctx.locks?.dailyLocked) why = "日亏损闸锁了";
      else if (buying && ctx.locks?.drawdownLocked) why = "回撤闸锁了";
      else if (mem.expire && ctx.clock >= "09:30:00") why = mem.expire;
      else if (!heldBack && untilOf(record.until) && ctx.clock >= untilOf(record.until)) why = "时间窗到了";
      if (!why) continue;
      // A held order is taken back at any time. In the opening auction only
      // the owner's cancel goes before 09:20; the system's reasons wait for 09:30.
      if (!heldBack && (!cancellable || (ctx.phase === "open-auction" && by !== "owner"))) continue;
      cancel(order, why, ctx.at, by);
    }
  }

  // ---- The looks ----

  function onLook(look) {
    requireStarted();
    if (!account) return;
    const ctx = contextOf(look);
    if (ctx.phase === "unknown" || ctx.phase === "closed") return;
    rollDay(ctx.date);
    if (!ctx.good) {
      if (look.fetched !== false && ctx.phase === "continuous") day.gapped = true;
      decideBoards(ctx); // a 排板 not seen at its decision is cancelled (design §7.11)
      return;
    }
    // Worked out anew: the same look handed in twice finds nothing fresh the second time.
    Object.assign(ctx, { fresh: null, total: null, locks: null });
    freshOf(ctx);
    observe(ctx);
    match(ctx);
    askPool(ctx);
    sells(ctx);
    buys(ctx);
    cancels(ctx);
    remember(ctx);
    takeNotes(ctx);
  }

  // Today's looks again after a restart: day states, the last quote processed,
  // the opening auction's queues and the 09:19:45 decisions. Nothing is matched
  // and nothing recorded.
  function rebuildDay(looks) {
    requireStarted();
    if (!account) return;
    for (const look of looks ?? []) {
      const ctx = contextOf(look, { keep: false });
      if (ctx.phase === "unknown" || ctx.phase === "closed") continue;
      rollDay(ctx.date);
      if (ctx.phase === "open-auction") {
        for (const order of liveOrders()) {
          if (isBoard(order) && ctx.clock >= order.record.checkAt && Date.parse(order.record.at) <= ctx.at.getTime()) memOf(order).decided = true;
        }
      }
      if (!ctx.good) continue;
      freshOf(ctx);
      observe(ctx);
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

  return {
    start() {
      if (started) return this.status();
      started = true;
      settings = readSettings(store.readLines(SETTINGS_FILE).records).values;
      const { records, damaged } = store.readLines(ACCOUNT_FILE);
      if (damaged > 0) {
        error = `账本有 ${damaged} 行读不出来（写到一半断电或崩溃会留下这样的行）。不下新单，也不自己修；要重开账户才能接着用`;
        return this.status();
      }
      try {
        account = foldAccount(records);
        for (const r of records) if (r?.kind === "cancel" && r.by === "owner") ownerCancels.add(r.orderId);
      } catch (e) {
        if (!(e instanceof PaperLedgerError)) throw e;
        account = null;
        error = `账本读不出来：${e.message}。不下新单，也不自己修；要重开账户才能接着用`;
        return this.status();
      }
      if (!account.opened) {
        append({ ...base("open", "open", now()), capitalCents: CAPITAL_CENTS, by: "system", opId: null });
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
      if (day?.date === date) day.gapped = true;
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

    status() {
      return { readable: account !== null, error, opened: account?.opened ?? null };
    },
  };
}

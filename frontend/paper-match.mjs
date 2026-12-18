// Matching for the paper account (design §7.7): what order each way of buying
// and selling places, and how an order meets continuous trading — eating the
// book at most 20% a level, queueing behind a sealed board, the board opening,
// and the pull-back / spike fills of orders resting away from the book — the
// opening and closing call auctions, and held orders going out at 09:30:00.
// Pure; prices are integer cents, quantities shares, fills whole lots.
import { RULES_2026, beijing, cage, lotsDown } from "./exchange-rules.mjs";
import { isEmptyBook, limitsOf, readAuction, readContinuous, readOpen } from "./paper-book.mjs";

const positive = (cents) => Number.isInteger(cents) && cents > 0;
const present = (level) => Boolean(level) && level.price > 0 && level.qty > 0;

// The day's limits; an order cannot be priced without them.
function limitsNeeded(book, rules) {
  const limits = limitsOf(book, rules);
  if (limits.up === null) throw new RangeError(`no limit prices for ${book?.symbol}`);
  return limits;
}

// price x (100 + pct) / 100 rounded down to the cent.
const raisedDown = (price, pct) => Math.floor((price * (100 + pct)) / 100);

/**
 * The order a way of buying places. intent: { method, params }; ctx: { book,
 * auction (readAuction's), open (readOpen's), rules }. null when the price
 * cannot be told yet (no auction price for 竞价买, no open for 开盘买).
 * → { priceCents, venue, releaseAt, until, checkAt, reprice: false }
 */
export function buyOrder(intent, ctx) {
  const params = intent?.params ?? {};
  const rules = ctx?.rules ?? RULES_2026;
  const { up } = limitsNeeded(ctx.book, rules);
  const order = (priceCents, venue, { releaseAt = null, until = null, checkAt = null } = {}) => ({
    priceCents, venue, releaseAt, until, checkAt, reprice: false,
  });
  switch (intent?.method) {
    case "排板":
      return order(up, "auction", { checkAt: "09:19:45", until: params.until ?? "14:50:00" });
    case "竞价买": {
      const price = ctx.auction?.price;
      if (!positive(price)) return null;
      // until only matters when a 一字 open carries it on at the limit (unfilled otherwise, it expires at the open)
      return order(Math.min(raisedDown(price, params.markupPct ?? 2), up), "auction", { until: params.until ?? "14:50:00" });
    }
    case "开盘买": {
      const open = ctx.open?.open;
      if (!positive(open)) return null;
      return order(Math.min(raisedDown(open, params.chasePct ?? 1), up), "held", {
        releaseAt: "09:30:00", until: "09:35:00",
      });
    }
    case "打板":
      return order(up, "continuous", { until: params.windowEnd ?? "14:50:00" });
    case "低吸": {
      const prev = ctx.book.prevClose;
      const price = positive(params.priceCents)
        ? params.priceCents
        : positive(prev) && Number.isFinite(params.prevPct)
          ? Math.floor((prev * (100 + params.prevPct) * 2 + 100) / 200) // half up, as limitPrices
          : null;
      if (!positive(price)) return null;
      return order(price, "continuous", { until: params.windowEnd ?? null });
    }
    default:
      throw new TypeError(`unknown way of buying: ${intent?.method}`);
  }
}

// An immediate sell's price on a book: the cage's low bound, not below the limit down.
function immediateSellPrice(book, rules) {
  const { down } = limitsNeeded(book, rules);
  const low = cage("sell", book, rules);
  return low === null ? down : Math.max(low, down);
}

/**
 * The order a way of selling places. exit: { venue: "auction" | "held" |
 * "immediate" | "take", lineCents?, releaseAt?, until? }; ctx: { book, rules }.
 * The venue comes back as the ledger's (immediate and take are continuous
 * orders, priced differently — preflight M7).
 * → { priceCents, venue, releaseAt, until, checkAt: null, reprice, how }
 */
export function sellOrder(exit, ctx) {
  const rules = ctx?.rules ?? RULES_2026;
  const base = { releaseAt: null, until: exit?.until ?? null, checkAt: null, how: null };
  switch (exit?.venue) {
    case "auction":
      return { ...base, priceCents: limitsNeeded(ctx.book, rules).down, venue: "auction", reprice: false };
    case "held":
      return {
        ...base, priceCents: immediateSellPrice(ctx.book, rules), venue: "held",
        releaseAt: exit.releaseAt ?? "09:30:00", reprice: true,
      };
    case "immediate":
      return { ...base, priceCents: immediateSellPrice(ctx.book, rules), venue: "continuous", reprice: true };
    case "take":
      if (!positive(exit.lineCents)) throw new RangeError(`涨到就卖 needs a line: ${exit.lineCents}`);
      return { ...base, priceCents: exit.lineCents, venue: "continuous", reprice: false, how: "涨到就卖" };
    default:
      throw new TypeError(`unknown sell venue: ${exit?.venue}`);
  }
}

/**
 * One look of continuous trading for an order in the market.
 * order: the ledger's order record ({ side, priceCents, reprice, ... });
 * state: { priceCents, filled, remaining, queue, lastQuotedMs };
 * ctx: { rules, brokenCount: number | null } (the limit-up pool's 炸板 count).
 * Only a later quote than the last one processed is a next look; an all-zero
 * book is not read. A buy queues at the limit up, a sell at the limit down.
 * → { fills: [{ qty, priceCents, how }], state, queue }
 */
export function matchContinuous(order, state, book, ctx = {}) {
  const unchanged = { fills: [], state, queue: state.queue ?? null };
  if (state.closeAuction) return unchanged; // frozen at 14:57 until the close auction settles
  if (!book || !(book.quotedMs > (state.lastQuotedMs ?? -Infinity))) return unchanged;
  if (!(state.remaining > 0)) return unchanged;
  const c = readContinuous(book);
  if (!c) return unchanged;
  const rules = ctx.rules ?? RULES_2026;
  const buying = order.side === "buy";
  const brokenCount = Number.isInteger(ctx.brokenCount) ? ctx.brokenCount : null;
  const fills = [];
  let remaining = state.remaining;
  let priceCents = state.priceCents;
  let queue = null;
  const take = (qty, price, how) => {
    if (qty <= 0) return;
    fills.push({ qty, priceCents: price, how });
    remaining -= qty;
  };

  if (state.queue) {
    // Queued at the limit: the board is sealed (sealed limit down for a sell).
    const stillSealed = buying ? c.sealed : c.sealedDown;
    const sealQty = buying ? c.sealQty : c.downQty;
    const opened = buying ? "炸板时成交" : "开板时成交";
    if (!stillSealed) {
      take(remaining, priceCents, opened);
    } else if (brokenCount !== null && state.queue.brokenCount != null && brokenCount > state.queue.brokenCount) {
      take(remaining, priceCents, opened); // broke and sealed again between looks: the pool shows it
    } else {
      let ahead = state.queue.aheadShares - (book.volume - state.queue.volumeShares);
      take(ahead < 0 ? Math.min(remaining, lotsDown(-ahead, rules)) : 0, priceCents, "排队排到");
      ahead = Math.max(0, Math.min(ahead, sealQty)); // a smaller real first level: someone ahead cancelled
      queue = {
        aheadShares: ahead, volumeShares: book.volume, quotedMs: book.quotedMs,
        brokenCount: brokenCount ?? state.queue.brokenCount ?? null,
      };
    }
  } else {
    if (order.reprice) priceCents = immediateSellPrice(book, rules);
    const { up, down } = limitsOf(book, rules);
    // Eat the other side from its best level to the order's price, 20% of each level.
    const levels = buying ? book.asks : book.bids;
    for (const level of levels) {
      if (remaining <= 0 || !present(level)) break;
      if (buying ? level.price > priceCents : level.price < priceCents) break;
      take(Math.min(remaining, lotsDown((level.qty * 20) / 100, rules)), level.price, buying ? "吃卖盘" : "吃买盘");
    }
    // Design §7.7: only an order resting away from the book (ask1 above a buy,
    // bid1 below a 涨到就卖 line) fills in full on a strict pull-back / spike.
    const restsBelowAsk = !c.ask1 || c.ask1.price > priceCents;
    const restsAboveBid = !c.bid1 || c.bid1.price < priceCents;
    if (remaining > 0) {
      if (buying && c.sealed && priceCents === up) {
        queue = { aheadShares: c.sealQty, volumeShares: book.volume, quotedMs: book.quotedMs, brokenCount };
      } else if (!buying && c.sealedDown && priceCents === down) {
        queue = { aheadShares: c.downQty, volumeShares: book.volume, quotedMs: book.quotedMs, brokenCount };
      } else if (buying && restsBelowAsk && !(priceCents === up && (c.sealed || c.touching))
        && positive(book.last) && book.last < priceCents) {
        take(remaining, priceCents, "回落成交");
      } else if (!buying && order.how === "涨到就卖" && restsAboveBid && !(priceCents === down && c.sealedDown)
        && positive(book.last) && book.last > priceCents) {
        take(remaining, priceCents, "冲高成交");
      }
    }
  }

  const filled = fills.reduce((sum, fill) => sum + fill.qty, 0);
  if (remaining <= 0) queue = null;
  return {
    fills,
    state: { ...state, priceCents, filled: (state.filled ?? 0) + filled, remaining, queue, lastQuotedMs: book.quotedMs },
    queue,
  };
}

// ---- The opening call auction ----

// The limit an order sits at for the auction queue: a buy at the limit up, a
// sell at the limit down; null otherwise.
function atItsLimit(order, priceCents, book, rules = RULES_2026) {
  const { up, down } = limitsOf(book, rules);
  if (order.side === "buy") return up !== null && priceCents === up ? up : null;
  return down !== null && priceCents === down ? down : null;
}

/**
 * One look of the opening auction (09:15–09:25) for an order at its limit (a
 * buy at the limit up, a sell at the limit down). Ahead of it is everything
 * at that limit (matched plus unmatched on its side) the first time the
 * auction price is seen there; before 09:20 a smaller total replaces it
 * (someone ahead cancelled); from 09:20 nobody can cancel and it stays. A look
 * whose auction price is not at the limit, or an all-zero look, shows nothing.
 * The clock is the book's own Beijing quote time. → state (state.auction.aheadShares)
 */
export function trackOpenAuction(order, state, book) {
  if (atItsLimit(order, state.priceCents ?? order.priceCents, book) === null) return state;
  const a = readAuction(book);
  const buying = order.side === "buy";
  if (!a || !(buying ? a.atLimitUp : a.atLimitDown)) return state;
  const total = a.matched + (buying ? a.unmatchedBuy : a.unmatchedSell);
  if (state.auction?.aheadShares == null) return { ...state, auction: { aheadShares: total } };
  if (beijing(book.quotedMs).clock < "09:20:00") return { ...state, auction: { aheadShares: Math.min(state.auction.aheadShares, total) } };
  return state;
}

/**
 * The opening auction's result at the first look after 09:25. A buy above the
 * open (a sell below it) fills in full at the open (竞价成交). An order at its
 * limit when the open is 一字 there queues: the auction volume past what is
 * ahead is its turn (竞价排到); what is left carries on into continuous
 * trading behind what is still ahead. Ahead, never seen at the limit in the
 * auction, is the auction volume plus the first level left at the limit (last
 * in line). Anything else (at the open, below it) fills nothing and expires.
 * An all-zero look settles nothing yet (pending): the next readable look does.
 * state is the order's next state: filled and remaining after the fills, the
 * carry as its queue, the auction tracking cleared, lastQuotedMs this look's.
 * → { fills, carry: null | { aheadShares, volumeShares, quotedMs }, expire, why, state, pending? }
 */
export function settleOpenAuction(order, state, book, rules = RULES_2026) {
  if (!book || isEmptyBook(book)) return { fills: [], carry: null, expire: false, why: null, state, pending: true };
  const result = settledOpen(order, state, book, rules);
  const filled = result.fills.reduce((sum, fill) => sum + fill.qty, 0);
  const { auction, ...rest } = state;
  const next = {
    ...rest,
    filled: (state.filled ?? 0) + filled,
    remaining: state.remaining - filled,
    queue: result.carry ? { ...result.carry, brokenCount: null } : null,
    lastQuotedMs: book.quotedMs,
  };
  return { ...result, state: next };
}

function settledOpen(order, state, book, rules) {
  const o = readOpen(book);
  if (!o) return { fills: [], carry: null, expire: true, why: "没开盘" };
  const buying = order.side === "buy";
  const priceCents = state.priceCents ?? order.priceCents;
  const remaining = state.remaining;
  if (!(remaining > 0)) return { fills: [], carry: null, expire: false, why: null };
  if (buying ? priceCents > o.open : priceCents < o.open) {
    return { fills: [{ qty: remaining, priceCents: o.open, how: "竞价成交" }], carry: null, expire: false, why: null };
  }
  const oneWordHere = buying ? o.oneWord : o.oneWordDown;
  if (oneWordHere && atItsLimit(order, priceCents, book, rules) === o.open) {
    const ahead = state.auction?.aheadShares ?? o.volume + (buying ? o.sealQty : o.downQty);
    const mine = Math.min(remaining, lotsDown(Math.max(0, o.volume - ahead), rules));
    const fills = mine > 0 ? [{ qty: mine, priceCents, how: "竞价排到" }] : [];
    const carry = remaining - mine > 0
      ? { aheadShares: Math.max(0, ahead - o.volume), volumeShares: o.volume, quotedMs: book.quotedMs }
      : null;
    return { fills, carry, expire: false, why: null };
  }
  return { fills: [], carry: null, expire: true, why: "竞价没成交" };
}

// ---- Held orders going out at 09:30:00 (or 13:00:00) ----

/**
 * A held order goes out at 09:30:00 (13:00:00). The cage is the last book
 * before it (what the auction left), or the first look after it when that one
 * cannot be read. A sell that reprices takes max(cage low, limit down) of that
 * book; any other order over the cage is not placed. lastQuotedMs is the
 * quote time of the last book before the release, so the first look at or
 * after it matches the order (preflight M11), even the look that priced it;
 * with no book before the release, 1 ms before the first look's.
 * → { ok: true, priceCents, lastQuotedMs } | { ok: false, why }
 */
export function releaseHeld(order, preOpenBook, firstBook, rules = RULES_2026) {
  const readable = (b) => Boolean(b) && !isEmptyBook(b);
  const priceBook = readable(preOpenBook) ? preOpenBook : readable(firstBook) ? firstBook : null;
  if (!priceBook) return { ok: false, why: "看不到盘口" };
  const lastQuotedMs = Number.isFinite(preOpenBook?.quotedMs) ? preOpenBook.quotedMs
    : Number.isFinite(firstBook?.quotedMs) ? firstBook.quotedMs - 1 : null;
  if (order.side === "sell" && order.reprice) {
    return { ok: true, priceCents: immediateSellPrice(priceBook, rules), lastQuotedMs };
  }
  const bound = cage(order.side, priceBook, rules);
  const over = bound !== null && (order.side === "buy" ? order.priceCents > bound : order.priceCents < bound);
  if (over) return { ok: false, why: "超出有效申报范围" };
  return { ok: true, priceCents: order.priceCents, lastQuotedMs };
}

// ---- The closing call auction ----

/**
 * The moment 14:57 comes: the order stops matching until the close auction
 * settles (matchContinuous leaves a frozen state alone, and no queue shrinks).
 * An order at its limit not yet queued joins behind that side's quantity at
 * the limit on the last continuous look, 0 when there is none (plan rule 16).
 * An all-zero last look shows nothing, so no queue is made from it: the order
 * then settles as one not queued (equal to the close fills nothing).
 * → state with closeAuction: true
 */
export function freezeForClose(order, state, lastContinuousBook, rules = RULES_2026) {
  const priceCents = state.priceCents ?? order.priceCents;
  let queue = state.queue ?? null;
  if (!queue && state.remaining > 0 && lastContinuousBook && !isEmptyBook(lastContinuousBook)
    && atItsLimit(order, priceCents, lastContinuousBook, rules) !== null) {
    const side = order.side === "buy" ? lastContinuousBook.bids : lastContinuousBook.asks;
    const level = (side ?? []).find((l) => l?.price === priceCents && l.qty > 0);
    queue = {
      aheadShares: level ? level.qty : 0,
      volumeShares: lastContinuousBook.volume,
      quotedMs: lastContinuousBook.quotedMs,
      brokenCount: null,
    };
  }
  return { ...state, queue, closeAuction: true };
}

/**
 * The close auction's result at the first look after 15:00: the last is the
 * close, and the volume past volumeBefore (the last look before 15:00) is the
 * auction's. Queued at its limit with the close still there: the auction
 * volume past what is ahead is its turn (竞价排到); with the close off the
 * limit (the board knocked open), all of it at the close. Not queued: a buy
 * strictly above the close (a sell strictly below) fills in full at the close
 * (竞价成交); equal fills nothing. A look before 15:00 settles nothing.
 * → { fills }
 */
export function settleCloseAuction(order, state, volumeBefore, afterBook, rules = RULES_2026) {
  if (!(state.remaining > 0) || !afterBook || !positive(afterBook.last)) return { fills: [] };
  if (!Number.isFinite(afterBook.quotedMs) || beijing(afterBook.quotedMs).clock < "15:00:00") return { fills: [] };
  const close = afterBook.last;
  const buying = order.side === "buy";
  const priceCents = state.priceCents ?? order.priceCents;
  const remaining = state.remaining;
  const all = (how) => ({ fills: [{ qty: remaining, priceCents: close, how }] });
  if (state.queue) {
    if (close !== priceCents) return all("竞价成交");
    const auctionVolume = Math.max(0, afterBook.volume - volumeBefore);
    const mine = Math.min(remaining, lotsDown(Math.max(0, auctionVolume - state.queue.aheadShares), rules));
    return { fills: mine > 0 ? [{ qty: mine, priceCents, how: "竞价排到" }] : [] };
  }
  if (buying ? priceCents > close : priceCents < close) return all("竞价成交");
  return { fills: [] };
}

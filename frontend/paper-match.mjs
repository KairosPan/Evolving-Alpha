// Matching for the paper account (design §7.7): what order each way of buying
// and selling places, and how an order meets continuous trading — eating the
// book at most 20% a level, queueing behind a sealed board, the board opening,
// and the pull-back / spike fills of orders resting away from the book. Pure;
// prices are integer cents, quantities shares, fills whole lots.
import { RULES_2026, cage, lotsDown } from "./exchange-rules.mjs";
import { limitsOf, readContinuous } from "./paper-book.mjs";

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
      return order(Math.min(raisedDown(price, params.markupPct ?? 2), up), "auction");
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

// Reading a Tencent five-level book for the paper account (design §7.5): the
// continuous-trading reading (sealed, touching, sealed limit down), the
// auction reading (bid1 = ask1 = the auction price, the 0.00 second level is
// the unmatched quantity), the open's first look, the day's seal state, and
// the seven conditions. Pure; prices are integer cents, quantities shares.
// A book whose ten levels are all zero (the first moment of an auction, after
// the close, a stock that did not come back) reads as nothing at all.
import { RULES_2026, limitPrices } from "./exchange-rules.mjs";

const positive = (cents) => Number.isInteger(cents) && cents > 0;
const present = (level) => Boolean(level) && level.price > 0 && level.qty > 0;
const levelOrNull = (level) => (present(level) ? { price: level.price, qty: level.qty } : null);

/** The ten levels' prices and quantities are all zero. */
export function isEmptyBook(book) {
  return [...(book?.bids ?? []), ...(book?.asks ?? [])].every((level) => !level?.price && !level?.qty);
}

/** The day's limits: the quote's own, else 10% of the previous close; nulls when neither is there. */
export function limitsOf(book, rules = RULES_2026) {
  if (positive(book?.limitUp) && positive(book?.limitDown)) return { up: book.limitUp, down: book.limitDown };
  return positive(book?.prevClose) ? limitPrices(book.prevClose, rules) : { up: null, down: null };
}

/**
 * The book as continuous trading shows it. null for an all-zero book.
 * sealed: no asks and bid1 at the limit up; touching: not sealed, and the
 * last or ask1 at the limit up; sealedDown: no bids and ask1 at the limit down.
 * sealQty / downQty are bid1's / ask1's quantity when sealed, else 0.
 */
export function readContinuous(book) {
  if (!book || isEmptyBook(book)) return null;
  const { up, down } = limitsOf(book);
  const bid1 = levelOrNull(book.bids[0]);
  const ask1 = levelOrNull(book.asks[0]);
  const noAsks = !book.asks.some(present);
  const noBids = !book.bids.some(present);
  const sealed = up !== null && noAsks && bid1?.price === up;
  const sealedDown = down !== null && noBids && ask1?.price === down;
  const touching = !sealed && up !== null && (book.last === up || ask1?.price === up);
  return {
    sealed,
    sealQty: sealed ? bid1.qty : 0,
    touching,
    sealedDown,
    downQty: sealedDown ? ask1.qty : 0,
    bid1,
    ask1,
  };
}

// The quantity on the levels after the first that are priced 0.00.
const unmatched = (levels) => levels.slice(1).reduce((sum, level) => (level.price === 0 ? sum + level.qty : sum), 0);

/**
 * The book as an auction shows it. null for an all-zero book.
 * price: the auction (virtual) price, bid1 = ask1 (null when neither shows
 * one); matched: the quantity matched at it; unmatchedBuy / unmatchedSell:
 * the 0.00-priced second levels. amountCents = matched x price; sealCents =
 * unmatchedBuy x the limit up when the price is at the limit up, else 0.
 */
export function readAuction(book) {
  if (!book || isEmptyBook(book)) return null;
  const { up, down } = limitsOf(book);
  const [bid, ask] = [book.bids[0], book.asks[0]];
  const price = bid.price > 0 ? bid.price : ask.price > 0 ? ask.price : null;
  const matched = price === null ? 0 : bid.price > 0 ? bid.qty : ask.qty;
  const unmatchedBuy = unmatched(book.bids);
  const unmatchedSell = unmatched(book.asks);
  const atLimitUp = price !== null && price === up;
  const atLimitDown = price !== null && price === down;
  return {
    price,
    matched,
    unmatchedBuy,
    unmatchedSell,
    atLimitUp,
    atLimitDown,
    amountCents: price === null ? 0 : matched * price,
    sealCents: atLimitUp ? unmatchedBuy * up : 0,
    changePct: price !== null && positive(book.prevClose) ? ((price - book.prevClose) * 100) / book.prevClose : null,
  };
}

/**
 * The open from the first look after 09:25. null when there is no open price.
 * volume is the auction's volume; a 一字 open's seal is bid1's quantity at the
 * limit up (ask1's at the limit down for a 一字 limit-down open), else 0.
 */
export function readOpen(book) {
  if (!book || !positive(book.open)) return null;
  const { up, down } = limitsOf(book);
  const oneWord = book.open === up;
  const oneWordDown = book.open === down;
  const bid = book.bids?.[0];
  const ask = book.asks?.[0];
  return {
    open: book.open,
    volume: book.volume,
    oneWord,
    oneWordDown,
    sealQty: oneWord && bid?.price === up ? bid.qty : 0,
    downQty: oneWordDown && ask?.price === down ? ask.qty : 0,
  };
}

const BLANK = Object.freeze({
  sealedOnce: false, sealedNow: false, touchedOnce: false, brokeAt: null, breaks: 0, sealedDownNow: false,
});

const msOf = (at) => (at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(at));

/**
 * The day state of a stock first seen after 09:30. It counts as sealed once
 * when the limit-up pool has it, its 炸板 count is over 0, or today's high is
 * the limit up. Broken by now: brokeAt is this quote's time and breaks at
 * least 1. poolFact: { inUpPool?, brokenCount? } or null.
 */
export function seedDayState(book, poolFact) {
  const { up } = limitsOf(book);
  const brokenCount = Number.isInteger(poolFact?.brokenCount) ? poolFact.brokenCount : null;
  const highAtLimit = up !== null && book.high === up;
  const sealedOnce = Boolean(poolFact?.inUpPool) || brokenCount > 0 || highAtLimit;
  const c = readContinuous(book);
  const sealedNow = c?.sealed ?? false;
  const brokenNow = c !== null && sealedOnce && !sealedNow;
  return {
    sealedOnce,
    sealedNow,
    touchedOnce: sealedOnce || Boolean(c?.sealed || c?.touching),
    brokeAt: brokenNow ? book.quotedMs : null,
    breaks: Math.max(brokenCount ?? 0, brokenNow ? 1 : 0),
    sealedDownNow: c?.sealedDown ?? false,
  };
}

/**
 * The day state after one look in continuous trading. An all-zero book
 * changes nothing (the same state comes back). A sealed board that is not
 * sealed now broke at `at` (epoch ms in brokeAt); sealing again clears brokeAt.
 */
export function nextDayState(state, book, { at }) {
  const c = readContinuous(book);
  if (!c) return state;
  const before = state ?? BLANK;
  const { up } = limitsOf(book);
  const broke = before.sealedNow && !c.sealed;
  return {
    sealedOnce: before.sealedOnce || c.sealed,
    sealedNow: c.sealed,
    touchedOnce: before.touchedOnce || c.sealed || c.touching || (up !== null && book.high === up),
    brokeAt: c.sealed ? null : broke ? msOf(at) : before.brokeAt,
    breaks: before.breaks + (broke ? 1 : 0),
    sealedDownNow: c.sealedDown,
  };
}

const AUCTION_PHASES = new Set(["open-auction", "open-auction-locked"]);
const AFTER_OPEN_PHASES = new Set(["no-orders", "continuous", "lunch", "close-auction", "after"]);

// diff x 100 / base within [min, max] (each bound optional), compared without dividing.
function pctWithin(diff, base, { min, max }) {
  if (min !== undefined && min !== null && diff * 100 < min * base) return false;
  if (max !== undefined && max !== null && diff * 100 > max * base) return false;
  return true;
}

// What the auction conditions read: the live auction before 09:25, the open after.
function auctionView({ phase, auction, open, book }) {
  if (AUCTION_PHASES.has(phase)) {
    if (!auction || auction.price === null) return null;
    return {
      price: auction.price,
      changePct: auction.changePct,
      oneWord: auction.atLimitUp,
      amountCents: auction.amountCents,
      sealCents: auction.sealCents,
    };
  }
  if (AFTER_OPEN_PHASES.has(phase)) {
    if (!open) return null;
    return {
      price: open.open,
      prevClose: book?.prevClose ?? null,
      oneWord: open.oneWord,
      amountCents: (open.volume ?? 0) * open.open,
      sealCents: open.oneWord ? open.sealQty * open.open : 0, // a 一字 open is at the limit up
    };
  }
  return null;
}

/**
 * Whether a condition holds: true, false, or null when it cannot be told.
 * ctx: { phase, book, auction (readAuction's), open (readOpen's), state (DayState) }.
 * openChange, oneWord, auctionAmount and auctionSeal read the auction in the
 * opening auction and the open after 09:25; sealedNow, brokeToday and
 * changeNow only answer in continuous trading. Amounts are in 万 yuan.
 */
export function holds(condition, ctx) {
  const kind = condition?.kind;
  switch (kind) {
    case "openChange": {
      const view = auctionView(ctx);
      if (!view) return null;
      if ("changePct" in view) return view.changePct === null ? null : pctWithin(view.changePct, 100, condition);
      return positive(view.prevClose) ? pctWithin(view.price - view.prevClose, view.prevClose, condition) : null;
    }
    case "oneWord": {
      const view = auctionView(ctx);
      return view ? view.oneWord === Boolean(condition.is) : null;
    }
    case "auctionAmount": {
      const view = auctionView(ctx);
      return view ? view.amountCents >= condition.minWan * 1_000_000 : null;
    }
    case "auctionSeal": {
      const view = auctionView(ctx);
      return view ? view.sealCents >= condition.minWan * 1_000_000 : null;
    }
    case "sealedNow": {
      if (ctx.phase !== "continuous") return null;
      const c = readContinuous(ctx.book);
      return c ? c.sealed : ctx.state ? ctx.state.sealedNow : null;
    }
    case "brokeToday": {
      if (ctx.phase !== "continuous" || !ctx.state) return null;
      return ctx.state.breaks > 0;
    }
    case "changeNow": {
      if (ctx.phase !== "continuous") return null;
      const { last, prevClose } = ctx.book ?? {};
      if (!positive(last) || !positive(prevClose)) return null;
      return pctWithin(last - prevClose, prevClose, condition);
    }
    default:
      throw new TypeError(`unknown condition: ${kind}`);
  }
}

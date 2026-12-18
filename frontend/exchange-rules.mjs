// The exchanges' rules for the paper account (design §7.6, appendix 1): the
// phases of a day, price limits, the price cage of continuous trading, lots,
// the scope of stocks traded, and fees. Pure; money is integer cents, times
// are Beijing's (the host's zone plays no part).
import { isKnownTradingDate } from "./market-calendar.mjs";

// The SSE and SZSE trading rules as revised in 2026, in force from 2026-07-06.
// Rates are [numerator, denominator]; the commission's minimum is per order.
export const RULES_2026 = Object.freeze({
  from: "2026-07-06",
  limitPct: 10,
  lot: 100,
  maxQty: 1_000_000,
  cagePct: 2,
  cageCents: 10,
  commission: Object.freeze([25, 100_000]),
  commissionMinCents: 500,
  transfer: Object.freeze([1, 100_000]),
  stampSell: Object.freeze([5, 10_000]),
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The rules in force on a China calendar date (YYYY-MM-DD). */
export function rulesOn(date) {
  if (typeof date !== "string" || !DATE.test(date)) throw new TypeError(`not a date: ${date}`);
  if (date < RULES_2026.from) throw new RangeError(`no exchange rules before ${RULES_2026.from}: ${date}`);
  return RULES_2026;
}

const BEIJING = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** Beijing's date and clock at an instant. */
export function beijing(at) {
  const when = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(when.getTime())) throw new RangeError(`not a time: ${at}`);
  const part = Object.fromEntries(BEIJING.formatToParts(when).map(({ type, value }) => [type, value]));
  return { date: `${part.year}-${part.month}-${part.day}`, clock: `${part.hour}:${part.minute}:${part.second}` };
}

// A trading day's phases, each from its start time until the next one's.
const PHASES = Object.freeze([
  ["00:00:00", "pre"],
  ["09:15:00", "open-auction"],
  ["09:20:00", "open-auction-locked"],
  ["09:25:00", "no-orders"],
  ["09:30:00", "continuous"],
  ["11:30:00", "lunch"],
  ["13:00:00", "continuous"],
  ["14:57:00", "close-auction"],
  ["15:00:00", "after"],
]);

/**
 * The exchange's phase at `at`. "closed" on a non-trading day, "unknown" on a
 * day the calendar does not cover. `isTrading(date)` answers true/false/null.
 */
export function phaseAt(at, isTrading = isKnownTradingDate) {
  const { date, clock } = beijing(at);
  const trading = isTrading(date);
  if (trading === null || trading === undefined) return "unknown";
  if (!trading) return "closed";
  let phase = PHASES[0][1];
  for (const [start, name] of PHASES) if (clock >= start) phase = name;
  return phase;
}

/** Orders can be cancelled in the opening auction before 09:20 and in continuous trading. */
export function canCancel(phase) {
  return phase === "open-auction" || phase === "continuous";
}

// a * num / den rounded half up, in integers (a, num, den nonnegative).
const roundHalfUp = (a, num, den) => Math.floor((a * num * 2 + den) / (2 * den));

/** The day's limit prices from the previous close, half up to the cent. */
export function limitPrices(prevCloseCents, rules = RULES_2026) {
  return {
    up: roundHalfUp(prevCloseCents, 100 + rules.limitPct, 100),
    down: roundHalfUp(prevCloseCents, 100 - rules.limitPct, 100),
  };
}

const MAIN_BOARD = /^(sh60|sz00)\d{4}$/;

/** Whether a stock is in the account's scope: main board, no ST, not delisting, not newly listed. */
export function inScope({ symbol, name }) {
  if (typeof symbol !== "string" || !MAIN_BOARD.test(symbol)) return { ok: false, why: "不是沪深主板" };
  if (typeof name !== "string" || !name.trim()) return { ok: false, why: "名字读不出来" };
  if (/ST/i.test(name)) return { ok: false, why: "ST 股" };
  if (name.includes("退")) return { ok: false, why: "退市股" };
  if (/^[NC]/.test(name.trim())) return { ok: false, why: "刚上市" };
  return { ok: true, why: null };
}

const SIDES = new Set(["buy", "sell"]);
function side(value) {
  if (!SIDES.has(value)) throw new TypeError(`side must be buy or sell: ${value}`);
  return value;
}
const positive = (cents) => Number.isInteger(cents) && cents > 0;

/**
 * The cage's base price. Buy: ask 1, then bid 1, then the last price, then
 * the previous close; sell: bid 1 first. A level priced 0 does not count.
 * null when none is there.
 */
export function basePrice(sideOf, book) {
  const ask = book.asks?.[0]?.price;
  const bid = book.bids?.[0]?.price;
  const order = side(sideOf) === "buy" ? [ask, bid] : [bid, ask];
  for (const price of [...order, book.last, book.prevClose]) if (positive(price)) return price;
  return null;
}

/**
 * The cage's bound: the highest valid buy price, max(base x 102%, base + 0.10),
 * or the lowest valid sell price, min(base x 98%, base - 0.10), half up to
 * the cent. null when there is no base price.
 */
export function cage(sideOf, book, rules = RULES_2026) {
  const base = basePrice(sideOf, book);
  if (base === null) return null;
  return sideOf === "buy"
    ? Math.max(roundHalfUp(base, 100 + rules.cagePct, 100), base + rules.cageCents)
    : Math.min(roundHalfUp(base, 100 - rules.cagePct, 100), base - rules.cageCents);
}

const VENUES = new Set(["auction", "held", "continuous"]);

/**
 * Whether a limit price is valid. Every venue is bound by the limits (the
 * quote's own, else 10% of the previous close); orders that meet continuous
 * trading ("continuous", and "held" ones that arrive at 09:30) by the cage too.
 */
export function checkPrice(sideOf, priceCents, book, venue, rules = RULES_2026) {
  side(sideOf);
  if (!VENUES.has(venue)) throw new TypeError(`venue must be auction, held or continuous: ${venue}`);
  if (!positive(priceCents)) return { ok: false, why: "价格不是整分" };
  let up = book.limitUp;
  let down = book.limitDown;
  if (!positive(up) || !positive(down)) {
    if (!positive(book.prevClose)) return { ok: false, why: "涨跌停价读不出来" };
    ({ up, down } = limitPrices(book.prevClose, rules));
  }
  if (priceCents > up || priceCents < down) return { ok: false, why: "超出涨跌停" };
  if (venue === "auction") return { ok: true, why: null };
  const bound = cage(sideOf, book, rules);
  if (bound === null) return { ok: false, why: "基准价读不出来" };
  const outside = sideOf === "buy" ? priceCents > bound : priceCents < bound;
  return outside ? { ok: false, why: "超出有效申报范围" } : { ok: true, why: null };
}

/** Shares rounded down to whole lots. */
export function lotsDown(shares, rules = RULES_2026) {
  if (!Number.isFinite(shares) || shares <= 0) return 0;
  return Math.floor(shares / rules.lot) * rules.lot;
}

// The fees of an order whose fills so far come to `amount` cents.
function feesUpTo(sideOf, amount, rules) {
  if (amount <= 0) return { commission: 0, transfer: 0, stamp: 0 };
  return {
    commission: Math.max(rules.commissionMinCents, roundHalfUp(amount, ...rules.commission)),
    transfer: roundHalfUp(amount, ...rules.transfer),
    stamp: sideOf === "sell" ? roundHalfUp(amount, ...rules.stampSell) : 0,
  };
}

/**
 * The fees due on one fill of `fillCents`, after the order's earlier fills
 * came to `beforeCents`: each fee is reckoned on the order's running total,
 * so the 5 yuan minimum is charged once an order.
 */
export function feesFor(sideOf, beforeCents, fillCents, rules = RULES_2026) {
  side(sideOf);
  const before = feesUpTo(sideOf, beforeCents, rules);
  const after = feesUpTo(sideOf, beforeCents + fillCents, rules);
  return {
    commission: after.commission - before.commission,
    transfer: after.transfer - before.transfer,
    stamp: after.stamp - before.stamp,
  };
}

/** All the fees of an order filled in full for `amountCents`: what a buy freezes besides the amount. */
export function worstFees(sideOf, amountCents, rules = RULES_2026) {
  const { commission, transfer, stamp } = feesFor(sideOf, 0, amountCents, rules);
  return commission + transfer + stamp;
}

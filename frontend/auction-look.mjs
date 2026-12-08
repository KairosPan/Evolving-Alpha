// What 9:25 says (the owner's table, 2026-12-08): the indices' auction, and
// how the previous trading day's limit-up stocks opened. Read from quotes
// only: the opening price is the auction's price and does not change during
// the day, so a look taken late still reads the auction. Before 9:25 there is
// no opening price yet; the live (indicative) price stands in, marked as not
// settled.

export const AUCTION_INDICES = Object.freeze([["sh000001", "上证指数"], ["sz399001", "深证成指"], ["sz399006", "创业板指"]]);
const PER_REQUEST = 100;
const TIMELY = new Set(["current", "close"]);

const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
// Half up to the cent, binary noise dropped first.
const cents = (value) => Math.round(Number((value * 100).toPrecision(12))) / 100;

/**
 * The day's limit-up price from the previous close: 20% for ChiNext and STAR,
 * 5% for an ST name, 10% otherwise; null without a usable close.
 */
export function limitUpPrice(symbol, name, previousClose) {
  if (!positive(previousClose)) return null;
  const rate = /^(sz30[01]|sh68[89])/.test(symbol) ? 0.2 : /ST/i.test(name ?? "") ? 0.05 : 0.1;
  return cents(previousClose * (1 + rate));
}

// A quote's auction price: the opening price once there is one, else the live one.
function priced(quote) {
  if (!quote || !TIMELY.has(quote.quality) || !positive(quote.previousClose)) return null;
  if (positive(quote.open)) return { price: quote.open, settled: true, previousClose: quote.previousClose };
  return positive(quote.last) ? { price: quote.last, settled: false, previousClose: quote.previousClose } : null;
}
const changeOf = ({ price, previousClose }) => (price / previousClose - 1) * 100;

async function quoteAll(quotes, symbols) {
  const bySymbol = new Map();
  for (let start = 0; start < symbols.length; start += PER_REQUEST) {
    try {
      const answer = await quotes(symbols.slice(start, start + PER_REQUEST));
      for (const quote of answer?.quotes ?? []) if (typeof quote?.symbol === "string") bySymbol.set(quote.symbol, quote);
    } catch { /* these are left without a quote */ }
  }
  return bySymbol;
}

/**
 * The auction's figures. `quotes` is market.quotes; `members` the previous
 * trading day (`date`)'s limit-up stocks, or null when they are not known.
 * Answers { auction: { indices, yesterday }, complete, missing }.
 */
export async function readAuction({ quotes, members, date }) {
  const symbols = [...AUCTION_INDICES.map(([symbol]) => symbol), ...(members ?? []).map((member) => member.symbol)];
  const indexQuotes = await quoteAll(quotes, symbols.slice(0, AUCTION_INDICES.length));
  const memberQuotes = members ? await quoteAll(quotes, symbols.slice(AUCTION_INDICES.length)) : new Map();
  const missing = [];

  const indices = AUCTION_INDICES.map(([symbol, name]) => {
    const at = priced(indexQuotes.get(symbol));
    return { symbol, name, changePercent: at ? changeOf(at) : null, settled: Boolean(at?.settled) };
  });
  if (!indices.every((index) => index.settled)) missing.push("指数的竞价");

  // Once the indices have opened the auction is over: a stock still without an
  // opening price (suspended, say) is left out and named, not waited for.
  const over = indices.every((index) => index.settled);
  let yesterday = null;
  if (!members) missing.push("上一交易日的涨停池");
  else {
    const all = members.map((member) => ({ member, at: priced(memberQuotes.get(member.symbol)) })).filter((item) => item.at);
    const read = over ? all.filter((item) => item.at.settled) : all;
    const changes = read.map((item) => changeOf(item.at));
    const settled = over || (read.length > 0 && read.every((item) => item.at.settled));
    yesterday = {
      date, count: members.length, quoted: read.length,
      avg: changes.length ? changes.reduce((sum, value) => sum + value, 0) / changes.length : null,
      up: read.filter((item) => item.at.price > item.at.previousClose).length,
      down: read.filter((item) => item.at.price < item.at.previousClose).length,
      flat: read.filter((item) => item.at.price === item.at.previousClose).length,
      sealed: settled ? read.filter(({ member, at }) => Math.abs(at.price - (limitUpPrice(member.symbol, member.name, at.previousClose) ?? Infinity)) < 0.005).length : null,
      settled,
    };
    if (all.length < members.length) missing.push(`${members.length - all.length} 只没有报价`);
    if (read.length < all.length) missing.push(`${all.length - read.length} 只没有开盘价`);
  }
  const complete = over && yesterday !== null && yesterday.quoted > 0;
  return { auction: { indices, yesterday }, complete, missing };
}

// The evidence a plan round reads (design §7.4): frozen when the round starts
// and kept with its output. Pure: the caller reads the files and the books and
// hands them in; nothing here reads a file or the clock.
//
// Every item the model may cite carries its id in an `id` field — M (market:
// closes, then today's looks), L and L-n (lines and their members), Q (auction
// stocks), A and A-n (the account; its positions, today's orders, the recent
// closed), N (news), R (the owner's rules), J (the judgment, its own item ids
// kept), C (cards), and the book's own P-numbers; QA is the 09:25 auction look.
// Ids that records carry themselves (looks, orders, the last plan's buys) are
// not evidence ids: they are dropped or renamed (orderId, buyId), so the id set
// rebuilt from the JSON (evidenceIds) is the evidence's own `ids` (preflight S17).
//
// Size (preflight S18): 200 KB is the ceiling; each round trims to its budget —
// close/pre/midday 120 KB, auction 60 KB — dropping the oldest news first, then
// the book from its end, then members from the end of the longest line (each
// line keeps its first). `trimmed` counts everything left out, caps included.
//
// The owner's real trades (trades.jsonl) never get in: only the keys named
// here are read, and the account is the paper account's view.
import { inScope, limitPrices } from "./exchange-rules.mjs";
import { ROUNDS, evidenceIds } from "./plan-contract.mjs";

export { evidenceIds };

export const MAX_EVIDENCE_BYTES = 200 * 1024;
/** What each round trims to: the auction round has 140 s, so it reads less. */
export const ROUND_BUDGET_BYTES = Object.freeze({ close: 120 * 1024, pre: 120 * 1024, auction: 60 * 1024, midday: 120 * 1024 });
export const BOOK_WORDS = /买点|卖点|竞价|打板|排板|低吸|半路|止损|卖出|买入|开盘|封单/;
export const MAX_LINES = 8;
export const MAX_MEMBERS = 12;
export const MAX_NEWS = 60;
export const MAX_BOOK = 120;
export const MAX_CLOSED = 10;
export const MAX_CLOSES = 5;
const AUCTION_MAX_MEMBERS = 6;
const AUCTION_MAX_BOOK = 30;
// 葵花宝典 (paragraphs 452–646) and 龙头与接力 (647–1296). Written without the P so the in-app scan (memory-book) does not count them as cited.
const BOOK_FIRST = 452;
const BOOK_LAST = 1296;
const PARAGRAPH_ID = /^P(\d{4})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// What of the paper account's view (paper-view) the model reads, besides positions and orders.
const ACCOUNT_KEYS = ["today", "asOf", "readable", "capitalCents", "totalCents", "cashCents", "availableCents", "positionPct", "todayPct", "totalPct", "closedCount", "stopped", "notices"];

const list = (value) => (Array.isArray(value) ? value : []);
const isText = (value) => typeof value === "string";
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * A JSON-safe copy: Maps become objects, Sets arrays, Dates ISO text; `id`
 * keys are left out (a record's own id is not an evidence id) unless keepIds.
 */
function copyOf(value, keepIds = false) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value) || value instanceof Set) return [...value].map((item) => copyOf(item, keepIds));
  if (value instanceof Map) return copyOf(Object.fromEntries(value), keepIds);
  if (typeof value !== "object") return null;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if ((key === "id" && !keepIds) || item === undefined || typeof item === "function") continue;
    out[key] = copyOf(item, keepIds);
  }
  return out;
}

/** The book paragraphs the model reads: 葵花宝典 and 龙头与接力 (paragraphs 452–1296) that speak of buying and selling, at most 120. */
export function bookParagraphs(paragraphs) {
  return list(paragraphs)
    .filter((p) => isText(p?.id) && isText(p.text) && PARAGRAPH_ID.test(p.id))
    .filter((p) => {
      const n = Number(PARAGRAPH_ID.exec(p.id)[1]);
      return n >= BOOK_FIRST && n <= BOOK_LAST && BOOK_WORDS.test(p.text);
    })
    .slice(0, MAX_BOOK)
    .map((p) => ({ id: p.id, text: p.text }));
}

// The three identities of a stock in a line: the owner's (full text), the model's last answer, the rule's.
function identitiesOf(identities, symbol) {
  const found = identities instanceof Map ? identities.get(symbol) : isObject(identities) ? identities[symbol] : null;
  const one = (value) => (isText(value) && value.trim() !== "" ? value : null);
  return { owner: one(found?.owner), model: one(found?.model), rule: one(found?.rule) };
}

function stocksOf(stocks) {
  const entries = stocks instanceof Map ? [...stocks] : isObject(stocks) ? Object.entries(stocks) : [];
  const out = {};
  for (const [symbol, stock] of entries) {
    const name = isText(stock?.name) ? stock.name : null;
    const prev = Number.isInteger(stock?.prevCloseCents) && stock.prevCloseCents > 0 ? stock.prevCloseCents : null;
    const limits = prev === null ? null : limitPrices(prev);
    out[symbol] = { name, prevCloseCents: prev, limitUpCents: limits?.up ?? null, limitDownCents: limits?.down ?? null, inScope: inScope({ symbol, name }).ok };
  }
  return out;
}

// An order as the model reads it: its own id kept as orderId.
const orderOf = (order) => ({ ...(isText(order?.id) ? { orderId: order.id } : {}), ...copyOf(order) });

function accountOf(account, input) {
  if (!isObject(account)) return null;
  const out = {};
  for (const key of ACCOUNT_KEYS) if (key in account) out[key] = copyOf(account[key]);
  out.positions = list(account.positions).map((position) => copyOf(position));
  out.orders = list(account.orders).map(orderOf);
  out.closed = list(input.closed ?? account.closed).map((item) => copyOf(item));
  out.settings = copyOf(input.settings ?? account.settings);
  out.locks = copyOf(input.locks ?? account.locks);
  return out;
}

// The last plan (the pre-open version) the auction round revises; its buys' ids kept as buyId.
function previousOf(previous) {
  if (!isObject(previous)) return null;
  const out = copyOf(previous);
  if (Array.isArray(previous.buys)) out.buys = previous.buys.map((buy, i) => ({ ...(isText(buy?.id) ? { buyId: buy.id } : {}), ...out.buys[i] }));
  return out;
}

// Puts the ids on, from position: called again after every trim so they stay 1, 2, 3….
function number(e) {
  const withId = (id, item) => {
    const { id: _, ...rest } = item;
    return { id, ...rest };
  };
  const market = [...e.market.closes, ...e.market.today].map((item, i) => withId(`M${i + 1}`, item));
  e.market.closes = market.slice(0, e.market.closes.length);
  e.market.today = market.slice(e.market.closes.length);
  e.lines = e.lines.map((line, i) => withId(`L${i + 1}`, { ...line, members: line.members.map((m, j) => withId(`L${i + 1}-${j + 1}`, m)) }));
  if (e.auction) e.auction.stocks = e.auction.stocks.map((stock, i) => withId(`Q${i + 1}`, stock));
  if (e.account) {
    const parts = ["positions", "orders", "closed"];
    let n = 0;
    for (const part of parts) e.account[part] = e.account[part].map((item) => withId(`A-${(n += 1)}`, item));
  }
  e.news = e.news.map((item, i) => withId(`N${i + 1}`, item));
  e.rules.owner = e.rules.owner.map((item, i) => withId(`R${i + 1}`, item));
  e.rules.cards = e.rules.cards.map((item, i) => withId(`C${i + 1}`, item));
}

// Trims e (numbered) to `budget` bytes: news (oldest first), then the book (from its end), then
// members (the longest line's last, each line keeping its first). Returns the bytes left.
function trim(e, budget, trimmed) {
  const count = (key) => { trimmed[key] = (trimmed[key] ?? 0) + 1; };
  let total = bytesOf(e);
  while (total > budget) {
    let cut = false;
    while (total > budget && e.news.length > 0) {
      total -= bytesOf(e.news.shift()) + 1;
      count("news");
      cut = true;
    }
    while (total > budget && e.rules.book.length > 0) {
      total -= bytesOf(e.rules.book.pop()) + 1;
      count("book");
      cut = true;
    }
    while (total > budget) {
      const longest = e.lines.reduce((best, line) => (line.members.length > (best?.members.length ?? 1) ? line : best), null);
      if (!longest) break;
      total -= bytesOf(longest.members.pop()) + 1;
      count("members");
      cut = true;
    }
    number(e);
    total = bytesOf(e);
    if (!cut) break;
  }
  return total;
}

/**
 * The evidence of one plan round (v 1). input: { date (the target trading
 * day), round, at (ISO), market: { closes, today }, lines: [{ name, tags,
 * catalysts, counts, members, answer, identities: Map<symbol, { owner, model,
 * rule }> }], forecast, auction: { look, stocks, orders, previous } (read only
 * in the auction round), account (the paper account's view), closed, settings,
 * locks, news: [{ time, title }], rules: { owner: [text], judgment, cards,
 * book: [{ id, text }] }, stocks: Map<symbol, { name, prevCloseCents }>,
 * ownerVoided: [symbol], missing: [what could not be read] }.
 * → the evidence, with the full id set as a non-enumerable `ids`. Throws a
 * RangeError when it cannot be trimmed under MAX_EVIDENCE_BYTES.
 */
export function buildPlanEvidence(input) {
  const { date, round, at } = input ?? {};
  if (!ROUNDS.includes(round)) throw new TypeError(`unknown round: ${round}`);
  if (!isText(date) || !DATE.test(date)) throw new TypeError(`not a date: ${date}`);
  const auctionRound = round === "auction";
  const trimmed = {};
  const leaveOut = (key, n) => { if (n > 0) trimmed[key] = (trimmed[key] ?? 0) + n; };
  const capped = (items, max, key, { newest = false } = {}) => {
    leaveOut(key, items.length - max);
    return newest ? items.slice(Math.max(0, items.length - max)) : items.slice(0, max);
  };

  const closes = list(input.market?.closes);
  const memberCap = auctionRound ? AUCTION_MAX_MEMBERS : MAX_MEMBERS;
  const lines = capped(list(input.lines), MAX_LINES, "lines").map((line) => ({
    name: isText(line?.name) ? line.name : "",
    tags: copyOf(list(line?.tags)),
    catalysts: copyOf(list(line?.catalysts)),
    counts: copyOf(list(line?.counts)),
    answer: copyOf(line?.answer),
    members: capped(list(line?.members), memberCap, "members").map((m) => ({ ...copyOf(m), identities: identitiesOf(line.identities, m?.symbol) })),
  }));

  const account = accountOf(input.account, input);
  if (account) account.closed = capped(account.closed, MAX_CLOSED, "closed", { newest: true });

  const news = list(input.news).filter((item) => isText(item?.title))
    .map((item) => ({ time: isText(item.time) ? item.time : "", title: item.title }))
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));

  const book = list(input.rules?.book).filter((p) => isText(p?.id) && PARAGRAPH_ID.test(p.id) && isText(p.text)).map((p) => ({ id: p.id, text: p.text }));
  const auction = auctionRound && isObject(input.auction)
    ? {
      look: copyOf(input.auction.look),
      stocks: list(input.auction.stocks).map((stock) => copyOf(stock)),
      orders: list(input.auction.orders).map(orderOf),
      previous: previousOf(input.auction.previous),
    }
    : null;

  const evidence = {
    v: 1,
    date,
    round,
    at: isText(at) ? at : null,
    market: { closes: capped(closes, MAX_CLOSES, "closes", { newest: true }).map((c) => copyOf(c)), today: list(input.market?.today).map((look) => copyOf(look)) },
    lines,
    forecast: copyOf(input.forecast),
    auction,
    account,
    news: capped(news, MAX_NEWS, "news", { newest: true }),
    rules: {
      owner: list(input.rules?.owner).filter(isText).map((text) => ({ text })),
      judgment: copyOf(input.rules?.judgment, true),
      cards: list(input.rules?.cards).map((card) => copyOf(card)),
      book: capped(book, auctionRound ? AUCTION_MAX_BOOK : MAX_BOOK, "book"),
    },
    stocks: stocksOf(input.stocks),
    ownerVoided: list(input.ownerVoided).filter(isText),
    missing: list(input.missing).filter(isText),
    trimmed,
  };
  number(evidence);
  const bytes = trim(evidence, ROUND_BUDGET_BYTES[round], trimmed);
  if (bytes > MAX_EVIDENCE_BYTES)
    throw new RangeError(`证据裁到底还有 ${Math.ceil(bytes / 1024)} KB，超过 200 KB 的上限`);
  Object.defineProperty(evidence, "ids", { value: evidenceIds(evidence), enumerable: false });
  return evidence;
}

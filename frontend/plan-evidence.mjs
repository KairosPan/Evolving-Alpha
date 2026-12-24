// The evidence a plan round reads (design §7.4): frozen when the round starts
// and kept with its output. Pure: the caller reads the files and the books and
// hands them in; nothing here reads a file or the clock.
//
// Every item the model may cite carries its id in an `id` field — M (market:
// closes, then today's looks), L and L-n (lines and their members), U (the
// market's limit-up stocks, on a line's list or not), Q (auction
// stocks), A and A-n (the account; its positions, today's orders, the recent
// closed), N (news), R (the owner's rules), J (the judgment, its own item ids
// kept), C (cards), and the book's own P-numbers; QA is the 09:25 auction look.
// Ids that records carry themselves (looks, orders, the last plan's buys) are
// not evidence ids: they are dropped or renamed (orderId, buyId), so the id set
// rebuilt from the JSON (evidenceIds) is the evidence's own `ids` (preflight S17).
//
// Size (2026-12-24, the owner: no limits): a round reads all there is — every
// line, member, kept flash and book paragraph — about 200 KB. Before, each round
// had a budget (120 KB, the auction 60 KB) and caps on every list, and most
// rounds lost their news and book to them. Only what the model can hold bounds it
// now: past EVIDENCE_BUDGET_BYTES the oldest news goes first, then the book from
// its end, then the lowest limit-ups, then members the least important first and the leaders last (each line
// keeps one), then today's oldest looks, then the last plan's reasons. `trimmed`
// counts everything left out; `size` says whether the evidence is still over. A line's members
// come in order of importance (byImportance), each day of theirs written with
// only what it says (dayOf); after its days a member may carry its numbers from
// its quote (plan-evidence-input todayOf), cut with it: of today so far in the
// auction and midday rounds (`today`), of the last closed day in the close and
// pre rounds (`atClose`: that day's bar may not be read yet — on 2026-12-21 the
// close round had it for none of its 86 members).
//
// The owner's real trades (trades.jsonl) never get in: only the keys named
// here are read, and the account is the paper account's view.
import { beijing, inScope, limitPrices, rulesOn } from "./exchange-rules.mjs";
import { ROUNDS, SYMBOL as STOCK_CODE, evidenceIds, ownerIdentityIn } from "./plan-contract.mjs";

export { evidenceIds };

/** Past this the evidence is refused: what the CLI hands the model at once (131,072 tokens, as it counts them four bytes each), the format's own text with it. */
export const MAX_EVIDENCE_BYTES = 500 * 1024;
/**
 * Past this it is trimmed, in every round: what the model can read and still have room to think and write. Its
 * window is 272,000 tokens, of which the CLI keeps a tenth back; 215 KB of this was 78,000 of them (2026-12-24),
 * so this is about 145,000. All there is comes to 200 to 250 KB.
 */
export const EVIDENCE_BUDGET_BYTES = 400 * 1024;
export const BOOK_WORDS = /买点|卖点|竞价|打板|排板|低吸|半路|止损|卖出|买入|开盘|封单/;
export const MAX_CLOSED = 10;
export const MAX_CLOSES = 5;
/** The rounds whose stocks carry their numbers of today (`today`); in the others they carry the last closed day's (`atClose`). */
export const TODAY_ROUNDS = Object.freeze(new Set(["auction", "midday"]));
// Which of the two a round writes: a stock's other one, if handed in, is left out.
const numbersOf = (item, round) => {
  const key = TODAY_ROUNDS.has(round) ? "today" : "atClose";
  return isObject(item?.[key]) ? { [key]: item[key] } : {};
};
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

/** The book paragraphs the model reads: 葵花宝典 and 龙头与接力 (paragraphs 452–1296) that speak of buying and selling. */
export function bookParagraphs(paragraphs) {
  return list(paragraphs)
    .filter((p) => isText(p?.id) && isText(p.text) && PARAGRAPH_ID.test(p.id))
    .filter((p) => {
      const n = Number(PARAGRAPH_ID.exec(p.id)[1]);
      return n >= BOOK_FIRST && n <= BOOK_LAST && BOOK_WORDS.test(p.text);
    })
    .map((p) => ({ id: p.id, text: p.text }));
}

// The three identities of a stock in a line: the owner's (full text), the model's last answer, the rule's.
function identitiesOf(identities, symbol) {
  const found = identities instanceof Map ? identities.get(symbol) : isObject(identities) ? identities[symbol] : null;
  const one = (value) => (isText(value) && value.trim() !== "" ? value : null);
  return { owner: one(found?.owner), model: one(found?.model), rule: one(found?.rule) };
}

// A member's day as the plan reads it. The records are role-tracks' daysOf, shared with
// role-days, line-days and who-leads, and left as they are: here an unread day is
// { date, known: false }; a read one always has date, change (2 decimals), close and
// volume, and the rest only when it says something — a flag when true, first, last,
// broken, boardType, turnover (2 decimals) and seal when there, streak above 0, the
// pool's own count (sourceStreak) when it is not streak, gain (1 decimal) when there,
// inWindow when false. Where the day before is the entry before, its close, volume, streak
// and last seal are not repeated; where it is not — a member's first day written, a day
// right after an unread one or one read without a close — the day keeps previousClose and previousVolume, and
// previousStreak (above 0) and previousLast when there. `since` is said once, on the
// member (memberOf).
const DAY_FLAGS = ["sealed", "one", "touched", "down", "downIntraday"];
const DAY_KEYS = new Set([
  "date", "inWindow", "known", ...DAY_FLAGS, "first", "last", "broken", "sourceStreak", "boardType", "change", "close", "previousClose",
  "turnover", "seal", "volume", "previousVolume", "streak", "previousStreak", "previousLast", "gain", "since",
]);
const rounded = (value, places) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);

function dayOf(day, before) {
  if (!isObject(day)) return copyOf(day);
  const date = copyOf(day.date);
  if (day.known === false) return { date, known: false };
  const out = { date };
  const put = (key, value) => { if (value !== null) out[key] = value; };
  if (day.inWindow === false) out.inWindow = false;
  for (const flag of DAY_FLAGS) if (day[flag] === true) out[flag] = true;
  for (const key of ["first", "last", "broken"]) put(key, copyOf(day[key]));
  if (day.sourceStreak !== day.streak) put("sourceStreak", copyOf(day.sourceStreak));
  put("boardType", copyOf(day.boardType));
  out.change = rounded(day.change, 2);
  out.close = copyOf(day.close);
  // The entry before stands in for the day before only when it was read and has a close.
  const alone = !isObject(before) || before.known === false || !Number.isFinite(before.close);
  if (alone) out.previousClose = copyOf(day.previousClose);
  put("turnover", rounded(day.turnover, 2));
  put("seal", copyOf(day.seal));
  out.volume = copyOf(day.volume);
  if (alone) out.previousVolume = copyOf(day.previousVolume);
  if (Number.isFinite(day.streak) && day.streak > 0) out.streak = day.streak;
  if (alone && Number.isFinite(day.previousStreak) && day.previousStreak > 0) out.previousStreak = day.previousStreak;
  if (alone) put("previousLast", copyOf(day.previousLast));
  put("gain", rounded(day.gain, 1));
  // What else a day may come to carry goes in as it is.
  for (const [key, value] of Object.entries(copyOf(day))) if (!DAY_KEYS.has(key)) out[key] = value;
  return out;
}

// A member as the plan reads it: its days by dayOf, the theme's ignition day (`since`, on
// each day from it on) said once on the member and left out when there is none, its numbers
// from its quote after its days (numbersOf), and the three identities.
function memberOf(member, identities, round) {
  const { today, atClose, ...out } = isObject(member) ? copyOf(member) : {};
  const now = numbersOf({ today, atClose }, round);
  if (!Array.isArray(member?.days)) return { ...out, ...now, identities };
  const { days: _, ...rest } = out;
  const since = member.days.findLast((day) => isText(day?.since))?.since;
  return { ...rest, ...(since ? { since } : {}), days: member.days.map((day, i) => dayOf(day, member.days[i - 1])), ...now, identities };
}

// How much a member matters to the plan. 0, the leaders: the rule's 领涨, or one of the
// leading identities in the model's answer or the owner's text (plan-contract reads the
// owner's word, as for ownerDiffers). 1: sealed or touched on one of its last two read days,
// or called one of the near ones. 2: the rest.
const LEADING = new Set(["总龙", "龙头", "卡位", "补涨龙", "活口"]);
const NEAR = new Set(["前总龙", "前龙头", "前补涨龙", "助攻", "还看不出"]);
const readDays = (member) => list(member?.days).filter((day) => isObject(day) && day.known !== false);

function tierOf(member) {
  const { owner, model, rule } = member?.identities ?? {};
  const own = ownerIdentityIn(owner);
  if (rule === "领涨" || LEADING.has(model) || LEADING.has(own)) return 0;
  if (readDays(member).slice(-2).some((day) => day.sealed === true || day.touched === true)) return 1;
  return NEAR.has(model) || NEAR.has(own) ? 1 : 2;
}

// A line's members by tierOf, then the latest read day's streak (highest first), then as listed.
function byImportance(members) {
  const streakOf = (member) => {
    const streak = readDays(member).at(-1)?.streak;
    return Number.isFinite(streak) ? streak : 0;
  };
  return members.map((member, at) => ({ member, at, tier: tierOf(member), streak: streakOf(member) }))
    .sort((a, b) => a.tier - b.tier || b.streak - a.streak || a.at - b.at)
    .map(({ member }) => member);
}

/**
 * A line's members as `round`'s evidence writes them (memberOf), most
 * important first (byImportance). `line`: one of buildPlanEvidence's input
 * lines. The previous closes are asked in this order too (plan-evidence-input).
 */
export function rankedMembers(line, round) {
  return byImportance(list(line?.members).map((m) => memberOf(m, identitiesOf(line?.identities, m?.symbol), round)));
}

// The market's limit-up stocks (plan-evidence-input limitUpsOf), in the order given; `lines`
// are the input's places of the lines their reason was counted in, said here by the lines' ids
// (a line is never dropped, so its place is its number).
function limitUpsOf(limitUps, round) {
  if (!isObject(limitUps)) return null;
  const stocks = list(limitUps.stocks).filter((item) => isText(item?.symbol)).map((item) => {
    const { lines, today, atClose, ...rest } = copyOf(item);
    return { ...rest, ...(list(lines).length ? { lines: lines.map((at) => `L${at + 1}`) } : {}), ...numbersOf({ today, atClose }, round) };
  });
  return { date: copyOf(limitUps.date), ...(isText(limitUps.now) ? { now: limitUps.now } : {}), stocks };
}

// The target day's limits from the last close before it; none for a stock outside the
// account's scope (its board may have other limits, and it is never bought).
function stocksOf(stocks, date) {
  const rules = rulesOn(date);
  const entries = stocks instanceof Map ? [...stocks] : isObject(stocks) ? Object.entries(stocks) : [];
  const out = {};
  for (const [symbol, stock] of entries) {
    const name = isText(stock?.name) ? stock.name : null;
    const prev = Number.isInteger(stock?.prevCloseCents) && stock.prevCloseCents > 0 ? stock.prevCloseCents : null;
    const scoped = inScope({ symbol, name }).ok;
    const limits = prev === null || !scoped ? null : limitPrices(prev, rules);
    out[symbol] = { name, prevCloseCents: prev, limitUpCents: limits?.up ?? null, limitDownCents: limits?.down ?? null, inScope: scoped };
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

// The last plan (the pre-open version) the auction round revises; its buys' ids kept as
// buyId. What it cited were the ids of its own evidence, which mean other things here: its
// refs, its buys' lines and its skips' line targets are left out, so none can be copied.
const LINE_ID = /^L\d+$/;
function previousOf(previous) {
  if (!isObject(previous)) return null;
  const out = copyOf(previous);
  if (Array.isArray(previous.buys)) out.buys = previous.buys.map((buy, i) => {
    const { line: _, ...rest } = out.buys[i] ?? {};
    if (Array.isArray(rest.why)) rest.why = rest.why.map((why) => (isObject(why) ? { text: why.text ?? null } : why));
    return { ...(isText(buy?.id) ? { buyId: buy.id } : {}), ...rest };
  });
  if (Array.isArray(out.skips)) out.skips = out.skips.map((skip) => {
    if (!isObject(skip) || !(isText(skip.target) && LINE_ID.test(skip.target))) return skip;
    const { target: _, ...rest } = skip;
    return rest;
  });
  return out;
}

// The last plan's reasons, for when the evidence is too big: each part keeps what it does.
function dropReasons(previous) {
  if (!isObject(previous)) return false;
  let dropped = false;
  const strip = (item) => {
    if (isObject(item) && "why" in item) {
      delete item.why;
      dropped = true;
    }
  };
  strip(previous.stance);
  for (const part of ["buys", "holds", "skips"]) list(previous[part]).forEach(strip);
  return dropped;
}

// A news time as "YYYY-MM-DD HH:MM" (Beijing) or "YYYY-MM-DD"; null when it cannot be read.
function newsTime(time) {
  if (!isText(time)) return null;
  const local = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(time.trim());
  if (local) return local[2] === undefined ? local[1] : `${local[1]} ${local[2]}:${local[3]}`;
  if (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(time.trim())) return null;
  try {
    const { date, clock } = beijing(time.trim());
    return `${date} ${clock.slice(0, 5)}`;
  } catch {
    return null;
  }
}

/**
 * Every code a plan version names, each once: its buys' and holds' own codes
 * first, then the codes their conditions watch (the buys' require and voidIf,
 * the 竞价卖 conditions in the buys' and holds' exits), then the skips' targets
 * that are codes, not lines. Only well-formed codes (plan-contract's SYMBOL): a
 * malformed one stored in a version is no code. The reader asks their previous
 * closes in this order.
 */
export function planCodes(plan) {
  const codes = [];
  const add = (symbol) => { if (isText(symbol)) codes.push(symbol); };
  const watched = (conditions) => list(conditions).forEach((condition) => add(condition?.symbol));
  const exits = (rules) => list(rules).forEach((rule) => watched(rule?.when));
  const buys = list(plan?.buys);
  const holds = list(plan?.holds);
  buys.forEach((buy) => add(buy?.symbol));
  holds.forEach((hold) => add(hold?.symbol));
  for (const buy of buys) {
    watched(buy?.require);
    watched(buy?.voidIf);
    exits(buy?.exits);
  }
  holds.forEach((hold) => exits(hold?.exits));
  for (const skip of list(plan?.skips)) if (isText(skip?.target) && !LINE_ID.test(skip.target)) add(skip.target);
  return [...new Set(codes)].filter((symbol) => STOCK_CODE.test(symbol));
}

// The codes the evidence names outside `stocks`: the lines' members, the limit-ups, the account's positions,
// orders and last closed trades, the auction's stocks and today's orders, every code the last
// version names (planCodes), the owner's voided codes. `stocks` lists these and nothing else.
function namedCodes(e) {
  const codes = new Set();
  const add = (item) => {
    const symbol = isText(item) ? item : item?.symbol;
    if (isText(symbol)) codes.add(symbol);
  };
  for (const line of e.lines) line.members.forEach(add);
  list(e.limitUps?.stocks).forEach(add);
  for (const part of [e.account?.positions, e.account?.orders, e.account?.closed, e.auction?.stocks, e.auction?.orders]) list(part).forEach(add);
  planCodes(e.auction?.previous).forEach(add);
  e.ownerVoided.forEach(add);
  return codes;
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
  if (e.limitUps) e.limitUps.stocks = e.limitUps.stocks.map((stock, i) => withId(`U${i + 1}`, stock));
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
// the limit-ups (from the end: the lowest boards), then
// members the least important first and the leaders last — every tier 2 (tierOf), then tier 1,
// then tier 0, each time the last of that tier in the line with the most members left, a line
// never losing its last — then today's looks (oldest first), then the last plan's reasons. A
// stock cut takes its stocks entry along unless another part still names the code.
// Returns the bytes left.
function trim(e, budget, trimmed) {
  const count = (key) => { trimmed[key] = (trimmed[key] ?? 0) + 1; };
  // The bytes of a stock's item just taken out, its stocks entry's too when that goes.
  const freed = (item) => {
    let bytes = bytesOf(item) + 1;
    const symbol = item?.symbol;
    if (isText(symbol) && Object.hasOwn(e.stocks, symbol) && !namedCodes(e).has(symbol)) {
      bytes += Buffer.byteLength(`${JSON.stringify(symbol)}:${JSON.stringify(e.stocks[symbol])},`);
      delete e.stocks[symbol];
    }
    return bytes;
  };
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
    while (total > budget && list(e.limitUps?.stocks).length > 0) {
      total -= freed(e.limitUps.stocks.pop());
      count("limitUps");
      cut = true;
    }
    for (const tier of [2, 1, 0]) {
      while (total > budget) {
        let pick = null;
        for (const line of e.lines) {
          if (line.members.length < 2 || (pick && line.members.length <= pick.line.members.length)) continue;
          const at = line.members.findLastIndex((m) => tierOf(m) === tier);
          if (at >= 0) pick = { line, at };
        }
        if (!pick) break;
        total -= freed(pick.line.members.splice(pick.at, 1)[0]);
        count("members");
        cut = true;
      }
    }
    while (total > budget && e.market.today.length > 0) {
      total -= bytesOf(e.market.today.shift()) + 1;
      count("looks");
      cut = true;
    }
    if (total > budget && dropReasons(e.auction?.previous)) {
      trimmed.previousWhy = 1;
      cut = true;
    }
    number(e);
    total = bytesOf(e);
    if (!cut) break;
  }
  return total;
}

// Writes e's size note { bytes, budget, over } with bytes the byte length of e as written, the
// note included; over when e does not fit its budget with a note saying it fits. → bytes.
function writeSize(e, budget) {
  const settle = (over) => {
    let bytes = 0;
    for (let i = 0; i < 8; i++) {
      e.size = { bytes, budget, over };
      const now = bytesOf(e);
      if (now === bytes) break;
      bytes = now;
    }
    return bytes;
  };
  const bytes = settle(false);
  return bytes <= budget ? bytes : settle(true);
}

/**
 * The evidence of one plan round (v 1). input: { date (the target trading
 * day), round, at (ISO), market: { closes, today }, lines: [{ name, tags,
 * catalysts, counts, members, answer, identities: Map<symbol, { owner, model,
 * rule }> }], limitUps: { date, now?, stocks } (plan-evidence-input limitUpsOf;
 * null for none), forecast, auction: { look, stocks, orders, previous } (read only
 * in the auction round), account (the paper account's view), closed, settings,
 * locks, news: [{ time, title }], rules: { owner: [text], judgment, cards,
 * book: [{ id, text }] }, stocks: Map<symbol, { name, prevCloseCents }> with
 * prevCloseCents the last close before `date` (in the close round, today's
 * close), ownerVoided: [symbol], missing: [what could not be read] }.
 * Each line's members come out in order of importance (byImportance), their
 * days compact (dayOf), and after its days a member's numbers from its quote:
 * `today` in the auction and midday rounds, `atClose` in the close and pre
 * rounds. The day records handed in are not changed. `stocks`
 * keeps only the codes the evidence still names (namedCodes), after the trim.
 * `budget`: what it is trimmed to (a smaller one shows the trim in a test).
 * → the evidence, with the full id set as a non-enumerable `ids`, and `size`:
 * { bytes, budget, over } — bytes the evidence's own length as written, this
 * note included (the trim counts the note); over when even trimmed it does
 * not fit the budget with a note saying it fits — bytes is then above
 * the budget, or equal to it in the one case where over: false, a byte longer
 * than over: true, would take it one byte past (the caller logs it). Throws a
 * RangeError when it cannot be trimmed under MAX_EVIDENCE_BYTES.
 */
export function buildPlanEvidence(input, { budget = EVIDENCE_BUDGET_BYTES } = {}) {
  const { date, round, at } = input ?? {};
  if (!ROUNDS.includes(round)) throw new TypeError(`unknown round: ${round}`);
  if (!isText(date) || !DATE.test(date)) throw new TypeError(`not a date: ${date}`);
  if (!isText(at) || !/^\d{4}-\d{2}-\d{2}T/.test(at) || !Number.isFinite(Date.parse(at))) throw new TypeError(`not an ISO time: ${at}`);
  const auctionRound = round === "auction";
  const trimmed = {};
  const leaveOut = (key, n) => { if (n > 0) trimmed[key] = (trimmed[key] ?? 0) + n; };
  const capped = (items, max, key, { newest = false } = {}) => {
    leaveOut(key, items.length - max);
    return newest ? items.slice(Math.max(0, items.length - max)) : items.slice(0, max);
  };

  const closes = list(input.market?.closes);
  const lines = list(input.lines).map((line) => ({
    name: isText(line?.name) ? line.name : "",
    tags: copyOf(list(line?.tags)),
    catalysts: copyOf(list(line?.catalysts)),
    counts: copyOf(list(line?.counts)),
    answer: copyOf(line?.answer),
    members: rankedMembers(line, round),
  }));

  const account = accountOf(input.account, input);
  if (account) account.closed = capped(account.closed, MAX_CLOSED, "closed", { newest: true });

  // News with a time that cannot be read is left out (counted), and news after `at` (a rehearsal's
  // archive has it, a round's cannot); the rest by time, oldest first.
  const titled = list(input.news).filter((item) => isText(item?.title));
  const timed = titled.map((item) => ({ time: newsTime(item.time), title: item.title })).filter((item) => item.time !== null);
  const now = beijing(at);
  const news = timed.filter((item) => item.time <= `${now.date} ${now.clock.slice(0, 5)}`)
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  leaveOut("news", titled.length - timed.length);

  const seen = new Set();
  const book = list(input.rules?.book).filter((p) => isText(p?.id) && PARAGRAPH_ID.test(p.id) && isText(p.text) && !seen.has(p.id) && seen.add(p.id))
    .map((p) => ({ id: p.id, text: p.text }));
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
    at,
    market: { closes: capped(closes, MAX_CLOSES, "closes", { newest: true }).map((c) => copyOf(c)), today: list(input.market?.today).map((look) => copyOf(look)) },
    lines,
    limitUps: limitUpsOf(input.limitUps, round),
    forecast: copyOf(input.forecast),
    auction,
    account,
    news,
    rules: {
      owner: list(input.rules?.owner).filter(isText).map((text) => ({ text })),
      judgment: copyOf(input.rules?.judgment, true),
      cards: list(input.rules?.cards).map((card) => copyOf(card)),
      book,
    },
    stocks: stocksOf(input.stocks, date),
    ownerVoided: list(input.ownerVoided).filter(isText),
    missing: list(input.missing).filter(isText),
    trimmed,
    size: null,
  };
  // Only the codes the evidence names, not any other handed in.
  const named = namedCodes(evidence);
  for (const symbol of Object.keys(evidence.stocks)) if (!named.has(symbol)) delete evidence.stocks[symbol];
  number(evidence);
  // Trimmed with a size note as wide as the real one can be when it fits (bytes with as many
  // digits as the budget, over false), so what fits then still fits with the real note in.
  evidence.size = { bytes: budget, budget, over: false };
  trim(evidence, budget, trimmed);
  const bytes = writeSize(evidence, budget);
  if (bytes > MAX_EVIDENCE_BYTES)
    throw new RangeError(`证据裁到底还有 ${Math.ceil(bytes / 1024)} KB，超过 ${MAX_EVIDENCE_BYTES / 1024} KB 的上限`);
  Object.defineProperty(evidence, "ids", { value: evidenceIds(evidence), enumerable: false });
  return evidence;
}

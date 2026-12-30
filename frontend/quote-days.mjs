// The quotes the morning forecast, the auction check and the score after the
// close read (stage 2C), counted and kept by day. The owner allowed them on
// 2026-12-18: at most seven requests a trading day, each for a hundred codes
// at most, through their own gate (quote-gate.mjs):
// - before 09:15, the closes of the trading day before (`previousClose`),
//   three requests at most;
// - from 09:25, the day's opening prices (`open`), one request;
// - from 15:00, the day's closes (`close`), three requests at most.
// A read for a trading day is sent on that day only (Beijing time), so the
// seven of a trading day are the seven of its calendar day. The score of a
// day that missed its afternoon reads its closes the next trading day before
// 09:15, as that day's `previousClose`: until then the quotes still say the
// day before.
//
// The account of a day is in the cache directory's quotes-<day>.json
// (`asks`). An ask is written down before it is sent, so one that fails
// counts too, and one that cannot be written down is not sent; the file is
// read again before each ask, so two workbenches on one machine count
// together. A quote is kept in the file of the day it is of (`quotes`):
// the closes of the day before read at 08:50 go to that day's file, where
// its own afternoon read put the rest. What is kept for a day and a kind
// (close, opening price) is not read again, whichever purpose read it.
//
// What a quote says is judged as market-service.mjs judges quality, against
// the day wanted rather than the session's: its own time (not over a minute
// ahead of the clock) must fall on that day; a close is a quote from 14:58 on
// (the end of the session) with a price, the close before and a volume (none
// is a suspended stock); an opening price is a quote from 09:25 on (the
// auction's match) with an open. A quote of another day does not count and is
// not kept.
//
// The evening round that asks a model who leads (line-answerer.mjs) takes the
// closes of its day through closesFor, which picks the purpose by the clock.
// A code a whole read gave no close for is not asked for again there: the
// asks of the day are few, and the source has nothing more to say of it.
import { randomUUID } from "node:crypto";
import { fetchQuotes, MAX_SYMBOLS } from "./market-provider.mjs";
import { getMarketSession, isKnownTradingDate, previousTradingDates } from "./market-calendar.mjs";
import { createQuoteGate } from "./quote-gate.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

export const QUOTE_PURPOSES = Object.freeze({
  previousClose: Object.freeze({ asks: 3, kind: "close", label: "上一交易日收盘" }),
  open: Object.freeze({ asks: 1, kind: "open", label: "开盘价" }),
  close: Object.freeze({ asks: 3, kind: "close", label: "当天收盘" }),
});
export const DAY_ASKS = 7;
export const PER_ASK = MAX_SYMBOLS;
export const quotesFile = (date) => `quotes-${date}.json`;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AHEAD_MS = 60_000;
const CLOSE_FROM = "14:58:00";
const OPEN_FROM = "09:25:00";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const positive = (value) => finite(value) && value > 0;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const chinaDate = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
const beijing = (date, hms) => Date.parse(`${date}T${hms}+08:00`);
const QUOTE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

// A real YYYY-MM-DD day (2026-02-30 does not round-trip).
const realDate = (value) => {
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
};
// A quote's own time in milliseconds, or null (market-service's reading).
function timeOf(value) {
  const match = typeof value === "string" ? QUOTE_TIME.exec(value) : null;
  if (!match || !realDate(match[1]) || +match[2] > 23 || +match[3] > 59 || +match[4] > 59) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
// Whether a kept quote is of `date` and from `hms` (Beijing) on.
const ofDateFrom = (entry, date, hms) => {
  const ms = timeOf(entry?.quotedAt);
  return ms !== null && chinaDate(ms) === date && ms >= beijing(date, hms);
};

/**
 * What is kept of a quote (fetchQuotes' shape) for `date`: { name, last,
 * previousClose, open, volumeShares, quotedAt }, or null when its own time is
 * not on `date`, is over a minute after `nowMs`, or it has no price.
 */
export function keptQuoteOf(quote, date, nowMs) {
  const ms = timeOf(quote?.quotedAt);
  if (ms === null || ms - nowMs > AHEAD_MS || chinaDate(ms) !== date || !positive(quote.last)) return null;
  return {
    name: typeof quote.name === "string" && quote.name.trim() ? quote.name.trim() : null,
    last: quote.last,
    previousClose: positive(quote.previousClose) ? quote.previousClose : null,
    open: positive(quote.open) ? quote.open : null,
    volumeShares: finite(quote.volumeShares) && quote.volumeShares >= 0 ? quote.volumeShares : null,
    quotedAt: quote.quotedAt,
  };
}

/** A kept quote's close on `date`: { change (%), last, previousClose, name, volumeShares }, or null. */
export function closeIn(entry, date) {
  if (!ofDateFrom(entry, date, CLOSE_FROM) || !positive(entry.last) || !positive(entry.previousClose) || !positive(entry.volumeShares)) return null;
  return { change: (entry.last / entry.previousClose - 1) * 100, last: entry.last, previousClose: entry.previousClose, name: entry.name ?? null, volumeShares: entry.volumeShares };
}

/** A kept quote's opening price on `date`: { open, previousClose, change (%), name }, or null. */
export function openIn(entry, date) {
  if (!ofDateFrom(entry, date, OPEN_FROM) || !positive(entry.open) || !positive(entry.previousClose)) return null;
  return { open: entry.open, previousClose: entry.previousClose, change: (entry.open / entry.previousClose - 1) * 100, name: entry.name ?? null };
}

// Whether what is kept already says all a later read of `kind` could: a quote
// from after the session (or the auction) does not change; one that has no
// close or open then (a suspended stock) has none that day.
const settled = (entry, date, kind) => ofDateFrom(entry, date, kind === "close" ? CLOSE_FROM : OPEN_FROM);
const valueIn = (entry, date, kind) => (kind === "close" ? closeIn(entry, date) : openIn(entry, date));

/** The closes kept in a parsed quotes-<date>.json: Map symbol -> closeIn. */
export function closesIn(file, date) {
  const out = new Map();
  if (!isObject(file?.quotes)) return out;
  for (const [symbol, entry] of Object.entries(file.quotes)) {
    const close = closeIn(entry, date);
    if (close) out.set(symbol, close);
  }
  return out;
}

const emptyFile = (date) => ({ v: 1, date, asks: [], quotes: {} });

/**
 * @param {object} options
 * @param {() => ReturnType<import("./workbench-store.mjs").createStore>} options.getStore
 *   the cache directory's store (called at each read and write)
 * @param {object} [options.gate] the quote gate (default: one keeping
 *   quote-gate.json in the same store)
 * @param {Function} [options.fetchQuotesImpl] market-provider's fetchQuotes
 * @param {() => Date} [options.now]
 *
 * read({ day, purpose, symbols }) reads what is not kept yet and answers
 * { day, purpose, date (the day the quotes are of), asked (requests sent),
 * values (Map symbol -> closeIn / openIn), missing (codes still without one),
 * unquotable (codes the source does not take, never sent), reason (why
 * something was not read, or null) }. It throws a RangeError for a purpose,
 * day or list that is not one. closesOf(date), opensOf(date) read the kept
 * file only; account(day) is { total, left, used: { purpose: n }, asks }.
 *
 * closesFor(date, symbols) gives the closes of `date` for these codes, reading
 * what is not kept when the clock allows it: on `date` itself as `close`,
 * before the next trading day's 09:15 as that day's `previousClose`, at any
 * other time the kept ones only. It answers { values (Map symbol -> closeIn),
 * asked, missing (every code without one, unquotable ones too), reason } and
 * never throws. A code that a read which went through (reason null) left
 * without a close is not sent again for that day and purpose, as long as the
 * process lives; it stays missing.
 */
export function createQuoteDays({ getStore, gate = null, fetchQuotesImpl = fetchQuotes, now = () => new Date(), getSession = getMarketSession, newId = randomUUID }) {
  const theGate = gate ?? createQuoteGate({ getStore, now });
  const clock = () => now().getTime();
  // The codes closesFor no longer sends, for the day and purpose of its last read.
  let givenUp = { of: null, codes: new Set() };

  // A day's file: { file } when it reads, { damaged: true } when it is not
  // one, { error } when it cannot be read; a missing file is an empty one.
  function load(date) {
    let saved;
    try {
      saved = getStore().readJson(quotesFile(date), null);
    } catch (error) {
      return error instanceof SyntaxError ? { damaged: true } : { error };
    }
    if (saved === null) return { file: emptyFile(date) };
    if (!isObject(saved) || saved.v !== 1 || !Array.isArray(saved.asks) || !isObject(saved.quotes)) return { damaged: true };
    return { file: saved };
  }
  const usedOf = (asks) => Object.fromEntries(Object.keys(QUOTE_PURPOSES).map((key) => [key, asks.filter((ask) => ask?.purpose === key).length]));

  function account(day) {
    const { file } = load(day);
    const asks = file?.asks ?? [];
    return { total: asks.length, left: Math.max(0, DAY_ASKS - asks.length), used: usedOf(asks), asks };
  }

  // Why the day's account has no room for one more ask of `purpose`, or null.
  function noRoom(asks, purpose) {
    const { asks: most, label } = QUOTE_PURPOSES[purpose];
    if (usedOf(asks)[purpose] >= most) return `${label}今天已经读了 ${most} 次。`;
    if (asks.length >= DAY_ASKS) return `今天的 ${DAY_ASKS} 次报价已经用完。`;
    return null;
  }
  // Writes the ask down on the day's account before it is sent: { id } or { reason }.
  function book(day, purpose, count) {
    const loaded = load(day);
    if (!loaded.file) return { reason: "报价的记账文件读不了，今天不再读。" };
    const full = noRoom(loaded.file.asks, purpose);
    if (full) return { reason: full };
    const id = newId();
    try {
      getStore().writeJson(quotesFile(day), { ...loaded.file, asks: [...loaded.file.asks, { id, at: new Date(clock()).toISOString(), purpose, codes: count, ok: null }] });
    } catch {
      return { reason: "报价的记账写不进去，没有读。" };
    }
    return { id };
  }
  // The ask's outcome, written on the account when the file still reads.
  function settle(day, id, outcome) {
    const loaded = load(day);
    if (!loaded.file) return;
    try {
      getStore().writeJson(quotesFile(day), { ...loaded.file, asks: loaded.file.asks.map((ask) => (ask?.id === id ? { ...ask, ...outcome } : ask)) });
    } catch { /* the ask is counted all the same */ }
  }
  // Keeps the quotes of `date`, the later of two for a code; a damaged file is replaced.
  function keep(date, entries) {
    const loaded = load(date);
    if (loaded.error) return;
    const file = loaded.file ?? emptyFile(date);
    const quotes = { ...file.quotes };
    for (const [symbol, entry] of entries) {
      const before = timeOf(quotes[symbol]?.quotedAt);
      if (before === null || timeOf(entry.quotedAt) >= before) quotes[symbol] = entry;
    }
    try {
      getStore().writeJson(quotesFile(date), { ...file, quotes });
    } catch { /* what was read is still answered */ }
  }

  // Why a quote taken now cannot say what `purpose` wants of `day`, or null.
  function closedWindow(day, purpose) {
    const trading = isKnownTradingDate(day);
    if (trading === null) return `${day} 不在已核实的交易日历里。`;
    if (!trading) return `${day} 不是交易日。`;
    const session = getSession(new Date(clock()));
    if (session.date !== day) return `只读当天的报价：今天是 ${session.date ?? "不知道哪天"}，不是 ${day}。`;
    if (purpose === "previousClose")
      return session.status === "preopen" && session.expectedQuoteDate !== day ? null : "上一交易日收盘只在开盘集合竞价（09:15）前读。";
    if (purpose === "open") return session.expectedQuoteDate === day && session.status !== "auction" ? null : "开盘价 09:25 之后才有。";
    return session.status === "postmarket" ? null : "当天收盘 15:00 之后才读。";
  }

  async function read({ day, purpose, symbols }) {
    if (!Object.hasOwn(QUOTE_PURPOSES, purpose)) throw new RangeError(`没有这种报价用途：${purpose}`);
    if (typeof day !== "string" || !DATE_RE.test(day)) throw new RangeError(`日期不对：${day}`);
    if (!Array.isArray(symbols)) throw new RangeError("代码要是一个列表。");
    const { kind } = QUOTE_PURPOSES[purpose];
    const date = purpose === "previousClose" ? previousTradingDates(day, 1)[0] ?? null : day;
    const given = [...new Set(symbols.filter((symbol) => typeof symbol === "string"))];
    const unquotable = given.filter((symbol) => !SYMBOL_RE.test(symbol));
    const quotable = given.filter((symbol) => SYMBOL_RE.test(symbol));

    const kept = date ? load(date).file?.quotes ?? {} : {};
    const fresh = new Map();
    const entryOf = (symbol) => fresh.get(symbol) ?? kept[symbol];
    const answer = (asked, reason) => {
      const values = new Map();
      for (const symbol of quotable) {
        const value = valueIn(entryOf(symbol), date, kind);
        if (value) values.set(symbol, value);
      }
      return { day, purpose, date, asked, values, missing: quotable.filter((symbol) => !values.has(symbol)), unquotable, reason };
    };

    let need = quotable.filter((symbol) => !settled(kept[symbol], date, kind));
    if (!need.length) return answer(0, null);
    const closed = date ? closedWindow(day, purpose) : `${day} 之前的交易日不在日历里。`;
    if (closed) return answer(0, closed);

    let asked = 0;
    let reason = null;
    while (need.length) {
      const batch = need.slice(0, PER_ASK);
      // Looked at before the gate too, so a full day takes no room in its minute.
      const today = load(day);
      if (!today.file) { reason = "报价的记账文件读不了，今天不再读。"; break; }
      const full = noRoom(today.file.asks, purpose);
      if (full) { reason = full; break; }
      let id = null;
      let quotes;
      try {
        quotes = await theGate.run(async () => {
          const booked = book(day, purpose, batch.length);
          if (!booked.id) return { held: booked.reason };
          id = booked.id;
          asked += 1;
          let got;
          try {
            got = await fetchQuotesImpl(batch);
          } catch (error) {
            settle(day, id, { ok: false, error: typeof error?.code === "string" ? error.code : "FAILED" });
            throw error;
          }
          if (!Array.isArray(got) || !got.some((item) => positive(item?.last) && timeOf(item?.quotedAt) !== null)) {
            settle(day, id, { ok: false, error: "NO_PRICE" });
            throw Object.assign(new Error("腾讯报价没有一只带价格。"), { code: "NO_PRICE" });
          }
          return { got };
        });
      } catch (error) {
        reason = id ? `腾讯报价没读到（${error?.code ?? "出错了"}）。` : error?.message ?? "腾讯报价这次没读。";
        break;
      }
      if (quotes.held) { reason = quotes.held; break; }
      const nowMs = clock();
      const entries = new Map();
      let other = 0;
      for (const item of quotes.got) {
        if (typeof item?.symbol !== "string" || !batch.includes(item.symbol)) continue;
        const entry = keptQuoteOf(item, date, nowMs);
        const ms = timeOf(item.quotedAt);
        if (entry) entries.set(item.symbol, entry);
        else if (ms !== null && chinaDate(ms) !== date) other += 1;
      }
      for (const [symbol, entry] of entries) fresh.set(symbol, entry);
      keep(date, entries);
      settle(day, id, { ok: true, got: entries.size, other });
      need = need.slice(PER_ASK);
    }
    return answer(asked, reason);
  }

  async function closesFor(date, symbols) {
    const wanted = [...new Set((Array.isArray(symbols) ? symbols : []).filter((symbol) => typeof symbol === "string"))];
    const answer = (values, asked, reason) => ({ values, asked, missing: wanted.filter((symbol) => !values.has(symbol)), reason });
    const kept = () => {
      const closes = kindOf(date, closeIn);
      return new Map(wanted.filter((symbol) => closes.has(symbol)).map((symbol) => [symbol, closes.get(symbol)]));
    };
    try {
      const session = getSession(new Date(clock()));
      let purpose = null;
      if (session.date === date) purpose = "close";
      else if (session.status === "preopen" && session.expectedQuoteDate === date) purpose = "previousClose";
      if (purpose) {
        const of = `${session.date} ${purpose}`;
        if (givenUp.of !== of) givenUp = { of, codes: new Set() };
        const { codes } = givenUp;
        const { values, asked, reason } = await read({ day: session.date, purpose, symbols: wanted.filter((symbol) => !codes.has(symbol)) });
        const out = answer(new Map([...kept(), ...values]), asked, reason);
        if (reason === null) for (const symbol of out.missing) codes.add(symbol);
        return out;
      }
      const out = answer(kept(), 0, null);
      return out.missing.length ? { ...out, reason: "那天已经过了，只用存着的收盘价。" } : out;
    } catch (error) {
      return answer(kept(), 0, error?.message || "收盘价这次没读。");
    }
  }

  const kindOf = (date, pick) => {
    const out = new Map();
    for (const [symbol, entry] of Object.entries(load(date).file?.quotes ?? {})) {
      const value = pick(entry, date);
      if (value) out.set(symbol, value);
    }
    return out;
  };

  return {
    read,
    closesFor,
    account,
    closesOf: (date) => kindOf(date, closeIn),
    opensOf: (date) => kindOf(date, openIn),
  };
}

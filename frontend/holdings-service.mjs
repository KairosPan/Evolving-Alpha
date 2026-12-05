// Holdings: records the owner's trades in trades.jsonl (append-only, one
// record per opId) and turns them into the holdings view with live quotes.
// Only security codes go to the quote provider; quantities, costs, cash and
// records never leave this module.
import { isDeepStrictEqual } from "node:util";
import { isKnownTradingDate, tradingDaysBetween } from "./market-calendar.mjs";
import {
  LedgerError,
  assertAppendable,
  foldLedger,
  normalizeOpening,
  normalizeTrade,
} from "./trades-ledger.mjs";

const FILE = "trades.jsonl";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUOTE_GROUP_SIZE = 20;
const RECENT_RECORDS = 20;
const CHINA_OFFSET_MS = 8 * 3_600_000;
// Worst state wins when the codes are quoted in several groups.
const STATE_RANK = { fresh: 0, cached: 1, stale: 2, unavailable: 3 };
const noQuotes = () => ({ state: "unavailable", bySymbol: new Map(), session: undefined });
const SOURCE = "自己买的";
const T1_TEXT = "今天买的，明天才能卖";
const DAY_MS = 86_400_000;
// Past the trading calendar, how old a quote's own date may be and still count.
const UNVERIFIED_QUOTE_DAYS = 10;
// Qualities whose numbers are not a price at all (as on the market board).
const UNPRICED = new Set(["missing", "invalid"]);

const finite = (value) => typeof value === "number" && Number.isFinite(value);

function readClock(now) {
  const time = now();
  if (!(time instanceof Date) || !Number.isFinite(time.getTime())) {
    throw new RangeError("时钟必须返回有效 Date。");
  }
  return time;
}

// Beijing has no daylight saving: the China date is UTC+8's calendar day.
const chinaDate = (time) => new Date(time.getTime() + CHINA_OFFSET_MS).toISOString().slice(0, 10);

// Money to the cent: binary noise dropped first, then half away from zero.
function toYuan(value) {
  const cents = Number((value * 100).toPrecision(15));
  return (Math.sign(cents) * Math.round(Math.abs(cents))) / 100 || 0;
}

const ratio = (part, whole) => (whole > 0 ? part / whole : null);

// A real YYYY-MM-DD day (2026-02-30 does not round-trip).
function isRealDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value;
}

// A price counts only when it is from this session (or its close) and is a number.
const usable = (quote) =>
  Boolean(quote) && (quote.quality === "current" || quote.quality === "close") && finite(quote.last);

// When the trading calendar has run out the market cannot say which day a
// quote should describe, so it rates every quote stale. Such a quote still
// values a holding when it is a price and its own date is a real day within
// the 10 calendar days up to and including today.
function usableUnverified(quote, today) {
  if (!quote || UNPRICED.has(quote.quality) || !finite(quote.last)) return false;
  const date = quote.validity?.quoteDate;
  if (!isRealDate(date)) return false;
  const age = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / DAY_MS;
  return age >= 0 && age <= UNVERIFIED_QUOTE_DAYS;
}

function checkOpId(opId) {
  if (typeof opId !== "string" || !UUID_RE.test(opId)) {
    throw new LedgerError("INVALID_TRADE", "这一笔缺少有效的操作标识，刷新页面后再记。");
  }
  return opId;
}

const pick = (record, keys) => Object.fromEntries(keys.map((key) => [key, record[key]]));

function voidedIds(records) {
  return new Set(
    records.filter((record) => record.kind === "void" && typeof record.targetId === "string").map((record) => record.targetId),
  );
}

// The day an opening's holdings stand as of (the latest, when they differ);
// null for a trade or an opening with cash only.
function openingAsOf(record) {
  if (record.kind !== "opening" || !Array.isArray(record.positions)) return null;
  const days = record.positions.map((held) => held?.asOf).filter(isRealDate).sort();
  return days.at(-1) ?? null;
}

// The date an untouched trade-date box should hold: `day` when it is (or may
// be) a trading day, else the last trading day before it. Never past 10 days.
function lastTradingDay(day, isKnownTradingDate) {
  const at = new Date(`${day}T00:00:00Z`);
  for (let i = 0; i < 10; i += 1) {
    const date = at.toISOString().slice(0, 10);
    const known = isKnownTradingDate(date);
    if (known === true) return date;
    if (known !== false) return day;
    at.setUTCDate(at.getUTCDate() - 1);
  }
  return day;
}

// Openings and trades, newest first. Voids are not rows of their own: they
// show as `voided` on the record they cancel. Best effort on a broken ledger.
function recentRecords(records) {
  const voided = voidedIds(records);
  return records
    .filter((record) => record.kind !== "void")
    .slice(-RECENT_RECORDS)
    .reverse()
    .map((record) => ({
      id: record.id ?? null,
      kind: record.kind ?? null,
      side: record.side ?? null,
      symbol: record.symbol ?? null,
      name: record.name ?? null,
      qty: record.qty ?? null,
      price: record.price ?? null,
      tradeDate: record.tradeDate ?? null,
      recordedAt: record.recordedAt ?? null,
      asOf: openingAsOf(record),
      voided: voided.has(record.id),
    }));
}

// The quote's name when it has a real one (the market service falls back to
// the code itself), otherwise the name in the record.
function displayName(quote, position) {
  const name = quote?.name;
  return typeof name === "string" && name.trim() && name.trim() !== position.symbol ? name.trim() : position.name;
}

// Codes to quote: what is held, plus what was sold on the latest day that had
// a sale. The quote day can be before today (weekend, holiday, before 09:15),
// and a stock sold out on it still needs its previous close for that day's
// result. Codes only; nothing else about the trades.
function quoteSymbols(ledger) {
  const sells = ledger.active.filter((record) => record.kind === "trade" && record.side === "sell");
  const lastSellDate = sells.reduce((latest, sell) => (sell.tradeDate > latest ? sell.tradeDate : latest), "");
  const sold = sells.filter((sell) => sell.tradeDate === lastSellDate).map((sell) => sell.symbol);
  return [...new Set([...ledger.positions.map((position) => position.symbol), ...sold])].sort();
}

// The day the quotes describe: the session's expectedQuoteDate. A response
// with no session (or no request at all) means today; a session without a
// real date, or no quotes, means unknown. Never guessed.
function quoteDay(quotes, today) {
  if (quotes.state === "unavailable") return null;
  if (quotes.session == null) return today;
  const date = quotes.session.expectedQuoteDate;
  return isRealDate(date) ? date : null;
}

// The result of the quote day, from a fold whose `today` is that day: shares
// held before it move from the previous close to the last price, shares
// bought on it from their cost, shares sold on it from the previous close to
// the sale price, less that day's fees. Holdings without a usable price are
// left out (they are counted in `incomplete`). null when it cannot be told:
// the quote day is not after the opening baseline (an opening holding stands
// as of the end of its asOf day, at its cost, so any day up to and including
// asOf is unknown), a trade is dated after the quote day, or a needed
// previous close is missing.
function dayResult(day, quoteDate, priced) {
  const opening = day.active[0]?.kind === "opening" ? day.active[0] : null;
  if (opening?.positions.some((held) => held.asOf >= quoteDate)) return null;
  if (day.active.some((record) => record.kind === "trade" && record.tradeDate > quoteDate)) return null;
  let pnl = -day.feesToday;
  for (const position of day.positions) {
    const quote = priced(position.symbol);
    if (!quote) continue;
    const heldBefore = position.qty - position.boughtTodayQty;
    if (heldBefore > 0 && !finite(quote.previousClose)) return null;
    pnl +=
      (heldBefore > 0 ? (quote.last - quote.previousClose) * heldBefore : 0) +
      quote.last * position.boughtTodayQty -
      position.boughtTodayCost;
  }
  for (const sale of day.soldToday) {
    const quote = priced(sale.symbol);
    if (!quote || !finite(quote.previousClose)) return null;
    pnl += (sale.price - quote.previousClose) * sale.qty;
  }
  return pnl;
}

const BLANK_TOTALS = Object.freeze({
  marketValue: null,
  positionRatio: null,
  todayPnl: null,
  todayPnlPct: null,
  floatingPnl: null,
  floatingPct: null,
});

/**
 * @param {{
 *   store: ReturnType<import("./workbench-store.mjs").createStore>,
 *   market: { quotes(symbols: string[]): Promise<{ cache: { state: string }, quotes: object[] }> },
 *   now?: () => Date,
 *   calendar?: { isKnownTradingDate(date: string): boolean|null, tradingDaysBetween(from: string, to: string): number|null },
 *   newId?: () => string,
 * }} options
 */
export function createHoldingsService({
  store,
  market,
  now = () => new Date(),
  calendar = { isKnownTradingDate, tradingDaysBetween },
  newId = () => crypto.randomUUID(),
}) {
  // Synchronous from the read to the append, so two requests cannot both
  // miss each other's opId. A retry is matched on the cleaned content, so
  // "002242" and "sz002242" under one opId are the same operation.
  function write(kind, opIdInput, clean) {
    const opId = checkOpId(opIdInput);
    const time = readClock(now);
    const today = chinaDate(time);
    const { content, warnings } = clean(today);
    const { records } = store.readLines(FILE);
    const earlier = records.find((record) => record.opId === opId);
    if (earlier) {
      if (earlier.kind === kind && isDeepStrictEqual(pick(earlier, Object.keys(content)), content)) {
        return { record: earlier, duplicate: true, warnings };
      }
      throw new LedgerError(
        "OPERATION_CONFLICT",
        "这个操作标识已经记过一笔内容不同的记录。刷新页面后重新填这一笔。",
      );
    }
    const record = { kind, id: newId(), opId, recordedAt: time.toISOString(), ...content };
    assertAppendable(records, record, { today, isKnownTradingDate: calendar.isKnownTradingDate });
    store.appendLine(FILE, record);
    return { record, duplicate: false, warnings };
  }

  // Codes only, at most 20 per request. Any failure blanks every quote. The
  // first response's session says which day the quotes describe.
  async function readQuotes(symbols) {
    if (!symbols.length) return { state: "fresh", bySymbol: new Map(), session: undefined };
    const groups = [];
    for (let i = 0; i < symbols.length; i += QUOTE_GROUP_SIZE) groups.push(symbols.slice(i, i + QUOTE_GROUP_SIZE));
    let results;
    try {
      results = await Promise.all(groups.map((group) => market.quotes(group)));
    } catch {
      return noQuotes();
    }
    let state = "fresh";
    const bySymbol = new Map();
    for (const result of results) {
      const groupState = result?.cache?.state;
      if (!Object.hasOwn(STATE_RANK, groupState) || !Array.isArray(result.quotes)) return noQuotes();
      if (STATE_RANK[groupState] > STATE_RANK[state]) state = groupState;
      for (const quote of result.quotes) {
        if (typeof quote?.symbol === "string") bySymbol.set(quote.symbol, quote);
      }
    }
    return state === "unavailable" ? noQuotes() : { state, bySymbol, session: results[0].session };
  }

  // The records do not add up: list them, but show no holdings or totals.
  function brokenView(head, damaged, records, error) {
    const voided = voidedIds(records);
    return {
      ...head,
      resultDate: null,
      empty: false,
      hasOpening: records.some((record) => record.kind === "opening" && !voided.has(record.id)),
      damagedLines: damaged,
      ledgerError: { code: error.code, message: error.message },
      cash: null,
      cashNegative: false,
      quoteState: "unavailable",
      calendarMissing: false,
      ...BLANK_TOTALS,
      incomplete: 0,
      positions: [],
      records: recentRecords(records),
    };
  }

  /**
   * The HoldingsView. Money is in yuan to the cent; `positionRatio`,
   * `todayPnlPct` and every `floatingPct` are ratios (0.062 = 6.2%), while
   * `changePercent` is a percent exactly as the quote gives it. `todayPnl` is
   * the result of `resultDate`, the day the quotes describe (Friday when
   * viewed on Saturday), and null when that day is not after an opening
   * holding's `asOf`; everything else, including `boughtToday`,
   * `sellableQty` and the reminders, is as of the calendar `today`.
   * `calendarMissing` is true when the quotes came with a session that knows
   * no quote day (the trading calendar has run out): prices are then taken by
   * their own date (see usableUnverified) and the day's result stays null.
   * Never throws for a ledger that does not add up: `ledgerError` says why instead.
   * @returns {Promise<object>}
   */
  async function view() {
    const time = readClock(now);
    const today = chinaDate(time);
    const { records, damaged } = store.readLines(FILE);
    const head = { asOf: time.toISOString(), today };

    let ledger;
    try {
      ledger = foldLedger(records, { today });
    } catch (error) {
      if (error instanceof LedgerError) return brokenView(head, damaged, records, error);
      throw error;
    }

    const quotes = await readQuotes(quoteSymbols(ledger));
    // The quotes came with a session that knows no quote day: the trading
    // calendar has run out. The day's result is then unknown (resultDate is null).
    const calendarMissing = quotes.session?.expectedQuoteDate === null;
    const priced = (symbol) => {
      const quote = quotes.bySymbol.get(symbol);
      return usable(quote) || (calendarMissing && usableUnverified(quote, today)) ? quote : null;
    };
    const resultDate = quoteDay(quotes, today);

    let marketValue = 0;
    let floatingPnl = 0;
    let costBasis = 0;
    let incomplete = 0;
    const positions = ledger.positions.map((position) => {
      const raw = quotes.bySymbol.get(position.symbol);
      const quote = priced(position.symbol);
      if (quote) {
        marketValue += quote.last * position.qty;
        floatingPnl += (quote.last - position.avgCost) * position.qty;
        costBasis += position.avgCost * position.qty;
      } else incomplete += 1;
      const boughtToday = position.boughtTodayQty > 0;
      return {
        symbol: position.symbol,
        name: displayName(raw, position),
        qty: position.qty,
        sellableQty: position.sellableQty,
        avgCost: position.avgCost,
        last: quote ? quote.last : null,
        changePercent: quote && finite(quote.changePercent) ? quote.changePercent : null,
        floatingPct: quote ? (quote.last - position.avgCost) / position.avgCost : null,
        holdDays: calendar.tradingDaysBetween(position.openedOn, today),
        boughtToday,
        source: SOURCE,
        reminders: boughtToday ? [{ kind: "t1", text: T1_TEXT }] : [],
      };
    });

    // No usable price for any holding means no totals at all, not zeros.
    const noPrices = quotes.state === "unavailable" || (positions.length > 0 && incomplete === positions.length);
    let totals = BLANK_TOTALS;
    if (!noPrices) {
      const value = toYuan(marketValue);
      // Fold again only when the quote day is not today; a ledger that folded
      // once folds for any day (stored dates are not checked against today).
      const day = resultDate === null ? null : resultDate === today ? ledger : foldLedger(records, { today: resultDate });
      const pnl = day === null ? null : dayResult(day, resultDate, priced);
      const dayPnl = pnl === null ? null : toYuan(pnl);
      const floating = toYuan(floatingPnl);
      totals = {
        marketValue: value,
        positionRatio: ratio(value, ledger.cash + value),
        todayPnl: dayPnl,
        todayPnlPct: dayPnl === null ? null : ratio(dayPnl, ledger.cash + value - dayPnl),
        floatingPnl: floating,
        floatingPct: ratio(floating, costBasis),
      };
    }

    return {
      ...head,
      resultDate,
      empty: ledger.active.length === 0,
      hasOpening: ledger.active[0]?.kind === "opening",
      damagedLines: damaged,
      ledgerError: null,
      defaultTradeDate: lastTradingDay(resultDate ?? today, calendar.isKnownTradingDate),
      cash: ledger.cash,
      cashNegative: ledger.cashNegative,
      quoteState: quotes.state,
      calendarMissing,
      ...totals,
      incomplete,
      positions,
      records: recentRecords(records),
    };
  }

  return {
    /** Cash and holdings already owned. Returns { record, duplicate, warnings }. */
    recordOpening(input) {
      return write("opening", input?.opId, (today) => ({ content: normalizeOpening(input, { today }), warnings: [] }));
    },
    /** One fill as the owner reports it. Returns { record, duplicate, warnings }. */
    recordTrade(input) {
      return write("trade", input?.opId, (today) => {
        const { warnings, ...content } = normalizeTrade(input, { today });
        return { content, warnings };
      });
    },
    /** Cancel an opening or trade by appending a void. Returns { record, duplicate, warnings }. */
    voidRecord(id, options) {
      return write("void", options?.opId, () => ({ content: { targetId: id }, warnings: [] }));
    },
    view,
  };
}

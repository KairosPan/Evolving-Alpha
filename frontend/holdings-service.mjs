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
const noQuotes = () => ({ state: "unavailable", bySymbol: new Map() });
const SOURCE = "自己买的";
const T1_TEXT = "今天买的，明天才能卖";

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

// A price counts only when it is from this session (or its close) and is a number.
const usable = (quote) =>
  Boolean(quote) && (quote.quality === "current" || quote.quality === "close") && finite(quote.last);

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
      voided: voided.has(record.id),
    }));
}

// The quote's name when it has a real one (the market service falls back to
// the code itself), otherwise the name in the record.
function displayName(quote, position) {
  const name = quote?.name;
  return typeof name === "string" && name.trim() && name.trim() !== position.symbol ? name.trim() : position.name;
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

  // Codes only, at most 20 per request. Any failure blanks every quote.
  async function readQuotes(symbols) {
    if (!symbols.length) return { state: "fresh", bySymbol: new Map() };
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
    return state === "unavailable" ? noQuotes() : { state, bySymbol };
  }

  // The records do not add up: list them, but show no holdings or totals.
  function brokenView(head, damaged, records, error) {
    const voided = voidedIds(records);
    return {
      ...head,
      empty: false,
      hasOpening: records.some((record) => record.kind === "opening" && !voided.has(record.id)),
      damagedLines: damaged,
      ledgerError: { code: error.code, message: error.message },
      cash: null,
      cashNegative: false,
      quoteState: "unavailable",
      ...BLANK_TOTALS,
      incomplete: 0,
      positions: [],
      records: recentRecords(records),
    };
  }

  /**
   * The HoldingsView. Money is in yuan to the cent; `positionRatio`,
   * `todayPnlPct` and every `floatingPct` are ratios (0.062 = 6.2%), while
   * `changePercent` is a percent exactly as the quote gives it. Never throws
   * for a ledger that does not add up: `ledgerError` says why instead.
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

    // A stock sold out today still needs yesterday's close for today's result.
    const symbols = [...new Set([...ledger.positions, ...ledger.soldToday].map((item) => item.symbol))].sort();
    const quotes = await readQuotes(symbols);

    let marketValue = 0;
    let floatingPnl = 0;
    let costBasis = 0;
    let todayPnl = -ledger.feesToday;
    let todayKnown = true;
    let incomplete = 0;
    const positions = ledger.positions.map((position) => {
      const raw = quotes.bySymbol.get(position.symbol);
      const quote = usable(raw) ? raw : null;
      if (quote) {
        const heldBefore = position.qty - position.boughtTodayQty;
        marketValue += quote.last * position.qty;
        floatingPnl += (quote.last - position.avgCost) * position.qty;
        costBasis += position.avgCost * position.qty;
        if (heldBefore > 0 && !finite(quote.previousClose)) todayKnown = false;
        else {
          todayPnl +=
            (heldBefore > 0 ? (quote.last - quote.previousClose) * heldBefore : 0) +
            quote.last * position.boughtTodayQty -
            position.boughtTodayCost;
        }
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
    for (const sale of ledger.soldToday) {
      const raw = quotes.bySymbol.get(sale.symbol);
      if (usable(raw) && finite(raw.previousClose)) todayPnl += (sale.price - raw.previousClose) * sale.qty;
      else todayKnown = false;
    }

    // No usable price for any holding means no totals at all, not zeros.
    const noPrices = quotes.state === "unavailable" || (positions.length > 0 && incomplete === positions.length);
    let totals = BLANK_TOTALS;
    if (!noPrices) {
      const value = toYuan(marketValue);
      const dayPnl = todayKnown ? toYuan(todayPnl) : null;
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
      empty: ledger.active.length === 0,
      hasOpening: ledger.active[0]?.kind === "opening",
      damagedLines: damaged,
      ledgerError: null,
      cash: ledger.cash,
      cashNegative: ledger.cashNegative,
      quoteState: quotes.state,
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

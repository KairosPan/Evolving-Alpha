// Test helpers for the paper account: the 12-18 close auction record, one Tencent look per block;
// books built by hand, looks of several books, and a book written back as a Tencent quote line.
import { readFileSync } from "node:fs";
import { limitPrices } from "../../exchange-rules.mjs";

const RECORD = readFileSync(
  new URL("./close-auction-2026-12-18.txt", import.meta.url),
  "utf8",
);

/** The quote text of one look in the record, by its block header (HHMMSS). */
export function sample(hhmmss) {
  for (const block of RECORD.split(/^=== /m).slice(1)) {
    const newline = block.indexOf("\n");
    if (block.slice(0, newline).trim() === hhmmss) return block.slice(newline + 1);
  }
  throw new Error(`no look ${hhmmss} in the 12-18 close auction record`);
}

// The day a bare "HH:MM:SS" falls on (a Monday, a trading day).
export const DEFAULT_DATE = "2026-12-21";

/**
 * An instant from a Date, epoch ms, an ISO string with its zone, or Beijing's
 * "HH:MM:SS" / "YYYY-MM-DD HH:MM:SS" (a bare clock is on DEFAULT_DATE).
 */
export function instant(at) {
  if (at instanceof Date) return new Date(at.getTime());
  if (typeof at === "number") return new Date(at);
  if (typeof at === "string") {
    const clock = /^(?:(\d{4}-\d{2}-\d{2})[ T])?(\d{2}:\d{2}:\d{2})$/.exec(at);
    const when = clock ? new Date(`${clock[1] ?? DEFAULT_DATE}T${clock[2]}+08:00`) : new Date(at);
    if (Number.isFinite(when.getTime())) return when;
  }
  throw new RangeError(`not a time: ${at}`);
}

// Beijing "YYYY-MM-DDTHH:MM:SS+08:00", as the parser gives quotedAt.
function beijingIso(when) {
  return new Date(when.getTime() + 8 * 3_600_000).toISOString().slice(0, 19) + "+08:00";
}

function levels(given = []) {
  const out = given.slice(0, 5).map((level) =>
    Array.isArray(level) ? { price: level[0], qty: level[1] } : { price: level.price, qty: level.qty },
  );
  while (out.length < 5) out.push({ price: 0, qty: 0 });
  return out;
}

/**
 * A Book as `parseTencentBooks` gives it. Prices are cents, quantities shares;
 * levels are `[price, qty]` or `{ price, qty }`, padded with zero levels. The
 * limits come from `prev` by `limitPrices` unless `limitUp`/`limitDown` are given.
 */
export function book({
  symbol = "sz000796",
  name = "凯撒旅业",
  at = "10:00:00",
  last,
  prev = 307,
  open = prev,
  high,
  low,
  volume = 10_000_000,
  amountYuan,
  turnoverPct = 1,
  bids = [],
  asks = [],
  limitUp,
  limitDown,
} = {}) {
  const when = instant(at);
  const limits = limitPrices(prev);
  const price = last === undefined ? prev : last;
  const traded = [price, open].filter((p) => p > 0);
  return {
    symbol,
    name,
    quotedAt: beijingIso(when),
    quotedMs: when.getTime(),
    last: price,
    prevClose: prev,
    open,
    high: high === undefined ? (traded.length ? Math.max(...traded) : null) : high,
    low: low === undefined ? (traded.length ? Math.min(...traded) : null) : low,
    limitUp: limitUp === undefined ? limits.up : limitUp,
    limitDown: limitDown === undefined ? limits.down : limitDown,
    volume,
    amountYuan: amountYuan === undefined ? Math.round(((price ?? 0) * (volume ?? 0)) / 100) : amountYuan,
    turnoverPct,
    bids: levels(bids),
    asks: levels(asks),
  };
}

/** One look of the watch: `{ at, fetched, ok, stale, books: Map<symbol, Book> }`. */
export function look(at, books = [], { stale = false } = {}) {
  const when = instant(at);
  return {
    at: when,
    fetched: when,
    ok: true,
    stale,
    books: new Map(books.map((b) => [b.symbol, b])),
  };
}

const yuan = (cents) => (cents ? (cents / 100).toFixed(2) : "0.00");
const lots = (shares) => String(Math.round((shares ?? 0) / 100));

/** A book written back as one Tencent quote line of 88 fields, `v_<symbol>="...";`. */
export function quoteLine(b) {
  // The volume column counts lots, except on STAR (sh688, sh689), where it already counts shares.
  const volume = /^sh68[89]/.test(b.symbol) ? String(b.volume ?? 0) : lots(b.volume);
  const fields = Array.from({ length: 88 }, () => "");
  const stamp = b.quotedAt ? b.quotedAt.slice(0, 19).replace(/[-T:]/g, "") : "";
  const change = b.last && b.prevClose ? b.last - b.prevClose : 0;
  const amountWan = ((b.amountYuan ?? 0) / 10_000).toFixed(4);
  fields[0] = b.symbol.startsWith("sh") ? "1" : "51";
  fields[1] = b.name ?? "";
  fields[2] = b.symbol.slice(2);
  fields[3] = yuan(b.last);
  fields[4] = yuan(b.prevClose);
  fields[5] = yuan(b.open);
  fields[6] = volume;
  fields[7] = "0";
  fields[8] = "0";
  for (let i = 0; i < 5; i += 1) {
    fields[9 + 2 * i] = yuan(b.bids[i].price);
    fields[10 + 2 * i] = lots(b.bids[i].qty);
    fields[19 + 2 * i] = yuan(b.asks[i].price);
    fields[20 + 2 * i] = lots(b.asks[i].qty);
  }
  fields[30] = stamp;
  fields[31] = (change / 100).toFixed(2);
  fields[32] = b.prevClose ? ((change * 100) / b.prevClose).toFixed(2) : "0.00";
  fields[33] = yuan(b.high);
  fields[34] = yuan(b.low);
  fields[35] = `${yuan(b.last)}/${volume}/${Math.round(b.amountYuan ?? 0)}`;
  fields[36] = volume;
  fields[37] = amountWan;
  fields[38] = (b.turnoverPct ?? 0).toFixed(2);
  fields[47] = yuan(b.limitUp);
  fields[48] = yuan(b.limitDown);
  return `v_${b.symbol}="${fields.join("~")}";`;
}

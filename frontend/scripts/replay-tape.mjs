// Replays a recorded day of quotes (the paper watch's tape) offline: for each
// stock, the 打板 order the account would place at its first touch of the
// limit up in continuous trading, matched look by look until 14:50; or, with
// --show, one stock's looks row by row. Reads only the file given; no network.
// Usage:
//   node scripts/replay-tape.mjs --tape <file.jsonl|.jsonl.gz> [--out <file.json>]
//   node scripts/replay-tape.mjs --tape <file> --show <symbol> [--from HH:MM:SS] [--to HH:MM:SS]
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { beijing, lotsDown, phaseAt } from "../exchange-rules.mjs";
import { parseTencentBooks } from "../market-provider.mjs";
import { limitsOf, nextDayState, readContinuous } from "../paper-book.mjs";
import { matchContinuous } from "../paper-match.mjs";
import { lookOf } from "../quote-watcher.mjs";

const WINDOW_END = "14:50:00"; // 打板's default window end (buyOrder)
const LAG_MS = 60_000; // as the account: a stock this far behind its batch is taken as not quoted
const tradingDay = () => true; // the tape was recorded, so its day traded

const clockOf = (ms) => beijing(ms).clock;

/**
 * For each stock in the tape: the 打板 order at its first touch (last or ask1
 * at the limit up, or sealed) in continuous trading before 14:50, matched by
 * matchContinuous from the next look on, cancelled at 14:50. Looks are read as
 * the watcher reads them (lookOf): failed or stale looks are skipped; a stock
 * is read only on a newer quote, and not when 60 s behind its batch.
 * ahead: the shares ahead when the order joined the queue at the limit (null if it never did).
 * → { touched, results: [{ symbol, name, firstTouchAt, stateAtTouch, ahead, filledAt,
 *     qty, priceCents, filled, how, breaks, why }] }
 */
export function replayFirstTouch(lines, { qtyFor = (limitUp) => lotsDown(Math.floor(3_000_000 / limitUp)) } = {}) {
  const stocks = new Map(); // symbol → { lastMs, state, breaks, result, order, mem, fillHows }
  for (const line of lines) {
    const look = lookOf(line);
    if (!look.ok || look.stale) continue;
    const { clock } = beijing(look.at);
    const continuous = phaseAt(look.at, tradingDay) === "continuous";
    let newest = -Infinity;
    for (const b of look.books.values()) if (Number.isFinite(b.quotedMs)) newest = Math.max(newest, b.quotedMs);
    for (const [symbol, b] of look.books) {
      if (!Number.isFinite(b.quotedMs)) continue;
      let s = stocks.get(symbol);
      if (!s) stocks.set(symbol, (s = { lastMs: -Infinity, state: null, breaks: [], result: null, order: null, mem: null, hows: [] }));
      if (b.quotedMs <= s.lastMs) continue;
      if (continuous && newest - b.quotedMs > LAG_MS) continue;
      s.lastMs = b.quotedMs;
      if (!continuous) continue;

      const before = s.state?.breaks ?? 0;
      s.state = nextDayState(s.state, b, { at: b.quotedMs });
      if (s.state.breaks > before) s.breaks.push(clockOf(b.quotedMs));

      if (s.result) {
        if (clock < WINDOW_END) step(s, b);
        continue;
      }
      const c = readContinuous(b);
      if (!c || !(c.sealed || c.touching) || clock >= WINDOW_END) continue;
      const { up } = limitsOf(b);
      const qty = qtyFor(up);
      s.result = {
        symbol, name: b.name, firstTouchAt: clockOf(b.quotedMs), stateAtTouch: c.sealed ? "封住" : "触板",
        ahead: null, filledAt: null, qty, priceCents: up, filled: 0, how: null, breaks: s.breaks, why: null,
      };
      // Placed on this look, the order meets the book from the next look on, as the account's does.
      s.order = { side: "buy", priceCents: up, reprice: false };
      s.mem = { priceCents: up, filled: 0, remaining: qty, queue: null, lastQuotedMs: b.quotedMs };
    }
  }

  const results = [];
  for (const s of stocks.values()) {
    if (!s.result) continue;
    const r = s.result;
    r.how = s.hows.length ? [...new Set(s.hows)].join("、") : null;
    r.why = r.qty <= 0 ? "一手都买不起，没下单"
      : r.filled >= r.qty ? `全部成交（${r.how}）`
        : r.filled > 0 ? `成交 ${r.filled} 股（${r.how}），余下的 14:50 撤`
          : r.ahead !== null ? `排在 ${r.ahead} 股后面，封住没开，14:50 撤，没成交`
            : "14:50 撤，没成交";
    results.push(r);
  }
  return { touched: results.length, results };
}

function step(s, b) {
  if (!(s.mem.remaining > 0)) return;
  const { fills, state, queue } = matchContinuous(s.order, s.mem, b);
  s.mem = state;
  if (queue && s.result.ahead === null) s.result.ahead = queue.aheadShares;
  for (const fill of fills) {
    if (s.result.filledAt === null) s.result.filledAt = clockOf(b.quotedMs);
    s.result.filled += fill.qty;
    s.hows.push(fill.how);
  }
}

const yuan = (cents) => (Number.isFinite(cents) ? (cents / 100).toFixed(2) : "-");
const lots = (shares) => (Number.isFinite(shares) ? String(Math.round(shares / 100)) : "-");
const level = (l) => `${yuan(l?.price ?? 0)}/${lots(l?.qty ?? 0)}`;

// The stock's book in a tape line, or null when the line does not carry it.
function bookIn(line, symbol) {
  if (typeof line.text !== "string" || !line.symbols?.includes(symbol)) return null;
  try {
    const [b] = parseTencentBooks(line.text, [symbol]);
    return Number.isFinite(b?.quotedMs) ? b : null;
  } catch {
    return null;
  }
}

/**
 * One row a look of `symbol` asked between `from` and `to` (Beijing clocks,
 * inclusive, by when it was asked), as parse-auction.mjs prints them: asked,
 * quote time, last, volume (lots), bid1..3 and ask1..3 as price/lots.
 */
export function showRows(lines, symbol, from = "00:00:00", to = "23:59:59") {
  const rows = [];
  for (const line of lines) {
    const asked = clockOf(Date.parse(line.at));
    if (asked < from || asked > to) continue;
    const b = bookIn(line, symbol);
    if (!b) continue;
    rows.push(`${asked} ${clockOf(b.quotedMs)} ${yuan(b.last)} ${lots(b.volume)} | ${b.bids.slice(0, 3).map(level).join(" ")} | ${b.asks.slice(0, 3).map(level).join(" ")}`);
  }
  return rows;
}

/** A tape file's lines (plain or gzipped); lines that do not read are counted as damaged. */
export function readTapeFile(path) {
  const raw = readFileSync(path);
  const text = (path.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
  const lines = [];
  let damaged = 0;
  for (const row of text.split("\n")) {
    if (!row.trim()) continue;
    let line;
    try {
      line = JSON.parse(row);
    } catch {
      damaged += 1;
      continue;
    }
    const ok = line && line.v === 1 && typeof line.at === "string" && Number.isFinite(Date.parse(line.at))
      && Array.isArray(line.symbols) && (typeof line.text === "string") !== (typeof line.error === "string");
    if (ok) lines.push(line);
    else damaged += 1;
  }
  return { lines, damaged };
}

function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--") || argv[i + 1] === undefined) throw new Error(`看不懂的参数：${key ?? ""}`);
    out[key.slice(2)] = argv[i + 1];
  }
  if (!out.tape) throw new Error("要 --tape <带子文件>");
  for (const k of ["from", "to"]) if (out[k] && !/^\d{2}:\d{2}:\d{2}$/.test(out[k])) throw new Error(`--${k} 要写成 HH:MM:SS`);
  return out;
}

function main(argv) {
  const args = argsOf(argv);
  const { lines, damaged } = readTapeFile(args.tape);
  console.log(`带子 ${lines.length} 行${damaged ? `，坏行 ${damaged}` : ""}`);
  if (args.show) {
    const first = lines.map((l) => bookIn(l, args.show)).find(Boolean);
    if (!first) {
      console.log(`带子里没有 ${args.show}`);
      return;
    }
    console.log(`${args.show} ${first.name ?? ""} 昨收 ${yuan(first.prevClose)} 涨停 ${yuan(first.limitUp)} 跌停 ${yuan(first.limitDown)}`);
    console.log("取的时刻 报价时间 现价 成交量(手) | 买一 买二 买三 | 卖一 卖二 卖三（价/手）");
    for (const row of showRows(lines, args.show, args.from, args.to)) console.log(row);
    return;
  }
  const out = replayFirstTouch(lines);
  const filled = out.results.filter((r) => r.filled > 0).length;
  console.log(`触板 ${out.touched} 只，成交 ${filled} 只`);
  for (const r of out.results) {
    const ahead = r.ahead === null ? "" : ` 排在 ${r.ahead} 股后面`;
    const after = r.filled > 0 ? `${r.filledAt} ${r.how} ${r.filled} 股` : `没成交：${r.why}`;
    console.log(`${r.symbol} ${r.name ?? ""} ${r.firstTouchAt} ${r.stateAtTouch} 下单 ${r.qty} 股 @ ${yuan(r.priceCents)}${ahead} → ${after}${r.breaks.length ? `；炸板 ${r.breaks.join("、")}` : ""}`);
  }
  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`写到 ${args.out}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

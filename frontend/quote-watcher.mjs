// The quote watch of the paper account (design §7.5): Tencent's five-level
// quotes on the design's cadence, one request in flight at a time and at most
// WATCH_MAX codes in it, every answer and every failure on the day's tape,
// each look parsed and judged stale here and then handed to the account.
//
// The watch never settles (preflight M5): on every look it is due it hands
// the account a look, an empty one ({ fetched: false }) when there is nothing
// to ask, and the account decides. After a restart today's tape is turned back
// into looks the same way (M6) for `account.rebuildDay`.
//
// Cadence (Beijing time): 09:15–09:25 every 3 s; 09:25–09:30 every 10 s;
// 09:30:00–09:31:00 every second; the rest of continuous trading and
// 14:57–15:00 every 3 s; one look at 15:00:10 and one at 15:05:00. Ticks fall
// on a grid from each stretch's start, and 09:19:45, 09:30:00 and 15:00:10 are
// always ticked whatever the step (M12). While the account waits for the
// closes, or the last look after the close failed, it looks every 15 s until
// 15:30:00, which is always ticked. A failed answer, or one slower than 2 s,
// steps the cadence down (3 → 6 → 15 s; 1 → 3 → 6 → 15 in the opening minute);
// one quick success brings it back. Three failed or stale looks in a row mean
// the watch is down, from the first of them. Four failed requests in a row
// (refused, cut off, or an answer with no quote line in it at all; codes
// Tencent does not know, `v_pv_none_match`, are an answer) stop the asking for
// ten minutes, said once in the log; then the cadence starts again from its
// own step. Instants inside the pause are skipped. A pause that ends at or
// after 15:00:10 ends with a tick of its own, as a start there does: before
// 15:30 it asks the close (and the retries follow); past 15:30 the account is
// handed one empty look and settles with what it has, and the tape is closed.
// The looks of 09:30:00–09:30:10 and
// 13:00:00–13:00:10 whose newest quote is the auction's or the morning close's
// are not stale: the market has not printed yet.
//
// The tape list (record-only, plan rule 8): from the first tick of a trading
// day at or after 09:10 (M13), the previous trading day's limit-ups by streak
// and then the theme cores, 30 at most, leaving 10 places for what the key
// looks add (`addToTape`); only added to, never dropped from.
import { beijing } from "./exchange-rules.mjs";
import { isKnownTradingDate } from "./market-calendar.mjs";
import { parseTencentBooks } from "./market-provider.mjs";

export const WATCH_MAX = 40;

const SYMBOL = /^(sh|sz)\d{6}$/;
const LIST_FROM = "09:10:00";
const SEGMENTS = Object.freeze([
  { from: "09:15:00", to: "09:25:00", stepMs: 3000, staleMs: 20000 },
  { from: "09:25:00", to: "09:30:00", stepMs: 10000, staleMs: null },
  { from: "09:30:00", to: "09:31:00", stepMs: 1000, staleMs: 10000 },
  { from: "09:31:00", to: "11:30:00", stepMs: 3000, staleMs: 10000 },
  { from: "13:00:00", to: "14:57:00", stepMs: 3000, staleMs: 10000 },
  { from: "14:57:00", to: "15:00:00", stepMs: 3000, staleMs: 20000 },
]);
const ONE_SHOTS = Object.freeze(["15:00:10", "15:05:00"]);
const RETRY_FROM = "15:00:10";
const SETTLE_FROM = "15:05:00";
const RETRY_UNTIL = "15:30:00";
const RETRY_MS = 15000;
// Ticked whatever the step (M12): the 排板 decision, the open, the close auction's result.
const ALWAYS = Object.freeze(["09:19:45", "09:30:00", RETRY_FROM]);
// Never skipped when a request runs past them: those, the settle and its deadline.
const FIXED = Object.freeze([...ALWAYS, SETTLE_FROM, RETRY_UNTIL]);
const SESSIONS = Object.freeze([["09:15:00", "11:30:00"], ["13:00:00", "15:00:00"]]);
const LADDER = Object.freeze([3000, 6000, 15000]);
const SLOW_MS = 2000;
const BAD_IN_A_ROW = 3;
const FAILS_TO_PAUSE = 4; // failed requests in a row before the watch stops asking for a while
const PAUSE_MS = 10 * 60_000;
const SOURCE_RETRY_MS = 60_000; // a list source that failed is asked again at most once a minute
const GAP_MS = 60_000;
const MAX_SLEEP_MS = 60_000;
const TAPE_LIST = 30; // WATCH_MAX less the 10 places kept for the key looks

const valid = (symbol) => typeof symbol === "string" && SYMBOL.test(symbol);
const symbolOf = (item) => (typeof item === "string" ? item : item?.symbol);
const instantOf = (date, clock) => new Date(`${date}T${clock}+08:00`);
const segmentAt = (clock) => SEGMENTS.find((s) => clock >= s.from && clock < s.to) ?? null;

function dayAfter(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * How often to look at `at`: null when not at all, else { stepMs, staleMs, from }
 * (`from`, the stretch's start; a one-shot look has stepMs and staleMs null).
 */
export function cadenceAt(at, isTrading = isKnownTradingDate) {
  const { date, clock } = beijing(at);
  if (isTrading(date) !== true) return null;
  const segment = segmentAt(clock);
  if (segment) return { stepMs: segment.stepMs, staleMs: segment.staleMs, from: segment.from };
  if (ONE_SHOTS.includes(clock)) return { stepMs: null, staleMs: null, from: clock };
  return null;
}

/**
 * The next tick after `at`: on the grid of `stepMs` (the stretch's own step
 * when null) from the start of the stretch `at` is in, or an earlier fixed
 * instant; outside the stretches, the next stretch's start, a one-shot, or a
 * trading day's 09:10:00 (where the tape list is built). A day the calendar
 * does not know counts as a trading day here, so the watch wakes and says so.
 */
export function nextTickAt(at, stepMs = null, isTrading = isKnownTradingDate) {
  const when = at instanceof Date ? at : new Date(at);
  const atMs = when.getTime();
  const { date, clock } = beijing(when);
  if (isTrading(date) === true) {
    const candidates = [];
    const segment = segmentAt(clock);
    if (segment) {
      const step = stepMs ?? segment.stepMs;
      const start = instantOf(date, segment.from).getTime();
      const next = start + (Math.floor((atMs - start) / step) + 1) * step;
      if (next < instantOf(date, segment.to).getTime()) candidates.push(next);
    }
    for (const c of [LIST_FROM, ...SEGMENTS.map((s) => s.from), ...ONE_SHOTS, ...ALWAYS]) {
      const t = instantOf(date, c).getTime();
      if (t > atMs) candidates.push(t);
    }
    if (candidates.length) return new Date(Math.min(...candidates));
  }
  let day = date;
  for (let i = 0; i < 31; i += 1) {
    day = dayAfter(day);
    if (isTrading(day) !== false) return instantOf(day, LIST_FROM);
  }
  return instantOf(day, LIST_FROM);
}

/**
 * The tape list before the open: the previous trading day's limit-ups by
 * streak (highest first, ties in their order), then the cores; no repeats,
 * at most `max − reserve`.
 */
export function tapeListOf({ previousUp = [], cores = [], max = WATCH_MAX, reserve = 10 } = {}) {
  const up = (Array.isArray(previousUp) ? previousUp : [])
    .map((member, i) => ({ symbol: symbolOf(member), streak: Number.isFinite(member?.streak) ? member.streak : 0, i }))
    .sort((a, b) => b.streak - a.streak || a.i - b.i)
    .map((member) => member.symbol);
  const out = [];
  const cap = Math.max(0, max - reserve);
  for (const symbol of [...up, ...(Array.isArray(cores) ? cores : []).map(symbolOf)]) {
    if (out.length >= cap) break;
    if (valid(symbol) && !out.includes(symbol)) out.push(symbol);
  }
  return out;
}

// How old the newest quote of a look may be at `at`; null when not judged.
const staleMsAt = (at) => segmentAt(beijing(at).clock)?.staleMs ?? null;

// The first seconds of 09:30 and 13:00: the market has not printed since the
// opening auction (09:25) or the morning close (11:30), so a look whose newest
// quote is from then is only early, not stale — no gap, not down.
const QUIET = Object.freeze([
  { from: "09:30:00", to: "09:30:10", printedFrom: "09:25:00" },
  { from: "13:00:00", to: "13:00:10", printedFrom: "11:29:00" },
]);

function waitingForPrint(at, newestMs) {
  if (!Number.isFinite(newestMs)) return false;
  const look = beijing(at);
  const quote = beijing(newestMs);
  return quote.date === look.date
    && QUIET.some((q) => look.clock >= q.from && look.clock <= q.to && quote.clock >= q.printedFrom && quote.clock < q.from);
}

// The milliseconds of the sessions (09:15–11:30, 13:00–15:00 of `date`) between `fromMs` and `toMs`.
function watchedBetween(date, fromMs, toMs) {
  let total = 0;
  for (const [from, to] of SESSIONS) {
    const start = Math.max(fromMs, instantOf(date, from).getTime());
    const end = Math.min(toMs, instantOf(date, to).getTime());
    if (end > start) total += end - start;
  }
  return total;
}

/** A tape line as the account's look: parsed, and judged stale by when its answer came back. */
export function lookOf(line) {
  const at = new Date(line.at);
  const failed = { at, fetched: at, ok: false, stale: false, books: new Map() };
  if (typeof line.text !== "string") return failed;
  let books;
  try {
    books = parseTencentBooks(line.text, line.symbols.filter(valid));
  } catch {
    return failed;
  }
  let newest = -Infinity;
  for (const book of books) if (Number.isFinite(book.quotedMs)) newest = Math.max(newest, book.quotedMs);
  const staleMs = staleMsAt(at);
  const stale = staleMs !== null && !(at.getTime() + (line.ms ?? 0) - newest <= staleMs) && !waitingForPrint(at, newest);
  return { at, fetched: at, ok: true, stale, books: new Map(books.map((book) => [book.symbol, book])) };
}

const describe = (error) => String(error?.code ?? error?.message ?? error ?? "error");

// Any `v_...="..."` assignment, a stock's quote or Tencent's `v_pv_none_match`: the answer is Tencent's.
const ANSWER_LINE = /(?:^|[;\r\n])\s*(?:var\s+)?v_[A-Za-z0-9_]+\s*=\s*"[^"\r\n]*"/;

// A request that failed: refused, cut off, unreadable, or answered with no quote line at all.
const failedRequest = (line, look) => !look.ok || !ANSWER_LINE.test(line.text);

/**
 * @param {object} options
 *   account: the paper account (symbols, onLook, rebuildDay, noteGap, status);
 *   fetchText(symbols, { timeoutMs }) → the decoded Tencent text (market-provider fetchQuoteText);
 *   tape: quote-tape.mjs createTape, or null (no tape: nothing written, nothing rebuilt);
 *   now: the clock; timers: { setTimeout, clearTimeout };
 *   recordOnly: keep a tape list besides the account's codes;
 *   previousUp(date) → the limit-ups of the trading day before `date` ([{ symbol, streak }]);
 *   cores() → the theme list's core codes; log(message).
 */
export function createQuoteWatcher({
  account, fetchText, tape = null, now = () => new Date(), timers = globalThis,
  recordOnly = false, previousUp = () => [], cores = () => [], log = () => {},
}) {
  let on = false;
  let timer = null;
  let due = null;
  let inFlight = false;
  let fresh = true; // the next tick is the first since the start
  let today = null; // what this trading day has shown
  let level = 0; // how far the cadence is stepped down
  let bad = { count: 0, since: null };
  let fails = 0; // failed requests in a row
  let pausedUntil = null; // no request before this
  let lastFailed = false;
  let lastSymbols = [];
  let noCalendar = false;
  let current = { state: "idle", since: null };
  let generation = 0; // bumped by start() and stop(): a run of an older generation stops

  const safely = (what, work, fallback) => {
    try {
      return work();
    } catch (error) {
      log(`盯盘：${what}出错：${error?.message ?? error}`);
      return fallback;
    }
  };

  // A new trading day: today's tape, if there is one, rebuilds the account's day and the tape list.
  function ensureDay(date) {
    if (today?.date === date) return;
    if (today && !today.closed) closeDay(today);
    today = {
      date, list: null, lastMs: null, lastAsked: null, gaps: [], retrying: false, closed: false,
      sources: { up: false, cores: false }, // which of the list's sources have answered once
      triedMs: { up: -Infinity, cores: -Infinity }, // when each source last failed
      logged: { up: false, cores: false }, // a failing source is logged once a day
    };
    level = 0;
    bad = { count: 0, since: null };
    fails = 0;
    lastFailed = false;
    if (!tape) return;
    // A day gzipped before a restart is done: no more looks, no more requests.
    today.closed = safely("看带子收没收", () => tape.isClosed(date), false);
    const { lines } = safely("读带子", () => tape.read(date), { lines: [] });
    if (!lines.length) return;
    safely("重建当天", () => account.rebuildDay(lines.map(lookOf)));
    const last = lines.at(-1);
    today.lastMs = Date.parse(last.at);
    today.lastAsked = last.symbols;
    if (recordOnly) {
      today.list = last.symbols.filter(valid).slice(0, WATCH_MAX);
      today.sources = { up: true, cores: true };
    }
  }

  // One list source, asked until it answers once; after a failure, again at
  // most once a minute, and the failure is logged once a day.
  function fromSource(key, what, read, atMs) {
    if (today.sources[key] || atMs - today.triedMs[key] < SOURCE_RETRY_MS) return [];
    try {
      const got = read();
      today.sources[key] = true;
      return got;
    } catch (error) {
      today.triedMs[key] = atMs;
      if (!today.logged[key]) log(`盯盘：取${what}出错（一分钟后再试，今天不再记）：${error?.message ?? error}`);
      today.logged[key] = true;
      return [];
    }
  }

  // Builds the list, and fills it from a source that failed before (until each has answered once).
  function ensureList(at) {
    if (!recordOnly || beijing(at).clock < LIST_FROM) return;
    const { sources } = today;
    if (today.list !== null && sources.up && sources.cores) return;
    const up = fromSource("up", "上一个交易日的涨停股", () => previousUp(today.date), at.getTime());
    const core = fromSource("cores", "题材核心", () => cores(), at.getTime());
    const built = tapeListOf({ previousUp: up, cores: core });
    if (today.list === null) {
      today.list = built;
      return;
    }
    // Only added to, and the pre-open part stays within its 30.
    for (const symbol of built) {
      if (today.list.length >= TAPE_LIST) break;
      if (!today.list.includes(symbol)) today.list.push(symbol);
    }
  }

  function closeDay(day) {
    day.closed = true;
    if (!tape) return;
    safely("收起带子", () => {
      tape.close(day.date);
      tape.prune(day.date);
    });
  }

  // The base step at `at` stepped down `level` times; null outside the stretches.
  function stepAt(at) {
    const base = segmentAt(beijing(at).clock)?.stepMs ?? null;
    if (base === null) return null;
    const ladder = [base, ...LADDER.filter((s) => s > base)];
    return ladder[Math.min(level, ladder.length - 1)];
  }

  // The codes of one request: the account's (orders, holdings, the plan's), then the tape list.
  function toAsk() {
    const fromAccount = safely("问账户要盯什么", () => (account.symbols() ?? []).map(symbolOf), []);
    const out = [];
    for (const symbol of [...fromAccount, ...(recordOnly ? today.list ?? [] : [])]) {
      if (out.length >= WATCH_MAX) break;
      if (valid(symbol) && !out.includes(symbol)) out.push(symbol);
    }
    return out;
  }

  // `asked`: the codes of this look. Nothing watched before (the last look asked nothing,
  // or with no trace today, nothing to ask now) is no gap.
  function noteGap(at, asked) {
    const traced = today.lastMs !== null;
    const watched = traced ? today.lastAsked?.length > 0 : asked.length > 0;
    if (!watched) return;
    const fromMs = traced ? today.lastMs : instantOf(today.date, SESSIONS[0][0]).getTime();
    const missed = watchedBetween(today.date, fromMs, at.getTime());
    if (missed <= (traced ? GAP_MS : 0)) return;
    const gap = { from: new Date(fromMs).toISOString(), to: at.toISOString() };
    today.gaps.push(gap);
    safely("记没盯盘的时段", () => account.noteGap(gap.from, gap.to));
  }

  const hand = (look) => safely("把这一眼交给账户", () => account.onLook(look));

  async function look(at, cadence) {
    const symbols = toAsk();
    lastSymbols = symbols;
    if (cadence?.stepMs) noteGap(at, symbols);
    today.lastMs = at.getTime();
    today.lastAsked = symbols;
    if (!symbols.length) {
      lastFailed = false;
      hand({ at, fetched: false, ok: false, stale: false, books: new Map() });
      return;
    }
    const base = cadence?.stepMs ?? null;
    const timeoutMs = base !== null && base <= 3000 ? 2500 : 5000;
    let line;
    inFlight = true;
    try {
      try {
        const text = await fetchText(symbols, { timeoutMs });
        line = { v: 1, at: at.toISOString(), ms: now().getTime() - at.getTime(), symbols, text: String(text) };
      } catch (error) {
        line = { v: 1, at: at.toISOString(), ms: now().getTime() - at.getTime(), symbols, error: describe(error) };
      }
      try {
        tape?.append(today.date, line);
      } catch (error) {
        // A day closed before a restart is done; anything else only costs the tape a line.
        if (/already closed/.test(error?.message ?? "")) today.closed = true;
        else log(`盯盘：写带子出错：${error?.message ?? error}`);
      }
      const seen = lookOf(line);
      lastFailed = !seen.ok;
      // An answer with no quote line in it at all (a refusal page) is a failed request too.
      const unreadable = failedRequest(line, seen);
      level = unreadable || line.ms > SLOW_MS ? Math.min(level + 1, LADDER.length) : 0;
      if (!seen.ok || seen.stale) bad = { count: bad.count + 1, since: bad.since ?? at };
      else bad = { count: 0, since: null };
      fails = unreadable ? fails + 1 : 0;
      if (fails >= FAILS_TO_PAUSE) {
        fails = 0;
        level = 0; // the asking starts again on the stretch's own step
        pausedUntil = new Date(now().getTime() + PAUSE_MS);
        log(`盯盘：腾讯连着 ${FAILS_TO_PAUSE} 次没回好（${line.error ?? "回的读不出来"}），停 10 分钟，${beijing(pausedUntil).clock} 再问`);
      }
      hand(seen);
    } finally {
      inFlight = false;
    }
  }

  /** One tick at now: the day, the tape list, and the look that is due. Never rejects. */
  async function tick() {
    if (inFlight) return { skipped: true };
    const at = now();
    const { date, clock } = beijing(at);
    const trading = isKnownTradingDate(date);
    noCalendar = trading === null;
    const first = fresh;
    fresh = false;
    if (trading !== true) {
      track(at);
      return { looked: false };
    }
    ensureDay(date);
    ensureList(at);
    let pauseEnded = false;
    if (pausedUntil !== null) {
      if (at.getTime() < pausedUntil.getTime()) {
        track(at);
        return { looked: false, paused: true };
      }
      pausedUntil = null;
      pauseEnded = true;
    }
    // A start, or a pause's end: instants after the close may have gone by unseen.
    const catchUp = first || pauseEnded;
    let looked = false;
    if (!today.closed) {
      const cadence = cadenceAt(at);
      const retryWindow = clock >= RETRY_FROM && clock <= RETRY_UNTIL;
      if (cadence || (retryWindow && (today.retrying || catchUp))) {
        await look(at, cadence);
        looked = true;
        if (clock >= RETRY_FROM) {
          const waiting = safely("问账户等不等收盘价", () => Boolean(account.status()?.waitingClose), false);
          today.retrying = clock < RETRY_UNTIL && (waiting || lastFailed);
        }
      } else if (catchUp && clock > RETRY_UNTIL) {
        // Started, or the pause ended, after 15:30: the account settles with what it has.
        hand({ at, fetched: false, ok: false, stale: false, books: new Map() });
        looked = true;
        today.retrying = false;
      }
      if (!today.closed && clock >= SETTLE_FROM && !today.retrying) closeDay(today);
    }
    track(at);
    return { looked };
  }

  const pausedAt = (at) => pausedUntil !== null && at.getTime() < pausedUntil.getTime();

  function stateAt(at) {
    if (noCalendar) return { state: "no-calendar", since: null };
    if (bad.count >= BAD_IN_A_ROW || pausedAt(at)) return { state: "down", since: bad.since };
    if (level > 0) return { state: "slow", since: null };
    if (cadenceAt(at) && lastSymbols.length) return { state: "watching", since: null };
    return { state: "idle", since: null };
  }

  // Keeps when the state was entered.
  function track(at) {
    const next = stateAt(at);
    if (next.state !== current.state) current = { state: next.state, since: next.since ?? at };
    else if (next.since && next.since !== current.since) current = { state: next.state, since: next.since };
  }

  // A pause moves the next tick to the first one from its end; one ending at or
  // after 15:00:10 of a day not yet closed ticks at its very end.
  function nextDue(at) {
    if (pausedAt(at)) {
      const end = beijing(pausedUntil);
      if (today?.date === end.date && !today.closed && end.clock >= RETRY_FROM) return new Date(pausedUntil.getTime());
    }
    const after = pausedAt(at) ? new Date(pausedUntil.getTime() - 1) : at;
    const { date, clock } = beijing(after);
    if (today?.date === date && today.retrying && clock >= RETRY_FROM && clock < RETRY_UNTIL) {
      const from = instantOf(date, RETRY_FROM).getTime();
      const grid = from + (Math.floor((after.getTime() - from) / RETRY_MS) + 1) * RETRY_MS;
      const marks = [grid, instantOf(date, SETTLE_FROM).getTime(), instantOf(date, RETRY_UNTIL).getTime()];
      return new Date(Math.min(...marks.filter((t) => t > after.getTime())));
    }
    return nextTickAt(after, stepAt(after));
  }

  const isFixed = (when) => when.getMilliseconds() === 0 && FIXED.includes(beijing(when).clock);

  function arm(gen) {
    const delay = Math.max(0, Math.min(due.getTime() - now().getTime(), MAX_SLEEP_MS));
    timer = timers.setTimeout(() => wake(gen), delay);
  }

  // Sleeps a minute at most, then reads the clock again: a sleeping machine or a moved clock is caught up.
  function wake(gen) {
    timer = null;
    if (!on || gen !== generation) return;
    if (now().getTime() >= due.getTime()) run(gen);
    else arm(gen);
  }

  async function run(gen) {
    if (!on || gen !== generation) return;
    const started = now();
    try {
      await tick();
    } catch (error) {
      log(`盯盘：这一跳出错：${error?.message ?? error}`);
    }
    // Stopped, or stopped and started again, while the request was out: this loop ends here.
    if (!on || gen !== generation) return;
    let next = nextDue(started);
    // Grid ticks passed while the request was out are skipped; the fixed instants are not.
    if (next.getTime() <= now().getTime() && !isFixed(next)) next = nextDue(now());
    due = next;
    arm(gen);
  }

  return {
    start() {
      if (on) return undefined;
      on = true;
      fresh = true;
      generation += 1;
      return run(generation);
    },

    stop() {
      on = false;
      generation += 1;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },

    tick,

    status() {
      const at = now();
      noCalendar = isKnownTradingDate(beijing(at).date) === null;
      track(at);
      const { state, since } = current;
      const texts = {
        "no-calendar": "交易日历缺失，盯盘停了",
        down: `盯盘断了，从 ${since ? beijing(since).clock : ""} 起${pausedAt(at) ? `；腾讯连着不回，${beijing(pausedUntil).clock} 再问` : ""}`,
        slow: "盯盘变慢了",
        watching: "盯盘中",
        idle: cadenceAt(at) ? "没有要盯的股票" : "现在不是盯盘的时候",
      };
      return {
        state,
        since: since ? since.toISOString() : null,
        stepMs: stepAt(at),
        pausedUntil: pausedAt(at) ? pausedUntil.toISOString() : null,
        symbols: [...lastSymbols],
        recordOnly: Boolean(recordOnly),
        tapeSymbols: recordOnly && today?.date === beijing(at).date ? [...(today.list ?? [])] : [],
        gaps: today?.date === beijing(at).date ? today.gaps.map((gap) => ({ ...gap })) : [],
        text: texts[state],
      };
    },

    /** Adds codes to today's tape list (record-only), up to WATCH_MAX; never drops one. → the codes added. */
    addToTape(symbols) {
      if (!recordOnly) return [];
      const at = now();
      const { date, clock } = beijing(at);
      if (isKnownTradingDate(date) !== true || clock < LIST_FROM) return [];
      ensureDay(date);
      ensureList(at);
      const added = [];
      for (const symbol of (Array.isArray(symbols) ? symbols : []).map(symbolOf)) {
        if (today.list.length >= WATCH_MAX) break;
        if (valid(symbol) && !today.list.includes(symbol)) {
          today.list.push(symbol);
          added.push(symbol);
        }
      }
      return added;
    },
  };
}

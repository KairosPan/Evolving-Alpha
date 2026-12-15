// Today's limit-up reasons, kept for the lines (line-groups). The pool's own
// stocks may carry their Tonghuashun reasons; the ones that don't are asked
// for by date through `fetchReasons` (wired to the gated Tonghuashun pool),
// but only while some asked-about stock still has none and at least `minGapMs`
// has passed since the last ask (a failed ask counts, so a failing source is
// not hammered). Kept in the cache directory (pool-reasons.json) for the most
// recent date asked about only; a new date starts fresh.

const FILE = "pool-reasons.json";
const MIN_GAP_MS = 300_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const cleanReasons = (value) => (Array.isArray(value) ? value.filter((tag) => typeof tag === "string" && tag) : []);

/**
 * `getStore()` gives the cache store at each read and write; `fetchReasons(
 * dateYmd)` answers [{ symbol, reasons }] for a day (null: no source).
 * reasonsFor(date, stocks) answers a Map of symbol -> reasons for the asked
 * stocks that have known reasons. It never throws. knownFor(date, stocks) is
 * the same answer from what the book already holds, without asking.
 */
export function createReasonBook({ getStore, fetchReasons = null, now = () => new Date(), minGapMs = MIN_GAP_MS } = {}) {
  let state = null; // { date, askedAt, reasons: { symbol: string[] } }
  let inflight = null; // { date, promise }

  function load() {
    if (state) return state;
    state = { date: null, askedAt: -Infinity, reasons: {} };
    try {
      const file = getStore().readJson(FILE, null);
      if (file?.v === 1 && DATE_RE.test(file.date) && isObject(file.reasons)) {
        state.date = file.date;
        state.askedAt = Number.isFinite(file.askedAt) ? file.askedAt : -Infinity;
        for (const [symbol, tags] of Object.entries(file.reasons)) {
          const kept = cleanReasons(tags);
          if (kept.length) state.reasons[symbol] = kept;
        }
      }
    } catch { /* an empty book */ }
    return state;
  }
  function write() {
    try {
      getStore().writeJson(FILE, { v: 1, date: state.date, askedAt: Number.isFinite(state.askedAt) ? state.askedAt : null, reasons: state.reasons });
    } catch { /* kept in memory all the same */ }
  }
  function focus(date) {
    const book = load();
    if (book.date !== date) { book.date = date; book.askedAt = -Infinity; book.reasons = {}; }
    return book;
  }

  async function ask(date) {
    const book = focus(date);
    book.askedAt = now().getTime();
    try {
      const rows = await fetchReasons(date.replaceAll("-", ""));
      if (state.date === date) {
        for (const row of Array.isArray(rows) ? rows : []) {
          const tags = cleanReasons(row?.reasons);
          if (typeof row?.symbol === "string" && tags.length) book.reasons[row.symbol] = tags;
        }
      }
    } catch { /* what is known stays; the gap keeps the source from being hammered */ }
    write();
  }

  async function reasonsFor(date, stocks) {
    try {
      const list = Array.isArray(stocks) ? stocks.filter((stock) => typeof stock?.symbol === "string") : [];
      if (!DATE_RE.test(date)) return new Map();
      // One ask in flight at a time; a call for another date waits its turn.
      while (inflight && inflight.date !== date) await inflight.promise;
      const book = focus(date);
      let changed = false;
      for (const stock of list) {
        const tags = cleanReasons(stock.reasons);
        if (tags.length && JSON.stringify(book.reasons[stock.symbol]) !== JSON.stringify(tags)) { book.reasons[stock.symbol] = tags; changed = true; }
      }
      if (changed) write();
      const missing = () => list.some((stock) => !book.reasons[stock.symbol]);
      if (typeof fetchReasons === "function" && missing()) {
        if (inflight) await inflight.promise;
        else if (now().getTime() - book.askedAt >= minGapMs) {
          const promise = ask(date).finally(() => { inflight = null; });
          inflight = { date, promise };
          await promise;
        }
      }
      const answer = new Map();
      const current = state.date === date ? state.reasons : {};
      for (const stock of list) if (current[stock.symbol]) answer.set(stock.symbol, [...current[stock.symbol]]);
      return answer;
    } catch {
      return new Map();
    }
  }

  function knownFor(date, stocks) {
    try {
      const book = load();
      const answer = new Map();
      if (book.date !== date || !Array.isArray(stocks)) return answer;
      for (const stock of stocks) if (book.reasons[stock?.symbol]) answer.set(stock.symbol, [...book.reasons[stock.symbol]]);
      return answer;
    } catch {
      return new Map();
    }
  }

  return { reasonsFor, knownFor };
}

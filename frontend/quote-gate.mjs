// One gate for the quote reads of the answerer (line-answerer.mjs: the day's
// closes the bars lack), the morning forecast, the auction check and the score
// after the close (stage 2C; the owner allowed them on 2026-12-18: at most
// seven a trading day, counted in quote-days.mjs). The reads go one at
// a time, at most three in any minute, and after a failure (no answer, an
// HTTP error, an answer without one priced quote) nothing is sent for ten
// minutes. What the gate knows is kept in the cache directory's
// quote-gate.json, so a restart does not forget a cool-down or the minute's
// count, and two workbenches on one machine count together.
//
// It is the pool gate (eastmoney-gate.mjs) with its own file and name. The
// market tab's own quote reads (every 15 seconds while it is open, with their
// own cache and cool-down in market-service.mjs) do not go through it.
import { createPoolGate, poolGateStateIn } from "./eastmoney-gate.mjs";

export const QUOTE_GATE_FILE = "quote-gate.json";
const MAX_ASKS = 3;
const WINDOW_MS = 60_000;
const COOL_MS = 600_000;

/**
 * run(task) and coolingUntil(), as createPoolGate's: rejects with code
 * POOL_COOLING while cooling and POOL_BUSY when the minute stays full.
 * `getStore` gives the cache directory's store (called at each read and
 * write); without it the gate counts in memory only.
 */
export function createQuoteGate({ getStore = null, now, sleep } = {}) {
  return createPoolGate({
    now, sleep, name: "腾讯报价", maxAsks: MAX_ASKS, windowMs: WINDOW_MS, coolMs: COOL_MS,
    state: getStore ? poolGateStateIn(getStore, QUOTE_GATE_FILE) : null,
  });
}

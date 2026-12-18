// The paper account's risk gates (design §7.6): the settings, total assets,
// the daily-loss and drawdown locks, and the nine gates every order passes in
// order before it is placed. Pure: no clock, no files. Money is integer cents,
// quantities shares, dates Beijing's.
//
// paper-settings.jsonl holds one whole set of values a line:
//   { values: {maxNames, nameShare, dailyLossPct, drawdownPct}, at (ISO), by, why, opId }
// The last line whose values pass checkSettings is in force; the opId lets a
// retried save be told from a new one (preflight M4) and is not read here.
//
// Gate 2 for an auction order checks only the code, the name and the limits:
// nothing has traded when the 排板 goes in at 09:15 (preflight D8). Every other
// order (continuous, and held ones decided from 09:25 or at lunch) needs a
// trade today.
import { beijing, checkPrice, inScope, lotsDown, rulesOn, worstFees } from "./exchange-rules.mjs";
import { frozenBy, liveOn, sellableOf } from "./paper-ledger.mjs";
import { STAGE_TO_MODE } from "./mode-words.js";

// The stages a look can judge (cycle-reading.mjs); an entry's modes name some of them.
const STAGES = new Set(Object.keys(STAGE_TO_MODE));

export const DEFAULT_SETTINGS = Object.freeze({ maxNames: 3, nameShare: Object.freeze([1, 3]), dailyLossPct: 3, drawdownPct: 15 });
export const SETTINGS_FILE = "paper-settings.jsonl";

const KEYS = ["maxNames", "nameShare", "dailyLossPct", "drawdownPct"];
const wholeIn = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
// A percentage in range with at most one decimal, so the locks compare in whole numbers.
const tenthsIn = (n, low, high) =>
  typeof n === "number" && Number.isFinite(n) && n >= low && n <= high && Math.abs(n * 10 - Math.round(n * 10)) < 1e-9;

/**
 * The values, frozen, when they are a whole valid set: maxNames 1–10;
 * nameShare [num, den] with 1 ≤ num ≤ den ≤ 10; dailyLossPct 0.5–20 and
 * drawdownPct 1–50, to a tenth. Otherwise RangeError.
 */
export function checkSettings(values) {
  if (values === null || typeof values !== "object" || Array.isArray(values)) throw new RangeError("settings must be an object");
  const keys = Object.keys(values);
  if (keys.length !== KEYS.length || !KEYS.every((key) => keys.includes(key)))
    throw new RangeError(`settings must have exactly ${KEYS.join(", ")}`);
  const { maxNames, nameShare, dailyLossPct, drawdownPct } = values;
  if (!wholeIn(maxNames, 1, 10)) throw new RangeError(`maxNames must be a whole number 1–10: ${maxNames}`);
  if (!Array.isArray(nameShare) || nameShare.length !== 2 || !wholeIn(nameShare[0], 1, 10) || !wholeIn(nameShare[1], nameShare[0], 10))
    throw new RangeError(`nameShare must be [num, den] with 1 ≤ num ≤ den ≤ 10: ${JSON.stringify(nameShare)}`);
  if (!tenthsIn(dailyLossPct, 0.5, 20)) throw new RangeError(`dailyLossPct must be 0.5–20 to a tenth: ${dailyLossPct}`);
  if (!tenthsIn(drawdownPct, 1, 50)) throw new RangeError(`drawdownPct must be 1–50 to a tenth: ${drawdownPct}`);
  return Object.freeze({ maxNames, nameShare: Object.freeze([nameShare[0], nameShare[1]]), dailyLossPct, drawdownPct });
}

/** The settings in force: the last line of paper-settings.jsonl whose values pass; the defaults when none does. */
export function readSettings(records) {
  for (let i = (records?.length ?? 0) - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (record === null || typeof record !== "object") continue;
    try {
      const values = checkSettings(record.values);
      return { values, at: record.at ?? null, by: record.by ?? null, why: record.why ?? null };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return { values: DEFAULT_SETTINGS, at: null, by: null, why: null };
}

// Before 09:25 a holding is valued at the last settle's close: the auction's
// price shakes with cancellations and the last price does not move.
const BEFORE_0925 = new Set(["pre", "open-auction", "open-auction-locked", "closed", "unknown"]);
const positive = (cents) => Number.isInteger(cents) && cents > 0;
const closeOf = (closes, symbol) => (closes instanceof Map ? closes.get(symbol) : closes?.[symbol]);

/**
 * Cash (with what resting buys hold back) and the holdings' value. Before
 * 09:25 a holding is at the last settle's close (`settleCloses`, by default
 * the account's latest settle), else the quote's previous close; from 09:25 at
 * the last price. A holding with no price at all is at its cost.
 */
export function totalAssets(account, { phase, books, settleCloses = account.lastSettle?.closesCents } = {}) {
  const early = BEFORE_0925.has(phase);
  let total = account.cashCents;
  for (const [symbol, position] of account.positions) {
    const quote = books instanceof Map ? books.get(symbol) : books?.[symbol];
    const settled = closeOf(settleCloses, symbol);
    const order = early ? [settled, quote?.prevClose, quote?.last] : [quote?.last, settled, quote?.prevClose];
    const price = order.find(positive);
    total += price === undefined ? position.costCents : price * position.qty;
  }
  return total;
}

// The equity the daily lock measures from: the latest settle of a day before
// `date`, or the capital when nothing has been settled before it.
function dailyBase(account, date) {
  let base = null;
  for (const settle of account.settles) if (settle.date < date && (!base || settle.date >= base.date)) base = settle;
  return base ? base.equityCents : account.opened?.capitalCents ?? 0;
}

// total ≤ base × (100 − pct)%, in whole numbers (pct is to a tenth).
const atOrUnder = (total, base, pct) => total * 1000 <= base * (1000 - Math.round(pct * 10));

/**
 * The two locks, edges included: daily when total assets are at or under
 * (100 − dailyLossPct)% of the last settle before `date` (or locked already
 * that day); drawdown when at or under (100 − drawdownPct)% of the peak (or
 * locked already, until the owner resumes).
 */
export function lockState(account, totalCents, settings, date) {
  const dailyLocked = account.controls.dailyLockOn === date || atOrUnder(totalCents, dailyBase(account, date), settings.dailyLossPct);
  const drawdownLocked = account.controls.drawdownLocked || atOrUnder(totalCents, account.peakCents, settings.drawdownPct);
  return { dailyLocked, drawdownLocked };
}

const refuse = (gate, why, extra = {}) => ({ ok: false, gate, why, ...extra });

// Gate 2: the quote is fresh and quoted today (a book still showing the day
// before carries the day before's limits); an auction order needs the code,
// the name and the limits; any other order needs a trade today.
function quoteGate(sideOf, symbol, name, venue, { book, fresh, date }) {
  if (!book) return refuse(2, "没有报价");
  if (!fresh) return refuse(2, "报价不新");
  if (!Number.isFinite(book.quotedMs) || beijing(book.quotedMs).date !== date) return refuse(2, "报价还不是今天的");
  if (sideOf === "buy") {
    const scope = inScope({ symbol, name: book.name || name });
    if (!scope.ok) return refuse(2, `不在交易范围：${scope.why}`);
  }
  if (venue !== "auction") {
    if (!(book.volume > 0) || !positive(book.last)) return refuse(2, "今天还没成交（可能停牌）");
  } else if (!positive(book.prevClose) || !positive(book.limitUp) || !positive(book.limitDown)) {
    return refuse(2, "昨收和涨跌停价读不出来");
  }
  return null;
}

// Gate 3: what each phase takes. The opening auction takes auction orders;
// 09:25–09:30 held ones (sent at 09:30:00); continuous trading continuous
// ones; lunch only the owner's sell, held to 13:00:00; nothing new otherwise.
function phaseGate(sideOf, phase, venue) {
  switch (phase) {
    case "open-auction":
    case "open-auction-locked":
      return venue === "auction" ? null : refuse(3, "开盘集合竞价只收竞价的单");
    case "no-orders":
      return venue === "held" ? null : refuse(3, "09:25–09:30 交易所不收单，只能压到 09:30 报出");
    case "continuous":
      return venue === "continuous" ? null : refuse(3, "连续竞价只收连续竞价的单");
    case "lunch":
      return sideOf === "sell" && venue === "held" ? null : refuse(3, "午休不下新单");
    case "close-auction":
      return refuse(3, "14:57 以后不下新单");
    case "after":
      return refuse(3, "15:00 以后不下新单");
    case "pre":
      return refuse(3, "09:15 以前不下单");
    default:
      return refuse(3, "今天不是交易日");
  }
}

// The orders of `account` live on `date`.
function* liveOrders(account, date) {
  for (const id of account.live) {
    const order = account.orders.get(id);
    if (liveOn(order, date)) yield order;
  }
}

/**
 * The nine gates for a buy, in order (design §7.6; 9 is for sells). The
 * quantity is what gate 6 sizes and gates 7 and 8 may trim, always in lots.
 * A gate-4 refusal carries pause: true (the entry waits for its stage).
 */
export function checkBuy(intent, ctx) {
  const { account, date, phase, venue, book, settings, totalCents, locks, stage, soldToday } = ctx;
  const rules = ctx.rules ?? rulesOn(date);
  const { symbol, name, fraction, priceCents, modes } = intent;

  if (account.controls.stopped) return refuse(1, "停手开着，不开新仓");
  if (locks?.dailyLocked) return refuse(1, "日亏损闸锁着，今天不开新仓");
  if (locks?.drawdownLocked) return refuse(1, "回撤闸锁着，等所有者恢复");

  const quote = quoteGate("buy", symbol, name, venue, ctx);
  if (quote) return quote;

  const timing = phaseGate("buy", phase, venue);
  if (timing) return timing;

  if (!Array.isArray(modes) || modes.length === 0 || !modes.every((mode) => STAGES.has(mode)))
    return refuse(4, "这条没写清楚在哪些模式做", { pause: true });
  if (!stage) return refuse(4, "模式读不出来，不开新仓", { pause: true });
  if (!modes.includes(stage))
    return refuse(4, `现在是"${stage}"，不在这条写的模式里`, { pause: true });

  const price = checkPrice("buy", priceCents, book, venue, rules);
  if (!price.ok) return refuse(5, price.why);

  if (!Number.isInteger(fraction) || fraction < 1 || fraction > 10) return refuse(6, "仓位要写 1 到 10 成");
  let qty = Math.min(lotsDown(Math.floor((totalCents * fraction) / (10 * priceCents)), rules), rules.maxQty);
  if (qty < rules.lot) return refuse(6, `${fraction} 成仓位不够 100 股`);

  if (account.positions.has(symbol)) return refuse(7, "已经拿着，不加仓");
  const names = new Set(account.positions.keys());
  for (const order of liveOrders(account, date)) {
    if (order.record.side !== "buy") continue;
    if (order.record.symbol === symbol) return refuse(7, "已有这只的买单，不加仓");
    names.add(order.record.symbol);
  }
  if (soldToday?.has(symbol)) return refuse(7, "今天卖掉的今天不买回");
  if (names.size >= settings.maxNames) return refuse(7, `持仓加场内买单已经 ${settings.maxNames} 只`);
  const [num, den] = settings.nameShare;
  qty = Math.min(qty, lotsDown(Math.floor((totalCents * num) / (den * priceCents)), rules));
  if (qty < rules.lot) return refuse(7, `单只不超过总资产的 ${num}/${den}，缩完不够 100 股`);

  let available = account.cashCents;
  for (const order of liveOrders(account, date)) available -= frozenBy(order);
  qty = Math.min(qty, lotsDown(Math.floor(Math.max(available, 0) / priceCents), rules));
  while (qty >= rules.lot && qty * priceCents + worstFees("buy", qty * priceCents, rules) > available) qty -= rules.lot;
  if (qty < rules.lot) return refuse(8, "现金不够买 100 股");

  return { ok: true, qty, priceCents };
}

/**
 * The gates for a sell, in order: 2 (fresh, and trading or in an auction —
 * a holding out of scope still sells), 3, 5, and 9: every share bought before
 * today that no live sell already takes, none bought today. Locks never stop a sell.
 */
export function checkSell(spec, ctx) {
  const { account, date, phase, book } = ctx;
  const rules = ctx.rules ?? rulesOn(date);
  const { symbol, priceCents, venue } = spec;

  const quote = quoteGate("sell", symbol, null, venue, ctx);
  if (quote) return quote;

  const timing = phaseGate("sell", phase, venue);
  if (timing) return timing;

  const price = checkPrice("sell", priceCents, book, venue, rules);
  if (!price.ok) return refuse(5, price.why);

  const position = account.positions.get(symbol);
  if (!position) return refuse(9, "没有持仓");
  const sellable = sellableOf(position, date);
  if (sellable === 0) return refuse(9, "今天买的不卖，明天才能卖");
  let selling = 0;
  for (const order of liveOrders(account, date))
    if (order.record.side === "sell" && order.record.symbol === symbol) selling += order.remaining;
  const qty = Math.min(sellable - selling, rules.maxQty);
  if (qty <= 0) return refuse(9, "已有卖单在卖这些股");
  return { ok: true, qty };
}

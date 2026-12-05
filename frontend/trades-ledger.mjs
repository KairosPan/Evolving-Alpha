// Append-only trade ledger: check one record, and fold the records into
// holdings and cash. Pure functions: no file access, no clock, no randomness.
//
// Record shapes (one JSONL line each):
//   { kind: "opening", id, opId, recordedAt, cash, positions: [{ symbol, name, qty, cost, asOf }] }
//   { kind: "trade", id, opId, recordedAt, side: "buy" | "sell", symbol, name, qty, price, fee, tradeDate }
//   { kind: "void", id, opId, recordedAt, targetId }

export const SYMBOL_RE = /^(sh(60|68)\d{4}|sz(00|30)\d{4})$/;

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

const MAX_QTY = 10_000_000;
const MAX_PRICE = 100_000;
const DAY_MS = 86_400_000;
const ODD_LOT_WARNING = "买入数量不是 100 的整数倍";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const KINDS = new Set(["opening", "trade", "void"]);
const SIDE_TEXT = { buy: "买入", sell: "卖出" };
const PREFIX_BY_FIRST_DIGIT = { 6: "sh", 0: "sz", 3: "sz" };
const TRADE_FIELDS = {
  side: "买卖方向",
  symbol: "证券代码",
  name: "名称",
  qty: "数量",
  price: "成交价",
  fee: "费用",
  tradeDate: "成交日期",
};
const OPENING_FIELDS = ["symbol", "name", "qty", "cost", "asOf"];

const invalid = (message) => new LedgerError("INVALID_TRADE", message);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// A real calendar day: Date.parse rolls 2026-02-30 into March and rejects
// month 13, so the parsed day must round-trip to the same string.
function isRealDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const day = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value;
}

const previousDay = (date) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

// toPrecision(15) drops binary noise: 0.30000000000000004 → 0.3.
const tidy = (value) => Number(value.toPrecision(15));

// Money is summed in integer cents (分) so cash and results are exact.
// Noise is dropped first (1000.4999999999999 → 1000.5), then rounded half away
// from zero; `|| 0` turns -0 into 0.
function toCents(yuan) {
  const cents = tidy(yuan * 100);
  return Math.sign(cents) * Math.round(Math.abs(cents)) || 0;
}

function requireToday(today) {
  if (!isRealDate(today)) throw new RangeError(`today must be a real YYYY-MM-DD date: ${String(today)}`);
}

// Re-throw a LedgerError with a lead-in that says which row or record it is
// about. `prefix` is a string or a function, so labels are built only on failure.
function within(prefix, check) {
  try {
    return check();
  } catch (error) {
    const lead = typeof prefix === "function" ? prefix() : prefix;
    if (lead && error instanceof LedgerError) throw new LedgerError(error.code, lead + error.message);
    throw error;
  }
}

// An optional field that was not given: an empty form box arrives as "".
const isBlank = (value) => value === undefined || value === null || value === "";

// Order of checks for a date: real YYYY-MM-DD day, then not after today. The
// "not after today" and trading-day checks apply only to a new record (see
// replay); the trading-day check needs the calendar and is done in replay.
function checkDate(value, today, label, isNew) {
  if (!isRealDate(value)) throw invalid(`${label}要写成 ${today} 这样真实存在的日期。`);
  if (isNew && value > today) {
    throw new LedgerError("FUTURE_DATE", `${label} ${value} 晚于今天 ${today}，还没到的日子不能记。`);
  }
  return value;
}

function normalizeSymbol(value) {
  let symbol = value;
  if (typeof symbol === "string" && /^\d{6}$/.test(symbol) && PREFIX_BY_FIRST_DIGIT[symbol[0]]) {
    symbol = PREFIX_BY_FIRST_DIGIT[symbol[0]] + symbol;
  }
  if (typeof symbol !== "string" || !SYMBOL_RE.test(symbol)) {
    throw invalid("证券代码不对：只能记沪深主板、创业板和科创板的股票，写 6 位数字，或者 sz002242 这样带前缀的代码。");
  }
  return symbol;
}

function normalizeName(value, symbol) {
  if (isBlank(value)) return symbol;
  if (typeof value !== "string" || value.trim() === "") throw invalid("名称要是一段文字；不填就用证券代码。");
  return value.trim();
}

function checkQty(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_QTY) {
    throw invalid("数量要是 1 到 10,000,000 之间的整数（股）。");
  }
  return value;
}

function checkPrice(value, label) {
  if (!isNumber(value) || value <= 0 || value > MAX_PRICE) throw invalid(`${label}要大于 0，不超过 100,000 元。`);
  return value;
}

function checkFee(value) {
  if (isBlank(value)) return 0;
  if (!isNumber(value) || value < 0) throw invalid("费用要是不小于 0 的数；没有费用就不填。");
  return value;
}

// `isNew` is false when re-checking a stored record: its dates are then only
// checked for format, never against today.
function cleanTrade(input, today, isNew) {
  if (!isObject(input)) throw invalid("这一笔成交没有内容。");
  const { side } = input;
  if (side !== "buy" && side !== "sell") throw invalid("买卖方向只能是买入或卖出。");
  const symbol = normalizeSymbol(input.symbol);
  const name = normalizeName(input.name, symbol);
  const qty = checkQty(input.qty);
  const price = checkPrice(input.price, "成交价");
  const fee = checkFee(input.fee);
  const tradeDate = isBlank(input.tradeDate) ? today : checkDate(input.tradeDate, today, "成交日期", isNew);
  const warnings = side === "buy" && qty % 100 !== 0 ? [ODD_LOT_WARNING] : [];
  return { side, symbol, name, qty, price, fee, tradeDate, warnings };
}

function cleanOpening(input, today, isNew) {
  if (!isObject(input)) throw invalid("期初没有内容。");
  const { cash } = input;
  if (!isNumber(cash) || cash < 0) throw invalid("期初现金要填一个不小于 0 的数。");
  const given = input.positions ?? [];
  if (!Array.isArray(given)) throw invalid("期初持仓要是一个列表；没有持仓就不填。");
  const asOfDefault = previousDay(today);
  const seen = new Set();
  const positions = given.map((position, index) =>
    within(`期初持仓第 ${index + 1} 行：`, () => {
      if (!isObject(position)) throw invalid("这一行没有内容。");
      const symbol = normalizeSymbol(position.symbol);
      if (seen.has(symbol)) throw invalid(`${symbol} 前面已经写过一行，合成一行再记。`);
      seen.add(symbol);
      return {
        symbol,
        name: normalizeName(position.name, symbol),
        qty: checkQty(position.qty),
        cost: checkPrice(position.cost, "成本价"),
        asOf: isBlank(position.asOf) ? asOfDefault : checkDate(position.asOf, today, "持仓日期", isNew),
      };
    }),
  );
  return { cash, positions };
}

/**
 * Check and clean one trade as a person entered it. An optional field that is
 * undefined, null or "" takes its default: fee 0, name = the code,
 * tradeDate = today. Required fields have no default.
 * @param {object} input
 * @param {{today: string}} options today is the China calendar date, YYYY-MM-DD.
 * @returns {{side: "buy"|"sell", symbol: string, name: string, qty: number,
 * price: number, fee: number, tradeDate: string, warnings: string[]}}
 * @throws {LedgerError} INVALID_TRADE or FUTURE_DATE.
 */
export function normalizeTrade(input, { today }) {
  requireToday(today);
  return cleanTrade(input, today, true);
}

/**
 * Check and clean the opening: cash plus the holdings already owned. Missing or
 * null `positions` means none. A holding's `name` defaults to the code and its
 * `asOf` (undefined, null or "") to the calendar day before `today`; the fold
 * treats the holding as bought on that day at `cost`, without spending cash.
 * @param {object} input
 * @param {{today: string}} options
 * @returns {{cash: number, positions: {symbol: string, name: string, qty: number,
 * cost: number, asOf: string}[]}}
 * @throws {LedgerError} INVALID_TRADE or FUTURE_DATE.
 */
export function normalizeOpening(input, { today }) {
  requireToday(today);
  return cleanOpening(input, today, true);
}

// Fields every stored record needs, whatever its kind.
function checkEnvelope(record, seenIds) {
  if (!isObject(record) || !KINDS.has(record.kind)) throw invalid("记录类型不认识，只能是期初、成交或撤销。");
  if (typeof record.id !== "string" || record.id === "") throw invalid("记录缺少编号。");
  if (seenIds.has(record.id)) throw invalid("记录编号和前面的记录重复。");
  const stamp = record.recordedAt;
  if (typeof stamp !== "string" || !STAMP_RE.test(stamp) || !Number.isFinite(Date.parse(stamp))) {
    throw invalid("记录时间的格式不对。");
  }
}

// A trade or opening must already be in the form normalizeTrade /
// normalizeOpening would produce: nothing left to default, prefix or trim.
// Only the new record (`isNew`) is held to "not after today" and the calendar:
// the calendar grows over time, and an old record must never block a new one.
function checkBody(record, today, isNew, isKnownTradingDate) {
  if (record.kind === "trade") {
    const normal = cleanTrade(record, today, isNew);
    for (const [field, label] of Object.entries(TRADE_FIELDS)) {
      if (normal[field] !== record[field]) throw invalid(`${label}没有按规范保存。`);
    }
    if (isNew && isKnownTradingDate(record.tradeDate) === false) {
      throw new LedgerError("NOT_TRADING_DAY", `${record.tradeDate} 不是交易日，这天不会有成交，检查一下成交日期。`);
    }
    return;
  }
  if (!Array.isArray(record.positions)) throw invalid("期初持仓没有按规范保存。");
  const normal = cleanOpening(record, today, isNew);
  normal.positions.forEach((position, index) => {
    if (OPENING_FIELDS.some((field) => position[field] !== record.positions[index][field])) {
      throw invalid(`期初持仓第 ${index + 1} 行没有按规范保存。`);
    }
  });
}

function describeTrade(trade) {
  return `${trade.tradeDate} ${SIDE_TEXT[trade.side]} ${trade.symbol} ${trade.qty} 股那一笔`;
}

// Names an earlier record in a message, e.g. "已记的 2026-11-26 买入 sz002242 那一笔".
function recordLabel(record, index) {
  if (record?.kind === "opening") return "已记的期初";
  const describable =
    record?.kind === "trade" && SIDE_TEXT[record.side] && SYMBOL_RE.test(record.symbol) && isRealDate(record.tradeDate);
  return describable
    ? `已记的 ${record.tradeDate} ${SIDE_TEXT[record.side]} ${record.symbol} 那一笔`
    : `已记的第 ${index + 1} 条记录`;
}

function sellError(trade, sellable, { isNext, nextKind, today }) {
  if (nextKind === "void") {
    return new LedgerError(
      "VOID_BREAKS_LATER",
      `撤销不了：撤销后，${describeTrade(trade)}只剩 ${sellable} 股可卖。要撤销这一笔，先撤销那笔卖出。`,
    );
  }
  if (isNext) {
    const rule = trade.tradeDate === today ? "今天买的明天才能卖" : "当天买的第二天才能卖";
    return new LedgerError(
      "INSUFFICIENT_SELLABLE",
      `可卖数量不够：${trade.symbol} 在 ${trade.tradeDate} 可卖 ${sellable} 股，这一笔要卖 ${trade.qty} 股（${rule}）。`,
    );
  }
  if (nextKind) {
    return new LedgerError(
      "INSUFFICIENT_SELLABLE",
      `可卖数量不够：记下这一笔后，${describeTrade(trade)}只剩 ${sellable} 股可卖。检查这一笔的日期和数量。`,
    );
  }
  return new LedgerError(
    "INSUFFICIENT_SELLABLE",
    `成交记录对不上：${describeTrade(trade)}只有 ${sellable} 股可卖。补记它之前的买入，或者撤销这笔卖出。`,
  );
}

function addLot(position, date, qty, price, cents) {
  // Moving weighted average of buy prices; fees are not part of the cost.
  position.avgCost =
    position.qty === 0 ? price : tidy((position.avgCost * position.qty + price * qty) / (position.qty + qty));
  position.qty += qty;
  position.lots.push({ date, qty, cents });
  if (date < position.openedOn) position.openedOn = date;
}

const newPosition = (symbol, name, date) => ({
  symbol,
  name,
  qty: 0,
  avgCost: 0,
  openedOn: date,
  lots: [],
  feeCents: 0,
  realizedYuan: 0,
});

/**
 * Replay every record in order; throws on the first violation. Every record is
 * held to its stored form and to the quantity and ordering rules. Only the
 * record at `nextIndex` (the one being appended; -1 for none) is held to the
 * date rules: not after today, and not a known closed day. `nextIndex` also
 * lets the messages say whether the new record or an earlier one is at fault.
 */
function replay(records, { today, isKnownTradingDate, nextIndex }) {
  const nextKind = records[nextIndex]?.kind;
  const lead = (index) => (index === nextIndex ? "" : `${recordLabel(records[index], index)}有问题：`);

  // 1. Envelopes in append order; a void must point at an earlier opening or trade still in effect.
  const byId = new Map();
  const voided = new Set();
  records.forEach((record, index) =>
    within(() => lead(index), () => {
      checkEnvelope(record, byId);
      if (record.kind === "void") {
        const target = byId.get(record.targetId);
        if (!target) throw new LedgerError("VOID_TARGET_MISSING", "要撤销的记录找不到。");
        if (target.kind === "void") throw new LedgerError("VOID_TARGET_MISSING", "撤销记录本身不能再撤销。");
        if (voided.has(target.id)) throw new LedgerError("VOID_TARGET_MISSING", "这条记录已经撤销过了。");
        voided.add(target.id);
      }
      byId.set(record.id, record);
    }),
  );

  // 2. Records still in effect: their contents, then the opening-first rule (append order).
  const active = records
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => record.kind !== "void" && !voided.has(record.id));
  for (const { record, index } of active) {
    within(() => lead(index), () => checkBody(record, today, index === nextIndex, isKnownTradingDate));
  }
  const lateOpening = active.find(({ record }, position) => record.kind === "opening" && position > 0);
  if (lateOpening) {
    throw new LedgerError(
      "OPENING_NOT_FIRST",
      `${lead(lateOpening.index)}期初要记在最前面，可前面已经有记录了。要重记期初，先撤销前面的期初和成交。`,
    );
  }

  // 3. Fold: the opening first, then trades by (tradeDate, recordedAt), ties in append order.
  const opening = active[0]?.record.kind === "opening" ? active[0] : null;
  const trades = active
    .filter(({ record }) => record.kind === "trade")
    .sort(
      (a, b) =>
        compareText(a.record.tradeDate, b.record.tradeDate) ||
        Date.parse(a.record.recordedAt) - Date.parse(b.record.recordedAt) ||
        a.index - b.index,
    );

  const open = new Map();
  const realized = [];
  const soldToday = [];
  let cashCents = 0;
  let feesTodayCents = 0;

  if (opening) {
    cashCents = toCents(opening.record.cash);
    for (const held of opening.record.positions) {
      const position = newPosition(held.symbol, held.name, held.asOf);
      addLot(position, held.asOf, held.qty, held.cost, toCents(held.qty * held.cost));
      open.set(held.symbol, position);
    }
  }

  for (const { record: trade, index } of trades) {
    const amountCents = toCents(trade.qty * trade.price);
    const feeCents = toCents(trade.fee);
    if (trade.tradeDate === today) feesTodayCents += feeCents;

    if (trade.side === "buy") {
      let position = open.get(trade.symbol);
      if (!position) {
        position = newPosition(trade.symbol, trade.name, trade.tradeDate);
        open.set(trade.symbol, position);
      }
      addLot(position, trade.tradeDate, trade.qty, trade.price, amountCents);
      position.feeCents += feeCents;
      cashCents -= amountCents + feeCents;
      continue;
    }

    // Sellable on tradeDate: shares bought before that day and not sold yet.
    // Earlier sells only used shares bought before their own (earlier or same)
    // day, so every lot dated on or after tradeDate is still untouched.
    const position = open.get(trade.symbol);
    const sellable = position
      ? position.qty - position.lots.reduce((sum, lot) => sum + (lot.date >= trade.tradeDate ? lot.qty : 0), 0)
      : 0;
    if (trade.qty > sellable) {
      throw sellError(trade, sellable, { isNext: index === nextIndex, nextKind, today });
    }
    position.realizedYuan += (trade.price - position.avgCost) * trade.qty;
    position.feeCents += feeCents;
    position.qty -= trade.qty;
    cashCents += amountCents - feeCents;
    if (trade.tradeDate === today) soldToday.push({ symbol: trade.symbol, qty: trade.qty, price: trade.price });
    if (position.qty === 0) {
      realized.push({
        symbol: position.symbol,
        name: position.name,
        closedOn: trade.tradeDate,
        pnl: (toCents(position.realizedYuan) - position.feeCents) / 100,
      });
      open.delete(trade.symbol);
    }
  }

  const positions = [...open.values()]
    .sort((a, b) => compareText(a.openedOn, b.openedOn) || compareText(a.symbol, b.symbol))
    .map((position) => {
      const todayLots = position.lots.filter((lot) => lot.date === today);
      const boughtTodayQty = todayLots.reduce((sum, lot) => sum + lot.qty, 0);
      const boughtTodayCents = todayLots.reduce((sum, lot) => sum + lot.cents, 0);
      return {
        symbol: position.symbol,
        name: position.name,
        qty: position.qty,
        // A stored sell dated after today can leave fewer shares than were
        // bought today; nothing can be sold then, never a negative amount.
        sellableQty: Math.max(0, position.qty - boughtTodayQty),
        avgCost: position.avgCost,
        openedOn: position.openedOn,
        boughtTodayQty,
        boughtTodayCost: boughtTodayCents / 100,
      };
    });

  return {
    cash: cashCents / 100,
    cashNegative: cashCents < 0,
    positions,
    soldToday,
    feesToday: feesTodayCents / 100,
    realized,
    active: [...(opening ? [opening] : []), ...trades].map(({ record }) => record),
  };
}

/**
 * Fold the ledger into holdings and cash. Voided records (and the voids) drop
 * out; the opening comes first, trades follow by (tradeDate, recordedAt).
 * Throws a LedgerError when the records break a rule (for example a sell with
 * nothing sellable), rather than return holdings that cannot be true. Stored
 * dates are not checked against today or the calendar.
 * `active` lists the openings and trades still in effect, in folding order.
 * @param {object[]} records
 * @param {{today: string}} options
 */
export function foldLedger(records, { today }) {
  requireToday(today);
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  return replay(records, { today, isKnownTradingDate: null, nextIndex: -1 });
}

/**
 * Throw unless `next` can be appended: the whole ledger with `next` on the end
 * is replayed with the quantity and ordering rules. The date rules (not after
 * today; `isKnownTradingDate` false → NOT_TRADING_DAY, null lets it through)
 * apply to `next` only, so a later calendar update never blocks new records.
 * @param {object[]} records
 * @param {object} next a complete record, as it would be stored.
 * @param {{today: string, isKnownTradingDate: (date: string) => boolean|null}} options
 * @throws {LedgerError}
 */
export function assertAppendable(records, next, { today, isKnownTradingDate }) {
  requireToday(today);
  if (typeof isKnownTradingDate !== "function") throw new TypeError("isKnownTradingDate must be a function");
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  replay([...records, next], { today, isKnownTradingDate, nextIndex: records.length });
}

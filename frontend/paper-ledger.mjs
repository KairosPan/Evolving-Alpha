// The paper account's ledger (design §7.9): one record a line in
// paper-account.jsonl, appended and never changed. The account is the fold of
// those records in the order they were appended. Pure: no clock, no files.
// Money is integer cents, quantities integer shares, dates Beijing's.
//
// Every record carries { v: 1, kind, id, at (ISO), date (Beijing) }; an id
// counts once, the first time. The kinds and their own fields:
//   open      capitalCents, by: "system"|"owner", opId                     id "open"
//   order     side, symbol, name, priceCents, qty, venue, releaseAt, until, checkAt, reprice, how,
//             by: "plan"|"rule"|"owner", origin, plan, params, quotedMs, look   id orderId(date, origin, n)
//   fill      orderId, priceCents, qty, feesCents: {commission, transfer, stamp}, how, quotedMs, look
//                                                                          id `${orderId}:f${k}`
//   queue     orderId, aheadShares, volumeShares, quotedMs, brokenCount    id `${orderId}:q${quotedMs}`
//   cancel    orderId, why, by: "system"|"owner"                           id `${orderId}:x`
//   notPlaced side, symbol, origin, gate: 1–9, why, look                   id `${date}:${origin}:n${gate}`
//   sellRules symbol, rules, from: null|{planId, version}, origin?        id `${date}:rules:${symbol}:${k}`
//             (origin: the buy's origin, needed when nothing of the symbol is held yet)
//   settle    closesCents, cashCents, valueCents, equityCents, peakCents, owed: [{symbol, why}], notes
//                                                                          id `${date}:settle`
//   control   what, by, why, opId, orderId?, symbol?, time?, rule? the owner's `owner:${opId}`,
//                                                                          the system's `${date}:${what}:…`
//   note      what, text, symbol?, from?, to?                              id `${date}:note:${what}:${symbol ?? from}`
//
// Order venues are the exchange's three: "auction", "held", "continuous". The
// exit rules' "immediate" and "take" are ways of pricing and are written as
// "continuous" (preflight M7).
//
// Orders are day orders: an order still held or open when a record of a later
// date comes is dead from then on (state "cancelled", lapsed: true), even with
// no cancel record; a cancel recorded for it later is still accepted.
//
// Control records: "sellNow" (symbol, opId) is written just before the owner's
// sell order, so a retried 卖掉 can be told from a conflicting one (M4);
// "ruleSpent" (symbol, time = the 到点卖's "HH:MM:SS", rule? = its index for the
// page) spends that 到点卖 for the day, keyed by its content
// `date:symbol:at@time`, so a list replaced the same day cannot silence
// another rule that lands at the same index (M9 as amended).
import { feesFor, rulesOn } from "./exchange-rules.mjs";

export const ACCOUNT_FILE = "paper-account.jsonl";

export class PaperLedgerError extends Error {
  /** @param {"DUPLICATE_ID"|"BROKEN"} code */
  constructor(code, message) {
    super(message);
    this.name = "PaperLedgerError";
    this.code = code;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ORIGIN = /^[a-z0-9.-]+$/;

/** The id of an order: the Beijing date, where it came from, and which attempt. */
export function orderId(date, origin, n) {
  if (typeof date !== "string" || !DATE.test(date)) throw new RangeError(`not a date: ${JSON.stringify(date)}`);
  if (typeof origin !== "string" || !ORIGIN.test(origin)) throw new RangeError(`origin not allowed: ${JSON.stringify(origin)}`);
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`attempt must be a whole number from 1: ${n}`);
  return `${date}:${origin}:${n}`;
}

const SPENT_TIME = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

/** The key a 到点卖 spent for the day is kept under: its content, not its index. */
export const spentKey = (date, symbol, time) => `${date}:${symbol}:at@${time}`;

/** The shares of a holding bought before `date`: what T+1 lets be sold that day. */
export function sellableOf(position, date) {
  if (!position) return 0;
  let shares = 0;
  for (const lot of position.lots) if (lot.date < date) shares += lot.qty;
  return shares;
}

const CONTROLS = new Set(["stop", "resume", "dailyLock", "drawdownLock", "drawdownResume", "cancelRequest", "ruleSpent", "sellNow"]);
const NOTES = new Set(["gap", "exRights", "limitMismatch", "undecided", "lateSettle", "noSettle"]);
const VENUES = new Set(["auction", "held", "continuous"]);
const SIDES = new Set(["buy", "sell"]);
const KINDS = new Set(["open", "order", "fill", "queue", "cancel", "notPlaced", "sellRules", "settle", "control", "note"]);
const LIVE = new Set(["held", "open"]);

const broken = (record, why) => new PaperLedgerError("BROKEN", `ledger record ${JSON.stringify(record?.id)}: ${why}`);
const wholePositive = (n) => Number.isInteger(n) && n > 0;
const wholeCents = (n) => Number.isInteger(n) && n >= 0;
const nonEmpty = (s) => typeof s === "string" && s.length > 0;

function emptyAccount() {
  return {
    opened: null,
    cashCents: 0,
    frozenCents: 0,
    availableCents: 0,
    positions: new Map(),
    orders: new Map(),
    closed: [],
    settles: [],
    lastSettle: null,
    peakCents: 0,
    controls: { stopped: false, dailyLockOn: null, drawdownLocked: false },
    owed: [],
    spent: new Set(),
    notes: [],
    notPlaced: [],
    // Rules registered ahead of their buy, by the buy's origin (shared by every
    // attempt of that buy): {symbol, list, from, at}. The holding that a buy of
    // that origin opens takes them; a buy of another origin never does. Those
    // of a buy whose orders all died unfilled go at the next day's first record.
    waitingRules: new Map(),
    // The latest date of a record folded so far.
    lastDate: null,
    // Every record that carried an opId, by that opId: the owner's operations
    // are found here to tell a retry from a conflict.
    ops: new Map(),
    // The ids of the orders still held or open.
    live: new Set(),
    ids: new Set(),
  };
}

function checkShape(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw broken(record, "not a record");
  if (record.v !== 1) throw broken(record, `unknown version ${record.v}`);
  if (!KINDS.has(record.kind)) throw broken(record, `unknown kind ${JSON.stringify(record.kind)}`);
  if (!nonEmpty(record.id)) throw broken(record, "no id");
  if (!nonEmpty(record.at) || Number.isNaN(Date.parse(record.at))) throw broken(record, "no time");
  if (typeof record.date !== "string" || !DATE.test(record.date)) throw broken(record, "no Beijing date");
  switch (record.kind) {
    case "open":
      if (!wholePositive(record.capitalCents)) throw broken(record, "no capital");
      break;
    case "order":
      if (!SIDES.has(record.side)) throw broken(record, `side ${JSON.stringify(record.side)}`);
      if (!VENUES.has(record.venue)) throw broken(record, `venue ${JSON.stringify(record.venue)}`);
      if (!nonEmpty(record.symbol)) throw broken(record, "no symbol");
      if (!wholePositive(record.priceCents)) throw broken(record, "no price");
      if (!wholePositive(record.qty)) throw broken(record, "no quantity");
      try {
        rulesOn(record.date);
      } catch {
        throw broken(record, `no exchange rules on ${record.date}`);
      }
      break;
    case "fill": {
      if (!nonEmpty(record.orderId)) throw broken(record, "no order");
      if (!wholePositive(record.priceCents)) throw broken(record, "no price");
      if (!wholePositive(record.qty)) throw broken(record, "no quantity");
      const fees = record.feesCents;
      if (!fees || !wholeCents(fees.commission) || !wholeCents(fees.transfer) || !wholeCents(fees.stamp))
        throw broken(record, "no fees");
      break;
    }
    case "queue":
    case "cancel":
      if (!nonEmpty(record.orderId)) throw broken(record, "no order");
      break;
    case "sellRules":
      if (!nonEmpty(record.symbol)) throw broken(record, "no symbol");
      if (record.origin != null && !nonEmpty(record.origin)) throw broken(record, "bad origin");
      if (!Array.isArray(record.rules)) throw broken(record, "no rules");
      break;
    case "settle":
      if (!Number.isInteger(record.equityCents)) throw broken(record, "no equity");
      if (!Array.isArray(record.owed)) throw broken(record, "no owed list");
      break;
    case "control":
      if (!CONTROLS.has(record.what)) throw broken(record, `control ${JSON.stringify(record.what)}`);
      if (record.what === "cancelRequest" && !nonEmpty(record.orderId)) throw broken(record, "no order");
      if (record.what === "sellNow" && (!nonEmpty(record.symbol) || !nonEmpty(record.opId)))
        throw broken(record, "sellNow needs the symbol and the opId");
      if (record.what === "ruleSpent" && (!nonEmpty(record.symbol) || !SPENT_TIME.test(record.time ?? "")
        || (record.rule !== undefined && (!Number.isInteger(record.rule) || record.rule < 0))))
        throw broken(record, "ruleSpent needs the symbol and the 到点卖's time");
      break;
    case "note":
      if (!NOTES.has(record.what)) throw broken(record, `note ${JSON.stringify(record.what)}`);
      break;
    default:
      break;
  }
}

/**
 * Whether an order can still trade on `date`: held or open, and of that day
 * (an order from an earlier day has lapsed, even before a record of `date` says so).
 */
export const liveOn = (order, date) => LIVE.has(order.state) && order.record.date >= date;

// The shares of a symbol that sell orders live on `date` still mean to sell.
function sellingOf(account, symbol, date) {
  let shares = 0;
  for (const id of account.live) {
    const order = account.orders.get(id);
    if (order.record.side === "sell" && order.record.symbol === symbol && liveOn(order, date)) shares += order.remaining;
  }
  return shares;
}

/**
 * Says nothing when `record` can be appended to the ledger `account` was
 * folded from. An id already there is DUPLICATE_ID; a record that breaks the
 * account (a fill beyond its order or after its cancel, a sell beyond what is
 * sellable, anything before the opening) is BROKEN.
 */
export function checkAppend(account, record) {
  checkShape(record);
  if (account.ids.has(record.id))
    throw new PaperLedgerError("DUPLICATE_ID", `ledger id already recorded: ${JSON.stringify(record.id)}`);
  if (record.kind === "open") {
    if (account.opened) throw broken(record, "the account is already open");
    return;
  }
  if (!account.opened) throw broken(record, "the account is not open");
  switch (record.kind) {
    case "order":
      if (record.side === "sell") {
        const sellable = sellableOf(account.positions.get(record.symbol), record.date);
        if (record.qty + sellingOf(account, record.symbol, record.date) > sellable)
          throw broken(record, `selling ${record.qty} beyond the ${sellable} sellable`);
      }
      break;
    case "fill": {
      const order = account.orders.get(record.orderId);
      if (!order) throw broken(record, "no such order");
      if (order.state === "cancelled") throw broken(record, "the order was cancelled");
      if (!liveOn(order, record.date)) throw broken(record, `the order of ${order.record.date} has lapsed`);
      if (record.qty > order.remaining) throw broken(record, `filling ${record.qty} beyond the ${order.remaining} left`);
      if (order.record.side === "sell") {
        const sellable = sellableOf(account.positions.get(order.record.symbol), record.date);
        if (record.qty > sellable) throw broken(record, `selling ${record.qty} beyond the ${sellable} sellable`);
      }
      break;
    }
    case "queue": {
      const order = account.orders.get(record.orderId);
      if (!order) throw broken(record, "no such order");
      if (!liveOn(order, record.date)) throw broken(record, `the order is ${order.lapsed ? "lapsed" : order.state}`);
      break;
    }
    case "cancel": {
      const order = account.orders.get(record.orderId);
      if (!order) throw broken(record, "no such order");
      // A lapsed order may still get the cancel that says why it ended.
      const lapsed = order.lapsed || (LIVE.has(order.state) && order.record.date < record.date);
      if (!LIVE.has(order.state) && !lapsed) throw broken(record, `the order is ${order.state}`);
      break;
    }
    case "sellRules":
      if (!account.positions.has(record.symbol) && !nonEmpty(record.origin))
        throw broken(record, "rules for a symbol not held need the origin of their buy");
      break;
    case "settle": {
      // The stored peak is the one the fold comes to, so the two cannot drift.
      // A late settle for an earlier day leaves the peak where it is.
      const latest = !account.lastSettle || record.date >= account.lastSettle.date;
      const peak = latest ? Math.max(account.peakCents, record.equityCents) : account.peakCents;
      if (record.peakCents !== peak) throw broken(record, `peak ${record.peakCents} is not the ledger's ${peak}`);
      break;
    }
    case "control":
      if (record.what === "cancelRequest" && !account.orders.has(record.orderId)) throw broken(record, "no such order");
      if (record.what === "drawdownResume" && !account.controls.drawdownLocked)
        throw broken(record, "no drawdown lock to resume from");
      break;
    default:
      break;
  }
}

/**
 * What a resting buy holds back: price × the shares left, and the most fees
 * those shares can still cost on top of what the order has paid. 0 for a sell.
 */
export function frozenBy(order) {
  if (order.record.side !== "buy") return 0;
  const rest = order.record.priceCents * order.remaining;
  const fees = feesFor("buy", order.amountCents, rest, rulesOn(order.record.date));
  return rest + fees.commission + fees.transfer + fees.stamp;
}

function refreshCash(account) {
  let frozen = 0;
  for (const id of account.live) frozen += frozenBy(account.orders.get(id));
  account.frozenCents = frozen;
  account.availableCents = account.cashCents - frozen;
}

function applyFill(account, record) {
  const order = account.orders.get(record.orderId);
  const { side, symbol, name } = order.record;
  const amount = record.priceCents * record.qty;
  const fees = record.feesCents.commission + record.feesCents.transfer + record.feesCents.stamp;
  order.filled += record.qty;
  order.remaining -= record.qty;
  order.amountCents += amount;
  order.feesCents += fees;
  order.state = order.remaining === 0 ? "done" : "open";
  if (order.state === "done") account.live.delete(order.record.id);
  if (Number.isFinite(record.quotedMs)) order.lastQuotedMs = record.quotedMs;

  if (side === "buy") {
    account.cashCents -= amount + fees;
    let position = account.positions.get(symbol);
    if (!position) {
      const waiting = account.waitingRules.get(order.record.origin);
      const rules = waiting?.symbol === symbol ? { list: waiting.list, from: waiting.from, at: waiting.at } : null;
      if (rules) account.waitingRules.delete(order.record.origin);
      position = {
        symbol, name, qty: 0, lots: [], costCents: 0, openedOn: record.date, buyOrderId: order.record.id, rules,
        // For the closed trade: every share bought, and what the sells made over their cost.
        boughtQty: 0, realizedCents: 0,
      };
      account.positions.set(symbol, position);
    }
    position.qty += record.qty;
    position.boughtQty += record.qty;
    position.costCents += amount + fees;
    const lot = position.lots.find((l) => l.date === record.date);
    if (lot) lot.qty += record.qty;
    else position.lots.push({ date: record.date, qty: record.qty });
    return;
  }

  account.cashCents += amount - fees;
  const position = account.positions.get(symbol);
  // The cost leaves with the shares in proportion; the last shares take the rest.
  const costOut = record.qty === position.qty
    ? position.costCents
    : Math.round((position.costCents * record.qty) / position.qty);
  position.costCents -= costOut;
  position.realizedCents += amount - fees - costOut;
  position.qty -= record.qty;
  let left = record.qty;
  for (const lot of position.lots) {
    const take = Math.min(lot.qty, left);
    lot.qty -= take;
    left -= take;
    if (left === 0) break;
  }
  position.lots = position.lots.filter((l) => l.qty > 0);
  if (position.qty === 0) {
    account.closed.push({
      symbol, name: position.name, boughtOn: position.openedOn, soldOn: record.date, qty: position.boughtQty,
      pnlCents: position.realizedCents, buyOrderId: position.buyOrderId, sellOrderId: order.record.id,
    });
    account.positions.delete(symbol);
  }
}

function applyControl(account, record) {
  const { controls } = account;
  switch (record.what) {
    case "stop": controls.stopped = true; break;
    case "resume": controls.stopped = false; break;
    case "dailyLock": controls.dailyLockOn = record.date; break;
    case "drawdownLock": controls.drawdownLocked = true; break;
    case "drawdownResume":
      controls.drawdownLocked = false;
      account.peakCents = account.lastSettle ? account.lastSettle.equityCents : account.opened.capitalCents;
      break;
    case "cancelRequest": account.orders.get(record.orderId).cancelRequested = true; break;
    case "ruleSpent": account.spent.add(spentKey(record.date, record.symbol, record.time)); break;
    default: break; // sellNow: kept by its opId only
  }
}

// Orders of a day before `date` still held or open have lapsed.
function lapseBefore(account, date) {
  for (const id of account.live) {
    const order = account.orders.get(id);
    if (order.record.date < date) {
      order.state = "cancelled";
      order.lapsed = true;
      account.live.delete(id);
    }
  }
}

// Rules waiting for a buy whose orders all ended before `date` with nothing
// filled are dropped: that buy will never open the holding. Rules registered
// before any order of their origin (the evening before) are kept for it.
function dropDeadWaiting(account, date) {
  if (account.waitingRules.size === 0) return;
  const origins = new Map(); // origin → { last: latest order date, alive: live or filled }
  for (const order of account.orders.values()) {
    const { origin, date: orderDate } = order.record;
    if (!account.waitingRules.has(origin)) continue;
    const seen = origins.get(origin) ?? { last: orderDate, alive: false };
    if (orderDate > seen.last) seen.last = orderDate;
    if (account.live.has(order.record.id) || order.filled > 0) seen.alive = true;
    origins.set(origin, seen);
  }
  for (const [origin, seen] of origins) if (!seen.alive && seen.last < date) account.waitingRules.delete(origin);
}

/** Folds `record` into `account` in place. Call `checkAppend` first. */
export function applyRecord(account, record) {
  lapseBefore(account, record.date);
  // A record of a later date than any folded so far drops dead waiting rules, once a day.
  if (account.lastDate !== null && record.date > account.lastDate) dropDeadWaiting(account, record.date);
  if (account.lastDate === null || record.date > account.lastDate) account.lastDate = record.date;
  account.ids.add(record.id);
  if (nonEmpty(record.opId)) account.ops.set(record.opId, record);
  switch (record.kind) {
    case "open":
      account.opened = { date: record.date, capitalCents: record.capitalCents };
      account.cashCents = record.capitalCents;
      account.peakCents = record.capitalCents;
      break;
    case "order":
      account.orders.set(record.id, {
        record, state: record.venue === "held" ? "held" : "open", filled: 0, remaining: record.qty,
        amountCents: 0, feesCents: 0, queue: null, lastQuotedMs: null, cancelRequested: false, lapsed: false,
      });
      account.live.add(record.id);
      break;
    case "fill":
      applyFill(account, record);
      break;
    case "queue": {
      const order = account.orders.get(record.orderId);
      const { aheadShares, volumeShares, quotedMs, brokenCount } = record;
      order.queue = { aheadShares, volumeShares, quotedMs, brokenCount };
      order.lastQuotedMs = quotedMs;
      if (order.state === "held") order.state = "open";
      break;
    }
    case "cancel":
      account.orders.get(record.orderId).state = "cancelled";
      account.live.delete(record.orderId);
      break;
    case "notPlaced":
      account.notPlaced.push(record);
      break;
    case "sellRules": {
      const rules = { list: record.rules, from: record.from ?? null, at: record.at };
      const position = account.positions.get(record.symbol);
      if (position) position.rules = rules;
      else account.waitingRules.set(record.origin, { symbol: record.symbol, ...rules });
      break;
    }
    case "settle":
      account.settles.push(record);
      // A late settle for an earlier day moves neither the latest settle, nor
      // what is owed, nor the peak.
      if (!account.lastSettle || record.date >= account.lastSettle.date) {
        account.lastSettle = record;
        account.owed = record.owed;
        account.peakCents = Math.max(account.peakCents, record.equityCents);
      }
      break;
    case "control":
      applyControl(account, record);
      break;
    case "note":
      account.notes.push(record);
      break;
    default:
      break;
  }
  refreshCash(account);
}

/**
 * The account the records come to, folded in the order they were appended. A
 * repeated id is skipped (the first stands); a record that breaks the account
 * throws PaperLedgerError("BROKEN").
 */
export function foldAccount(records) {
  const account = emptyAccount();
  for (const record of records) {
    if (record && account.ids.has(record.id)) continue;
    checkAppend(account, record);
    applyRecord(account, record);
  }
  return account;
}

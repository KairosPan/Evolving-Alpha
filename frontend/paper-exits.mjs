// The eight ways to sell a holding (design §7.3), the fallback when none is
// registered (§7.8), and what the close leaves to be sold at tomorrow's open.
// The account asks `exitFor` once a look for each holding with no sell order in
// the market; the rules are read top to bottom and the first that holds sells
// the whole sellable position. Pure; prices are integer cents, clocks Beijing's.
//
// Rule shapes (kind, then its parameters):
//   open     开盘卖
//   auction  竞价卖            when: 1–3 auction conditions (paper-book `holds`)
//   at       到点卖            time: "HH:MM" in continuous trading, onlyUnsealed?: boolean
//   break    炸板卖            waitMin?: whole minutes, default 0
//   stop     跌到就卖          priceCents | pct (of the cost with the fees)
//   take     涨到就卖          priceCents | pct
//   noSeal   收盘没板明天卖    (decided at the close: closeDecisions)
//   days     最多拿几天        n: trading days, the buying day is day 0
//
// A rule is named by its index in the registered list: the account spends a
// 到点卖 for the day under `${date}:${symbol}:${index}` (preflight M9).
import { holds, readContinuous } from "./paper-book.mjs";
import { sellableOf } from "./paper-ledger.mjs";
import { tradingDaysBetween as calendarDaysBetween } from "./market-calendar.mjs";

export const SELL_KINDS = Object.freeze(["open", "auction", "at", "break", "stop", "take", "noSeal", "days"]);

export const FALLBACK_RULES = Object.freeze([Object.freeze({ kind: "stop", pct: 10 }), Object.freeze({ kind: "days", n: 5 })]);

const AUCTION_CONDITIONS = new Set(["openChange", "oneWord", "auctionAmount", "auctionSeal"]);
const OPENING_PHASES = new Set(["open-auction", "open-auction-locked", "no-orders"]);
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

const positiveInt = (x) => Number.isInteger(x) && x > 0;
const finite = (x) => typeof x === "number" && Number.isFinite(x);

// A 到点卖 time is a minute of continuous trading.
const inContinuous = (time) => (time >= "09:30" && time < "11:30") || (time >= "13:00" && time < "14:57");

function checkCondition(condition) {
  if (!condition || !AUCTION_CONDITIONS.has(condition.kind)) return false;
  switch (condition.kind) {
    case "openChange": {
      const { min, max } = condition;
      const given = [min, max].filter((x) => x !== undefined && x !== null);
      return given.length > 0 && given.every(finite) && !(finite(min) && finite(max) && min > max);
    }
    case "oneWord":
      return typeof condition.is === "boolean";
    default:
      return finite(condition.minWan) && condition.minWan > 0;
  }
}

// A line: exactly one of priceCents (whole cents) or pct (stop: 0 < pct < 100; take: pct > 0).
function checkLine(rule) {
  const hasPrice = rule.priceCents !== undefined;
  const hasPct = rule.pct !== undefined;
  if (hasPrice === hasPct) return false;
  if (hasPrice) return positiveInt(rule.priceCents);
  return finite(rule.pct) && rule.pct > 0 && (rule.kind === "take" || rule.pct < 100);
}

function ruleIsGood(rule) {
  if (!rule || typeof rule !== "object") return false;
  switch (rule.kind) {
    case "open":
    case "noSeal":
      return true;
    case "auction":
      return Array.isArray(rule.when) && rule.when.length >= 1 && rule.when.length <= 3 && rule.when.every(checkCondition);
    case "at":
      return typeof rule.time === "string" && CLOCK.test(rule.time) && inContinuous(rule.time)
        && (rule.onlyUnsealed === undefined || typeof rule.onlyUnsealed === "boolean");
    case "break":
      return rule.waitMin === undefined || (Number.isInteger(rule.waitMin) && rule.waitMin >= 0);
    case "stop":
    case "take":
      return checkLine(rule);
    case "days":
      return positiveInt(rule.n);
    default:
      return false;
  }
}

/**
 * The list as given when every rule is known and its numbers are good and it
 * has a 跌到就卖 and a 最多拿几天; RangeError otherwise.
 */
export function checkRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) throw new RangeError("卖法的列表是空的");
  rules.forEach((rule, i) => {
    if (!ruleIsGood(rule)) throw new RangeError(`第 ${i + 1} 条卖法不认识或数不对: ${JSON.stringify(rule)}`);
  });
  if (!rules.some((rule) => rule.kind === "stop")) throw new RangeError("卖法里要有一条“跌到就卖”");
  if (!rules.some((rule) => rule.kind === "days")) throw new RangeError("卖法里要有一条“最多拿几天”");
  return rules;
}

/**
 * A 跌到就卖 / 涨到就卖 line in cents. A price is used as it is; a percent is of
 * the cost per share with the fees: cost × (100 ∓ pct) / (100 × qty), half up
 * to the cent. The percent is taken to a thousandth so the sum stays integer.
 */
export function lineOf(rule, costCents, qty) {
  if (rule.priceCents !== undefined) return rule.priceCents;
  const milli = Math.round(rule.pct * 1000);
  const factor = rule.kind === "take" ? 100_000 + milli : 100_000 - milli;
  const den = 100_000 * qty;
  return Math.floor((costCents * factor * 2 + den) / (2 * den));
}

/** Where a sell decided at `clock` goes: the opening auction, held to 09:30:00, or the market at once. */
export function openingVenue(clock) {
  if (clock < "09:25:00") return "auction";
  if (clock < "09:30:00") return "held";
  return "immediate";
}

const yuan = (cents) => (cents / 100).toFixed(2);

// The instant of Beijing's date and clock, in epoch ms.
const msAt = (date, clock) => Date.parse(`${date}T${clock}+08:00`);

// Sealed at this look: the continuous reading of the book, else the day state.
function sealedNow(ctx) {
  const c = readContinuous(ctx.book);
  return c ? c.sealed : Boolean(ctx.state?.sealedNow);
}

// What one rule says at this look: null (it does not hold) or the exit.
function ruleAt(rule, holding, ctx, opening) {
  const { clock } = ctx;
  switch (rule.kind) {
    case "open":
      return { why: "开盘卖", venue: openingVenue(clock) };
    case "auction": {
      if (clock < "09:20:00" || clock > "09:24:50") return null;
      const cond = { phase: ctx.phase, book: ctx.book, auction: ctx.auction, open: ctx.open ?? null, state: ctx.state };
      if (!rule.when.every((condition) => holds(condition, cond) === true)) return null;
      return { why: "竞价卖：竞价条件成立", venue: "auction" };
    }
    case "at": {
      const from = rule.time === "09:30" ? "09:25:00" : `${rule.time}:00`;
      if (clock < from) return null;
      if (rule.onlyUnsealed && sealedNow(ctx)) return { why: `到点卖 ${rule.time}：封着板，今天不卖了`, spend: true };
      return { why: `到点卖 ${rule.time}`, venue: openingVenue(clock) };
    }
    default:
      break;
  }
  if (opening) return null; // the rest only from 09:30
  switch (rule.kind) {
    case "break": {
      const { state } = ctx;
      if (!state || state.brokeAt === null || state.brokeAt === undefined || state.sealedNow || sealedNow(ctx)) return null;
      const waitMs = (rule.waitMin ?? 0) * 60_000;
      if (msAt(ctx.date, clock) - state.brokeAt < waitMs) return null;
      return { why: rule.waitMin ? `炸板 ${rule.waitMin} 分钟没回封` : "炸板了", venue: "immediate" };
    }
    case "stop":
    case "take": {
      const last = ctx.book?.last;
      if (!positiveInt(last)) return null;
      const line = lineOf(rule, holding.costCents, holding.qty);
      if (rule.kind === "stop") {
        return last <= line ? { why: `跌到 ${yuan(line)} 就卖`, venue: "immediate", lineCents: line } : null;
      }
      return last >= line ? { why: `涨到 ${yuan(line)} 就卖`, venue: "take", lineCents: line } : null;
    }
    case "days": {
      const bought = holding.openedOn ?? holding.lots?.[0]?.date;
      const between = ctx.tradingDaysBetween ?? calendarDaysBetween;
      const held = bought ? between(bought, ctx.date) : null;
      if (!Number.isInteger(held)) return null;
      if (held < rule.n || (held === rule.n && clock < "14:50:00")) return null;
      return { why: `最多拿 ${rule.n} 天，到了`, venue: "immediate" };
    }
    default:
      return null; // noSeal: decided at the close
  }
}

/**
 * The sell a holding's rules call for at this look, or null.
 * ctx: { date, clock (Beijing "HH:MM:SS"), phase (phaseAt's), book, state
 * (DayState), auction (readAuction's), open? (readOpen's), spent (Set of
 * `${date}:${symbol}:${index}`), tradingDaysBetween? }.
 * Nothing before 09:15, at lunch, or from 14:57; nothing for shares bought
 * today. From 09:15 to 09:30 only 开盘卖, 竞价卖 and 到点卖 09:30 are read.
 * → { kind, why, rule (its index), fallback, venue: "auction"|"held"|"immediate"|"take", lineCents? }
 *   or, for a 到点卖 只在没封板时卖 that finds the board sealed, { kind, why, rule, fallback, spend: true }:
 *   no sell, and that rule is not read again today.
 */
export function exitFor(holding, ctx) {
  const opening = OPENING_PHASES.has(ctx.phase);
  if (!opening && ctx.phase !== "continuous") return null;
  if (sellableOf(holding, ctx.date) <= 0) return null;
  const registered = holding.rules?.list;
  const fallback = !Array.isArray(registered) || registered.length === 0;
  const list = fallback ? FALLBACK_RULES : registered;
  for (let index = 0; index < list.length; index += 1) {
    if (ctx.spent?.has(`${ctx.date}:${holding.symbol}:${index}`)) continue;
    const rule = list[index];
    const exit = ruleAt(rule, holding, ctx, opening);
    if (exit) return { kind: rule.kind, rule: index, fallback, ...exit };
  }
  return null;
}

const lookup = (table, symbol) => (table instanceof Map ? table.get(symbol) : table?.[symbol]);

/**
 * What the close leaves owed for the next trading day's open: a holding with a
 * 收盘没板明天卖 whose close is not the limit up ("收盘没板"), and a held stock
 * whose sell order expired unfilled today ("没卖掉"). One entry a symbol;
 * 没卖掉 wins over 收盘没板. A holding whose close or limit is not known is left out.
 * closesCents / limitsUp: Map or object by symbol; expiredSells: symbols or { symbol }.
 */
export function closeDecisions(account, closesCents, limitsUp, expiredSells = []) {
  const owed = new Map();
  for (const item of expiredSells) {
    const symbol = typeof item === "string" ? item : item?.symbol;
    if (account.positions.has(symbol) && !owed.has(symbol)) owed.set(symbol, { symbol, why: "没卖掉" });
  }
  const noSeal = [];
  for (const [symbol, position] of account.positions) {
    if (owed.has(symbol)) continue;
    if (!(position.rules?.list ?? []).some((rule) => rule.kind === "noSeal")) continue;
    const close = lookup(closesCents, symbol);
    const up = lookup(limitsUp, symbol);
    if (!positiveInt(close) || !positiveInt(up)) continue;
    if (close !== up) noSeal.push({ symbol, why: "收盘没板" });
  }
  return [...noSeal, ...owed.values()];
}

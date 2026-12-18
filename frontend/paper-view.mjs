// What the 持仓 tab shows of the paper account (design §7.10): the numbers at
// the top, the holdings with how each is sold, today's orders and their fills,
// and a line for each thing the owner must know. Pure: the account hands in
// its fold and what today has shown; nothing here reads a file or the clock.
// Money is integer cents; percentages are numbers to two decimals (positionPct
// to one), for the page to format.
import { lockState, totalAssets } from "./paper-risk.mjs";
import { FALLBACK_RULES, lineOf } from "./paper-exits.mjs";
import { frozenBy, liveOn, sellableOf } from "./paper-ledger.mjs";

const yuan = (cents) => (cents / 100).toFixed(2);
const positive = (n) => Number.isInteger(n) && n > 0;
const pctOf = (part, whole, digits = 2) => {
  if (!(whole > 0)) return null;
  const scale = 10 ** digits;
  return Math.round((part * 100 * scale) / whole) / scale;
};

function conditionText(condition) {
  switch (condition.kind) {
    case "openChange": {
      const { min, max } = condition;
      const has = (x) => x !== undefined && x !== null;
      if (has(min) && has(max)) return `竞价涨幅在 ${min}% 到 ${max}% 之间`;
      return has(min) ? `竞价涨幅到 ${min}% 以上` : `竞价涨幅不到 ${max}%`;
    }
    case "oneWord":
      return condition.is ? "一字开" : "不是一字开";
    case "auctionAmount":
      return `竞价金额到 ${condition.minWan} 万`;
    case "auctionSeal":
      return `竞价封单到 ${condition.minWan} 万`;
    default:
      return condition.kind;
  }
}

/** One way to sell in plain words, its lines worked out from the holding's cost. */
export function ruleText(rule, position) {
  switch (rule.kind) {
    case "open": return "开盘卖";
    case "auction": return `竞价卖：${rule.when.map(conditionText).join("，且")}`;
    case "at": return rule.onlyUnsealed ? `${rule.time} 没封板就卖` : `${rule.time} 卖`;
    case "break": return rule.waitMin ? `炸板 ${rule.waitMin} 分钟没回封就卖` : "炸板就卖";
    case "stop": return `跌到 ${yuan(lineOf(rule, position.costCents, position.qty))} 就卖`;
    case "take": return `涨到 ${yuan(lineOf(rule, position.costCents, position.qty))} 就卖`;
    case "noSeal": return "收盘没板明天卖";
    case "days": return `最多拿 ${rule.n} 天`;
    default: return rule.kind;
  }
}

// The equity today is measured from: the latest settle before today, else the capital.
function dayBase(account, today) {
  let base = null;
  for (const settle of account.settles) if (settle.date < today && (!base || settle.date >= base.date)) base = settle;
  return base ? base.equityCents : account.opened.capitalCents;
}

function boardOf(state) {
  if (!state) return null;
  if (state.sealedNow) return "封着";
  if (state.sealedDownNow) return "跌停";
  if (state.sealedOnce && state.brokeAt !== null) return "炸板";
  return null;
}

function statusOf(order, clock, cancel) {
  const { record } = order;
  switch (order.state) {
    case "done":
      return "已成交";
    case "cancelled":
      return cancel?.why === "过期" || cancel?.why === "时间窗到了" ? "过期" : "已撤";
    case "held":
      if (!record.releaseAt || clock < record.releaseAt) return "压着";
      break;
    default:
      break;
  }
  if (order.queue) return "排队中";
  if (record.venue === "auction" && order.filled === 0) return "在竞价里";
  return order.filled > 0 ? "部分成交" : "挂着";
}

/**
 * The PaperView. input: { now: Date, today, clock (Beijing), phase,
 * account (the fold, or null when the ledger cannot be read), error, settings,
 * books: Map<symbol, Book> (the last seen today), states: Map<symbol, DayState>,
 * cancels: Map<orderId, cancel record>, fills: Map<orderId, fill records>,
 * lastLookAt: Date | null, damaged: { ledger, settings } }.
 */
export function paperView(input) {
  const { today, clock, phase, account, error, settings, books, states, cancels, fills, lastLookAt, damaged } = input;
  const damagedLines = { ledger: damaged?.ledger ?? 0, settings: damaged?.settings ?? 0 };
  const notices = [];
  if (error) notices.push(error);
  if (phase === "unknown") notices.push("交易日历缺失：盯盘、买卖和按卖法卖出都停了，等日历补上");
  if (damagedLines.settings > 0)
    notices.push(`设置文件有 ${damagedLines.settings} 行读不出来，用的是最后一行能读的设置（没有就用起步值）`);
  const head = { simulated: true, today, asOf: lastLookAt ? lastLookAt.toISOString() : null, readable: account !== null, error, damagedLines };

  if (!account || !account.opened) {
    return {
      ...head, capitalCents: null, totalCents: null, cashCents: null, availableCents: null, positionPct: null, todayPct: null,
      totalPct: null, closedCount: null, stopped: null, locks: null, settings, positions: [], orders: [], notices,
    };
  }

  const totalCents = totalAssets(account, { phase, books });
  const live = [...account.live].map((id) => account.orders.get(id)).filter((order) => liveOn(order, today));
  const frozen = live.reduce((sum, order) => sum + frozenBy(order), 0);
  const capitalCents = account.opened.capitalCents;
  const locks = lockState(account, totalCents, settings, today);
  const base = dayBase(account, today);

  if (account.controls.stopped) notices.push("停手开着：不开新仓，手里的照卖法走");
  if (locks.dailyLocked) notices.push(`日亏损闸锁了：总资产到了上一次结算净值的 ${100 - settings.dailyLossPct}% 以下，今天不开新仓，明天自动解除`);
  if (locks.drawdownLocked) notices.push(`回撤闸锁了：总资产到了最高结算净值的 ${100 - settings.drawdownPct}% 以下，不开新仓，等你点“恢复”`);

  const positions = [];
  for (const [symbol, position] of account.positions) {
    const book = books.get(symbol);
    const settled = account.lastSettle?.closesCents?.[symbol];
    const lastCents = [book?.last, settled].find(positive) ?? null;
    const registered = position.rules?.list;
    const fallback = !Array.isArray(registered) || registered.length === 0;
    if (fallback) notices.push(`${position.name || symbol} 没登记卖法，按兜底走：跌到成本 −10% 就卖，最多拿 5 天`);
    positions.push({
      symbol, name: position.name, qty: position.qty, sellableQty: sellableOf(position, today),
      costCents: Math.round(position.costCents / position.qty), lastCents,
      pct: lastCents === null ? null : pctOf(lastCents * position.qty - position.costCents, position.costCents),
      board: boardOf(states.get(symbol)), boughtToday: position.lots.some((lot) => lot.date === today),
      rules: (fallback ? FALLBACK_RULES : registered).map((rule) => ({ kind: rule.kind, text: ruleText(rule, position) })),
      fallback, from: position.rules?.from ?? null,
    });
  }

  const orders = [];
  for (const order of account.orders.values()) {
    const { record } = order;
    if (record.date !== today) continue;
    const cancel = cancels.get(record.id) ?? null;
    orders.push({
      id: record.id, at: record.at, side: record.side, symbol: record.symbol, name: record.name ?? null, qty: record.qty,
      priceCents: record.priceCents, how: record.how ?? null, by: record.by, status: statusOf(order, clock, cancel),
      why: cancel?.why ?? record.why ?? null, aheadShares: order.queue?.aheadShares ?? null,
      // The owner asked to cancel at a time the exchange takes none (09:20–09:30, lunch): it goes at the first moment it can.
      cancelRequested: order.cancelRequested === true,
      fills: (fills.get(record.id) ?? []).map((f) => ({ at: f.at, priceCents: f.priceCents, qty: f.qty, how: f.how, feesCents: f.feesCents })),
    });
  }
  for (const record of account.notPlaced) {
    if (record.date !== today) continue;
    orders.push({
      id: record.id, at: record.at, side: record.side, symbol: record.symbol, name: record.look?.name ?? null, qty: null, priceCents: null,
      how: null, by: record.origin.startsWith("buy.") ? "plan" : "rule", status: "没下单", why: record.why, aheadShares: null,
      cancelRequested: false, fills: [],
    });
  }
  orders.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  for (const note of account.notes) if (note.date === today) notices.push(note.text);
  for (const text of account.lastSettle?.notes ?? []) notices.push(`${account.lastSettle.date} 的结算：${text}`);

  return {
    ...head,
    capitalCents,
    totalCents,
    cashCents: account.cashCents,
    availableCents: account.cashCents - frozen,
    positionPct: pctOf(totalCents - account.cashCents, totalCents, 1) ?? 0,
    todayPct: pctOf(totalCents - base, base),
    totalPct: pctOf(totalCents - capitalCents, capitalCents),
    closedCount: account.closed.length,
    stopped: account.controls.stopped,
    locks: { daily: locks.dailyLocked, drawdown: locks.drawdownLocked },
    settings,
    positions,
    orders,
    notices,
  };
}

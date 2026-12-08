// Plain words for the mode tab: mode names, budgets, a playbook's buying and
// selling rules, why a playbook has no budget, and where a signal's price
// stands against its buying condition. Pure functions with no I/O; the server
// (the market board) and the pages use the same ones, so a signal reads the
// same wherever it is listed.

export const MODE_NAMES = { CHAOS: "混沌", IGNITION: "启动", EXPANSION: "发酵", CLIMAX: "高潮", RETREAT: "退潮", REPAIR: "修复", UNKNOWN: "未知" };
// The book's stage (cycle-reading.mjs) to the engine's mode whose row of the
// budget table is used. 分歧 has no mode of its own: the engine too says
// UNKNOWN when strong stocks make money while many close limit-down.
export const STAGE_TO_MODE = Object.freeze({ 混沌: "CHAOS", 启动: "IGNITION", 发酵: "EXPANSION", 高潮: "CLIMAX", 退潮: "RETREAT", 修复: "REPAIR", 分歧: "UNKNOWN" });

const REASONS = {
  observing: "还在观察，没有启用",
  "not-allowed": "打法的定义不允许在这个模式做",
  paused: "证据不够，暂时停用",
  "no-budget": "这一行本来就没给预算",
  retired: "已经停掉，不再做",
};

const finite = (value) => typeof value === "number" && Number.isFinite(value);
// A number to at most `digits` decimals, binary noise dropped first, half away
// from zero, trailing zeros cut: 4.37 reads 4.4, 49.00000001 reads 49.
function trim(value, digits = 1) {
  const scale = 10 ** digits;
  const rounded = (Math.sign(value) * Math.round(Number((Math.abs(value) * scale).toPrecision(12)))) / scale;
  return String(Number(rounded.toFixed(digits)));
}
// With its sign written out; a real minus, as the playbooks' own tables use.
const signed = (value, digits) => `${value < 0 ? "−" : "+"}${trim(Math.abs(value), digits)}`;
const yuan = (cents) => (cents / 100).toFixed(2);

/** A mode's name; null (the plan was given up) is 空仓. */
export function modeName(id) {
  return id === null ? "空仓" : MODE_NAMES[id] ?? MODE_NAMES.UNKNOWN;
}

/** A share of the budget (0.22) as a percent. */
export function shareText(share) {
  return finite(share) ? `${trim(share * 100, 1)}%` : "—";
}

function priceRule({ base, bps }) {
  const from = base === "SIGNAL_HIGH" ? "信号日最高价" : "信号日收盘";
  return bps === 0 ? (base === "SIGNAL_HIGH" ? from : `${from}价`) : `${from} ${signed(bps / 100, 2)}%`;
}

/** A playbook definition's entry rule. */
export function entryRuleText(entry) {
  if (entry?.mode === "OPEN_MARKETABLE") return entry.upperBound ? `开盘买，不高于${priceRule(entry.upperBound)}` : "开盘买";
  if (entry?.mode === "PASSIVE_LIMIT" && entry.limit) return `挂单，${priceRule(entry.limit)}`;
  return "";
}

/** A playbook definition's exit rule. */
export function exitRuleText({ maxHoldDays, stopLossPct, takeProfitPct }) {
  return [
    `最多持有 ${maxHoldDays} 天`,
    finite(stopLossPct) ? `止损 ${signed(stopLossPct * 100, 2)}%` : "",
    finite(takeProfitPct) ? `止盈 ${signed(takeProfitPct * 100, 2)}%` : "",
  ].filter(Boolean).join("，");
}

/** Why a playbook has no budget in a mode; nothing for a playbook that has one. */
export function reasonText(reason) {
  return REASONS[reason] ?? "";
}

/** A signal's own buying condition, in yuan. */
export function conditionText(entry) {
  if (entry?.mode === "PASSIVE_LIMIT") return `挂 ${yuan(entry.limitCents)}`;
  return finite(entry?.upperBoundCents) ? `不高于 ${yuan(entry.upperBoundCents)}` : "开盘买，不限价";
}

/**
 * Where the price stands against the signal's buying condition. `quote` is
 * { last, low } in yuan; anything that is not a number is no quote.
 */
export function priceNote(entry, quote) {
  const last = quote?.last;
  if (entry?.mode === "PASSIVE_LIMIT") {
    const limit = entry.limitCents / 100;
    if (!finite(last)) return "还没有报价";
    if (last <= limit || (finite(quote.low) && quote.low <= limit)) return "今天碰到过挂单价";
    return `离挂单价还差 ${trim(((last - limit) / last) * 100)}%`;
  }
  if (!finite(entry?.upperBoundCents)) return "开盘买，不限价";
  if (!finite(last)) return "还没有报价";
  const bound = entry.upperBoundCents / 100;
  if (last === bound) return "价格合适，正好在上限";
  return last < bound ? `价格合适，低于上限 ${trim(((bound - last) / bound) * 100)}%` : `高出上限 ${trim(((last - bound) / bound) * 100)}%，照现价买不到`;
}

/**
 * The one line a signal gets. `reason` is why its playbook has no budget in
 * the row in force (null when it has one); `abandoned` is a plan given up.
 */
export function signalNote({ reason, abandoned, entry, quote }) {
  if (reason === "observing") return "观察中，系统不给预算";
  if (reason) return "这个模式不做";
  if (abandoned) return "已放弃";
  return priceNote(entry, quote);
}

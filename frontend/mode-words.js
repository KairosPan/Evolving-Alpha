// Plain words for the mode tab: mode names, budgets, a playbook's buying and
// selling rules, why a playbook has no budget, and where a signal's price
// stands against its buying condition; and, for the tab without a ledger, a
// playbook definition written out: its conditions, the order among a day's
// signals, and how the engine buys and sells. Pure functions with no I/O; the
// server (the market board) and the pages use the same ones, so a signal reads
// the same wherever it is listed.

export const MODE_NAMES = { CHAOS: "混沌", IGNITION: "启动", EXPANSION: "发酵", CLIMAX: "高潮", RETREAT: "退潮", REPAIR: "修复", UNKNOWN: "未知" };
// The book's stage (cycle-reading.mjs) to the engine's mode whose row of the
// budget table is used. 分歧 has no mode of its own: the engine too says
// UNKNOWN when strong stocks make money while many close limit-down.
// 回踩 (the highest board broke while money is still made, not after 退潮) is
// the book's 主升期 and uses the 发酵 row (design 2026-12-09).
export const STAGE_TO_MODE = Object.freeze({ 混沌: "CHAOS", 启动: "IGNITION", 发酵: "EXPANSION", 回踩: "EXPANSION", 高潮: "CLIMAX", 退潮: "RETREAT", 修复: "REPAIR", 分歧: "UNKNOWN" });

// Where each name sits in 《轮回》: the book's four stages, and the step within one.
const BOOK_PLACE = Object.freeze({
  混沌: "混沌期、情绪冰点 [P0161]",
  启动: "混沌期的最后一步：题材启动日 [P0191]",
  发酵: "主升期 [P0198]，发酵是其中一步 [P0208]",
  回踩: "主升期里，最高板断了、没有亏钱效应，是情绪正常换挡 [P0429]",
  高潮: "主升期的加速高潮，书里说不一定有 [P0253]",
  分歧: "主升期的大分歧 [P0258]；震荡期也有分歧 [P0294]，这里分不出",
  退潮: "退潮期 [P0372]，短则 3 天 [P0375]；板高降到 4 板以下才算结束 [P0034]",
  修复: "退潮之后的修复 [P0165]，也可能只是退潮中间的反弹 [P0373]",
});
export const SWING_NOTE = "书里的震荡期 [P0280] 这里分不出来，会落在退潮、分歧、回踩里。";

/** Where a judged name sits in the book; "" for a name it does not know. */
export const bookPlace = (stage) => BOOK_PLACE[stage] ?? "";
/** The row of the budget table a judged name uses; null for none. */
export const rowOf = (stage) => STAGE_TO_MODE[stage] ?? null;
/** A name that uses a row of another name (分歧 the 未知 row, 回踩 the 发酵 row). */
export const splitStage = (stage) => Boolean(rowOf(stage)) && MODE_NAMES[rowOf(stage)] !== stage;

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

/** A playbook definition's exit rule, short. The stop is read at a close, so it says 收盘止损. */
export function exitRuleText({ maxHoldDays, stopLossPct, takeProfitPct }) {
  return [
    `最多持有 ${maxHoldDays} 天`,
    finite(stopLossPct) ? `收盘止损 ${signed(stopLossPct * 100, 2)}%` : "",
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

// ---- a playbook definition, written out ----
// The definitions are packages/playbooks/data/batch-1.json. How the engine
// reads a condition is packages/playbooks/src/predicate.ts: a term's `lag`
// counts trading days back from the signal day, and the logic is three-valued,
// so a 不 reads as the opposite comparison. How it buys and sells is
// packages/replay/src/fill.ts and settle.ts. What has no words here is shown
// as it is, never left out.

const SYMBOL = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" };
const VERB = { gt: "高于", gte: "不低于", lt: "低于", lte: "不高于", eq: "等于" };
const SWAP = { gt: "lt", gte: "lte", lt: "gt", lte: "gte", eq: "eq" };
const NEGATE = { gt: "lte", gte: "lt", lt: "gte", lte: "gt" };

const isObj = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const lagOf = (term) => (Number.isSafeInteger(term.lag) && term.lag > 0 ? term.lag : 0);
const hasN = (term) => Number.isSafeInteger(term.n) && term.n > 0;
const pct = (value) => `${trim(Math.abs(value) * 100, 2)}%`;
const signedPct = (value) => `${signed(value * 100, 2)}%`;

// The day a term reads, and the window of n trading days that ends there.
function dayOf(term) {
  const lag = lagOf(term);
  return lag === 0 ? "信号日" : lag === 1 ? "信号日前一天" : `信号日往前第 ${lag} 个交易日`;
}
function windowOf(term) {
  const lag = lagOf(term);
  if (lag === 0) return `近 ${term.n} 个交易日里（含信号日）`;
  return lag === 1 ? `信号日之前 ${term.n} 个交易日里` : `信号日往前第 ${lag} 个交易日为止的 ${term.n} 个交易日里`;
}
const peakOf = (term) => `${lagOf(term) === 0 ? "近" : "那天往前"} ${term.n} 个交易日的最高收盘价`;

// A count against a number, said after its subject: " 3 板及以上", "不超过 15 家".
function countWords(op, value, unit) {
  const n = `${trim(value, 2)} ${unit}`;
  return { gte: ` ${n}及以上`, gt: `超过 ${n}`, lte: `不超过 ${n}`, lt: `不到 ${n}`, eq: `正好 ${n}` }[op];
}
// A share that is never below zero (a shadow, a rate), against a number.
function shareWords(op, value) {
  if (value < 0) return null;
  const p = pct(value);
  return { gte: ` ${p} 及以上`, gt: `超过 ${p}`, lte: `不超过 ${p}`, lt: `不到 ${p}`, eq: `正好 ${p}` }[op];
}
// A day's change against a number, by its sign: 涨 2% 及以上, 跌 5% 及以上, 涨幅不超过 3%（跌也算）.
function changeWords(op, value) {
  const p = pct(value);
  if (value === 0) return { gt: "收涨", gte: "没跌（收平也算）", lt: "收跌", lte: "没涨（收平也算）", eq: "收平" }[op];
  if (value > 0) return { gte: `涨 ${p} 及以上`, gt: `涨超过 ${p}`, lte: `涨幅不超过 ${p}（跌也算）`, lt: `涨幅不到 ${p}（跌也算）`, eq: `正好涨 ${p}` }[op];
  return { lte: `跌 ${p} 及以上`, lt: `跌超过 ${p}`, gte: `跌幅不超过 ${p}（涨也算）`, gt: `跌幅不到 ${p}（涨也算）`, eq: `正好跌 ${p}` }[op];
}
function changeRange(lo, hi) {
  if (lo > 0) return `涨 ${pct(lo)} 到 ${pct(hi)}`;
  if (hi < 0) return `跌 ${pct(hi)} 到 ${pct(lo)}`;
  return `涨跌幅在 ${signedPct(lo)} 到 ${signedPct(hi)} 之间`;
}
// A number with its sign against a number with its sign: 不低于 +5%.
const signedWords = (op, value) => `${VERB[op]} ${signedPct(value)}`;

// A flag's two readings; it compares as 1 (yes) or 0 (no).
const FLAG_WORDS = {
  is_limit_up_close: ["收盘涨停", "收盘没涨停"],
  is_one_word_limit_up: ["一字涨停", "不是一字涨停"],
  is_broken_board: ["炸板", "没炸板"],
  is_limit_down_close: ["收盘跌停", "收盘没跌停"],
};
function flagTruth(op, value) {
  if ((op === "eq" && value === 1) || (op === "gte" && value === 1) || (op === "gt" && value === 0)) return true;
  if ((op === "eq" && value === 0) || (op === "lte" && value === 0) || (op === "lt" && value === 1)) return false;
  return null;
}
const flag = ([yes, no]) => ({
  clause: (t, op, v) => {
    const truth = flagTruth(op, v);
    return truth === null ? null : `${dayOf(t)}${truth ? yes : no}`;
  },
  noun: (t) => `${dayOf(t)}是否${yes}`,
});
// A count of a market's or a stock's: the subject, its unit, and its noun.
const count = (subject, unit, what) => ({
  clause: (t, op, v) => `${subject(t)}${countWords(op, v, unit)}`,
  between: (t, lo, hi) => `${subject(t)} ${trim(lo, 2)} 到 ${trim(hi, 2)} ${unit}`,
  noun: (t) => what(t),
});
const share = (subject, what, tail = "") => ({
  clause: (t, op, v) => {
    const words = shareWords(op, v);
    return words ? `${subject(t)}${words}${tail}` : null;
  },
  between: (t, lo, hi) => (lo < 0 ? null : `${subject(t)} ${pct(lo)} 到 ${pct(hi)}${tail}`),
  noun: (t) => what(t),
});

// Every feature of the definitions' language (packages/playbooks/src/types.ts):
// its clause against a number, its range (null when it cannot say one), its noun.
const FEATURES = {
  pct_change: {
    clause: (t, op, v) => `${dayOf(t)}${changeWords(op, v)}`,
    between: (t, lo, hi) => `${dayOf(t)}${changeRange(lo, hi)}`,
    noun: (t) => `${dayOf(t)}的涨跌幅`,
  },
  is_limit_up_close: flag(FLAG_WORDS.is_limit_up_close),
  is_one_word_limit_up: flag(FLAG_WORDS.is_one_word_limit_up),
  is_broken_board: flag(FLAG_WORDS.is_broken_board),
  is_limit_down_close: flag(FLAG_WORDS.is_limit_down_close),
  consecutive_boards: count((t) => `${dayOf(t)}连板`, "板", (t) => `${dayOf(t)}的连板数`),
  max_boards_within: { needsN: true, ...count((t) => `${windowOf(t)}，最高连板`, "板", (t) => `${windowOf(t)}的最高连板`) },
  upper_shadow_pct: share((t) => `${dayOf(t)}上影线`, (t) => `${dayOf(t)}的上影线`, "（按昨收算）"),
  close_to_ma: {
    needsN: true,
    clause: (t, op, v) => `${dayOf(t)}收盘${{ gte: "不低于", gt: "高于", lte: "不高于", lt: "低于", eq: "正好在" }[op]} ${t.n} 日线${v === 0 ? "" : ` ${signedPct(v)}`}`,
    between: (t, lo, hi) => {
      if (!(lo < 0 && hi > 0)) return null;
      return pct(lo) === pct(hi) ? `${dayOf(t)}收盘在 ${t.n} 日线上下 ${pct(hi)} 以内` : `${dayOf(t)}收盘在 ${t.n} 日线 ${signedPct(lo)} 到 ${signedPct(hi)} 之间`;
    },
    noun: (t) => `${dayOf(t)}收盘离 ${t.n} 日线的远近`,
  },
  drawdown_from_peak: {
    needsN: true,
    clause: (t, op, v) => {
      const head = `${dayOf(t)}收盘`;
      if (v > 0) return `${head}相对${peakOf(t)}${signedWords(op, v)}`;
      if (v === 0) return { gte: `${head}就是${peakOf(t)}`, lte: `${head}不高于${peakOf(t)}`, eq: `${head}就是${peakOf(t)}` }[op] ?? `${head}相对${peakOf(t)}${signedWords(op, v)}`;
      const p = pct(v);
      return `${head}比${peakOf(t)}${{ gte: `低不超过 ${p}`, gt: `低不到 ${p}`, lte: `低 ${p} 及以上`, lt: `低超过 ${p}`, eq: `正好低 ${p}` }[op]}`;
    },
    between: (t, lo, hi) => (hi < 0 ? `${dayOf(t)}收盘比${peakOf(t)}低 ${pct(hi)} 到 ${pct(lo)}` : null),
    noun: (t) => `${dayOf(t)}收盘相对${peakOf(t)}的涨跌`,
  },
  rel_strength: {
    needsN: true,
    clause: (t, op, v) => `${windowOf(t)}，涨幅减上证指数涨幅${signedWords(op, v)}`,
    between: (t, lo, hi) => `${windowOf(t)}，涨幅减上证指数涨幅在 ${signedPct(lo)} 到 ${signedPct(hi)} 之间`,
    noun: (t) => `${windowOf(t)}的涨幅减上证指数涨幅`,
  },
  // In 分; said in 亿.
  amount: {
    clause: (t, op, v) => `${dayOf(t)}成交额${countWords(op, v / 1e10, "亿")}`,
    between: (t, lo, hi) => `${dayOf(t)}成交额 ${trim(lo / 1e10, 2)} 到 ${trim(hi / 1e10, 2)} 亿`,
    noun: (t) => `${dayOf(t)}的成交额`,
  },
  // The market's counts are the main board's, without ST or a stock listed within days (packages/features/src/market.ts).
  mkt_limit_up: count((t) => `${dayOf(t)}主板涨停`, "家", (t) => `${dayOf(t)}的主板涨停家数`),
  mkt_limit_down: count((t) => `${dayOf(t)}主板跌停`, "家", (t) => `${dayOf(t)}的主板跌停家数`),
  mkt_max_height: count((t) => `${dayOf(t)}主板最高板`, "板", (t) => `${dayOf(t)}的主板最高板`),
  mkt_broken_rate: share((t) => `${dayOf(t)}主板炸板率`, (t) => `${dayOf(t)}的主板炸板率`),
  mkt_breadth: share((t) => `${dayOf(t)}主板上涨家数占比`, (t) => `${dayOf(t)}的主板上涨家数占比`),
  mkt_prev_strong_return: {
    clause: (t, op, v) => `${dayOf(t)}，前一天主板涨停（不含一字）的票平均${changeWords(op, v)}`,
    between: (t, lo, hi) => `${dayOf(t)}，前一天主板涨停（不含一字）的票平均${changeRange(lo, hi)}`,
    noun: (t) => `${dayOf(t)}前一天主板涨停（不含一字）的票的平均涨跌幅`,
  },
};

// The feature's own words, or none when it is unknown or misses its n.
function wordsOf(term) {
  const words = typeof term.feature === "string" && Object.hasOwn(FEATURES, term.feature) ? FEATURES[term.feature] : null;
  return words && (!words.needsN || hasN(term)) ? words : null;
}
// A term as it is written: its name, its n and its lag.
const rawTerm = (term) => `${term.feature}${Number.isSafeInteger(term.n) ? `（n=${term.n}）` : ""}${lagOf(term) ? `（往前 ${lagOf(term)} 天）` : ""}`;
const nounOf = (term) => wordsOf(term)?.noun(term) ?? rawTerm(term);
const isFeature = (side) => isObj(side) && typeof side.feature === "string";
const valueOf = (side, params) => (isObj(side) && "const" in side ? side.const : isObj(side) && "param" in side ? params?.[side.param] : undefined);
function sideText(side, params) {
  if (isFeature(side)) return nounOf(side);
  const value = valueOf(side, params);
  if (finite(value)) return String(value);
  return isObj(side) && "param" in side ? `参数 ${side.param}（定义里没给值）` : JSON.stringify(side);
}
const unreadable = (node) => `（读不懂的条件：${JSON.stringify(node) ?? String(node)}）`;

function sayCmp(node, params) {
  let { cmp: op, left, right } = node;
  if (!Object.hasOwn(SYMBOL, op) || !isObj(left) || !isObj(right)) return unreadable(node);
  if (!isFeature(left) && isFeature(right)) [left, right, op] = [right, left, SWAP[op]];
  if (!isFeature(left)) return `${sideText(left, params)} ${SYMBOL[op]} ${sideText(right, params)}`;
  if (isFeature(right)) return `${nounOf(left)} ${VERB[op]} ${nounOf(right)}`;
  const value = valueOf(right, params);
  if (!finite(value)) return `${nounOf(left)} ${SYMBOL[op]} ${sideText(right, params)}`;
  return wordsOf(left)?.clause(left, op, value) ?? `${rawTerm(left)} ${SYMBOL[op]} ${value}`;
}

// A 不 of a comparison as the opposite comparison; a flag's eq turns to the other value.
function flipped(node) {
  if (!isObj(node) || !("cmp" in node) || !isObj(node.left) || !isObj(node.right)) return null;
  if (Object.hasOwn(NEGATE, node.cmp)) return { ...node, cmp: NEGATE[node.cmp] };
  const value = node.right.const;
  if (node.cmp === "eq" && isFeature(node.left) && Object.hasOwn(FLAG_WORDS, node.left.feature) && (value === 0 || value === 1))
    return { ...node, right: { const: 1 - value } };
  return null;
}

// The day a part starts with ("信号日", "信号日前一天", "信号日往前第 2 个交易日"), or null for a window or no day.
function dayAt(part) {
  const text = part.replace(/^（/, "");
  if (/^信号日之前/.test(text) || /^信号日往前第 \d+ 个交易日为止/.test(text)) return null;
  return text.match(/^信号日(前一天|往前第 \d+ 个交易日)?/)?.[0] ?? null;
}
// Parts said one after another: a later part of the same day as the first
// drops its 信号日 ("信号日前一天跌 5% 及以上，或者前一天炸板"); a part of
// another day, or a window, keeps its own.
function joined(parts, glue, wrapWhen) {
  const day = dayAt(parts[0] ?? "");
  return parts.map((part, at) => {
    const rest = part.slice(3);
    const same = at > 0 && day !== null && dayAt(part) === day && rest !== "" && !rest.startsWith("，");
    const text = same ? rest : part;
    return text.includes(wrapWhen) ? `（${text}）` : text;
  }).join(glue);
}

function sayExpr(node, params) {
  if (!isObj(node)) return unreadable(node);
  if (Array.isArray(node.all)) return joined(lines(node.all, params), "，并且", "，或者");
  if (Array.isArray(node.any)) return joined(node.any.map((child) => sayExpr(child, params)), "，或者", "，并且");
  if ("not" in node) {
    if (isObj(node.not) && "not" in node.not) return sayExpr(node.not.not, params);
    const opposite = flipped(node.not);
    if (opposite) return sayCmp(opposite, params);
    const text = sayExpr(node.not, params);
    return `不是这样：${text.startsWith("（") ? text : `（${text}）`}`;
  }
  if ("cmp" in node) return sayCmp(node, params);
  return unreadable(node);
}

// The conjuncts of an all, one line each: nested alls opened, 不 turned to the
// opposite, and an inclusive lower and upper bound on one quantity (same
// feature, n and lag) said as one range.
function lines(children, params) {
  const items = [];
  const add = (node) => {
    if (isObj(node) && Array.isArray(node.all)) return node.all.forEach(add);
    const opposite = isObj(node) && "not" in node ? flipped(node.not) : null;
    items.push(opposite ?? node);
  };
  children.forEach(add);
  const bound = (node) => {
    if (!isObj(node) || (node.cmp !== "gte" && node.cmp !== "lte") || !isFeature(node.left) || isFeature(node.right)) return null;
    const value = valueOf(node.right, params);
    return finite(value) ? { key: `${node.left.feature}|${node.left.n ?? ""}|${lagOf(node.left)}`, op: node.cmp, value } : null;
  };
  const used = new Set();
  const out = [];
  items.forEach((node, at) => {
    if (used.has(at)) return;
    const own = bound(node);
    const between = own ? wordsOf(node.left)?.between : null;
    if (between) {
      const pair = items.findIndex((other, i) => i > at && !used.has(i) && bound(other)?.key === own.key && bound(other).op !== own.op);
      if (pair >= 0) {
        const other = bound(items[pair]);
        const [lo, hi] = own.op === "gte" ? [own.value, other.value] : [other.value, own.value];
        const text = lo <= hi ? between(node.left, lo, hi) : null;
        if (text) {
          used.add(pair);
          out.push(text);
          return;
        }
      }
    }
    out.push(sayExpr(node, params));
  });
  return out;
}

/** A definition's conditions (`when`), one line for each of its top-level conjuncts. */
export function conditionLines(when, params = {}) {
  return isObj(when) && Array.isArray(when.all) ? lines(when.all, params) : [sayExpr(when, params)];
}

/** How a day's signals are ranked (the engine buys the first few): "" when the rank is no feature. */
export function priorityText(priority) {
  return isFeature(priority) ? `同一天信号多时，按${nounOf(priority)}从高到低排` : "";
}

/** How a definition buys, as the engine fills it (packages/replay/src/fill.ts): on the next trading day only. */
export function buyRuleText(entry) {
  if (entry?.mode === "OPEN_MARKETABLE") {
    if (!entry.upperBound) return "开盘买，不限价";
    const rule = priceRule(entry.upperBound);
    // The engine adds its slippage to the open before it compares (fill.ts).
    return `开盘买；开盘价加上滑点后高于${rule}${rule.endsWith("%") ? " " : ""}就不买`;
  }
  if (entry?.mode === "PASSIVE_LIMIT" && entry.limit) return `挂单买，价格是${priceRule(entry.limit)}，只挂下一个交易日；那天最低价跌破挂单价才算买到`;
  return "";
}

/**
 * How a definition sells, as the engine settles it (packages/replay/src/settle.ts):
 * at the open of the last day held; a take-profit order on the days before it;
 * a stop read at a close, sold at the next open.
 */
export function sellRuleText({ maxHoldDays: days, stopLossPct, takeProfitPct }) {
  const parts = [days === 1 ? "买入后的下一个交易日开盘卖" : `最晚买入后第 ${days} 个交易日开盘卖`];
  if (finite(takeProfitPct) && days >= 2)
    parts.push(`买入后第 1 ${days > 2 ? `到第 ${days - 1} ` : ""}个交易日挂买入价 ${signedPct(takeProfitPct)} 的卖单`);
  if (finite(stopLossPct)) parts.push(`哪天收盘跌到买入价 ${signedPct(stopLossPct)} 及以下（买入当天也算），下一个交易日开盘卖`);
  return parts.join("；");
}

// The memory tab's ten stages, in the order they are shown; "不分阶段" holds what
// fits whatever the stage is. The server (cards and rules) and the page share them.
export const ANY_STAGE = "不分阶段";
export const MEMORY_STAGES = Object.freeze(["混沌", "启动", "发酵", "回踩", "高潮", "分歧", "震荡", "退潮", "修复", ANY_STAGE]);

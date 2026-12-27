// What the 模式栏 "今天的操作" block shows of a day's plan (design §7.10):
// when the versions came, the stance, and one row a buy, a hold and a skip,
// each with what it says in plain words and how it stands now. Pure: the
// server hands in the plans' fold of the day, the executor's state, the paper
// account's view and the rounds' and model's status; the page only lays the
// words out. After the close (and on a day without trading) the block is the
// next trading day's.

import { beijing } from "./exchange-rules.mjs";
import { isKnownTradingDate, tradingDaysBetween } from "./market-calendar.mjs";
import { EXITS_REGISTERED } from "./plan-executor.mjs";
import { inForce } from "./plan-ledger.mjs";
import { targetOf } from "./plan-rounds.mjs";
import { conditionText, ruleText } from "./paper-view.mjs";

export const NOTE = "这是系统给自己的模拟账户定的操作，成交是模拟的。";
export const TRIAL_DAYS = 3;

const METHOD_WORDS = Object.freeze({ 排板: "竞价排板", 竞价买: "竞价买", 开盘买: "开盘买", 打板: "打板", 低吸: "低吸" });
const AUCTION_WAYS = new Set(["排板", "竞价买"]);
const NEXT_DAY_PHASES = new Set(["after", "closed"]);
const FINAL = new Set(["void", "done"]);
const LIVE = new Set(["压着", "在竞价里", "排队中", "挂着", "部分成交"]);
const LINE_ID = /^L\d+$/;
const PAUSED = /^这条暂停/;
const ROUND_WORDS = Object.freeze({ close: "盘后", pre: "盘前", auction: "竞价后", midday: "午间" });

const given = (x) => x !== undefined && x !== null;
const yuan = (cents) => (cents / 100).toFixed(2);
const count = (n) => n.toLocaleString("en-US");
const hhmm = (at) => beijing(new Date(at)).clock.slice(0, 5);
const instant = (date, clock) => new Date(`${date}T${clock}+08:00`);
const signed = (pct) => (pct < 0 ? `−${-pct}` : `+${pct}`);
const pct = (n) => (n < 0 ? `−${-n}` : `${n}`);
// Stage 1's words write a negative percent with "-"; the block says "−" throughout.
const minus = (text) => text.replace(/(^|[^\w.])-(?=\d)/g, "$1−");

// "前面 28 万手" / "前面 3,500 手" of the shares ahead in a queue.
function aheadText(shares) {
  if (!Number.isFinite(shares)) return "";
  const hands = Math.floor(shares / 100);
  if (hands <= 0) return "，排在最前面";
  if (hands < 10_000) return `，前面 ${count(hands)} 手`;
  return `，前面 ${Math.round(hands / 1_000) / 10} 万手`;
}

/**
 * The day the block is about: today until the close of a trading day, the
 * next trading day after it and on a day without trading (today when the
 * calendar does not reach that far).
 */
export function planDayOf({ today, phase, calendar = { isKnownTradingDate } }) {
  if (!NEXT_DAY_PHASES.has(phase)) return today;
  return targetOf("close", instant(today, "12:00:00"), calendar) ?? today;
}

// "a% 到 b% 之间" / "a% 以上" / "不到 b%" after `what`.
function rangeText(what, { min, max }) {
  if (given(min) && given(max)) return `${what}在 ${pct(min)}% 到 ${pct(max)}% 之间`;
  return given(min) ? `${what}到 ${pct(min)}% 以上` : `${what}不到 ${pct(max)}%`;
}

// A condition as the block says it (the canvas): percents signed, amounts with
// thousands separators, minimums as "不少于". Stage 1's conditionText stays as it is
// for the kinds that carry no number.
function blockRange(what, { min, max }) {
  if (given(min) && given(max)) return `${what}在 ${signed(min)}% 到 ${signed(max)}% 之间`;
  return given(min) ? `${what}不少于 ${signed(min)}%` : `${what}不到 ${signed(max)}%`;
}
function blockCondition(condition, nameOf) {
  let text;
  switch (condition.kind) {
    case "openChange": text = blockRange("竞价涨幅", condition); break;
    case "changeNow": text = blockRange("涨幅", condition); break;
    case "auctionAmount": text = `竞价金额不少于 ${count(condition.minWan)} 万`; break;
    case "auctionSeal": text = `竞价封单不少于 ${count(condition.minWan)} 万`; break;
    default: return minus(conditionText(condition, nameOf));
  }
  return given(condition.symbol) ? `${nameOf(condition.symbol) || condition.symbol} ${text}` : text;
}
// A sell rule as the block says it: an auction sell's conditions in the block's words.
function blockRule(rule, position, nameOf) {
  if (rule.kind === "auction") return `竞价卖：${rule.when.map((condition) => blockCondition(condition, nameOf)).join("，且")}`;
  return minus(ruleText(rule, position, nameOf));
}

// What a buy's way of buying does, from its own params (design §7.3).
function buySub(buy) {
  const p = buy.params ?? {};
  switch (buy.method) {
    case "排板": {
      const cancel = given(p.minSealWan)
        ? `09:19:45 竞价不在涨停、或竞价封单不到 ${count(p.minSealWan)} 万就撤`
        : "09:19:45 竞价不在涨停就撤";
      const until = p.until === "09:30" ? "开盘没排到就撤" : `开盘一字没排到的，在板上排到 ${p.until ?? "14:50"}`;
      return ["09:15 挂涨停价排队", cancel, until].join("；");
    }
    case "竞价买": {
      const amount = given(p.minAmountWan) ? `、竞价金额到 ${count(p.minAmountWan)} 万` : "";
      return `09:20–09:24:50 ${rangeText("竞价涨幅", p)}${amount}就买，比竞价价高 ${p.markupPct ?? 2}% 挂`;
    }
    case "开盘买":
      return `${rangeText("开盘涨幅", p)}就买，最多追到开盘价 +${p.chasePct ?? 1}%，09:35 没买到就撤`;
    case "打板": {
      const window = given(p.windowStart) ? `${p.windowStart}–${p.windowEnd ?? "14:50"} ` : given(p.windowEnd) ? `${p.windowEnd} 前` : "";
      const seal = p.firstSealOnly === false ? "封板就买，炸过也买" : "首封才买";
      const minSeal = given(p.minSealWan) ? `，封着的封单至少 ${count(p.minSealWan)} 万` : "";
      return `${window}${seal}${minSeal}`;
    }
    case "低吸": {
      const price = given(p.priceCents) ? yuan(p.priceCents) : `昨收 ${signed(p.prevPct)}%`;
      return `${p.windowStart}–${p.windowEnd} 挂${given(p.priceCents) ? " " : ""}${price} 等回落`;
    }
    default:
      return "";
  }
}

// The fills of some orders as "09:51  4,500 股 @6.75" (first fill's time, the average price); null without any.
function filledText(orders) {
  const fills = orders.flatMap((order) => order.fills ?? []).filter((f) => f.qty > 0);
  if (fills.length === 0) return null;
  const qty = fills.reduce((sum, f) => sum + f.qty, 0);
  const avg = Math.round(fills.reduce((sum, f) => sum + f.qty * f.priceCents, 0) / qty);
  const first = fills.reduce((a, b) => (Date.parse(a.at) <= Date.parse(b.at) ? a : b));
  return { text: `${hhmm(first.at)}  ${count(qty)} 股 @${yuan(avg)}`, qty };
}

// A live order of the plan's in words; null when it is not live.
function liveText(order, method) {
  switch (order.status) {
    case "压着":
      return order.releaseAt ? `压着，${order.releaseAt.slice(0, 5)} 报出` : "压着";
    case "在竞价里":
      // Before the open's match: what was at the limit ahead of it, when the account tracked it.
      return `在竞价里排着${Number.isFinite(order.auctionAheadShares) ? aheadText(order.auctionAheadShares).replace("前面", "前面还有") : ""}`;
    case "排队中":
      // A queue on an auction buy means the open was 一字 and it did not fill (design §7.10).
      return AUCTION_WAYS.has(method)
        ? `开盘一字没排到，还在板上排${aheadText(order.aheadShares)}`
        : `在板上排着${aheadText(order.aheadShares)}`;
    case "挂着":
    case "部分成交":
      return "已挂单";
    default:
      return null;
  }
}

function pausedText(why) {
  if (!why) return "暂停（现在的模式不做）";
  if (PAUSED.test(why)) return why.replace(PAUSED, "暂停");
  return `暂停（${why}）`;
}

function buyStatus(buy, entry, orders) {
  const live = orders.filter((order) => LIVE.has(order.status));
  const filled = filledText(orders);
  if (filled) {
    const rest = live.reduce((sum, order) => sum + Math.max(0, order.qty - (order.fills ?? []).reduce((s, f) => s + f.qty, 0)), 0);
    return `已成交 ${filled.text}${rest > 0 ? `，还有 ${count(rest)} 股挂着` : ""}`;
  }
  const state = entry?.state ?? null;
  if (state === "void") return `作废：${entry.why ?? "没说原因"}`;
  if (state === "done") return `没成交：${entry.why ?? "没说原因"}`;
  if (state === "paused") return pausedText(entry.why);
  for (const order of live) {
    const text = liveText(order, buy.method);
    if (text) return order.cancelRequested ? `${text}，撤单等能撤的时候撤` : text;
  }
  const waitingFor = state === "waitingAuction" || AUCTION_WAYS.has(buy.method) ? "等竞价" : "等条件";
  return entry?.why ? `${waitingFor}（${entry.why}）` : waitingFor;
}

// A hold by its position and today's sells (its ledger record only says the exits were registered).
function holdStatus(hold, entry, position, orders) {
  const sells = orders.filter((order) => order.side === "sell" && order.symbol === hold.symbol);
  const sold = filledText(sells);
  const parts = [];
  if (position) parts.push(`拿着 ${count(position.qty)} 股${position.board ? `（${position.board}）` : ""}`);
  if (sold) parts.push(`卖了 ${sold.text}`);
  for (const order of sells) {
    if (!LIVE.has(order.status)) continue;
    const text = liveText(order, null);
    if (text) parts.push(text === "已挂单" ? "卖单挂着" : `卖单${text.replace(/^在板上排着/, "排着")}`);
    break;
  }
  if (parts.length === 0) parts.push("不在手里了");
  if (entry?.why && entry.why !== EXITS_REGISTERED) parts.push(entry.why);
  return parts.join("；");
}

function madeText(day, at) {
  const versions = day?.versions ?? [];
  if (versions.length === 0) return null;
  const [first, ...later] = versions;
  let text = `预案 ${hhmm(first.at)} 定`;
  if (later.length > 0) text += `，${later.map((v) => hhmm(v.at)).join("、")} 改过`;
  const waiting = versions.filter((v) => Date.parse(v.effectiveAt) > at.getTime());
  if (waiting.length > 0) text += `（${waiting.map((v) => `${hhmm(v.at)} 那一版 ${hhmm(v.effectiveAt)} 起用`).join("，")}）`;
  return text;
}

function noneText({ forToday, day, rounds, model, today, at }) {
  // A version handed in but not in force yet (the midday one before 13:00): say when it starts.
  const waiting = forToday ? (day?.versions ?? []).filter((v) => Date.parse(v.effectiveAt) > at.getTime()) : [];
  if (waiting.length > 0) {
    const next = waiting[0];
    return `${ROUND_WORDS[next.round] ?? ""}那一版 ${hhmm(next.effectiveAt)} 起用，现在还没有生效的预案`;
  }
  // A round of today at work (it may take as long as its deadline leaves): that, not the round before it that failed.
  const atWork = forToday ? ["midday", "auction", "pre"].find((round) => (rounds?.running ?? []).includes(round)) : null;
  if (atWork) return `${ROUND_WORDS[atWork]}那一轮在跑，还没交上来`;
  // The model's status is of its own day; yesterday's count says nothing about today.
  const modelWhy = model?.date !== today ? null : model?.enabled === false
    ? "预案的模型关着"
    : Number.isInteger(model?.runs) && Number.isInteger(model?.max) && model.runs >= model.max ? "今天的模型轮数用完了" : null;
  if (forToday) {
    const none = rounds?.none ?? null;
    if (none && none !== "今天还没有预案") return none;
    return modelWhy ? `今天没有预案：${modelWhy}` : none ?? "今天还没有预案";
  }
  if (rounds?.note) return `下一个交易日没有预案：${rounds.note}`;
  if ((rounds?.running ?? []).includes("close")) return `下一个交易日的预案在做（${ROUND_WORDS.close}那一轮在跑）`;
  const failed = (day?.rounds ?? []).filter((r) => !r.ok).at(-1);
  if (failed?.why) return `下一个交易日没有预案：${failed.why}`;
  return modelWhy ? `下一个交易日没有预案：${modelWhy}` : "下一个交易日还没有预案";
}

// Which day of the trial the target day is (1–3), or null when it is past the trial or
// the calendar cannot count; `first` null (no plan yet) is the trial without a day.
function trialOf(first, date) {
  if (!first) return { trial: true, day: null };
  if (date <= first) return { trial: true, day: 1 };
  const between = tradingDaysBetween(first, date);
  // A calendar that cannot answer does not make it a trial.
  return between !== null && between < TRIAL_DAYS ? { trial: true, day: between + 1 } : { trial: false, day: null };
}

/**
 * The block's numbers and words. input:
 *   today, clock, phase: Beijing's now and the exchange's phase;
 *   date: the day `plans` and `state` are of (planDayOf's when not given);
 *   plans: that day's fold (plan-ledger foldPlans(…).get(date) / book.day(date));
 *   state: the executor's state(date); paper: the PaperView (today's orders, the positions);
 *   rounds: plan-rounds status(); model: plan-model status();
 *   trial: the first target day that had a version (plan-ledger firstPlanDate), null when none yet;
 *   lineNames: the version in force's evidence, line id → name (optional; ids are shown without it);
 *   stockNames: the same evidence's stocks, code → name, for those the plan only mentions (a skip, a
 *     condition on another stock; optional, codes are shown without it);
 *   owners: the same evidence's owner identity of each buy, buy id → one of the 12 words (optional).
 * → { simulated, trial, trialDay, stopped, forDay, date, made, stance, none, rows, note }; each row
 *   { entryId, kind, head, sub, status, detail, canVoid } (detail null for a skip). `stopped` is the
 *   paper account's 停手 (null when the account was not read); a buy's detail carries
 *   ownerIdentity (null when the owner set none) and ownerSame (null then too).
 */
export function planView({
  today, clock, phase, date = undefined, plans = null, state = null, paper = null, rounds = null, model = null, trial = null,
  lineNames = {}, stockNames = {}, owners = {}, calendar = { isKnownTradingDate }, ledgerError = null,
}) {
  const day = date ?? planDayOf({ today, phase, calendar });
  const at = instant(today, clock);
  const version = inForce(plans, at);
  const trialNow = trialOf(trial, day);
  const head = {
    simulated: true,
    trial: trialNow.trial,
    trialDay: trialNow.day,
    stopped: typeof paper?.stopped === "boolean" ? paper.stopped : null,
    forDay: day === today ? "今天" : "下一个交易日",
    date: day,
    made: madeText(plans, at),
    // Why the plans' ledger cannot be read (the plan's buys are taken out of the market), or null.
    ledgerError: typeof ledgerError === "string" && ledgerError ? ledgerError : null,
  };
  if (head.ledgerError) return { ...head, stance: null, none: head.ledgerError, rows: [], note: NOTE };
  if (!version) {
    return { ...head, stance: null, none: noneText({ forToday: day === today, day: plans, rounds, model, today, at }), rows: [], note: NOTE };
  }

  const { plan } = version;
  const v = version.version;
  const orders = paper?.orders ?? [];
  const positions = new Map((paper?.positions ?? []).map((position) => [position.symbol, position]));
  const entries = new Map((state?.entries ?? []).map((entry) => [entry.entryId, entry]));
  const owned = new Set([...entries.values()].flatMap((entry) => entry.orderIds ?? []));
  const names = new Map();
  for (const item of [...(plan.buys ?? []), ...(plan.holds ?? [])]) if (item.name) names.set(item.symbol, item.name);
  for (const order of orders) if (order.name && !names.has(order.symbol)) names.set(order.symbol, order.name);
  for (const position of positions.values()) if (position.name && !names.has(position.symbol)) names.set(position.symbol, position.name);
  const nameOf = (symbol) => names.get(symbol) ?? stockNames?.[symbol] ?? null;
  const lineOf = (id) => (id ? lineNames?.[id] ?? id : null);
  const planId = `p-${day.replaceAll("-", "")}`;

  // An entry's orders: those the ledger gives it, and those its origin names that no entry was given.
  const ordersOf = (entryId) => {
    const mine = new Set(entries.get(entryId)?.orderIds ?? []);
    const origin = `buy.${planId}.${entryId}`;
    return orders.filter((order) => order.side === "buy" && order.status !== "没下单"
      && (mine.has(order.id) || (order.origin === origin && !owned.has(order.id))));
  };

  const rows = [];
  for (const buy of plan.buys ?? []) {
    const entryId = `v${v}-${buy.id}`;
    const entry = entries.get(entryId);
    const own = ordersOf(entryId);
    // Bought and nothing left in the market: there is nothing a void could stop.
    const spent = filledText(own) !== null && !own.some((order) => LIVE.has(order.status));
    const ownerIdentity = typeof owners?.[buy.id] === "string" && owners[buy.id] ? owners[buy.id] : null;
    rows.push({
      entryId, kind: "buy",
      head: `${buy.name || buy.symbol}  ${METHOD_WORDS[buy.method] ?? buy.method}  ${buy.fraction} 成`,
      sub: buySub(buy),
      status: buyStatus(buy, entry, own),
      detail: {
        modes: [...buy.modes],
        require: buy.require.map((condition) => blockCondition(condition, nameOf)),
        voidIf: buy.voidIf.map((condition) => blockCondition(condition, nameOf)),
        exits: buy.exits.map((rule) => blockRule(rule, null, nameOf)),
        why: buy.why.map(({ text, refs }) => ({ text, refs: [...refs] })),
        line: lineOf(buy.line), identity: buy.identity, ownerDiffers: buy.ownerDiffers ?? null,
        ownerIdentity, ownerSame: ownerIdentity === null ? null : ownerIdentity === buy.identity,
      },
      canVoid: !FINAL.has(entry?.state) && !spent,
    });
  }
  (plan.holds ?? []).forEach((hold, i) => {
    const entryId = `v${v}-h${i + 1}`;
    const position = positions.get(hold.symbol) ?? null;
    const same = !Array.isArray(hold.exits);
    const exits = same
      ? (position?.rules ?? []).map((rule) => minus(rule.text))
      : hold.exits.map((rule) => blockRule(rule, position, nameOf));
    rows.push({
      entryId, kind: "hold",
      head: hold.name || nameOf(hold.symbol) || hold.symbol,
      sub: same ? (exits.length ? `照旧：${exits.join("；")}` : "照旧") : exits.join("；"),
      status: holdStatus(hold, entries.get(entryId), position, orders),
      detail: {
        modes: [], require: [], voidIf: [], exits, why: hold.why ? [{ text: hold.why, refs: [] }] : [], line: null, identity: null, ownerDiffers: null,
        ownerIdentity: null, ownerSame: null,
      },
      canVoid: false,
    });
  });
  (plan.skips ?? []).forEach((skip, i) => {
    const entryId = `v${v}-s${i + 1}`;
    const entry = entries.get(entryId);
    const lineName = lineNames?.[skip.target];
    const target = !LINE_ID.test(skip.target)
      ? nameOf(skip.target) || skip.target
      : lineName ? `${lineName}这条线` : `${skip.target} 这条线`;
    rows.push({
      entryId, kind: "skip", head: target, sub: skip.why,
      status: entry?.state === "void" ? `作废：${entry.why ?? "所有者作废"}` : null,
      detail: null,
      canVoid: entry?.state !== "void",
    });
  });

  return { ...head, stance: plan.stance ? { act: plan.stance.act, why: plan.stance.why } : null, none: null, rows, note: NOTE };
}

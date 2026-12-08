import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MODE_NAMES, buyRuleText, conditionLines, conditionText, entryRuleText, exitRuleText, modeName, priceNote, priorityText, reasonText,
  sellRuleText, shareText, signalNote,
} from "../mode-words.js";

// The repo's own definitions, read as they are: the words must fit what the engine runs.
const BATCH = JSON.parse(readFileSync(new URL("../../packages/playbooks/data/batch-1.json", import.meta.url), "utf8"));
const playbook = (id) => BATCH.playbooks.find((item) => item.id === id);
const f = (feature, extra = {}) => ({ feature, ...extra });
const cmp = (op, left, right) => ({ cmp: op, left, right });
const k = (value) => ({ const: value });

test("the seven modes have their plain names; no mode at all is 空仓", () => {
  assert.deepEqual(MODE_NAMES, { CHAOS: "混沌", IGNITION: "启动", EXPANSION: "发酵", CLIMAX: "高潮", RETREAT: "退潮", REPAIR: "修复", UNKNOWN: "未知" });
  assert.equal(modeName("REPAIR"), "修复");
  assert.equal(modeName(null), "空仓");
  assert.equal(modeName("SOMETHING_NEW"), "未知");
});

test("a share reads as a percent, without float noise", () => {
  assert.equal(shareText(0.22), "22%");
  assert.equal(shareText(0.125), "12.5%");
  assert.equal(shareText(0.22 + 0.12 + 0.15), "49%");
  assert.equal(shareText(0), "0%");
  assert.equal(shareText(undefined), "—");
});

test("a playbook's buying rule in plain words", () => {
  assert.equal(entryRuleText({ mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } }), "开盘买，不高于信号日收盘 +5%");
  assert.equal(entryRuleText({ mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_HIGH", bps: 0 } }), "开盘买，不高于信号日最高价");
  assert.equal(entryRuleText({ mode: "OPEN_MARKETABLE", upperBound: null }), "开盘买");
  assert.equal(entryRuleText({ mode: "PASSIVE_LIMIT", limit: { base: "SIGNAL_CLOSE", bps: -200 } }), "挂单，信号日收盘 −2%");
  assert.equal(entryRuleText({ mode: "PASSIVE_LIMIT", limit: { base: "SIGNAL_CLOSE", bps: -150 } }), "挂单，信号日收盘 −1.5%");
  assert.equal(entryRuleText({ mode: "SOMETHING_NEW" }), "");
});

test("a playbook's selling rule in plain words", () => {
  assert.equal(exitRuleText({ maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }), "最多持有 2 天，收盘止损 −5%");
  assert.equal(exitRuleText({ maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }), "最多持有 1 天");
  assert.equal(exitRuleText({ maxHoldDays: 5, stopLossPct: -0.07, takeProfitPct: 0.1 }), "最多持有 5 天，收盘止损 −7%，止盈 +10%");
});

test("why a playbook has no budget in a mode", () => {
  assert.equal(reasonText("observing"), "还在观察，没有启用");
  assert.equal(reasonText("not-allowed"), "打法的定义不允许在这个模式做");
  assert.equal(reasonText("paused"), "证据不够，暂时停用");
  assert.equal(reasonText("no-budget"), "这一行本来就没给预算");
  assert.equal(reasonText("retired"), "已经停掉，不再做");
  assert.equal(reasonText(null), "");
});

test("a signal's buying condition, in yuan", () => {
  assert.equal(conditionText({ mode: "OPEN_MARKETABLE", upperBoundCents: 1260 }), "不高于 12.60");
  assert.equal(conditionText({ mode: "OPEN_MARKETABLE", upperBoundCents: null }), "开盘买，不限价");
  assert.equal(conditionText({ mode: "PASSIVE_LIMIT", limitCents: 2136 }), "挂 21.36");
});

test("how far the price is from the buying condition", () => {
  const open = (cents) => ({ mode: "OPEN_MARKETABLE", upperBoundCents: cents });
  assert.equal(priceNote(open(1260), { last: 12.05 }), "价格合适，低于上限 4.4%");
  assert.equal(priceNote(open(547), { last: 5.31 }), "价格合适，低于上限 2.9%");
  assert.equal(priceNote(open(1260), { last: 12.6 }), "价格合适，正好在上限");
  assert.equal(priceNote(open(882), { last: 9.05 }), "高出上限 2.6%，照现价买不到");
  assert.equal(priceNote(open(null), { last: 9.05 }), "开盘买，不限价");
  assert.equal(priceNote(open(1260), { last: null }), "还没有报价");
  assert.equal(priceNote(open(1260), undefined), "还没有报价");
  const limit = { mode: "PASSIVE_LIMIT", limitCents: 2136 };
  assert.equal(priceNote(limit, { last: 21.52, low: 21.5 }), "离挂单价还差 0.7%");
  assert.equal(priceNote(limit, { last: 21.52, low: 21.3 }), "今天碰到过挂单价");
  assert.equal(priceNote(limit, { last: 21.36 }), "今天碰到过挂单价", "at the limit counts, with or without a low");
  assert.equal(priceNote(limit, { last: null, low: null }), "还没有报价");
});

test("a signal's line: the plan's answer comes before the price", () => {
  const entry = { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 };
  const quote = { last: 12.05 };
  assert.equal(signalNote({ reason: null, abandoned: false, entry, quote }), "价格合适，低于上限 4.4%");
  assert.equal(signalNote({ reason: null, abandoned: true, entry, quote }), "已放弃");
  assert.equal(signalNote({ reason: "observing", abandoned: false, entry, quote }), "观察中，系统不给预算");
  assert.equal(signalNote({ reason: "observing", abandoned: true, entry, quote }), "观察中，系统不给预算", "it had no budget to give up");
  for (const reason of ["not-allowed", "paused", "no-budget", "retired"])
    assert.equal(signalNote({ reason, abandoned: false, entry, quote }), "这个模式不做");
});

test("the four playbooks' conditions in plain words", () => {
  const lines = (id) => conditionLines(playbook(id).when, playbook(id).params);
  assert.deepEqual(lines("S01-D-core-repair"), [
    "信号日之前 10 个交易日里，最高连板 3 板及以上",
    "信号日前一天跌 5% 及以上，或者前一天炸板",
    "信号日涨 2% 及以上",
    "信号日收盘不低于 5 日线",
    "信号日不是一字涨停",
    "信号日主板跌停不超过 15 家",
  ]);
  assert.deepEqual(lines("R05-D-first-yin"), ["信号日前一天连板 2 板及以上", "信号日前一天不是一字涨停", "信号日跌 5% 及以上"]);
  assert.deepEqual(lines("R05-D-upper-shadow"), [
    "近 10 个交易日里（含信号日），最高连板 2 板及以上",
    "信号日上影线 5% 及以上（按昨收算）",
    "信号日涨幅不超过 3%（跌也算）",
    "信号日收盘没涨停",
  ]);
  assert.deepEqual(lines("R06-D-old-dragon-platform"), [
    "近 60 个交易日里（含信号日），最高连板 5 板及以上",
    "信号日收盘比近 60 个交易日的最高收盘价低 25% 到 50%",
    "信号日收盘在 20 日线上下 3% 以内",
    "信号日收盘没涨停",
    "信号日收盘没跌停",
  ]);
});

test("bounds merge only when both are inclusive, on one quantity, inside one 并且", () => {
  const change = f("pct_change");
  assert.deepEqual(conditionLines({ all: [cmp("gte", change, k(-0.02)), cmp("lte", change, k(0.03))] }), ["信号日涨跌幅在 −2% 到 +3% 之间"]);
  assert.equal(conditionLines({ all: [cmp("gte", change, k(-0.02)), cmp("lt", change, k(0.03))] }).length, 2, "an exclusive bound is no range's end");
  assert.equal(conditionLines({ all: [cmp("gte", f("close_to_ma", { n: 5 }), k(-0.03)), cmp("lte", f("close_to_ma", { n: 20 }), k(0.03))] }).length, 2,
    "two moving averages are two quantities");
  assert.equal(conditionLines({ all: [cmp("gte", change, k(-0.02)), cmp("lte", f("pct_change", { lag: 1 }), k(0.03))] }).length, 2, "two days are two quantities");
  assert.deepEqual(conditionLines({ any: [cmp("gte", change, k(-0.02)), cmp("lte", change, k(0.03))] }), ["信号日跌幅不超过 2%（涨也算），或者涨幅不超过 3%（跌也算）"]);
});

test("a 不 reads as the opposite, and 或者 and 并且 nest", () => {
  assert.deepEqual(conditionLines({ not: cmp("lt", f("close_to_ma", { n: 5 }), k(0)) }), ["信号日收盘不低于 5 日线"]);
  assert.deepEqual(conditionLines({ not: cmp("eq", f("is_broken_board"), k(1)) }), ["信号日没炸板"]);
  assert.deepEqual(conditionLines({ any: [{ all: [cmp("gte", f("pct_change"), k(0.02)), cmp("eq", f("is_limit_up_close"), k(0))] }, cmp("eq", f("is_broken_board"), k(1))] }),
    ["（信号日涨 2% 及以上，并且收盘没涨停），或者炸板"]);
  assert.deepEqual(conditionLines({ any: [cmp("lte", f("pct_change", { lag: 1 }), k(-0.05)), cmp("gte", f("pct_change"), k(0.02))] }),
    ["信号日前一天跌 5% 及以上，或者信号日涨 2% 及以上"], "a later part of another day keeps its own day");
  assert.deepEqual(conditionLines({ any: [cmp("lte", f("pct_change", { lag: 2 }), k(-0.05)), cmp("eq", f("is_broken_board", { lag: 1 }), k(1))] }),
    ["信号日往前第 2 个交易日跌 5% 及以上，或者信号日前一天炸板"]);
  assert.match(conditionLines({ not: { all: [cmp("gte", f("pct_change"), k(0.02)), cmp("eq", f("is_limit_up_close"), k(0))] } })[0], /^不是这样：/);
});

test("what this page has no words for is shown as it is, never left out", () => {
  assert.deepEqual(conditionLines({ all: [cmp("gte", f("mystery", { n: 3 }), k(2))] }), ["mystery（n=3） ≥ 2"]);
  assert.match(conditionLines(cmp("gte", f("consecutive_boards"), { param: "missing" }), {})[0], /没给值/);
  assert.match(conditionLines({ all: [{ some: "thing" }] })[0], /读不懂的条件/);
  assert.deepEqual(conditionLines(cmp("gt", f("pct_change"), f("pct_change", { lag: 1 }))), ["信号日的涨跌幅 高于 信号日前一天的涨跌幅"]);
  assert.deepEqual(conditionLines(cmp("lte", k(3), f("consecutive_boards"))), ["信号日连板 3 板及以上"]);
});

test("rises and falls are said by their sign", () => {
  const change = f("pct_change");
  assert.deepEqual(conditionLines(cmp("gte", change, k(-0.02))), ["信号日跌幅不超过 2%（涨也算）"]);
  assert.deepEqual(conditionLines(cmp("lt", change, k(0))), ["信号日收跌"]);
  assert.deepEqual(conditionLines(cmp("gt", change, k(0))), ["信号日收涨"]);
  assert.deepEqual(conditionLines(cmp("gte", f("mkt_limit_up"), k(60))), ["信号日主板涨停 60 家及以上"]);
});

test("the order among a day's signals", () => {
  assert.equal(priorityText(playbook("S01-D-core-repair").priority), "同一天信号多时，按信号日之前 10 个交易日里的最高连板从高到低排");
  assert.equal(priorityText(playbook("R05-D-first-yin").priority), "同一天信号多时，按信号日前一天的连板数从高到低排");
  assert.equal(priorityText(playbook("R06-D-old-dragon-platform").priority), "同一天信号多时，按近 60 个交易日里（含信号日）的最高连板从高到低排");
  assert.equal(priorityText({ const: 1 }), "");
  assert.equal(priorityText(undefined), "");
});

test("how a playbook buys, as the engine fills it", () => {
  assert.equal(buyRuleText({ mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } }), "开盘买；开盘价加上滑点后高于信号日收盘 +5% 就不买");
  assert.equal(buyRuleText({ mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_HIGH", bps: 0 } }), "开盘买；开盘价加上滑点后高于信号日最高价就不买");
  assert.equal(buyRuleText({ mode: "OPEN_MARKETABLE", upperBound: null }), "开盘买，不限价");
  assert.equal(buyRuleText({ mode: "PASSIVE_LIMIT", limit: { base: "SIGNAL_CLOSE", bps: -200 } }),
    "挂单买，价格是信号日收盘 −2%，只挂下一个交易日；那天最低价跌破挂单价才算买到");
  assert.equal(buyRuleText({ mode: "SOMETHING_NEW" }), "");
});

test("how a playbook sells, as the engine settles it", () => {
  assert.equal(sellRuleText({ maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }),
    "最晚买入后第 2 个交易日开盘卖；哪天收盘跌到买入价 −5% 及以下（买入当天也算），下一个交易日开盘卖");
  assert.equal(sellRuleText({ maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }), "买入后的下一个交易日开盘卖");
  assert.equal(sellRuleText({ maxHoldDays: 5, stopLossPct: -0.07, takeProfitPct: 0.1 }),
    "最晚买入后第 5 个交易日开盘卖；买入后第 1 到第 4 个交易日挂买入价 +10% 的卖单；哪天收盘跌到买入价 −7% 及以下（买入当天也算），下一个交易日开盘卖");
  assert.equal(sellRuleText({ maxHoldDays: 2, stopLossPct: null, takeProfitPct: 0.1 }), "最晚买入后第 2 个交易日开盘卖；买入后第 1 个交易日挂买入价 +10% 的卖单");
  assert.equal(sellRuleText({ maxHoldDays: 1, stopLossPct: null, takeProfitPct: 0.1 }), "买入后的下一个交易日开盘卖", "a take-profit never tried is not said");
});

test("回踩 uses the 发酵 row; each name says where it sits in the book", async () => {
  const { STAGE_TO_MODE, bookPlace, rowOf, splitStage, SWING_NOTE } = await import("../mode-words.js");
  assert.equal(STAGE_TO_MODE.回踩, "EXPANSION");
  assert.equal(rowOf("回踩"), "EXPANSION");
  assert.equal(rowOf("看不出"), null);
  assert.deepEqual(["分歧", "回踩", "修复", "发酵", "退潮", null].map(splitStage), [true, true, false, false, false, false]);
  for (const stage of Object.keys(STAGE_TO_MODE)) assert.match(bookPlace(stage), /\[P0\d{3}\]/, stage);
  assert.match(bookPlace("回踩"), /主升期.*\[P0429\]/);
  assert.match(bookPlace("修复"), /\[P0165\].*\[P0373\]/);
  assert.equal(bookPlace("别的"), "");
  assert.match(SWING_NOTE, /震荡期 \[P0280\]/);
});

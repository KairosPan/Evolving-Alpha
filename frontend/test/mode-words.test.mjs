import test from "node:test";
import assert from "node:assert/strict";
import {
  MODE_NAMES, conditionText, entryRuleText, exitRuleText, modeName, priceNote, reasonText, shareText, signalNote,
} from "../mode-words.js";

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
  assert.equal(exitRuleText({ maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }), "最多持有 2 天，止损 −5%");
  assert.equal(exitRuleText({ maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }), "最多持有 1 天");
  assert.equal(exitRuleText({ maxHoldDays: 5, stopLossPct: -0.07, takeProfitPct: 0.1 }), "最多持有 5 天，止损 −7%，止盈 +10%");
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

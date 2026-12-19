import test from "node:test";
import assert from "node:assert/strict";
import { conditionText, ruleText } from "../paper-view.mjs";

const names = new Map([["sh600376", "首开股份"], ["sz000796", "凯撒旅业"]]);
const nameOf = (symbol) => names.get(symbol) ?? null;

test("conditionText says every condition, with the other stock's name", () => {
  assert.equal(conditionText({ kind: "auctionSeal", symbol: "sh600376", minWan: 10000 }, nameOf), "首开股份 竞价封单到 10000 万");
  assert.equal(conditionText({ kind: "changeNow", min: 5 }), "涨幅到 5% 以上");
  assert.equal(conditionText({ kind: "brokeToday" }), "今天炸过板");
  assert.equal(conditionText({ kind: "changeNow", max: 3 }), "涨幅不到 3%");
  assert.equal(conditionText({ kind: "changeNow", min: 2, max: 6 }), "涨幅在 2% 到 6% 之间");
  assert.equal(conditionText({ kind: "sealedNow" }), "封着板");
  assert.equal(conditionText({ kind: "openChange", max: -3 }), "竞价涨幅不到 -3%");
  assert.equal(conditionText({ kind: "openChange", min: 1, max: 4 }), "竞价涨幅在 1% 到 4% 之间");
  assert.equal(conditionText({ kind: "oneWord", is: true }), "一字开");
  assert.equal(conditionText({ kind: "oneWord", is: false }), "不是一字开");
  assert.equal(conditionText({ kind: "auctionAmount", minWan: 3000 }), "竞价金额到 3000 万");
  // A stock with no name known goes by its code; nameOf left out, the same.
  assert.equal(conditionText({ kind: "sealedNow", symbol: "sz300750" }, nameOf), "sz300750 封着板");
  assert.equal(conditionText({ kind: "sealedNow", symbol: "sh600376" }), "sh600376 封着板");
});

test("ruleText names the other stock in a 竞价卖, and says a buy's lines before anything is held", () => {
  const auction = { kind: "auction", when: [{ kind: "openChange", symbol: "sh600376", max: -3 }, { kind: "oneWord", is: false }] };
  assert.equal(ruleText(auction, null, nameOf), "竞价卖：首开股份 竞价涨幅不到 -3%，且不是一字开");
  // No position yet: a percent line is said against the cost, a price as it is.
  assert.equal(ruleText({ kind: "stop", pct: 5 }, null), "跌到成本 −5% 就卖");
  assert.equal(ruleText({ kind: "take", pct: 12.5 }, null), "涨到成本 +12.5% 就卖");
  assert.equal(ruleText({ kind: "stop", priceCents: 620 }, null), "跌到 6.20 就卖");
  assert.equal(ruleText({ kind: "take", priceCents: 800 }), "涨到 8.00 就卖");
  // Held: the line worked out from the cost with the fees (3,038,289 cents for 4,500 shares).
  const position = { costCents: 3_038_289, qty: 4_500 };
  assert.equal(ruleText({ kind: "stop", pct: 10 }, position), "跌到 6.08 就卖");
  assert.equal(ruleText({ kind: "days", n: 3 }, null), "最多拿 3 天");
  assert.equal(ruleText({ kind: "at", time: "10:00", onlyUnsealed: true }, null), "10:00 没封板就卖");
});

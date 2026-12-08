import test from "node:test";
import assert from "node:assert/strict";
import { cycleHtml, observedHtml } from "../cycle-view.js";
import { readCycle } from "../cycle-reading.mjs";

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function snapshot(over = {}) {
  const obs = {
    date: "2026-12-07", phase: "mid", servedAt: "2026-12-07T02:32:00.000Z",
    limitUp: { count: 51, maxHeight: 5, ladder: [{ height: 5, count: 1 }, { height: 3, count: 2 }], top: [{ industry: "IT服务", count: 6, leader: "格尔软件", leaderStreak: 3 }, { industry: "电网设备", count: 4, leader: "甲", leaderStreak: 5 }] },
    limitDown: { count: 42 },
    broken: { count: 23, rate: 23 / 74 },
    yesterday: { count: 37, avg: 0.8, red: 21, ladder: { count: 5, avg: -2.1, red: 1 } },
    indices: [{ symbol: "sh000001", name: "上证指数", changePercent: -0.5 }, { symbol: "sz399001", name: "深证成指", changePercent: 0.32 }, { symbol: "sz399006", name: "创业板指", changePercent: null }],
    turnover: 1.574e12,
    history: [{ date: "2026-12-04", limitUp: 37, maxHeight: 7 }, { date: "2026-12-03", limitUp: 40, maxHeight: 6 }, { date: "2026-12-02", missing: true }, { date: "2026-12-01", limitUp: 30, maxHeight: 4 }],
    notes: [],
    ...over,
  };
  return { ...obs, reading: readCycle(obs) };
}
const ledgerView = (base) => ({ source: "ledger", plan: { base } });

test("观察到的市场 lists the day's figures with the time they are for", () => {
  const html = observedHtml(snapshot());
  const words = text(html);
  assert.match(words, /观察到的市场 盘中 10:32/);
  assert.match(words, /涨停 51 家/);
  assert.match(words, /跌停 42 家/);
  assert.match(words, /炸板 23 家 炸板率 31%/);
  assert.match(words, /最高 5 板/);
  assert.match(words, /连板梯队 5 板 1 只，3 板 2 只/);
  assert.match(words, /昨日涨停今天 平均 \+0\.8% ?，37 只里 21 只红/);
  assert.match(words, /昨日连板今天 平均 −2\.1% ?，5 只里 1 只红/);
  assert.match(words, /两市成交 1\.57 万亿（到现在）/);
  assert.match(words, /IT服务 6 家（领涨 格尔软件 3 板）/);
  assert.match(words, /12-01 4 板 → 12-02 缺 → 12-03 6 板 → 12-04 7 板 → 今天 5 板/);
  assert.match(words, /全市场涨跌家数 没有来源/);
  // 涨红跌绿, and a missing change is a dash.
  assert.match(html, /<span class="n down">−0\.50%<\/span>/);
  assert.match(html, /<span class="n up">\+0\.32%<\/span>/);
  assert.match(text(html), /创业板指 —/);
});

test("missing figures say so; the time label follows the phase", () => {
  const words = text(observedHtml(snapshot({ limitDown: null, broken: null, yesterday: null, turnover: null, notes: ["跌停池没取到。"] })));
  assert.match(words, /跌停 没取到/);
  assert.match(words, /炸板 没取到/);
  assert.match(words, /昨日涨停今天 没取到/);
  assert.match(words, /两市成交 没取到/);
  assert.match(words, /跌停池没取到。/);
  assert.match(text(observedHtml(snapshot({ phase: "post" }))), /观察到的市场 12-07 收盘/);
  const before = text(observedHtml(snapshot({ phase: "pre", date: "2026-12-04" })));
  assert.match(before, /上一交易日 12-04 收盘/);
  assert.match(before, /12-04 7 板 → 12-04 5 板|→ 12-04 5 板$|12-04 5 板 全市场/);
  assert.doesNotMatch(before, /今天 5 板/);
  assert.match(text(observedHtml(snapshot({ phase: "post" }))), /两市成交 1\.57 万亿（全天）/);
  assert.match(text(observedHtml(null)), /正在读取市场情况/);
  assert.match(text(observedHtml(null, { failed: true })), /市场情况这次没读到，15 秒后再试/);
});

test("周期理解 gives the book's stage, each signal with its paragraph, and borrowed lines marked", () => {
  const html = cycleHtml(snapshot(), null);
  const words = text(html);
  assert.match(words, /周期理解 按书看，像「 ?退潮 ?」/);
  assert.match(words, /亏钱效应，高标回落/);
  assert.match(words, /跌停 42 家，满 20 家算亏钱效应 够线 \[P0259\] 线借引擎/);
  assert.match(words, /炸板率 31%，满 40% 算批量炸板 没够 \[P0043\]/);
  assert.match(words, /板高降到 4 板以下才算退潮结束/);
  assert.match(words, /旧核止跌、新核反核/);
  assert.match(words, /只描述市场，不是买卖建议/);
});

test("周期理解 says what it cannot tell", () => {
  const words = text(cycleHtml(snapshot({ limitDown: null, broken: null, yesterday: null }), null));
  assert.match(words, /看不出。缺：跌停家数、炸板率、昨日涨停今天的表现/);
  assert.match(text(cycleHtml(null, null)), /正在读取/);
});

test("the engine's mode is set beside the book's reading, read only", () => {
  assert.match(text(cycleHtml(snapshot(), ledgerView("RETREAT"))), /账本里引擎按上一交易日收盘判的是「退潮」，和这里一样/);
  assert.match(text(cycleHtml(snapshot(), ledgerView("CHAOS"))), /账本里引擎按上一交易日收盘判的是「混沌」，和这里不一样。引擎看的是昨天，这里看的是今天的数/);
  const split = snapshot({ limitUp: { count: 51, maxHeight: 7, ladder: [], top: [] }, history: [7, 6, 5, 4].map((maxHeight, i) => ({ date: `2026-12-0${4 - i}`, limitUp: 40, maxHeight })) });
  assert.equal(split.reading.stage, "分歧");
  assert.match(text(cycleHtml(split, ledgerView("EXPANSION"))), /书里的「分歧」引擎没有对应的模式/);
  assert.match(text(cycleHtml(snapshot(), { source: "drill", plan: { base: "REPAIR" } })), /上面的模式是合成演练造的，不拿来比/);
  assert.match(text(cycleHtml(snapshot(), { source: "none", plan: null })), /没有进化账本，没有引擎的判断可比/);
  assert.match(text(cycleHtml(snapshot(), { source: "ledger", plan: null })), /账本今天没有预案，没有引擎的判断可比/);
});

test("names from the source are escaped", () => {
  const html = observedHtml(snapshot({ limitUp: { count: 1, maxHeight: 1, ladder: [], top: [{ industry: "<img src=x>", count: 1, leader: "<b>x</b>", leaderStreak: 1 }] }, notes: ["<script>"] }));
  assert.doesNotMatch(html, /<img|<b>x|<script/);
});

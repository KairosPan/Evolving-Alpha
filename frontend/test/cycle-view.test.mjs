import test from "node:test";
import assert from "node:assert/strict";
import { auctionHtml, cycleHtml, lookListHtml, observedHtml } from "../cycle-view.js";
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

// ---- 高低切 and the minutes before the open ----

const HIGH_LOW = {
  high: [
    { symbol: "sh600001", name: "甲", streak: 5, industry: "电网设备", change: -9.9, sealed: false, limitDown: true },
    { symbol: "sz000011", name: "乙", streak: 3, industry: "IT服务", change: 1.5, sealed: true, limitDown: false },
  ],
  firstBoards: [{ industry: "通信", count: 5, isNew: true }, { industry: "电网设备", count: 3, isNew: false }, { industry: "汽车零部件", count: 1, isNew: true }],
};

test("高低切 shows where the money left and where it went", () => {
  const cycle = snapshot({ highLow: HIGH_LOW });
  const observed = text(observedHtml(cycle));
  assert.match(observed, /高低切 高位（昨天 3 板以上 2 只：甲、乙）今天平均 −4\.2% ?，1 只还封着，1 只跌停；低位首板扎堆：通信 5 家（新）、电网设备 3 家/);
  const reading = text(cycleHtml(cycle, null));
  assert.match(reading, /高低切 在高低切：高位在亏，低位首板扎堆在 通信（新）、电网设备。题材内高低切：电网设备。 \[P0662\] \[P0297\] \[P0349\]/);
  assert.match(reading, /按行业分，跨行业的概念（比如量子科技）认不出/);
});

test("高低切 says plainly when it cannot be read or is not happening", () => {
  assert.match(text(observedHtml(snapshot({ highLow: { high: [], firstBoards: [] } }))), /高低切 昨天没有 3 板以上的；今天没有首板/);
  assert.match(text(observedHtml(snapshot({ highLow: { high: null, firstBoards: null } }))), /高低切 前一交易日的涨停池没取到；今天的涨停池没取到/);
  const scattered = { ...HIGH_LOW, firstBoards: [{ industry: "通信", count: 2, isNew: true }] };
  assert.match(text(observedHtml(snapshot({ highLow: scattered }))), /低位首板没扎堆（最多的 通信 2 家）/);
  assert.match(text(cycleHtml(snapshot({ highLow: scattered }), null)), /低位首板没扎堆/);
});

test("from 9:15 to 9:30 the figures say they are the previous day's close", () => {
  const words = text(observedHtml(snapshot({ phase: "mid", waitingOpen: true, basis: "close", date: "2026-12-07", notes: ["9:30 开盘后才有今天的数。"] })));
  assert.match(words, /观察到的市场 上一交易日 12-07 收盘/);
  assert.match(words, /9:30 开盘后才有今天的数。/);
  assert.match(words, /→ 12-07 5 板/);
  assert.doesNotMatch(words, /今天 5 板|到现在/);
});

// ---- the looks: the auction's block and the day's list ----

const lookAt = (clock) => new Date(`2026-12-07T${clock}:00+08:00`).toISOString();
const auctionLook = (over = {}) => ({
  kind: "auction", at: lookAt("09:25"), date: "2026-12-07",
  auction: {
    indices: [{ name: "上证指数", changePercent: 0.3, settled: true }, { name: "深证成指", changePercent: -0.52, settled: true }, { name: "创业板指", changePercent: 0.8, settled: true }],
    yesterday: { date: "2026-12-04", count: 51, quoted: 51, avg: 2.1, up: 30, down: 12, flat: 9, sealed: 5, settled: true },
    ...over,
  },
});

test("the auction block: indices, yesterday's limit-ups' opening, 一字, and what is not settled", () => {
  const html = auctionHtml(auctionLook());
  assert.match(text(html), /竞价 12-07 09:25 看的/);
  assert.match(text(html), /上证指数 \+0\.30% 深证成指 −0\.52% 创业板指 \+0\.80%/);
  assert.match(text(html), /昨天涨停 51 只，平均高开 \+2\.1%，一字 5 只，高开 30 只，低开 12 只/);
  assert.doesNotMatch(text(html), /还没定/);
  const early = text(auctionHtml(auctionLook({ yesterday: { date: "2026-12-04", count: 51, quoted: 49, avg: -0.4, up: 10, down: 30, flat: 9, sealed: null, settled: false } })));
  assert.match(early, /昨天涨停 51 只，平均低开 −0\.4%，高开 10 只，低开 30 只/);
  assert.match(early, /竞价中，还没定/);
  assert.match(early, /2 只没有报价/);
  assert.match(text(auctionHtml(auctionLook({ yesterday: null }))), /上一交易日的涨停池没取到/);
});

test("the list folds a key time's retries into one row and marks a change only without a plan", () => {
  const day = {
    date: "2026-12-07", isToday: true,
    items: [
      { keyTime: "09:25", trigger: "key", kind: "auction", at: lookAt("09:25"), doneAt: lookAt("09:25"), attempts: 1, complete: true, missing: [], auction: auctionLook().auction },
      { keyTime: "10:00", trigger: "key", kind: "board", at: lookAt("10:00"), doneAt: lookAt("10:00"), attempts: 1, complete: true, missing: [], stage: "退潮", because: "亏钱效应，高标回落。", mode: "RETREAT", changed: true },
      { keyTime: "11:30", trigger: "key", kind: "board", at: lookAt("11:30"), doneAt: lookAt("11:40"), attempts: 2, complete: true, missing: [], stage: "退潮", because: "亏钱效应，高标回落。", mode: "RETREAT", changed: false },
      { keyTime: null, trigger: "manual", kind: "board", at: lookAt("13:12"), doneAt: lookAt("13:12"), attempts: 1, complete: true, missing: [], stage: "修复", because: "赚钱效应，高标回落。", mode: "REPAIR", changed: false },
      { keyTime: "14:30", trigger: "key", kind: "board", at: lookAt("14:30"), doneAt: lookAt("14:50"), attempts: 3, complete: false, missing: ["跌停池"], stage: null, changed: false },
    ],
  };
  const html = text(lookListHtml(day, { planned: false }));
  assert.match(html, /今天看了 5 次/);
  assert.match(html, /09:25 竞价 昨天涨停 51 只，平均高开 \+2\.1%/);
  assert.match(html, /10:00 到点 退潮：亏钱效应，高标回落。 切到退潮/);
  assert.match(html, /11:30 到点 … 11:40 补齐 退潮：亏钱效应，高标回落。/);
  assert.match(html, /13:12 你刷新 现在看像修复；模式到 14:30 再定/);
  assert.match(html, /14:30 到点 没看全：缺跌停池/);
  assert.doesNotMatch(text(lookListHtml(day, { planned: true })), /切到/);
  assert.match(lookListHtml({ ...day, isToday: false }, { planned: false }), /<h2>12-07 看了 5 次<\/h2>/);
  assert.match(text(lookListHtml({ ...day, isToday: false, items: [] }, { planned: false })), /12-07 没有看盘记录/);
});

test("周期理解 says the judged name and its reason when the look judged one, with the book's place and 震荡期", () => {
  const judged = { stage: "回踩", mode: "EXPANSION", because: "赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。" };
  const words = text(cycleHtml(snapshot(), null, judged));
  assert.match(words, /按书看，像「 ?回踩 ?」/);
  assert.match(words, /之前不在退潮，算主升期里的回踩/);
  assert.match(words, /书里：主升期里，最高板断了、没有亏钱效应，是情绪正常换挡 \[P0429\]/);
  assert.match(words, /书里的震荡期 \[P0280\] 这里分不出来/);
  const plain = text(cycleHtml(snapshot(), null, null));
  assert.match(plain, /按书看，像「 ?退潮 ?」/, "no judgment: the reading");
  assert.match(plain, /书里：退潮期 \[P0372\]/);
});

test("观察到的市场 without its four tiles keeps every row; without the option nothing changes", () => {
  const plain = observedHtml(snapshot());
  const bare = observedHtml(snapshot(), { tiles: false });
  assert.equal(observedHtml(snapshot(), {}), plain);
  assert.match(plain, /wb-tiles/);
  assert.doesNotMatch(bare, /wb-tiles/);
  assert.match(text(bare), /观察到的市场 盘中 10:32/);
  assert.match(text(bare), /连板梯队 5 板 1 只，3 板 2 只/);
  assert.match(text(bare), /全市场涨跌家数 没有来源/);
});

test("周期理解 folded: the verdict, its reason and the book's place stay out, the reasons go under 看依据", () => {
  const plain = cycleHtml(snapshot(), null);
  const folded = cycleHtml(snapshot(), null, null, { fold: true });
  assert.equal(cycleHtml(snapshot(), null, null, {}), plain, "without the option nothing changes");
  assert.doesNotMatch(plain, /cyc-why/);
  const fold = folded.indexOf('<details class="cyc-why"');
  assert.ok(fold > 0, "a fold");
  assert.match(folded, /<details class="cyc-why" data-fold="why"><summary>看依据<\/summary>/);
  assert.match(cycleHtml(snapshot(), null, null, { fold: true, open: true }), /<details class="cyc-why" data-fold="why" open><summary>看依据<\/summary>/);
  for (const shown of ["按书看", "亏钱效应，高标回落", "书里："]) assert.ok(folded.indexOf(shown) >= 0 && folded.indexOf(shown) < fold, `${shown} before the fold`);
  for (const inside of ["[P0259]", "板高降到 4 板以下才算退潮结束", "旧核止跌", "不是买卖建议"]) assert.ok(folded.indexOf(inside) > fold, `${inside} inside the fold`);
});

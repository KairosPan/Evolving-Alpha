import test from "node:test";
import assert from "node:assert/strict";
import { CYCLE_LINES, judgeStage, readCycle } from "../cycle-reading.mjs";
import { loadEngine } from "../evolution-engine.mjs";

const days = (...heights) => heights.map((maxHeight, i) => (maxHeight === null ? { date: `2026-12-0${i + 1}`, missing: true } : { date: `2026-12-0${i + 1}`, limitUp: 50, maxHeight }));
// A calm day: no loss signal, height not falling.
const obs = (over = {}) => ({
  limitUp: { count: 50, maxHeight: 3 },
  limitDown: { count: 5 },
  broken: { count: 10, rate: 0.2 },
  yesterday: { avg: 1.2 },
  history: days(3, 3, 2, 3),
  ...over,
});
const stage = (over) => readCycle(obs(over)).stage;

test("the eight cells of the table", () => {
  // 亏钱 + 回落 → 退潮
  assert.equal(stage({ limitDown: { count: 25 }, history: days(7, 6, 5, 5) }), "退潮");
  // 亏钱 + 没回落 + 4 板以上 → 分歧
  assert.equal(stage({ limitUp: { count: 50, maxHeight: 5 }, broken: { count: 30, rate: 0.45 }, history: days(4, 5, 5, 3) }), "分歧");
  // 亏钱 + 没回落 + 3 板以下 → 混沌
  assert.equal(stage({ yesterday: { avg: -1 } }), "混沌");
  // 赚钱 + 回落 → 修复
  assert.equal(stage({ history: days(5, 4, 3, 3) }), "修复");
  // 赚钱 + 涨停 100 + 6 板 → 高潮
  assert.equal(stage({ limitUp: { count: 110, maxHeight: 6 }, history: days(5, 5, 6, 4) }), "高潮");
  // 赚钱 + 4 板以上 → 发酵
  assert.equal(stage({ limitUp: { count: 70, maxHeight: 4 }, history: days(3, 4, 2, 3) }), "发酵");
  // 赚钱 + 3 板以下 + 涨停 60 → 启动
  assert.equal(stage({ limitUp: { count: 65, maxHeight: 3 } }), "启动");
  // 赚钱 + 其余 → 混沌
  assert.equal(stage({}), "混沌");
});

test("loss needs one signal; with none met and one missing it cannot tell", () => {
  const read = readCycle(obs({ limitDown: null, broken: { count: 30, rate: 0.45 } }));
  assert.equal(read.effect, "亏钱");
  const unsure = readCycle(obs({ limitDown: null, broken: null, yesterday: null }));
  assert.equal(unsure.effect, null);
  assert.equal(unsure.stage, null);
  assert.ok(unsure.missing.includes("跌停家数"));
  // Two met, one missing: still loss.
  assert.equal(readCycle(obs({ limitDown: { count: 30 }, broken: null })).effect, "亏钱");
  // None met, one missing: cannot tell.
  assert.equal(readCycle(obs({ yesterday: null })).effect, null);
});

test("a falling height is known from any higher day; not falling needs all four", () => {
  assert.equal(stage({ history: days(null, 6, 3, 3) }), "修复");
  const unsure = readCycle(obs({ history: days(null, 3, 3, 3) }));
  assert.equal(unsure.stage, null);
  assert.ok(unsure.missing.includes("前 4 天的最高板"));
  assert.equal(readCycle(obs({ limitUp: null })).stage, null);
});

test("signals carry the figure, whether met, the book's paragraph, and borrowed lines", () => {
  const read = readCycle(obs({ limitDown: { count: 42 }, broken: { count: 23, rate: 0.31 }, yesterday: { avg: 0.8 }, limitUp: { count: 51, maxHeight: 5 }, history: days(7, 6, 5, 5) }));
  assert.equal(read.stage, "退潮");
  const byId = Object.fromEntries(read.signals.map((s) => [s.id, s]));
  assert.equal(byId.down.met, true);
  assert.equal(byId.down.borrowed, true);
  assert.equal(byId.down.ref, "P0259");
  assert.match(byId.down.text, /跌停 42 家/);
  assert.equal(byId.broken.met, false);
  assert.match(byId.broken.text, /31%/);
  assert.equal(byId.yesterday.met, false);
  assert.equal(byId.yesterday.borrowed, false);
  assert.equal(byId.height.met, true);
  assert.match(byId.height.text, /今天最高 5 板.*前 4 天最高 7 板/);
  assert.ok(read.notes.some((note) => /4 板以下/.test(note)));
  assert.equal(readCycle(obs({ limitDown: null })).signals.find((s) => s.id === "down").met, null);
  assert.ok(readCycle(obs({ limitUp: { count: 70, maxHeight: 4 }, history: days(3, 4, 2, 3) })).notes.some((note) => /5 板以上/.test(note)));
});

test("the borrowed lines are still the engine's", async () => {
  const { STATE_RULES_V1: rules } = await loadEngine();
  assert.equal(CYCLE_LINES.limitDown, rules.retreat.limitDownMin);
  assert.equal(CYCLE_LINES.brokenRate, rules.retreat.brokenRateMin);
  assert.equal(CYCLE_LINES.ignition, rules.ignition.limitUpMin);
  assert.equal(CYCLE_LINES.climax, rules.climax.limitUpMin);
  assert.equal(CYCLE_LINES.climaxHeight, rules.climax.heightMin);
});

// ---- 高低切 ----
import { HIGH_LOW_LINES, readHighLow } from "../cycle-reading.mjs";

const high = (over = []) => over.length ? over : [
  { symbol: "sh600001", name: "甲", streak: 5, industry: "电网设备", change: -9.9, sealed: false, limitDown: true },
  { symbol: "sz000011", name: "乙", streak: 3, industry: "IT服务", change: -2, sealed: false, limitDown: false },
];
const boards = [
  { industry: "电网设备", count: 3, isNew: false },
  { industry: "通信", count: 5, isNew: true },
  { industry: "汽车零部件", count: 2, isNew: true },
];

test("高低切: the high losing and the low clustering, new directions first", () => {
  const read = readHighLow({ high: high(), firstBoards: boards });
  assert.equal(read.status, "switching");
  assert.deepEqual(read.where.map((item) => item.industry), ["通信", "电网设备"]);
  assert.match(read.text, /在高低切：高位在亏，低位首板扎堆在 通信（新）、电网设备/);
  // 甲 is 电网设备, and 电网设备 also has a cluster of first boards today.
  assert.deepEqual(read.within, ["电网设备"]);
  assert.match(read.text, /题材内高低切：电网设备/);
  assert.deepEqual(read.refs, ["P0662", "P0297", "P0349"]);
  assert.deepEqual(HIGH_LOW_LINES, { highStreak: 3, cluster: 3 });
});

test("高低切: none when the high still gains, or no industry has three first boards", () => {
  const gaining = readHighLow({ high: [{ symbol: "sh600001", name: "甲", streak: 5, industry: "电网设备", change: 4, sealed: true, limitDown: false }], firstBoards: boards });
  assert.equal(gaining.status, "none");
  assert.match(gaining.text, /高位还在涨，没看到高低切/);
  const scattered = readHighLow({ high: high(), firstBoards: [{ industry: "通信", count: 2, isNew: true }] });
  assert.equal(scattered.status, "none");
  assert.match(scattered.text, /低位首板没扎堆/);
  assert.deepEqual(readHighLow({ high: high(), firstBoards: [{ industry: "通信", count: 4, isNew: true }] }).within, []);
});

test("高低切: what cannot be read says why", () => {
  assert.match(readHighLow({ high: [], firstBoards: boards }).text, /昨天没有 3 板以上的，看不了高低切/);
  assert.equal(readHighLow({ high: null, firstBoards: boards }).status, "unknown");
  assert.match(readHighLow({ high: null, firstBoards: boards }).text, /前一交易日的涨停池没取到/);
  assert.match(readHighLow({ high: high(), firstBoards: null }).text, /今天的涨停池没取到/);
  const unpriced = high().map((item) => ({ ...item, change: null, limitDown: null }));
  assert.match(readHighLow({ high: unpriced, firstBoards: boards }).text, /高位今天的涨跌没取到/);
  assert.equal(readCycle({ highLow: { high: high(), firstBoards: boards } }).highLow.status, "switching");
  assert.equal(readCycle({}).highLow.status, "unknown");
});

// judgeStage: the reading with the mode in force (design 2026-12-09).
const snap = ({ stage = "修复", effect = "赚钱", count = 50, height = 4, because = "赚钱效应，高标回落。" } = {}) =>
  ({ limitUp: { count, maxHeight: height }, reading: { stage, effect, because } });

test("修复 only after 退潮 or 修复; elsewhere the same reading is 回踩 on the 发酵 row", () => {
  for (const current of ["RETREAT", "REPAIR"])
    assert.deepEqual(judgeStage(snap(), current), { stage: "修复", mode: "REPAIR", because: "赚钱效应，高标回落。前面是退潮或修复，算修复。" });
  for (const current of ["EXPANSION", "UNKNOWN", "IGNITION", "CLIMAX", null])
    assert.deepEqual(judgeStage(snap(), current), { stage: "回踩", mode: "EXPANSION", because: "赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。" });
});

test("after 退潮 boards down to three are 混沌; a 退潮 reading stays 退潮", () => {
  assert.deepEqual(judgeStage(snap({ height: 3 }), "RETREAT"), { stage: "混沌", mode: "CHAOS", because: "赚钱效应，高标回落。退潮后最高板降到 3 板以下，算退潮结束。" });
  assert.deepEqual(judgeStage(snap({ stage: "退潮", effect: "亏钱", height: 2, because: "亏钱效应，高标回落。" }), "RETREAT"), { stage: "退潮", mode: "RETREAT", because: "亏钱效应，高标回落。" });
  assert.equal(judgeStage(snap({ height: 4 }), "RETREAT").stage, "修复");
});

test("after 混沌 or 修复, earning with 60 limit-ups is 启动, but not a 高潮 reading", () => {
  for (const current of ["CHAOS", "REPAIR"])
    assert.deepEqual(judgeStage(snap({ count: 60 }), current), { stage: "启动", mode: "IGNITION", because: "赚钱效应，高标回落。接在混沌或修复后面，涨停满 60 家，算启动。" });
  assert.equal(judgeStage(snap({ count: 59 }), "CHAOS").stage, "回踩");
  assert.equal(judgeStage(snap({ stage: "高潮", count: 120, height: 7 }), "REPAIR").stage, "高潮");
  assert.equal(judgeStage(snap({ stage: "分歧", effect: "亏钱", count: 80 }), "CHAOS").stage, "分歧", "losing is never 启动");
});

test("other readings keep their mode; 看不出 is still nothing", () => {
  assert.deepEqual(judgeStage(snap({ stage: "分歧", effect: "亏钱", because: "x。" }), "EXPANSION"), { stage: "分歧", mode: "UNKNOWN", because: "x。" });
  assert.equal(judgeStage(snap({ stage: "发酵" }), "RETREAT").mode, "EXPANSION");
  assert.equal(judgeStage(snap({ stage: null }), "RETREAT"), null);
  assert.equal(judgeStage({ reading: null }, "RETREAT"), null);
});

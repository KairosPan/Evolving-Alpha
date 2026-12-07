import test from "node:test";
import assert from "node:assert/strict";
import { CYCLE_LINES, readCycle } from "../cycle-reading.mjs";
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

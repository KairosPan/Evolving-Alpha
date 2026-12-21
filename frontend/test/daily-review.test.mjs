import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyReviewService, parseReviewTime, REVIEW_RULES } from "../daily-review-service.mjs";
import { parseLimitUpPool } from "../limit-up-provider.mjs";
import { NAMING_BAR } from "../line-groups.mjs";
import { STAGE_RULES } from "../line-stages.mjs";
import { createLineService } from "../line-service.mjs";
import { rankIndustries } from "../strongest-service.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";
import { LAST_COVERED, LAST_TRADING_DAY, PAST_CALENDAR, dayAfter } from "./fixtures/calendar-edge.mjs";

// 2026-12-07 is a Monday. Its close (15:00 Beijing) settles at 07:05Z, which
// is 02:05 in New York; 07:30 there is 12:30Z.
const MONDAY = "2026-12-07";
const at = (iso) => Date.parse(iso);
const MONDAY_DUE = at("2026-12-07T12:30:00Z");

const stock = (symbol, name, streak, industry, firstSealTime = 93000, reasons) =>
  ({ symbol, name, changePercent: 10, streak, brokenCount: 0, firstSealTime, industry, ...(reasons ? { reasons } : {}) });
// The same stocks, those of `industry` carrying the limit-up reasons `tags`.
const tagged = (stocks, industry, tags) => stocks.map((s) => (s.industry === industry ? { ...s, reasons: tags } : s));
const poolOf = (date, stocks, extra = {}) =>
  ({ total: stocks.length, received: stocks.length, truncated: false, quoteDate: date, stocks, ...extra });
const member = (symbol, name, role = "同题材观察") => ({ symbol, name, role });
const theme = (id, name, cores, followers = []) =>
  ({ id, name, description: "", index: null, cores: cores.map(([s, n]) => member(s, n, "龙头")), followers: followers.map(([s, n]) => member(s, n)), universeNote: "" });
// Codes sz001000 upward, for themes and groups that only need to take up room.
const filler = (count, start) => Array.from({ length: count }, (_, i) => [`sz00${1000 + start + i}`, `股${start + i}`]);

const SEED = [theme("compute", "国产算力", [["sz000158", "常山北明"]], [["sz002197", "证通电子"], ["sz000066", "中国长城"]])];
// 计算机设 5 家（两只在国产算力里），通用设备 4 家全是首板，IT服务Ⅱ 3 家且领涨 3 连板。
const MONDAY_STOCKS = [
  stock("sz002268", "电科网安", 3, "计算机设", 93000), stock("sz000066", "中国长城", 2, "计算机设", 93050),
  stock("sz002197", "证通电子", 1, "计算机设", 93100), stock("sz002990", "盛视科技", 1, "计算机设", 93200),
  stock("sh603019", "中科曙光", 1, "计算机设", 93300),
  stock("sz301311", "昆船智能", 1, "通用设备", 93000), stock("sz002272", "川润股份", 1, "通用设备", 93100),
  stock("sz300946", "恒而达", 1, "通用设备", 93200), stock("sz001306", "夏厦精密", 1, "通用设备", 93300),
  stock("sz000555", "神州信息", 3, "IT服务Ⅱ", 92500), stock("sz002195", "岩山科技", 1, "IT服务Ⅱ", 93500),
  stock("sz003005", "竞 业 达", 1, "IT服务Ⅱ", 94000),
];

// `bind`: [tag, lineId] pairs the ledger holds before the review, each line named after its tag.
async function setup(t, { seed = SEED, pool = poolOf(MONDAY, MONDAY_STOCKS), clock = MONDAY_DUE, store: wrapStore, bind = [], dayBook = null, ...options } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "review-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "workbench");
  const store = createStore({ dir });
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  const state = { clock, pool, calls: [], logs: [], closed: [] };
  let n = 0;
  // The real lines service on the same data; the day's reasons come only with the pool's stocks.
  const realLines = createLineService({
    store, themes, dayBook,
    reasons: { reasonsFor: async () => new Map() },
    now: () => new Date(state.clock),
    newId: () => `id${++n}`,
    log: (line) => state.logs.push(line),
  });
  if (bind.length) {
    const made = await realLines.decide(bind.flatMap(([tag, lineId]) => [
      { kind: "line.create", line: { id: lineId, name: tag, catalyst: "", events: [], links: [], pending: false } },
      { kind: "tag.bind", tag, lineId },
    ]), { by: "owner", run: null, why: "" });
    assert.equal(made.applied, bind.length * 2);
  }
  // closeDay is counted, with whether the day's review was in the file when it came.
  const lines = {
    ...realLines,
    look: (input) => realLines.look(input),
    closeDay: (input) => {
      state.closed.push({ date: input.date, saved: existsSync(join(dir, "reviews.jsonl")) && readFileSync(join(dir, "reviews.jsonl"), "utf8").includes(`"date":"${input.date}"`), stocks: input.stocks.length });
      return realLines.closeDay(input);
    },
  };
  const build = (more = {}) => createDailyReviewService({
    store: wrapStore ? wrapStore(store) : store,
    themes,
    lines,
    now: () => new Date(state.clock),
    // `pool` is what the source answers, or a function of the day asked for.
    fetchPoolImpl: async (ymd) => {
      state.calls.push(ymd);
      const answer = typeof state.pool === "function" ? state.pool(ymd) : state.pool;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    timeZone: "America/New_York",
    log: (line) => state.logs.push(line),
    ...options,
    ...more,
  });
  return { dir, store, themes, lines: realLines, state, build, service: build(), reviews: join(dir, "reviews.jsonl") };
}

test("the review's lines are staged by the lines' own rules; the industries left over by the naming bar", () => {
  assert.equal(REVIEW_RULES, STAGE_RULES);
  assert.deepEqual(NAMING_BAR, { minLimitUps: 5, ladderLimitUps: 3, ladderStreak: 3 });
});

test("the review time is HH:MM on this computer's clock, 07:30 unless set, and off switches it off", () => {
  for (const unset of [undefined, null, ""]) assert.deepEqual(parseReviewTime(unset), { hour: 7, minute: 30 });
  assert.deepEqual(parseReviewTime("20:05"), { hour: 20, minute: 5 });
  assert.deepEqual(parseReviewTime("00:00"), { hour: 0, minute: 0 });
  assert.equal(parseReviewTime("off"), null);
  for (const bad of ["7:30", "24:00", "07:60", "0730", "noon", " 07:30", 730, true])
    assert.throws(() => parseReviewTime(bad), { name: "RangeError", message: /LUNHUI_REVIEW_TIME/ });
});

test("nothing is asked before the hour; at the hour the day is reviewed once, and a restart does not review it again", async (t) => {
  const { service, state, build, reviews, themes } = await setup(t, { clock: MONDAY_DUE - 60_000 });
  const waiting = await service.tick();
  assert.deepEqual(state.calls, []);
  assert.deepEqual(waiting, {
    review: null,
    live: null,
    pending: { date: MONDAY, dueAt: "2026-12-07T12:30:00.000Z", message: null, retrying: false },
    schedule: { time: "07:30", timeZone: "America/New_York" },
  });
  assert.equal(existsSync(reviews), false);

  state.clock = MONDAY_DUE;
  const done = await service.tick();
  assert.deepEqual(state.calls, ["20261207"]);
  assert.equal(done.pending, null);
  assert.equal(done.review.date, MONDAY);
  assert.equal(done.review.reviewedAt, "2026-12-07T12:30:00.000Z");
  assert.deepEqual(state.logs, ["收盘复盘 2026-12-07：按行业看：计算机设、IT服务Ⅱ"]);

  state.clock += 3_600_000;
  await service.tick();
  await service.run();
  assert.deepEqual(state.calls, ["20261207"], "a reviewed day is not asked for again");
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);

  // A new service on the same files: what a restart of the workbench sees.
  const restarted = build();
  assert.equal((await restarted.tick()).review.date, MONDAY);
  assert.deepEqual(state.calls, ["20261207"]);
  assert.deepEqual(themes.list(), SEED);
});

test("the day's lines are lines, not industries, each said by its stage", async (t) => {
  const { service, themes, state } = await setup(t, { pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]] });
  const { review } = await service.tick();
  assert.equal(review.basis, "reason");
  assert.equal(review.unlabelled, 7);
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome]), [["量子科技", "added"]]);
  assert.equal(review.headline, "主线：量子科技（龙头 电科网安 3 板，涨停 5 家）；加了 1 个题材：量子科技");
  assert.match(review.text, /1\. 量子科技：主线。龙头 电科网安 3 板，涨停 5 家。名单里没有，已加成题材“量子科技”。/);
  assert.match(review.text, /当天的线（主线：龙头 3 板以上、当天涨停 3 家以上的线里最强的一条，其余够这一档的叫支线；主线龙头 5 板以上、下面还有 2 只以上 2 板的叫主升；在确认：启动之后天天晋级 2 只以上；启动：当天涨停满 5 家，之前 5 个交易日没有哪天满 5 家）：/);
  assert.ok(review.text.endsWith("这段复盘按同花顺的涨停原因把股票归到线上；线的名字和催化是模型读消息栏认的，可能有错，每次改动都记在“agent 改了什么”里。只描述行情，不是买卖建议。"), review.text);
  assert.deepEqual(review.lines[0], {
    key: "line:l1", lineId: "l1", name: "量子科技", industry: "量子科技", tag: null, candidate: false, limitUpCount: 5,
    leader: { symbol: "sz002268", name: "电科网安", streak: 3 },
    members: [["sz002268", "电科网安", 3], ["sz000066", "中国长城", 2], ["sz002197", "证通电子", 1], ["sz002990", "盛视科技", 1], ["sh603019", "中科曙光", 1]]
      .map(([symbol, name, streak]) => ({ symbol, name, streak })),
    outcome: "added", themeId: "line-l1", themeName: "量子科技", reason: null,
    stage: {
      tier: "主线", rising: false, limitUps: 5, leader: { symbol: "sz002268", name: "电科网安", boards: 3 }, ladder: 1,
      promoted: null, launch: null, day: null, waveEnd: null, fell: null, crowd: false, label: "主线 · 涨停 5 家", sentence: "主线。龙头 电科网安 3 板，涨停 5 家。",
    },
  });
  // The theme is the lines service's; the review lists the themes that were there before it.
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "line-l1"]);
  assert.deepEqual(themes.list()[0], SEED[0]);
  assert.deepEqual(review.themes.map((item) => item.id), ["compute"]);
  assert.deepEqual(state.logs, ["收盘复盘 2026-12-07：主线：量子科技（龙头 电科网安 3 板，涨停 5 家）；加了 1 个题材：量子科技"]);
});

test("with no reasons the review shows industries and leaves the list alone", async (t) => {
  const { service, themes, dir } = await setup(t, { pool: poolOf(MONDAY, MONDAY_STOCKS, { total: 14, received: 14 }) });
  const before = themes.list();
  const { review } = await service.tick();
  assert.equal(review.basis, "industry");
  assert.equal(review.unlabelled, 12);
  assert.deepEqual(themes.list(), before);
  assert.equal(existsSync(join(dir, "themes.json")), false, "the theme list is not written");
  assert.match(review.text, /涨停原因暂时拿不到，这次是按行业分的，没有动名单。/);
  assert.equal(review.headline, "按行业看：计算机设、IT服务Ⅱ");
  assert.equal(review.text, [
    "2026-12-07 收盘复盘",
    "",
    "涨停 14 家，最高 3 连板（神州信息、电科网安）。",
    "",
    "当天按行业看，够门槛的（涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    "1. 计算机设：涨停 5 家，领涨 电科网安（3 连板）。",
    "   相关个股：电科网安（3 连板）、中国长城（2 连板）、证通电子（首板）、盛视科技（首板）、中科曙光（首板）。",
    "2. IT服务Ⅱ：涨停 3 家，领涨 神州信息（3 连板）。",
    "   相关个股：神州信息（3 连板）、岩山科技（首板）、竞业达（首板）。",
    "",
    "名单里的题材：",
    "- 国产算力：3 只里涨停 2 只：中国长城（2 连板）、证通电子（首板）。",
    "",
    "连板：3 连板 神州信息、电科网安；2 连板 中国长城。",
    "",
    "涨停原因暂时拿不到，这次是按行业分的，没有动名单。只描述行情，不是买卖建议。",
  ].join("\n"));
  assert.deepEqual(review.lines.map((line) => [line.industry, line.name, line.outcome, line.themeId]),
    [["计算机设", "计算机设", "none", null], ["IT服务Ⅱ", "IT服务Ⅱ", "none", null]]);
  assert.deepEqual(review.strongest.map((group) => [group.industry, group.limitUpCount]), [["计算机设", 5], ["通用设备", 4], ["IT服务Ⅱ", 3]]);
});

// The five trading days before MONDAY, kept with none of the line's limit-ups: a day of five on MONDAY is a new wave.
const QUIET_WEEK = (() => {
  const days = new Map(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((d) => [d, { up: { sh600519: { s: 1, r: "白酒" } }, reasons: true }]));
  return { days: () => days, reasonsOf: (date) => (days.has(date) ? new Map([["sh600519", ["白酒"]]]) : null) };
})();

test("a named line's first day of five first boards is 启动, not a main line, and gets no theme", async (t) => {
  const firsts = MONDAY_STOCKS.map((s) => ({ ...s, streak: 1 }));
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, tagged(firsts, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]], dayBook: QUIET_WEEK });
  const { review } = await service.tick();
  assert.equal(review.headline, "没有主线；启动：量子科技");
  assert.deepEqual(review.lines.map((l) => [l.name, l.stage.tier, l.outcome]), [["量子科技", "启动", "none"]]);
  assert.match(review.text, /1\. 量子科技：启动。龙头 电科网安 首板，涨停 5 家。\n/);
  assert.doesNotMatch(review.text, /主线：量子科技|当天的主线/);
  assert.deepEqual(themes.list(), SEED);
});

test("five first boards with no days before kept is no known new wave: said as five that did not reach the main tier, not in the headline", async (t) => {
  const firsts = MONDAY_STOCKS.map((s) => ({ ...s, streak: 1 }));
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, tagged(firsts, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]] });
  const { review } = await service.tick();
  assert.equal(review.headline, "没有主线");
  assert.deepEqual(review.lines.map((l) => [l.name, l.stage.tier, l.stage.crowd]), [["量子科技", null, true]]);
  assert.match(review.text, /1\. 量子科技：涨停 5 家，最高 1 板，没到主线档。\n/);
  assert.deepEqual(themes.list(), SEED);
});

test("an unnamed candidate is shown as waiting for the model", async (t) => {
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["DeepSeek概念"])) });
  const { review } = await service.tick();
  assert.equal(review.basis, "reason");
  assert.deepEqual(review.lines.map((l) => [l.name, l.tag, l.candidate, l.outcome]), [["DeepSeek概念", "DeepSeek概念", true, "candidate"]]);
  assert.equal(review.headline, "没有主线；有新题材等模型认：DeepSeek概念");
  assert.match(review.text, /1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。还没认：这是按涨停原因“DeepSeek概念”聚的，等模型起名。/);
  assert.deepEqual(themes.list(), SEED);
});

test("closeDay is called once, after the day's review is saved", async (t) => {
  const { service, state } = await setup(t, { pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["DeepSeek概念"])) });
  await service.tick();
  assert.deepEqual(state.closed, [{ date: MONDAY, saved: true, stocks: 12 }]);
  state.clock += 3_600_000;
  await service.tick();
  await service.run();
  assert.equal(state.closed.length, 1, "a reviewed day is not handed over again");
});

test("a closeDay that fails is logged, and the day's review still stands", async (t) => {
  const { build, state, lines, reviews } = await setup(t);
  const service = build({ lines: { look: (input) => lines.look(input), closeDay: async () => { throw new Error("boom"); } } });
  const { review, pending } = await service.tick();
  assert.deepEqual([review.date, pending], [MONDAY, null]);
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(state.logs, ["收盘复盘 2026-12-07：按行业看：计算机设、IT服务Ⅱ", "收盘复盘 2026-12-07：收盘后的线没交出去：boom"]);
});

test("a look that does not say how it grouped is never taken as grouped by reason", async (t) => {
  const { build } = await setup(t);
  const service = build({ lines: { look: async () => ({ lines: [] }), closeDay: async () => {} } });
  const { review } = await service.tick();
  assert.equal(review.basis, "industry");
  assert.ok(review.text.endsWith("涨停原因暂时拿不到，这次是按行业分的，没有动名单。只描述行情，不是买卖建议。"), review.text);
});

test("a saved review of the old shape still reads", async (t) => {
  const old = {
    v: 1, date: MONDAY, reviewedAt: "2026-12-07T12:30:00.000Z", total: 3, received: 3, truncated: false, topStreak: 3,
    headline: "没有新主线，主线已在名单里：国产算力",
    lines: [{ industry: "计算机设", limitUpCount: 3, leader: { symbol: "sz002268", name: "电科网安", streak: 3 },
      members: [{ symbol: "sz002268", name: "电科网安", streak: 3 }], outcome: "listed", themeId: "compute", themeName: "国产算力", shared: ["电科网安"] }],
    strongest: [], themes: [], ladder: [], text: "2026-12-07 收盘复盘",
  };
  const { store, build, state } = await setup(t);
  store.appendLine("reviews.jsonl", old);
  const service = build();
  assert.deepEqual(service.status().review, old);
  assert.deepEqual(service.reviewOf(MONDAY).review, old);
  await service.tick();
  assert.deepEqual(state.calls, [], "the day it covers is not reviewed again");
});

test("a day without a line over the bar by industry says so, with the strongest industry and the bar it missed", async (t) => {
  const stocks = [...MONDAY_STOCKS.filter((s) => s.industry === "通用设备"), stock("sh600001", "无行业", 2, "其他"),
    ...Array.from({ length: 6 }, (_, i) => stock(`sh60010${i}`, `杂${i}`, 1, "其他"))];
  const { service, themes, dir } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review, pending } = await service.tick();
  assert.equal(pending, null);
  assert.equal(review.headline, "按行业看，没有够门槛的行业");
  assert.deepEqual(review.lines, []);
  assert.ok(review.text.includes("当天按行业看，没有够门槛的行业。涨停最多的行业是 通用设备：4 家，领涨 昆船智能（首板）。门槛是：涨停满 5 家，或满 3 家且领涨股至少 3 连板。"), review.text);
  assert.ok(review.text.includes("- 国产算力：3 只里没有涨停的。"));
  assert.ok(review.text.includes("涨停 11 家，最高 2 连板（无行业）。"));
  assert.deepEqual(themes.list(), SEED);
  assert.equal(existsSync(join(dir, "themes.json")), false, "the theme list is not written when nothing is added");
});

test("a day without a staged line by reason names the strongest line", async (t) => {
  const stocks = tagged(MONDAY_STOCKS.filter((s) => s.industry === "通用设备"), "通用设备", ["机器人"]);
  const { service } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review } = await service.tick();
  assert.deepEqual([review.basis, review.headline, review.lines], ["reason", "没有主线", []]);
  assert.ok(review.text.includes("当天没有主线，也没有在确认、启动的线。涨停最多的线是 机器人：4 家，领涨 昆船智能（首板）。"), review.text);
});

test("a full list: the line is said to have no room, in the list's own words, and nothing is removed", async (t) => {
  const seed = Array.from({ length: 16 }, (_, i) => theme(`t${i}`, `题材${i}`, [[`sz0020${String(i).padStart(2, "0")}`, `龙${i}`]]));
  const { service, themes } = await setup(t, { seed, pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]] });
  const { review, pending } = await service.tick();
  assert.equal(pending, null, "the day is reviewed even though nothing could be added");
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome, l.reason]), [["量子科技", "noRoom", "题材最多 16 个，先删掉一个再加。"]]);
  assert.equal(review.headline, "主线：量子科技（龙头 电科网安 3 板，涨停 5 家）；有线没放进名单：量子科技");
  assert.ok(review.text.includes("没放进名单：题材最多 16 个，先删掉一个再加。"), review.text);
  assert.deepEqual(themes.list(), seed);
});

test("the pool down: no review is kept, the reason is shown, and it is asked again only every ten minutes, six times at most", async (t) => {
  const { service, state, reviews } = await setup(t, { pool: new Error("socket hang up") });
  const failed = await service.tick();
  assert.deepEqual(failed.pending, { date: MONDAY, dueAt: "2026-12-07T12:30:00.000Z", message: "涨停池暂时拿不到。", retrying: true });
  assert.equal(failed.review, null);
  assert.equal(existsSync(reviews), false);
  assert.deepEqual(state.logs, ["收盘复盘 2026-12-07 没做成：涨停池暂时拿不到。"]);

  state.clock += 9 * 60_000;
  await service.tick();
  assert.equal(state.calls.length, 1, "not asked again within ten minutes");
  for (let tries = 2; tries <= 6; tries++) {
    state.clock += 10 * 60_000;
    assert.equal((await service.tick()).pending.retrying, tries < 6);
    assert.equal(state.calls.length, tries);
  }
  state.clock += 3_600_000;
  await service.tick();
  assert.equal(state.calls.length, 6, "the day is given up after six tries");

  // Asked for by hand it still tries, and once the pool answers the day is reviewed.
  state.pool = poolOf(MONDAY, MONDAY_STOCKS);
  const done = await service.run();
  assert.equal(state.calls.length, 7);
  assert.equal(done.pending, null);
  assert.equal(done.review.date, MONDAY);
});

test("the next trading day starts with a fresh count of tries", async (t) => {
  const { service, state } = await setup(t, { pool: new Error("down"), maxAttempts: 1 });
  await service.tick();
  state.clock += 3_600_000;
  await service.tick();
  assert.deepEqual(state.calls, ["20261207"]);
  state.clock = at("2026-12-08T12:30:00Z");
  assert.equal((await service.tick()).pending.date, "2026-12-08");
  assert.deepEqual(state.calls, ["20261207", "20261208"]);
});

test("a source still on an earlier day, an empty pool and a misshapen pool are not filed as the day's review", async (t) => {
  for (const [pool, message] of [
    [poolOf("2026-12-04", MONDAY_STOCKS), "涨停池自己的日期还停在 2026-12-04，要复盘的这一天它还没有。"],
    [poolOf(MONDAY, []), "涨停池是空的，先不当成这一天的结果。"],
    // What the real parser makes of the source's answer for a day it holds nothing for: empty, and undated.
    [parseLimitUpPool({ rc: 102, data: null }), "涨停池是空的，先不当成这一天的结果。"],
    [{ quoteDate: MONDAY, stocks: "nope" }, "涨停池暂时拿不到。"],
    [poolOf(MONDAY, [{ symbol: "sz000001", streak: 0, industry: "银行" }]), "涨停池暂时拿不到。"],
    [null, "涨停池暂时拿不到。"],
  ]) {
    const { service, themes, reviews } = await setup(t, { pool });
    assert.equal((await service.tick()).pending.message, message);
    assert.equal(existsSync(reviews), false);
    assert.deepEqual(themes.list(), SEED);
  }
});

test("the day to review is the latest one whose close has settled; its hour is the first 07:30 here after that close", async (t) => {
  const pending = async (clock, options = {}) => (await setup(t, { clock: at(clock), ...options })).service.status().pending;
  // Monday before the close has settled: Friday is still the day.
  assert.deepEqual(await pending("2026-12-07T05:00:00Z"), { date: "2026-12-04", dueAt: "2026-12-04T12:30:00.000Z", message: null, retrying: false });
  assert.equal((await pending("2026-12-07T07:04:59Z")).date, "2026-12-04");
  assert.equal((await pending("2026-12-07T07:05:00Z")).date, MONDAY);
  // The weekend, and Tuesday morning before its own close.
  assert.equal((await pending("2026-12-05T15:00:00Z")).date, "2026-12-04");
  assert.equal((await pending("2026-12-08T03:00:00Z")).date, MONDAY);
  // New York on summer time: 07:30 there is 11:30Z.
  assert.equal((await pending("2026-07-06T07:05:00Z")).dueAt, "2026-07-06T11:30:00.000Z");
  // A clock ahead of Beijing's close: 07:30 in Shanghai is the next morning; 20:30 is that evening.
  assert.equal((await pending("2026-12-07T08:00:00Z", { timeZone: "Asia/Shanghai" })).dueAt, "2026-12-07T23:30:00.000Z");
  assert.equal((await pending("2026-12-07T08:00:00Z", { timeZone: "Asia/Shanghai", time: { hour: 20, minute: 30 } })).dueAt, "2026-12-07T12:30:00.000Z");
  // The day after a holiday week: 2026-10-08 follows 2026-09-30.
  assert.equal((await pending("2026-10-08T03:00:00Z")).date, "2026-09-30");
  // Past the verified calendar nothing is guessed.
  assert.deepEqual(await pending(`${PAST_CALENDAR}T12:30:00Z`), { date: null, dueAt: null, message: "交易日历缺失，不知道该复盘哪一天。", retrying: false });
  assert.equal((await pending(`${LAST_TRADING_DAY}T12:30:00Z`)).date, LAST_TRADING_DAY);
  assert.equal((await pending(`${dayAfter(LAST_COVERED)}T03:00:00Z`)).date, LAST_TRADING_DAY, "the last covered day can still be reviewed");
});

test("a day missed while the service was down is reviewed when it comes back, under its own date", async (t) => {
  // Saturday morning in New York: Friday was never reviewed.
  const { service, state } = await setup(t, { clock: at("2026-12-05T15:00:00Z"), pool: poolOf("2026-12-04", MONDAY_STOCKS) });
  const { review } = await service.tick();
  assert.deepEqual(state.calls, ["20261204"]);
  assert.equal(review.date, "2026-12-04");
  assert.ok(review.text.startsWith("2026-12-04 收盘复盘"));
  assert.deepEqual(review.lines.map((line) => line.industry), ["计算机设", "IT服务Ⅱ"]);
});

// Friday's pool as it stood before MONDAY_STOCKS: every streak one shorter, the first boards not yet there.
const FRIDAY_STOCKS = MONDAY_STOCKS.filter((s) => s.streak > 1).map((s) => ({ ...s, streak: s.streak - 1 }));

test("the source's own date is its day at the time, not the pool's: a later one, or none, does not stop a review", async (t) => {
  // Monday noon in Beijing, Friday still to review: as seen on 2026-12-07, the
  // source serves Friday's limit-ups and dates them with its own day, Monday.
  // Monday's own pool is asked for as well, to see that the two differ.
  const late = await setup(t, {
    clock: at("2026-12-07T04:30:00Z"),
    pool: (ymd) => poolOf("2026-12-07", ymd === "20261204" ? FRIDAY_STOCKS : MONDAY_STOCKS),
  });
  const { review, pending } = await late.service.tick();
  assert.deepEqual(late.state.calls, ["20261204", "20261207"]);
  assert.deepEqual([review.date, pending], ["2026-12-04", null]);
  assert.ok(review.text.includes("最高 2 连板（神州信息、电科网安）"), review.text);

  // A source on the same day as the one reviewed is asked once; so is one that gives no date.
  const sameDay = await setup(t);
  await sameDay.service.tick();
  assert.deepEqual(sameDay.state.calls, ["20261207"]);
  const undated = await setup(t, { pool: poolOf(null, MONDAY_STOCKS) });
  assert.equal((await undated.service.tick()).review.date, MONDAY);
  assert.deepEqual(undated.state.calls, ["20261207"]);
});

test("a source that ignores the day asked for and answers with its own day's pool is not filed under the earlier day", async (t) => {
  // Monday noon again, but whatever day is asked for, Monday's live pool comes back.
  const ignored = await setup(t, { clock: at("2026-12-07T04:30:00Z"), pool: poolOf("2026-12-07", MONDAY_STOCKS) });
  const { review, pending } = await ignored.service.tick();
  assert.deepEqual(ignored.state.calls, ["20261204", "20261207"]);
  assert.equal(review, null);
  assert.deepEqual(pending, { date: "2026-12-04", dueAt: "2026-12-04T12:30:00.000Z", message: "涨停池给回来的和它 2026-12-07 当天的一样，不像是要复盘的这一天的，没有记。", retrying: true });
  assert.equal(existsSync(ignored.reviews), false);
  assert.deepEqual(ignored.themes.list(), SEED);

  // The live pool moved a little between the two asks: still the same day's pool.
  const moved = await setup(t, {
    clock: at("2026-12-07T04:30:00Z"),
    pool: (ymd) => poolOf("2026-12-07", ymd === "20261204" ? MONDAY_STOCKS : MONDAY_STOCKS.slice(2)),
  });
  assert.match((await moved.service.tick()).pending.message, /不像是要复盘的这一天的/);

  // A tiny live pool, the same both times.
  const tiny = await setup(t, { clock: at("2026-12-07T04:30:00Z"), pool: poolOf("2026-12-07", MONDAY_STOCKS.slice(0, 2)) });
  assert.match((await tiny.service.tick()).pending.message, /不像是要复盘的这一天的/);

  // The second ask fails: the day is not filed on the strength of the first alone.
  const half = await setup(t, {
    clock: at("2026-12-07T04:30:00Z"),
    pool: (ymd) => (ymd === "20261204" ? poolOf("2026-12-07", FRIDAY_STOCKS) : new Error("down")),
  });
  assert.equal((await half.service.tick()).pending.message, "涨停池暂时拿不到。");
  assert.equal(existsSync(half.reviews), false);

  // The source's own day has no limit-ups yet (just after the open): the earlier day's pool stands.
  const early = await setup(t, {
    clock: at("2026-12-07T04:30:00Z"),
    pool: (ymd) => (ymd === "20261204" ? poolOf("2026-12-07", FRIDAY_STOCKS) : parseLimitUpPool({ data: null })),
  });
  assert.equal((await early.service.tick()).review.date, "2026-12-04");
});

test("a day still not reviewed on the next calendar day gets a fresh count of tries", async (t) => {
  // Saturday in Beijing, Friday to review, the source down all weekend.
  const { service, state } = await setup(t, { clock: at("2026-12-05T02:00:00Z"), pool: new Error("down"), maxAttempts: 2 });
  for (let i = 0; i < 5; i++) {
    await service.tick();
    state.clock += 10 * 60_000;
  }
  assert.equal(state.calls.length, 2, "two tries on Saturday, then it waits");
  state.clock = at("2026-12-06T02:00:00Z");
  await service.tick();
  assert.equal(state.calls.length, 3, "Sunday starts again");
  assert.deepEqual([...new Set(state.calls)], ["20261204"]);
});

test("without a calendar nothing is asked", async (t) => {
  const { service, state } = await setup(t, { clock: at(`${PAST_CALENDAR}T12:30:00Z`) });
  assert.equal((await service.tick()).pending.message, "交易日历缺失，不知道该复盘哪一天。");
  assert.equal((await service.run()).pending.date, null);
  assert.deepEqual(state.calls, []);
});

test("switched off, the timer never reviews; asking by hand still does", async (t) => {
  const timers = [];
  const { service, state } = await setup(t, { time: null, clock: MONDAY_DUE + 3_600_000, setIntervalImpl: (...args) => (timers.push(args), 1) });
  service.start();
  assert.deepEqual(timers, []);
  const idle = await service.tick();
  assert.deepEqual(state.calls, []);
  assert.deepEqual([idle.schedule, idle.pending], [null, { date: MONDAY, dueAt: null, message: null, retrying: false }]);
  assert.equal((await service.run()).review.date, MONDAY);
});

test("asked by hand before the hour it reviews at once, and a second ask right after a failure waits a minute", async (t) => {
  const { service, state } = await setup(t, { clock: MONDAY_DUE - 3_600_000, pool: new Error("down") });
  await service.run();
  await service.run();
  assert.equal(state.calls.length, 1);
  state.clock += 60_000;
  state.pool = poolOf(MONDAY, MONDAY_STOCKS);
  assert.equal((await service.run()).review.date, MONDAY);
  assert.equal(state.calls.length, 2);
});

test("a review cut off after its theme was added finds the theme listed, and the closed day is handed over only once saved", async (t) => {
  let failing = true;
  const { service, state, themes } = await setup(t, {
    pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]],
    store: (store) => ({ ...store, appendLine: (...args) => { if (failing) throw new Error("disk full"); return store.appendLine(...args); } }),
  });
  const cut = await service.tick();
  assert.equal(cut.pending.message, "复盘没存上。");
  assert.equal(cut.review, null);
  assert.equal(themes.list().length, 2, "the theme was added before the review failed to save");
  assert.deepEqual(state.closed, []);
  failing = false;
  state.clock += 10 * 60_000;
  const { review } = await service.tick();
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "line-l1"]);
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome, l.themeId]), [["量子科技", "listed", "line-l1"]]);
  assert.equal(review.headline, "主线：量子科技（龙头 电科网安 3 板，涨停 5 家）");
  assert.ok(review.text.includes("已在名单里（题材“量子科技”）。"), review.text);
  assert.equal(state.closed.length, 1);
});

test("a theme list that cannot be read fails the review with its reason", async (t) => {
  const broken = await setup(t);
  broken.store.writeJson("themes.json", { v: 2 });
  assert.equal((await broken.service.tick()).pending.message, "题材名单读不出来，复盘没有做。");
  assert.equal(existsSync(broken.reviews), false);
});

test("two calls at once share one review", async (t) => {
  const { service, state } = await setup(t);
  await Promise.all([service.tick(), service.run(), service.tick()]);
  assert.deepEqual(state.calls, ["20261207"]);
});

test("start looks every minute, the first time a minute after it starts; stop ends it; lines of other versions and damaged lines are skipped", async (t) => {
  const timers = [], cleared = [];
  const { service, state, store, build } = await setup(t, {
    setIntervalImpl: (fn, ms) => (timers.push([fn, ms]), { unref() { this.unrefed = true; } }),
    clearIntervalImpl: (timer) => cleared.push(timer),
  });
  service.start();
  service.start();
  assert.equal(timers.length, 1);
  assert.equal(timers[0][1], 60_000);
  assert.equal(timers[0][0], service.tick);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.calls, [], "starting asks for nothing: a service restarted over and over leaves the pool alone");
  await timers[0][0]();
  assert.deepEqual(state.calls, ["20261207"], "the day that is due is reviewed at the first look");
  service.stop();
  service.stop();
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].unrefed, true);

  store.appendLine("reviews.jsonl", { v: 2, date: "2026-12-08", headline: "别的版本", text: "x" });
  store.appendLine("reviews.jsonl", { v: 1, date: "2026-13-40", headline: "坏日期", text: "x" });
  assert.equal(build().status().review.date, MONDAY);
});

test("tries asked for by hand do not use up the timer's six", async (t) => {
  const { service, state } = await setup(t, { pool: new Error("down") });
  for (let i = 0; i < 8; i++) {
    await service.run();
    state.clock += 61_000;
  }
  assert.equal(state.calls.length, 8);
  // The timer still waits ten minutes after the last try of any kind, then has all six of its own.
  await service.tick();
  assert.equal(state.calls.length, 8);
  for (let tries = 1; tries <= 6; tries++) {
    state.clock += 10 * 60_000;
    assert.equal((await service.tick()).pending.retrying, tries < 6);
  }
  assert.equal(state.calls.length, 14);
  state.clock += 10 * 60_000;
  await service.tick();
  assert.equal(state.calls.length, 14);
});

test("a day another workbench on the same data has reviewed is not asked for again, and its review is the one shown", async (t) => {
  const { service: first, build, state, reviews } = await setup(t);
  const second = build();
  assert.equal(second.status().review, null); // it has read the file before the first one writes
  await first.tick();
  const seen = await second.tick();
  assert.deepEqual(state.calls, ["20261207"]);
  assert.deepEqual([seen.review.date, seen.pending], [MONDAY, null]);
  await second.run();
  assert.deepEqual(state.calls, ["20261207"]);
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);
});

test("two workbenches reviewing side by side leave one line, one theme, and hand the day over once", async (t) => {
  const { service: first, build, state, themes, reviews } = await setup(t, { pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["量子科技"])), bind: [["量子科技", "l1"]] });
  // The second one's pool answers only after the first has finished its whole review.
  const second = build({ fetchPoolImpl: async (ymd) => { state.calls.push(ymd); await first.tick(); return state.pool; } });
  const seen = await second.tick();
  assert.deepEqual(state.calls, ["20261207", "20261207"]);
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "line-l1"]);
  assert.deepEqual([seen.review.date, seen.pending], [MONDAY, null]);
  assert.equal(state.closed.length, 1);
});

test("the hour follows the zone's own clock: after New York springs forward, and in a zone ahead of Beijing", async (t) => {
  const pending = async (clock, options = {}) => (await setup(t, { clock: at(clock), ...options })).service.status().pending;
  // Friday 2026-03-06 is still on winter time (07:30 = 12:30Z); Monday 03-09 is on summer time (07:30 = 11:30Z).
  assert.equal((await pending("2026-03-06T07:05:00Z")).dueAt, "2026-03-06T12:30:00.000Z");
  assert.equal((await pending("2026-03-09T07:05:00Z")).dueAt, "2026-03-09T11:30:00.000Z");
  // Over the weekend of the change Friday stays the day, with the hour it had.
  assert.deepEqual(await pending("2026-03-08T12:00:00Z"), { date: "2026-03-06", dueAt: "2026-03-06T12:30:00.000Z", message: null, retrying: false });
  // Auckland is 5 hours ahead of Beijing in December: the close settles at 20:05 there, so 07:30 is the next morning.
  assert.equal((await pending("2026-12-07T07:05:00Z", { timeZone: "Pacific/Auckland" })).dueAt, "2026-12-07T18:30:00.000Z");
  // Honolulu is 18 hours behind: the close settles at 21:05 the evening before, and 07:30 comes the same Beijing night.
  assert.equal((await pending("2026-12-07T07:05:00Z", { timeZone: "Pacific/Honolulu" })).dueAt, "2026-12-07T17:30:00.000Z");
});

// ---- looks during the session ----

// Tuesday 2026-12-08, Beijing time of day as UTC milliseconds.
const TUESDAY = "2026-12-08";
const tuesday = (hhmm) => Date.parse(`${TUESDAY}T${hhmm}:00+08:00`);
// A session day with Monday already reviewed, and a stand-in for the service
// behind the page's 最强行业: `snap.stocks` is the pool it would show now.
async function session(t, { stocks = MONDAY_STOCKS, clock = tuesday("10:00"), ...options } = {}) {
  // `heldAt`, when set, is the time of the result the page's service still holds: nothing newer was read.
  // `sourceDate` is the source's own trading day, as the page's service passes it on.
  const snap = { stocks, state: "ok", date: TUESDAY, asked: 0, total: null, heldAt: null, sourceDate: TUESDAY };
  const strongest = {
    snapshot: async () => {
      snap.asked += 1;
      const groups = rankIndustries(snap.stocks);
      return { date: snap.date, sourceDate: snap.sourceDate, state: snap.stocks.length || snap.state !== "ok" ? snap.state : "empty", receivedAt: new Date(snap.heldAt ?? made.state.clock).toISOString(),
        total: snap.total ?? snap.stocks.length, truncated: false, groups, message: null };
    },
  };
  const made = await setup(t, { clock, strongest, ...options });
  made.store.appendLine("reviews.jsonl", { v: 1, date: MONDAY, headline: "没有新主线", text: "2026-12-07 收盘复盘" });
  return { ...made, snap, minutes: (n) => { made.state.clock += n * 60_000; } };
}
// Three limit-ups led by a three-day streak, in an industry no theme of SEED holds.
const NEW_LINE = [stock("sz000555", "神州信息", 3, "IT服务Ⅱ", 92500), stock("sz002195", "岩山科技", 1, "IT服务Ⅱ", 93500), stock("sz003005", "竞业达", 1, "IT服务Ⅱ", 94000)];
const QUIET = MONDAY_STOCKS.filter((s) => s.industry === "通用设备");

test("while the session is open the pool is looked at every three minutes through the page's own service, and nothing of it is saved", async (t) => {
  const { service, state, snap, minutes, reviews, themes } = await session(t, { stocks: MONDAY_STOCKS.filter((s) => s.industry !== "IT服务Ⅱ") });
  const first = await service.tick();
  assert.equal(snap.asked, 1);
  assert.deepEqual([first.review.date, first.pending], [MONDAY, null]);
  assert.deepEqual([first.live.live, first.live.date, first.live.at, first.live.headline], [true, TUESDAY, "2026-12-08T02:00:00.000Z", "按行业看：计算机设"]);
  assert.equal(first.live.reviewedAt, undefined);
  assert.equal(first.live.text, [
    "2026-12-08 盘中（10:00）",
    "",
    "涨停 9 家，最高 3 连板（电科网安）。",
    "",
    "现在按行业看，够门槛的（涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    "1. 计算机设：涨停 5 家，领涨 电科网安（3 连板）。",
    "   相关个股：电科网安（3 连板）、中国长城（2 连板）、证通电子（首板）、盛视科技（首板）、中科曙光（首板）。",
    "",
    "名单里的题材：",
    "- 国产算力：3 只里涨停 2 只：中国长城（2 连板）、证通电子（首板）。",
    "",
    "连板：3 连板 电科网安；2 连板 中国长城。",
    "",
    "涨停原因暂时拿不到，这次是按行业分的，没有动名单。只描述行情，不是买卖建议。",
  ].join("\n"));

  minutes(1); await service.tick();
  minutes(1); await service.tick();
  assert.equal(snap.asked, 1, "not looked at again within three minutes");
  snap.stocks = QUIET;
  minutes(1);
  const second = await service.tick();
  assert.equal(snap.asked, 2);
  assert.deepEqual([second.live.at, second.live.headline], ["2026-12-08T02:03:00.000Z", "按行业看，没有够门槛的行业"]);
  assert.ok(second.live.text.includes("现在按行业看，没有够门槛的行业。涨停最多的行业是 通用设备：4 家，领涨 昆船智能（首板）。"), second.live.text);

  assert.deepEqual(state.calls, [], "the pool is never asked for by date for a look");
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1, "only Monday's review is in the file");
  assert.deepEqual(themes.list(), SEED);
  assert.deepEqual(state.logs, []);
});

test("in a session a bound line gets its theme from the lines service at once, and later looks find it listed", async (t) => {
  const { service, minutes, themes, state } = await session(t, { stocks: tagged([...QUIET, ...NEW_LINE], "IT服务Ⅱ", ["量子科技"]), bind: [["量子科技", "l1"]] });
  const first = await service.tick();
  assert.equal(first.live.basis, "reason");
  assert.deepEqual(first.live.lines.map((l) => [l.name, l.outcome, l.themeId]), [["量子科技", "added", "line-l1"]]);
  assert.equal(first.live.headline, "主线：量子科技（龙头 神州信息 3 板，涨停 3 家）；加了 1 个题材：量子科技");
  assert.deepEqual(state.logs, ["盘中 10:00：加了题材 量子科技"]);
  minutes(3);
  const later = await service.tick();
  assert.deepEqual(later.live.lines.map((l) => [l.outcome, l.themeId]), [["listed", "line-l1"]]);
  assert.equal(later.live.headline, "主线：量子科技（龙头 神州信息 3 板，涨停 3 家）");
  assert.equal(themes.list().length, 2);
  assert.equal(state.logs.length, 1, "the log does not repeat");
  assert.deepEqual(themes.list()[0], SEED[0]);
  assert.deepEqual(state.closed, [], "a look during the session does not close the day");
});

test("the same pool read twice is one look", async (t) => {
  const { service, snap, minutes, themes } = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  assert.deepEqual((await service.tick()).live.lines.map((l) => [l.industry, l.outcome]), [["IT服务Ⅱ", "none"]]);
  // Asked by hand a minute later, while the page's service still holds the 10:00 pool: not a second look.
  snap.heldAt = tuesday("10:00"); minutes(1);
  const same = await service.run();
  assert.equal(snap.asked, 2);
  assert.equal(same.live.at, "2026-12-08T02:00:00.000Z");
  // The timer waits its three minutes from that ask too.
  snap.heldAt = null; minutes(2);
  assert.equal((await service.tick()).live.at, "2026-12-08T02:00:00.000Z");
  assert.equal(snap.asked, 2);
  minutes(1);
  assert.equal((await service.tick()).live.at, "2026-12-08T02:04:00.000Z");
  assert.deepEqual(themes.list(), SEED);
});

test("work asked for while other work is running waits its turn and is not skipped", async (t) => {
  // A look is in flight (the page's service answers slowly) when the day's review is asked for by hand.
  let release, looks = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const strongest = { snapshot: async () => {
    looks += 1;
    await gate;
    return { date: TUESDAY, sourceDate: TUESDAY, state: "ok", receivedAt: new Date(tuesday("15:06")).toISOString(), total: 4, truncated: false, groups: rankIndustries(QUIET), message: null };
  } };
  const slow = await setup(t, { clock: tuesday("15:06"), strongest, pool: poolOf(TUESDAY, QUIET) });
  slow.store.appendLine("reviews.jsonl", { v: 1, date: MONDAY, headline: "没有新主线", text: "2026-12-07 收盘复盘" });
  const looking = slow.service.tick(); // starts the look, which waits at the gate
  await new Promise((resolve) => setImmediate(resolve));
  const asked = slow.service.run();    // the review must still be made, after the look
  release();
  const [, done] = await Promise.all([looking, asked]);
  assert.deepEqual(slow.state.calls, ["20261208"], "the review asked for the day's pool");
  assert.deepEqual([done.review.date, done.live], [TUESDAY, null]);
  assert.equal(looks, 1);
});

test("shut for lunch what is shown stays; after the close one more look is taken, and the day's review then takes its place", async (t) => {
  const { service, snap, state, minutes, themes } = await session(t, { clock: tuesday("11:29"), stocks: QUIET });
  await service.tick();
  assert.equal(snap.asked, 1);
  state.clock = tuesday("12:00");
  const lunch = await service.tick();
  assert.equal(snap.asked, 1, "no look while the market is shut for lunch");
  assert.equal(lunch.live.at, "2026-12-08T03:29:00.000Z");

  state.clock = tuesday("13:00");
  await service.tick();
  assert.equal(snap.asked, 2);

  // After the close: the source is down for the first try, then answers; after that no more looks.
  state.clock = tuesday("15:01");
  snap.state = "unavailable";
  assert.equal((await service.tick()).live.at, "2026-12-08T05:00:00.000Z", "a look that could not be made leaves the last one shown");
  assert.equal(snap.asked, 3);
  snap.state = "ok"; snap.stocks = [...QUIET, ...NEW_LINE]; minutes(3);
  const closed = await service.tick();
  assert.equal(snap.asked, 4);
  assert.deepEqual([closed.live.at, closed.live.lines.map((l) => l.outcome)], ["2026-12-08T07:04:00.000Z", ["none"]]);
  // A look at the closed market says so.
  assert.deepEqual([lunch.live.closed, closed.live.closed, closed.live.headline], [false, true, "按行业看：IT服务Ⅱ"]);
  assert.deepEqual(closed.live.text.split("\n").filter((line) => /收盘|行业看|^1\./.test(line)), [
    "2026-12-08 收盘（15:04）",
    "当天按行业看，够门槛的（涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    "1. IT服务Ⅱ：涨停 3 家，领涨 神州信息（3 连板）。",
  ]);
  minutes(3); await service.tick();
  minutes(30); await service.tick();
  assert.equal(snap.asked, 4, "the closed market is looked at once");
  assert.deepEqual(themes.list(), SEED);

  // The day's review is made (by hand here): it is what shows from then on.
  state.pool = poolOf(TUESDAY, [...QUIET, ...NEW_LINE]);
  const done = await service.run();
  assert.deepEqual([done.live, done.review.date, done.review.headline], [null, TUESDAY, "按行业看：IT服务Ⅱ"]);
  assert.equal(snap.asked, 4);
  assert.deepEqual(themes.list(), SEED);
});

test("after the close a pool that keeps failing is asked for six times at most", async (t) => {
  const { service, snap, minutes } = await session(t, { clock: tuesday("15:01"), stocks: QUIET });
  snap.state = "stale";
  for (let i = 0; i < 10; i++) { await service.tick(); minutes(3); }
  assert.equal(snap.asked, 6);
  assert.equal((await service.status()).live, null);
});

test("a theme the session added is found again by the day's review, not added twice", async (t) => {
  const stocks = tagged([...QUIET, ...NEW_LINE], "IT服务Ⅱ", ["量子科技"]);
  const { service, state, themes } = await session(t, { stocks, bind: [["量子科技", "l1"]] });
  await service.tick();
  assert.equal(themes.list().length, 2);
  // 20:30 in Beijing, the hour of the review.
  state.clock = Date.parse("2026-12-08T12:30:00Z");
  state.pool = poolOf(TUESDAY, stocks);
  const { review, live } = await service.tick();
  assert.equal(live, null);
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome, l.themeId]), [["量子科技", "listed", "line-l1"]]);
  assert.equal(themes.list().length, 2);
  assert.deepEqual(state.closed.map((c) => c.date), [TUESDAY]);
});

test("no look before the opening auction, on a closed day, of another day's pool, or without the page's service", async (t) => {
  const early = await session(t, { clock: tuesday("09:00") });
  assert.equal((await early.service.tick()).live, null);
  // Nor in the opening auction or the minutes before 09:30: nothing has traded yet.
  for (const hhmm of ["09:16", "09:24", "09:27"]) {
    early.state.clock = tuesday(hhmm);
    assert.equal((await early.service.tick()).live, null, hhmm);
    assert.equal((await early.service.run()).live, null, `${hhmm} by hand`);
  }
  assert.equal(early.snap.asked, 0);
  early.state.clock = tuesday("09:30");
  early.snap.stocks = [];
  const opened = await early.service.tick();
  assert.equal(early.snap.asked, 1);
  assert.deepEqual([opened.live.headline, opened.live.text.split("\n")[2]], ["还没有涨停的", "现在还没有涨停的。"]);

  const weekend = await session(t, { clock: Date.parse("2026-12-12T10:00:00+08:00") });
  weekend.store.appendLine("reviews.jsonl", { v: 1, date: "2026-12-11", headline: "没有新主线", text: "x" });
  await weekend.service.tick();
  assert.equal(weekend.snap.asked, 0);

  // The page's service still holds yesterday's pool: not shown as today's.
  const stale = await session(t);
  stale.snap.date = MONDAY;
  assert.equal((await stale.service.tick()).live, null);
  assert.equal(stale.snap.asked, 1);

  // Asked for today, but the source is still on yesterday (it has not begun the new day): whatever it
  // answers is not looked at, however often; a source that gives no day of its own is taken at its word.
  const behind = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  behind.snap.sourceDate = MONDAY;
  for (let i = 0; i < 3; i++) { assert.equal((await behind.service.tick()).live, null); behind.minutes(3); }
  assert.deepEqual(behind.themes.list(), SEED);
  behind.snap.sourceDate = null;
  assert.deepEqual((await behind.service.tick()).live.lines.map((l) => l.outcome), ["none"]);

  const without = await session(t, { strongest: null });
  assert.equal((await without.service.tick()).live, null);
  assert.equal((await without.service.run()).live, null);

  const off = await session(t, { time: null });
  assert.equal((await off.service.tick()).live, null);
  assert.equal(off.snap.asked, 0, "switched off, the timer does not look either");
});

test("asked by hand during the session it looks at once, a minute apart at most", async (t) => {
  const { service, snap, minutes } = await session(t, { stocks: QUIET });
  await service.tick();
  minutes(1);
  const again = await service.run();
  assert.equal(snap.asked, 2, "by hand it does not wait out the three minutes");
  assert.equal(again.live.at, "2026-12-08T02:01:00.000Z");
  await service.run();
  assert.equal(snap.asked, 2, "but it waits a minute");
});

test("a look that fails leaves the last one, and never fails the timer", async (t) => {
  const { service, snap, minutes, themes } = await session(t, { stocks: QUIET });
  const shown = (await service.tick()).live.at;
  minutes(3);
  themes.list = () => { throw new Error("unreadable"); };
  assert.equal((await service.tick()).live.at, shown);
  assert.equal(snap.asked, 2);
});

test("bad options are refused when the service is built", () => {
  const base = { store: {}, themes: {}, lines: { look: async () => ({}), closeDay: async () => {} } };
  assert.doesNotThrow(() => createDailyReviewService(base));
  for (const bad of [{ time: { hour: 24, minute: 0 } }, { time: "07:30" }, { retryMs: -1 }, { maxAttempts: 0 }, { tickMs: 0 }, { timeZone: "Mars/Olympus" },
    { lines: undefined }, { lines: null }, { lines: { look: async () => ({}) } }])
    assert.throws(() => createDailyReviewService({ ...base, ...bad }), RangeError, JSON.stringify(bad));
});

test("the pool parser reports the day the pool is for", () => {
  const pool = (qdate) => parseLimitUpPool({ data: { tc: 1, ...(qdate === undefined ? {} : { qdate }), pool: [{ c: "000555", m: 0, lbc: 1, hybk: "IT服务" }] } });
  assert.equal(pool(20261207).quoteDate, "2026-12-07");
  assert.equal(pool("20261207").quoteDate, "2026-12-07");
  for (const bad of [undefined, null, 20261340, "2026-12-07", 2026127, 20261207.5, {}]) assert.equal(pool(bad).quoteDate, null, String(bad));
  assert.deepEqual(rankIndustries(pool(20261207).stocks).map((group) => group.industry), ["IT服务"]);
});

test("a day's own review is read by its date, for the 复盘 tab", async (t) => {
  const { service } = await setup(t, { clock: MONDAY_DUE });
  await service.tick();
  const day = service.reviewOf(MONDAY);
  assert.deepEqual([day.date, day.review.date, day.live], [MONDAY, MONDAY, null]);
  assert.match(day.review.headline, /IT服务Ⅱ/);
  assert.deepEqual(service.reviewOf("2026-12-04"), { date: "2026-12-04", review: null, live: null });
  assert.throws(() => service.reviewOf("2026-02-30"), RangeError);
});

// The model answers after the day's review is saved: what it decided about a
// candidate is read from the lines ledger whenever the review is shown.
const CANDIDATE_POOL = () => poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["DeepSeek概念"]));
const BY_MODEL = { by: "model", run: "run-1", why: "收盘后起名" };
const newLine = (id, name) => ({ kind: "line.create", line: { id, name, catalyst: "", events: [], links: [], pending: false } });

test("a candidate the model names after the review was saved reads as named from then on, and the saved line is left as it was", async (t) => {
  const { service, lines, reviews } = await setup(t, { pool: CANDIDATE_POOL() });
  const made = (await service.tick()).review;
  assert.equal(made.headline, "没有主线；有新题材等模型认：DeepSeek概念");
  const saved = readFileSync(reviews, "utf8");
  await lines.decide([newLine("l1", "国产算力"), { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }], BY_MODEL);
  for (const review of [service.status().review, service.reviewOf(MONDAY).review]) {
    assert.deepEqual(review.lines.map((l) => [l.name, l.outcome, l.lineId, l.lineName]), [["DeepSeek概念", "named", "l1", "国产算力"]]);
    assert.equal(review.headline, "没有主线；模型认了线：国产算力，名单里没有它的题材");
    assert.match(review.text, /1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。模型认成了“国产算力”这条线，名单里没有它的题材。/);
    assert.doesNotMatch(review.text, /等模型起名/);
  }
  assert.equal(readFileSync(reviews, "utf8"), saved, "the file keeps the review as it was made");
});

test("named onto a line whose theme is on the list, the candidate reads as listed", async (t) => {
  const { service, lines } = await setup(t, { pool: CANDIDATE_POOL() });
  await lines.bootstrap(); // the list's 国产算力 gets its line
  assert.equal((await service.tick()).review.headline, "没有主线；有新题材等模型认：DeepSeek概念");
  await lines.decide([{ kind: "tag.bind", tag: "DeepSeek概念", lineId: lines.state().themes.get("compute").lineId }], BY_MODEL);
  const { review } = service.status();
  assert.deepEqual(review.lines.map((l) => [l.outcome, l.themeId, l.themeName]), [["listed", "compute", "国产算力"]]);
  assert.equal(review.headline, "没有主线；已在名单里：国产算力");
  assert.match(review.text, /1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。已在名单里（题材“国产算力”）。/);
});

test("a candidate whose tag the model finds too wide is said to be too wide", async (t) => {
  const { service, lines } = await setup(t, { pool: CANDIDATE_POOL() });
  await service.tick();
  await lines.decide([{ kind: "tag.generic", tag: "DeepSeek概念" }], BY_MODEL);
  const { review } = service.status();
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome]), [["DeepSeek概念", "generic"]]);
  assert.equal(review.headline, "没有主线；标签太泛，不成线：DeepSeek概念");
  assert.match(review.text, /1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。模型看过，“DeepSeek概念”这个标签太泛，不成线。/);
});

test("a candidate named between two looks of the session reads as named at once", async (t) => {
  const { service, lines } = await session(t, { stocks: tagged([...QUIET, ...NEW_LINE], "IT服务Ⅱ", ["DeepSeek概念"]) });
  assert.equal((await service.tick()).live.headline, "没有主线；有新题材等模型认：DeepSeek概念");
  await lines.decide([newLine("l1", "国产算力"), { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }], BY_MODEL);
  const { live } = service.status();
  assert.deepEqual(live.lines.map((l) => [l.outcome, l.lineName]), [["named", "国产算力"]]);
  assert.equal(live.headline, "没有主线；模型认了线：国产算力，名单里没有它的题材");
  assert.equal(service.reviewOf(TUESDAY).live.headline, "没有主线；模型认了线：国产算力，名单里没有它的题材");
});

test("a review saved before the stages, read again after the model named its candidate, says no stage it never had", async (t) => {
  const { store, build, lines } = await setup(t);
  const member = { symbol: "sz002268", name: "电科网安", streak: 3 };
  store.appendLine("reviews.jsonl", {
    v: 1, date: MONDAY, reviewedAt: "2026-12-07T12:30:00.000Z", total: 5, received: 5, truncated: false, topStreak: 3, basis: "reason", unlabelled: 0,
    headline: "有新主线等模型认：DeepSeek概念",
    lines: [{ key: "tag:deepseek概念", lineId: null, name: "DeepSeek概念", industry: "DeepSeek概念", tag: "DeepSeek概念", candidate: true, main: true,
      limitUpCount: 5, leader: member, members: [member], outcome: "candidate", themeId: null, themeName: null, reason: null }],
    strongest: [], themes: [], ladder: [], text: "2026-12-07 收盘复盘",
  });
  const service = build();
  await lines.decide([newLine("l1", "国产算力"), { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }], BY_MODEL);
  const { review } = service.status();
  assert.equal(review.headline, "模型认了线：国产算力，名单里没有它的题材");
  assert.match(review.text, /当天的线：\n1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。模型认成了“国产算力”这条线/);
});

test("when the candidates cannot be read again the review is shown as it was made", async (t) => {
  const { build, lines } = await setup(t, { pool: CANDIDATE_POOL() });
  const service = build({ lines: { ...lines, recheck: () => { throw new Error("名单读不出来"); } } });
  await service.tick();
  await lines.decide([newLine("l1", "国产算力"), { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }], BY_MODEL);
  assert.equal(service.status().review.headline, "没有主线；有新题材等模型认：DeepSeek概念");
  assert.equal(service.reviewOf(MONDAY).review.lines[0].outcome, "candidate");
});

test("a candidate whose naming the owner undid says so, not that it waits for the model", async (t) => {
  const { service, lines } = await setup(t, { pool: CANDIDATE_POOL() });
  await service.tick();
  await lines.decide([newLine("l1", "国产算力"), { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }], BY_MODEL);
  await lines.undo(lines.changes(MONDAY).find((c) => c.text === "标签“DeepSeek概念”归到“国产算力”").id);
  const { review } = service.status();
  assert.deepEqual(review.lines.map((l) => [l.name, l.outcome]), [["DeepSeek概念", "fixed"]]);
  assert.equal(review.headline, "没有主线；有标签你撤回过，没有归到线上：DeepSeek概念");
  assert.match(review.text, /1\. DeepSeek概念：涨停 5 家，领涨 电科网安（3 连板）。“DeepSeek概念”的归属你撤回过，agent 不能再改，所以没有归到线上。/);
  assert.doesNotMatch(review.text, /等模型/);
});

test("dueAt(date) is when that day's review is due on the timer's clock, null with the timer off", () => {
  const base = { store: {}, themes: {}, lines: { look: async () => ({}), closeDay: async () => {} } };
  const ny = createDailyReviewService({ ...base, timeZone: "America/New_York", time: { hour: 7, minute: 30 } });
  // 12-16's close settles at 15:05 Beijing; the next 07:30 in New York is 20:30 Beijing.
  assert.equal(new Date(ny.dueAt("2026-12-16")).toISOString(), "2026-12-16T12:30:00.000Z");
  assert.equal(createDailyReviewService({ ...base, time: null }).dueAt("2026-12-16"), null);
  assert.equal(ny.dueAt("2026/12/16"), null);
});

test("a look during the session keeps the lines service's hint of new words; the day's review does not", async (t) => {
  const { build, lines } = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  const service = build({ lines: { ...lines, look: async (input) => ({ ...(await lines.look(input)), newWords: [{ word: "JEPA", count: 2 }] }) } });
  const first = await service.tick();
  assert.deepEqual(first.live.newWords, [{ word: "JEPA", count: 2 }]);
  const plain = await build().tick();
  assert.equal(Object.hasOwn(plain.live, "newWords"), false);
});

test("a family of tags is said with the tags gathered into it", async (t) => {
  const stocks = MONDAY_STOCKS.map((s) => (s.industry === "计算机设" ? { ...s, reasons: [s.symbol === "sz002990" || s.symbol === "sh603019" ? "海南自贸区" : "海南自贸港"] } : s));
  const { service } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review } = await service.tick();
  const family = review.lines.find((l) => l.candidate);
  assert.equal(family.name, "海南自贸港");
  assert.deepEqual(family.tags, ["海南自贸港", "海南自贸区"]);
  assert.match(review.text, /1\. 海南自贸港 · 海南自贸区：涨停 5 家/);
  assert.match(review.text, /按涨停原因“海南自贸港”“海南自贸区”聚的/);
  // A line of one tag carries none.
  const { review: plain } = await (await setup(t, { pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["DeepSeek概念"])) })).service.tick();
  assert.equal("tags" in plain.lines[0], false);
});

// 2026-12-18: two owner's themes on one line are left as they are; the review says they can be one.
test("a line with two of the owner's themes says in its sentence that they can be folded into one", async (t) => {
  const seed = [SEED[0], theme("lease", "算力租赁·华为算力", [["sz002268", "电科网安"]])];
  const { service, lines, themes } = await setup(t, { seed, pool: poolOf(MONDAY, tagged(MONDAY_STOCKS, "计算机设", ["量子科技"])) });
  await lines.bootstrap();
  const s = lines.state();
  const into = s.themes.get("compute").lineId;
  await lines.decide([{ kind: "tag.bind", tag: "量子科技", lineId: into }, { kind: "line.merge", from: s.themes.get("lease").lineId, into }], { by: "owner", run: null, why: "" });
  const { review } = await service.tick();
  assert.deepEqual(themes.list().map((x) => x.id), ["compute", "lease"]);
  const line = review.lines.find((l) => l.lineId === into);
  assert.deepEqual(line.together, ["国产算力", "算力租赁·华为算力"]);
  assert.ok(review.text.includes("已在名单里（题材“国产算力”）。“国产算力”和“算力租赁·华为算力”挂在同一条线上，可以并成一份。"), review.text);
  // Every day, whether the line limits up or not: in the list of themes, each says which it shares its line with.
  assert.deepEqual(review.themes.map((x) => [x.id, x.sameLine ?? null]), [["compute", ["算力租赁·华为算力"]], ["lease", ["国产算力"]]]);
  assert.match(review.text, /- 算力租赁·华为算力：1 只里涨停 1 只：电科网安（3 连板）。和“国产算力”挂在同一条线上，可以并成一份。/);
});

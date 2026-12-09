import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyReviewService, isMainLine, parseReviewTime, REVIEW_RULES } from "../daily-review-service.mjs";
import { parseLimitUpPool } from "../limit-up-provider.mjs";
import { rankIndustries } from "../strongest-service.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

// 2026-12-07 is a Monday. Its close (15:00 Beijing) settles at 07:05Z, which
// is 02:05 in New York; 07:30 there is 12:30Z.
const MONDAY = "2026-12-07";
const at = (iso) => Date.parse(iso);
const MONDAY_DUE = at("2026-12-07T12:30:00Z");

const stock = (symbol, name, streak, industry, firstSealTime = 93000) =>
  ({ symbol, name, changePercent: 10, streak, brokenCount: 0, firstSealTime, industry });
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

async function setup(t, { seed = SEED, pool = poolOf(MONDAY, MONDAY_STOCKS), clock = MONDAY_DUE, store: wrapStore, ...options } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "review-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "workbench");
  const store = createStore({ dir });
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  const state = { clock, pool, calls: [], logs: [] };
  const build = (more = {}) => createDailyReviewService({
    store: wrapStore ? wrapStore(store) : store,
    themes,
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
  return { dir, store, themes, state, build, service: build(), reviews: join(dir, "reviews.jsonl") };
}

test("an industry is a main line with five limit-ups, or with three led by a three-day streak; the unlabelled group never is", () => {
  const group = (industry, count, streak) => ({ industry, limitUpCount: count, leader: { streak } });
  assert.deepEqual(REVIEW_RULES, { minLimitUps: 5, ladderLimitUps: 3, ladderStreak: 3, maxNewPerDay: 2 });
  for (const [count, streak, expected] of [[5, 1, true], [4, 1, false], [4, 2, false], [3, 3, true], [3, 2, false], [2, 9, false], [9, 1, true]])
    assert.equal(isMainLine(group("通用设备", count, streak)), expected, `${count} 家，领涨 ${streak} 板`);
  assert.equal(isMainLine(group("其他", 30, 5)), false);
  assert.equal(isMainLine(group("通用设备", 4, 1), { ...REVIEW_RULES, minLimitUps: 4 }), true);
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
  assert.deepEqual(state.logs, ["收盘复盘 2026-12-07：加了 1 个题材：IT服务Ⅱ"]);

  state.clock += 3_600_000;
  await service.tick();
  await service.run();
  assert.deepEqual(state.calls, ["20261207"], "a reviewed day is not asked for again");
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);

  // A new service on the same files: what a restart of the workbench sees.
  const restarted = build();
  assert.equal((await restarted.tick()).review.date, MONDAY);
  assert.deepEqual(state.calls, ["20261207"]);
  assert.equal(themes.list().length, 2);
});

test("the review says the day's lines in plain words, adds only the line the list lacks, and leaves the other themes as they were", async (t) => {
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, MONDAY_STOCKS, { total: 14, received: 14 }) });
  const { review } = await service.tick();
  assert.equal(review.headline, "加了 1 个题材：IT服务Ⅱ");
  assert.equal(review.text, [
    "2026-12-07 收盘复盘",
    "",
    "涨停 14 家，最高 3 连板（神州信息、电科网安）。",
    "",
    "当天的主线（一个行业涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    '1. 计算机设：涨停 5 家，领涨 电科网安（3 连板）。已在名单里：题材"国产算力"里有 中国长城、证通电子。',
    "   相关个股：电科网安（3 连板）、中国长城（2 连板）、证通电子（首板）、盛视科技（首板）、中科曙光（首板）。",
    '2. IT服务Ⅱ：涨停 3 家，领涨 神州信息（3 连板）。名单里没有，已加成题材"IT服务Ⅱ"。',
    "   相关个股：神州信息（3 连板）、岩山科技（首板）、竞业达（首板）。",
    "",
    "名单里的题材：",
    "- 国产算力：3 只里涨停 2 只：中国长城（2 连板）、证通电子（首板）。",
    "",
    "连板：3 连板 神州信息、电科网安；2 连板 中国长城。",
    "",
    "这段复盘只看了涨停池：分组是行情源给的行业，不是概念题材；消息面没有查，催化要另外核对。只描述行情，不是买卖建议。",
  ].join("\n"));
  assert.deepEqual(review.lines.map((line) => [line.industry, line.outcome, line.themeId]),
    [["计算机设", "listed", "compute"], ["IT服务Ⅱ", "added", "auto-20261207-03"]]);
  assert.deepEqual(review.strongest.map((group) => [group.industry, group.limitUpCount]), [["计算机设", 5], ["通用设备", 4], ["IT服务Ⅱ", 3]]);

  const [kept, added] = themes.list();
  assert.deepEqual(kept, SEED[0], "the theme that was there is untouched");
  assert.deepEqual(added, {
    id: "auto-20261207-03",
    name: "IT服务Ⅱ",
    description: "2026-12-07 收盘后自动加的：这个行业当天涨停 3 家，领涨 神州信息（3 连板）。",
    index: null,
    cores: [{ symbol: "sz000555", name: "神州信息", role: "龙头" }],
    followers: [{ symbol: "sz002195", name: "岩山科技", role: "同题材观察" }, { symbol: "sz003005", name: "竞业达", role: "同题材观察" }],
    universeNote: "名单是当天涨停池里这个行业的股票；行业分组是行情源给的，不是人工定的题材。",
    sources: [{ label: "东方财富涨停池（2026-12-07）", url: "https://quote.eastmoney.com/ztb/detail" }],
  });
});

test("a day without a main line says so, with the strongest industry and the bar it missed", async (t) => {
  const stocks = [...MONDAY_STOCKS.filter((s) => s.industry === "通用设备"), stock("sh600001", "无行业", 2, "其他"),
    ...Array.from({ length: 6 }, (_, i) => stock(`sh60010${i}`, `杂${i}`, 1, "其他"))];
  const { service, themes, dir } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review, pending } = await service.tick();
  assert.equal(pending, null);
  assert.equal(review.headline, "没有新主线");
  assert.deepEqual(review.lines, []);
  assert.ok(review.text.includes("当天没有新主线。涨停最多的行业是 通用设备：4 家，领涨 昆船智能（首板）。算主线的线是：一个行业涨停满 5 家，或满 3 家且领涨股至少 3 连板。"), review.text);
  assert.ok(review.text.includes("- 国产算力：3 只里没有涨停的。"));
  assert.ok(review.text.includes("涨停 11 家，最高 2 连板（无行业）。"));
  assert.deepEqual(themes.list(), SEED);
  assert.equal(existsSync(join(dir, "themes.json")), false, "the theme list is not written when nothing is added");
});

test("a line already in the list is not added again: by its name, by its leader, or by two shared stocks", async (t) => {
  const line = (industry, codes) => codes.map((code, i) => stock(code, `名${code.slice(-3)}`, i === 0 ? 3 : 1, industry, 93000 + i));
  const stocks = [
    ...line("一般零售", ["sz000417", "sh600280", "sh603708"]),               // a theme has this name
    ...line("白色家电", ["sz000521", "sh600983", "sz002035"]),               // its leader is in a theme
    ...line("装修建材", ["sh603038", "sz002718", "sz002798", "sz002791"]),   // two of its stocks are in a theme
    ...line("造纸", ["sh600356", "sh600235", "sh600966"]),                   // one stock that is not the leader: not held
  ];
  const seed = [
    theme("retail", "一般零售", [["sz000001", "别的"]]),
    theme("appliance", "家电", [["sz000521", "长虹美菱"]]),
    theme("build", "建材", [["sz000002", "别的二"]], [["sz002718", "友邦吊顶"], ["sz002798", "帝欧家居"]]),
    theme("paper", "纸", [["sz000003", "别的三"]], [["sh600235", "民丰特纸"]]),
  ];
  const { service, themes } = await setup(t, { seed, pool: poolOf(MONDAY, stocks) });
  const { review } = await service.tick();
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome, l.themeId, l.shared ?? null]), [
    ["装修建材", "listed", "build", ["名718", "名798"]],
    ["一般零售", "listed", "retail", []],
    ["白色家电", "listed", "appliance", ["名521"]],
    ["造纸", "added", "auto-20261207-04", null],
  ]);
  assert.ok(review.text.includes('已在名单里（题材"一般零售"）。'));
  assert.ok(review.text.includes('已在名单里：题材"家电"里有 名521。'));
  assert.deepEqual(themes.list().slice(0, 4), seed);
  assert.equal(themes.list().length, 5);
});

test("when every line is already listed the headline says there is no new one", async (t) => {
  const stocks = MONDAY_STOCKS.filter((s) => s.industry === "计算机设");
  const { service } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  assert.equal((await service.tick()).review.headline, "没有新主线，主线已在名单里：国产算力");
});

test("a full list: nothing is removed or trimmed, the reason is the list's own, and no later line is tried", async (t) => {
  const seed = Array.from({ length: 16 }, (_, i) => theme(`t${i}`, `题材${i}`, [[`sz0020${String(i).padStart(2, "0")}`, `龙${i}`]]));
  const stocks = [
    ...["sz000555", "sz002195", "sz003005"].map((code, i) => stock(code, `甲${i}`, 3 - i, "IT服务Ⅱ", 93000 + i)),
    ...["sz000417", "sh600280", "sh603708"].map((code, i) => stock(code, `乙${i}`, i === 0 ? 3 : 1, "一般零售", 94000 + i)),
  ];
  const { service, themes, dir } = await setup(t, { seed, pool: poolOf(MONDAY, stocks) });
  const { review, pending } = await service.tick();
  assert.equal(pending, null, "the day is reviewed even though nothing could be added");
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome, l.reason ?? null]), [
    ["IT服务Ⅱ", "refused", "题材最多 16 个，先删掉一个再加。"],
    ["一般零售", "held", null],
  ]);
  assert.equal(review.headline, "有新主线没加进去：IT服务Ⅱ、一般零售");
  assert.ok(review.text.includes("名单里没有，但没加进去：题材最多 16 个，先删掉一个再加。"));
  assert.ok(review.text.includes("名单里没有；前面已经放不下，这个没有再试。"));
  assert.deepEqual(themes.list(), seed);
  assert.equal(existsSync(join(dir, "themes.json")), false);
});

test("too many daily-bar series: the line is left out whole, and a smaller line after it is not squeezed in", async (t) => {
  // 9 × 13 + 10 = 127 series; the first new line needs 6 more, the second only 1.
  const seed = [...Array.from({ length: 9 }, (_, i) => theme(`big${i}`, `大${i}`, [filler(1, i * 20)[0]], filler(12, i * 20 + 1))),
    theme("mid", "中", [filler(1, 300)[0]], filler(9, 301))];
  const stocks = [
    ...filler(6, 400).map(([code, name], i) => stock(code, name, 1, "通用设备", 93000 + i)),
    stock("sz000555", "神州信息", 4, "IT服务Ⅱ", 92500), stock("sz000158", "不占位一", 1, "IT服务Ⅱ", 93500), stock("sz000066", "不占位二", 1, "IT服务Ⅱ", 94000),
  ];
  let tried = 0;
  const { service, themes } = await setup(t, { seed, pool: poolOf(MONDAY, stocks) });
  const upsert = themes.upsert.bind(themes);
  themes.upsert = (input) => (tried++, upsert(input));
  const { review } = await service.tick();
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome]), [["通用设备", "refused"], ["IT服务Ⅱ", "held"]]);
  assert.match(review.lines[0].reason, /最多 128 只股票和板块指数.*会有 133 个/);
  assert.deepEqual(themes.list(), seed);
  assert.equal(tried, 0, "the list is asked whether there is room before anything is saved");
});

test("a stock the list already has takes no room: a line that fits only because of it is added", async (t) => {
  // 4 × 13 + 9 = 61 series; the line brings 2 new stocks and one the list has: 63.
  const seed = [...Array.from({ length: 4 }, (_, i) => theme(`big${i}`, `大${i}`, [filler(1, i * 20)[0]], filler(12, i * 20 + 1))),
    theme("mid", "中", [filler(1, 100)[0]], filler(8, 101))];
  const line = [["sz000555", "神州信息"], ["sz002195", "岩山科技"], filler(1, 105)[0], ["sz003005", "竞业达"]]
    .map(([code, name], i) => stock(code, name, i === 0 ? 3 : 1, "IT服务Ⅱ", 93000 + i));
  const { service, themes } = await setup(t, { seed, pool: poolOf(MONDAY, line) });
  assert.deepEqual((await service.tick()).review.lines.map((l) => l.outcome), ["added"]);
  assert.equal(themes.list().length, 6);
});

test("at most two themes are added a day, strongest first", async (t) => {
  const stocks = ["甲", "乙", "丙"].flatMap((industry, g) =>
    filler(5 + (2 - g), g * 20).map(([code, name], i) => stock(code, name, 1, industry, 93000 + i)));
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review } = await service.tick();
  assert.deepEqual(review.lines.map((l) => [l.industry, l.limitUpCount, l.outcome]), [["甲", 7, "added"], ["乙", 6, "added"], ["丙", 5, "capped"]]);
  assert.equal(review.headline, "加了 2 个题材：甲、乙");
  assert.ok(review.text.includes("名单里没有；一天最多自动加 2 个，这个没加。"));
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "auto-20261207-01", "auto-20261207-02"]);
});

test("a theme takes the leader and at most twelve more, and only codes the board can chart", async (t) => {
  const many = filler(15, 300).map(([code, name], i) => stock(code, name, i === 0 ? 2 : 1, "通用设备", 93000 + i));
  const stocks = [
    ...many,
    stock("sh689009", "存托凭证", 5, "摩托车", 92500), stock("sh689010", "存托凭证二", 1, "摩托车", 93000), stock("sh689011", "存托凭证三", 1, "摩托车", 93100),
    stock("sh689012", "存托凭证四", 4, "造纸", 92500), stock("sh600356", "恒丰纸业", 1, "造纸", 93000), stock("sh600235", "民丰特纸", 1, "造纸", 93100),
  ];
  const { service, themes } = await setup(t, { pool: poolOf(MONDAY, stocks) });
  const { review } = await service.tick();
  const added = themes.list().find((item) => item.id === "auto-20261207-01");
  assert.deepEqual(added.cores.map((m) => m.symbol), [many[0].symbol]);
  assert.deepEqual(added.followers.map((m) => m.symbol), many.slice(1, 13).map((s) => s.symbol));
  // A line with nothing to chart is left out with its reason, but the list is
  // not full: the line after it is still added, led by its first chartable stock.
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome, l.reason ?? null]), [
    ["通用设备", "added", null],
    ["摩托车", "refused", "这个行业涨停的股票，工作台都画不了日线。"],
    ["造纸", "added", null],
  ]);
  assert.ok(review.text.includes("名单里没有，但没加进去：这个行业涨停的股票，工作台都画不了日线。"));
  const paper = themes.list().find((item) => item.id === "auto-20261207-03");
  assert.deepEqual([paper.cores.map((m) => m.name), paper.followers.map((m) => m.name)], [["恒丰纸业"], ["民丰特纸"]]);
  assert.equal(paper.description, "2026-12-07 收盘后自动加的：这个行业当天涨停 3 家，领涨 存托凭证四（4 连板）。");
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
  assert.deepEqual(await pending("2027-01-04T12:30:00Z"), { date: null, dueAt: null, message: "交易日历缺失，不知道该复盘哪一天。", retrying: false });
  assert.equal((await pending("2026-12-31T12:30:00Z")).date, "2026-12-31");
  assert.equal((await pending("2027-01-01T03:00:00Z")).date, "2026-12-31", "the last covered day can still be reviewed");
});

test("a day missed while the service was down is reviewed when it comes back, under its own date", async (t) => {
  // Saturday morning in New York: Friday was never reviewed.
  const { service, state } = await setup(t, { clock: at("2026-12-05T15:00:00Z"), pool: poolOf("2026-12-04", MONDAY_STOCKS) });
  const { review } = await service.tick();
  assert.deepEqual(state.calls, ["20261204"]);
  assert.equal(review.date, "2026-12-04");
  assert.ok(review.text.startsWith("2026-12-04 收盘复盘"));
  assert.equal(review.lines.find((line) => line.outcome === "added").themeId, "auto-20261204-03");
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
  const { service, state } = await setup(t, { clock: at("2027-01-04T12:30:00Z") });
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

test("a review cut off after adding its theme finds the theme again instead of adding a second", async (t) => {
  let failing = true;
  const { service, state, themes } = await setup(t, {
    store: (store) => ({ ...store, appendLine: (...args) => { if (failing) throw new Error("disk full"); return store.appendLine(...args); } }),
  });
  const cut = await service.tick();
  assert.equal(cut.pending.message, "复盘没存上。");
  assert.equal(cut.review, null);
  assert.equal(themes.list().length, 2, "the theme was added before the review failed to save");
  failing = false;
  state.clock += 10 * 60_000;
  const { review } = await service.tick();
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "auto-20261207-03"]);
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome]), [["计算机设", "listed"], ["IT服务Ⅱ", "added"]]);
  assert.deepEqual(review.themes.map((item) => item.id), ["compute"], "the theme the review added is not listed among the old ones");
});

test("a theme list that cannot be read, or a theme that cannot be saved, fails the review with its reason", async (t) => {
  const broken = await setup(t);
  broken.store.writeJson("themes.json", { v: 2 });
  assert.equal((await broken.service.tick()).pending.message, "题材名单读不出来，复盘没有做。");

  const unsaved = await setup(t);
  unsaved.themes.upsert = async () => { throw new Error("EACCES"); };
  assert.equal((await unsaved.service.tick()).pending.message, "题材没存上，复盘没有做完。");
  assert.equal(existsSync(unsaved.reviews), false);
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

test("two workbenches reviewing side by side leave one line and one theme", async (t) => {
  const { service: first, build, state, themes, reviews } = await setup(t);
  // The second one's pool answers only after the first has finished its whole review.
  const second = build({ fetchPoolImpl: async (ymd) => { state.calls.push(ymd); await first.tick(); return state.pool; } });
  const seen = await second.tick();
  assert.deepEqual(state.calls, ["20261207", "20261207"]);
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(themes.list().map((item) => item.id), ["compute", "auto-20261207-03"]);
  assert.deepEqual([seen.review.date, seen.pending], [MONDAY, null]);
});

test("a theme is never saved under an id the list already has", async (t) => {
  // An id of the shape the review uses, taken by a theme that is not this day's line.
  const squatter = theme("auto-20261207-03", "别人的题材", [["sz000001", "平安银行"]]);
  const { service, themes } = await setup(t, { seed: [...SEED, squatter] });
  const { review } = await service.tick();
  assert.deepEqual(themes.list().map((item) => [item.id, item.name]),
    [["compute", "国产算力"], ["auto-20261207-03", "别人的题材"], ["auto-20261207-03-2", "IT服务Ⅱ"]]);
  assert.deepEqual(themes.list()[1], squatter);
  assert.deepEqual(review.lines.at(-1).themeId, "auto-20261207-03-2");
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
// behind the page's 今天最强的: `snap.stocks` is the pool it would show now.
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
  assert.deepEqual([first.live.live, first.live.date, first.live.at, first.live.headline], [true, TUESDAY, "2026-12-08T02:00:00.000Z", "没有新主线，主线已在名单里：国产算力"]);
  assert.equal(first.live.reviewedAt, undefined);
  assert.equal(first.live.text, [
    "2026-12-08 盘中（10:00）",
    "",
    "涨停 9 家，最高 3 连板（电科网安）。",
    "",
    "现在的主线（一个行业涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    '1. 计算机设：涨停 5 家，领涨 电科网安（3 连板）。已在名单里：题材"国产算力"里有 中国长城、证通电子。',
    "   相关个股：电科网安（3 连板）、中国长城（2 连板）、证通电子（首板）、盛视科技（首板）、中科曙光（首板）。",
    "",
    "名单里的题材：",
    "- 国产算力：3 只里涨停 2 只：中国长城（2 连板）、证通电子（首板）。",
    "",
    "连板：3 连板 电科网安；2 连板 中国长城。",
    "",
    "这段复盘只看了涨停池：分组是行情源给的行业，不是概念题材；消息面没有查，催化要另外核对。只描述行情，不是买卖建议。",
  ].join("\n"));

  minutes(1); await service.tick();
  minutes(1); await service.tick();
  assert.equal(snap.asked, 1, "not looked at again within three minutes");
  snap.stocks = QUIET;
  minutes(1);
  const second = await service.tick();
  assert.equal(snap.asked, 2);
  assert.deepEqual([second.live.at, second.live.headline], ["2026-12-08T02:03:00.000Z", "没有新主线"]);
  assert.ok(second.live.text.includes("现在没有新主线。涨停最多的行业是 通用设备：4 家，领涨 昆船智能（首板）。"), second.live.text);

  assert.deepEqual(state.calls, [], "the pool is never asked for by date for a look");
  assert.equal(readFileSync(reviews, "utf8").trim().split("\n").length, 1, "only Monday's review is in the file");
  assert.deepEqual(themes.list(), SEED);
  assert.deepEqual(state.logs, []);
});

test("in a session a new line is added only at its second look in a row; one that flashes past takes no room", async (t) => {
  const { service, snap, minutes, themes, state } = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  const first = await service.tick();
  assert.deepEqual(first.live.lines.map((l) => [l.industry, l.outcome]), [["IT服务Ⅱ", "waiting"]]);
  assert.equal(first.live.headline, "有新主线：IT服务Ⅱ，下一次检查还够线就加");
  assert.ok(first.live.text.includes("名单里没有；下一次检查还够线就加。"));
  assert.deepEqual(themes.list(), SEED);

  // Gone at the next look, back at the one after: it starts over.
  snap.stocks = QUIET; minutes(3);
  assert.deepEqual((await service.tick()).live.lines, []);
  snap.stocks = [...QUIET, ...NEW_LINE]; minutes(3);
  assert.deepEqual((await service.tick()).live.lines.map((l) => l.outcome), ["waiting"]);
  assert.deepEqual(themes.list(), SEED);

  // Still there three minutes later: now it is added, marked as added during the session.
  minutes(3);
  const added = await service.tick();
  assert.deepEqual(added.live.lines.map((l) => [l.industry, l.outcome, l.themeId]), [["IT服务Ⅱ", "added", "auto-20261208-02"]]);
  assert.equal(added.live.headline, "加了 1 个题材：IT服务Ⅱ");
  const theme = themes.list().at(-1);
  assert.deepEqual([theme.id, theme.name, theme.cores.map((m) => m.name), theme.followers.map((m) => m.name)],
    ["auto-20261208-02", "IT服务Ⅱ", ["神州信息"], ["岩山科技", "竞业达"]]);
  assert.equal(theme.description, "2026-12-08 盘中自动加的：这个行业当时涨停 3 家，领涨 神州信息（3 连板）。");
  assert.deepEqual(state.logs, ["盘中 10:09：加了题材 IT服务Ⅱ"]);

  // Later looks find the theme the day already added; nothing is added twice, and the log does not repeat.
  minutes(3);
  const later = await service.tick();
  assert.deepEqual(later.live.lines.map((l) => [l.outcome, l.themeId]), [["added", "auto-20261208-02"]]);
  assert.equal(themes.list().length, 2);
  assert.equal(state.logs.length, 1);
  assert.deepEqual(themes.list()[0], SEED[0]);
});

test("the same pool read twice is one look, and what yesterday's last look found wanting confirms nothing today", async (t) => {
  const { service, snap, state, minutes, themes } = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  assert.deepEqual((await service.tick()).live.lines.map((l) => l.outcome), ["waiting"]);
  // Asked by hand a minute later, while the page's service still holds the 10:00 pool: not a second look.
  snap.heldAt = tuesday("10:00"); minutes(1);
  const same = await service.run();
  assert.equal(snap.asked, 2);
  assert.deepEqual([same.live.at, same.live.lines.map((l) => l.outcome)], ["2026-12-08T02:00:00.000Z", ["waiting"]]);
  assert.deepEqual(themes.list(), SEED);
  // The timer waits its three minutes from that ask too; then a pool read afresh, with the line still there, is the second look.
  snap.heldAt = null; minutes(2);
  assert.deepEqual((await service.tick()).live.lines.map((l) => l.outcome), ["waiting"]);
  assert.equal(snap.asked, 2);
  minutes(1);
  assert.deepEqual((await service.tick()).live.lines.map((l) => l.outcome), ["added"]);

  // A line first seen at Tuesday's close is still wanting at Wednesday's first look: the count starts again.
  const next = await session(t, { clock: tuesday("15:01"), stocks: [...QUIET, ...NEW_LINE], pool: new Error("down") });
  assert.deepEqual((await next.service.tick()).live.lines.map((l) => l.outcome), ["waiting"]);
  next.state.clock = Date.parse("2026-12-09T09:31:00+08:00");
  next.snap.date = next.snap.sourceDate = "2026-12-09";
  const wednesday = await next.service.tick();
  assert.deepEqual([wednesday.live.date, wednesday.live.lines.map((l) => l.outcome)], ["2026-12-09", ["waiting"]]);
  assert.deepEqual(next.themes.list(), SEED);
});

test("in a session a line the list cannot take is said so at once, and at most two themes are added in the day", async (t) => {
  // Sixteen themes already: the first look says there is no room, in the list's own words, and does not promise to add.
  const sixteen = Array.from({ length: 16 }, (_, i) => theme(`t${i}`, `题材${i}`, [[`sz0020${String(i).padStart(2, "0")}`, `龙${i}`]]));
  const full = await session(t, { stocks: NEW_LINE, seed: sixteen });
  const refused = await full.service.tick();
  assert.deepEqual(refused.live.lines.map((l) => [l.outcome, l.reason]), [["refused", "题材最多 16 个，先删掉一个再加。"]]);
  assert.equal(refused.live.headline, "有新主线没加进去：IT服务Ⅱ");
  full.minutes(3);
  assert.deepEqual((await full.service.tick()).live.lines.map((l) => l.outcome), ["refused"]);
  assert.deepEqual(full.themes.list(), sixteen);

  const three = ["甲", "乙", "丙"].flatMap((industry, g) => filler(5 + (2 - g), g * 20).map(([code, name], i) => stock(code, name, 1, industry, 93000 + i)));
  const many = await session(t, { stocks: three });
  assert.deepEqual((await many.service.tick()).live.lines.map((l) => l.outcome), ["waiting", "waiting", "capped"]);
  many.minutes(3);
  assert.deepEqual((await many.service.tick()).live.lines.map((l) => l.outcome), ["added", "added", "capped"]);
  assert.equal(many.themes.list().length, 3);
});

test("the day's two count every theme the day added, also one whose industry has since dropped out of the lines", async (t) => {
  const industry = (name, count, start) => filler(count, start).map(([code, label], i) => stock(code, label, 1, name, 93000 + i));
  const { service, snap, state, minutes, themes } = await session(t, { stocks: industry("甲", 5, 0) });
  await service.tick(); minutes(3);
  assert.deepEqual((await service.tick()).live.lines.map((l) => [l.industry, l.outcome]), [["甲", "added"]]);
  // Seals break: 甲 falls to four and is no line any more, while 乙 and 丙 come up.
  snap.stocks = [...industry("甲", 4, 0), ...industry("乙", 6, 20), ...industry("丙", 5, 40)];
  minutes(3);
  assert.deepEqual((await service.tick()).live.lines.map((l) => [l.industry, l.outcome]), [["乙", "waiting"], ["丙", "capped"]]);
  minutes(3);
  const second = await service.tick();
  assert.deepEqual(second.live.lines.map((l) => [l.industry, l.outcome]), [["乙", "added"], ["丙", "capped"]]);
  assert.deepEqual(themes.list().map((item) => item.name), ["国产算力", "甲", "乙"]);
  minutes(3);
  assert.deepEqual((await service.tick()).live.lines.map((l) => l.outcome), ["added", "capped"]);
  assert.equal(themes.list().length, 3);

  // The day's review counts the same way: 丙 is still past the day's two.
  state.clock = Date.parse("2026-12-08T12:30:00Z");
  state.pool = poolOf(TUESDAY, snap.stocks);
  const { review } = await service.tick();
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome]), [["乙", "added"], ["丙", "capped"]]);
  assert.equal(themes.list().length, 3);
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
  assert.deepEqual([closed.live.at, closed.live.lines.map((l) => l.outcome)], ["2026-12-08T07:04:00.000Z", ["waiting"]]);
  // A look at the closed market says so, and a line it finds wanting waits for the day's review, not for another look.
  assert.deepEqual([lunch.live.closed, closed.live.closed, closed.live.headline], [false, true, "有新主线：IT服务Ⅱ，等收盘复盘时加"]);
  assert.deepEqual(closed.live.text.split("\n").filter((line) => /收盘|主线/.test(line)), [
    "2026-12-08 收盘（15:04）",
    "当天的主线（一个行业涨停满 5 家，或满 3 家且领涨股至少 3 连板）：",
    "1. IT服务Ⅱ：涨停 3 家，领涨 神州信息（3 连板）。名单里没有；等收盘复盘时加。",
  ]);
  minutes(3); await service.tick();
  minutes(30); await service.tick();
  assert.equal(snap.asked, 4, "the closed market is looked at once");
  assert.equal(themes.list().length, 1, "a line first seen at the close is left to the day's review");

  // The day's review is made (by hand here): it adds the line and is what shows from then on.
  state.pool = poolOf(TUESDAY, [...QUIET, ...NEW_LINE]);
  const done = await service.run();
  assert.deepEqual([done.live, done.review.date, done.review.headline], [null, TUESDAY, "加了 1 个题材：IT服务Ⅱ"]);
  assert.equal(snap.asked, 4);
  assert.equal(themes.list().at(-1).description, "2026-12-08 收盘后自动加的：这个行业当天涨停 3 家，领涨 神州信息（3 连板）。");
});

test("after the close a pool that keeps failing is asked for six times at most", async (t) => {
  const { service, snap, minutes } = await session(t, { clock: tuesday("15:01"), stocks: QUIET });
  snap.state = "stale";
  for (let i = 0; i < 10; i++) { await service.tick(); minutes(3); }
  assert.equal(snap.asked, 6);
  assert.equal((await service.status()).live, null);
});

test("a theme the session added is found again by the day's review, not added twice", async (t) => {
  const { service, state, minutes, themes } = await session(t, { stocks: [...QUIET, ...NEW_LINE] });
  await service.tick(); minutes(3); await service.tick();
  assert.equal(themes.list().length, 2);
  // 20:30 in Beijing, the hour of the review: the pool by date has the line at another place in the ranking.
  state.clock = Date.parse("2026-12-08T12:30:00Z");
  state.pool = poolOf(TUESDAY, [...NEW_LINE, ...QUIET.slice(0, 2)]);
  const { review, live } = await service.tick();
  assert.equal(live, null);
  assert.deepEqual(review.lines.map((l) => [l.industry, l.outcome, l.themeId]), [["IT服务Ⅱ", "added", "auto-20261208-02"]]);
  assert.equal(themes.list().length, 2);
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
  assert.deepEqual((await behind.service.tick()).live.lines.map((l) => l.outcome), ["waiting"]);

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
  const base = { store: {}, themes: {} };
  for (const bad of [{ time: { hour: 24, minute: 0 } }, { time: "07:30" }, { retryMs: -1 }, { maxAttempts: 0 }, { tickMs: 0 }, { timeZone: "Mars/Olympus" }])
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

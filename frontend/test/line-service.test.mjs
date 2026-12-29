import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createThemesService } from "../themes-service.mjs";
import { LEDGER_FILE } from "../line-ledger.mjs";
import { createLineService } from "../line-service.mjs";
import { createNamer } from "../line-model.mjs";
import { buildNamingEvidence, validateNaming } from "../line-naming.mjs";
import { createAnswerBook } from "../line-answers.mjs";
import { createTeachingBook } from "../line-teachings.mjs";
import { NOT_IN_DAY_BOOK } from "../line-answerer.mjs";

const NOW = "2026-12-14T03:00:00.000Z";
const T1 = "2026-12-14T02:00:00.000Z";
const T2 = "2026-12-14T02:03:00.000Z";
const T3 = "2026-12-14T02:06:00.000Z";
const T4 = "2026-12-14T02:09:00.000Z";
const DATE = "2026-12-14";

const stock = (symbol, name, streak, firstSealTime = 93000) => ({ symbol, name, streak, firstSealTime, changePercent: 10, brokenCount: 0, industry: "IT服务Ⅱ" });
const POOL = [
  stock("sh600797", "浙大网新", 3, 92500),
  stock("sz000409", "云鼎科技", 2, 93000),
  stock("sh600126", "杭钢股份", 2, 93100),
  stock("sz000818", "航锦科技", 2, 93200),
  stock("sh603496", "恒为科技", 1, 93300),
];
const DEEPSEEK = new Map(POOL.map((s) => [s.symbol, ["DeepSeek概念"]]));
const line = (id, name, pending = false) => ({ kind: "line.create", line: { id, name, catalyst: "国产算力催化", events: [], links: [], pending } });
const bind = (tag, lineId) => ({ kind: "tag.bind", tag, lineId });
const OWNER = { by: "owner", run: null, why: "" };
const theme = (id, name, symbols, description = "") => ({
  id, name, description, index: null,
  cores: symbols.map((symbol) => ({ symbol, name: `股${symbol}`, role: "龙头" })),
  followers: [], universeNote: "",
});

async function setup(t, { seed = [], reasons = DEEPSEEK, dayBook = null, namer = null, answerer = null, slow = false, reasonBook = null, askTimeoutMs, log, now = NOW, session = null, timers = null, answerNow = () => NOW, deps = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "line-service-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  const real = createThemesService({ store, seed });
  // A slow save lets another call run in the gap, if nothing keeps them apart.
  const themes = slow ? { ...real, upsert: async (input) => { await new Promise((resolve) => setTimeout(resolve, 5)); return real.upsert(input); } } : real;
  let n = 0;
  const asked = [];
  let a = 0;
  const answers = createAnswerBook({ store, now: answerNow, newId: () => `answer${++a}` });
  const lines = createLineService({
    store, themes, dayBook, namer, answers, answerer,
    reasons: reasonBook ?? { reasonsFor: async (date, stocks) => { asked.push(date); return new Map([...reasons].filter(([symbol]) => stocks.some((s) => s.symbol === symbol))); } },
    now: () => new Date(now),
    newId: () => `id${++n}`,
    // NOW is in the session: the answers are tested outside it unless the test says otherwise ("real": the calendar's).
    ...(session === "real" ? {} : { inSession: typeof session === "function" ? session : () => session === true }),
    ...(timers ? { setTimer: timers.set, clearTimer: timers.clear } : {}),
    ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
    ...(log ? { log } : {}),
    ...deps,
  });
  const records = () => store.readLines(LEDGER_FILE).records;
  return { store, themes, lines, records, asked, answers };
}

const namedLine = async (lines) => {
  const result = await lines.decide([line("l1", "国产算力"), bind("DeepSeek概念", "l1")], OWNER);
  assert.equal(result.applied, 2);
};

test("bootstrap makes a line of every theme and says who keeps it", async (t) => {
  const seed = [
    theme("domestic-compute", "国产算力", ["sh600797"], "国产算力的说明"),
    theme("auto-20261214-01", "游戏Ⅱ", ["sz000409"], "2026-12-14 盘中自动加的：游戏Ⅱ 涨停 5 家"),
    theme("auto-mine", "我的", ["sh600126"], "我自己写的"),
  ];
  const { lines, records } = await setup(t, { seed });
  await lines.bootstrap();
  const state = lines.state();
  assert.equal(state.themes.get("domestic-compute").owner, "owner");
  assert.equal(state.themes.get("auto-20261214-01").owner, "agent");
  assert.equal(state.themes.get("auto-mine").owner, "owner");
  const gameLine = state.lines.get(state.themes.get("auto-20261214-01").lineId);
  assert.equal(gameLine.name, "游戏Ⅱ");
  assert.equal(gameLine.pending, true);
  const computeLine = state.lines.get(state.themes.get("domestic-compute").lineId);
  assert.equal(computeLine.name, "国产算力");
  assert.equal(computeLine.catalyst, "国产算力的说明");
  assert.equal(computeLine.pending, false);
  const count = records().length;
  assert.equal(count, 6);
  assert.ok(records().every((r) => r.by === "rule" && r.why === "起步"));
  await lines.bootstrap();
  assert.equal(records().length, count);
  assert.deepEqual(lines.changes(DATE), []);
});

// A theme put on the list after the ledger began (by the owner on the page, or by an agent session
// through the theme list) had no line: the namer never saw it among the lines and made a second line
// for the same stocks, nothing was appended to it, and no answer was made for it.
test("a theme added after the start gets a line of its own at the next look, kept by the owner", async (t) => {
  const seed = [theme("domestic-compute", "国产算力", ["sh600797"], "国产算力的说明")];
  const { lines, themes, records } = await setup(t, { seed });
  await lines.bootstrap();
  assert.equal(records().length, 2);
  await themes.upsert(theme("auto-20261217-02", "网络安全", ["sz002467"], "2026-12-17 Claude 盘中补的：网络安全"));
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const link = lines.state().themes.get("auto-20261217-02");
  assert.equal(link?.owner, "owner");
  const made = lines.state().lines.get(link.lineId);
  assert.deepEqual([made.name, made.catalyst, made.pending], ["网络安全", "2026-12-17 Claude 盘中补的：网络安全", false]);
  // Once: another look and a restart write nothing more for it.
  const count = records().length;
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.bootstrap();
  assert.equal(records().length, count);
  // Like the start, it is the list mirrored, not a decision: not among the day's changes.
  assert.deepEqual(lines.changes(DATE).filter((c) => c.text.includes("网络安全")), []);
});

test("a restart gives a line to a theme added while the ledger already had records", async (t) => {
  const seed = [theme("domestic-compute", "国产算力", ["sh600797"])];
  const { lines, themes } = await setup(t, { seed });
  await lines.bootstrap();
  await themes.upsert(theme("jepa", "JEPA", ["sh601777"], "所有者点名的"));
  await lines.bootstrap();
  assert.equal(lines.state().themes.get("jepa")?.owner, "owner");
  assert.equal(lines.state().lines.get(lines.state().themes.get("jepa").lineId).name, "JEPA");
});

test("the close hands the namer the new theme's line among the lines", async (t) => {
  let handed = null;
  const seed = [theme("domestic-compute", "国产算力", ["sh600797"])];
  const { lines, themes } = await setup(t, { seed, namer: { name: async (input) => { handed = input; } } });
  await lines.bootstrap();
  await themes.upsert(theme("auto-20261217-02", "网络安全", ["sz002467"]));
  // Five limit-ups under a tag no line has: a candidate the close hands over.
  await lines.closeDay({ date: DATE, stocks: POOL, at: T1 });
  await lines.settled();
  assert.deepEqual(handed.candidates.map((c) => c.tag), ["DeepSeek概念"]);
  const link = handed.state.themes.get("auto-20261217-02");
  assert.equal(handed.state.lines.get(link?.lineId)?.name, "网络安全");
});

test("a named main line gets its theme at a look, once, and the change is on record", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.equal(look.basis, "reason");
  const found = look.lines.find((l) => l.lineId === "l1");
  assert.equal(found.stage.tier, "主线", "three boards and five limit-ups: the day's main line");
  assert.equal(found.outcome, "added");
  assert.equal(found.themeId, "line-l1");
  assert.equal(found.themeName, "国产算力");
  const saved = themes.list().find((x) => x.id === "line-l1");
  assert.deepEqual(saved.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
  assert.equal(saved.sources[0].label, "同花顺涨停池（2026-12-14）");
  assert.equal(saved.sources[0].url, "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html");
  const again = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(again.lines.find((l) => l.lineId === "l1").outcome, "listed");
  const made = lines.changes(DATE).filter((c) => c.text === "新建题材“国产算力”");
  assert.equal(made.length, 1);
  assert.equal(made[0].canUndo, true);
  assert.equal(made[0].by, "rule");
  assert.equal(made[0].undone, false);
  assert.ok(lines.changes(DATE).some((c) => c.text === "新建一条线：国产算力"));
  assert.ok(lines.changes(DATE).some((c) => c.text === "标签“DeepSeek概念”归到“国产算力”"));
  assert.deepEqual(lines.changes("2026-12-13"), []);
});

test("undoing a new theme takes it off the list and leaves it to the owner", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const made = lines.changes(DATE).find((c) => c.text === "新建题材“国产算力”");
  await lines.undo(made.id);
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  assert.equal(lines.state().themes.get("line-l1").owner, "owner");
  const changes = lines.changes(DATE);
  const undone = changes.find((c) => c.id === made.id);
  assert.equal(undone.undone, true);
  assert.equal(undone.canUndo, false);
  const undo = changes.find((c) => c.text === "撤回：新建题材“国产算力”");
  assert.ok(undo);
  assert.equal(undo.canUndo, false);
  assert.equal(undo.by, "owner");
  // The agent does not bring it back.
  const look = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  assert.equal(look.lines.find((l) => l.lineId === "l1").outcome, "none");
  await assert.rejects(lines.undo(made.id), { name: "RangeError", message: "这一条已经撤回过了。" });
});

test("an undo is refused when the theme changed since", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const { id } = lines.changes(DATE).find((c) => c.text === "新建题材“国产算力”");
  const now = themes.list().find((x) => x.id === "line-l1");
  await themes.upsert({ ...now, name: "我改的名字" });
  await assert.rejects(lines.undo(id), { name: "RangeError", message: "这个题材之后又改过，撤回会盖掉后来的改动。先在行情栏里改它。" });
  assert.equal(themes.list().some((x) => x.id === "line-l1"), true);
  assert.equal(lines.state().undone.has(id), false);
});

test("a hand-edited agent theme is handed to the owner once, and its undo then waits", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const now = themes.list().find((x) => x.id === "line-l1");
  await themes.upsert({ ...now, name: "我改的名字" });
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.look({ date: DATE, stocks: POOL, at: T3 });
  const handed = lines.changes(DATE).filter((c) => c.text === "题材“我改的名字”你改过，以后归你管");
  assert.equal(handed.length, 1);
  assert.equal(lines.state().themes.get("line-l1").owner, "owner");
  assert.equal(themes.list().find((x) => x.id === "line-l1").name, "我改的名字");
  const made = lines.changes(DATE).find((c) => c.text === "新建题材“国产算力”");
  assert.equal(made.canUndo, false);
  // The rules would write the hand-over again at the next look: it has no 撤回.
  assert.equal(handed[0].canUndo, false);
});

test("a full list is recorded once a day as 没放进名单, and the theme comes when room does", async (t) => {
  const seed = Array.from({ length: 16 }, (_, i) => theme(`full-${i}`, `题材${i}`, [`sh60${String(1000 + i)}`]));
  const { lines, themes } = await setup(t, { seed });
  await namedLine(lines);
  const first = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const found = first.lines.find((l) => l.lineId === "l1");
  assert.equal(found.outcome, "noRoom");
  assert.equal(found.reason, "题材最多 16 个，先删掉一个再加。");
  assert.equal(found.themeId, null);
  assert.equal(themes.list().length, 16);
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  const full = lines.changes(DATE).filter((c) => c.text === "“国产算力”没放进名单：题材最多 16 个，先删掉一个再加。");
  assert.equal(full.length, 1);
  assert.equal(full[0].canUndo, false);
  themes.remove("full-0");
  const later = await lines.look({ date: DATE, stocks: POOL, at: T3 });
  assert.equal(later.lines.find((l) => l.lineId === "l1").outcome, "added");
  assert.equal(themes.list().some((x) => x.id === "line-l1"), true);
});

// The five trading days before DATE (12-14), kept with none of the line's limit-ups.
const QUIET_WEEK = (() => {
  const days = new Map(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"].map((d) => [d, { up: { sh600519: { s: 1, r: "白酒" } }, reasons: true }]));
  return { days: () => days, reasonsOf: (date) => (days.has(date) ? new Map([["sh600519", ["白酒"]]]) : null) };
})();

test("a named line's first day with five first boards is 启动: no theme is made, and the look says so", async (t) => {
  const { lines, themes, records } = await setup(t, { dayBook: QUIET_WEEK });
  await namedLine(lines);
  const firsts = POOL.map((s) => ({ ...s, streak: 1 }));
  const look = await lines.look({ date: DATE, stocks: firsts, at: T1 });
  const found = look.lines.find((l) => l.lineId === "l1");
  assert.equal("main" in found, false, "nothing is called a main line by the old threshold any more");
  assert.equal(found.nameable, true, "still over the naming bar");
  assert.deepEqual([found.stage.tier, found.stage.day, found.stage.limitUps, found.stage.leader.name, found.stage.label],
    ["启动", 1, 5, "浙大网新", "启动 · 涨停 5 家"]);
  assert.equal(found.stage.sentence, "启动。龙头 浙大网新 首板，涨停 5 家。");
  assert.equal("members" in found.stage, false, "the members are the line's own");
  assert.equal(found.outcome, "none");
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  assert.equal(records().some((r) => r.kind === "theme.change"), false);
  // With no days before kept, the same five are no known new wave.
  const fresh = await setup(t);
  await namedLine(fresh.lines);
  const unknown = (await fresh.lines.look({ date: DATE, stocks: firsts, at: T1 })).lines.find((l) => l.lineId === "l1");
  assert.deepEqual([unknown.stage.tier, unknown.stage.crowd, unknown.stage.label], [null, true, "涨停 5 家，最高 1 板，没到主线档"]);
});

test("a line whose stocks sealed on the kept days before is the main line, its boards counted over those days, and its theme says so", async (t) => {
  const reason = "DeepSeek概念+算力";
  const days = new Map([
    ["2026-12-10", { up: { sh600797: { s: 1, r: reason, n: "浙大网新" } }, reasons: true }],
    ["2026-12-11", { up: { sh600797: { s: 2, r: reason, n: "浙大网新" }, sz000409: { s: 1, r: reason } }, reasons: true }],
    // The day looked at, kept already (a review the morning after): the pool is the day, not this.
    [DATE, { up: { sh600797: { s: 9, r: reason } }, reasons: true }],
  ]);
  const { lines, records } = await setup(t, { dayBook: { days: () => days, reasonsOf: () => null } });
  await namedLine(lines);
  // The pool writes 浙大网新 as a first board (as Tonghuashun does for a run with a break in it).
  const today = [{ ...POOL[0], streak: 1 }, { ...POOL[1], streak: 2 }, POOL[4]];
  const look = await lines.look({ date: DATE, stocks: today, at: T1 });
  const found = look.lines.find((l) => l.lineId === "l1");
  assert.deepEqual([found.stage.tier, found.stage.leader.boards, found.stage.promoted, found.limitUpCount], ["主线", 3, 2, 3]);
  assert.deepEqual(found.members.map((m) => [m.name, m.streak]), [["浙大网新", 3], ["云鼎科技", 2], ["恒为科技", 1]], "the boards on the line's own count");
  assert.equal(found.leader.name, "浙大网新");
  assert.equal(found.outcome, "added");
  const made = records().find((r) => r.kind === "theme.change" && r.action === "create");
  assert.equal(made.why, "这条线今天是主线（龙头 浙大网新 3 板，涨停 3 家），还没有题材。");
});

test("two lines on the main tier: the higher dragon is the main line, the other a branch line, and both get a theme", async (t) => {
  const robots = [stock("sz002031", "巨轮智能", 3, 93500), stock("sz002527", "新时达", 1, 93600), stock("sz300024", "机器人", 1, 93700)];
  const reasons = new Map([...DEEPSEEK, ...robots.map((s) => [s.symbol, ["人形机器人"]])]);
  const { lines, themes, records } = await setup(t, { reasons });
  await namedLine(lines);
  assert.equal((await lines.decide([line("l2", "机器人"), bind("人形机器人", "l2")], OWNER)).applied, 2);
  const pool = [{ ...POOL[0], streak: 4 }, POOL[1], POOL[4], ...robots];
  const look = await lines.look({ date: DATE, stocks: pool, at: T1 });
  const tiers = Object.fromEntries(look.lines.filter((l) => l.lineId).map((l) => [l.lineId, l.stage?.tier]));
  assert.deepEqual(tiers, { l1: "主线", l2: "支线" });
  assert.deepEqual(themes.list().map((x) => x.id).sort(), ["line-l1", "line-l2"]);
  const whys = records().filter((r) => r.kind === "theme.change").map((r) => [r.themeId, r.why]);
  assert.deepEqual(whys, [
    ["line-l1", "这条线今天是主线（龙头 浙大网新 4 板，涨停 3 家），还没有题材。"],
    ["line-l2", "这条线今天到了主线档，是支线（龙头 巨轮智能 3 板，涨停 3 家），还没有题材。"],
  ]);
});

test("a stock listed on the owner's theme of a line counts for the line's stage the day it seals, whatever its reason", async (t) => {
  const seed = [theme("robotics", "物理AI·机器人", ["sh600376"])];
  const robots = new Map([...POOL.map((s) => [s.symbol, ["人形机器人"]]), ["sh600376", ["房地产开发", "北京国资"]]]);
  const { lines } = await setup(t, { seed, reasons: robots });
  await lines.bootstrap();
  const lineId = await tagLineOf(lines, "robotics", "人形机器人");
  const look = await lines.look({ date: DATE, stocks: [...POOL, stock("sh600376", "首开股份", 2, 92000)], at: T1 });
  const found = look.lines.find((l) => l.lineId === lineId);
  assert.equal(found.limitUpCount, 6, "the five by the tag and the one listed");
  assert.ok(found.members.some((m) => m.name === "首开股份"));
  assert.equal(found.stage.limitUps, 6);
});

test("a line found by its agent theme's own words alone is among the look's lines, with its stage", async (t) => {
  const seed = [{ ...theme("auto-20261217-01", "JEPA", ["sh600797"], "2026-12-17 盘中自动加的：JEPA"), reasonWords: ["JEPA"] }];
  const reasons = new Map(POOL.map((s) => [s.symbol, ["JEPA世界模型", "算力"]]));
  const { lines } = await setup(t, { seed, reasons });
  await lines.bootstrap();
  const lineId = lines.state().themes.get("auto-20261217-01").lineId;
  const look = await lines.look({ date: DATE, stocks: POOL.map((s) => ({ ...s, streak: 1 })), at: T1 });
  const found = look.lines.find((l) => l.lineId === lineId);
  assert.ok(found, "no tag is bound to it: the grouping alone does not find it");
  assert.deepEqual([found.name, found.limitUpCount, found.stage.tier, found.stage.crowd, found.outcome, found.themeId], ["JEPA", 5, null, true, "listed", "auto-20261217-01"]);
});

test("a candidate that is a main line at two looks goes to the namer once", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const { lines, themes } = await setup(t, { namer });
  const first = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const candidate = first.lines.find((l) => l.candidate);
  assert.equal(candidate.tag, "DeepSeek概念");
  assert.equal(candidate.nameable, true, "over the naming bar");
  assert.equal(candidate.stage, null, "a candidate is not a line yet: no stage");
  assert.equal(candidate.outcome, "candidate");
  assert.equal(candidate.themeId, null);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  await lines.settled();
  assert.equal(calls.length, 0);
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "intraday");
  assert.equal(calls[0].date, DATE);
  assert.equal(calls[0].at, T2);
  assert.deepEqual(calls[0].candidates.map((c) => c.tag), ["DeepSeek概念"]);
  assert.ok(calls[0].state.lines instanceof Map);
  await lines.look({ date: DATE, stocks: POOL, at: T3 });
  await lines.settled();
  assert.equal(calls.length, 1);
  assert.deepEqual(themes.list(), []);
});

test("a candidate whose intraday naming did not come through is not counted as handed over: the next look that finds it main again hands it again", async (t) => {
  for (const [outcome, again] of [["failed", true], ["busy", true], ["skipped", false]]) {
    const calls = [];
    const namer = { name: async (input) => { calls.push(input.at); return { status: calls.length === 1 ? outcome : "done" }; } };
    const { lines } = await setup(t, { namer });
    await lines.look({ date: DATE, stocks: POOL, at: T1 });
    await lines.look({ date: DATE, stocks: POOL, at: T2 });
    await lines.settled();
    await lines.look({ date: DATE, stocks: POOL, at: T3 });
    await lines.settled();
    await lines.look({ date: DATE, stocks: POOL, at: T4 });
    await lines.settled();
    assert.deepEqual(calls, again ? [T2, T3] : [T2], outcome);
  }
});

test("looks at or after the close never start an intraday naming; closeDay still hands the candidates over", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const { lines } = await setup(t, { namer });
  // The closed market at 15:04, then the day's review the next morning.
  await lines.look({ date: DATE, stocks: POOL, at: "2026-12-14T07:00:00.000Z" });
  await lines.look({ date: DATE, stocks: POOL, at: "2026-12-14T07:04:00.000Z" });
  await lines.look({ date: DATE, stocks: POOL, at: "2026-12-14T23:30:00.000Z" });
  await lines.settled();
  assert.deepEqual(calls.map((c) => c.kind), []);
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T23:30:00.000Z" });
  await lines.settled();
  assert.deepEqual(calls.map((c) => [c.kind, c.candidates.map((g) => g.tag)]), [["close", ["DeepSeek概念"]]]);
});

test("a namer that fails is logged and the look goes on", async (t) => {
  const namer = { name: async () => { throw new Error("boom"); } };
  const { lines } = await setup(t, { namer });
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const look = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(look.basis, "reason");
  await lines.settled();
});

test("closeDay hands over the unnamed candidates with three limit-ups", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const reasons = new Map([
    ["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]],
    ["sz000818", ["游戏"]], ["sh603496", ["游戏"]],
  ]);
  const { lines } = await setup(t, { namer, reasons });
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:10:00.000Z" });
  await lines.settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "close");
  assert.deepEqual(calls[0].candidates.map((c) => c.tag), ["量子科技"]);
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:20:00.000Z" });
  await lines.settled();
  assert.equal(calls.length, 1);
});

// A promise and the hands that settle it.
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the answer runs after the naming of the close, even with no candidates", async (t) => {
  const order = [];
  const naming = deferred();
  const namer = { name: async (input) => { order.push(`name:${input.kind}`); await naming.promise; order.push("named"); } };
  const answered = [];
  const answerer = { answer: async (input) => { order.push("answer"); answered.push(input); return []; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, answerer, reasons });
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:10:00.000Z" });
  for (let i = 0; i < 5; i += 1) await tick();
  assert.deepEqual(order, ["name:close"], "the answer waits for the naming");
  naming.resolve();
  await lines.settled();
  assert.deepEqual(order, ["name:close", "named", "answer"]);
  assert.deepEqual(answered, [{ date: DATE, at: "2026-12-14T07:10:00.000Z" }]);

  // A naming that fails still lets the answer run.
  const failing = { name: async () => { throw new Error("boom"); } };
  const after = [];
  const second = await setup(t, { namer: failing, answerer: { answer: async (input) => { after.push(input.date); } }, reasons, log: () => {} });
  await second.lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:10:00.000Z" });
  await second.lines.settled();
  assert.deepEqual(after, [DATE]);

  // No candidate to name (nothing with three limit-ups): answered all the same; so with no namer at all.
  for (const options of [{ namer: { name: async () => { throw new Error("not asked"); } } }, {}]) {
    const asked = [];
    const quiet = await setup(t, { ...options, answerer: { answer: async (input) => { asked.push(input.date); } } });
    await quiet.lines.closeDay({ date: DATE, stocks: POOL.slice(0, 2), at: "2026-12-14T07:10:00.000Z" });
    await quiet.lines.settled();
    assert.deepEqual(asked, [DATE]);
  }
  // An answerer that throws is logged; the close is not held up.
  const logged = [];
  const broken = await setup(t, { answerer: { answer: async () => { throw new Error("答案坏了"); } }, log: (line) => logged.push(line) });
  await broken.lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:10:00.000Z" });
  await broken.lines.settled();
  assert.ok(logged.some((line) => line.includes("答案坏了")));
});

test("settled waits for the answers too", async (t) => {
  const answering = deferred();
  let finished = false;
  const answerer = { answer: async () => { await answering.promise; finished = true; } };
  const { lines } = await setup(t, { answerer });
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T07:10:00.000Z" });
  let settled = false;
  const waiting = lines.settled().then(() => { settled = true; });
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(settled, false, "settled is still waiting on the answer");
  answering.resolve();
  await waiting;
  assert.equal(finished, true);
});

// Timers a test fires by hand.
function manualTimers() {
  const pending = new Map();
  let n = 0;
  return {
    pending,
    set: (fn, ms) => { n += 1; pending.set(n, { fn, ms }); return n; },
    clear: (id) => pending.delete(id),
    fire() {
      const [id, { fn }] = [...pending][0];
      pending.delete(id);
      fn();
    },
  };
}

test("the answer retries once the day lands", async (t) => {
  const timers = manualTimers();
  const rounds = [];
  let landed = false;
  const answerer = { answer: async (input) => { rounds.push(input); return landed ? [{ lineId: "l1", status: "done" }] : [{ lineId: null, status: "waiting", reason: "还没进日线本" }]; } };
  const logged = [];
  const { lines } = await setup(t, { answerer, timers, now: "2026-12-14T12:30:00.000Z", log: (line) => logged.push(line) });
  await lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T12:30:00.000Z" });
  await lines.settled();
  assert.equal(rounds.length, 1);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000], "tried again in ten minutes");
  timers.fire();
  await lines.settled();
  assert.equal(rounds.length, 2);
  assert.equal(timers.pending.size, 1, "still waiting: another try");
  landed = true;
  timers.fire();
  await lines.settled();
  assert.deepEqual(rounds.map((round) => round.date), [DATE, DATE, DATE], "the same date each time");
  assert.equal(timers.pending.size, 0, "answered: no more tries");

  // A day that never lands is tried six times more, then given up, logged.
  const never = manualTimers();
  const asked = [];
  const waiting = { answer: async (input) => { asked.push(input.date); return [{ lineId: null, status: "waiting" }]; } };
  const quiet = await setup(t, { answerer: waiting, timers: never, now: "2026-12-14T12:30:00.000Z", log: (line) => logged.push(line) });
  await quiet.lines.closeDay({ date: DATE, stocks: POOL, at: "2026-12-14T12:30:00.000Z" });
  await quiet.lines.settled();
  while (never.pending.size) {
    never.fire();
    await quiet.lines.settled();
  }
  assert.equal(asked.length, 7);
  assert.ok(logged.some((line) => line.includes("不再试")));
});

// ---- the close's round tried again when the model did not come through ----

// 20:30 in Beijing, after the close.
const EVENING = "2026-12-14T12:30:00.000Z";
const HALF_HOUR = 30 * 60_000;
const failedAnswer = { lineId: "l1", status: "failed", run: "run-1", reason: "本轮已超过步骤或工具调用预算，未生成有效报告。" };

test("a close whose answer failed is asked again 30 minutes later, twice at most, then left", async (t) => {
  const timers = manualTimers();
  const rounds = [];
  const logged = [];
  const answerer = { answer: async (input) => { rounds.push(input); return [{ lineId: "l0", status: "done", run: "r0" }, failedAnswer]; } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING, log: (line) => logged.push(line) });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.equal(rounds.length, 1);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [HALF_HOUR]);
  timers.fire();
  await lines.settled();
  assert.equal(rounds.length, 2);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [HALF_HOUR], "once more");
  timers.fire();
  await lines.settled();
  assert.equal(rounds.length, 3);
  assert.equal(timers.pending.size, 0, "two retries a day at most");
  assert.deepEqual(rounds.map((round) => round.date), [DATE, DATE, DATE]);
  assert.ok(logged.some((line) => line.includes("30 分钟后再试（第 1 次）")));
  assert.ok(logged.some((line) => line.includes("再试了 2 次") && line.includes("不再试")));
});

test("only a failure of the model's own is tried again: not one the host refused before asking, not a capped round", async (t) => {
  for (const results of [
    [{ lineId: "l1", status: "failed", reason: "证据里混进了段落号或链接" }],
    [{ lineId: "l1", status: "skipped", reason: "今天答案已经跑满 12 次。" }],
    [{ lineId: "l1", status: "done", run: "r1" }],
    [],
  ]) {
    const timers = manualTimers();
    const { lines } = await setup(t, { answerer: { answer: async () => results }, timers, now: EVENING });
    await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
    await lines.settled();
    assert.equal(timers.pending.size, 0, JSON.stringify(results));
  }
});

test("a close whose naming failed hands its candidates again 30 minutes later, then asks the answers again", async (t) => {
  const timers = manualTimers();
  const order = [];
  const namer = { name: async (input) => { order.push(`name:${input.candidates.map((c) => c.tag).join(",")}`); return { status: order.length === 1 ? "failed" : "done" }; } };
  const answerer = { answer: async () => { order.push("answer"); return []; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, answerer, reasons, timers, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.deepEqual(order, ["name:量子科技", "answer"]);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [HALF_HOUR]);
  timers.fire();
  await lines.settled();
  assert.deepEqual(order, ["name:量子科技", "answer", "name:量子科技", "answer"]);
  assert.equal(timers.pending.size, 0, "named: nothing more to try");
  // The close of the same day handed again by the review is not handed twice.
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.equal(order.filter((x) => x.startsWith("name:")).length, 2);
});

test("a retry whose candidate was named meanwhile hands nothing to name, and still asks the answers", async (t) => {
  const timers = manualTimers();
  const named = [];
  const namer = { name: async (input) => { named.push(input.candidates.map((c) => c.tag)); return { status: "failed" }; } };
  const asked = [];
  const answerer = { answer: async () => { asked.push(1); return []; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, answerer, reasons, timers, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  // The owner names it by hand meanwhile.
  await lines.decide([line("q1", "量子科技"), bind("量子科技", "q1")], OWNER);
  timers.fire();
  await lines.settled();
  assert.deepEqual(named, [["量子科技"]], "nothing left to name");
  assert.equal(asked.length, 2);
});

test("an answer that waited for the day book and then failed is tried again in 30 minutes; waiting does not use the two", async (t) => {
  const timers = manualTimers();
  let landed = false;
  const rounds = [];
  const answerer = { answer: async () => { rounds.push(1); return landed ? [failedAnswer] : [{ lineId: null, status: "waiting" }]; } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  timers.fire();
  await lines.settled();
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000], "still waiting");
  landed = true;
  timers.fire();
  await lines.settled();
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [HALF_HOUR]);
  timers.fire(); await lines.settled();
  timers.fire(); await lines.settled();
  assert.equal(rounds.length, 5, "two waits, the round that failed, two retries");
  assert.equal(timers.pending.size, 0);
});

test("a retry that falls in the session is not made", async (t) => {
  const timers = manualTimers();
  let open = false;
  const asked = [];
  const logged = [];
  const answerer = { answer: async () => { asked.push(1); return [failedAnswer]; } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING, session: () => open, log: (line) => logged.push(line) });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  open = true;
  timers.fire();
  await lines.settled();
  assert.equal(asked.length, 1);
  assert.equal(timers.pending.size, 0);
  assert.ok(logged.some((line) => line.includes("落在盘中")));
});

test("the answer rounds take turns: a second one starts when the first has ended", async (t) => {
  const first = deferred();
  const started = [];
  const answerer = { answer: async (input) => { started.push(input.date); if (started.length === 1) await first.promise; return []; } };
  const { lines } = await setup(t, { answerer, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.closeDay({ date: "2026-12-15", stocks: POOL, at: "2026-12-15T12:30:00.000Z" });
  for (let i = 0; i < 10; i += 1) await tick();
  assert.deepEqual(started, [DATE]);
  first.resolve();
  await lines.settled();
  assert.deepEqual(started, [DATE, "2026-12-15"]);
});

test("at start the latest closed trading day's answers are asked once, outside the session", async (t) => {
  // By the real calendar: Thursday 12-17 after the close; Saturday 12-19; Monday 12-21 before the open; Monday in the session.
  for (const [at, want] of [
    ["2026-12-17T08:00:00.000Z", "2026-12-17"],
    ["2026-12-19T03:00:00.000Z", "2026-12-18"],
    ["2026-12-21T00:30:00.000Z", "2026-12-18"],
    ["2026-12-21T02:00:00.000Z", null],
  ]) {
    const asked = [];
    const logged = [];
    const answerer = { answer: async (input) => { asked.push(input); return []; } };
    const { lines } = await setup(t, { answerer, now: at, session: "real", log: (line) => logged.push(line) });
    await lines.catchUp();
    await lines.settled();
    assert.deepEqual(asked, want ? [{ date: want, at }] : [], at);
    if (want) assert.ok(logged.some((line) => line.includes(`启动时补问 ${want}`)), at);
  }
  // Without an answerer (the model switched off) nothing is asked.
  const { lines } = await setup(t, { now: "2026-12-17T08:00:00.000Z", session: "real" });
  await lines.catchUp();
});

test("no answer is started during the session", async (t) => {
  const asked = [];
  const logged = [];
  const answerer = { answer: async (input) => { asked.push(input.date); return []; } };
  // 11:00 in Beijing on a trading day, by the real calendar.
  const { lines } = await setup(t, { answerer, session: "real", log: (line) => logged.push(line) });
  await lines.closeDay({ date: DATE, stocks: POOL, at: NOW });
  await lines.settled();
  assert.deepEqual(asked, []);
  assert.ok(logged.some((line) => line.includes("盘中不为答案调模型")));

  // A retry that falls in the session is dropped, logged.
  const timers = manualTimers();
  let open = false;
  const waiting = { answer: async (input) => { asked.push(input.date); return [{ lineId: null, status: "waiting" }]; } };
  // Outside the session for the first round, inside it when the retry fires.
  const later = await setup(t, { answerer: waiting, timers, session: () => open, log: (line) => logged.push(line) });
  await later.lines.closeDay({ date: DATE, stocks: POOL, at: NOW });
  await later.lines.settled();
  assert.deepEqual(asked, [DATE]);
  open = true;
  const before = logged.filter((line) => line.includes("盘中不为答案调模型")).length;
  timers.fire();
  await later.lines.settled();
  assert.deepEqual(asked, [DATE], "the retry in the session asked nothing");
  assert.equal(logged.filter((line) => line.includes("盘中不为答案调模型")).length, before + 1);
  assert.equal(timers.pending.size, 0, "and is not tried again");
});

test("decide applies what the ledger takes and reports what it refuses", async (t) => {
  const { lines, records } = await setup(t);
  const unknown = bind("游戏", "l9");
  const result = await lines.decide([line("l1", "国产算力"), bind("DeepSeek概念", "l1"), unknown, { kind: "line.rename", lineId: "l1", name: "国产算力" }], { by: "model", run: "run-1", why: "起名" });
  assert.equal(result.applied, 2);
  assert.deepEqual(result.refused, [{ decision: unknown, reason: "没有这条线。" }]);
  assert.equal(records().length, 2);
  assert.ok(records().every((r) => r.by === "model" && r.run === "run-1" && r.at === NOW));
  const changes = lines.changes(DATE);
  assert.deepEqual(changes.map((c) => c.text), ["新建一条线：国产算力", "标签“DeepSeek概念”归到“国产算力”"]);
  assert.deepEqual(changes.map((c) => c.canUndo), [false, true]);
});

test("a decision's own reason and evidence go on its record; the call's stand in when it gives none", async (t) => {
  const { lines, records } = await setup(t);
  const result = await lines.decide([
    line("l1", "国产算力"),
    { ...bind("DeepSeek概念", "l1"), why: "八只里六只已在这条线上", evidence: ["c1", "l:l1", "n3"] },
  ], { by: "model", run: "run-1", why: "收盘后起名" });
  assert.equal(result.applied, 2);
  assert.deepEqual(records().map((r) => [r.kind, r.why, r.evidence]), [
    ["line.create", "收盘后起名", []],
    ["tag.bind", "八只里六只已在这条线上", ["c1", "l:l1", "n3"]],
  ]);
});

test("the changes give the model's own reason for each; which round it was is not a reason", async (t) => {
  const { lines } = await setup(t);
  await lines.decide([
    line("l1", "国产算力"),
    { ...bind("DeepSeek概念", "l1"), why: "八只里六只已在这条线上", evidence: ["c1"] },
  ], { by: "model", run: "run-1", why: "收盘后起名" });
  // What the owner decided is not the model's reason, whatever its record says.
  await lines.decide([{ kind: "tag.generic", tag: "国企改革", why: "我自己定的" }], OWNER);
  assert.deepEqual(lines.changes(DATE).map((c) => [c.text, c.why]), [
    ["新建一条线：国产算力", ""],
    ["标签“DeepSeek概念”归到“国产算力”", "八只里六只已在这条线上"],
    ["标签“国企改革”标成泛标签，不成线", ""],
  ]);
});

// A main line as a saved review keeps it (daily-review-service.mjs), still a candidate.
const candidate = (tag) => ({ key: `tag:${tag}`, lineId: null, name: tag, industry: tag, tag, candidate: true, nameable: true, stage: null, limitUpCount: 5, leader: null, members: [], outcome: "candidate", themeId: null, themeName: null, reason: null });
const MODEL = { by: "model", run: "run-1", why: "收盘后起名" };

test("a review's candidate is read again from the ledger: on the list, named but not listed, too wide, or still waiting", async (t) => {
  const { lines } = await setup(t, { seed: [theme("mine", "我的算力", ["sh600797"])] });
  await lines.bootstrap();
  const mine = lines.state().themes.get("mine").lineId;
  await lines.decide([bind("DeepSeek概念", mine), line("l2", "量子科技"), bind("量子", "l2"), { kind: "tag.generic", tag: "国企改革" }], MODEL);
  const waiting = candidate("游戏");
  const added = { ...candidate("别的"), tag: null, candidate: false, outcome: "added", themeId: "line-x", themeName: "别的" };
  const read = lines.recheck([candidate("DeepSeek概念"), candidate("量子"), candidate("国企改革"), waiting, added]);
  assert.deepEqual(read.map((l) => [l.name, l.outcome, l.lineId, l.lineName ?? null, l.themeId, l.themeName]), [
    ["DeepSeek概念", "listed", mine, "我的算力", "mine", "我的算力"],
    ["量子", "named", "l2", "量子科技", null, null],
    ["国企改革", "generic", null, null, null, null],
    ["游戏", "candidate", null, null, null, null],
    ["别的", "added", null, null, "line-x", "别的"],
  ]);
  assert.equal(read[3], waiting, "a candidate nobody answered is handed back as it is");
  assert.equal(read[4], added, "so is a line that was never a candidate");
});

test("a candidate whose naming the owner undid is not waiting for the model: the agent may not decide that tag again", async (t) => {
  const { lines, records } = await setup(t);
  await lines.decide([line("l1", "国产算力"), bind("DeepSeek概念", "l1")], MODEL);
  assert.equal(lines.recheck([candidate("DeepSeek概念")])[0].outcome, "named");
  await lines.undo(lines.changes(DATE).find((c) => c.text === "标签“DeepSeek概念”归到“国产算力”").id);
  const [undone] = lines.recheck([candidate("DeepSeek概念")]);
  assert.deepEqual([undone.outcome, undone.lineId, undone.themeId], ["fixed", null, null]);
  // The ledger turns the model away from then on, which is why it is no wait.
  const again = await lines.decide([bind("DeepSeek概念", "l1")], MODEL);
  assert.deepEqual([again.applied, again.refused.map((r) => r.reason)], [0, ["这个标签的归属你撤回过，agent 不能再改。"]]);
  assert.equal(records().length, 3);
  // Bound again by the owner, it reads as that line.
  await lines.decide([bind("DeepSeek概念", "l1")], OWNER);
  assert.equal(lines.recheck([candidate("DeepSeek概念")])[0].outcome, "named");
});

test("a candidate whose line was merged away is read as the line it went into", async (t) => {
  const { lines } = await setup(t);
  await lines.decide([line("l1", "国产算力"), line("l2", "算力租赁"), bind("DeepSeek概念", "l2"), { kind: "line.merge", from: "l2", into: "l1" }], OWNER);
  const [read] = lines.recheck([candidate("DeepSeek概念")]);
  assert.deepEqual([read.outcome, read.lineId, read.lineName], ["named", "l1", "国产算力"]);
});

test("the change words follow the kind of record", async (t) => {
  const { lines } = await setup(t);
  await lines.decide([
    line("l1", "IT服务Ⅱ"), line("l2", "算力租赁·华为算力"),
    { kind: "line.rename", lineId: "l1", name: "国产算力" },
    { kind: "line.catalyst", lineId: "l1", catalyst: "新的催化" },
    { kind: "tag.generic", tag: "浙江国资" },
    { kind: "line.merge", from: "l2", into: "l1" },
  ], OWNER);
  assert.deepEqual(lines.changes(DATE).map((c) => c.text), [
    "新建一条线：IT服务Ⅱ", "新建一条线：算力租赁·华为算力", "线改名：IT服务Ⅱ → 国产算力",
    "更新了“国产算力”的催化", "标签“浙江国资”标成泛标签，不成线", "把“算力租赁·华为算力”并进“国产算力”",
  ]);
});

test("an owner theme takes the line's new stocks at the end of its followers", async (t) => {
  const seed = [theme("domestic-compute", "国产算力", ["sh600797"])];
  const { lines, themes } = await setup(t, { seed });
  await lines.bootstrap();
  const lineId = lines.state().themes.get("domestic-compute").lineId;
  await lines.decide([bind("DeepSeek概念", lineId)], OWNER);
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const found = look.lines.find((l) => l.lineId === lineId);
  assert.equal(found.outcome, "listed");
  assert.equal(found.themeId, "domestic-compute");
  assert.deepEqual(themes.list()[0].followers.map((m) => m.name), ["云鼎科技", "杭钢股份", "航锦科技", "恒为科技"]);
  assert.ok(lines.changes(DATE).some((c) => c.text === "给你的题材“国产算力”追加：云鼎科技、杭钢股份、航锦科技、恒为科技"));
});

// 2026-12-14 is a Monday: the five closed days before it.
const CLOSED = ["2026-12-11", "2026-12-10", "2026-12-09", "2026-12-08", "2026-12-07"];
function fakeDayBook(dates) {
  const record = { up: { sz000001: { s: 1, b: 0, f: null, l: null, t: null, r: ["别的"] } }, reasons: true };
  return {
    days: () => new Map(dates.map((d) => [d, record])),
    reasonsOf: (date) => (dates.includes(date) ? new Map([["sz000001", ["别的"]]]) : null),
  };
}

// The bootstrap line of a theme, with a tag bound to it.
async function tagLineOf(lines, themeId, tag) {
  const lineId = lines.state().themes.get(themeId).lineId;
  assert.equal((await lines.decide([bind(tag, lineId)], OWNER)).applied, 1);
  return lineId;
}

test("an agent theme is retired only when five closed days are known and quiet", async (t) => {
  const seed = [theme("auto-20261205-01", "游戏Ⅱ", ["sz000409"], "2026-12-05 收盘后自动加的：游戏Ⅱ")];
  {
    const { lines, themes } = await setup(t, { seed, dayBook: fakeDayBook(CLOSED.slice(0, 4)) });
    await lines.bootstrap();
    await tagLineOf(lines, "auto-20261205-01", "游戏");
    await lines.look({ date: DATE, stocks: POOL, at: T1 });
    assert.equal(themes.list().length, 1);
  }
  const { lines, themes } = await setup(t, { seed, dayBook: fakeDayBook(CLOSED) });
  await lines.bootstrap();
  await tagLineOf(lines, "auto-20261205-01", "游戏");
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(themes.list(), []);
  const retired = lines.changes(DATE).find((c) => c.text === "撤掉题材“游戏Ⅱ”：这条线连续 5 个交易日没有涨停。");
  assert.ok(retired);
  assert.equal(retired.canUndo, true);
  await lines.undo(retired.id);
  assert.equal(themes.list()[0].id, "auto-20261205-01");
  assert.equal(lines.state().themes.get("auto-20261205-01").owner, "owner");
});

// The day book keeps the whole reason as Tonghuashun writes it ("a+b"), not a list of tags.
test("an agent theme whose line limited up the day before is not retired by a look without its limit-ups yet", async (t) => {
  const seed = [theme("auto-20261205-01", "游戏Ⅱ", ["sz000409"], "2026-12-05 收盘后自动加的：游戏Ⅱ")];
  const days = new Map(CLOSED.map((d, i) => [d, { up: { sz000409: { s: 1, b: 0, f: null, l: null, t: null, r: i === 0 ? "网络游戏+游戏" : "别的" } }, reasons: true }]));
  const dayBook = { days: () => days, reasonsOf: (date) => (days.has(date) ? new Map([["sz000409", days.get(date).up.sz000409.r.split("+")]]) : null) };
  const { lines, themes } = await setup(t, { seed, dayBook });
  await lines.bootstrap();
  await tagLineOf(lines, "auto-20261205-01", "游戏");
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(themes.list().map((x) => x.id), ["auto-20261205-01"], "it limited up on 12-11: one quiet day is not five");
  assert.equal(lines.changes(DATE).some((c) => c.text.startsWith("撤掉题材")), false);
});

test("a full agent theme lets go first the default members the day book never saw limit up", async (t) => {
  const follower = (i) => ({ symbol: `sh6011${String(i).padStart(2, "0")}`, name: `跟${i}`, role: "同题材观察" });
  const followers = Array.from({ length: 20 }, (_, i) => follower(i));
  const cores = [POOL[0], POOL[1], { symbol: "sh601200", name: "甲" }, { symbol: "sh601201", name: "乙" }].map((s) => ({ symbol: s.symbol, name: s.name, role: "领涨" }));
  const seed = [{ ...theme("auto-20261205-01", "国产算力", [], "2026-12-05 收盘后自动加的：国产算力"), cores, followers }];
  // On 12-11 every member limited up but 跟0, 跟1, 跟2 (they sit near the top of the followers).
  const up = Object.fromEntries([...cores, ...followers.slice(3)].map((m) => [m.symbol, { s: 1, r: "DeepSeek概念+华为昇腾" }]));
  const days = new Map([["2026-12-11", { up, reasons: true }]]);
  const dayBook = { days: () => days, reasonsOf: (date) => (days.has(date) ? new Map(Object.keys(up).map((s) => [s, ["DeepSeek概念", "华为昇腾"]])) : null) };
  const { lines, themes } = await setup(t, { seed, dayBook });
  await lines.bootstrap();
  await tagLineOf(lines, "auto-20261205-01", "DeepSeek概念");
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const names = [...themes.list()[0].cores, ...themes.list()[0].followers].map((m) => m.name);
  assert.equal(names.length, 24);
  for (const gone of ["跟0", "跟1", "跟2"]) assert.ok(!names.includes(gone), `${gone} goes`);
  for (const stays of ["跟17", "跟18", "跟19", "杭钢股份", "航锦科技", "恒为科技"]) assert.ok(names.includes(stays), `${stays} stays`);
});

test("an agent theme is reordered by order alone once a trading day; a change of who is on it is not held back", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const first = () => themes.list().find((x) => x.id === "line-l1").cores[0].name;
  assert.equal(first(), "浙大网新");
  const lead = (symbol, streak) => POOL.map((s) => (s.symbol === symbol ? { ...s, streak } : s));
  await lines.look({ date: DATE, stocks: lead("sh603496", 4), at: T2 });
  assert.equal(first(), "恒为科技", "today's highest board goes first");
  await lines.look({ date: DATE, stocks: lead("sz000818", 5), at: T3 });
  assert.equal(first(), "恒为科技", "not twice the same day");
  const reorders = () => lines.changes(DATE).filter((c) => c.text === "题材“国产算力”换了成员：只调了先后");
  assert.equal(reorders().length, 1);
  // A new stock that day: its change is made.
  await lines.look({ date: DATE, stocks: [...lead("sz000818", 5), { ...stock("sz000628", "高新发展", 1, 93400), reasons: ["DeepSeek概念"] }], at: T4 });
  assert.equal(first(), "航锦科技");
  assert.ok(lines.changes(DATE).some((c) => c.text === "题材“国产算力”换了成员：加 高新发展"));
  // The next trading day it may be reordered again.
  const next = "2026-12-15";
  await lines.look({ date: next, stocks: [...lead("sh600126", 6), { ...stock("sz000628", "高新发展", 1, 93400), reasons: ["DeepSeek概念"] }], at: "2026-12-15T02:00:00.000Z" });
  assert.equal(first(), "杭钢股份");
  assert.equal(lines.changes(next).filter((c) => c.text === "题材“国产算力”换了成员：只调了先后").length, 1);
});

// A theme a session put on the list and the owner handed to the agent: its
// line has no tag yet, only the theme's own words (reasonWords). The rules
// read the day's limit-ups by those words, as the board and the answers do.
const CYBER = {
  id: "auto-20261217-02", name: "网络安全·AI安全", description: "2026-12-17 Claude 收盘后补的：谷歌推出网络安全模型", index: null,
  cores: [{ symbol: "sz002467", name: "二六三", role: "12-17 8天6板，09:55 封" }],
  followers: [{ symbol: "sz300369", name: "绿盟科技", role: "12-17 炸板；AI安全，摸过 20cm 没封住" }],
  universeNote: "核心是板数最多的二六三", reasonWords: ["网络安全", "AI安全", "数据安全"],
};
const CYBER_POOL = [
  stock("sz002467", "二六三", 3, 95500), stock("sh600654", "中安科", 1, 95000), stock("sh600850", "电科数字", 1, 95400),
  stock("sh600776", "东方通信", 1, 100100), stock("sz002368", "太极股份", 1, 102200),
];
const CYBER_REASONS = new Map([
  ["sz002467", ["网络安全", "云通信"]], ["sh600654", ["网络安全", "安防"]], ["sh600850", ["数据安全", "央企"]],
  ["sh600776", ["AI安全", "通信"]], ["sz002368", ["数据安全", "国资云"]],
]);
const handToAgent = async (lines, themeId) => {
  const given = await lines.decide([{ kind: "theme.link", themeId, owner: "agent", why: "12-17 所有者让交给 agent" }], OWNER);
  assert.equal(given.applied, 1, JSON.stringify(given.refused));
};

test("a theme handed to the agent follows the day's limit-ups by its own words while its line has no tag", async (t) => {
  const { lines, themes } = await setup(t, { seed: [CYBER], reasons: CYBER_REASONS });
  await lines.bootstrap();
  await handToAgent(lines, CYBER.id);
  await lines.look({ date: DATE, stocks: CYBER_POOL, at: T1 });
  const now = themes.list()[0];
  assert.deepEqual(now.cores.map((m) => m.name), ["二六三", "中安科", "电科数字", "东方通信"]);
  assert.deepEqual(now.followers.map((m) => m.name), ["太极股份", "绿盟科技"]);
  // The notes the session wrote stay with their stocks.
  assert.equal(now.cores[0].role, "12-17 8天6板，09:55 封");
  assert.equal(now.followers[1].role, "12-17 炸板；AI安全，摸过 20cm 没封住");
  assert.equal(lines.state().themes.get(CYBER.id).owner, "agent");
  assert.ok(lines.changes(DATE).some((c) => c.text === "题材“网络安全·AI安全”换了成员：加 中安科、电科数字、东方通信、太极股份"));
});

test("a handed theme whose words found no limit-up for five closed days is retired; one day with one keeps it", async (t) => {
  const quietDays = (hitOn = null) => {
    const days = new Map(CLOSED.map((d) => [d, { up: { sz000001: { s: 1, r: d === hitOn ? "数据安全+国资云" : "别的+题材" } }, reasons: true }]));
    return { days: () => days, reasonsOf: (date) => (days.has(date) ? new Map([["sz000001", days.get(date).up.sz000001.r.split("+")]]) : null) };
  };
  {
    const { lines, themes } = await setup(t, { seed: [CYBER], reasons: new Map(), dayBook: quietDays() });
    await lines.bootstrap();
    await handToAgent(lines, CYBER.id);
    await lines.look({ date: DATE, stocks: POOL.map((s) => ({ ...s, reasons: ["别的"] })), at: T1 });
    assert.deepEqual(themes.list(), []);
    assert.ok(lines.changes(DATE).some((c) => c.text === "撤掉题材“网络安全·AI安全”：这条线连续 5 个交易日没有涨停。"));
  }
  const { lines, themes } = await setup(t, { seed: [CYBER], reasons: new Map(), dayBook: quietDays("2026-12-09") });
  await lines.bootstrap();
  await handToAgent(lines, CYBER.id);
  await lines.look({ date: DATE, stocks: POOL.map((s) => ({ ...s, reasons: ["别的"] })), at: T1 });
  assert.deepEqual(themes.list().map((x) => x.id), [CYBER.id]);
});

test("the owner's own theme is not moved by its words: only lines' tags append to it", async (t) => {
  const { lines, themes } = await setup(t, { seed: [CYBER], reasons: CYBER_REASONS });
  await lines.bootstrap();
  await lines.look({ date: DATE, stocks: CYBER_POOL, at: T1 });
  assert.deepEqual(themes.list()[0], { ...themes.list()[0], cores: CYBER.cores, followers: CYBER.followers });
  assert.deepEqual(lines.changes(DATE), []);
});

test("a line no tag is bound to is never counted quiet: its agent theme stays", async (t) => {
  // The bootstrap line of an industry theme, its stocks limiting up every day under tags no line has.
  const seed = [theme("auto-20261205-01", "游戏Ⅱ", ["sz000409"], "2026-12-05 收盘后自动加的：游戏Ⅱ")];
  const record = { up: { sz000409: { s: 1, b: 0, f: null, l: null, t: null, r: ["网络游戏"] } }, reasons: true };
  const dayBook = { days: () => new Map(CLOSED.map((d) => [d, record])), reasonsOf: (date) => (CLOSED.includes(date) ? new Map([["sz000409", ["网络游戏"]]]) : null) };
  const { lines, themes } = await setup(t, { seed, dayBook });
  await lines.bootstrap();
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(themes.list().map((x) => x.id), ["auto-20261205-01"]);
  assert.equal(lines.changes(DATE).some((c) => c.text.startsWith("撤掉题材")), false);
});

test("a closed day's kept reasons come before asking", async (t) => {
  const dayBook = { days: () => new Map(), reasonsOf: (date) => (date === DATE ? new Map(DEEPSEEK) : null) };
  const { lines, asked } = await setup(t, { dayBook, reasons: new Map() });
  await namedLine(lines);
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.equal(look.lines.find((l) => l.lineId === "l1").limitUpCount, 5);
  assert.deepEqual(asked, []);
});

test("reasons the pool carries count with the asked ones", async (t) => {
  const { lines } = await setup(t, { reasons: new Map() });
  await namedLine(lines);
  const look = await lines.look({ date: DATE, stocks: POOL.map((s) => ({ ...s, reasons: ["DeepSeek概念"] })), at: T1 });
  assert.equal(look.basis, "reason");
  assert.equal(look.lines.find((l) => l.lineId === "l1").outcome, "added");
});

test("with no reasons at all the list is not touched", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const seed = [theme("auto-20261205-01", "游戏Ⅱ", ["sz000409"], "2026-12-05 收盘后自动加的：游戏Ⅱ")];
  const { lines, themes, records } = await setup(t, { seed, reasons: new Map(), dayBook: fakeDayBook(CLOSED), namer });
  await lines.bootstrap();
  const before = themes.list();
  const count = records().length;
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const look = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.closeDay({ date: DATE, stocks: POOL, at: T3 });
  await lines.settled();
  assert.equal(look.basis, "industry");
  assert.ok(look.lines.length > 0);
  assert.ok(look.lines.every((l) => l.outcome === "none" && l.themeId === null));
  assert.deepEqual(themes.list(), before);
  assert.equal(records().length, count);
  assert.equal(calls.length, 0);
});

test("looks that run at once do not write the same change twice", async (t) => {
  const { lines } = await setup(t, { slow: true });
  await namedLine(lines);
  await Promise.all([lines.look({ date: DATE, stocks: POOL, at: T1 }), lines.look({ date: DATE, stocks: POOL, at: T2 }), lines.look({ date: DATE, stocks: POOL, at: T4 })]);
  assert.equal(lines.changes(DATE).filter((c) => c.text === "新建题材“国产算力”").length, 1);
});

test("an agent theme deleted by hand is the owner's and is not made again", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  themes.remove("line-l1");
  const look = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.look({ date: DATE, stocks: POOL, at: T3 });
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  assert.equal(look.lines.find((l) => l.lineId === "l1").outcome, "none");
  assert.equal(lines.state().themes.get("line-l1").owner, "owner");
  const texts = lines.changes(DATE).map((c) => c.text);
  assert.equal(texts.filter((x) => x === "新建题材“国产算力”").length, 1);
  assert.equal(texts.filter((x) => x === "题材“国产算力”你改过，以后归你管").length, 1);
});

test("decide takes lines and tags only, from the model or the owner", async (t) => {
  const { lines, records } = await setup(t);
  const change = { kind: "theme.change", themeId: "line-l1", lineId: null, action: "create", before: null, after: theme("line-l1", "假的", ["sh600797"]) };
  const link = { kind: "theme.link", themeId: "x", lineId: "l1", owner: "owner" };
  const result = await lines.decide([line("l1", "国产算力"), change, link], { by: "model", run: "r" });
  assert.equal(result.applied, 1);
  assert.deepEqual(result.refused.map((r) => [r.decision.kind, r.reason]), [["theme.change", "题材的归属和改动只由规则来记。"], ["theme.link", "题材的归属和改动只由规则来记。"]]);
  assert.equal(records().length, 1);
  await assert.rejects(lines.decide([line("l2", "x")], { by: "rule" }), { name: "TypeError" });
  assert.equal(records().length, 1);
});

test("the pool's own reasons are added to the kept ones, not put in their place", async (t) => {
  const { lines } = await setup(t);
  await namedLine(lines);
  const stocks = POOL.map((s, i) => (i === 0 ? { ...s, reasons: ["deepseek 概念", "算力"] } : s));
  const look = await lines.look({ date: DATE, stocks, at: T1 });
  assert.equal(look.lines.find((l) => l.lineId === "l1").limitUpCount, 5);
  assert.equal(look.lines.find((l) => l.candidate && l.tag === "算力").limitUpCount, 1);
});

test("an owner theme of a merged line moves to the line it went into", async (t) => {
  const seed = [theme("mine", "我的算力", ["sh600797"])];
  const { lines, themes } = await setup(t, { seed });
  await lines.bootstrap();
  const old = lines.state().themes.get("mine").lineId;
  await lines.decide([line("l1", "国产算力"), bind("DeepSeek概念", "l1"), { kind: "line.merge", from: old, into: "l1" }], OWNER);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(lines.state().themes.get("mine"), { lineId: "l1", owner: "owner" });
  assert.equal(themes.list().length, 1);
  assert.ok(lines.changes(DATE).some((c) => c.text === "题材“我的算力”改挂到“国产算力”这条线上"));
});

// The namer of line-model.mjs on a fake model: the lines service is handed over by a getter.
function modelNamer(output, asked = []) {
  let service = null;
  const model = { request: async (input) => { asked.push(input); return { status: "done", run: "run-1", output }; } };
  const namer = createNamer({ model, lines: () => service, newId: () => "a1b2c3d4e5f6" });
  return { namer, asked, attach: (lines) => { service = lines; } };
}
// Four stocks carry DeepSeek概念, the fifth another tag.
const FOUR = new Map([...DEEPSEEK].map(([symbol, tags]) => [symbol, symbol === "sh603496" ? ["游戏"] : tags]));

test("named by the model, a candidate becomes a line with its theme at the next look", async (t) => {
  const output = { candidates: [
    { id: "c1", decision: "continues", lineId: "l1", events: [], tags: ["DeepSeek概念"], why: "和国产算力是同一批股票", evidence: ["c1", "l:l1"] },
  ], merges: [], renames: [] };
  const wired = modelNamer(output);
  const { lines, themes } = await setup(t, { namer: wired.namer, reasons: FOUR });
  wired.attach(lines);
  await lines.decide([line("l1", "国产算力")], OWNER);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const look2 = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.ok(look2.lines.some((l) => l.candidate && l.tag === "DeepSeek概念"));
  await lines.settled();
  assert.equal(wired.asked.length, 1);
  assert.equal(wired.asked[0].kind, "intraday");
  assert.deepEqual(wired.asked[0].evidence.candidates.map((c) => c.tag), ["DeepSeek概念"]);
  const look3 = await lines.look({ date: DATE, stocks: POOL, at: T3 });
  const named = look3.lines.find((l) => l.lineId === "l1");
  assert.equal(named.members.length, 4);
  assert.equal(named.outcome, "added");
  assert.equal(look3.lines.some((l) => l.candidate && l.tag === "DeepSeek概念"), false);
  assert.ok(themes.list().some((x) => x.id === "line-l1"));
  const bound = lines.changes(DATE).find((c) => c.text === "标签“DeepSeek概念”归到“国产算力”");
  assert.equal(bound.by, "model");
  assert.equal(bound.run, "run-1");
});

test("a line the model makes gets a short id and its theme at the next look", async (t) => {
  const output = { candidates: [
    { id: "c1", decision: "new", name: "国产算力", catalyst: "国产大模型带动算力", events: [], tags: ["DeepSeek概念"], why: "新的一批", evidence: ["c1"] },
  ], merges: [], renames: [] };
  const wired = modelNamer(output);
  const { lines, themes } = await setup(t, { namer: wired.namer, reasons: FOUR });
  wired.attach(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.settled();
  assert.equal(lines.state().lines.get("a1b2c3d4e5f6").name, "国产算力");
  const look3 = await lines.look({ date: DATE, stocks: POOL, at: T3 });
  const made = look3.lines.find((l) => l.lineId === "a1b2c3d4e5f6");
  assert.equal(made.outcome, "added");
  assert.equal(made.themeId, "line-a1b2c3d4e5f6");
  assert.ok(themes.list().some((x) => x.id === "line-a1b2c3d4e5f6" && x.name === "国产算力"));
  assert.ok(lines.changes(DATE).some((c) => c.text === "新建一条线：国产算力" && c.by === "model" && c.run === "run-1"));
});

// An ask of the day's reasons that never answers (a Tonghuashun gate busy with top-ups).
const stuckBook = (known = new Map()) => ({
  reasonsFor: () => new Promise(() => {}),
  knownFor: (date, stocks) => new Map([...known].filter(([symbol]) => stocks.some((s) => s.symbol === symbol))),
});
const within = (promise, ms) => Promise.race([promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`not within ${ms} ms`)), ms))]);

test("a look waits for a slow reason ask only so long, then groups by what the book already holds", async (t) => {
  const logged = [];
  const { lines } = await setup(t, { reasonBook: stuckBook(DEEPSEEK), askTimeoutMs: 30, log: (line) => logged.push(line) });
  await namedLine(lines);
  const look = await within(lines.look({ date: DATE, stocks: POOL, at: T1 }), 1000);
  assert.equal(look.basis, "reason");
  assert.equal(look.lines.find((l) => l.lineId === "l1").outcome, "added");
  await within(lines.look({ date: DATE, stocks: POOL, at: T2 }), 1000);
  assert.equal(logged.filter((line) => line.includes("涨停原因这次问得慢")).length, 1, "said once a day");
});

test("an undo is not held up by a look waiting on a slow reason ask", async (t) => {
  const { lines, themes } = await setup(t, { reasonBook: stuckBook(DEEPSEEK), askTimeoutMs: 300 });
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const made = lines.changes(DATE).find((c) => c.text === "新建题材“国产算力”");
  const waiting = lines.look({ date: DATE, stocks: POOL, at: T2 });
  await within(lines.undo(made.id), 150);
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  await waiting;
});

test("an Eastmoney pool (no reasons of its own) hands the namer members carrying the book's tags", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const reasons = new Map(POOL.map((x) => [x.symbol, ["DeepSeek概念", "算力租赁"]]));
  const { lines } = await setup(t, { namer, reasons });
  await lines.decide([line("l1", "国产算力"), bind("算力租赁", "l1")], OWNER);
  await lines.closeDay({ date: DATE, stocks: POOL.map((x) => ({ ...x, reasons: [] })), at: "2026-12-14T07:10:00.000Z" });
  await lines.settled();
  assert.equal(calls.length, 1);
  const [candidate] = calls[0].candidates;
  assert.equal(candidate.tag, "DeepSeek概念");
  assert.deepEqual(candidate.members[0].reasons, ["DeepSeek概念", "算力租赁"]);
  const evidence = buildNamingEvidence({ date: DATE, at: calls[0].at, candidates: calls[0].candidates, state: calls[0].state });
  const answer = { candidates: [{ id: "c1", decision: "continues", lineId: "l1", tags: ["DeepSeek概念", "算力租赁"], why: "同一批股票", evidence: ["c1", "l:l1"] }] };
  assert.deepEqual(validateNaming(answer, evidence).candidates[0].tags, ["DeepSeek概念", "算力租赁"], "the sibling tag is the members' own");
});

test("what the closing review the morning after changed is filed under the trading day it is about", async (t) => {
  const FRIDAY = "2026-12-11";
  const SATURDAY_MORNING = "2026-12-11T23:30:00.000Z"; // 07:30 Saturday in Beijing
  const { lines, records } = await setup(t);
  await lines.decide([line("l1", "国产算力"), bind("DeepSeek概念", "l1")], { ...OWNER, day: FRIDAY });
  await lines.look({ date: FRIDAY, stocks: POOL, at: SATURDAY_MORNING });
  const made = lines.changes(FRIDAY).find((c) => c.text === "新建题材“国产算力”");
  assert.ok(made, "the theme the review made is Friday's");
  assert.ok(lines.changes(FRIDAY).some((c) => c.text === "新建一条线：国产算力"), "a decision with a day is filed under it");
  assert.deepEqual(lines.changes("2026-12-12"), []);
  assert.equal(records().find((r) => r.id === made.id).day, FRIDAY);
  await lines.undo(made.id);
  assert.ok(lines.changes(FRIDAY).some((c) => c.text === "撤回：新建题材“国产算力”"), "the undo is shown beside it");
  assert.deepEqual(lines.changes(DATE), []);
});

test("a full list is recorded once a trading day, by the day looked at", async (t) => {
  const seed = Array.from({ length: 16 }, (_, i) => theme(`full-${i}`, `题材${i}`, [`sh60${String(1000 + i)}`]));
  const { lines } = await setup(t, { seed });
  await namedLine(lines);
  await lines.look({ date: "2026-12-11", stocks: POOL, at: "2026-12-11T23:30:00.000Z" });
  await lines.look({ date: "2026-12-11", stocks: POOL, at: "2026-12-12T01:00:00.000Z" });
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const full = (day) => lines.changes(day).filter((c) => c.text.startsWith("“国产算力”没放进名单"));
  assert.equal(full("2026-12-11").length, 1);
  assert.equal(full(DATE).length, 1);
});

// --- An answer's ignition and catalysts; the owner's adoption ------------------

const news = (time, title, url) => ({ time, title, url });
const RESOLVED = {
  ignition: {
    kind: "picked", date: "2026-11-30", driver: "周末发布量子算力政策，周一板块集体涨停", notFound: false,
    news: [
      news("2026-11-29 20:00", "量子算力政策发布，明确三年目标和配套资金安排，多地跟进出台细则", "https://example.com/n1"),
      news("2026-11-30 08:00", "不是 https 的快讯", "http://example.com/n2"),
    ],
  },
  catalysts: [{ date: "2026-12-05", text: "量子通信干线二期开工", news: [news("2026-12-05 09:00", "干线二期开工", "https://example.com/n3")] }],
  stocks: [
    { symbol: "sh600797", name: "浙大网新", identity: "总龙", suffix: null, since: "2026-12-01", basis: [], watch: null },
    { symbol: "sz000409", name: "云鼎科技", identity: "补涨龙", suffix: "已断板", since: "2026-12-08", basis: [], watch: null },
  ],
  stage: { pick: "还在走", events: [] },
  conclusion: "总龙还在走。",
  unclear: [],
};
const QUANTUM = theme("quantum", "量子科技", ["sz002268"]);

// The ledger with an owner's theme (量子科技) and line l1 with the agent's theme line-l1.
async function answerSetup(t) {
  const ready = await setup(t, { seed: [QUANTUM] });
  await ready.lines.bootstrap();
  await namedLine(ready.lines);
  await ready.lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.equal(ready.lines.state().themes.get("line-l1").owner, "agent");
  assert.equal(ready.lines.state().themes.get("quantum").owner, "owner");
  const kept = ready.answers.add({ lineId: "l1", lineName: "国产算力", day: DATE, run: "run1", themeIds: ["line-l1", "quantum"], resolved: RESOLVED, evidenceSummary: {} });
  return { ...ready, answerId: kept.id };
}
const themeOf = (themes, id) => themes.list().find((x) => x.id === id);
const rolesOf = (theme) => [...theme.cores, ...theme.followers].map((m) => `${m.symbol}:${m.role}`);

test("applyAnswer writes the ignition of an agent theme and only proposes it for an owner's", async (t) => {
  const { lines, themes, records } = await answerSetup(t);
  const quantumBefore = themeOf(themes, "quantum");
  const result = await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run1", resolved: RESOLVED,
    themes: [{ themeId: "line-l1", owner: "agent" }, { themeId: "quantum", owner: "owner" }],
  });
  assert.deepEqual(result.proposals, ["quantum"]);
  const line = lines.state().lines.get("l1");
  assert.equal(line.ignition, "2026-11-30");
  assert.equal(line.catalyst, RESOLVED.ignition.driver);
  assert.deepEqual(line.events, [{ date: "2026-12-05", what: "量子通信干线二期开工", evidence: ["干线二期开工"] }]);
  assert.deepEqual(line.links, [
    { label: [..."量子算力政策发布，明确三年目标和配套资金安排，多地跟进出台细则"].slice(0, 40).join(""), url: "https://example.com/n1" },
    { label: "干线二期开工", url: "https://example.com/n3" },
  ]);
  const agent = themeOf(themes, "line-l1");
  assert.deepEqual(agent.ignition, { date: "2026-11-30", driver: RESOLVED.ignition.driver });
  assert.deepEqual(agent.catalysts, [{ date: "2026-12-05", text: "量子通信干线二期开工" }]);
  assert.deepEqual(themeOf(themes, "quantum"), quantumBefore);
  const written = records().filter((r) => result.applied.includes(r.id));
  assert.deepEqual(written.map((r) => r.kind), ["line.ignition", "line.catalyst", "theme.change"]);
  assert.ok(written.every((r) => r.by === "model" && r.run === "run1" && r.day === DATE));
  const change = written.at(-1);
  assert.equal(change.action, "ignition");
  assert.equal(change.themeId, "line-l1");
  assert.deepEqual(change.after, agent);
  assert.ok(lines.changes(DATE).some((c) => c.text === "“国产算力”的起爆日写成 11-30"));
  assert.ok(lines.changes(DATE).some((c) => c.text === "题材“国产算力”的起爆日写成 11-30" && c.canUndo));
  // A model cannot move the line's ignition again; the theme's stays too.
  const again = await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run2", resolved: { ...RESOLVED, ignition: { ...RESOLVED.ignition, date: "2026-11-27" } },
    themes: [{ themeId: "line-l1", owner: "agent" }],
  });
  assert.equal(lines.state().lines.get("l1").ignition, "2026-11-30");
  assert.equal(themeOf(themes, "line-l1").ignition.date, "2026-11-30");
  assert.ok(!records().some((r) => again.applied.includes(r.id) && r.kind === "line.ignition"));
  // The agent keeps its theme at the next look.
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(lines.state().themes.get("line-l1").owner, "agent");
});

test("applyAnswer writes no ignition when the theme's was kept or none was found", async (t) => {
  const { lines, themes } = await answerSetup(t);
  const result = await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run1",
    resolved: { ...RESOLVED, ignition: { kind: "picked", date: "2026-11-30", driver: null, notFound: true, news: [] }, catalysts: [] },
    themes: [{ themeId: "line-l1", owner: "agent" }],
  });
  assert.deepEqual(result, { applied: [], proposals: [] });
  assert.equal(lines.state().lines.get("l1").ignition, null);
  assert.equal(themeOf(themes, "line-l1").ignition, undefined);
});

test("applyAnswer for a line without a theme writes only the line: no theme, no proposal", async (t) => {
  const { lines, themes, records } = await answerSetup(t);
  const before = themes.list();
  const result = await lines.applyAnswer({ lineId: "l1", day: DATE, run: "run1", resolved: RESOLVED, themes: [] });
  assert.deepEqual(result.proposals, []);
  assert.deepEqual(records().filter((r) => result.applied.includes(r.id)).map((r) => r.kind), ["line.ignition", "line.catalyst"]);
  assert.equal(lines.state().lines.get("l1").ignition, "2026-11-30");
  assert.deepEqual(themes.list(), before, "no theme is written");
});

test("applyAnswer never writes an identity", async (t) => {
  const { lines, themes } = await answerSetup(t);
  const before = { agent: rolesOf(themeOf(themes, "line-l1")), owner: rolesOf(themeOf(themes, "quantum")) };
  await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run1", resolved: RESOLVED,
    themes: [{ themeId: "line-l1", owner: "agent" }, { themeId: "quantum", owner: "owner" }],
  });
  assert.deepEqual(rolesOf(themeOf(themes, "line-l1")), before.agent);
  assert.deepEqual(rolesOf(themeOf(themes, "quantum")), before.owner);
  assert.ok(!rolesOf(themeOf(themes, "line-l1")).some((r) => r.endsWith("总龙")));
});

test("adopt changes one member's role and nothing else", async (t) => {
  const { lines, themes, records, answerId } = await answerSetup(t);
  const before = themeOf(themes, "line-l1");
  const saved = await lines.adopt({ themeId: "line-l1", symbol: "sz000409", identity: "补涨龙", suffix: "已断板", answerId });
  const after = themeOf(themes, "line-l1");
  assert.deepEqual(saved, after);
  const expected = structuredClone(before);
  expected.cores.find((m) => m.symbol === "sz000409").role = "补涨龙，已断板";
  assert.deepEqual(after, expected);
  const r = records().at(-1);
  assert.equal(r.kind, "theme.change");
  assert.equal(r.action, "role");
  assert.equal(r.by, "owner");
  assert.deepEqual(r.before, before);
  assert.deepEqual(r.after, after);
  assert.ok(lines.changes(DATE).some((c) => c.text === "采纳了题材“国产算力”里 云鼎科技 的身份：领涨 → 补涨龙，已断板"));
  // What is not in the answer, or not on the theme, is refused.
  await assert.rejects(lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId: "nope" }), RangeError);
  await assert.rejects(lines.adopt({ themeId: "line-l1", symbol: "sh600126", identity: "总龙", suffix: null, answerId }), RangeError);
  await assert.rejects(lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "龙头", suffix: null, answerId }), RangeError);
  await assert.rejects(lines.adopt({ themeId: "gone", symbol: "sh600797", identity: "总龙", suffix: null, answerId }), RangeError);
  await assert.rejects(lines.adopt({ themeId: "quantum", symbol: "sh600797", identity: "总龙", suffix: null, answerId }), RangeError);
  assert.deepEqual(themeOf(themes, "line-l1"), after);
});

test("adopt keeps the note after the identity", async (t) => {
  const { lines, themes, answerId } = await answerSetup(t);
  const theme = themeOf(themes, "line-l1");
  const noted = (m) => (m.symbol === "sh600797" ? { ...m, role: "用户关注核心 · 科创板" } : m);
  await themes.upsert({ ...theme, cores: theme.cores.map(noted), followers: theme.followers.map(noted) });
  await lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId });
  assert.equal(themeOf(themes, "line-l1").cores.find((m) => m.symbol === "sh600797").role, "总龙，用户关注核心 · 科创板");
});

test("after adopt the rules do not take an agent theme for hand-edited", async (t) => {
  const { lines, themes, answerId } = await answerSetup(t);
  await lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId });
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.look({ date: DATE, stocks: POOL, at: T3 });
  assert.equal(lines.state().themes.get("line-l1").owner, "agent");
  assert.equal(themeOf(themes, "line-l1").cores.find((m) => m.symbol === "sh600797").role, "总龙");
  assert.ok(!lines.changes(DATE).some((c) => c.text.endsWith("你改过，以后归你管")));
});

test("adopt is undoable", async (t) => {
  const { lines, themes, answerId } = await answerSetup(t);
  const before = themeOf(themes, "line-l1");
  await lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId });
  const adopted = lines.changes(DATE).find((c) => c.text === "采纳了题材“国产算力”里 浙大网新 的身份：领涨 → 总龙");
  assert.equal(adopted.canUndo, true);
  await lines.undo(adopted.id);
  assert.deepEqual(themeOf(themes, "line-l1"), before);
  // Undoing an adoption does not hand the agent's theme to the owner.
  assert.equal(lines.state().themes.get("line-l1").owner, "agent");
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(lines.state().themes.get("line-l1").owner, "agent");
  assert.ok(lines.changes(DATE).some((c) => c.text === "撤回：采纳了题材“国产算力”里 浙大网新 的身份：领涨 → 总龙"));
});

test("adoptIgnition writes the answer's ignition into an owner's theme, undoably", async (t) => {
  const { lines, themes, records, answerId } = await answerSetup(t);
  const before = themeOf(themes, "quantum");
  const saved = await lines.adoptIgnition({ themeId: "quantum", answerId });
  assert.deepEqual(saved.ignition, { date: "2026-11-30", driver: RESOLVED.ignition.driver });
  assert.deepEqual(themeOf(themes, "quantum"), { ...before, ignition: saved.ignition });
  const r = records().at(-1);
  assert.equal(r.kind, "theme.change");
  assert.equal(r.action, "ignition");
  assert.equal(r.by, "owner");
  const change = lines.changes(DATE).find((c) => c.text === "题材“量子科技”的起爆日写成 11-30");
  assert.ok(change);
  await lines.undo(change.id);
  assert.deepEqual(themeOf(themes, "quantum"), before);
  await assert.rejects(lines.adoptIgnition({ themeId: "quantum", answerId: "nope" }), RangeError);
  await assert.rejects(lines.adoptIgnition({ themeId: "domestic", answerId }), RangeError);
});

test("an answer without a driver keeps the line's catalyst text", async (t) => {
  const { lines } = await answerSetup(t);
  assert.equal(lines.state().lines.get("l1").catalyst, "国产算力催化");
  await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run1",
    resolved: { ...RESOLVED, ignition: { kind: "picked", date: "2026-11-30", driver: null, notFound: true, news: [] } },
    themes: [{ themeId: "line-l1", owner: "agent" }],
  });
  const line = lines.state().lines.get("l1");
  assert.equal(line.catalyst, "国产算力催化");
  assert.deepEqual(line.events.map((e) => e.what), ["量子通信干线二期开工"]);
  assert.deepEqual(line.links.map((l) => l.url), ["https://example.com/n3"]);
});

test("an agent theme does not get a date other than the line's ignition", async (t) => {
  const { lines, themes } = await answerSetup(t);
  await lines.decide([{ kind: "line.ignition", lineId: "l1", date: "2026-11-27" }], OWNER);
  const result = await lines.applyAnswer({
    lineId: "l1", day: DATE, run: "run1", resolved: RESOLVED,
    themes: [{ themeId: "line-l1", owner: "agent" }],
  });
  assert.equal(lines.state().lines.get("l1").ignition, "2026-11-27");
  const agent = themeOf(themes, "line-l1");
  assert.equal(agent.ignition, undefined);
  // The catalysts still land.
  assert.deepEqual(agent.catalysts, [{ date: "2026-12-05", text: "量子通信干线二期开工" }]);
  assert.ok(result.applied.length > 0);
});

test("an adopted role survives a members change by the rules", async (t) => {
  const { lines, themes, answerId } = await answerSetup(t);
  await lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId });
  const more = [...POOL, stock("sz000628", "高新发展", 1, 93400)];
  await lines.look({ date: DATE, stocks: more.map((s) => ({ ...s, reasons: ["DeepSeek概念"] })), at: T2 });
  const theme = themeOf(themes, "line-l1");
  assert.ok([...theme.cores, ...theme.followers].some((m) => m.symbol === "sz000628"), "the rules changed the members");
  assert.equal(theme.cores.find((m) => m.symbol === "sh600797").role, "总龙");
  assert.equal(lines.state().themes.get("line-l1").owner, "agent");
});

// ---- decisions of the owner and of agent sessions (POST /api/lines/decisions) ----

const SESSION = { by: "session", run: null, why: "" };

test("a session's decisions go on the record as the session's, each with its reason, and the changes show them", async (t) => {
  const { lines, records } = await setup(t);
  const result = await lines.decide([
    { ...line("l1", "国产算力"), why: "四只涨停都写着算力" },
    { ...bind("DeepSeek概念", "l1"), why: "DeepSeek概念就是国产算力这条线" },
  ], SESSION);
  assert.equal(result.applied, 2);
  assert.deepEqual(result.records.map((r) => [r.kind, r.by]), [["line.create", "session"], ["tag.bind", "session"]]);
  assert.ok(records().every((r) => r.by === "session" && r.run === null));
  assert.deepEqual(lines.changes(DATE).map((c) => [c.text, c.why, c.by, c.canUndo]), [
    ["新建一条线：国产算力", "四只涨停都写着算力", "session", false],
    ["标签“DeepSeek概念”归到“国产算力”", "DeepSeek概念就是国产算力这条线", "session", true],
  ]);
  // Undone by the owner, the tag is fixed against the session as against the model.
  await lines.undo(lines.changes(DATE).find((c) => c.text.startsWith("标签")).id);
  const again = await lines.decide([{ ...bind("DeepSeek概念", "l1"), why: "再试一次" }], SESSION);
  assert.deepEqual(again.refused.map((r) => r.reason), ["这个标签的归属你撤回过，agent 不能再改。"]);
});

test("a new line without an id gets a short one", async (t) => {
  const { lines } = await setup(t);
  const { kind, line: body } = line(undefined, "量子科技");
  delete body.id;
  const result = await lines.decide([{ kind, line: body, why: "新线" }], SESSION);
  assert.equal(result.applied, 1);
  const id = result.records[0].line.id;
  assert.match(id, /^[a-z0-9]{1,12}$/);
  assert.equal(lines.state().lines.get(id).name, "量子科技");
});

test("a listed theme is handed to the agent and back; the model cannot, and no other theme decision is taken", async (t) => {
  const { lines, records, themes } = await setup(t, { seed: [theme("jepa", "JEPA", ["sh600797"])] });
  await lines.bootstrap();
  const lineId = lines.state().themes.get("jepa").lineId;
  const given = await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "agent", why: "所有者点名的题材，交给 agent 跟" }], SESSION);
  assert.deepEqual([given.applied, given.refused], [1, []]);
  assert.deepEqual(lines.state().themes.get("jepa"), { lineId, owner: "agent" });
  const handed = records().at(-1);
  assert.deepEqual([handed.kind, handed.by, handed.themeName, handed.lineId, handed.owner], ["theme.link", "session", "JEPA", lineId, "agent"]);
  assert.deepEqual(handed.theme, themes.list()[0], "the theme as it stood, for the hand-edit check");
  assert.deepEqual(lines.changes(DATE).map((c) => [c.text, c.why, c.by, c.canUndo]), [
    ["题材“JEPA”交给 agent 管", "所有者点名的题材，交给 agent 跟", "session", true],
  ]);
  // Handed over again: nothing to do.
  assert.deepEqual(await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "agent", why: "再交一次" }], SESSION), { applied: 0, refused: [], records: [] });

  const count = records().length;
  const notListed = { kind: "theme.link", themeId: "nope", owner: "agent", why: "x" };
  const otherLine = { kind: "theme.link", themeId: "jepa", owner: "owner", lineId: "elsewhere", why: "x" };
  const change = { kind: "theme.change", themeId: "jepa", lineId, action: "rename", before: null, after: null, why: "x" };
  const refused = await lines.decide([notListed, otherLine, change], SESSION);
  assert.deepEqual(refused.refused.map((r) => [r.decision, r.reason]), [
    [notListed, "名单里没有这个题材，刷新页面后再试。"],
    [otherLine, "交给谁管只改归谁管，不改题材挂在哪条线上。"],
    [change, "题材的归属和改动只由规则来记。"],
  ]);
  const byModel = await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "owner" }], MODEL);
  assert.deepEqual(byModel.refused.map((r) => r.reason), ["题材的归属和改动只由规则来记。"]);
  assert.equal(records().length, count);

  // The owner takes it back himself: from then on no session hands it over.
  await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "owner", why: "我自己管" }], OWNER);
  assert.equal(lines.changes(DATE).at(-1).text, "题材“JEPA”收回给你管");
  const blocked = await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "agent", why: "再交给 agent" }], SESSION);
  assert.deepEqual(blocked.refused.map((r) => r.reason), ["这个题材归谁管是你定的，agent 不能再改。"]);
});

test("a theme put on the list since the last look gets its line before it is handed over", async (t) => {
  const { lines, themes } = await setup(t);
  await lines.bootstrap();
  await themes.upsert(theme("jepa", "JEPA", ["sh600797"]));
  const given = await lines.decide([{ kind: "theme.link", themeId: "jepa", owner: "agent", why: "会话刚加的题材交给 agent" }], SESSION);
  assert.equal(given.applied, 1);
  const link = lines.state().themes.get("jepa");
  assert.equal(link.owner, "agent");
  assert.equal(lines.state().lines.get(link.lineId).name, "JEPA");
});

test("a decision's origin goes on its record; the model binds by the word only for a new word", async (t) => {
  const { lines, records } = await setup(t);
  const origin = { kind: "newWord", word: "JEPA", record: "w1" };
  const result = await lines.decide([
    { ...line("lj", "JEPA·世界模型"), origin, why: "新题材" },
    { ...bind("JEPA", "lj"), origin },
    { ...bind("JEPA", "lj"), match: "word", origin },
    { ...bind("算力", "lj"), match: "word" },
  ], { by: "model", run: "run-1", why: "收盘后起名" });
  assert.equal(result.applied, 3);
  assert.deepEqual(result.refused.map((r) => r.reason), ["按词归只由宿主给新词记，或者由你定。"]);
  assert.deepEqual(records().slice(-3).map((r) => [r.kind, r.match ?? null, r.origin?.word ?? null]), [["line.create", null, "JEPA"], ["tag.bind", null, "JEPA"], ["tag.bind", "word", "JEPA"]]);
  assert.equal(records().at(-3).why, "新题材");
});

// ---- the new words after the close, handed to the closing round ----

const wordRun = (words, id = "w1") => ({ v: 1, kind: "run", id, at: "2026-12-14T12:10:00.000Z", date: DATE, slot: "preclose", kplAt: "2026-12-14T12:10:00.000Z",
  result: { words: words.map((word) => ({ word, merged: [], kpl: 2, ths: 0, regular: false,
    holders: [{ code: "600797", name: "浙大网新", bj: false, from: ["kpl"], quote: `x;${word}`, tags: [] }, { code: "000409", name: "云鼎科技", bj: false, from: ["kpl"], quote: null, tags: [] }] })), earlier: [] } });

test("the closing round hands the new words after the regular candidates; with none regular it still goes", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); return { status: "done" }; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const asked = [];
  const { lines } = await setup(t, { namer, reasons, deps: { newWordsOf: (date) => { asked.push(date); return { record: wordRun(["JEPA", "香精"]), earlier: [] }; } } });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.deepEqual(asked, [DATE]);
  assert.deepEqual(calls[0].candidates.map((c) => [c.tag, Boolean(c.newWord)]), [["量子科技", false], ["JEPA", true], ["香精", true]]);
  // Only new words: the round still opens.
  const only = await setup(t, { namer, reasons: new Map(), deps: { newWordsOf: () => ({ record: wordRun(["JEPA"]), earlier: [] }) } });
  await only.lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await only.lines.settled();
  assert.deepEqual(calls[1].candidates.map((c) => c.tag), ["JEPA"]);
  // Handed once a day.
  await only.lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await only.lines.settled();
  assert.equal(calls.length, 2);
});

test("the new words cannot be read: the regular candidates go alone, said once", async (t) => {
  const calls = [];
  const logged = [];
  const namer = { name: async (input) => { calls.push(input); return { status: "done" }; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, reasons, log: (line) => logged.push(line), deps: { newWordsOf: () => { throw new Error("读不出"); } } });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.deepEqual(calls[0].candidates.map((c) => c.tag), ["量子科技"]);
  assert.ok(logged.some((line) => line.includes("盘后新词没交上") && line.includes("读不出")));
});

test("a naming that failed is tried again with the new words worked out again from the same run, not read again", async (t) => {
  const timers = manualTimers();
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); return { status: calls.length === 1 ? "failed" : "done" }; } };
  let reads = 0;
  const { lines } = await setup(t, { namer, timers, reasons: new Map(), now: EVENING, deps: { newWordsOf: () => { reads += 1; return { record: wordRun(["JEPA", "香精"]), earlier: [] }; } } });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  // Meanwhile the owner put JEPA on a line.
  await lines.decide([line("lj", "JEPA"), bind("JEPA", "lj")], OWNER);
  timers.fire();
  await lines.settled();
  assert.equal(reads, 1);
  assert.deepEqual(calls.map((c) => c.candidates.map((g) => g.tag)), [["JEPA", "香精"], ["香精"]]);
});

test("the day's changes say which came of a new word; wordOrigins knows what the model made of each word", async (t) => {
  const { lines } = await setup(t);
  const origin = (word) => ({ kind: "newWord", word, record: "w1" });
  await lines.decide([
    { ...line("lj", "JEPA·世界模型"), origin: origin("JEPA") },
    { ...bind("JEPA", "lj"), match: "word", origin: origin("JEPA") },
    { ...line("lx", "消费"), why: "x" },
    { ...bind("香精", "lx"), origin: origin("香精") },
    { kind: "tag.generic", tag: "卷烟纸", origin: origin("卷烟纸") },
  ], { by: "model", run: "run-1", why: "收盘后起名" });
  const shown = lines.changes(DATE);
  assert.deepEqual(shown.map((c) => c.origin?.word ?? null), ["JEPA", "JEPA", null, "香精", "卷烟纸"]);
  assert.deepEqual(shown[0].origin, { kind: "newWord", word: "JEPA" });
  assert.deepEqual([...lines.wordOrigins()], [["jepa", { created: true }], ["香精", { created: false }], ["卷烟纸", { created: false }]]);
  // An undone line is no longer made of the word.
  await lines.undo(shown[1].id);
  await lines.undo(shown[0].id);
  assert.equal(lines.wordOrigins().has("jepa"), false);
});

test("a look during the session carries the hint of Tonghuashun's new words; one after the close does not ask", async (t) => {
  const asked = [];
  const hint = (input) => { asked.push(input); return [{ word: "JEPA", count: 2 }]; };
  const { lines } = await setup(t, { deps: { hint } });
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(look.newWords, [{ word: "JEPA", count: 2 }]);
  assert.equal(asked[0].date, DATE);
  assert.ok(asked[0].tags instanceof Map && Array.isArray(asked[0].themes) && asked[0].state);
  const late = await lines.look({ date: DATE, stocks: POOL, at: "2026-12-14T08:00:00.000Z" });
  assert.equal(late.newWords, undefined);
  assert.equal(asked.length, 1);
  const broken = await setup(t, { deps: { hint: () => { throw new Error("x"); } } });
  assert.equal((await broken.lines.look({ date: DATE, stocks: POOL, at: T1 })).newWords, undefined);
});

test("a new word that is also today's regular candidate (the same tag) is handed once, as the regular one", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); return { status: "done" }; } };
  const reasons = new Map([["sh600797", ["JEPA"]], ["sz000409", ["JEPA"]], ["sh600126", ["JEPA"]]]);
  const { lines } = await setup(t, { namer, reasons, deps: { newWordsOf: () => ({ record: wordRun(["JEPA", "香精"]), earlier: [] }) } });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.deepEqual(calls[0].candidates.map((c) => [c.tag, Boolean(c.newWord)]), [["JEPA", false], ["香精", true]]);
});

// ---- stage 3 (2026-12-18, the owner): a new word the model made a line gets its theme the day the line is on the main tier ----

const wordRunOn = (date, words, id = "w1") => ({ ...wordRun(words, id), date });
// A namer standing in for the model: each new word handed over becomes a new line (as decisionsOf writes it).
function wordNamer(get, { judge = "new" } = {}) {
  const calls = [];
  return {
    calls,
    name: async (input) => {
      calls.push(input);
      const decisions = [];
      input.candidates.filter((c) => c.newWord).forEach((c, i) => {
        const origin = { kind: "newWord", word: c.tag, record: c.newWord.record };
        const lineId = judge === "new" ? `n${i}` : judge;
        if (judge === "new") decisions.push({ kind: "line.create", line: { id: lineId, name: `${c.tag}·新线`, catalyst: "据涨停原因说，有新催化。", events: [], links: [{ label: "新浪", url: "https://finance.sina.com.cn/x" }], pending: false }, origin });
        decisions.push({ kind: "tag.bind", tag: c.tag, lineId, origin }, { kind: "tag.bind", tag: c.tag, lineId, match: "word", origin });
      });
      await get().decide(decisions, { by: "model", run: "run-1", why: "收盘后起名", day: input.date });
      return { status: "done", run: "run-1" };
    },
  };
}
// `reasons` is read at each ask: set the next day's tags on it after the evening.
async function wordSetup(t, { words = ["JEPA"], date = DATE, seed = [], judge, now = EVENING, dayBook = null, reasons = new Map(), log } = {}) {
  let made;
  const namer = wordNamer(() => made.lines, { judge });
  made = await setup(t, { seed, namer, now, dayBook, reasons, log, deps: { newWordsOf: (day) => (day === date ? { record: wordRunOn(date, words), earlier: [] } : null) } });
  return { ...made, namer, reasons };
}
const sixteen = () => Array.from({ length: 16 }, (_, i) => theme(`t${i}`, `题材${i}`, [`sh6010${String(i).padStart(2, "0")}`]));
const newWordThemes = (themes) => themes.list().filter((x) => x.id.startsWith("line-n"));
const NEXT = "2026-12-15";
const at = (hhmm) => `${NEXT}T${hhmm}:00.000Z`;
// The next day the word's line is on the main tier: three of its limit-ups, the first on three boards.
const MAIN_TIER = [{ ...POOL[0], streak: 3 }, { ...POOL[1], streak: 2 }, POOL[2]];
const onMainTier = (made, word = "JEPA", stocks = MAIN_TIER) => { for (const s of stocks) made.reasons.set(s.symbol, [`${word}世界模型`]); return stocks; };
async function evening(made, date = DATE) {
  await made.lines.closeDay({ date, stocks: POOL, at: EVENING });
  await made.lines.settled();
}

test("the closing round's new line of a new word gets no theme that evening: it waits for the main tier", async (t) => {
  const made = await wordSetup(t);
  await evening(made);
  assert.deepEqual(newWordThemes(made.themes), []);
  assert.equal(made.records().some((r) => r.kind === "theme.change" || r.kind === "theme.noRoom"), false);
  assert.deepEqual(made.lines.wordOrigins().get("jepa"), { created: true });
  // A look that evening, the line below the main tier: still none.
  await made.lines.look({ date: DATE, stocks: POOL, at: "2026-12-14T13:00:00.000Z" });
  assert.deepEqual(newWordThemes(made.themes), []);
});

test("the day the new word's line is on the main tier it gets its theme, with the word's keywords and note, filed under that day", async (t) => {
  const made = await wordSetup(t);
  await evening(made);
  await made.lines.look({ date: NEXT, stocks: onMainTier(made), at: at("02:00") });
  const [theme] = newWordThemes(made.themes);
  assert.equal(theme?.id, "line-n0");
  assert.equal(theme.name, "JEPA·新线");
  assert.deepEqual(theme.cores.map((m) => [m.name, m.role]), [["浙大网新", "领涨"], ["云鼎科技", "领涨"], ["杭钢股份", "领涨"]]);
  assert.ok(theme.description.startsWith(`${NEXT} 盘中自动加的：据涨停原因说，有新催化。出处：12-14 的盘后新词，开盘啦口径的涨停原因里 2 家带“JEPA”`), theme.description);
  assert.ok(theme.description.endsWith("原因是别人写的，没核实。"));
  assert.deepEqual(theme.reasonWords, ["JEPA"]);
  const last = made.records().at(-1);
  assert.deepEqual([last.kind, last.action, last.by, last.day, last.origin?.word, last.why],
    ["theme.change", "create", "rule", NEXT, "JEPA", "这条线今天是主线（龙头 浙大网新 3 板，涨停 3 家），还没有题材。"]);
  assert.equal(made.lines.state().themes.get("line-n0").owner, "agent");
  const shown = made.lines.changes(NEXT).find((c) => c.text === "新建题材“JEPA·新线”");
  assert.deepEqual([shown?.origin?.word, shown?.canUndo], ["JEPA", true]);
  assert.deepEqual(made.lines.wordOrigins().get("jepa"), { created: true, theme: { id: "line-n0", name: "JEPA·新线" } });
  // One theme for the line: the next looks make no other.
  await made.lines.look({ date: NEXT, stocks: MAIN_TIER, at: at("02:03") });
  assert.equal(newWordThemes(made.themes).length, 1);
});

test("two new words' lines on the main tier the same day both get their themes: no cap of one a word's day any more", async (t) => {
  const made = await wordSetup(t, { words: ["JEPA", "香精"] });
  await evening(made);
  const other = [{ ...POOL[3], streak: 4 }, { ...POOL[4], streak: 2 }, stock("sz000001", "平安银行", 1)];
  await made.lines.look({ date: NEXT, stocks: [...onMainTier(made), ...onMainTier(made, "香精", other)], at: at("02:00") });
  assert.deepEqual(newWordThemes(made.themes).map((x) => x.name).sort(), ["JEPA·新线", "香精·新线"]);
});

test("a word joined to a line, or a line someone else made of it, gets the line's regular theme at the main tier; an undone or deleted one is not made again", async (t) => {
  const joined = await wordSetup(t, { judge: "l1" });
  await joined.lines.decide([line("l1", "国产算力")], OWNER);
  await evening(joined);
  await joined.lines.look({ date: NEXT, stocks: onMainTier(joined), at: at("02:00") });
  const regular = joined.themes.list().find((x) => x.id === "line-l1");
  assert.deepEqual([regular?.description, "reasonWords" in regular, joined.records().at(-1).origin], ["国产算力催化", false, undefined]);

  const owners = await wordSetup(t);
  await owners.lines.decide([{ ...line("lo", "JEPA"), origin: { kind: "newWord", word: "JEPA", record: "w1" } }, { ...bind("JEPA世界模型", "lo") }], { ...OWNER, day: DATE });
  await owners.lines.look({ date: NEXT, stocks: onMainTier(owners), at: at("02:00") });
  assert.equal(owners.themes.list().find((x) => x.id === "line-lo")?.description, "国产算力催化", "a line the owner made gets the regular theme");

  const undone = await wordSetup(t);
  await evening(undone);
  await undone.lines.look({ date: NEXT, stocks: onMainTier(undone), at: at("02:00") });
  await undone.lines.undo(undone.records().find((r) => r.kind === "theme.change" && r.action === "create").id);
  await undone.lines.look({ date: NEXT, stocks: MAIN_TIER, at: at("02:03") });
  assert.deepEqual(newWordThemes(undone.themes), []);

  const deleted = await wordSetup(t);
  await evening(deleted);
  await deleted.lines.look({ date: NEXT, stocks: onMainTier(deleted), at: at("02:00") });
  deleted.themes.remove("line-n0");
  await deleted.lines.look({ date: NEXT, stocks: MAIN_TIER, at: at("02:03") });
  assert.deepEqual(newWordThemes(deleted.themes), []);
});

test("no room at the main tier: one note a day with the word, nothing deleted; made at a later look on the main tier once there is room", async (t) => {
  const made = await wordSetup(t, { seed: sixteen() });
  await evening(made);
  for (const hhmm of ["02:00", "02:03", "02:06"]) await made.lines.look({ date: NEXT, stocks: onMainTier(made), at: at(hhmm) });
  assert.equal(made.themes.list().length, 16);
  const notes = made.records().filter((r) => r.kind === "theme.noRoom");
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0].themeId, notes[0].day, notes[0].origin?.word], ["line-n0", NEXT, "JEPA"]);
  assert.match(made.lines.wordOrigins().get("jepa").noRoom, /题材最多 16 个/);
  made.themes.remove("t3");
  await made.lines.look({ date: NEXT, stocks: [POOL[0]], at: at("02:09") });
  assert.deepEqual(newWordThemes(made.themes), [], "room, but the line below the main tier: not yet");
  await made.lines.look({ date: NEXT, stocks: MAIN_TIER, at: at("02:12") });
  assert.equal(newWordThemes(made.themes).length, 1);
  assert.equal(made.lines.wordOrigins().get("jepa").noRoom, undefined);
});

test("no room is said as a promise while the word's line is there; merged away it is 'missed'", async (t) => {
  const made = await wordSetup(t, { seed: sixteen() });
  await evening(made);
  await made.lines.look({ date: NEXT, stocks: onMainTier(made), at: at("02:00") });
  await made.lines.decide([line("lz", "别的"), { kind: "line.merge", from: "n0", into: "lz" }], OWNER);
  const merged = made.lines.wordOrigins().get("jepa");
  assert.equal(merged.noRoom, undefined);
  assert.match(merged.missed, /题材最多 16 个/);
});

test("spareThemes: the two agent themes longest without a limit-up, never seen first", async (t) => {
  const agentNote = "2026-12-14 盘中自动加的：x";
  const seed = [
    { ...theme("auto-a", "光", ["sh600001"], agentNote), reasonWords: ["光模块"] },
    { ...theme("auto-b", "存", ["sh600002"], agentNote), reasonWords: ["存储芯片"] },
    { ...theme("auto-c", "租", ["sh600003"], agentNote), reasonWords: ["算力租赁"] },
    theme("mine", "我的", ["sh600004"]),
  ];
  const days = new Map([
    ["2026-12-10", { up: { sh600009: { r: "光模块+CPO" } } }],
    ["2026-12-11", { up: { sh600008: { r: "存储芯片" } } }],
  ]);
  const dayBook = { days: () => days, reasonsOf: (d) => (days.has(d) ? new Map() : null) };
  const { lines } = await setup(t, { seed, dayBook });
  await lines.bootstrap();
  assert.deepEqual(lines.spareThemes(DATE), [{ themeId: "auto-c", name: "租", last: null }, { themeId: "auto-a", name: "光", last: "2026-12-10" }]);
});

test("a new word's theme the list refuses for another reason than room is not 'no room'", async (t) => {
  const logged = [];
  const made = await wordSetup(t, { log: (l) => logged.push(l) });
  await evening(made);
  const realUpsert = made.themes.upsert;
  made.themes.upsert = async () => { throw new RangeError("分组依据的每一条要有标题。"); };
  await made.lines.look({ date: NEXT, stocks: onMainTier(made), at: at("02:00") });
  made.themes.upsert = realUpsert;
  assert.equal(made.records().filter((r) => r.kind === "theme.noRoom").length, 0);
  assert.ok(logged.some((l) => l.includes("分组依据的每一条要有标题")));
});

// Tag families (2026-12-18).
const FAMILY_POOL = [
  stock("sz000955", "欣龙控股", 1, 93000), stock("sz002693", "双成药业", 1, 93001), stock("sz300086", "康芝药业", 1, 93002),
  stock("sz000572", "海马汽车", 1, 93003), stock("sz002320", "海峡股份", 1, 93004), stock("sh603069", "海汽集团", 1, 93005),
  stock("sh600001", "甲", 1, 93006), stock("sh600002", "乙", 1, 93007), stock("sh600003", "丙", 1, 93008),
];
const FAMILY_REASONS = new Map([
  ["sz000955", ["海南自贸港"]], ["sz002693", ["海南自贸区"]], ["sz300086", ["海南自贸港"]], ["sz000572", ["海南自贸港"]],
  ["sz002320", ["海南自贸区", "客滚运输"]], ["sh603069", ["海南国资"]],
  ["sh600001", ["储能电池"]], ["sh600002", ["储能电池"]], ["sh600003", ["储能"]],
]);
const CLOSE_AT = "2026-12-14T07:10:00.000Z";

test("the close hands a family once with all its tags, early candidates with their neighbours, and the round's others", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const { lines } = await setup(t, { namer, reasons: FAMILY_REASONS });
  await lines.closeDay({ date: DATE, stocks: FAMILY_POOL, at: CLOSE_AT });
  await lines.settled();
  assert.equal(calls.length, 1);
  const byTag = new Map(calls[0].candidates.map((g) => [g.tag, g]));
  assert.deepEqual([...byTag.keys()].sort(), ["储能电池", "海南自贸港"].sort());
  assert.deepEqual(byTag.get("海南自贸港").tags, ["海南自贸港", "海南自贸区"]);
  assert.equal(byTag.get("海南自贸港").limitUpCount, 5);
  assert.deepEqual(byTag.get("海南自贸港").neighbors.map((n) => n.tag), ["海南国资"]);
  assert.deepEqual(byTag.get("储能电池").neighbors.map((n) => n.tag), ["储能"]);
  assert.deepEqual(calls[0].others.map((o) => o.tag), ["客滚运输"]);
  // Handed: not again the same day.
  await lines.closeDay({ date: DATE, stocks: FAMILY_POOL, at: "2026-12-14T07:20:00.000Z" });
  await lines.settled();
  assert.equal(calls.length, 1);
});

test("with the neighbours off the close hands what is over the bar on its own, with no neighbours and no others", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const { lines } = await setup(t, { namer, reasons: FAMILY_REASONS, deps: { wide: false } });
  await lines.closeDay({ date: DATE, stocks: FAMILY_POOL, at: CLOSE_AT });
  await lines.settled();
  assert.deepEqual(calls[0].candidates.map((g) => g.tag), ["海南自贸港"]);
  assert.equal("neighbors" in calls[0].candidates[0], false);
  assert.deepEqual(calls[0].others, []);
});

test("a tag reading like a line's goes at the close with one stock, not counted for the line", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const reasons = new Map([["sh600797", ["海南自贸港"]], ["sz000409", ["海南自贸港"]], ["sh600126", ["海南自贸区"]]]);
  const { lines } = await setup(t, { namer, reasons, deps: { wide: false } });
  await lines.decide([line("l9", "海南自贸"), bind("海南自贸港", "l9")], OWNER);
  await lines.closeDay({ date: DATE, stocks: POOL.slice(0, 3), at: CLOSE_AT });
  await lines.settled();
  assert.deepEqual(calls[0].candidates.map((g) => [g.tag, g.limitUpCount, g.nearLine]), [["海南自贸区", 1, [{ lineId: "l9", name: "海南自贸" }]]]);
  const look = await lines.look({ date: DATE, stocks: POOL.slice(0, 3), at: CLOSE_AT });
  assert.equal(look.lines.find((l) => l.lineId === "l9").limitUpCount, 2);
});

test("a tag handed alone during the session is not handed again as part of a family", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const five = POOL.map((s) => s.symbol);
  const reasons = new Map(five.map((symbol) => [symbol, ["海南自贸港"]]));
  const { lines } = await setup(t, { namer, reasons });
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.settled();
  assert.deepEqual(calls.map((c) => c.candidates.map((g) => g.key)), [[`tag:${"海南自贸港"}`]]);
  reasons.set("sh600001", ["海南自贸区"]);
  const more = [...POOL, stock("sh600001", "甲", 1, 94000)];
  await lines.look({ date: DATE, stocks: more, at: T3 });
  await lines.look({ date: DATE, stocks: more, at: T4 });
  await lines.settled();
  assert.equal(calls.length, 1);
});

test("during the session an early candidate also needs two looks in a row", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const reasons = new Map([
    ["sh600797", ["储能电池"]], ["sz000409", ["储能电池"]], ["sh600126", ["储能"]], ["sz000818", ["储能设备"]], ["sh603496", ["储能设备"]],
  ]);
  const { lines } = await setup(t, { namer, reasons });
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  await lines.settled();
  assert.equal(calls.length, 0);
  await lines.look({ date: DATE, stocks: POOL, at: T2 });
  await lines.settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "intraday");
  assert.deepEqual(calls[0].candidates.map((g) => [g.tag, g.reach]), [["储能电池", 5]]);
});

test("a new word handed at the close is no neighbour and none of the others the same round", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); return { status: "done" }; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]], ["sz000818", ["JEPA"]], ["sh603496", ["量子"]]]);
  const { lines } = await setup(t, { namer, reasons, deps: { newWordsOf: () => ({ record: wordRun(["JEPA", "量子"]), earlier: [] }) } });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  const [regular] = calls[0].candidates;
  assert.equal(regular.tag, "量子科技");
  assert.deepEqual(regular.neighbors, []);
  assert.deepEqual(calls[0].others, []);
  assert.deepEqual(calls[0].candidates.filter((c) => c.newWord).map((c) => c.tag), ["JEPA", "量子"]);
});

// ---- 2026-12-18: themes on one line become one; a deleted theme's link is ended on record ----

const agentSeed = (id, name, symbols) => theme(id, name, symbols, `2026-12-14 盘中自动加的：${name}`);

test("a merge folds the agent's two themes on the line into one at once: the stocks go to the one kept, the other is retired, both on record", async (t) => {
  const seed = [agentSeed("auto-a", "国产算力", ["sh600797", "sz000409"]), agentSeed("auto-b", "算力租赁", ["sz000409", "sh600126"])];
  const { lines, themes } = await setup(t, { seed });
  await lines.bootstrap();
  const a = lines.state().themes.get("auto-a").lineId;
  const b = lines.state().themes.get("auto-b").lineId;
  await lines.decide([{ kind: "line.merge", from: b, into: a }], { by: "model", run: "r1", why: "同一回事" });
  assert.deepEqual(themes.list().map((x) => x.id), ["auto-a"]);
  const kept = themes.list()[0];
  assert.deepEqual(kept.cores.map((m) => m.symbol), ["sh600797", "sz000409"]);
  assert.deepEqual(kept.followers.map((m) => [m.symbol, m.role]), [["sh600126", "龙头"]], "a note not of the rules' own is kept as it was");
  const texts = lines.changes(DATE).map((c) => c.text);
  assert.ok(texts.includes("题材“国产算力”换了成员：加 股sh600126"), texts.join("\n"));
  assert.ok(texts.includes("撤掉题材“算力租赁”：和题材“国产算力”挂在同一条线“国产算力”上，并成一份，留“国产算力”。"), texts.join("\n"));
  // Undoing the retire brings it back whole, as the owner's.
  const retire = lines.changes(DATE).find((c) => c.text.startsWith("撤掉题材“算力租赁”"));
  assert.equal(retire.canUndo, true);
});

test("each look folds an agent theme sharing a line with the owner's into the owner's followers", async (t) => {
  const seed = [theme("mine", "我的算力", ["sh600797"]), agentSeed("auto-b", "算力租赁", ["sz000409", "sh600126"])];
  const { lines, themes, store } = await setup(t, { seed });
  await lines.bootstrap();
  const s = lines.state();
  // A merge written before this code (no fold then): the next look folds.
  store.appendLine(LEDGER_FILE, { v: 1, id: "old-merge", at: T1, by: "owner", run: null, why: "", evidence: [], kind: "line.merge",
    from: s.themes.get("auto-b").lineId, into: s.themes.get("mine").lineId, fromName: "算力租赁", intoName: "我的算力" });
  // Read by a service started after it (the one above keeps what it read).
  let n = 0;
  const later = createLineService({ store, themes, reasons: { reasonsFor: async () => DEEPSEEK }, now: () => new Date(NOW), newId: () => `later${++n}`, inSession: () => false });
  await later.look({ date: DATE, stocks: POOL, at: T2 });
  assert.deepEqual(themes.list().map((x) => x.id), ["mine"]);
  const mine = themes.list()[0];
  assert.deepEqual(mine.cores.map((m) => [m.symbol, m.role]), [["sh600797", "龙头"]]);
  assert.ok(["sz000409", "sh600126"].every((symbol) => mine.followers.some((m) => m.symbol === symbol)));
  assert.ok(later.changes(DATE).some((c) => c.text.startsWith("给你的题材“我的算力”追加：股sz000409、股sh600126")));
});

test("two owner's themes on one line stay; the look says they can be folded into one", async (t) => {
  const seed = [theme("mine", "国产算力", ["sh600797"]), theme("lease", "算力租赁·华为算力", ["sz000409"])];
  const { lines, themes } = await setup(t, { seed });
  await lines.bootstrap();
  const s = lines.state();
  await lines.decide([bind("DeepSeek概念", s.themes.get("mine").lineId), { kind: "line.merge", from: s.themes.get("lease").lineId, into: s.themes.get("mine").lineId }], OWNER);
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.deepEqual(themes.list().map((x) => x.id), ["mine", "lease"]);
  const found = look.lines.find((l) => l.lineId === s.themes.get("mine").lineId);
  assert.equal(found.outcome, "listed");
  assert.deepEqual(found.together, ["国产算力", "算力租赁·华为算力"]);
  assert.ok(!lines.changes(DATE).some((c) => c.text.startsWith("撤掉题材")));
});

test("a theme deleted from the list ends its link on record; its line gets no theme made again", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  await lines.look({ date: DATE, stocks: POOL, at: T1 });
  themes.remove("line-l1");
  await lines.themeDeleted("line-l1", "国产算力");
  assert.equal(lines.state().themes.has("line-l1"), false);
  assert.equal(lines.state().removed.get("line-l1").by, "owner");
  const look = await lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(themes.list().some((x) => x.id === "line-l1"), false);
  assert.equal(look.lines.find((l) => l.lineId === "l1").outcome, "none");
  const changes = lines.changes(DATE);
  const unlinked = changes.find((c) => c.text === "题材“国产算力”从名单删了，不再挂在“国产算力”这条线上");
  assert.ok(unlinked, changes.map((c) => c.text).join("\n"));
  assert.equal(unlinked.canUndo, false);
  // Not taken for a hand delete as well.
  assert.ok(!changes.some((c) => c.text === "题材“国产算力”你改过，以后归你管"));
  // A theme the ledger never linked: nothing to write.
  await lines.themeDeleted("never", "没有");
  assert.equal(lines.changes(DATE).length, changes.length);
});

test("closeSettled is false before the close round, false while answers are pending or waiting for the day book, true after", async (t) => {
  const timers = manualTimers();
  const gate = deferred();
  let landed = false;
  let failOnce = true;
  const answerer = {
    answer: async () => {
      await gate.promise;
      if (!landed) return [{ lineId: null, status: "waiting", reason: NOT_IN_DAY_BOOK }];
      if (failOnce) { failOnce = false; return [failedAnswer]; }
      return [{ lineId: "l1", status: "done", run: "r1" }];
    },
  };
  const { lines } = await setup(t, { answerer, timers, now: EVENING });
  assert.equal(lines.closeSettled(DATE), false, "no close yet");
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  assert.equal(lines.closeSettled(DATE), false, "the answers are going");
  gate.resolve();
  await lines.settled();
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000]);
  assert.equal(lines.closeSettled(DATE), false, "waiting for the day book");
  landed = true;
  timers.fire();
  await lines.settled();
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [HALF_HOUR]);
  assert.equal(lines.closeSettled(DATE), false, "a retry of the close is pending");
  timers.fire();
  assert.equal(lines.closeSettled(DATE), false, "the retry is going");
  await lines.settled();
  assert.equal(timers.pending.size, 0);
  assert.equal(lines.closeSettled(DATE), true);
  assert.equal(lines.closeSettled("2026-12-15"), false, "another day was not closed");
});

test("answersPending: a round of the date queued, going or to be tried again, whether or not the day closed", async (t) => {
  const timers = manualTimers();
  const gate = deferred();
  let tries = 0;
  const answerer = { answer: async () => {
    tries += 1;
    if (tries === 1) { await gate.promise; return [{ lineId: null, status: "waiting", reason: "还没进日线本" }]; }
    return tries === 2 ? [failedAnswer] : [{ lineId: "l1", status: "done", run: "r1" }];
  } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING });
  assert.equal(lines.answersPending(DATE), false, "nothing asked, the day not closed");
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  assert.equal(lines.answersPending(DATE), true, "going");
  assert.equal(lines.answersPending("2026-12-15"), false, "another day");
  gate.resolve();
  await lines.settled();
  assert.equal(lines.answersPending(DATE), true, "waiting for the day book");
  timers.fire();
  await lines.settled();
  assert.equal(lines.answersPending(DATE), true, "a failed line is to be asked again");
  timers.fire();
  await lines.settled();
  assert.equal(lines.answersPending(DATE), false);
});

test("closeSettled without an answerer is true once closeDay ran", async (t) => {
  const { lines } = await setup(t, { now: EVENING });
  assert.equal(lines.closeSettled(DATE), false);
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.equal(lines.closeSettled(DATE), true);
});

test("after a restart in the evening catchUp takes up the day's close: settled once its answers end", async (t) => {
  const gate = deferred();
  const answerer = { answer: async () => { await gate.promise; return [{ lineId: "l1", status: "done", run: "r1" }]; } };
  const { lines } = await setup(t, { answerer, now: EVENING, session: "real", deps: { reviewSaved: (date) => date === DATE } });
  assert.equal(lines.closeSettled(DATE), false);
  await lines.catchUp();
  assert.equal(lines.closeSettled(DATE), false, "the answers asked at start are going");
  gate.resolve();
  await lines.settled();
  assert.equal(lines.closeSettled(DATE), true);
  // Without an answerer the day is settled once catchUp took it up.
  const { lines: quiet } = await setup(t, { now: EVENING, session: "real", deps: { reviewSaved: () => true } });
  await quiet.catchUp();
  assert.equal(quiet.closeSettled(DATE), true);
});

test("closeSettled without an answerer waits for the close's naming", async (t) => {
  const gate = deferred();
  const namer = { name: async () => { await gate.promise; return { status: "done" }; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, reasons, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  assert.equal(lines.closeSettled(DATE), false, "the naming is going");
  gate.resolve();
  await lines.settled();
  assert.equal(lines.closeSettled(DATE), true);
});

test("an afternoon restart before the day's review leaves the close to closeDay: settled only once its naming and answers end", async (t) => {
  const afternoon = "2026-12-14T07:30:00.000Z"; // 15:30 Beijing, after the close, before the review
  const naming = deferred();
  const answering = deferred();
  const namer = { name: async () => { await naming.promise; return { status: "done" }; } };
  let asked = 0;
  // The answers asked at start end at once; those of the close wait.
  const answerer = { answer: async () => { asked += 1; if (asked > 1) await answering.promise; return []; } };
  const reasons = new Map([["sh600797", ["量子科技"]], ["sz000409", ["量子科技"]], ["sh600126", ["量子科技"]]]);
  const { lines } = await setup(t, { namer, answerer, reasons, now: afternoon, session: "real", deps: { reviewSaved: () => false } });
  await lines.catchUp();
  await lines.settled();
  assert.equal(asked, 1, "asked at start");
  assert.equal(lines.closeSettled(DATE), false, "the day has no review yet");
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  assert.equal(lines.closeSettled(DATE), false, "naming");
  naming.resolve();
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(lines.closeSettled(DATE), false, "answers");
  answering.resolve();
  await lines.settled();
  assert.equal(lines.closeSettled(DATE), true);
});

// --- A hand edit of a theme's list (2026-12-24) ---------------------------------

const HAND_WHY = "这个题材被你手工改过，agent 不再动它。";
const ROBOT = {
  ...theme("robot", "机器人", ["sh600797"]),
  cores: [{ symbol: "sh600376", name: "首开股份", role: "前龙头，参股宇树" }, { symbol: "sh600797", name: "浙大网新", role: "龙头" }],
  followers: [{ symbol: "sz000409", name: "云鼎科技", role: "同题材观察" }],
};
const listedAs = (themes, id) => themes.list().find((x) => x.id === id);
// What the page does: one theme saved through the lines service.
async function edit({ themes, lines }, id, change, by = "owner") {
  const before = listedAs(themes, id);
  const after = await lines.editTheme(id, () => themes.upsert({ ...structuredClone(before), ...change(structuredClone(before)) }), by);
  return { before, after };
}
const withRole = (symbol, role) => (x) => ({ cores: x.cores.map((m) => (m.symbol === symbol ? { ...m, role } : m)), followers: x.followers.map((m) => (m.symbol === symbol ? { ...m, role } : m)) });

// The agent's own theme, made by a look.
async function agentTheme(t, options) {
  const all = await setup(t, options);
  await namedLine(all.lines);
  await all.lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.equal(all.lines.state().themes.get("line-l1").owner, "agent");
  return all;
}

test("an owner's edit of an owner's theme is recorded and can be undone", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  const { lines, themes, records } = all;
  await lines.bootstrap();
  const count = records().length;
  const { before, after } = await edit(all, "robot", (x) => ({
    ...withRole("sh600376", "跟风，参股宇树")(x), description: "新说明", reasonWords: ["机器人"],
    ignition: { date: "2026-12-10", driver: "发布会" }, catalysts: [{ date: "2026-12-11", text: "订单" }],
  }));
  assert.equal(records().length, count + 1);
  const made = records().at(-1);
  assert.deepEqual([made.kind, made.action, made.by, made.why, made.day], ["theme.change", "edit", "owner", "你在编辑框里改的", DATE]);
  assert.equal(made.lineId, lines.state().themes.get("robot").lineId);
  assert.deepEqual([made.before, made.after], [before, after]);
  assert.deepEqual(lines.state().last.get("robot"), after);
  assert.equal(lines.changes(DATE).find((c) => c.id === made.id).canUndo, true);
  await lines.undo(made.id);
  assert.deepEqual(listedAs(themes, "robot"), before);
  assert.equal(lines.state().themes.get("robot").owner, "owner");
});

test("undoing an edit takes away the sources it added", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  await all.lines.bootstrap();
  const start = listedAs(all.themes, "robot");
  await edit(all, "robot", () => ({ name: "人形机器人" }));
  const older = all.records().at(-1).id;
  await edit(all, "robot", () => ({ sources: [{ label: "公告", url: "https://example.com/a" }] }));
  await all.lines.undo(all.records().at(-1).id);
  assert.deepEqual(listedAs(all.themes, "robot"), { ...start, name: "人形机器人", sources: [] });
  // No sources and an empty list of them are the same: the edit before it can still be undone.
  await all.lines.undo(older);
  assert.deepEqual(listedAs(all.themes, "robot"), { ...start, sources: [] });
});

test("an edit of a theme no line is linked to is recorded, and undone without a link", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  const { before } = await edit(all, "robot", () => ({ name: "人形机器人" }));
  assert.equal(all.records().length, 1);
  assert.equal(all.records()[0].lineId, null);
  await all.lines.undo(all.records()[0].id);
  assert.deepEqual(listedAs(all.themes, "robot"), before);
  assert.equal(all.lines.state().themes.has("robot"), false);
});

test("a hand edit of an agent's theme hands it over at once, and is still undoable", async (t) => {
  await t.test("an adoption and a look later it is still the owner's", async (t) => {
    const all = await agentTheme(t);
    const { lines, themes, records, answers } = all;
    await edit(all, "line-l1", (x) => ({ followers: x.followers.slice(1), description: "我的说明" }));
    const [link, made] = records().slice(-2);
    assert.deepEqual([link.kind, link.by, link.owner, link.why], ["theme.link", "rule", "owner", HAND_WHY]);
    assert.deepEqual([made.kind, made.action], ["theme.change", "edit"]);
    const { symbol } = listedAs(themes, "line-l1").cores[0];
    const { id: answerId } = answers.add({ lineId: "l1", lineName: "国产算力", day: DATE, run: "run1", themeIds: ["line-l1"], evidenceSummary: {}, resolved: { ...RESOLVED, stocks: [{ symbol, identity: "总龙", suffix: null }] } });
    await lines.adopt({ themeId: "line-l1", symbol, identity: "总龙", answerId });
    const mine = listedAs(themes, "line-l1");
    const higher = POOL.map((s) => (s.symbol === "sh603496" ? { ...s, streak: 6 } : s));
    await lines.look({ date: DATE, stocks: higher, at: T2 });
    assert.equal(lines.state().themes.get("line-l1").owner, "owner");
    const now = listedAs(themes, "line-l1");
    assert.deepEqual([now.cores, now.description], [mine.cores, "我的说明"]);
  });
  await t.test("the edit is undone, the theme stays the owner's", async (t) => {
    const all = await agentTheme(t);
    const { before } = await edit(all, "line-l1", (x) => ({ cores: [...x.cores].reverse() }));
    await all.lines.undo(all.records().at(-1).id);
    assert.deepEqual(listedAs(all.themes, "line-l1"), before);
    assert.equal(all.lines.state().themes.get("line-l1").owner, "owner");
    await all.lines.look({ date: DATE, stocks: POOL, at: T2 });
    assert.equal(all.lines.state().themes.get("line-l1").owner, "owner");
  });
  await t.test("an edit of what the hand-edit check does not compare leaves it the agent's, undone too", async (t) => {
    const all = await agentTheme(t);
    await edit(all, "line-l1", () => ({ reasonWords: ["算力"] }));
    assert.equal(all.lines.state().themes.get("line-l1").owner, "agent");
    await all.lines.undo(all.records().at(-1).id);
    assert.equal(all.lines.state().themes.get("line-l1").owner, "agent");
  });
  await t.test("an earlier edit nobody recorded is not hidden by this one", async (t) => {
    const all = await agentTheme(t);
    await all.themes.upsert({ ...listedAs(all.themes, "line-l1"), description: "没记上的手改" });
    await edit(all, "line-l1", () => ({ reasonWords: ["算力"] }));
    assert.equal(all.lines.state().themes.get("line-l1").owner, "owner");
  });
});

test("an edit that changes nothing, or a new theme, records nothing", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  await all.lines.bootstrap();
  const count = all.records().length;
  await edit(all, "robot", () => ({}));
  const made = await all.lines.editTheme("fresh", () => all.themes.upsert(theme("fresh", "新题材", ["sh600126"])), "owner");
  assert.deepEqual(listedAs(all.themes, "fresh"), made);
  assert.equal(all.records().length, count);
});

test("a save that is refused records nothing, and the next write goes on", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  await all.lines.bootstrap();
  const count = all.records().length;
  await assert.rejects(edit(all, "robot", () => ({ name: "" })), RangeError);
  assert.equal(all.records().length, count);
  await edit(all, "robot", () => ({ name: "人形机器人" }));
  assert.equal(all.records().length, count + 1);
});

test("a look that comes while the save waits is written after the edit's record", async (t) => {
  const all = await agentTheme(t);
  const { lines, themes, records } = all;
  const before = listedAs(themes, "line-l1");
  let release;
  const quotes = new Promise((resolve) => { release = resolve; });
  let saving;
  const started = new Promise((resolve) => { saving = resolve; });
  const saved = lines.editTheme("line-l1", async () => {
    saving();
    await quotes;
    return themes.upsert({ ...before, description: "我的说明" });
  }, "owner");
  await started;
  const count = records().length;
  const looked = lines.look({ date: DATE, stocks: [...POOL, stock("sz000628", "高新发展", 1, 93400)].map((s) => ({ ...s, reasons: ["DeepSeek概念"] })), at: T2 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(records().length, count, "the look waits its turn");
  release();
  const after = await saved;
  await looked;
  const made = records().find((r) => r.action === "edit");
  assert.deepEqual([made.before, made.after], [before, after]);
  assert.equal(lines.state().themes.get("line-l1").owner, "owner");
  assert.ok([...after.cores, ...after.followers].every((m) => m.symbol !== "sz000628"));
  assert.equal(listedAs(themes, "line-l1").description, "我的说明");
});

test("an edit the ledger cannot take is logged, and the save stands", async (t) => {
  const logged = [];
  const all = await setup(t, { seed: [ROBOT], log: (text) => logged.push(text) });
  await all.lines.bootstrap();
  const { appendLine } = all.store;
  all.store.appendLine = () => { throw new Error("磁盘满了"); };
  const { after } = await edit(all, "robot", () => ({ name: "人形机器人" }));
  all.store.appendLine = appendLine;
  assert.equal(after.name, "人形机器人");
  assert.equal(listedAs(all.themes, "robot").name, "人形机器人");
  assert.ok(logged.some((text) => text.includes("磁盘满了")), logged.join("\n"));
});

async function taught(t, { teachings, log } = {}) {
  let book = null;
  const deps = { teachings: { inUse: (id) => (teachings ?? book).inUse(id), void: (x) => (teachings ?? book).void(x) } };
  const all = await setup(t, { seed: [ROBOT], deps, log });
  let n = 0;
  book = createTeachingBook({ store: all.store, now: () => NOW, newId: () => `void${++n}` });
  await all.lines.bootstrap();
  const lineId = all.lines.state().themes.get("robot").lineId;
  book.add({ opId: "op1", by: "owner", lineId, lineName: "机器人", themeId: "robot", symbol: "sh600376", name: "首开股份", day: DATE, identity: "跟风", why: "只靠间接持股", answerId: "a1" });
  const inUse = () => book.inUse(lineId).map((x) => x.id);
  return { ...all, inUse };
}

test("an edit that changes a taught stock's identity voids its example", async (t) => {
  for (const [what, change, stays] of [
    ["another identity", withRole("sh600376", "龙头，参股宇树"), false],
    ["only the note", withRole("sh600376", "前龙头，换了备注"), true],
    ["another stock", withRole("sh600797", "前龙头"), true],
    ["the example's own identity", withRole("sh600376", "跟风，参股宇树"), true],
    ["taken off the list", (x) => ({ cores: x.cores.slice(1) }), true],
    ["no identity any more", withRole("sh600376", "同题材观察"), true],
  ]) {
    await t.test(what, async (t) => {
      const all = await taught(t);
      await edit(all, "robot", change);
      assert.deepEqual(all.inUse(), stays ? ["op1"] : []);
      assert.equal(all.records().at(-1).action, "edit");
    });
  }
});

test("a taught stock put back on the list by an edit voids its example when it comes with another identity", async (t) => {
  for (const [what, role, stays] of [
    ["another identity", "前龙头，参股宇树", false],
    ["the example's own", "跟风", true],
    ["a note", "用户关注", true],
    ["the role the list gives by itself", undefined, true],
  ]) {
    await t.test(what, async (t) => {
      const all = await taught(t);
      const mine = listedAs(all.themes, "robot").cores[0];
      await edit(all, "robot", (x) => ({ cores: x.cores.slice(1) }));
      assert.deepEqual(all.inUse(), ["op1"]);
      const { after } = await edit(all, "robot", (x) => ({ cores: [...x.cores, { symbol: mine.symbol, name: mine.name, ...(role ? { role } : {}) }] }));
      assert.equal(after.cores.at(-1).role, role ?? "龙头");
      assert.deepEqual(all.inUse(), stays ? ["op1"] : []);
    });
  }
});

test("an example that cannot be voided is logged, and the edit stands", async (t) => {
  const logged = [];
  const teachings = { inUse: () => [{ id: "op1", symbol: "sh600376", identity: "跟风" }], void: () => { throw new Error("磁盘满了"); } };
  const all = await taught(t, { teachings, log: (text) => logged.push(text) });
  await edit(all, "robot", withRole("sh600376", "龙头"));
  assert.equal(all.records().at(-1).action, "edit");
  assert.ok(logged.some((text) => text.includes("磁盘满了")), logged.join("\n"));
});

test("a session's edit says so", async (t) => {
  const all = await setup(t, { seed: [ROBOT] });
  await all.lines.bootstrap();
  await edit(all, "robot", () => ({ name: "人形机器人" }), "session");
  const made = all.records().at(-1);
  assert.deepEqual([made.by, made.why], ["session", "会话里改的"]);
});

test("the changes list says what a hand edit changed", async (t) => {
  const drop = (symbol) => (x) => ({ cores: x.cores.filter((m) => m.symbol !== symbol), followers: x.followers.filter((m) => m.symbol !== symbol) });
  const add = { symbol: "sh600126", name: "杭钢股份", role: "同题材观察" };
  for (const [change, text] of [
    [withRole("sh600376", "跟风，参股宇树"), "题材“机器人”手工改过：首开股份 前龙头 → 跟风"],
    [withRole("sz000409", "跟风"), "题材“机器人”手工改过：云鼎科技 同题材观察 → 跟风"],
    [(x) => ({ followers: [add] }), "题材“机器人”手工改过：加 杭钢股份；去 云鼎科技"],
    [drop("sz000409"), "题材“机器人”手工改过：去 云鼎科技"],
    [() => ({ name: "人形机器人" }), "题材“人形机器人”手工改过：改名 机器人 → 人形机器人"],
    [() => ({ description: "新说明" }), "题材“机器人”手工改过：改了内容"],
    [withRole("sh600376", "前龙头，换了备注"), "题材“机器人”手工改过：改了内容"],
    [(x) => ({ cores: [...x.cores].reverse() }), "题材“机器人”手工改过：改了内容"],
    [(x) => ({ ...withRole("sh600376", "跟风")(x), followers: [add], name: "人形", description: "新说明" }),
      "题材“人形”手工改过：首开股份 前龙头 → 跟风；加 杭钢股份；去 云鼎科技；改名 机器人 → 人形；改了内容"],
  ]) {
    const all = await setup(t, { seed: [ROBOT] });
    await all.lines.bootstrap();
    await edit(all, "robot", change);
    assert.equal(all.lines.changes(DATE).at(-1).text, text);
  }
});

// --- The owner settles an identity, with a reason (2026-12-24) --------------------

const TAUGHT = { opId: "op1", answerId: "answer1", themeId: "robot", symbol: "sh600376", identity: "跟风", why: "只靠间接持股宇树", by: "owner" };
const EVIDENCE = { v: 1, date: DATE, stocks: [{ id: "s1", name: "首开股份" }] };
const TEACH_HALF = { httpStatus: 503, code: "TEACH_HALF", message: "名单改了，原因没存上，再点一次。" };

// The robot theme (and another with the same stock), an answer about it, and the real book.
// `state.full`: the example file takes no more lines; `state.unreadable`: it cannot be read;
// `state.now`: the clock of the service and the book (the answer is kept at NOW).
async function teachSetup(t, { evidenceOf = () => EVIDENCE, log, answerNow, answerer = null, timers = null, session = null } = {}) {
  const POWER = { ...theme("power", "电力", ["sz000818"]), followers: [{ symbol: "sh600376", name: "首开股份", role: "龙头，另一条线" }] };
  const state = { full: false, unreadable: false, now: NOW };
  let store = null, book = null, n = 0;
  const teachings = () => {
    if (state.unreadable) throw new Error("EACCES");
    return (book ??= createTeachingBook({ store, now: () => state.now, newId: () => `t${++n}` }));
  };
  const asked = [];
  const all = await setup(t, { seed: [ROBOT, POWER], log, answerNow, answerer, timers, session, deps: { now: () => new Date(state.now), teachings, evidenceOf: (run) => { asked.push(run); return evidenceOf(run); } } });
  store = all.store;
  const { appendLine } = store;
  store.appendLine = (name, record) => {
    if (state.full && name === "teachings.jsonl") throw new Error("磁盘满了");
    return appendLine(name, record);
  };
  await all.lines.bootstrap();
  const lineId = all.lines.state().themes.get("robot").lineId;
  all.answers.add({ lineId, lineName: "机器人", day: "2026-12-11", run: "run1", themeIds: ["robot"], evidenceSummary: {},
    resolved: { ...RESOLVED, stocks: [{ symbol: "sh600376", name: "首开股份", identity: "前龙头", suffix: "已断板", since: "2026-12-10", basis: [], watch: null }] } });
  return {
    ...all, state, lineId, asked, book: teachings,
    teach: (over = {}) => all.lines.teach({ ...TAUGHT, ...over }),
    examples: () => store.readLines("teachings.jsonl").records.filter((r) => r.kind === "example"),
    taughtRecords: () => all.records().filter((r) => r.teach !== undefined),
    roleIn: (id, symbol) => { const x = listedAs(all.themes, id); return [...x.cores, ...x.followers].find((m) => m.symbol === symbol).role; },
  };
}

test("teach changes the identity, keeps the note, and stores the example with its evidence", async (t) => {
  const { teach, lineId, asked, examples, records, store, roleIn, themes, lines } = await teachSetup(t);
  const count = records().length;
  const before = listedAs(themes, "robot");
  const result = await teach();
  assert.equal(result.duplicate, false);
  assert.deepEqual(result.theme, listedAs(themes, "robot"));
  assert.equal(roleIn("robot", "sh600376"), "跟风，参股宇树");
  assert.equal(records().length, count + 1);
  const made = records().at(-1);
  assert.deepEqual([made.kind, made.action, made.by, made.run, made.day, made.why, made.teach, made.lineId],
    ["theme.change", "role", "owner", "run1", "2026-12-11", TAUGHT.why, "op1", lineId]);
  assert.deepEqual([made.before, made.after], [before, result.theme]);
  const example = {
    v: 1, kind: "example", id: "op1", opId: "op1", at: NOW, by: "owner", lineId, lineName: "机器人", themeId: "robot",
    symbol: "sh600376", name: "首开股份", day: "2026-12-11", identity: "跟风", why: TAUGHT.why, answerId: "answer1",
    before: { identity: "前龙头", suffix: "已断板" }, evidenceFile: "teach-op1.json",
  };
  assert.deepEqual(examples(), [example]);
  assert.deepEqual(result.example, example);
  assert.deepEqual(asked, ["run1"]);
  assert.deepEqual(store.readJson("teach-op1.json", null), EVIDENCE);
  const change = lines.changes("2026-12-11").at(-1);
  assert.deepEqual([change.text, change.canUndo], ["你定了题材“机器人”里 首开股份 的身份：前龙头 → 跟风", true]);
});

test("an identity Claude writes down for the owner says so", async (t) => {
  const { teach, examples, records, lines } = await teachSetup(t);
  await teach({ by: "claude" });
  assert.deepEqual([records().at(-1).by, examples()[0].by], ["session", "claude"]);
  assert.equal(lines.changes("2026-12-11").at(-1).text, "Claude 代你定了题材“机器人”里 首开股份 的身份：前龙头 → 跟风");
});

test("teaching what the list already says only stores the example", async (t) => {
  const { teach, examples, records, themes } = await teachSetup(t);
  const count = records().length;
  const before = listedAs(themes, "robot");
  const { theme, duplicate } = await teach({ identity: "前龙头" });
  assert.equal(duplicate, false);
  assert.equal(records().length, count);
  assert.deepEqual([theme, listedAs(themes, "robot")], [before, before]);
  assert.equal(examples()[0].identity, "前龙头");
});

test("a stock the answer did not name is taught with nothing before", async (t) => {
  const { teach, examples } = await teachSetup(t);
  await teach({ symbol: "sz000409" });
  assert.deepEqual([examples()[0].name, examples()[0].before], ["云鼎科技", null]);
});

test("a stock on two themes is changed on the one taught", async (t) => {
  const { teach, themes, roleIn } = await teachSetup(t);
  const other = listedAs(themes, "power");
  await teach();
  assert.equal(roleIn("robot", "sh600376"), "跟风，参股宇树");
  assert.deepEqual(listedAs(themes, "power"), other);
});

test("evidence that cannot be read is null", async (t) => {
  for (const [what, evidenceOf] of [["not there", () => null], ["an error", () => { throw new Error("EIO"); }]]) {
    await t.test(what, async (t) => {
      const { teach, examples, store } = await teachSetup(t, { evidenceOf });
      await teach();
      assert.equal(examples()[0].evidenceFile, null);
      assert.deepEqual(store.names("teach-"), []);
    });
  }
  await t.test("not written", async (t) => {
    const logged = [];
    const { teach, examples, store } = await teachSetup(t, { log: (text) => logged.push(text) });
    const { writeJson } = store;
    store.writeJson = (name, value) => { if (name.startsWith("teach-")) throw new Error("磁盘满了"); return writeJson(name, value); };
    await teach();
    assert.equal(examples()[0].evidenceFile, null);
    assert.ok(logged.some((text) => text.includes("磁盘满了")));
  });
});

test("a teach whose example could not be stored finishes on the same opId", async (t) => {
  const { teach, state, examples, taughtRecords, roleIn, store } = await teachSetup(t);
  state.full = true;
  await assert.rejects(teach(), TEACH_HALF);
  await assert.rejects(teach(), TEACH_HALF);
  assert.equal(roleIn("robot", "sh600376"), "跟风，参股宇树");
  assert.deepEqual(examples(), []);
  state.full = false;
  const { duplicate, example } = await teach();
  assert.equal(duplicate, false);
  assert.deepEqual(examples(), [example]);
  assert.deepEqual(store.readJson("teach-op1.json", null), EVIDENCE);
  assert.equal(taughtRecords().length, 1);
});

test("an example that could not be stored without the list changing does not say it changed", async (t) => {
  const { teach, state } = await teachSetup(t);
  state.full = true;
  await assert.rejects(teach({ identity: "前龙头" }), { httpStatus: 503, code: "TEACH_HALF", message: "原因没存上，再点一次。" });
});

test("a late retry does not write over what the list became since", async (t) => {
  for (const [what, since] of [
    ["undone", async (all) => all.lines.undo(all.taughtRecords()[0].id)],
    ["edited", async (all) => edit(all, "robot", withRole("sh600376", "龙头"))],
  ]) {
    await t.test(what, async (t) => {
      const all = await teachSetup(t);
      all.state.full = true;
      await assert.rejects(all.teach(), TEACH_HALF);
      all.state.full = false;
      await since(all);
      const now = listedAs(all.themes, "robot");
      await assert.rejects(all.teach(), { httpStatus: 409, code: "OPERATION_CONFLICT" });
      assert.deepEqual(listedAs(all.themes, "robot"), now);
      assert.deepEqual([all.taughtRecords().length, all.examples()], [1, []]);
    });
  }
  await t.test("the same opId for another stock", async (t) => {
    const all = await teachSetup(t);
    all.state.full = true;
    await assert.rejects(all.teach(), TEACH_HALF);
    all.state.full = false;
    await assert.rejects(all.teach({ symbol: "sh600797", identity: "龙头" }), { httpStatus: 409, code: "OPERATION_CONFLICT" });
    assert.deepEqual(all.examples(), []);
  });
});

test("a half-done teach sent again saying something else is refused", async (t) => {
  for (const over of [{ why: "别的原因" }, { by: "claude" }]) {
    await t.test(JSON.stringify(over), async (t) => {
      const all = await teachSetup(t);
      all.state.full = true;
      await assert.rejects(all.teach(), TEACH_HALF);
      all.state.full = false;
      const [count, list] = [all.records().length, all.themes.list()];
      await assert.rejects(all.teach(over), { httpStatus: 409, code: "OPERATION_CONFLICT", message: "这个操作标识已经用过，内容不一样。" });
      assert.deepEqual([all.records().length, all.themes.list(), all.examples()], [count, list, []]);
      assert.equal((await all.teach()).duplicate, false, "the same words still finish it");
    });
  }
});

const NOT_RECORDED = { httpStatus: 503, code: "LEDGER_WRITE_FAILED", message: "账本没写进去，名单没有改，再试一次。" };
const HALF_RECORDED = { httpStatus: 503, code: "LEDGER_WRITE_HALF", message: "名单改了，但没记进账本，撤不回来；请刷新页面核对。" };
// The ledger takes no line until the function given back is called.
function ledgerFull(store) {
  const { appendLine } = store;
  store.appendLine = (name, record) => {
    if (name === LEDGER_FILE) throw new Error("账本磁盘满了");
    return appendLine(name, record);
  };
  return () => { store.appendLine = appendLine; };
}

test("a teach the ledger did not take is put back, and the same opId does it whole", async (t) => {
  const all = await teachSetup(t);
  // What the theme has beside its members comes back as it was too.
  await edit(all, "robot", () => ({ reasonWords: ["机器人"], ignition: { date: "2026-12-10", driver: "发布会" }, sources: [{ label: "公告", url: "https://example.com/a" }] }));
  const [count, list] = [all.records().length, all.themes.list()];
  const mend = ledgerFull(all.store);
  await assert.rejects(all.teach(), NOT_RECORDED);
  assert.deepEqual([all.records().length, all.themes.list(), all.examples()], [count, list, []]);
  mend();
  assert.equal((await all.teach()).duplicate, false);
  assert.deepEqual(all.records().slice(count).map((r) => [r.action, r.teach]), [["role", "op1"]]);
  assert.equal(all.examples().length, 1);
  assert.equal(all.roleIn("robot", "sh600376"), "跟风，参股宇树");
  await all.lines.undo(all.taughtRecords()[0].id);
  assert.deepEqual(all.themes.list(), list);
});

test("an adoption the ledger did not take is put back, and can be made again", async (t) => {
  const { lines, themes, store, records, answerId } = await answerSetup(t);
  const adopt = () => lines.adopt({ themeId: "line-l1", symbol: "sh600797", identity: "总龙", suffix: null, answerId });
  const [count, list] = [records().length, themes.list()];
  const mend = ledgerFull(store);
  await assert.rejects(adopt(), NOT_RECORDED);
  await assert.rejects(lines.adoptIgnition({ themeId: "quantum", answerId }), NOT_RECORDED);
  assert.deepEqual([records().length, themes.list()], [count, list], "an ignition that was not there is gone again");
  mend();
  await adopt();
  assert.deepEqual(records().slice(count).map((r) => r.action), ["role"]);
  assert.equal(themeOf(themes, "line-l1").cores.find((m) => m.symbol === "sh600797").role, "总龙");
});

test("a change neither recorded nor put back says so, and both causes are logged", async (t) => {
  const logged = [];
  const all = await teachSetup(t, { log: (text) => logged.push(text) });
  ledgerFull(all.store);
  const { writeJson } = all.store;
  let saves = 0;
  all.store.writeJson = (name, value) => {
    if (name === "themes.json" && ++saves === 2) throw new Error("名单写不进");
    return writeJson(name, value);
  };
  await assert.rejects(all.teach(), HALF_RECORDED);
  assert.equal(all.roleIn("robot", "sh600376"), "跟风，参股宇树");
  assert.deepEqual(all.examples(), []);
  for (const cause of ["账本磁盘满了", "名单写不进"]) assert.ok(logged.some((text) => text.includes(cause)), cause);
});

test("an answer's ignition the ledger does not take on one theme is logged, and the next theme still gets it", async (t) => {
  const logged = [];
  const { lines, themes, store, records } = await setup(t, { log: (text) => logged.push(text) });
  await lines.decide([line("l1", "国产算力")], OWNER);
  for (const id of ["one", "two"]) {
    const made = await themes.upsert(theme(id, id, ["sh600797"]));
    store.appendLine(LEDGER_FILE, { v: 1, id: `k-${id}`, at: NOW, by: "owner", run: null, why: "", evidence: [], kind: "theme.link", themeId: id, lineId: "l1", lineName: "国产算力", owner: "agent", before: null, theme: made });
  }
  const again = createLineService({ store, themes, reasons: null, now: () => new Date(NOW), newId: (() => { let n = 0; return () => `z${++n}`; })(), log: (text) => logged.push(text) });
  const { appendLine } = store;
  store.appendLine = (name, record) => {
    if (record.kind === "theme.change" && record.themeId === "one") throw new Error("账本磁盘满了");
    return appendLine(name, record);
  };
  await again.applyAnswer({ lineId: "l1", day: DATE, run: "run1", resolved: RESOLVED, themes: ["one", "two"] });
  assert.equal(themeOf(themes, "one").ignition, undefined);
  assert.equal(themeOf(themes, "two").ignition.date, "2026-11-30");
  assert.deepEqual(records().filter((r) => r.kind === "theme.change").map((r) => r.themeId), ["two"]);
  assert.ok(logged.some((text) => text.includes("账本磁盘满了")));
});

test("the same teach twice writes once", async (t) => {
  const { teach, examples, records, themes, asked } = await teachSetup(t);
  const [first, second] = await Promise.all([teach(), teach()]);
  assert.deepEqual([first.duplicate, second.duplicate], [false, true]);
  assert.deepEqual([second.example, second.theme], [first.example, first.theme]);
  assert.equal(examples().length, 1);
  assert.equal(asked.length, 1);
  const count = records().length;
  const now = listedAs(themes, "robot");
  await assert.rejects(teach({ why: "别的原因" }), { httpStatus: 409, code: "OPERATION_CONFLICT" });
  await assert.rejects(teach({ identity: "龙头" }), { httpStatus: 409, code: "OPERATION_CONFLICT" });
  assert.deepEqual([records().length, examples().length, listedAs(themes, "robot")], [count, 1, now]);
});

test("undoing the taught change voids the example", async (t) => {
  await t.test("stored", async (t) => {
    const all = await teachSetup(t);
    await all.teach();
    assert.equal(all.book().inUse(all.lineId).length, 1);
    await all.lines.undo(all.taughtRecords()[0].id);
    assert.deepEqual(all.book().inUse(all.lineId), []);
    assert.equal(all.book().isVoid("op1"), true);
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
    // The same request again does not teach it: the list stays as it is.
    const count = all.records().length;
    await assert.rejects(all.teach(), { httpStatus: 409, code: "OPERATION_CONFLICT", message: "这条例子已经撤了，刷新页面后再试。" });
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
    assert.equal(all.records().length, count);
  });
  await t.test("never stored", async (t) => {
    const all = await teachSetup(t);
    all.state.full = true;
    await assert.rejects(all.teach(), TEACH_HALF);
    await all.lines.undo(all.taughtRecords()[0].id);
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
  });
  for (const broken of ["full", "unreadable"]) {
    await t.test(`voiding fails (${broken})`, async (t) => {
      const logged = [];
      const all = await teachSetup(t, { log: (text) => logged.push(text) });
      await all.teach();
      all.state[broken] = true;
      await all.lines.undo(all.taughtRecords()[0].id);
      assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
      assert.equal(all.records().at(-1).kind, "undo");
      assert.ok(logged.some((text) => text.includes(broken === "full" ? "磁盘满了" : "EACCES")));
    });
  }
});

test("undoing an earlier change voids the example the restored identity goes against", async (t) => {
  // The list says 跟风 already when it is taught, so nothing but the stock ties the example to that change.
  const PROPOSED_AS = { themeId: "robot", symbol: "sh600376", identity: "跟风", suffix: null, answerId: "answer2" };
  const adopted = async (all) => {
    all.answers.add({ lineId: all.lineId, lineName: "机器人", day: "2026-12-14", run: "run2", themeIds: ["robot"], evidenceSummary: {},
      resolved: { ...RESOLVED, stocks: [{ symbol: "sh600376", identity: "跟风", suffix: null }] } });
    await all.lines.adopt(PROPOSED_AS);
  };
  const edited = (all) => edit(all, "robot", withRole("sh600376", "跟风，参股宇树"));
  const reasons = (all) => all.store.readLines("teachings.jsonl").records.filter((r) => r.kind === "void").map((r) => [r.targetId, r.why]);
  for (const [how, change] of [["adopted", adopted], ["edited", edited]]) {
    await t.test(how, async (t) => {
      const all = await teachSetup(t);
      await change(all);
      const { id } = all.records().at(-1);
      await all.teach();
      assert.deepEqual(all.taughtRecords(), []);
      await all.lines.undo(id);
      assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
      assert.deepEqual(all.book().inUse(all.lineId), []);
      assert.deepEqual(reasons(all), [["op1", "定下的身份撤回了"]]);
    });
  }
  await t.test("taught twice: both go, each voided once", async (t) => {
    const all = await teachSetup(t);
    await all.teach();
    await all.teach({ opId: "op2", why: "没带出别人" });
    await all.lines.undo(all.taughtRecords()[0].id);
    assert.deepEqual(reasons(all), [["op1", "定下的身份撤回了"], ["op2", "定下的身份撤回了"]]);
  });
  await t.test("a stock put back on the list counts too", async (t) => {
    const all = await teachSetup(t);
    await edit(all, "robot", (x) => ({ cores: x.cores.filter((m) => m.symbol !== "sh600376") }));
    const { id } = all.records().at(-1);
    all.book().add({ ...TAUGHT, lineId: all.lineId, lineName: "机器人", name: "首开股份", day: "2026-12-11", before: null, evidenceFile: null });
    await all.lines.undo(id);
    assert.deepEqual(reasons(all), [["op1", "定下的身份撤回了"]]);
  });
  await t.test("an example the restored list agrees with stays", async (t) => {
    const all = await teachSetup(t);
    await all.teach();
    await edit(all, "robot", withRole("sh600376", "参股宇树")); // no identity: the example stays
    const { id } = all.records().at(-1);
    await all.lines.undo(id);
    assert.equal(all.roleIn("robot", "sh600376"), "跟风，参股宇树");
    assert.deepEqual(all.book().inUse(all.lineId).map((x) => x.id), ["op1"]);
  });
  await t.test("a restored list with no identity for the stock leaves the example", async (t) => {
    const all = await teachSetup(t);
    await edit(all, "robot", withRole("sh600376", "参股宇树"));
    await edited(all);
    const { id } = all.records().at(-1);
    await all.teach();
    await all.lines.undo(id);
    assert.equal(all.roleIn("robot", "sh600376"), "参股宇树");
    assert.deepEqual(reasons(all), []);
  });
  for (const broken of ["full", "unreadable"]) {
    await t.test(`voiding fails (${broken})`, async (t) => {
      const logged = [];
      const all = await teachSetup(t, { log: (text) => logged.push(text) });
      await edited(all);
      const { id } = all.records().at(-1);
      await all.teach();
      all.state[broken] = true;
      await all.lines.undo(id);
      assert.equal(all.roleIn("robot", "sh600376"), "前龙头，参股宇树");
      assert.equal(all.records().at(-1).kind, "undo");
      assert.ok(logged.some((text) => text.includes(broken === "full" ? "磁盘满了" : "EACCES")));
    });
  }
});

test("undoing a new theme voids no example", async (t) => {
  let book = null;
  const all = await agentTheme(t, { deps: { teachings: () => book } });
  book = createTeachingBook({ store: all.store, now: () => NOW, newId: () => "t1" });
  const { symbol, name } = listedAs(all.themes, "line-l1").cores[0];
  book.add({ ...TAUGHT, themeId: "line-l1", symbol, name, lineId: "l1", lineName: "国产算力", day: DATE, before: null, evidenceFile: null });
  await all.lines.undo(all.records().find((r) => r.kind === "theme.change" && r.action === "create").id);
  assert.equal(listedAs(all.themes, "line-l1"), undefined);
  assert.deepEqual(book.inUse("l1").map((x) => x.id), ["op1"]);
});

test("voiding an example leaves the list as it is", async (t) => {
  const { teach, lines, lineId, records, themes, book, store } = await teachSetup(t);
  await teach();
  const now = listedAs(themes, "robot");
  const count = records().length;
  assert.deepEqual(await lines.voidTeaching("op1"), { voided: true, ruleKept: null });
  assert.deepEqual(book().inUse(lineId), []);
  assert.deepEqual([listedAs(themes, "robot"), records().length], [now, count]);
  const kept = store.readLines("teachings.jsonl").records.length;
  assert.deepEqual(await lines.voidTeaching("op1"), { voided: true, ruleKept: null });
  assert.equal(store.readLines("teachings.jsonl").records.length, kept);
  await assert.rejects(lines.voidTeaching("nope"), (error) => error instanceof RangeError && error.message === "没有这条例子，刷新页面后再试。");
});

test("a teach that does not fit the answer or the theme changes nothing", async (t) => {
  const { teach, examples, records, themes } = await teachSetup(t);
  const [count, list] = [records().length, themes.list()];
  for (const [over, message] of [
    [{ answerId: "nope" }, "没有这份答案，刷新页面后再试。"],
    [{ themeId: "nope" }, "没有这个题材，刷新页面后再试。"],
    [{ themeId: "power" }, "这份答案说的不是这个题材。"],
    [{ symbol: "sh603496" }, "这个题材里没有这只股票。"],
  ]) await assert.rejects(teach(over), (error) => error instanceof RangeError && error.message === message);
  assert.deepEqual([records().length, themes.list(), examples()], [count, list, []]);
});

test("without a readable book of examples nothing is taught or voided, and the list stays", async (t) => {
  const logged = [];
  const all = await teachSetup(t, { log: (text) => logged.push(text) });
  const [count, list] = [all.records().length, all.themes.list()];
  all.state.unreadable = true;
  const unread = { httpStatus: 503, code: "TEACHINGS_UNREADABLE", message: "存原因的文件读不出来，什么都没改，稍后再试。" };
  await assert.rejects(all.teach(), unread);
  await assert.rejects(all.lines.voidTeaching("op1"), unread);
  assert.deepEqual([all.records().length, all.themes.list()], [count, list]);
  assert.ok(logged.some((text) => text.includes("EACCES")));
  // Readable again: the next try goes through.
  all.state.unreadable = false;
  assert.equal((await all.teach()).duplicate, false);
  const none = await setup(t, { seed: [ROBOT] });
  await assert.rejects(none.lines.teach(TAUGHT), unread);
});

test("teaching a stock on an agent's theme leaves the theme the agent's", async (t) => {
  let book = null;
  const all = await agentTheme(t, { deps: { teachings: () => book } });
  book = createTeachingBook({ store: all.store, now: () => NOW, newId: () => "t1" });
  const { symbol } = listedAs(all.themes, "line-l1").cores[0];
  const { id: answerId } = all.answers.add({ lineId: "l1", lineName: "国产算力", day: DATE, run: "run1", themeIds: ["line-l1"], evidenceSummary: {}, resolved: RESOLVED });
  await all.lines.teach({ ...TAUGHT, answerId, themeId: "line-l1", symbol, identity: "总龙" });
  await all.lines.look({ date: DATE, stocks: POOL, at: T2 });
  assert.equal(all.lines.state().themes.get("line-l1").owner, "agent");
  assert.equal(listedAs(all.themes, "line-l1").cores.find((m) => m.symbol === symbol).role, "总龙");
});

// --- An adoption asks before it overwrites the owner (2026-12-24) -----------------

const LATER = "2026-12-15T06:16:00.000Z"; // 12-15 14:16 in Beijing; the answer is of 12-11, kept at NOW
const PROPOSED = { themeId: "robot", symbol: "sh600376", identity: "前龙头", suffix: "已断板", answerId: "answer1" };
const asks = (message) => ({ httpStatus: 409, code: "CONFIRM_NEEDED", message });
const voids = (all) => all.store.readLines("teachings.jsonl").records.filter((r) => r.kind === "void");

test("an identity the owner changed after the answer is asked about before an adoption", async (t) => {
  for (const [by, who] of [["owner", "你"], ["session", "会话里"]]) {
    await t.test(by, async (t) => {
      const all = await teachSetup(t);
      all.state.now = LATER;
      await edit(all, "robot", withRole("sh600376", "跟风，参股宇树"), by);
      const [count, list] = [all.records().length, all.themes.list()];
      const refusal = asks(`这份答案是 12-11 的，${who} 12-15 14:16 已经定成跟风。还要改吗？`);
      await assert.rejects(all.lines.adopt(PROPOSED), refusal);
      await assert.rejects(all.lines.adopt({ ...PROPOSED, confirm: "yes" }), refusal);
      assert.deepEqual([all.records().length, all.themes.list()], [count, list]);
      await all.lines.adopt({ ...PROPOSED, confirm: true });
      assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
      assert.deepEqual([all.records().length, all.records().at(-1).by], [count + 1, "owner"]);
    });
  }
  await t.test("the last of several is the one said, also when it put the stock on the list", async (t) => {
    const all = await teachSetup(t);
    all.state.now = "2026-12-14T17:05:00.000Z"; // 01:05 the next day in Beijing
    const was = listedAs(all.themes, "robot");
    await edit(all, "robot", (x) => ({ cores: x.cores.filter((m) => m.symbol !== "sh600376") }));
    await edit(all, "robot", () => ({ cores: was.cores.map((m) => (m.symbol === "sh600376" ? { ...m, role: "淘汰" } : m)) }));
    await assert.rejects(all.lines.adopt(PROPOSED), asks("这份答案是 12-11 的，你 12-15 01:05 已经定成淘汰。还要改吗？"));
    all.state.now = LATER;
    await edit(all, "robot", withRole("sh600376", "活口"));
    await assert.rejects(all.lines.adopt(PROPOSED), asks("这份答案是 12-11 的，你 12-15 14:16 已经定成活口。还要改吗？"));
    // With the last one undone, the one before it stands.
    await all.lines.undo(all.records().at(-1).id);
    await assert.rejects(all.lines.adopt(PROPOSED), asks("这份答案是 12-11 的，你 12-15 01:05 已经定成淘汰。还要改吗？"));
  });
  await t.test("an identity taken away, and still away, is said as that", async (t) => {
    for (const [by, who] of [["owner", "你"], ["session", "会话里"]]) for (const role of ["同题材观察", "参股宇树"]) {
      const all = await teachSetup(t);
      all.state.now = LATER;
      await edit(all, "robot", withRole("sh600376", role), by);
      await assert.rejects(all.lines.adopt(PROPOSED), asks(`这份答案是 12-11 的，${who} 12-15 14:16 已经把身份去掉了。还要改吗？`));
    }
  });
  await t.test("adopting an earlier answer is the owner's change too", async (t) => {
    const all = await teachSetup(t);
    const { id } = all.answers.add({ lineId: all.lineId, lineName: "机器人", day: "2026-12-14", run: "run2", themeIds: ["robot"], evidenceSummary: {},
      resolved: { ...RESOLVED, stocks: [{ symbol: "sh600376", identity: "活口", suffix: null }] } });
    all.state.now = LATER;
    await all.lines.adopt({ ...PROPOSED, answerId: id, identity: "活口", suffix: null });
    await assert.rejects(all.lines.adopt(PROPOSED), asks("这份答案是 12-11 的，你 12-15 14:16 已经定成活口。还要改吗？"));
  });
});

test("adopting asks first when the owner settled the stock while the model was running", async (t) => {
  // 10:00 asked, 10:01 the owner settles it, 10:03 the answer is kept (Beijing).
  const run = async (t, asked) => {
    let at = NOW;
    const all = await teachSetup(t, { answerNow: () => at });
    all.state.now = "2026-12-15T02:01:00.000Z";
    await edit(all, "robot", withRole("sh600376", "跟风，参股宇树"));
    all.state.now = at = "2026-12-15T02:03:00.000Z";
    const { id } = all.answers.add({ lineId: all.lineId, lineName: "机器人", day: "2026-12-14", run: "run2", themeIds: ["robot"], evidenceSummary: {}, ...asked,
      resolved: { ...RESOLVED, stocks: [{ symbol: "sh600376", identity: "前龙头", suffix: "已断板" }] } });
    return { all, proposed: { ...PROPOSED, answerId: id } };
  };
  await t.test("compared with when it was asked", async (t) => {
    const { all, proposed } = await run(t, { asked: "2026-12-15T02:00:00.000Z" });
    await assert.rejects(all.lines.adopt(proposed), asks("这份答案是 12-14 的，你 12-15 10:01 已经定成跟风。还要改吗？"));
    await all.lines.adopt({ ...proposed, confirm: true });
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
  });
  await t.test("an answer without asked is compared with when it was kept", async (t) => {
    const { all, proposed } = await run(t, {});
    await all.lines.adopt(proposed);
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
  });
});

test("an adoption against a taught example asks, whenever it was taught, and takes the example with it", async (t) => {
  const sentence = "你 12-14 教过：跟风，因为只靠间接持股宇树。改成前龙头的话，这条例子一起撤。还要改吗？";
  await t.test("asked, then confirmed", async (t) => {
    const all = await teachSetup(t);
    await all.teach(); // at the answer's own time: only the example asks
    await assert.rejects(all.lines.adopt(PROPOSED), asks(sentence));
    assert.deepEqual([all.roleIn("robot", "sh600376"), voids(all)], ["跟风，参股宇树", []]);
    await all.lines.adopt({ ...PROPOSED, confirm: true });
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
    assert.deepEqual(voids(all).map((r) => [r.targetId, r.why]), [["op1", "你采纳了模型的提议"]]);
    // Undoing the adoption does not bring the example back.
    await all.lines.undo(all.records().at(-1).id);
    assert.equal(all.roleIn("robot", "sh600376"), "跟风，参股宇树");
    assert.deepEqual(all.book().inUse(all.lineId), []);
  });
  await t.test("both at once: only the example is said, with one full stop", async (t) => {
    const all = await teachSetup(t);
    all.state.now = LATER;
    await all.teach({ why: "只靠间接持股宇树。" });
    await assert.rejects(all.lines.adopt(PROPOSED), asks(sentence.replace("12-14", "12-15")));
  });
  await t.test("a theme with no link: the example of the answer's line still asks, and goes", async (t) => {
    const all = await teachSetup(t);
    all.answers.add({ lineId: "loose", lineName: "散线", day: "2026-12-11", run: "run1", themeIds: ["loose"], evidenceSummary: {},
      resolved: { ...RESOLVED, stocks: [{ symbol: "sh600376", identity: "前龙头", suffix: "已断板" }] } });
    await all.themes.upsert({ ...ROBOT, id: "loose", name: "散题材" });
    assert.equal(all.lines.state().themes.has("loose"), false);
    const on = { answerId: "answer2", themeId: "loose" };
    await all.teach(on);
    await assert.rejects(all.lines.adopt({ ...PROPOSED, ...on }), asks(sentence));
    await all.lines.adopt({ ...PROPOSED, ...on, confirm: true });
    assert.deepEqual(voids(all).map((r) => r.targetId), ["op1"]);
  });
  await t.test("a confirmed adoption the ledger did not take leaves the example", async (t) => {
    const all = await teachSetup(t);
    await all.teach();
    ledgerFull(all.store);
    await assert.rejects(all.lines.adopt({ ...PROPOSED, confirm: true }), NOT_RECORDED);
    assert.deepEqual(voids(all), []);
  });
  await t.test("an example that cannot be voided is logged, and the adoption stands", async (t) => {
    const logged = [];
    const all = await teachSetup(t, { log: (text) => logged.push(text) });
    await all.teach();
    all.state.full = true;
    await all.lines.adopt({ ...PROPOSED, confirm: true });
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
    assert.ok(logged.some((text) => text.includes("磁盘满了")));
  });
  await t.test("examples that cannot be read are logged, and do not stop an adoption", async (t) => {
    const logged = [];
    const all = await teachSetup(t, { log: (text) => logged.push(text) });
    all.state.unreadable = true;
    await all.lines.adopt(PROPOSED);
    assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树");
    assert.ok(logged.some((text) => text.includes("EACCES")));
  });
});

test("an adoption that overwrites nothing of the owner's does not ask", async (t) => {
  const adopts = async (all, left = "前龙头，已断板，参股宇树") => {
    await all.lines.adopt(PROPOSED);
    assert.equal(all.roleIn("robot", "sh600376"), left);
  };
  const later = async (t) => { const all = await teachSetup(t); all.state.now = LATER; return all; };
  await t.test("changed before the answer, or at its very time", async (t) => {
    for (const at of ["2026-12-14T02:59:59.000Z", NOW]) {
      const all = await teachSetup(t);
      all.state.now = at;
      await edit(all, "robot", withRole("sh600376", "跟风，参股宇树"));
      all.state.now = LATER;
      await adopts(all);
    }
  });
  await t.test("the change was undone", async (t) => {
    const all = await later(t);
    await edit(all, "robot", withRole("sh600376", "跟风"));
    await all.lines.undo(all.records().at(-1).id);
    await adopts(all);
  });
  await t.test("another stock, or the same stock on another theme", async (t) => {
    const all = await later(t);
    await edit(all, "robot", withRole("sh600797", "跟风"));
    await edit(all, "power", withRole("sh600376", "淘汰"));
    await all.teach({ symbol: "sz000409" });
    await adopts(all);
    assert.deepEqual(voids(all), []);
  });
  await t.test("what was settled no longer stands: taken off, and back with a default role", async (t) => {
    const all = await later(t);
    const was = listedAs(all.themes, "robot");
    await edit(all, "robot", withRole("sh600376", "跟风"));
    await edit(all, "robot", (x) => ({ cores: x.cores.filter((m) => m.symbol !== "sh600376") }));
    await edit(all, "robot", () => ({ cores: was.cores.map((m) => (m.symbol === "sh600376" ? { ...m, role: "龙头" } : m)) }));
    await adopts(all, "前龙头，已断板");
  });
  await t.test("only the note", async (t) => {
    const all = await later(t);
    await edit(all, "robot", withRole("sh600376", "前龙头，换了备注"));
    await adopts(all, "前龙头，已断板，换了备注");
  });
  await t.test("the same identity as the owner's; the example stays", async (t) => {
    const all = await later(t);
    await edit(all, "robot", withRole("sh600376", "跟风，参股宇树"));
    await all.teach({ identity: "前龙头" });
    await adopts(all);
    assert.deepEqual([voids(all), all.book().inUse(all.lineId).length], [[], 1]);
  });
  await t.test("nothing to change on the list, whatever was taught", async (t) => {
    const all = await later(t);
    await edit(all, "robot", withRole("sh600376", "前龙头，已断板"));
    all.book().add({ ...TAUGHT, lineId: all.lineId, lineName: "机器人", name: "首开股份", day: "2026-12-11" });
    const count = all.records().length;
    await adopts(all, "前龙头，已断板");
    assert.deepEqual([all.records().length, voids(all)], [count, []]);
  });
  await t.test("a change by the rules or the model", async (t) => {
    for (const by of ["rule", "model"]) {
      const all = await teachSetup(t);
      const before = listedAs(all.themes, "robot");
      const after = await all.themes.upsert({ ...before, ...withRole("sh600376", "跟风，参股宇树")(before) });
      all.store.appendLine(LEDGER_FILE, { v: 1, id: `k-${by}`, at: LATER, by, run: null, why: "", evidence: [], kind: "theme.change", themeId: "robot", themeName: "机器人", lineId: all.lineId, action: "role", before, after });
      let n = 0;
      const again = createLineService({ store: all.store, themes: all.themes, reasons: null, answers: all.answers, now: () => new Date(LATER), newId: () => `z${++n}` });
      await again.adopt(PROPOSED);
      assert.equal(all.roleIn("robot", "sh600376"), "前龙头，已断板，参股宇树", by);
    }
  });
});

// --- What was taught is judged again at once (2026-12-27) --------------------------

const PLAN_FIRST = "排在预案后面。";
const TODAY_FULL = "今天重判已经 4 次。";
const flush = async () => { for (let i = 0; i < 10; i += 1) await tick(); };
// Marks every example of the line that waits, as the answerer does when it came through.
function judgeWith(book, lineId, state = "judged") {
  for (const { id } of book().pending(lineId)) {
    if (state === "judged") book().judged({ exampleId: id, run: "r9", answerId: "a9", after: null });
    else book().failed({ exampleId: id, day: DATE, run: "r9", reason: "没答出来。" });
  }
}
// The service with an answerer whose judge() is `judge(input, all, n)`.
async function judgeSetup(t, judge, options = {}) {
  const asked = [];
  let all = null;
  const answerer = { answer: async () => [], ...options.answerer, judge: async (input, hooks) => { asked.push(input); if (!options.queued) hooks.started(); return judge(input, all, asked.length, hooks); } };
  all = await teachSetup(t, { log: () => {}, ...options, answerer });
  return { ...all, judged: asked, judging: (id = "op1") => all.lines.judgingOf(id) };
}
const comesThrough = (input, all) => { judgeWith(all.book, input.lineId); return { lineId: input.lineId, status: "done", run: "r9", answerId: "a9" }; };

test("teaching judges the line at once, in the session too", async (t) => {
  const gate = deferred();
  const all = await judgeSetup(t, async (...args) => { await gate.promise; return comesThrough(...args); }, { session: true });
  const { example } = await all.teach();
  assert.equal(example.id, "op1", "answered before the model is through");
  await flush();
  assert.deepEqual(all.judging(), { state: "running", reason: null });
  assert.deepEqual(all.judged, [{ lineId: all.lineId, day: "2026-12-11", at: NOW, kind: "teach" }], "the day it was taught on: the answerer takes a newer answer's");
  assert.equal(all.lines.answersPending("2026-12-11"), false, "no evening round");
  gate.resolve();
  await all.lines.settled();
  assert.equal(all.judging(), null);
  assert.equal(all.lines.judgingOf("nothing"), null);
});

test("a re-judge runs only once the model is its own; until then it queues, behind a plan round or not", async (t) => {
  let plan = false, started;
  const gate = deferred();
  const all = await judgeSetup(t, async (input, all, n, hooks) => { started = hooks.started; await gate.promise; return comesThrough(input, all); },
    { queued: true, answerer: { answer: async () => [], planFirst: () => plan } });
  await all.teach();
  await flush();
  assert.equal(all.judged.length, 1);
  assert.deepEqual(all.judging(), { state: "queued", reason: null });
  plan = true;
  assert.deepEqual(all.judging(), { state: "plan", reason: PLAN_FIRST });
  plan = false;
  assert.deepEqual(all.judging(), { state: "queued", reason: null }, "the plan round is over: read anew each time");
  started();
  plan = true; // one queued behind it by now
  assert.deepEqual(all.judging(), { state: "running", reason: null });
  gate.resolve();
  await all.lines.settled();
  assert.equal(all.judging(), null);
});

test("the same opId again judges nothing more", async (t) => {
  const all = await judgeSetup(t, () => ({ status: "skipped", reason: TODAY_FULL }));
  await all.teach();
  await all.lines.settled();
  assert.equal((await all.teach()).duplicate, true);
  await all.lines.settled();
  assert.equal(all.judged.length, 1);
  // Nor does one whose example was not stored, until it is.
  all.state.full = true;
  await assert.rejects(all.teach({ opId: "op2", symbol: "sz000409" }), TEACH_HALF);
  await all.lines.settled();
  assert.equal(all.judged.length, 1);
  all.state.full = false;
  await all.teach({ opId: "op2", symbol: "sz000409" });
  await all.lines.settled();
  assert.equal(all.judged.length, 2);
});

test("a stock taught during a run is judged after it, once", async (t) => {
  const first = deferred();
  const all = await judgeSetup(t, async (input, all, n) => {
    if (n > 1) return comesThrough(input, all);
    const given = all.book().pending(input.lineId).map((x) => x.id);
    await first.promise;
    for (const id of given) all.book().judged({ exampleId: id, run: "r1", answerId: "a1", after: null });
    return { lineId: input.lineId, status: "done", run: "r1", answerId: "a1" };
  });
  await all.teach();
  await flush();
  await all.teach({ opId: "op2", symbol: "sz000409" });
  await flush();
  assert.deepEqual([all.judged.length, all.judging("op2").state], [1, "queued"]);
  first.resolve();
  await all.lines.settled();
  assert.equal(all.judged.length, 2);
  assert.deepEqual([all.judging("op1"), all.judging("op2")], [null, null]);
});

test("two taught before their turn take one run, come through or not", async (t) => {
  for (const state of ["judged", "failed"]) {
    const round = deferred();
    const all = await judgeSetup(t, (input, all) => { judgeWith(all.book, input.lineId, state); return { lineId: input.lineId, status: state === "judged" ? "done" : "failed", run: "r9" }; },
      { answerer: { answer: async () => { await round.promise; return []; } } });
    await all.lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
    await all.teach();
    await all.teach({ opId: "op2", symbol: "sz000409" });
    await flush();
    assert.equal(all.judged.length, 0, "the evening's round goes first: one queue");
    round.resolve();
    await all.lines.settled();
    assert.equal(all.judged.length, 1, state);
    assert.deepEqual([all.judging("op1"), all.judging("op2")], [null, null]);
  }
});

test("one judged, taken back or taught anew before its turn is not judged", async (t) => {
  for (const [what, meanwhile, runs] of [
    ["judged", (all) => judgeWith(all.book, all.lineId), 0],
    ["taken back", (all) => all.lines.voidTeaching("op1"), 0],
    ["taught anew", (all) => all.teach({ opId: "op2", identity: "淘汰" }), 1],
  ]) {
    const round = deferred();
    const all = await judgeSetup(t, comesThrough, { answerer: { answer: async () => { await round.promise; return []; } } });
    await all.lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
    await all.teach();
    await meanwhile(all);
    round.resolve();
    await all.lines.settled();
    assert.deepEqual([all.judged.length, all.judging("op1")], [runs, null], what);
  }
});

test("a line merged into another is judged by the id it goes by now", async (t) => {
  const all = await judgeSetup(t, () => ({ status: "done" }));
  const into = all.lines.state().themes.get("power").lineId;
  // The example is on the line of its answer, merged before its turn.
  const teaching = all.teach();
  const merging = all.lines.decide([{ kind: "line.merge", from: all.lineId, into }], OWNER);
  await teaching;
  assert.equal((await merging).applied, 1);
  await all.teach({ opId: "op2", symbol: "sz000409" });
  await all.lines.settled();
  assert.equal(all.judged.at(-1).lineId, into);
});

test("quota used up: left for the evening, with the reason, nothing failed", async (t) => {
  const timers = manualTimers();
  const all = await judgeSetup(t, () => ({ status: "skipped", reason: TODAY_FULL }), { timers });
  await all.teach();
  await all.lines.settled();
  assert.deepEqual(all.judging(), { state: "left", reason: TODAY_FULL });
  assert.deepEqual([all.book().stateOf("op1"), timers.pending.size], ["waiting", 0]);
  // The evening's round judges it: nothing is left to say.
  judgeWith(all.book, all.lineId);
  assert.equal(all.judging(), null);
});

test("今天的次数用完 is said on that Beijing day only; what does not speak of today stays", async (t) => {
  for (const [reason, stays] of [[TODAY_FULL, false], ["今天答案已经跑满 12 次。", false], ["那天的行情记录已经不在了。", true]]) {
    const all = await judgeSetup(t, () => ({ status: "skipped", reason }));
    all.state.now = "2026-12-14T15:59:00.000Z"; // 23:59 in Beijing
    await all.teach();
    await all.lines.settled();
    assert.deepEqual(all.judging(), { state: "left", reason });
    all.state.now = "2026-12-14T16:00:00.000Z";
    assert.deepEqual(all.judging(), stays ? { state: "left", reason } : null, reason);
    assert.equal(all.book().stateOf("op1"), "waiting");
  }
});

test("with the model off, or a fault on the way, it is left with the reason", async (t) => {
  const off = await teachSetup(t);
  await off.teach();
  assert.deepEqual(off.lines.judgingOf("op1"), { state: "left", reason: "模型关着。" });
  const logged = [];
  const all = await judgeSetup(t, () => { throw new Error("坏了"); }, { log: (line) => logged.push(line) });
  await all.teach();
  await all.lines.settled();
  assert.deepEqual(all.judging(), { state: "left", reason: "这一轮出错了。" });
  assert.ok(logged.some((line) => line.includes("坏了")));
  // The queue goes on.
  await all.teach({ opId: "op2", symbol: "sz000409" });
  await all.lines.settled();
  assert.equal(all.judged.length, 2);
});

test("near a plan round it waits and comes back", async (t) => {
  const timers = manualTimers();
  const all = await judgeSetup(t, (input, all, n) => (n < 3 ? { status: "waiting", reason: PLAN_FIRST } : comesThrough(input, all)), { timers });
  await all.teach();
  await all.lines.settled();
  assert.deepEqual(all.judging(), { state: "plan", reason: PLAN_FIRST });
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000]);
  // It does not hold the queue meanwhile.
  await all.teach({ opId: "op2", symbol: "sz000409" });
  await all.lines.settled();
  assert.equal(all.judged.length, 2);
  timers.fire();
  await all.lines.settled();
  assert.deepEqual([all.judged.length, all.judging("op1"), all.judging("op2")], [3, null, null]);
  timers.fire();
  await all.lines.settled();
  assert.equal(all.judged.length, 3, "the other was judged along");

  // Six times more at most, then left.
  const never = manualTimers();
  const kept = await judgeSetup(t, () => ({ status: "waiting", reason: PLAN_FIRST }), { timers: never });
  await kept.teach();
  await kept.lines.settled();
  while (never.pending.size) { never.fire(); await kept.lines.settled(); }
  assert.equal(kept.judged.length, 7);
  assert.deepEqual([kept.judging(), kept.book().stateOf("op1")], [{ state: "left", reason: PLAN_FIRST }, "waiting"]);
});

test("the evening round waiting for the plan does not hold the plan up", async (t) => {
  const timers = manualTimers();
  const rounds = [];
  const logged = [];
  const answerer = { answer: async (input) => {
    rounds.push(input.date);
    return rounds.length === 1 ? [{ lineId: "l1", status: "failed", run: "r1", reason: "没答出来。" }, { lineId: "l2", status: "waiting", reason: PLAN_FIRST }] : [{ lineId: "l2", status: "done", run: "r2" }];
  } };
  const { lines } = await setup(t, { answerer, timers, now: "2026-12-14T13:25:00.000Z", log: (line) => logged.push(line) });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  assert.equal(lines.closeSettled(DATE), false, "going");
  await lines.settled();
  assert.deepEqual([lines.closeSettled(DATE), lines.answersPending(DATE)], [true, true]);
  assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000], "the wait asks the failed line again too");
  assert.ok(logged.some((line) => line.includes(PLAN_FIRST) && line.includes("10 分钟后再试（第 1 次）")));
  timers.fire();
  await lines.settled();
  assert.deepEqual([rounds, lines.closeSettled(DATE), lines.answersPending(DATE), timers.pending.size], [[DATE, DATE], true, false, 0]);
});

test("a late day book leaves the wait for the plan its own six tries", async (t) => {
  const timers = manualTimers();
  let rounds = 0;
  const answerer = { answer: async () => { rounds += 1; return [rounds <= 5 ? { lineId: null, status: "waiting", reason: NOT_IN_DAY_BOOK } : { lineId: "l1", status: "waiting", reason: PLAN_FIRST }]; } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING, log: () => {} });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  while (timers.pending.size) { timers.fire(); await lines.settled(); }
  assert.equal(rounds, 5 + 7, "five for the day book, then the plan's: one and six more");
  assert.equal(lines.answersPending(DATE), false);
});

test("a line that failed is still asked again once the waits are used up", async (t) => {
  const timers = manualTimers();
  let rounds = 0;
  const answerer = { answer: async () => { rounds += 1; return rounds <= 7 ? [failedAnswer, { lineId: "l2", status: "waiting", reason: PLAN_FIRST }] : [{ lineId: "l1", status: "done", run: "r2" }]; } };
  const { lines } = await setup(t, { answerer, timers, now: EVENING, log: () => {} });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual([...timers.pending.values()].map((timer) => timer.ms), [10 * 60_000]);
    timers.fire();
    await lines.settled();
  }
  assert.deepEqual([rounds, ...[...timers.pending.values()].map((timer) => timer.ms)], [7, HALF_HOUR]);
  timers.fire();
  await lines.settled();
  assert.deepEqual([rounds, timers.pending.size], [8, 0]);
});

test("a cold line that failed does not have the close made again", async (t) => {
  const timers = manualTimers();
  const { lines } = await setup(t, { answerer: { answer: async () => [{ lineId: "l1", status: "done", run: "r1" }, { ...failedAnswer, lineId: "l9", cold: true }] }, timers, now: EVENING });
  await lines.closeDay({ date: DATE, stocks: POOL, at: EVENING });
  await lines.settled();
  assert.deepEqual([timers.pending.size, lines.closeSettled(DATE)], [0, true]);
});

test("after a restart the example is just waiting", async (t) => {
  const all = await judgeSetup(t, () => ({ status: "waiting", reason: PLAN_FIRST }), { timers: manualTimers() });
  await all.teach();
  await all.lines.settled();
  const again = createLineService({ store: all.store, themes: all.themes, reasons: null, answers: all.answers, teachings: all.book, answerer: { judge: async () => { throw new Error("not asked"); } }, now: () => new Date(NOW) });
  assert.equal(again.judgingOf("op1"), null);
  assert.equal((await again.teach(TAUGHT)).duplicate, true);
  await again.settled();
  assert.equal(again.judgingOf("op1"), null);
  assert.deepEqual(all.book().pendingLines(), [{ lineId: all.lineId, day: "2026-12-11" }], "the evening must judge it");
});

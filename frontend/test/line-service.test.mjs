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

async function setup(t, { seed = [], reasons = DEEPSEEK, dayBook = null, namer = null, slow = false, reasonBook = null, askTimeoutMs, log } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "line-service-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  const real = createThemesService({ store, seed });
  // A slow save lets another call run in the gap, if nothing keeps them apart.
  const themes = slow ? { ...real, upsert: async (input) => { await new Promise((resolve) => setTimeout(resolve, 5)); return real.upsert(input); } } : real;
  let n = 0;
  const asked = [];
  const lines = createLineService({
    store, themes, dayBook, namer,
    reasons: reasonBook ?? { reasonsFor: async (date, stocks) => { asked.push(date); return new Map([...reasons].filter(([symbol]) => stocks.some((s) => s.symbol === symbol))); } },
    now: () => new Date(NOW),
    newId: () => `id${++n}`,
    ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
    ...(log ? { log } : {}),
  });
  const records = () => store.readLines(LEDGER_FILE).records;
  return { store, themes, lines, records, asked };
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

test("a named main line gets its theme at a look, once, and the change is on record", async (t) => {
  const { lines, themes } = await setup(t);
  await namedLine(lines);
  const look = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  assert.equal(look.basis, "reason");
  const found = look.lines.find((l) => l.lineId === "l1");
  assert.equal(found.main, true);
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

test("a candidate that is a main line at two looks goes to the namer once", async (t) => {
  const calls = [];
  const namer = { name: async (input) => { calls.push(input); } };
  const { lines, themes } = await setup(t, { namer });
  const first = await lines.look({ date: DATE, stocks: POOL, at: T1 });
  const candidate = first.lines.find((l) => l.candidate);
  assert.equal(candidate.tag, "DeepSeek概念");
  assert.equal(candidate.main, true);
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
const candidate = (tag) => ({ key: `tag:${tag}`, lineId: null, name: tag, industry: tag, tag, candidate: true, main: true, limitUpCount: 5, leader: null, members: [], outcome: "candidate", themeId: null, themeName: null, reason: null });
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

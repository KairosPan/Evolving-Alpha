import test from "node:test";
import assert from "node:assert/strict";
import { QUIET_DAYS, themeIdOf, themeForLine, planThemeSync, planThemeFold } from "../line-themes.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createThemesService } from "../themes-service.mjs";
import { foldLedger, planDecision } from "../line-ledger.mjs";

const POOL_SOURCE = { label: "同花顺涨停池", url: "https://data.10jqka.com.cn/datacenter/limitup/" };
const LINK = { label: "人民日报：国产算力，撑起中国AI下一程", url: "https://finance.sina.com.cn/7x24/" };
const meta = (n) => ({ id: `r${n}`, at: `2026-12-14T01:${String(n).padStart(2, "0")}:00.000Z`, by: "owner", run: null, why: "", evidence: [] });
let counter = 0;
const apply = (records, decision, by = "owner") => {
  counter += 1;
  const p = planDecision(foldLedger(records), decision, { ...meta(counter), by });
  assert.ok(p.record, JSON.stringify(p));
  return [...records, p.record];
};
const lineDecision = (id, name, links = []) => ({ kind: "line.create", line: { id, name, catalyst: "国产算力催化", events: [], links, pending: false } });
const codes = new Map();
const sym = (name) => {
  if (!codes.has(name)) codes.set(name, `sh60${String(1000 + codes.size).padStart(4, "0")}`);
  return codes.get(name);
};
const stockOf = (spec) => { const [name, streak] = spec.split(":"); return { symbol: sym(name), name, streak: Number(streak) }; };
const mainGroup = (lineId, specs) => {
  const members = specs.map(stockOf);
  return { key: `line:${lineId}`, lineId, name: lineId, tag: null, candidate: false, limitUpCount: members.length, leader: members[0], members };
};
const NAMES5 = ["浙大网新:3", "云鼎科技:2", "杭钢股份:2", "航锦科技:2", "恒为科技:1"];
const base = (extra = []) => {
  counter = 0;
  let r = apply([], lineDecision("l1", "国产算力", [LINK]));
  for (const d of extra) r = apply(r, d);
  return r;
};
const member = (name, role) => ({ symbol: sym(name), name, role });
const agentTheme = (over = {}) => ({
  id: "line-l1", name: "国产算力", description: "国产算力催化", index: null,
  cores: ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"].map((n) => member(n, "领涨")),
  followers: [member("恒为科技", "同题材观察")], universeNote: "x", sources: [POOL_SOURCE, LINK], ...over,
});
const link = (owner, themeId = "line-l1", lineId = "l1") => ({ kind: "theme.link", themeId, lineId, owner });
const written = (theme, lineId = "l1") => ({ kind: "theme.change", themeId: theme.id, lineId, action: "create", before: null, after: theme });
const run = (records, groups, themes, quiet = () => 0, extra = {}) => planThemeSync({ state: foldLedger(records), groups, themes, quiet, poolSource: POOL_SOURCE, ...extra });
// A line's stage of the day (line-stages.mjs), as far as the plan reads it.
const stageOf = (tier, boards = 3, limitUps = 5) => () => ({ tier, leader: { symbol: sym("浙大网新"), name: "浙大网新", boards }, limitUps });
const MAIN = { stageOf: stageOf("主线") };

test("a named line that is the day's main line, without a theme, gets one, leaders first", () => {
  const [action] = run(base(), [mainGroup("l1", NAMES5)], [], () => 0, MAIN);
  assert.equal(action.kind, "create");
  assert.equal(action.why, "这条线今天是主线（龙头 浙大网新 3 板，涨停 5 家），还没有题材。");
  assert.equal(action.themeId, "line-l1");
  assert.equal(action.lineId, "l1");
  assert.equal(action.before, null);
  assert.deepEqual(action.after.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
  assert.ok(action.after.cores.every((m) => m.role === "领涨"));
  assert.deepEqual(action.after.followers.map((m) => m.name), ["恒为科技"]);
  assert.equal(action.after.followers[0].role, "同题材观察");
  assert.deepEqual(action.after.sources, [POOL_SOURCE, LINK]);
  assert.equal(action.after.name, "国产算力");
  assert.equal(action.after.description, "国产算力催化");
  assert.equal(action.after.index, null);
  assert.equal(themeIdOf("l1"), "line-l1");
});

test("themeForLine caps at 4 leaders and 20 followers", () => {
  const names = Array.from({ length: 30 }, (_, i) => `股票${String.fromCodePoint(0x4e00 + i)}:1`);
  const state = foldLedger(base());
  const theme = themeForLine(state.lines.get("l1"), mainGroup("l1", names), { poolSource: POOL_SOURCE });
  assert.equal(theme.cores.length, 4);
  assert.equal(theme.followers.length, 20);
});

// 2026-12-18: the agent's theme is moved over too (folding themes that share a line is planThemeFold's).
test("when a line was merged away, its themes are moved over to the line it went into", () => {
  let r = base();
  r = apply(r, lineDecision("l2", "AI算力"));
  r = apply(r, link("agent"));
  r = apply(r, link("owner", "mine", "l1"));
  r = apply(r, { kind: "line.merge", from: "l1", into: "l2" });
  const mine = agentTheme({ id: "mine", name: "我的" });
  const actions = run(r, [], [agentTheme(), mine]);
  assert.deepEqual(actions.map((a) => [a.kind, a.themeId, a.lineId]), [["relink", "line-l1", "l2"], ["relink", "mine", "l2"]]);
  assert.equal(actions[0].why, "这条线并进了“AI算力”，题材改挂到它上面。");
  assert.equal(actions[0].after, null);
});

test("a full list answers noRoom with the list's own words, and nothing is planned for the theme", () => {
  const themes = Array.from({ length: 16 }, (_, i) => ({ ...agentTheme({ id: `t${i}`, name: `题材${i}` }), cores: [member(`甲${String.fromCodePoint(0x4e00 + i)}`, "领涨")], followers: [] }));
  const actions = run(base(), [mainGroup("l1", NAMES5)], themes, () => 0, MAIN);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, "noRoom");
  assert.equal(actions[0].why, "题材最多 16 个，先删掉一个再加。");
  assert.equal(actions[0].themeId, "line-l1");
});

test("an agent theme takes today's leaders and keeps the others behind them", () => {
  let r = base();
  const old = agentTheme({
    name: "旧名", cores: [member("老龙", "领涨"), member("杭钢股份", "领涨")], followers: [member("恒为科技", "同题材观察")],
  });
  r = apply(r, written(old));
  const groups = [mainGroup("l1", ["浙大网新:3", "云鼎科技:2", "杭钢股份:2", "航锦科技:2", "新龙:1"])];
  const actions = run(r, groups, [old]);
  assert.deepEqual(actions.map((a) => a.kind), ["members", "rename"]);
  const [members, rename] = actions;
  assert.deepEqual(members.after.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
  assert.deepEqual(members.after.followers.map((m) => m.name), ["新龙", "老龙", "恒为科技"]);
  assert.equal(members.before, old);
  assert.equal(rename.before, members.after);
  assert.equal(rename.after.name, "国产算力");
  assert.equal(rename.after.followers.length, 3);
});

// A full agent theme (4 + 20) that takes new limit-ups must let someone go.
// The owner's or a session's picks (a note other than the rules' 领涨 and
// 同题材观察) go last; first the default member longest without a limit-up
// (never seen is longest), the one further down first on a tie.
const placed = (name) => member(name, `${name}：所有者放的，12-17 说要跟`);
const fullTheme = (followers) => agentTheme({ cores: ["甲一", "甲二", "甲三", "甲四"].map((n) => member(n, "领涨")), followers });
const kanji = (i) => String.fromCodePoint(0x4e00 + i);

test("a full agent theme lets its default members go first, the longest without a limit-up first; placed ones stay", () => {
  // The placed ones at the end, where cutting the list short would drop them.
  const followers = [...Array.from({ length: 18 }, (_, i) => member(`跟${kanji(i)}`, "同题材观察")), placed("放一"), placed("放二")];
  const theme = fullTheme(followers);
  let r = base();
  r = apply(r, written(theme));
  // 跟二、跟三、跟四 never seen limiting up; 跟五 on 12-08; the rest on 12-11.
  const last = new Map(followers.slice(0, 18).map((m, i) => [m.symbol, [2, 3, 4].includes(i) ? null : i === 5 ? "2026-12-08" : "2026-12-11"]));
  for (const name of ["甲一", "甲二", "甲三", "甲四"]) last.set(sym(name), "2026-12-11");
  const lastUp = (symbol) => last.get(symbol) ?? null;
  const [action] = run(r, [mainGroup("l1", ["新一:3", "新二:2", "新三:1"])], [theme], () => 0, { lastUp });
  assert.equal(action.kind, "members");
  const names = [...action.after.cores, ...action.after.followers].map((m) => m.name);
  assert.equal(names.length, 24);
  assert.deepEqual(names.slice(0, 7), ["新一", "新二", "新三", "甲一", "甲二", "甲三", "甲四"]);
  assert.ok(names.includes("放一") && names.includes("放二"), "the placed ones are kept though never seen limiting up");
  assert.ok(names.includes(`跟${kanji(5)}`), "12-08 is more recent than never");
  assert.ok(names.includes(`跟${kanji(17)}`), "the last default stays: it limited up on 12-11");
  for (const i of [2, 3, 4]) assert.ok(!names.includes(`跟${kanji(i)}`), `跟${kanji(i)} goes`);
  // Their notes stay with them.
  assert.equal(action.after.followers.find((m) => m.name === "放一").role, "放一：所有者放的，12-17 说要跟");
});

test("on a full theme of placed ones today's new limit-ups wait outside, said once as no room; nobody placed is let go", () => {
  const theme = { ...fullTheme(Array.from({ length: 20 }, (_, i) => placed(`放${kanji(i)}`))), cores: ["甲一", "甲二", "甲三", "甲四"].map(placed) };
  let r = base();
  r = apply(r, written(theme));
  // 甲一 is today's highest board: the stocks stay in their places (the order is the next task's).
  const actions = run(r, [mainGroup("l1", ["甲一:3", "新一:2", "新二:1", "新三:1"])], [theme], () => 0, { lastUp: () => null });
  assert.deepEqual(actions.map((a) => a.kind), ["noRoom"]);
  assert.equal(actions[0].why, "已满 24 只，你或会话放的不挤掉，今天有 3 只涨停没放进去。");
  assert.equal(actions[0].themeId, "line-l1");
  assert.equal(actions[0].after, null);
});

test("a full theme with a few default members lets those go for today's limit-ups, the oldest first, the later one first on a tie", () => {
  const followers = Array.from({ length: 20 }, (_, i) => (i < 17 ? placed(`放${kanji(i)}`) : member(`跟${kanji(i)}`, "同题材观察")));
  const theme = { ...fullTheme(followers), cores: ["甲一", "甲二", "甲三", "甲四"].map((n, i) => (i === 0 ? member(n, "领涨") : placed(n))) };
  let r = base();
  r = apply(r, written(theme));
  // Four defaults (甲一, 跟十七..跟十九), none ever seen limiting up, three new: the three further down go.
  const actions = run(r, [mainGroup("l1", ["新一:3", "新二:2", "新三:1"])], [theme], () => 0, { lastUp: () => null });
  assert.deepEqual(actions.map((a) => a.kind), ["members"]);
  const names = [...actions[0].after.cores, ...actions[0].after.followers].map((m) => m.name);
  assert.equal(names.length, 24);
  for (const i of [17, 18, 19]) assert.ok(!names.includes(`跟${kanji(i)}`), `跟${kanji(i)} goes`);
  assert.ok(names.includes("甲一"), "the first of the tied defaults stays");
  assert.deepEqual(names.slice(0, 3), ["新一", "新二", "新三"]);
  assert.equal(names.filter((n) => n.startsWith("放") || ["甲二", "甲三", "甲四"].includes(n)).length, 20, "all twenty placed ones stay");
});

test("more limit-ups in a day than a theme holds: the lowest go, and the note does not blame placed stocks there are none of", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  const names = [...NAMES5, ...Array.from({ length: 21 }, (_, i) => `新${kanji(i)}:1`)];
  const actions = run(r, [mainGroup("l1", names)], [agentTheme()]);
  assert.deepEqual(actions.map((a) => a.kind), ["members", "noRoom"]);
  assert.equal([...actions[0].after.cores, ...actions[0].after.followers].length, 24);
  assert.equal(actions[1].why, "已满 24 只，今天有 2 只涨停没放进去。");
});

test("a theme with room loses nobody", () => {
  let r = base();
  const theme = agentTheme({ followers: [placed("放一"), member("恒为科技", "同题材观察")] });
  r = apply(r, written(theme));
  const [action] = run(r, [mainGroup("l1", ["新一:3", "新二:2", "新三:1"])], [theme], () => 0, { lastUp: () => null });
  assert.deepEqual([...action.after.cores, ...action.after.followers].map((m) => m.name),
    ["新一", "新二", "新三", "浙大网新", "云鼎科技", "杭钢股份", "航锦科技", "放一", "恒为科技"]);
});

test("an agent theme already matching today plans nothing", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [agentTheme()]), []);
});

// Only the order changed, and today's highest board is not first: reordered,
// once a day (`reordered`: the themes reordered by order alone already that day).
test("an agent theme whose highest board today is not first is reordered, once a day", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  const today = mainGroup("l1", ["恒为科技:4", "航锦科技:3", "杭钢股份:2", "云鼎科技:2", "浙大网新:1"]);
  const theme = agentTheme();
  const actions = run(r, [today], [theme]);
  assert.deepEqual(actions.map((a) => a.kind), ["members"]);
  assert.equal(actions[0].why, "今天这条线身位最高的恒为科技不在第一位，只调先后（一天一次）。");
  assert.deepEqual(actions[0].after.cores.map((m) => m.name), ["恒为科技", "航锦科技", "杭钢股份", "云鼎科技"]);
  assert.deepEqual(actions[0].after.followers.map((m) => [m.name, m.role]), [["浙大网新", "同题材观察"]]);
  assert.equal(actions[0].before, theme);
  assert.deepEqual(run(r, [today], [agentTheme()], () => 0, { reordered: new Set(["line-l1"]) }), [], "already reordered today");
  // The highest board already first, the rest in another order: left as it is.
  const sameTop = mainGroup("l1", ["浙大网新:4", "恒为科技:3", "航锦科技:2", "杭钢股份:2", "云鼎科技:1"]);
  assert.deepEqual(run(r, [sameTop], [agentTheme()]), []);
  // The first leader is as high as any today (an earlier seal alone does not put another one first).
  const tied = mainGroup("l1", ["恒为科技:3", "浙大网新:3", "航锦科技:2", "杭钢股份:2", "云鼎科技:1"]);
  assert.deepEqual(run(r, [tied], [agentTheme()]), []);
  // The first leader did not limit up today: the day's highest goes first.
  const without = mainGroup("l1", ["恒为科技:1", "航锦科技:1", "杭钢股份:1", "云鼎科技:1", "新一:1"]);
  assert.equal(run(r, [without], [agentTheme()])[0].after.cores[0].name, "恒为科技");
});

test("a change of who is on the theme is made whatever was reordered that day", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  const actions = run(r, [mainGroup("l1", ["新龙:5", ...NAMES5])], [agentTheme()], () => 0, { reordered: new Set(["line-l1"]) });
  assert.deepEqual(actions.map((a) => a.kind), ["members"]);
  assert.equal(actions[0].after.cores[0].name, "新龙");
});

test("a line whose owner's theme the owner deleted gets no theme made again", () => {
  let r = base();
  r = apply(r, link("owner", "my-compute"));
  // my-compute is off the list: the line is the main line again, nothing is planned for it.
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [], () => 0, MAIN), []);
  // While the owner's theme is on the list, it is appended to as before.
  const mine = agentTheme({ id: "my-compute", followers: [] , cores: [member("浙大网新", "领涨")] });
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [mine]).map((a) => a.kind), ["append"]);
});

test("an owner's theme only gets followers appended, up to twenty", () => {
  let r = base();
  r = apply(r, link("owner"));
  const mine = agentTheme({ followers: Array.from({ length: 18 }, (_, i) => member(`跟${String.fromCodePoint(0x4e00 + i)}`, "同题材观察")) });
  const names = [...NAMES5, "新甲:1", "新乙:1"];
  const [action] = run(r, [mainGroup("l1", names)], [mine]);
  assert.equal(action.kind, "append");
  assert.equal(action.after.followers.length, 20);
  assert.deepEqual(action.after.followers.slice(0, 18), mine.followers);
  assert.equal(action.after.followers[18].name, "恒为科技");
  assert.deepEqual(action.after.cores, mine.cores);
  assert.equal(action.after.name, mine.name);
  assert.equal(run(r, [mainGroup("l1", names)], [mine]).length, 1);
});

test("an owner's theme with twenty followers answers noRoom", () => {
  let r = base();
  r = apply(r, link("owner"));
  const full = agentTheme({ followers: Array.from({ length: 20 }, (_, i) => member(`跟${String.fromCodePoint(0x4e00 + i)}`, "同题材观察")) });
  const [action] = run(r, [mainGroup("l1", NAMES5)], [full]);
  assert.equal(action.kind, "noRoom");
  assert.equal(action.why, "跟着走的已满 20 只。");
});

test("an agent theme of a line quiet for five days is retired", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  assert.equal(QUIET_DAYS, 5);
  const [action] = run(r, [], [agentTheme()], () => 5);
  assert.equal(action.kind, "retire");
  assert.equal(action.after, null);
  assert.equal(action.why, "这条线连续 5 个交易日没有涨停。");
  assert.deepEqual(run(r, [], [agentTheme()], () => 4), []);
  // quiet count high but the line had a limit-up today: kept
  assert.deepEqual(run(r, [mainGroup("l1", ["浙大网新:1"])], [agentTheme()], () => 9), []);
});

test("an agent theme the owner edited is reported and left alone", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  const edited = agentTheme({ name: "我改的" });
  const actions = run(r, [mainGroup("l1", ["浙大网新:3", "新人:2", "新二:1", "新三:1", "新四:1"])], [edited], () => 9);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, "handEdited");
  assert.equal(actions[0].before, edited);
  // member order matters
  const swapped = agentTheme({ cores: [...agentTheme().cores].reverse() });
  assert.equal(run(r, [], [swapped])[0].kind, "handEdited");
});

test("an agent theme the ledger never wrote is not hand-edited", () => {
  let r = base();
  r = apply(r, link("agent"));
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [agentTheme()]), []);
});

test("a theme whose line is gone, and unlinked themes, plan nothing", () => {
  let r = base();
  r = apply(r, link("agent"));
  r = [...r, { v: 1, id: "u1", at: "2026-12-14T02:00:00.000Z", by: "owner", run: null, why: "", evidence: [], kind: "undo", target: r[0].id }];
  assert.deepEqual(run(r, [], [agentTheme(), agentTheme({ id: "free" })], () => 9), []);
});

test("candidates and industry groups plan nothing", () => {
  const cand = { ...mainGroup("l1", NAMES5), lineId: null, candidate: true, tag: "DeepSeek概念", key: "tag:deepseek概念" };
  const industry = { ...mainGroup("l1", NAMES5), lineId: null, key: "industry:IT服务Ⅱ" };
  assert.deepEqual(run(base(), [cand, industry], [], () => 0, MAIN), []);
});

test("a line below the main tier gets no theme, over the naming bar or not; without a stage none is made", () => {
  assert.deepEqual(run(base(), [mainGroup("l1", ["浙大网新:1", "云鼎科技:1"])], [], () => 0, { stageOf: () => null }), [], "under the naming bar");
  const fiveFirstBoards = mainGroup("l1", ["浙大网新:1", "云鼎科技:1", "杭钢股份:1", "航锦科技:1", "恒为科技:1"]);
  for (const tier of ["启动", "确认", null])
    assert.deepEqual(run(base(), [fiveFirstBoards], [], () => 0, { stageOf: stageOf(tier, 1) }), [], `a ${tier} line`);
  assert.deepEqual(run(base(), [mainGroup("l1", NAMES5)], []), [], "no stage given");
});

test("a branch line gets a theme too, and the why says it is a branch line", () => {
  const [action] = run(base(), [mainGroup("l1", NAMES5)], [], () => 0, { stageOf: stageOf("支线", 4, 6) });
  assert.equal(action.kind, "create");
  assert.equal(action.why, "这条线今天到了主线档，是支线（龙头 浙大网新 4 板，涨停 6 家），还没有题材。");
});

test("a theme a line has follows its limit-ups by the naming bar, whatever the line's stage", () => {
  let r = base();
  r = apply(r, link("agent"));
  r = apply(r, written(agentTheme()));
  const today = mainGroup("l1", ["新龙:2", "浙大网新:1", "云鼎科技:1", "杭钢股份:1", "航锦科技:1"]);
  assert.deepEqual(run(r, [today], [agentTheme()], () => 0, { stageOf: stageOf("启动", 2) }).map((a) => a.kind), ["members"]);
  let o = base();
  o = apply(o, link("owner"));
  assert.deepEqual(run(o, [today], [agentTheme()], () => 0, { stageOf: stageOf(null, 2) }).map((a) => a.kind), ["append"]);
});

test("the theme a line gets is one the themes service accepts, with the planned update on top", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "line-themes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createThemesService({ store: createStore({ dir }), seed: [] });
  const [action] = run(base(), [mainGroup("l1", NAMES5)], [], () => 0, MAIN);
  const saved = await service.upsert(action.after);
  assert.equal(saved.id, "line-l1");
  assert.deepEqual(saved.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
});

// ---- a new word's theme (stage 3) ----

const fact = (name) => member(name, "12-16 首板，开盘啦口径带 JEPA，没核实");
const smallGroup = (lineId, specs) => {
  const members = specs.map(stockOf);
  return { key: `line:${lineId}`, lineId, name: lineId, tag: null, candidate: false, limitUpCount: members.length, leader: members[0], members };
};

test("a young new word's theme gathers today's limit-ups at the end of its followers before its line is main", () => {
  const theme = agentTheme({ cores: ["千里科技", "思特奇"].map((n) => member(n, "领涨")), followers: [] });
  let r = base();
  r = apply(r, written(theme));
  const groups = [smallGroup("l1", ["思特奇:2", "新股:1"])];
  const young = run(r, groups, [theme], () => 0, { young: new Set(["line-l1"]) });
  assert.deepEqual(young.map((a) => a.kind), ["append"]);
  assert.deepEqual(young[0].after.cores, theme.cores);
  assert.deepEqual(young[0].after.followers.map((m) => [m.name, m.role]), [["新股", "同题材观察"]]);
  assert.equal(young[0].after.name, theme.name);
  // Not young: nothing below the main line.
  assert.deepEqual(run(r, groups, [theme]), []);
  // Nothing new: nothing.
  assert.deepEqual(run(r, [smallGroup("l1", ["思特奇:2"])], [theme], () => 0, { young: new Set(["line-l1"]) }), []);
});

test("a young new word's theme whose line is over the naming bar goes by the agent's rules", () => {
  const theme = agentTheme({ cores: ["千里科技", "思特奇"].map((n) => member(n, "领涨")), followers: [] });
  let r = base();
  r = apply(r, written(theme));
  const actions = run(r, [mainGroup("l1", NAMES5)], [theme], () => 0, { young: new Set(["line-l1"]) });
  assert.equal(actions[0].kind, "members");
});

test("a dated fact for a role is the rules' own: not a placed stock, let go first, its role follows its place", () => {
  const followers = [...Array.from({ length: 19 }, (_, i) => member(`跟${kanji(i)}`, "同题材观察")), fact("事实")];
  const theme = fullTheme(followers);
  let r = base();
  r = apply(r, written(theme));
  const last = new Map(followers.slice(0, 19).map((m) => [m.symbol, "2026-12-11"]));
  for (const name of ["甲一", "甲二", "甲三", "甲四"]) last.set(sym(name), "2026-12-11");
  const [action] = run(r, [mainGroup("l1", ["新一:3", "新二:2", "新三:1"])], [theme], () => 0, { lastUp: (s) => last.get(s) ?? null });
  const names = [...action.after.cores, ...action.after.followers].map((m) => m.name);
  assert.ok(!names.includes("事实"), "never seen limiting up and not placed: it goes");
  // Kept, it takes the role of its place.
  const roomy = agentTheme({ followers: [fact("事实")] });
  const r2 = apply(base(), written(roomy));
  const [moved] = run(r2, [mainGroup("l1", ["事实:3", ...NAMES5.slice(1)])], [roomy]);
  assert.equal([...moved.after.cores, ...moved.after.followers].find((m) => m.name === "事实").role, "领涨");
});

test("a line on the main tier held for its new word's theme gets no regular theme from the rules", () => {
  assert.deepEqual(run(base(), [mainGroup("l1", NAMES5)], [], () => 0, { ...MAIN, held: new Set(["l1"]) }), []);
  assert.equal(run(base(), [mainGroup("l1", NAMES5)], [], () => 0, MAIN)[0].kind, "create", "not held, the same line gets one");
});

// ---- 2026-12-18: themes on one line are folded into one (planThemeFold) ----

const fold = (records, themes) => planThemeFold({ state: foldLedger(records), themes });
const twoLinesMerged = (first, second) => {
  let r = base();
  r = apply(r, lineDecision("l2", "算力租赁"));
  r = apply(r, first);
  r = apply(r, second);
  return apply(r, { kind: "line.merge", from: "l2", into: "l1" });
};
const leaseTheme = (over = {}) => agentTheme({
  id: "line-l2", name: "算力租赁",
  cores: ["浙大网新", "润泽科技"].map((n) => member(n, "领涨")),
  followers: [member("恒为科技", "同题材观察"), member("首都在线", "同题材观察")], ...over,
});

test("two agent themes on one line: the one on the line kept is kept, the other's stocks go to its followers and it is retired", () => {
  const r = twoLinesMerged(link("agent"), link("agent", "line-l2", "l2"));
  const [plan, ...rest] = fold(r, [leaseTheme(), agentTheme()]);
  assert.equal(rest.length, 0);
  assert.equal(plan.lineId, "l1");
  assert.equal(plan.keeper.themeId, "line-l1");
  assert.equal(plan.keeper.action, "members");
  assert.deepEqual(plan.keeper.after.cores, agentTheme().cores, "the leaders do not move");
  assert.deepEqual(plan.keeper.after.followers.map((m) => [m.name, m.role]), [["恒为科技", "同题材观察"], ["润泽科技", "同题材观察"], ["首都在线", "同题材观察"]]);
  assert.equal(plan.keeper.why, "同一条线“国产算力”上的题材“算力租赁”并进来。");
  assert.equal(plan.noRoom, null);
  assert.deepEqual(plan.retire.map((x) => [x.themeId, x.why]), [["line-l2", "和题材“国产算力”挂在同一条线“国产算力”上，并成一份，留“国产算力”。"]]);
  assert.deepEqual(plan.retire[0].before, leaseTheme());
});

test("an agent theme on one line with the owner's goes into the owner's, at the end of its followers; the owner's leaders and notes stay", () => {
  const mine = agentTheme({ id: "mine", name: "我的算力", cores: [member("浙大网新", "龙头")], followers: [member("云鼎科技", "中军")] });
  const r = twoLinesMerged(link("owner", "mine", "l2"), link("agent"));
  // An identity the owner adopted on the agent's theme comes along; the rules' own roles do not.
  const agent = agentTheme({ cores: [member("杭钢股份", "补涨龙"), member("浙大网新", "领涨")], followers: [member("航锦科技", "同题材观察")], reasonWords: ["算力"] });
  const [plan] = fold(r, [mine, agent]);
  assert.equal(plan.keeper.themeId, "mine", "the owner's theme is kept, though the agent's sits on the line kept");
  assert.equal(plan.keeper.action, "append");
  assert.deepEqual(plan.keeper.after.cores, mine.cores);
  assert.deepEqual(plan.keeper.after.followers.map((m) => [m.name, m.role]), [["云鼎科技", "中军"], ["杭钢股份", "补涨龙"], ["航锦科技", "同题材观察"]]);
  assert.equal(plan.keeper.after.reasonWords, undefined, "the owner's theme gets no words");
  assert.deepEqual(plan.retire.map((x) => x.themeId), ["line-l1"]);
});

test("two agent themes folded: the words of the one retired go to the one kept", () => {
  const r = twoLinesMerged(link("agent"), link("agent", "line-l2", "l2"));
  const [plan] = fold(r, [agentTheme({ reasonWords: ["DeepSeek"] }), leaseTheme({ reasonWords: ["算力租赁", "DeepSeek"] })]);
  assert.deepEqual(plan.keeper.after.reasonWords, ["DeepSeek", "算力租赁"]);
});

test("the words folded stay within what a theme holds: six at most, the kept one's first", () => {
  const r = twoLinesMerged(link("agent"), link("agent", "line-l2", "l2"));
  const [plan] = fold(r, [agentTheme({ reasonWords: ["甲一", "甲二", "甲三", "甲四", "甲五"] }), leaseTheme({ reasonWords: ["乙一", "乙二", "乙三"] })]);
  assert.deepEqual(plan.keeper.after.reasonWords, ["甲一", "甲二", "甲三", "甲四", "甲五", "乙一"]);
});

test("no room in the followers: the stocks left out are said, nobody on the kept theme is let go, and the other is still retired", () => {
  const names = Array.from({ length: 19 }, (_, i) => `跟${String.fromCodePoint(0x4e00 + i)}`);
  const mine = agentTheme({ id: "mine", name: "我的算力", followers: names.map((n) => member(n, "同题材观察")) });
  const r = twoLinesMerged(link("owner", "mine", "l1"), link("agent", "line-l2", "l2"));
  const [plan] = fold(r, [mine, leaseTheme()]);
  assert.equal(plan.keeper.after.followers.length, 20);
  assert.deepEqual(plan.keeper.after.followers.slice(0, 19), mine.followers);
  assert.equal(plan.keeper.after.followers[19].name, "润泽科技");
  assert.equal(plan.noRoom, "跟着走的已满 20 只，并过来的恒为科技、首都在线没放进去。");
  assert.deepEqual(plan.retire.map((x) => x.themeId), ["line-l2"]);
});

test("nothing new to add: only the retire", () => {
  const r = twoLinesMerged(link("agent"), link("agent", "line-l2", "l2"));
  const [plan] = fold(r, [agentTheme(), leaseTheme({ cores: [member("浙大网新", "领涨")], followers: [] })]);
  assert.equal(plan.keeper.after, null);
  assert.deepEqual(plan.retire.map((x) => x.themeId), ["line-l2"]);
});

test("two owner's themes on one line are left as they are: the owner folds them himself", () => {
  const r = twoLinesMerged(link("owner"), link("owner", "line-l2", "l2"));
  assert.deepEqual(fold(r, [agentTheme(), leaseTheme()]), []);
});

test("an agent theme edited by hand is not folded at that look (it is the owner's from then on)", () => {
  let r = twoLinesMerged(link("agent"), link("agent", "line-l2", "l2"));
  r = apply(r, written(agentTheme()), "rule");
  assert.deepEqual(fold(r, [agentTheme({ name: "我改的" }), leaseTheme()]), []);
});

test("one theme a line, deleted themes, and themes off the ledger are not folded", () => {
  let r = base();
  r = apply(r, lineDecision("l2", "算力租赁"));
  r = apply(r, link("agent"));
  r = apply(r, link("agent", "line-l2", "l2"));
  // A deleted theme's link (an older delete, before theme.unlink) is not on the list: not counted.
  r = apply(r, link("owner", "gone", "l1"));
  assert.deepEqual(fold(r, [agentTheme(), leaseTheme(), agentTheme({ id: "unknown" })]), []);
});

test("a line with an owner's theme the owner deleted (on record) gets no theme made again", () => {
  let r = base([link("owner", "mine")]);
  counter += 1;
  const p = planDecision(foldLedger(r), { kind: "theme.unlink", themeId: "mine", themeName: "我的" }, { ...meta(counter), by: "owner" });
  r = [...r, p.record];
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [], () => 0, MAIN), []);
});

test("a line whose agent theme the owner deleted on the page gets no theme made again", () => {
  let r = base([link("agent")]);
  counter += 1;
  r = [...r, planDecision(foldLedger(r), { kind: "theme.unlink", themeId: "line-l1" }, { ...meta(counter), by: "owner" }).record];
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [], () => 0, MAIN), []);
});

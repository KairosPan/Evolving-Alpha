import test from "node:test";
import assert from "node:assert/strict";
import { QUIET_DAYS, themeIdOf, themeForLine, planThemeSync } from "../line-themes.mjs";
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
  cores: ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"].map((n) => member(n, "龙头")),
  followers: [member("恒为科技", "同题材观察")], universeNote: "x", sources: [POOL_SOURCE, LINK], ...over,
});
const link = (owner, themeId = "line-l1", lineId = "l1") => ({ kind: "theme.link", themeId, lineId, owner });
const written = (theme, lineId = "l1") => ({ kind: "theme.change", themeId: theme.id, lineId, action: "create", before: null, after: theme });
const run = (records, groups, themes, quiet = () => 0) => planThemeSync({ state: foldLedger(records), groups, themes, quiet, poolSource: POOL_SOURCE });

test("a named main line without a theme gets one, leaders first", () => {
  const [action] = run(base(), [mainGroup("l1", NAMES5)], []);
  assert.equal(action.kind, "create");
  assert.equal(action.themeId, "line-l1");
  assert.equal(action.lineId, "l1");
  assert.equal(action.before, null);
  assert.deepEqual(action.after.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
  assert.ok(action.after.cores.every((m) => m.role === "龙头"));
  assert.deepEqual(action.after.followers.map((m) => m.name), ["恒为科技"]);
  assert.equal(action.after.followers[0].role, "同题材观察");
  assert.deepEqual(action.after.sources, [POOL_SOURCE, LINK]);
  assert.equal(action.after.name, "国产算力");
  assert.equal(action.after.description, "国产算力催化");
  assert.equal(action.after.index, null);
  assert.equal(themeIdOf("l1"), "line-l1");
});

test("themeForLine caps at 4 leaders and 12 followers", () => {
  const names = Array.from({ length: 20 }, (_, i) => `股票${String.fromCodePoint(0x4e00 + i)}:1`);
  const state = foldLedger(base());
  const theme = themeForLine(state.lines.get("l1"), mainGroup("l1", names), { poolSource: POOL_SOURCE });
  assert.equal(theme.cores.length, 4);
  assert.equal(theme.followers.length, 12);
});

test("when a line was merged away, its agent theme is retired and an owner's theme is moved over", () => {
  let r = base();
  r = apply(r, lineDecision("l2", "AI算力"));
  r = apply(r, link("agent"));
  r = apply(r, link("owner", "mine", "l1"));
  r = apply(r, { kind: "line.merge", from: "l1", into: "l2" });
  const mine = agentTheme({ id: "mine", name: "我的" });
  const actions = run(r, [], [agentTheme(), mine]);
  assert.deepEqual(actions.map((a) => a.kind), ["retire", "relink"]);
  assert.equal(actions[0].why, "这条线并进了“AI算力”。");
  assert.equal(actions[0].after, null);
  assert.equal(actions[1].lineId, "l2");
  assert.equal(actions[1].themeId, "mine");
});

test("a full list answers noRoom with the list's own words, and nothing is planned for the theme", () => {
  const themes = Array.from({ length: 16 }, (_, i) => ({ ...agentTheme({ id: `t${i}`, name: `题材${i}` }), cores: [member(`甲${String.fromCodePoint(0x4e00 + i)}`, "龙头")], followers: [] }));
  const actions = run(base(), [mainGroup("l1", NAMES5)], themes);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, "noRoom");
  assert.equal(actions[0].why, "题材最多 16 个，先删掉一个再加。");
  assert.equal(actions[0].themeId, "line-l1");
});

test("an agent theme takes today's leaders and keeps the others behind them", () => {
  let r = base();
  const old = agentTheme({
    name: "旧名", cores: [member("老龙", "龙头"), member("杭钢股份", "龙头")], followers: [member("恒为科技", "同题材观察")],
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

test("an agent theme already matching today plans nothing", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [agentTheme()]), []);
});

test("an agent theme with today's stocks in another order is left as it is", () => {
  let r = base();
  r = apply(r, written(agentTheme()));
  const reordered = mainGroup("l1", ["恒为科技:4", "航锦科技:3", "杭钢股份:2", "云鼎科技:2", "浙大网新:1"]);
  assert.deepEqual(run(r, [reordered], [agentTheme()]), []);
});

test("a line whose owner's theme the owner deleted gets no theme made again", () => {
  let r = base();
  r = apply(r, link("owner", "my-compute"));
  // my-compute is off the list: the line is main again, nothing is planned for it.
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], []), []);
  // While the owner's theme is on the list, it is appended to as before.
  const mine = agentTheme({ id: "my-compute", followers: [] , cores: [member("浙大网新", "龙头")] });
  assert.deepEqual(run(r, [mainGroup("l1", NAMES5)], [mine]).map((a) => a.kind), ["append"]);
});

test("an owner's theme only gets followers appended, up to twelve", () => {
  let r = base();
  r = apply(r, link("owner"));
  const mine = agentTheme({ followers: Array.from({ length: 10 }, (_, i) => member(`跟${String.fromCodePoint(0x4e00 + i)}`, "同题材观察")) });
  const names = [...NAMES5, "新甲:1", "新乙:1"];
  const [action] = run(r, [mainGroup("l1", names)], [mine]);
  assert.equal(action.kind, "append");
  assert.equal(action.after.followers.length, 12);
  assert.deepEqual(action.after.followers.slice(0, 10), mine.followers);
  assert.equal(action.after.followers[10].name, "恒为科技");
  assert.deepEqual(action.after.cores, mine.cores);
  assert.equal(action.after.name, mine.name);
  assert.equal(run(r, [mainGroup("l1", names)], [mine]).length, 1);
});

test("an owner's theme with twelve followers answers noRoom", () => {
  let r = base();
  r = apply(r, link("owner"));
  const full = agentTheme({ followers: Array.from({ length: 12 }, (_, i) => member(`跟${String.fromCodePoint(0x4e00 + i)}`, "同题材观察")) });
  const [action] = run(r, [mainGroup("l1", NAMES5)], [full]);
  assert.equal(action.kind, "noRoom");
  assert.equal(action.why, "跟着走的已满 12 只。");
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
  assert.deepEqual(run(base(), [cand, industry], []), []);
});

test("a line that is not a main line gets no theme", () => {
  assert.deepEqual(run(base(), [mainGroup("l1", ["浙大网新:1", "云鼎科技:1"])], []), []);
});

test("the theme a line gets is one the themes service accepts, with the planned update on top", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "line-themes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createThemesService({ store: createStore({ dir }), seed: [] });
  const [action] = run(base(), [mainGroup("l1", NAMES5)], []);
  const saved = await service.upsert(action.after);
  assert.equal(saved.id, "line-l1");
  assert.deepEqual(saved.cores.map((m) => m.name), ["浙大网新", "云鼎科技", "杭钢股份", "航锦科技"]);
});

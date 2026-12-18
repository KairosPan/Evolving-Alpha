import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORE_GROUPS } from "../core-sector-config.mjs";
import { createCoreSectorService, isSectorStockSymbol, MAX_SECTOR_RESOURCES } from "../core-sector-service.mjs";
import { createNameResolver, createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";
import { createThemesService } from "../themes-service.mjs";

// A data directory path inside a fresh temp dir; the directory itself does not exist yet.
async function dataDir(t) {
  const tmp = await mkdtemp(join(tmpdir(), "themes-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return join(tmp, "workbench");
}

const twoDigitNames = async (symbols) => new Map(symbols.map((s) => [s, `名${s.slice(-2)}`]));

async function serviceIn(t, options = {}) {
  const dir = await dataDir(t);
  const store = createStore({ dir });
  return {
    dir,
    file: join(dir, "themes.json"),
    themes: createThemesService({ store, resolveNames: twoDigitNames, ...options }),
  };
}

// A theme that keeps every rule; tests spread a change over it.
const valid = (change = {}) => ({ id: "x", name: "题材", index: null, cores: [{ symbol: "sh601985" }], followers: [], ...change });
const codes = (count, start = 0) =>
  Array.from({ length: count }, (_, i) => ({ symbol: `sz0020${String(start + i).padStart(2, "0")}` }));
// Codes sz001000 upward: none of them is in the seed.
const freshCodes = (count, start = 0) => Array.from({ length: count }, (_, i) => ({ symbol: `sz00${1000 + start + i}` }));
const bare = (members) => members.map(({ symbol }) => ({ symbol }));

test("the seed is listed without writing; upsert adds, remove drops; a theme that breaks a rule is refused", async (t) => {
  const { dir, themes } = await serviceIn(t);
  assert.deepEqual(themes.list().map((t) => t.id), ["yang", "robotics", "media", "lighting"]);
  assert.equal(existsSync(dir), false); // reading the seed writes nothing
  const saved = await themes.upsert({ id: "nuclear", name: "核电", index: null, cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz000777" }] });
  assert.deepEqual(saved.cores, [{ symbol: "sh601985", name: "名85", role: "龙头" }]);
  assert.deepEqual(themes.list().map((t) => t.id), ["yang", "robotics", "media", "lighting", "nuclear"]);
  themes.remove("lighting");
  assert.equal(themes.list().length, 4);
  for (const bad of [{ id: "Bad" }, { name: "" }, { cores: [] }, { cores: [{ symbol: "bj830001" }] }, { index: { symbol: "1090" } },
                     { followers: Array.from({ length: 21 }, (_, i) => ({ symbol: `sz0020${String(i).padStart(2, "0")}` })) }])
    await assert.rejects(() => themes.upsert({ id: "x", name: "题材", index: null, cores: [{ symbol: "sh601985" }], followers: [], ...bad }), RangeError);
});

test("upsert fills missing names and roles, keeps given ones, and saves the whole list as { v: 1, themes }", async (t) => {
  const asked = [];
  const { file, themes } = await serviceIn(t, {
    resolveNames: async (symbols) => (asked.push(symbols), new Map([["sh601985", "中国核电"], ["sz000777", ""]])),
  });
  const saved = await themes.upsert({
    id: "nuclear",
    name: "核电",
    index: { symbol: "BK0001" },
    cores: [{ symbol: "sh601985" }],
    followers: [{ symbol: "sz000777" }, { symbol: "sz002130", name: "沃尔核材", role: "设备" }, { symbol: "sz300001" }],
  });
  assert.deepEqual(asked, [["sh601985", "sz000777", "sz300001"]], "only the codes without a name are looked up");
  assert.deepEqual(saved, {
    id: "nuclear",
    name: "核电",
    description: "",
    index: { symbol: "BK0001", name: "BK0001", source: "eastmoney" },
    cores: [{ symbol: "sh601985", name: "中国核电", role: "龙头" }],
    followers: [
      { symbol: "sz000777", name: "sz000777", role: "同题材观察" }, // a blank name found is no name
      { symbol: "sz002130", name: "沃尔核材", role: "设备" },
      { symbol: "sz300001", name: "sz300001", role: "同题材观察" }, // not found: the code stands in
    ],
    universeNote: "",
  });
  assert.equal(Object.hasOwn(saved, "sources"), false);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, themes: [...CORE_GROUPS, saved] });

  asked.length = 0;
  const named = await themes.upsert({
    id: "nuclear",
    name: "核电",
    index: { symbol: "BK0001", name: "核电板块", source: "eastmoney" },
    cores: [{ symbol: "sh601985", name: "中国核电" }],
    followers: [],
  });
  assert.deepEqual(asked, [], "every name given: nothing is looked up");
  assert.deepEqual(named.index, { symbol: "BK0001", name: "核电板块", source: "eastmoney" });
  assert.deepEqual(themes.list().at(-1), named);
});

test("upsert of an existing theme replaces it in place and keeps the description, note and sources it was not sent", async (t) => {
  const { themes } = await serviceIn(t);
  const [yang, robotics] = CORE_GROUPS;
  const edited = await themes.upsert({ id: "yang", name: "羊", index: null, cores: [{ symbol: "sz002242" }], followers: [{ symbol: "sz002696" }] });
  assert.equal(edited.name, "羊");
  assert.equal(edited.description, yang.description);
  assert.equal(edited.universeNote, yang.universeNote);
  assert.deepEqual(edited.sources, yang.sources);
  assert.deepEqual(edited.cores, yang.cores); // codes it already had keep their saved names and roles
  assert.deepEqual(edited.followers, [yang.followers[0]]);
  assert.deepEqual(themes.list().map((t) => t.id), ["yang", "robotics", "media", "lighting"]);
  assert.deepEqual(themes.list()[0], edited);

  const sent = await themes.upsert({ ...edited, description: "新说明", universeNote: "", sources: [] });
  assert.equal(sent.description, "新说明");
  assert.equal(sent.universeNote, "");
  assert.deepEqual(sent.sources, []);

  const noSources = await themes.upsert({ id: "robotics", name: "机器人", index: robotics.index, cores: robotics.cores, followers: [] });
  assert.equal(Object.hasOwn(noSources, "sources"), false);
  assert.equal(noSources.description, robotics.description);
  assert.deepEqual(noSources.cores, robotics.cores);
});

test("a theme may carry its ignition day with what drove it, and what came after; an edit that leaves them out keeps them", async (t) => {
  const { themes } = await serviceIn(t);
  const base = { id: "quantum", name: "量子科技", index: null, cores: [{ symbol: "sz002268", name: "电科网安" }], followers: [] };
  const plain = await themes.upsert(base);
  assert.deepEqual([Object.hasOwn(plain, "ignition"), Object.hasOwn(plain, "catalysts")], [false, false]);
  const ignition = { date: "2026-11-30", driver: "题材自己的消息，当天 4 只首板" };
  const set = await themes.upsert({ ...base, ignition, catalysts: [{ date: "2026-12-02", text: "联合声明" }, { date: "2026-12-01", text: "论文发布" }] });
  assert.deepEqual(set.ignition, ignition);
  assert.deepEqual(set.catalysts, [{ date: "2026-12-01", text: "论文发布" }, { date: "2026-12-02", text: "联合声明" }], "kept by date");
  // What the theme editor sends: neither. They stay.
  const edited = await themes.upsert({ ...base, name: "量子" });
  assert.deepEqual([edited.ignition, edited.catalysts.length], [ignition, 2]);
  assert.deepEqual(themes.list().find((theme) => theme.id === "quantum").ignition, ignition);
  // null takes the ignition away; an empty list, the catalysts.
  const cleared = await themes.upsert({ ...base, ignition: null, catalysts: [] });
  assert.deepEqual([Object.hasOwn(cleared, "ignition"), Object.hasOwn(cleared, "catalysts")], [false, false]);
  for (const bad of [{ date: "2026-11-31", driver: "x" }, { date: "2026-11-30" }, { date: "2026-11-30", driver: "" }, { date: "2026-11-30", driver: "两行\n的话" },
    { date: "2026-11-30", driver: "x", url: "https://example.com" }, "2026-11-30", { date: "2026-11-30", driver: "字".repeat(161) }])
    await assert.rejects(themes.upsert({ ...base, ignition: bad }), /起爆日要有日期（例如 2026-11-30）和当天的驱动/, JSON.stringify(bad));
  for (const bad of [[{ date: "2026-12-01" }], [{ date: "12-01", text: "x" }], "x", Array(9).fill({ date: "2026-12-01", text: "x" }), [{ date: "2026-12-01", text: "字".repeat(121) }]])
    await assert.rejects(themes.upsert({ ...base, catalysts: bad }), /后面的催化最多 8 条/, JSON.stringify(bad).slice(0, 60));
});

test("a theme may carry the words its limit-up reasons name it by; an edit that leaves them out keeps them", async (t) => {
  const { themes } = await serviceIn(t);
  const base = { id: "quantum", name: "量子科技", index: null, cores: [{ symbol: "sz002268", name: "电科网安" }], followers: [] };
  assert.equal(Object.hasOwn(await themes.upsert(base), "reasonWords"), false);
  const worded = await themes.upsert({ ...base, reasonWords: ["量子", "密码"] });
  assert.deepEqual(worded.reasonWords, ["量子", "密码"]);
  // What the theme editor sends: no words. They stay.
  assert.deepEqual((await themes.upsert({ ...base, name: "量子" })).reasonWords, ["量子", "密码"]);
  assert.deepEqual(themes.list().find((theme) => theme.id === "quantum").reasonWords, ["量子", "密码"]);
  // An empty list takes them away.
  assert.equal(Object.hasOwn(await themes.upsert({ ...base, reasonWords: [] }), "reasonWords"), false);
  const reason = /涨停原因的关键词最多 6 个，每个 2 到 8 个字，不带空格和加号，不重复。/;
  for (const bad of ["量子", ["量"], ["量子", "量子"], ["量子+密码"], ["量 子"], [" 量子"], [1], Array(7).fill(0).map((_, i) => `关键词${i}`), ["一二三四五六七八九"]])
    await assert.rejects(themes.upsert({ ...base, reasonWords: bad }), reason, JSON.stringify(bad));
});

test("list() hands out copies: changing one changes neither the seed nor the next list", async (t) => {
  const { themes } = await serviceIn(t);
  const listed = themes.list();
  listed[0].name = "改了";
  listed[0].cores.push({ symbol: "sz000001", name: "平安银行", role: "龙头" });
  listed.pop();
  assert.deepEqual(themes.list(), CORE_GROUPS);
  assert.equal(CORE_GROUPS[0].name, "羊字辈");

  const saved = await themes.upsert(valid());
  saved.name = "改了";
  assert.equal(themes.list().at(-1).name, "题材");
});

test("limits: 16 themes, 1 to 4 leaders, up to 20 followers, 12-character names, 32-character ids, no code twice in a theme", async (t) => {
  const { themes } = await serviceIn(t);
  // The four seed themes and twelve more.
  for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"]) await themes.upsert(valid({ id }));
  assert.equal(themes.list().length, 16);
  await assert.rejects(() => themes.upsert(valid({ id: "m" })), RangeError);
  assert.equal(themes.list().length, 16);
  await themes.upsert(valid({ id: "a", name: "改名" })); // replacing one is not adding one
  themes.remove("d");

  const accepted = [
    { name: "一二三四五六七八九十甲乙" },
    { cores: codes(4) },
    { followers: codes(20) },
    { cores: codes(4), followers: codes(20, 4) },
    { id: "a".repeat(32) },
    { id: "0-a-" },
    { index: { symbol: "BK1090", name: "机器人概念" } },
    { sources: [{ label: "来源", url: "https://example.com/a" }] },
    { cores: [{ symbol: "sz002724" }], followers: [{ symbol: "sh600261" }] }, // codes other themes also use
    { cores: [{ symbol: "sh688836" }, { symbol: "sz300750" }, { symbol: "sh600000" }, { symbol: "sz000001" }] },
  ];
  // Fifteen themes now; each accepted one is added and taken out again.
  for (const change of accepted) {
    const saved = await themes.upsert(valid({ id: "d", ...change }));
    assert.equal(saved.id, change.id ?? "d", JSON.stringify(change));
    themes.remove(saved.id);
  }

  const refused = [
    { name: "一二三四五六七八九十甲乙丙" },
    { cores: codes(5) },
    { followers: codes(21) },
    { id: "a".repeat(33) },
    { id: "-a" },
    { id: "a_b" },
    { cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sh601985" }] },
    { followers: [{ symbol: "sz000777" }, { symbol: "sz000777" }] },
    { cores: [{ symbol: "sh601985" }, { symbol: "sh601985" }] },
    // Codes the sector board cannot fetch, though they look like A-share codes.
    { cores: [{ symbol: "sh689001" }] },
    { followers: [{ symbol: "sh680001" }] },
  ];
  for (const change of refused)
    await assert.rejects(() => themes.upsert(valid({ id: "d", ...change })), RangeError, JSON.stringify(change));
});

test("every seed theme keeps the rules, and the whole seed fits the sector board", async (t) => {
  const { themes } = await serviceIn(t, { seed: [], resolveNames: async () => assert.fail("seed themes carry every name") });
  for (const seedTheme of CORE_GROUPS) {
    for (const member of [...seedTheme.cores, ...seedTheme.followers])
      assert.ok(isSectorStockSymbol(member.symbol), `${seedTheme.id}: ${member.symbol}`);
    assert.deepEqual(await themes.upsert(structuredClone(seedTheme)), seedTheme, seedTheme.id);
  }
  assert.deepEqual(themes.list(), CORE_GROUPS);
  assert.doesNotThrow(() => createCoreSectorService({ groups: themes.list() }));
});

test("all themes together stay within the sector board's limit on stocks and indices; shared ones count once", async (t) => {
  const { file, themes } = await serviceIn(t, { seed: [] });
  // Seven themes of 24 stocks and an index each (175), then 16 stocks and an index: exactly 192.
  const full = (id, start, index, followers = 20) =>
    valid({ id, index: { symbol: index }, cores: freshCodes(4, start), followers: freshCodes(followers, start + 4) });
  for (const [i, id] of ["a", "b", "c", "d", "e", "f", "g"].entries()) await themes.upsert(full(id, i * 24, `BK000${i + 1}`));
  assert.equal(MAX_SECTOR_RESOURCES, 192);
  await themes.upsert(full("h", 168, "BK0008", 12));
  assert.equal(themes.list().length, 8);
  const atCap = readFileSync(file, "utf8");

  for (const over of [
    valid({ id: "i", cores: freshCodes(1, 500) }), // one new stock
    valid({ id: "i", index: { symbol: "BK0009" }, cores: freshCodes(1, 0) }), // one new index
    full("h", 168, "BK0008", 13), // a replaced theme that grows
  ]) {
    const error = await themes.upsert(over).then(() => null, (refusal) => refusal);
    assert.ok(error instanceof RangeError, JSON.stringify(over));
    assert.match(error.message, /最多 192 只.*会有 193 个/);
    assert.equal(readFileSync(file, "utf8"), atCap);
  }
  // Codes and an index other themes already use add nothing.
  await themes.upsert(valid({ id: "i", index: { symbol: "BK0001" }, cores: freshCodes(4, 0), followers: freshCodes(12, 16) }));
  assert.equal(themes.list().length, 9);
  assert.doesNotThrow(() => createCoreSectorService({ groups: themes.list() }));
});

test("the list holds 16 themes; a 17th is refused with how to make room, and deleting one makes room again", async (t) => {
  const { file, themes } = await serviceIn(t, { seed: [] });
  for (let i = 0; i < 16; i++) await themes.upsert(valid({ id: `t${i}`, cores: codes(1, i) }));
  assert.equal(themes.list().length, 16);
  assert.doesNotThrow(() => createCoreSectorService({ groups: themes.list() }));
  const atCap = readFileSync(file, "utf8");
  const error = await themes.upsert(valid({ id: "t16", cores: codes(1, 16) })).then(() => null, (refusal) => refusal);
  assert.ok(error instanceof RangeError);
  assert.equal(error.message, "题材最多 16 个，先删掉一个再加。");
  assert.equal(readFileSync(file, "utf8"), atCap);
  // A theme already on the list can still be changed in place.
  await themes.upsert(valid({ id: "t3", name: "改过", cores: codes(1, 3) }));
  assert.equal(themes.list()[3].name, "改过");
  themes.remove("t0");
  await themes.upsert(valid({ id: "t16", cores: codes(1, 16) }));
  assert.deepEqual(themes.list().map((theme) => theme.id).slice(-2), ["t15", "t16"]);
  assert.equal(themes.list().length, 16);
});

test("editing a theme keeps the saved names, roles and index name of what it still has; only new codes are looked up", async (t) => {
  const asked = [];
  const { themes } = await serviceIn(t, { resolveNames: async (symbols) => (asked.push(symbols), twoDigitNames(symbols)) });
  const robotics = CORE_GROUPS[1];
  const edited = await themes.upsert({
    id: "robotics",
    name: robotics.name,
    index: { symbol: robotics.index.symbol },
    cores: bare(robotics.cores),
    followers: bare(robotics.followers),
  });
  assert.deepEqual(edited, robotics);
  assert.deepEqual(asked, [], "every code already has a saved name");

  // sz002896 moves up to the leaders, sh688836 down to the followers; sz002031 is new.
  const moved = await themes.upsert({
    id: "robotics",
    name: "机器人",
    index: { symbol: "BK1090" },
    cores: [{ symbol: "sh603278" }, { symbol: "sz002896" }],
    followers: [{ symbol: "sh688836" }, { symbol: "sh603667", role: "电机" }, { symbol: "sz002031" }, { symbol: "sz300718", name: "长盛" }],
  });
  assert.deepEqual(asked, [["sz002031"]]);
  assert.deepEqual(moved.cores, [
    { symbol: "sh603278", name: "大业股份", role: "用户关注核心" },
    { symbol: "sz002896", name: "中大力德", role: "龙头" }, // moved: keeps its name, takes the leader default
  ]);
  assert.deepEqual(moved.followers, [
    { symbol: "sh688836", name: "宇树科技", role: "同题材观察" },
    { symbol: "sh603667", name: "五洲新春", role: "电机" },
    { symbol: "sz002031", name: "名31", role: "同题材观察" },
    { symbol: "sz300718", name: "长盛", role: "同题材 / 行业观察" },
  ]);
  assert.deepEqual(moved.index, robotics.index);
  assert.equal(moved.description, robotics.description);
  assert.equal(moved.universeNote, robotics.universeNote);

  // A different index code does not inherit the old index's name; a code
  // dropped and added back is looked up again.
  asked.length = 0;
  const reindexed = await themes.upsert({ id: "robotics", name: "机器人", index: { symbol: "BK0001" }, cores: [{ symbol: "sh603278" }], followers: [] });
  assert.deepEqual(reindexed.index, { symbol: "BK0001", name: "BK0001", source: "eastmoney" });
  const back = await themes.upsert({ id: "robotics", name: "机器人", index: { symbol: "BK0001" }, cores: [{ symbol: "sh603278" }, { symbol: "sz002896" }], followers: [] });
  assert.deepEqual(asked, [["sz002896"]]);
  assert.deepEqual(back.cores[1], { symbol: "sz002896", name: "名96", role: "龙头" });
});

test("a name that is only the code is no name: the next save of that theme looks it up again", async (t) => {
  const asked = [];
  let working = false;
  const { themes } = await serviceIn(t, {
    resolveNames: async (symbols) => (asked.push(symbols), working ? twoDigitNames(symbols) : new Map()),
  });
  const outage = await themes.upsert(valid({ id: "nuclear", cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz000777", name: "中核科技" }] }));
  assert.deepEqual(outage.cores, [{ symbol: "sh601985", name: "sh601985", role: "龙头" }]);
  assert.deepEqual(asked, [["sh601985"]]);

  // Quotes are back: the same edit asks for exactly the code saved as its own name.
  working = true;
  asked.length = 0;
  const recovered = await themes.upsert(valid({ id: "nuclear", cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz000777" }] }));
  assert.deepEqual(asked, [["sh601985"]]);
  assert.deepEqual(recovered.cores, [{ symbol: "sh601985", name: "名85", role: "龙头" }]);
  assert.deepEqual(recovered.followers, [{ symbol: "sz000777", name: "中核科技", role: "同题材观察" }]);
  assert.deepEqual(themes.list().at(-1), recovered);

  // A name sent as the code itself counts as no name too; the saved name stands.
  asked.length = 0;
  const sentCode = await themes.upsert(valid({ id: "nuclear", cores: [{ symbol: "sh601985", name: "sh601985" }], followers: [{ symbol: "sz002130", name: "sz002130" }] }));
  assert.deepEqual(asked, [["sz002130"]]);
  assert.deepEqual(sentCode.cores[0].name, "名85");
  assert.deepEqual(sentCode.followers[0].name, "名30");

  // Still not found: the code stays as the stand-in.
  working = false;
  asked.length = 0;
  const notFound = await themes.upsert(valid({ id: "nuclear", cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz300001" }] }));
  assert.deepEqual(asked, [["sz300001"]]);
  assert.equal(notFound.followers[0].name, "sz300001");
});

test("a refused theme leaves the saved list alone, and before the first save creates nothing", async (t) => {
  const { dir, file, themes } = await serviceIn(t);
  const refused = [
    null,
    [],
    "x",
    {},
    { ...valid(), id: undefined },
    { ...valid(), opId: randomUUID() },
    { ...valid(), name: "   " },
    { ...valid(), name: 7 },
    { ...valid(), description: null },
    { ...valid(), universeNote: 1 },
    { ...valid(), index: undefined },
    { ...valid(), index: "BK1090" },
    { ...valid(), index: { symbol: "bk1090" } },
    { ...valid(), index: { symbol: "BK1090", name: "" } },
    { ...valid(), index: { symbol: "BK1090", source: "tencent" } },
    { ...valid(), index: { symbol: "BK1090", url: "https://example.com" } },
    { ...valid(), cores: undefined },
    { ...valid(), cores: "sh601985" },
    { ...valid(), cores: [, { symbol: "sh601985" }] }, // a hole
    { ...valid(), cores: ["sh601985"] },
    { ...valid(), cores: [{ symbol: "SH601985" }] },
    { ...valid(), cores: [{ symbol: "sh000001" }] },
    { ...valid(), cores: [{ symbol: "sh601985", name: "" }] },
    { ...valid(), cores: [{ symbol: "sh601985", role: null }] },
    { ...valid(), cores: [{ symbol: "sh601985", note: "x" }] },
    { ...valid(), followers: undefined },
    { ...valid(), followers: [{ symbol: "sh601985 " }] },
    { ...valid(), sources: "https://example.com" },
    { ...valid(), sources: [{ label: "来源", url: "http://example.com" }] },
    { ...valid(), sources: [{ label: "来源", url: "javascript:alert(1)" }] },
    { ...valid(), sources: [{ label: "", url: "https://example.com" }] },
    { ...valid(), sources: [{ label: "来源", url: "https://example.com", note: "x" }] },
  ];
  for (const input of refused) await assert.rejects(() => themes.upsert(input), RangeError, JSON.stringify(input));
  assert.equal(existsSync(dir), false);

  await themes.upsert(valid());
  const saved = readFileSync(file, "utf8");
  for (const input of refused) await assert.rejects(() => themes.upsert(input), RangeError, JSON.stringify(input));
  assert.equal(readFileSync(file, "utf8"), saved);
});

test("remove() of a theme that is not there is refused and writes nothing", async (t) => {
  const { dir, file, themes } = await serviceIn(t);
  assert.throws(() => themes.remove("nuclear"), RangeError);
  assert.equal(existsSync(dir), false);
  themes.remove("yang");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, themes: CORE_GROUPS.slice(1) });
  assert.throws(() => themes.remove("yang"), RangeError);
  for (const id of ["robotics", "media", "lighting"]) themes.remove(id);
  assert.deepEqual(themes.list(), [], "an empty list is a list");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, themes: [] });
});

test("two saves waiting on names at once both land", async (t) => {
  const answers = [];
  const { themes } = await serviceIn(t, {
    resolveNames: () => new Promise((resolve) => answers.push(() => resolve(new Map()))),
  });
  const first = themes.upsert(valid({ id: "first" }));
  const second = themes.upsert(valid({ id: "second" }));
  assert.equal(answers.length, 2);
  answers[1]();
  await second;
  answers[0]();
  await first;
  assert.deepEqual(themes.list().map((t) => t.id).slice(-2), ["second", "first"]);
});

test("a damaged or wrong-shape themes.json is reported, never swapped for the seed or overwritten", async (t) => {
  const { dir, file, themes } = await serviceIn(t);
  mkdirSync(dir);
  writeFileSync(file, "{");
  assert.throws(() => themes.list(), SyntaxError);
  await assert.rejects(() => themes.upsert(valid()), SyntaxError);
  assert.throws(() => themes.remove("yang"), SyntaxError);
  assert.equal(readFileSync(file, "utf8"), "{");

  const stored = structuredClone(CORE_GROUPS[1]);
  const { role, ...roleless } = stored.cores[0];
  for (const content of [
    null,
    [],
    { themes: [] },
    { v: 2, themes: [] },
    { v: 1 },
    { v: 1, themes: "yang" },
    { v: 1, themes: [], note: "extra" },
    { v: 1, themes: [{ ...stored, cores: [roleless] }] },
    { v: 1, themes: [{ ...stored, description: undefined }] },
    { v: 1, themes: [{ ...stored, index: { symbol: "BK1090", name: "机器人概念" } }] },
    { v: 1, themes: [{ ...stored, extra: 1 }] },
    { v: 1, themes: [stored, stored] },
    { v: 1, themes: Array.from({ length: 17 }, (_, i) => ({ ...stored, id: `t${i}` })) },
    { v: 1, themes: [{ ...stored, cores: [{ symbol: "sh689009", name: "九号公司", role: "龙头" }] }] },
    // Nine themes of 24 different stocks: 216, over the sector board's 192.
    {
      v: 1,
      themes: Array.from({ length: 9 }, (_, i) => ({
        ...stored,
        id: `t${i}`,
        index: null,
        cores: freshCodes(4, i * 24).map(({ symbol }) => ({ symbol, name: symbol, role: "龙头" })),
        followers: freshCodes(20, i * 24 + 4).map(({ symbol }) => ({ symbol, name: symbol, role: "同题材观察" })),
      })),
    },
  ]) {
    const text = JSON.stringify(content);
    writeFileSync(file, text);
    // Not a RangeError: the request was fine, the saved file is not.
    const notRange = (error) => error instanceof Error && !(error instanceof RangeError);
    assert.throws(() => themes.list(), notRange, text);
    await assert.rejects(() => themes.upsert(valid()), notRange, text);
    assert.throws(() => themes.remove("robotics"), notRange, text);
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

async function start(t, options) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  // Sends JSON with the right token unless `headers` overrides it (null drops a header).
  const send = (method, path, body, headers = {}) => {
    const all = { "Content-Type": "application/json", "X-Workbench-Token": requestToken, ...headers };
    for (const key of Object.keys(all)) if (all[key] === null) delete all[key];
    return fetch(base + path, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  return { base, port, send };
}

const nuclear = { name: "核电", index: null, cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz000777" }] };

test("PUT /api/themes/:id needs the token; GET reads back; DELETE answers 204, then 404", async (t) => {
  const { file, themes } = await serviceIn(t);
  const { base, send } = await start(t, { themes });
  const first = await fetch(`${base}/api/themes`);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { themes: CORE_GROUPS });

  const refused = await send("PUT", "/api/themes/nuclear", nuclear, { "X-Workbench-Token": null });
  assert.equal(refused.status, 403);
  assert.equal(existsSync(file), false);

  const saved = await send("PUT", "/api/themes/nuclear", nuclear);
  assert.equal(saved.status, 200);
  const { theme } = await saved.json();
  assert.equal(theme.id, "nuclear");
  assert.deepEqual(theme.followers, [{ symbol: "sz000777", name: "名77", role: "同题材观察" }]);
  const back = await (await fetch(`${base}/api/themes`)).json();
  assert.deepEqual(back, { themes: [...CORE_GROUPS, theme] });

  assert.equal((await send("PUT", "/api/themes/Bad!", nuclear)).status, 400);
  assert.equal((await send("DELETE", "/api/themes/Bad!")).status, 400);

  const removed = await send("DELETE", "/api/themes/nuclear", undefined, { "Content-Type": null });
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), "");
  assert.deepEqual(await (await fetch(`${base}/api/themes`)).json(), { themes: CORE_GROUPS });
  const again = await send("DELETE", "/api/themes/nuclear");
  assert.equal(again.status, 404);
  assert.deepEqual(await again.json(), { error: { code: "NOT_FOUND", message: "没有这个题材，刷新页面后再试。" } });

  for (const [method, path, allow] of [
    ["POST", "/api/themes", "GET"],
    ["PUT", "/api/themes", "GET"],
    ["GET", "/api/themes/yang", "PUT, DELETE"],
    ["POST", "/api/themes/yang", "PUT, DELETE"],
  ]) {
    const res = await send(method, path);
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.equal(res.headers.get("allow"), allow, `${method} ${path}`);
  }
  assert.equal((await fetch(`${base}/api/themes?x=1`)).status, 400);
  assert.equal((await send("PUT", "/api/themes/nuclear?x=1", nuclear)).status, 400);
});

test("PUT takes a theme without opId whose id matches the path; DELETE takes no body; reasons come back as 400", async (t) => {
  const calls = [];
  const spy = {
    list: () => [{ id: "yang" }],
    upsert: async (input) => {
      calls.push(["upsert", input]);
      throw new RangeError("原因写在这里");
    },
    remove: (id) => calls.push(["remove", id]),
  };
  const { send } = await start(t, { themes: spy });
  for (const body of [
    { ...nuclear, opId: randomUUID() },
    { ...nuclear, id: "other" },
    { ...nuclear, id: 7 },
    { ...nuclear, extra: 1 },
    [nuclear],
    "nuclear",
    null,
    7,
  ]) {
    const res = await send("PUT", "/api/themes/nuclear", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error.code, "INVALID_REQUEST");
  }
  // Any body at all, JSON or not, with or without a Content-Type.
  for (const body of [{}, { opId: randomUUID() }, { id: "yang" }, [], "yang"]) {
    const res = await send("DELETE", "/api/themes/yang", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: { code: "INVALID_REQUEST", message: "删除题材不用带内容。" } });
  }
  assert.equal((await send("DELETE", "/api/themes/yang", "yang", { "Content-Type": null })).status, 400);
  assert.equal((await send("PUT", "/api/themes/nuclear", nuclear, { "Content-Type": "text/plain" })).status, 415);
  assert.deepEqual(calls, []);

  for (const body of [nuclear, { ...nuclear, id: "nuclear" }]) {
    const res = await send("PUT", "/api/themes/nuclear", body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: { code: "INVALID_REQUEST", message: "原因写在这里" } });
  }
  assert.deepEqual(calls, [["upsert", { ...nuclear, id: "nuclear" }], ["upsert", { ...nuclear, id: "nuclear" }]]);

  calls.length = 0;
  assert.equal((await send("DELETE", "/api/themes/media")).status, 404);
  assert.deepEqual(calls, [], "a theme that is not listed is not removed");
  // No Content-Type is needed; one that is sent is not looked at.
  for (const headers of [{ "Content-Type": null }, { "Content-Type": "text/plain" }, {}]) {
    const res = await send("DELETE", "/api/themes/yang", undefined, headers);
    assert.equal(res.status, 204, JSON.stringify(headers));
    assert.equal(await res.text(), "");
  }
  assert.deepEqual(calls, [["remove", "yang"], ["remove", "yang"], ["remove", "yang"]]);
});

test("final fix S10: a DELETE with a body is refused at its first byte, without reading the rest", async (t) => {
  const calls = [];
  const spy = { list: () => [{ id: "yang" }], upsert: async () => {}, remove: (id) => calls.push(id) };
  const { base, port } = await start(t, { themes: spy });
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  let req, guard;
  // A large first piece of a body that never ends: the answer must not wait for the rest.
  const answer = await new Promise((resolve) => {
    req = request({ host: "127.0.0.1", port, path: "/api/themes/yang", method: "DELETE", agent: false,
      headers: { "Content-Type": "application/json", "X-Workbench-Token": requestToken, "Transfer-Encoding": "chunked" } }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
    });
    req.on("error", () => {}); // the server closes the connection while the body is still open
    req.write("x".repeat(64 * 1024));
    guard = setTimeout(() => resolve("no answer while the body was still open"), 2000);
  });
  clearTimeout(guard);
  req.destroy();
  assert.deepEqual(answer, { status: 400, connection: "close", body: { error: { code: "INVALID_REQUEST", message: "删除题材不用带内容。" } } });
  assert.deepEqual(calls, []);
  // Without a body it still deletes.
  const { send } = await start(t, { themes: spy });
  assert.equal((await send("DELETE", "/api/themes/yang", undefined, { "Content-Type": null })).status, 204);
  assert.deepEqual(calls, ["yang"]);
});

test("PUT with the real service: a theme that breaks a rule is 400 with its reason; other failures are 503", async (t) => {
  const { file, themes } = await serviceIn(t);
  const { send } = await start(t, { themes });
  const reasonFor = async (input) => {
    try {
      await themes.upsert(input);
    } catch (error) {
      return error.message;
    }
    assert.fail(`upsert(${JSON.stringify(input)}) should have refused`);
  };
  for (const change of [{ name: "" }, { cores: [] }, { cores: [{ symbol: "bj830001" }] }, { cores: [{ symbol: "sh689001" }] }, { index: { symbol: "1090" } }, { followers: codes(21) }, { index: undefined }]) {
    const body = { ...nuclear, ...change };
    const res = await send("PUT", "/api/themes/nuclear", body);
    assert.equal(res.status, 400, JSON.stringify(change));
    const { error } = await res.json();
    assert.equal(error.code, "INVALID_REQUEST");
    assert.equal(error.message, await reasonFor({ ...body, id: "nuclear" }));
    assert.match(error.message, /[一-鿿]/, "the reason is written in Chinese");
  }
  assert.equal(existsSync(file), false);

  const broken = { list: () => [{ id: "yang" }], upsert: async () => { throw new Error("disk full"); }, remove: () => { throw new Error("disk full"); } };
  const other = await start(t, { themes: broken });
  for (const [method, body] of [["PUT", nuclear], ["DELETE", undefined]]) {
    const res = await other.send(method, "/api/themes/yang", body);
    assert.equal(res.status, 503, method);
    assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
  }
});

test("a damaged themes.json makes GET, PUT and DELETE answer 503 and stays as it was", async (t) => {
  const { dir, file, themes } = await serviceIn(t);
  mkdirSync(dir);
  for (const text of ['{"v":1,"themes":[{"id":"ya', JSON.stringify({ v: 1, themes: [{ id: "yang" }] })]) {
    writeFileSync(file, text);
    const { base, send } = await start(t, { themes });
    for (const res of [await fetch(`${base}/api/themes`), await send("PUT", "/api/themes/nuclear", nuclear), await send("DELETE", "/api/themes/yang")]) {
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
    }
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("the default themes service uses the data directory at first use and names codes through market.quotes", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "themes-route-"));
  const early = join(tmp, "at-construction");
  const dir = join(tmp, "workbench");
  const before = process.env.LUNHUI_WORKBENCH_DATA;
  t.after(async () => {
    if (before === undefined) delete process.env.LUNHUI_WORKBENCH_DATA;
    else process.env.LUNHUI_WORKBENCH_DATA = before;
    await rm(tmp, { recursive: true, force: true });
  });
  const asked = [];
  let failing = false;
  const market = {
    quotes: async (symbols) => {
      asked.push(symbols);
      if (failing) throw new Error("行情获取失败");
      return { quotes: symbols.map((symbol) => ({ symbol, name: `名${symbol.slice(-2)}` })) };
    },
  };
  // Switched after construction: a store built eagerly would keep `early`.
  process.env.LUNHUI_WORKBENCH_DATA = early;
  const { base, send } = await start(t, { market });
  process.env.LUNHUI_WORKBENCH_DATA = dir;

  assert.deepEqual(await (await fetch(`${base}/api/themes`)).json(), { themes: CORE_GROUPS });
  assert.equal(existsSync(dir), false, "a GET must not create the data directory");

  const body = { ...nuclear, followers: [{ symbol: "sz000777" }, { symbol: "sz002130", name: "沃尔核材" }] };
  const saved = await (await send("PUT", "/api/themes/nuclear", body)).json();
  assert.deepEqual(asked, [["sh601985", "sz000777"]]);
  assert.deepEqual(saved.theme.cores, [{ symbol: "sh601985", name: "名85", role: "龙头" }]);
  assert.deepEqual(saved.theme.followers.map((s) => s.name), ["名77", "沃尔核材"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "themes.json"), "utf8")).themes.at(-1), saved.theme);

  asked.length = 0;
  const named = { ...nuclear, cores: [{ symbol: "sh601985", name: "中国核电" }], followers: [] };
  assert.equal((await send("PUT", "/api/themes/nuclear", named)).status, 200);
  assert.deepEqual(asked, [], "no name missing: no quote request");

  failing = true;
  const unnamed = await send("PUT", "/api/themes/nuclear", nuclear);
  assert.equal(unnamed.status, 200);
  assert.deepEqual((await unnamed.json()).theme.followers, [{ symbol: "sz000777", name: "sz000777", role: "同题材观察" }]);
  assert.equal(existsSync(early), false);
});

test("names are asked of market.quotes 20 codes at a time; a failed ask returns what was found so far", async () => {
  const symbols = Array.from({ length: 25 }, (_, i) => `sz0020${String(i).padStart(2, "0")}`);
  const asked = [];
  let failAt = Infinity;
  const resolve = createNameResolver({
    quotes: async (batch) => {
      asked.push(batch);
      if (asked.length >= failAt) throw new Error("行情获取失败");
      return { quotes: batch.map((symbol) => ({ symbol, name: `名${symbol.slice(-2)}` })) };
    },
  });
  const all = await resolve(symbols);
  assert.deepEqual(asked, [symbols.slice(0, 20), symbols.slice(20)]);
  assert.deepEqual([...all], symbols.map((s) => [s, `名${s.slice(-2)}`]));

  asked.length = 0;
  failAt = 2;
  assert.deepEqual([...(await resolve(symbols))], symbols.slice(0, 20).map((s) => [s, `名${s.slice(-2)}`]));
  asked.length = 0;
  failAt = 1;
  assert.deepEqual(await resolve(symbols), new Map());

  asked.length = 0;
  assert.deepEqual(await resolve([]), new Map());
  assert.deepEqual(asked, [], "nothing to name: no request");
});

test("a quote whose name is just its code counts as not found", async () => {
  // During an outage market.quotes answers with name: symbol instead of throwing.
  const resolve = createNameResolver({
    quotes: async (batch) => ({
      quotes: batch.map((symbol) => ({ symbol, name: symbol === "sz000777" ? "中核科技" : symbol })),
    }),
  });
  assert.deepEqual([...(await resolve(["sh601985", "sz000777", "sz300001"]))], [["sz000777", "中核科技"]]);
});

test("the default sector service reads the theme list when a snapshot is asked for, not before", async (t) => {
  let listed = 0;
  const themes = {
    list: () => {
      listed += 1;
      throw new Error("themes.json 坏了");
    },
  };
  const { base } = await start(t, { themes, coreSectors: undefined });
  // The real sector service reads `new Date()`; fix it on a known trading week
  // so the date check passes whatever day the test runs.
  const RealDate = Date;
  const fixed = RealDate.parse("2026-11-09T10:00:00+08:00");
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [fixed]));
    }
    static now() {
      return fixed;
    }
  };
  t.after(() => {
    globalThis.Date = RealDate;
  });
  assert.equal((await fetch(`${base}/api/market/core-sectors`, { method: "HEAD" })).status, 200);
  assert.equal(listed, 0);
  // The list is read before any daily bars are asked for, so its failure ends
  // the snapshot without a single upstream request.
  const res = await fetch(`${base}/api/market/core-sectors`);
  assert.equal(res.status, 503);
  assert.equal(listed, 1);
});

// 2026-12-18: deleting a theme ends its link in the lines ledger.
test("DELETE /api/themes/:id records in the lines ledger that the theme is gone", async (t) => {
  const { themes } = await serviceIn(t);
  const ended = [];
  const lines = { themeDeleted: async (id, name) => { ended.push([id, name]); }, fillNewWords: async () => {} };
  const { send } = await start(t, { themes, lines });
  assert.equal((await send("PUT", "/api/themes/nuclear", nuclear)).status, 200);
  assert.equal((await send("DELETE", "/api/themes/nuclear", undefined, { "Content-Type": null })).status, 204);
  assert.deepEqual(ended, [["nuclear", "核电"]]);
  assert.equal((await send("DELETE", "/api/themes/nuclear")).status, 404);
  assert.equal(ended.length, 1);
});

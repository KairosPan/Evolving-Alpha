import test from "node:test";
import assert from "node:assert/strict";
import { groupByLines, meetsNamingBar } from "../line-groups.mjs";
import { foldLedger, planDecision, tagKey } from "../line-ledger.mjs";
import {
  STOP_HEADS, MAX_NEIGHBORS, MAX_NEIGHBOR_STOCKS, MAX_OTHERS, unboundTagsOf, isNeighbor, neighborsOf, othersOf, pickRound, handKeysOf,
} from "../line-neighbors.mjs";

const stock = (symbol, name, streak = 1, firstSealTime = 93000) => ({ symbol, name, streak, firstSealTime, industry: "其他", changePercent: 10, brokenCount: 0 });
const EMPTY = foldLedger([]);
const dayOf = (rows) => {
  const pool = rows.map(([symbol, name, , streak], i) => stock(symbol, name, streak ?? 1, 93000 + i));
  const tags = new Map(rows.map(([symbol, , r]) => [symbol, r.split("+")]));
  return { pool, reasonsOf: (symbol) => tags.get(symbol) ?? [] };
};
const closeBar = (g) => g.limitUpCount >= 3 || (Array.isArray(g.nearLine) && g.nearLine.length > 0 && g.limitUpCount >= 1);
const meta = (n) => ({ id: `r${n}`, at: `2026-12-14T01:4${n}:00.000Z`, by: "owner", run: null, why: "", evidence: [] });
const apply = (records, decision, m) => { const p = planDecision(foldLedger(records), decision, m); assert.ok(p.record, JSON.stringify(p)); return [...records, p.record]; };

const HAINAN = dayOf([
  ["sz000955", "欣龙控股", "海南自贸港+非织造材料"], ["sz002693", "双成药业", "海南自贸区+药品出海"],
  ["sz300086", "康芝药业", "儿童药+海南自贸港"], ["sz000572", "海马汽车", "海南自贸港+氢能汽车"],
  ["sz002320", "海峡股份", "海南自贸区+客滚运输"], ["sz000796", "凯撒旅业", "海南自贸港+海洋文旅"],
  ["sz002163", "海南发展", "海南自贸港+国企改革"], ["sh603069", "海汽集团", "海南国资+免税重组+道路客运"],
]);

test("the wide heads are a frozen list the owner may change", () => {
  assert.ok(Object.isFrozen(STOP_HEADS));
  for (const head of ["汽车", "智能", "电子", "数据", "商业", "精密", "高速", "先进", "中国", "海外", "三季", "回购", "股份", "定增", "拟收", "控股", "国企", "重组", "分红"]) assert.ok(STOP_HEADS.includes(head), head);
  assert.equal(STOP_HEADS.includes("华为"), false);
  assert.deepEqual([MAX_NEIGHBORS, MAX_NEIGHBOR_STOCKS, MAX_OTHERS], [8, 20, 150], "the others' 60 raised to 150 after the replay");
});

test("neighbours: two Han heads alike (not a wide one), or one inside the other (the shorter two or more)", () => {
  assert.equal(isNeighbor("海南自贸港", "海南国资"), true);
  assert.equal(isNeighbor("汽车贸易", "汽车线束"), false, "a wide head");
  assert.equal(isNeighbor("数据中心", "数据"), true, "inside");
  assert.equal(isNeighbor("数据中心", "数据要素"), false);
  assert.equal(isNeighbor("华为昇腾", "华为概念"), true);
  assert.equal(isNeighbor("AI眼镜", "AI手机"), false, "not Han");
  assert.equal(isNeighbor("端侧AI", "AI"), true, "inside, two characters");
  assert.equal(isNeighbor("端侧AI", "端"), false, "one character is too short");
  assert.equal(isNeighbor("海南自贸港", "海南 自贸港"), false, "the same tag");
});

test("the day's unbound tags leave out the bound, the generic and the ones the owner undid", () => {
  let r = apply([], { kind: "line.create", line: { id: "l1", name: "海南", catalyst: "", events: [], links: [], pending: false } }, meta(1));
  r = apply(r, { kind: "tag.bind", tag: "海南自贸港", lineId: "l1" }, meta(2));
  r = apply(r, { kind: "tag.generic", tag: "国企改革" }, meta(3));
  const unbound = unboundTagsOf(HAINAN.pool, HAINAN.reasonsOf, foldLedger(r));
  assert.equal(unbound.has(tagKey("海南自贸港")), false);
  assert.equal(unbound.has(tagKey("国企改革")), false);
  assert.deepEqual(unbound.get(tagKey("海南自贸区")).members.map((m) => m.name), ["双成药业", "海峡股份"]);
});

test("12-18: 海南国资 with 海汽集团 is a neighbour of the 海南自贸 family; the others hold the rest", () => {
  const { groups } = groupByLines(HAINAN.pool, HAINAN.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(HAINAN.pool, HAINAN.reasonsOf, EMPTY);
  const family = groups.find((g) => g.key === "fam:海南自贸");
  const near = neighborsOf(family.tags, unbound);
  assert.deepEqual(near.map((n) => n.tag), ["海南国资"]);
  assert.deepEqual(near[0].members.map((m) => m.name), ["海汽集团"]);
  const { candidates, others } = pickRound({ groups, unbound, enough: closeBar, wide: true });
  assert.deepEqual(candidates.map((g) => g.key), ["fam:海南自贸"]);
  assert.deepEqual(candidates[0].neighbors.map((n) => n.tag), ["海南国资"]);
  assert.equal(candidates[0].reach, 8);
  assert.ok(!others.some((o) => ["海南自贸港", "海南自贸区", "海南国资"].includes(o.tag)));
  assert.ok(others.some((o) => o.tag === "客滚运输" && o.count === 1 && o.names[0] === "海峡股份"));
});

test("neighbours are cut to eight tags and twenty stocks, the bigger first", () => {
  const rows = [["c0", "核心", "光伏设备"]];
  for (let i = 0; i < 10; i += 1) for (let j = 0; j <= i % 4; j += 1) rows.push([`s${i}-${j}`, `股${i}${j}`, `光伏${"甲乙丙丁戊己庚辛壬癸"[i]}`]);
  const day = dayOf(rows);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const near = neighborsOf(["光伏设备"], unbound);
  assert.ok(near.length <= MAX_NEIGHBORS);
  assert.ok(near.reduce((n, x) => n + x.members.length, 0) <= MAX_NEIGHBOR_STOCKS);
  for (let i = 1; i < near.length; i += 1) assert.ok(near[i - 1].members.length >= near[i].members.length || near[i].members.length < 4);
  assert.equal(near[0].members.length, 4);
});

test("the others: by count, then the leader's boards, MAX_OTHERS at most, three names each, leaving out what is used", () => {
  const rows = [];
  for (let i = 0; i < MAX_OTHERS + 10; i += 1) rows.push([`s${i}`, `股${i}`, `标签${String(i).padStart(3, "0")}`]);
  rows.push(["t1", "甲", "大标签"], ["t2", "乙", "大标签"], ["t3", "丙", "大标签"], ["t4", "丁", "大标签"]);
  const day = dayOf(rows);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const others = othersOf(unbound, new Set([tagKey("标签000")]));
  assert.equal(others.length, MAX_OTHERS);
  assert.deepEqual(others[0], { tag: "大标签", count: 4, names: ["甲", "乙", "丙"] });
  assert.equal(others.some((o) => o.tag === "标签000"), false);
});

test("early: a candidate of two with a neighbour of one goes at the close, and the neighbour does not go alone", () => {
  const day = dayOf([["a1", "甲", "储能电池"], ["a2", "乙", "储能电池"], ["b1", "丙", "储能"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const { candidates } = pickRound({ groups, unbound, enough: (g) => g.limitUpCount >= 3, wide: true });
  assert.deepEqual(candidates.map((g) => g.tag), ["储能电池"]);
  assert.deepEqual(candidates[0].neighbors.map((n) => n.tag), ["储能"]);
  assert.equal(candidates[0].early, true);
  // Off: neither.
  assert.deepEqual(pickRound({ groups, unbound, enough: (g) => g.limitUpCount >= 3, wide: false }).candidates, []);
});

test("early needs two of its own: one stock with neighbours of two does not go", () => {
  const day = dayOf([["a1", "甲", "储能电池"], ["b1", "丙", "储能"], ["b2", "丁", "储能"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const { candidates } = pickRound({ groups, unbound, enough: (g) => g.limitUpCount >= 3, wide: true });
  // 储能电池 (one) does not go on 储能's two; 储能 (two of its own) goes on 储能电池's one.
  assert.deepEqual(candidates.map((g) => g.tag), ["储能"]);
  const lone = dayOf([["a1", "甲", "储能电池"], ["b1", "丙", "储能"], ["c1", "丁", "储能设备"]]);
  const loneGroups = groupByLines(lone.pool, lone.reasonsOf, EMPTY).groups;
  assert.deepEqual(pickRound({ groups: loneGroups, unbound: unboundTagsOf(lone.pool, lone.reasonsOf, EMPTY), enough: (g) => g.limitUpCount >= 3, wide: true }).candidates, []);
});

test("a neighbour over the bar on its own still goes as its own candidate, and is no one else's neighbour then", () => {
  const day = dayOf([["a1", "甲", "储能电池"], ["a2", "乙", "储能电池"], ["b1", "丙", "储能"], ["b2", "丁", "储能"], ["b3", "戊", "储能"], ["d1", "己", "电池"], ["d2", "庚", "电池"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const { candidates } = pickRound({ groups, unbound, enough: (g) => g.limitUpCount >= 3, wide: true });
  // 储能电池 reaches 7 (储能, 电池) and goes first; 储能 is over the bar alone and goes too.
  assert.deepEqual(candidates.map((g) => g.tag), ["储能电池", "储能"]);
  assert.deepEqual(candidates[0].neighbors.map((n) => n.tag), ["电池"]);
  assert.deepEqual(candidates[1].neighbors, []);
});

test("a candidate taken as a neighbour is not handed alone the same round", () => {
  const day = dayOf([["a1", "甲", "储能电池"], ["a2", "乙", "储能电池"], ["b1", "丙", "储能"], ["b2", "丁", "储能"], ["b3", "戊", "储能"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const { candidates } = pickRound({ groups, unbound, enough: (g) => g.limitUpCount >= 3, wide: true });
  assert.deepEqual(candidates.map((g) => g.tag), ["储能"]);
  assert.deepEqual(candidates[0].neighbors.map((n) => n.tag), ["储能电池"]);
});

test("during the session: the union over the naming bar and two of its own", () => {
  const day = dayOf([["a1", "甲", "储能电池"], ["a2", "乙", "储能电池"], ["b1", "丙", "储能"], ["b2", "丁", "储能设备"], ["b3", "戊", "储能设备"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, EMPTY);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, EMPTY);
  const { candidates } = pickRound({ groups, unbound, enough: meetsNamingBar, wide: true });
  // 储能电池 2 + 储能 1 + 储能设备 2 = 5; 储能设备 2 + its neighbours 储能 1, 储能电池 2 = 5 too, but taken by the first.
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].reach, 5);
});

test("a near-line candidate goes at the close with one stock; the skip leaves out what was handed", () => {
  let r = apply([], { kind: "line.create", line: { id: "l9", name: "海南自贸", catalyst: "", events: [], links: [], pending: false } }, meta(1));
  r = apply(r, { kind: "tag.bind", tag: "海南自贸港", lineId: "l9" }, meta(2));
  const s = foldLedger(r);
  const day = dayOf([["a1", "甲", "海南自贸港"], ["b1", "乙", "海南自贸区"]]);
  const { groups } = groupByLines(day.pool, day.reasonsOf, s);
  const unbound = unboundTagsOf(day.pool, day.reasonsOf, s);
  const { candidates } = pickRound({ groups, unbound, enough: closeBar, wide: false });
  assert.deepEqual(candidates.map((g) => g.tag), ["海南自贸区"]);
  const handed = new Set(handKeysOf(candidates[0]));
  assert.ok(handed.has(`tag:${tagKey("海南自贸区")}`));
  assert.deepEqual(pickRound({ groups, unbound, enough: closeBar, wide: false, skip: (g) => handKeysOf(g).some((k) => handed.has(k)) }).candidates, []);
});

test("the switch: on unless it says off; anything else is refused", async () => {
  const { parseNeighborsSwitch } = await import("../line-neighbors.mjs");
  assert.equal(parseNeighborsSwitch(undefined), true);
  assert.equal(parseNeighborsSwitch(""), true);
  assert.equal(parseNeighborsSwitch("on"), true);
  assert.equal(parseNeighborsSwitch("off"), false);
  assert.throws(() => parseNeighborsSwitch("yes"), RangeError);
});

test("among others of the same count, the one whose stock boarded more comes first", () => {
  const day = dayOf([["a1", "甲", "乙标签", 1], ["b1", "乙", "甲标签", 3]]);
  const others = othersOf(unboundTagsOf(day.pool, day.reasonsOf, EMPTY));
  assert.deepEqual(others.map((o) => o.tag), ["甲标签", "乙标签"]);
});

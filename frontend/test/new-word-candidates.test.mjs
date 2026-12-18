import test from "node:test";
import assert from "node:assert/strict";
import { KPL_QUOTES, KPL_SOURCE, NEW_WORD_MAX, newWordCandidates, recordIdOf } from "../new-word-candidates.mjs";
import { destinationOf } from "../new-words.mjs";
import { foldLedger, planDecision } from "../line-ledger.mjs";

const holder = (code, name, from, extra = {}) => ({ code, name, bj: false, from, quote: from.includes("kpl") ? `物理AI;……${name}联合嵌入预测架构（JEPA）` : null, tags: [], ...extra });
const JEPA = { word: "JEPA", merged: ["LeCun"], head: false, kpl: 3, ths: 0, regular: false, topStreak: 2, firstSeal: 93000,
  holders: [holder("601777", "千里科技", ["kpl"], { tags: ["智能驾驶", "汽车整车"] }), holder("300608", "思特奇", ["kpl"], { tags: ["算力调度"] }), holder("000559", "天奇股份", ["kpl"])] };
const run = (words, extra = {}) => ({ v: 1, kind: "run", id: "w1", at: "2026-12-16T12:10:00.000Z", date: "2026-12-16", slot: "preclose", kplAt: "2026-12-16T12:10:03.000Z",
  result: { words, earlier: [], sources: {} }, ...extra });
const stock = (symbol, name, streak, firstSealTime) => ({ symbol, name, streak, firstSealTime, reasons: [] });
const POOL = [stock("sh601777", "千里科技", 1, 94000), stock("sz300608", "思特奇", 2, 95000), stock("sz000559", "天奇股份", 1, 93000)];
const ledger = (decisions) => {
  let records = [];
  decisions.forEach((d, i) => { const p = planDecision(foldLedger(records), d, { id: `r${i}`, at: "2026-12-16T01:00:00Z", by: "owner" }); records = [...records, p.record]; });
  return foldLedger(records);
};

test("constants", () => {
  assert.equal(NEW_WORD_MAX, 3);
  assert.equal(KPL_QUOTES, 4);
  assert.equal(KPL_SOURCE, "开盘啦口径涨停原因（经 zzshare，别人写的，没核实）");
  assert.equal(recordIdOf({ id: "w1", at: "x" }), "w1");
  assert.equal(recordIdOf({ at: "2026-12-16T12:10:00.000Z" }), "2026-12-16T12:10:00.000Z");
});

test("12-16: JEPA, three 开盘啦 holders, not on the list, no line: one candidate", () => {
  const [c, ...rest] = newWordCandidates({ record: run([JEPA]), themes: [], state: ledger([]), pool: POOL });
  assert.equal(rest.length, 0);
  assert.deepEqual([c.key, c.tag, c.name, c.candidate, c.lineId, c.limitUpCount], ["word:jepa", "JEPA", "JEPA", true, null, 3]);
  // The higher board first, then the earlier first seal.
  assert.deepEqual(c.members.map((m) => m.symbol), ["sz300608", "sz000559", "sh601777"]);
  assert.equal(c.leader.symbol, "sz300608");
  assert.deepEqual(c.members[2], { symbol: "sh601777", name: "千里科技", streak: 1, firstSealTime: 94000, reasons: ["智能驾驶", "汽车整车"], kplHead: "物理AI" });
  assert.deepEqual(c.newWord, { word: "JEPA", merged: ["LeCun"], kpl: 3, ths: 0, likely: null, earlierFrom: null, record: "w1", at: "2026-12-16T12:10:03.000Z",
    quotes: ["思特奇", "天奇股份", "千里科技"].map((name) => ({ name, text: `物理AI;……${name}联合嵌入预测架构（JEPA）` })) });
});

test("only words still waiting for the model (or likely another line's) are handed", () => {
  const listed = [{ id: "auto-1", name: "世界模型", reasonWords: ["JEPA"], cores: [], followers: [] }];
  assert.deepEqual(newWordCandidates({ record: run([JEPA]), themes: listed, state: ledger([]), pool: POOL }), []);
  const line = { kind: "line.create", line: { id: "lj", name: "世界模型" } };
  assert.deepEqual(newWordCandidates({ record: run([JEPA]), state: ledger([line, { kind: "tag.bind", tag: "JEPA", lineId: "lj" }]), pool: POOL }), []);
  assert.deepEqual(newWordCandidates({ record: run([JEPA]), state: ledger([{ kind: "tag.generic", tag: "JEPA" }]), pool: POOL }), []);
  assert.deepEqual(newWordCandidates({ record: run([{ ...JEPA, regular: true }]), state: ledger([]), pool: POOL }), []);
  const likely = ledger([line, { kind: "tag.bind", tag: "算力调度", lineId: "lj" }, { kind: "tag.bind", tag: "智能驾驶", lineId: "lj" }]);
  assert.equal(newWordCandidates({ record: run([JEPA]), state: likely, pool: POOL })[0].newWord.likely, "世界模型");
});

test("three a day; Beijing stocks counted but not members; no 开盘啦 quote when it was not had", () => {
  const words = ["甲词", "乙词", "丙词", "丁词", "戊词"].map((word) => ({ ...JEPA, word, merged: [] }));
  assert.deepEqual(newWordCandidates({ record: run(words), state: ledger([]), pool: POOL }).map((c) => c.tag), ["甲词", "乙词", "丙词"]);
  const withBj = { ...JEPA, holders: [...JEPA.holders, holder("920001", "北交某", ["kpl"], { bj: true })] };
  const c = newWordCandidates({ record: run([withBj]), state: ledger([]), pool: POOL })[0];
  assert.equal(c.limitUpCount, 4);
  assert.equal(c.members.length, 3);
  const thsOnly = { ...JEPA, kpl: 0, ths: 2, holders: [holder("601777", "千里科技", ["ths"]), holder("300608", "思特奇", ["ths"])] };
  assert.deepEqual(newWordCandidates({ record: run([thsOnly]), state: ledger([]), pool: POOL })[0].newWord.quotes, []);
  // A stock the pool does not have gets its symbol from its code.
  const off = { ...JEPA, holders: [holder("600001", "池外", ["kpl"]), holder("300001", "池外二", ["kpl"])] };
  assert.deepEqual(newWordCandidates({ record: run([off]), state: ledger([]), pool: [] })[0].members.map((m) => m.symbol).sort(), ["sh600001", "sz300001"]);
});

test("a word of the two days before still without a place, held today, is handed again after today's", () => {
  const before = run([JEPA], { id: "w0", date: "2026-12-15" });
  const today = run([], { result: { words: [], sources: {}, earlier: [
    { word: "JEPA", date: "2026-12-15", kpl: 2, ths: 1, holders: [{ code: "601777", name: "千里科技", from: ["kpl", "ths"] }, { code: "300608", name: "思特奇", from: ["kpl"] }] },
    { word: "无人带", date: "2026-12-15", kpl: 0, ths: 0, holders: [] },
  ] } });
  const [c, ...rest] = newWordCandidates({ record: today, earlier: [{ date: "2026-12-15", record: before }], state: ledger([]), pool: POOL });
  assert.equal(rest.length, 0);
  assert.deepEqual([c.tag, c.limitUpCount, c.newWord.earlierFrom, c.newWord.kpl, c.newWord.ths, c.newWord.record], ["JEPA", 2, "2026-12-15", 2, 1, "w1"]);
  assert.deepEqual(c.newWord.merged, ["LeCun"]);
  assert.deepEqual(c.newWord.quotes.map((q) => q.name), ["思特奇", "千里科技"]);
});

test("destinationOf: a generic word, and a line the word is bound to by the word", () => {
  const entry = { word: "JEPA", merged: [], holders: [] };
  assert.deepEqual(destinationOf(entry, { state: ledger([{ kind: "tag.generic", tag: "JEPA" }]) }), { kind: "generic" });
  const s = ledger([{ kind: "line.create", line: { id: "lj", name: "世界模型" } }, { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word" }]);
  assert.deepEqual(destinationOf(entry, { state: s }), { kind: "line", name: "世界模型", byWord: true });
});

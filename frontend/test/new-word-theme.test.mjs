import test from "node:test";
import assert from "node:assert/strict";
import { newWordTheme, NEW_WORD_ROLE_RE } from "../new-word-theme.mjs";

const POOL_SOURCE = { label: "同花顺涨停池（2026-12-16）", url: "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html" };
const LINE = { id: "lj", name: "JEPA·世界模型", catalyst: "据涨停原因说，LeCun 团队的联合嵌入预测架构（JEPA）受关注。",
  links: [{ label: "新浪", url: "https://finance.sina.com.cn/x" }, { label: "旧", url: "http://example.com/" }] };
const HEAD = "物理AI+数据安全；据2026年12月14日新浪财经报道……联合嵌入预测架构（JEPA）……";
const holder = (code, name, from = ["kpl"], quote = HEAD) => ({ code, name, bj: false, from, quote, tags: [] });
const ENTRY = { word: "JEPA", merged: ["LeCun"], kpl: 3, ths: 0,
  holders: [holder("601777", "千里科技"), holder("300608", "思特奇"), holder("000856", "天奇股份")] };
const POOL = [
  { symbol: "sh601777", name: "千里科技", streak: 2, firstSealTime: 94000 },
  { symbol: "sz300608", name: "思特奇", streak: 1, firstSealTime: 93100 },
  { symbol: "sz000856", name: "天奇股份", streak: 1, firstSealTime: 93500 },
];

test("12-16: JEPA's theme — three leaders, the source and 没核实 in its note", () => {
  const theme = newWordTheme({ day: "2026-12-16", line: LINE, entry: ENTRY, pool: POOL, poolSource: POOL_SOURCE });
  assert.equal(theme.id, "line-lj");
  assert.equal(theme.name, "JEPA·世界模型");
  assert.deepEqual(theme.cores.map((m) => [m.name, m.role]), [["千里科技", "领涨"], ["思特奇", "领涨"], ["天奇股份", "领涨"]]);
  assert.deepEqual(theme.followers, []);
  assert.equal(theme.index, null);
  assert.ok(theme.description.startsWith("2026-12-16 收盘后自动加的："), theme.description);
  assert.ok(theme.description.includes("联合嵌入预测架构"));
  assert.ok(theme.description.includes("开盘啦口径的涨停原因里 3 家带“JEPA”（千里科技、思特奇、天奇股份），同花顺口径 0 家"), theme.description);
  assert.ok(theme.description.includes("物理AI+数据安全"));
  assert.ok(!theme.description.includes("新浪财经报道"));
  assert.ok(theme.description.endsWith("原因是别人写的，没核实。"), theme.description);
  assert.deepEqual(theme.reasonWords, ["JEPA"]);
  assert.deepEqual(theme.sources, [POOL_SOURCE, { label: "新浪", url: "https://finance.sina.com.cn/x" }]);
});

test("past four the rest follow with a dated fact for a role; which source held the word is said", () => {
  const more = [holder("600001", "甲", ["kpl", "ths"]), holder("600002", "乙", ["ths"], null), holder("600003", "丙")];
  const pool = [...POOL, { symbol: "sh600001", name: "甲", streak: 1, firstSealTime: 99000 },
    { symbol: "sh600002", name: "乙", streak: 1, firstSealTime: 99100 }, { symbol: "sh600003", name: "丙", streak: 1, firstSealTime: 99200 }];
  const entry = { ...ENTRY, kpl: 5, ths: 2, holders: [...ENTRY.holders, ...more] };
  const theme = newWordTheme({ day: "2026-12-16", line: LINE, entry, pool, poolSource: POOL_SOURCE });
  assert.equal(theme.cores.length, 4);
  assert.deepEqual(theme.followers.map((m) => [m.name, m.role]), [["乙", "12-16 首板，同花顺口径带 JEPA，没核实"], ["丙", "12-16 首板，开盘啦口径带 JEPA，没核实"]]);
  assert.equal(theme.cores[3].name, "甲");
  for (const m of theme.followers) assert.match(m.role, NEW_WORD_ROLE_RE);
  assert.ok(theme.description.includes("同花顺口径 2 家"));
  assert.ok(theme.description.includes("只在开盘啦口径带的：千里科技、思特奇、天奇股份、丙"), theme.description);
});

test("not two that can go on a theme: none; words too long are kept off, the round's other tags follow", () => {
  const bj = { ...ENTRY, holders: [holder("601777", "千里科技"), { ...holder("830001", "北交"), bj: true }] };
  assert.equal(newWordTheme({ day: "2026-12-16", line: LINE, entry: bj, pool: POOL, poolSource: POOL_SOURCE }), null);
  const long = { ...ENTRY, word: "DeepSeek拟IPO" };
  const theme = newWordTheme({ day: "2026-12-16", line: LINE, entry: long, pool: POOL, poolSource: POOL_SOURCE, tags: ["DeepSeek", "X", "DeepSeek", "a b", "一二三四五六七八九", "拟IPO", "乙", "丙丙", "丁丁", "戊戊", "己己", "庚庚"] });
  assert.deepEqual(theme.reasonWords, ["DeepSeek", "拟IPO", "丙丙", "丁丁", "戊戊", "己己"]);
  const none = newWordTheme({ day: "2026-12-16", line: LINE, entry: long, pool: POOL, poolSource: POOL_SOURCE });
  assert.equal("reasonWords" in none, false);
});

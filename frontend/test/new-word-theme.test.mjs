import test from "node:test";
import assert from "node:assert/strict";
import { newWordTheme, NEW_WORD_ROLE_RE } from "../new-word-theme.mjs";

const POOL_SOURCE = { label: "同花顺涨停池（2026-12-17）", url: "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html" };
const LINE = { id: "lj", name: "JEPA·世界模型", catalyst: "据涨停原因说，LeCun 团队的联合嵌入预测架构（JEPA）受关注。",
  links: [{ label: "新浪", url: "https://finance.sina.com.cn/x" }] };
const HEAD = "物理AI+数据安全；据2026年12月14日新浪财经报道……联合嵌入预测架构（JEPA）……";
const holder = (code, name, from = ["kpl"], quote = HEAD) => ({ code, name, bj: false, from, quote, tags: [] });
const ENTRY = { word: "JEPA", merged: ["LeCun"], kpl: 3, ths: 0,
  holders: [holder("601777", "千里科技"), holder("300608", "思特奇"), holder("000856", "天奇股份")] };
// The line's theme on the day it reached the main tier, as the rules make any line's (themeForLine).
const DAY_THEME = {
  id: "line-lj", name: "JEPA·世界模型", description: LINE.catalyst, index: null,
  cores: [{ symbol: "sh601777", name: "千里科技", role: "领涨" }, { symbol: "sz300608", name: "思特奇", role: "领涨" }, { symbol: "sz000856", name: "天奇股份", role: "领涨" }],
  followers: [], universeNote: "名单是这条线当天涨停的股票", sources: [POOL_SOURCE, { label: "新浪", url: "https://finance.sina.com.cn/x" }],
};
const make = (over = {}) => newWordTheme({ theme: DAY_THEME, date: "2026-12-17", phase: "盘中", wordDay: "2026-12-16", word: "JEPA", line: LINE, entry: ENTRY, ...over });

test("a new word's line on the main tier: the day's theme as any line's, with the word's keywords and a note saying where the word came from", () => {
  const theme = make();
  for (const key of ["id", "name", "index", "cores", "followers", "universeNote", "sources"]) assert.deepEqual(theme[key], DAY_THEME[key], key);
  assert.ok(theme.description.startsWith("2026-12-17 盘中自动加的："), theme.description);
  assert.ok(theme.description.includes("联合嵌入预测架构"));
  assert.ok(theme.description.includes("出处：12-16 的盘后新词，开盘啦口径的涨停原因里 3 家带“JEPA”（千里科技、思特奇、天奇股份），同花顺口径 0 家"), theme.description);
  assert.ok(theme.description.includes("物理AI+数据安全"));
  assert.ok(!theme.description.includes("新浪财经报道"));
  assert.ok(theme.description.endsWith("原因是别人写的，没核实。"), theme.description);
  assert.deepEqual(theme.reasonWords, ["JEPA"]);
  assert.ok(make({ phase: "收盘后" }).description.startsWith("2026-12-17 收盘后自动加的："));
});

test("which source held the word is said; without the run's entry the note still names the word and its day", () => {
  const more = [holder("600001", "甲", ["kpl", "ths"]), holder("600002", "乙", ["ths"], null), holder("600003", "丙")];
  const theme = make({ entry: { ...ENTRY, kpl: 5, ths: 2, holders: [...ENTRY.holders, ...more] } });
  assert.ok(theme.description.includes("同花顺口径 2 家"));
  assert.ok(theme.description.includes("只在开盘啦口径带的：千里科技、思特奇、天奇股份、丙"), theme.description);
  const bare = make({ entry: null });
  assert.equal(bare.description, "2026-12-17 盘中自动加的：据涨停原因说，LeCun 团队的联合嵌入预测架构（JEPA）受关注。出处：12-16 的盘后新词“JEPA”；原因是别人写的，没核实。");
  assert.deepEqual(bare.reasonWords, ["JEPA"]);
});

test("words too long are kept off the keywords, the round's other tags follow, six at most", () => {
  const theme = make({ word: "DeepSeek拟IPO", entry: { ...ENTRY, word: "DeepSeek拟IPO" },
    tags: ["DeepSeek", "X", "DeepSeek", "a b", "一二三四五六七八九", "拟IPO", "乙", "丙丙", "丁丁", "戊戊", "己己", "庚庚"] });
  assert.deepEqual(theme.reasonWords, ["DeepSeek", "拟IPO", "丙丙", "丁丁", "戊戊", "己己"]);
  assert.equal("reasonWords" in make({ word: "DeepSeek拟IPO", entry: null }), false);
});

test("the dated role a new word's follower got on its evening (before 12-18) is still read as the rules' own", () => {
  assert.match("12-16 首板，开盘啦口径带 JEPA，没核实", NEW_WORD_ROLE_RE);
  assert.doesNotMatch("同题材观察", NEW_WORD_ROLE_RE);
});

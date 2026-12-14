// The 怎么判 sub-page of the 记忆 tab, drawn from the real who-leads file.
import test from "node:test";
import assert from "node:assert/strict";
import { memoryPageHtml, parseMemorySub, roleLook } from "../memory-page.js";
import { REPO_ROOT, readBook } from "../memory-book.mjs";
import { buildJudgments, readJudgmentFiles } from "../memory-judgments.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "../mode-words.js";

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const EVIL = '<b>"&</b>';
const EVIL_OUT = "&lt;b&gt;&quot;&amp;&lt;/b&gt;";
const book = readBook(REPO_ROOT);
const { files } = readJudgmentFiles(REPO_ROOT);
const OLD = [
  { id: "r-old", recordedAt: "2026-12-14T07:40:14.355Z", text: "回顾走势先找当期最热的题材", stages: [ANY_STAGE], by: "claude", note: "2026-12-06 你纠正复盘时说的。" },
];
const rule = (over) => ({ recordedAt: "2026-12-15T02:00:00.000Z", stages: [ANY_STAGE], by: "claude", note: null, ...over });
function view(rules = OLD, related = []) {
  const data = structuredClone(files.get("who-leads"));
  data.relatedRules = related;
  return {
    servedAt: "2026-12-15T02:00:00.000Z", stages: [...MEMORY_STAGES], kinds: [], totals: { paragraphs: 1206, inApp: 0, left: 1206 },
    chapters: [], cards: [], paragraphs: [], inAppNotes: {}, rules, damagedLines: 0, problems: [],
    judgments: buildJudgments(book, new Map([["who-leads", data]]), rules),
  };
}
const ui = (sub, over = {}) => ({ route: parseMemorySub(sub), today: null, open: new Set(), query: "", chapter: null,
  draft: { text: "", stage: "" }, armed: null, busy: false, note: null, failed: false, ...over });

test("routes of 怎么判", () => {
  assert.deepEqual(parseMemorySub("judge"), { page: "judge", stage: null, judgment: null, gaps: false });
  assert.deepEqual(parseMemorySub("judge/who-leads"), { page: "judge", stage: null, judgment: "who-leads", gaps: false });
  assert.deepEqual(parseMemorySub("judge/who-leads/gaps"), { page: "judge", stage: null, judgment: "who-leads", gaps: true });
  for (const sub of ["judge/", "judge/%E0", "judge/a/b/c", "judge/Who"]) assert.deepEqual(parseMemorySub(sub), { page: "judge", stage: null, judgment: null, gaps: false }, sub);
});

test("labels look as on the market page", () => {
  assert.deepEqual(["总龙", "龙头", "补涨龙", "当天的龙", "前龙头", "卡位", "跟风"].map(roleLook), ["solid", "solid", "line", "line", "plain", "plain", "plain"]);
});

test("the judgment page: name, the counted span, four buttons, the gap line, the caveat, not reviewed yet", () => {
  const html = memoryPageHtml(view(), ui("judge"));
  assert.match(html, /<h1>龙头还是跟风<\/h1><p>给一个题材里的每只股票定身份。出处 24 段，跨四章。<\/p>/);
  const buttons = [...html.matchAll(/<a class="mem-jbtn" href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => [m[1], /aria-current/.test(m[2]), text(m[3])]);
  assert.deepEqual(buttons, [
    ["#memory/judge/who-leads", true, "龙头还是跟风"], ["#memory/judge/pullback-or-retreat", false, "回踩还是退潮 还没整理"],
    ["#memory/judge/mainline-over", false, "主线行不行 还没整理"], ["#memory/judge/turning-point", false, "转点到没到 还没整理"]]);
  assert.match(html, /<p class="mem-gapbar"><span>这套判法和别的记忆有 11 处出入，等你定。<\/span><a href="#memory\/judge\/who-leads\/gaps">看这 11 处<\/a><\/p>/);
  assert.match(html, /书里的话没有检验过，不是系统给的买卖建议。/);
  assert.match(html, /<p class="mem-note">这一条还没经你核对。<\/p>/);
  assert.deepEqual([...html.matchAll(/<section class="mem-jgroup"><h2>([^<]+)<span class="n">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]),
    [["先看什么", "4 条"], ["每种身份怎么认", "8 种"], ["断板了、题材走到哪一步", "3 条"]]);
  assert.equal(html.split('class="mem-gaptag"').length - 1, 8, "总龙 卡位 补涨龙 活口 当天的龙, 先看什么 2, 断板了 1–2");
  assert.match(html, /<span class="mem-role is-solid">总龙<\/span>/);
  assert.match(html, /<span class="mem-role is-line">补涨龙<\/span>/);
  assert.match(html, /<span class="mem-role is-plain">前龙头<\/span><strong>格尔软件<\/strong>/);
  assert.match(text(html), /原文 P1174、P1206 “封在总龙封回之前”这条先后是 Claude 定的算法，书里没有这句/);
  assert.match(text(html), /上板总比龙头晚，龙头一分歧它先掉队。 Claude 整理，书里没有单独一段/);
  assert.match(html, /<a class="mem-jlink" href="#market">去行情页看<\/a>/);
  assert.match(text(html), /例子：量子科技 11-30 到 12-14，真实行情/);
  assert.match(text(html), /这条怎么来的 12-14 Claude 复盘量子科技时按书整理的/);
  assert.doesNotMatch(html, /data-memory="record"/, "no record box on 怎么判");
});

test("a source opens below its entry, with the book's words", () => {
  const closed = memoryPageHtml(view(), ui("judge"));
  assert.match(closed, /data-key="judge:who-leads:look-time" aria-expanded="false">原文 P0773<\/button>/);
  const html = memoryPageHtml(view(), ui("judge", { open: new Set(["judge:who-leads:look-time"]) }));
  assert.match(html, /aria-expanded="true">原文 P0773<\/button>/);
  assert.match(html, /<div class="mem-open"><p>P0773　一般定义：和自身昨天的最后上板时间相比/);
});

test("related rules: the listed old rules with their recorded day, then the asks waiting", () => {
  const html = memoryPageHtml(view(OLD, ["r-old", "not-here"]), ui("judge"));
  const related = /<ul class="mem-related">([\s\S]*?)<\/ul>/.exec(html)[1];
  assert.deepEqual([...related.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => text(m[1])), [
    "回顾走势先找当期最热的题材 你定的 · 12-14",
    "身份由你定，行情只摆证据和提醒。 等你点头",
    "身份要写上是哪天定的；盘中下的结论，收盘后再核一遍。 等你点头",
  ]);
});

test("the gaps page: all 11 in two groups, numbered in file order, each waiting; how to settle; what was checked", () => {
  const html = memoryPageHtml(view(), ui("judge/who-leads/gaps"));
  assert.match(html, /<a class="mem-back" href="#memory\/judge\/who-leads">回到“龙头还是跟风”<\/a>/);
  assert.match(html, /<h1>有出入的 11 处<\/h1><p>这套判法和别的记忆对不上的地方。两边的话都摆出来，等你定。<\/p>/);
  assert.deepEqual([...html.matchAll(/<section class="mem-jgroup"><h2>([^<]+)<span class="n">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]),
    [["和书里的卡片、你定的规矩", "8 处"], ["和工作台别处的算法", "3 处"]]);
  assert.deepEqual([...html.matchAll(/<h3><span class="n">(\d+)<\/span>/g)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(html.split('<span class="mem-state is-open">等你定</span>').length - 1, 11);
  assert.match(html, /<dt>这套判法<\/dt><dd>龙头第一次断板，当天还收涨的，第二天不能反包就换方向（P0403）。<\/dd><dt>别的记忆<\/dt>/);
  assert.match(html, /<dt>行情页<\/dt><dd>最先上板、卡位、助攻这些事件，只在题材名单的几只股票里比。<\/dd><dt>你定的<\/dt><dd>12-06：不能只照工作台已有的题材名单。<\/dd>/);
  assert.match(text(html), /怎么定 看完告诉 Claude 哪条按哪边，它记进“你定的”，并连到这一处。/);
  assert.match(text(html), /这次对了哪些 情绪周期的 95 张卡片、你定的 2 条规矩/);
});

test("a settled gap says how; its 有出入 marks go; when all are settled the line changes", () => {
  const settled = [rule({ id: "s1", text: `改叫大跌那天还能板${EVIL}`, judgment: "who-leads", settles: "ice-point" }), ...OLD];
  const gaps = memoryPageHtml(view(settled), ui("judge/who-leads/gaps"));
  assert.equal(gaps.split('<span class="mem-state is-open">等你定</span>').length - 1, 10);
  assert.match(gaps, /<span class="n">7<\/span>“冰点”这个词<\/h3><span class="mem-state">已定<\/span>/);
  assert.match(gaps, new RegExp(`<dt class="is-mine">你定的</dt><dd class="is-mine">改叫大跌那天还能板${EVIL_OUT}<span>12-15 · Claude 替你记的</span></dd>`));
  const page = memoryPageHtml(view(settled), ui("judge"));
  assert.match(page, /有 10 处出入，等你定。/);
  assert.equal(page.split('class="mem-gaptag"').length - 1, 8, "总龙 still touches gaps 2 and 3");

  const ids = files.get("who-leads").gaps.map((g) => g.id);
  const all = ids.map((id, i) => rule({ id: `a${i}`, text: `定了 ${i}`, judgment: "who-leads", settles: id }));
  const done = memoryPageHtml(view(all), ui("judge"));
  assert.doesNotMatch(done, /mem-gapbar/);
  assert.match(done, /<p class="mem-gapdone">有出入的 11 处都定过了。<a href="#memory\/judge\/who-leads\/gaps">看怎么定的<\/a><\/p>/);
  assert.equal(done.split('class="mem-gaptag"').length - 1, 0);
  assert.match(memoryPageHtml(view(all), ui("judge/who-leads/gaps")), /两边的话都摆出来，都定过了。/);
});

test("a settled ask shows the owner's rule in its place", () => {
  const html = memoryPageHtml(view([rule({ id: "k", text: "身份由我定。", judgment: "who-leads", settles: "owner-decides" })]), ui("judge"));
  const related = /<ul class="mem-related">([\s\S]*?)<\/ul>/.exec(html)[1];
  assert.deepEqual([...related.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => text(m[1])), [
    "身份由我定。 你定的 · 12-15", "身份要写上是哪天定的；盘中下的结论，收盘后再核一遍。 等你点头"]);
});

test("a judgment not written yet: where the book has it and where to look now", () => {
  const html = memoryPageHtml(view(), ui("judge/turning-point"));
  assert.match(html, /<h1>转点到没到<\/h1><\/div>/);
  assert.match(text(html), /这一条还没整理。书里这部分在 P0283–P0292。 现在去哪里看：卡片在“按阶段”的震荡里。 去看/);
  assert.match(html, /<a class="wb-btn plain" href="#memory\/stage\/%E9%9C%87%E8%8D%A1">去看<\/a>/);
  assert.doesNotMatch(html, /mem-gapbar|出处 /);
  // its gaps route shows the same page
  assert.equal(memoryPageHtml(view(), ui("judge/turning-point/gaps")), html);
});

test("an id not on the list, or its gaps, goes back to the first judgment", () => {
  const first = memoryPageHtml(view(), ui("judge"));
  assert.equal(memoryPageHtml(view(), ui("judge/nope")), first);
  assert.equal(memoryPageHtml(view(), ui("judge/nope/gaps")), first);
});

test("a who-leads file that could not be read says so; a view without judgments says they are not read yet", () => {
  const v = view();
  v.judgments[0] = { id: "who-leads", name: "龙头还是跟风", ready: false, book: null, where: null, href: null };
  assert.match(text(memoryPageHtml(v, ui("judge"))), /这一条的文件这次没读出来，页面顶上写了是什么问题。/);
  const old = view();
  delete old.judgments;
  assert.match(memoryPageHtml(old, ui("judge")), /判法还没读到。/);
});

test("你定的: a rule tied to a judgment says so; the old rules show as before", () => {
  const rules = [
    rule({ id: "t1", text: "冰点改名", judgment: "who-leads", settles: "ice-point" }),
    rule({ id: "t2", text: "先读判法", judgment: "who-leads" }),
    rule({ id: "t3", text: "身份由我定", judgment: "who-leads", settles: "owner-decides" }),
    ...OLD,
  ];
  const html = memoryPageHtml(view(rules), ui("mine"));
  const rows = [...html.matchAll(/<li class="mem-rule">([\s\S]*?)<\/li>/g)].map((m) => text(m[1]));
  assert.match(rows[0], /用在：不分阶段 定的是：龙头还是跟风 第 7 处 Claude 替你记的/);
  assert.match(rows[1], /用在：不分阶段 用在：龙头还是跟风 Claude 替你记的/);
  assert.match(rows[2], /定的是：龙头还是跟风 等你点头的一句/);
  assert.equal(rows[3], "12-14 回顾走势先找当期最热的题材 用在：不分阶段 Claude 替你记的 2026-12-06 你纠正复盘时说的。 作废");
});

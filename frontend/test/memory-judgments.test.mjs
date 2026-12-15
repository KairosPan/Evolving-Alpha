import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT, readBook } from "../memory-book.mjs";
import { JUDGMENTS, buildJudgments, checkJudgmentFile, judgmentTargets, readJudgmentFiles, sourceSpan } from "../memory-judgments.mjs";

const SHA = "abc";
const paragraphs = new Map([
  ["P0083", "高潮次日必有活口"], ["P0174", "萌芽于冰点"], ["P0177", "3板放量换手分歧，4板加速确认龙头"],
  ["P0403", "龙头第一次断板"], ["P0773", "弱转强"], ["P1614", "第一个涨停为日内龙"],
]);
const book = { paragraphs, sha256: SHA, inApp: {} };

const mk = () => ({
  v: 1, id: "who-leads", name: "龙头还是跟风", summary: "给一个题材里的每只股票定身份。", bookSha256: SHA,
  origin: "Claude 整理的。", reviewedOn: null,
  groups: [
    { title: "先看什么", items: [
      { id: "look-count", text: "全场涨停、跌停各多少家。", sources: [], addedBy: "Claude 整理" },
      { id: "look-time", text: "和前一天比上板时间。", sources: ["P0773"] },
    ] },
    { title: "每种身份怎么认", items: [
      { id: "role-top", tag: "总龙", text: "冰点那天还能板；4板加速。", sources: ["P0174", "P0177"] },
      { id: "role-day", tag: "当天的龙", text: "第一个封板的。", sources: ["P1614"] },
    ] },
  ],
  usedIn: { text: "行情页的身份标签。", href: "#market" },
  example: { title: "量子科技", scope: "真实行情", rows: [{ tag: "总龙", name: "电科网安", text: "12-08 卡位，5 连板" }] },
  relatedRules: ["r-old"],
  asks: [{ id: "owner-decides", text: "身份由你定。" }],
  gapsCheckedOn: "2026-12-14",
  gapsChecked: "情绪周期的 95 张卡片。",
  gaps: [
    { id: "ice", title: "“冰点”这个词", with: "memory", items: ["role-top"], rows: [
      { label: "这套判法", text: "跌停比涨停多叫冰点（P0174）。" }, { label: "别的记忆", text: "冰点是混沌（P0083）。" },
      { label: "Claude 建议", text: "改叫大跌那天。" }] },
    { id: "list-only", title: "只在名单里比", with: "workbench", items: [], rows: [
      { label: "这套判法", text: "都要看。" }, { label: "行情页", text: "只在名单里比。" }] },
  ],
});
const check = (mut, name = "who-leads.json") => { const d = mk(); mut(d); return checkJudgmentFile(name, d, book); };
const one = (problems, re) => { assert.equal(problems.length, 1, problems.join("\n")); assert.match(problems[0], re); };

test("the list: four judgments in a fixed order", () => {
  assert.deepEqual(JUDGMENTS.map((j) => j.id), ["who-leads", "pullback-or-retreat", "mainline-over", "turning-point"]);
  assert.deepEqual(JUDGMENTS.map((j) => j.name), ["龙头还是跟风", "回踩还是退潮", "主线行不行", "转点到没到"]);
  for (const j of JUDGMENTS.slice(1)) assert.ok(j.book && j.where && j.href.startsWith("#memory"), j.id);
});

test("a file that keeps every rule has no problems", () => assert.deepEqual(checkJudgmentFile("who-leads.json", mk(), book), []));

test("5.1: each broken rule of the entries is named", () => {
  one(check(() => {}, "other.json"), /文件名/);
  one(check((d) => { d.id = "nope"; }, "nope.json"), /名单里没有/);
  one(check((d) => { d.bookSha256 = "x"; }), /指纹/);
  one(check((d) => { d.reviewedOn = "昨天"; }), /reviewedOn/);
  one(check((d) => { d.groups[0].items[1].sources = ["P9999"]; }), /P9999 不在书里/);
  one(check((d) => { delete d.groups[0].items[0].addedBy; }), /没有出处.*谁加的/);
  one(check((d) => { d.groups[1].items[0].text = "冰点那天还能板；5板加速。"; }), /数字 5 在出处原文里找不到/);
  one(check((d) => { d.groups[0].items[0].text = "全场 3 家涨停。"; }), /没有出处的条目不能有数字/);
  one(check((d) => { d.groups[1].items[1].text = "长".repeat(161); }), /1 到 160 个字/);
  one(check((d) => { d.groups[1].items[1].text = ""; }), /1 到 160 个字/);
  one(check((d) => { d.groups[1].items[1].id = "look-time"; }), /编号 look-time 重复/);
  one(check((d) => { d.groups[1].items[1].id = "Role_Day"; }), /小写字母、数字和横线/);
  one(check((d) => { d.asks[0].id = "ice"; }), /编号 ice 重复/);
  one(check((d) => { d.groups[1].items[1].tag = ""; }), /小标签/);
  one(check((d) => { d.groups[0].title = " "; }), /标题/);
  one(check((d) => { d.usedIn.href = "http://x"; }), /用在哪/);
});

test("an entry with sources may still say who added part of it", () => {
  assert.deepEqual(check((d) => { d.groups[0].items[1].addedBy = "先后是 Claude 定的算法"; }), []);
  one(check((d) => { d.groups[0].items[1].addedBy = "  "; }), /谁加的/);
});

test("5.2: each broken rule of the gaps is named", () => {
  one(check((d) => { d.gaps[1].id = "ice"; }), /编号 ice 重复/);
  one(check((d) => { d.gaps[0].rows.shift(); }), /这套判法/);
  one(check((d) => { d.gaps[1].rows.pop(); }), /另一边/);
  one(check((d) => { d.gaps[0].rows[1].text = " "; }), /话不能为空/);
  one(check((d) => { d.gaps[0].rows[2].label = ""; }), /小标题/);
  one(check((d) => { d.gaps[0].rows[1].text = "冰点是混沌（P0161）。"; }), /P0161 不在书里/);
  one(check((d) => { d.gaps[0].items = ["role-nope"]; }), /role-nope 不是这条判法里的条目/);
  one(check((d) => { d.gaps[0].with = "别处"; }), /和谁/);
  one(check((d) => { d.gaps[0].title = ""; }), /标题/);
});

test("examples, gaps and asks may carry numbers the book does not have", () => {
  assert.deepEqual(check((d) => { d.gaps[0].rows[2].text = "12-04 全场 37 家涨停、57 家跌停。"; }), []);
});

test("the span counts the entries' sources only, not the gaps'", () => {
  assert.deepEqual(sourceSpan(mk()), { paragraphs: 4, chapters: ["情绪周期", "龙头与接力", "预期"] });
});

test("the targets a rule may settle: the gaps and the asks", () => {
  assert.deepEqual([...judgmentTargets(mk())].sort(), ["ice", "list-only", "owner-decides"]);
});

const rule = (over) => ({ id: "r", recordedAt: "2026-12-14T08:00:00.000Z", text: "话", stages: ["不分阶段"], by: "claude", note: null, ...over });

test("buildJudgments: status of gaps and asks follows the live rules; the related rules in order", () => {
  const files = new Map([["who-leads", mk()]]);
  const open = buildJudgments(book, files, [rule({ id: "r-old", text: "旧规矩" })]);
  assert.deepEqual(open.map((j) => [j.id, j.ready]), [["who-leads", true], ["pullback-or-retreat", false], ["mainline-over", false], ["turning-point", false]]);
  const w = open[0];
  assert.deepEqual(w.span, { paragraphs: 4, chapters: ["情绪周期", "龙头与接力", "预期"] });
  assert.deepEqual(w.gaps.map((g) => [g.n, g.status, g.rule]), [[1, "open", null], [2, "open", null]]);
  assert.deepEqual(w.groups[1].items[0].openGaps, ["ice"]);
  assert.deepEqual(w.groups[1].items[0].sources, [{ id: "P0174", text: "萌芽于冰点" }, { id: "P0177", text: "3板放量换手分歧，4板加速确认龙头" }]);
  assert.deepEqual(w.related.map((r) => [r.kind, r.kind === "ask" ? r.status : r.rule.id]), [["rule", "r-old"], ["ask", "open"]]);

  const live = [
    rule({ id: "r-ice", text: "按大跌那天", judgment: "who-leads", settles: "ice" }),
    rule({ id: "r-ask", text: "身份由我定", judgment: "who-leads", settles: "owner-decides" }),
    rule({ id: "r-loose", text: "只指着判法", judgment: "who-leads" }),
  ];
  const settled = buildJudgments(book, files, live)[0];
  assert.equal(settled.gaps[0].status, "settled");
  assert.equal(settled.gaps[0].rule.id, "r-ice");
  assert.deepEqual(settled.groups[1].items[0].openGaps, []);
  assert.deepEqual(settled.related.map((r) => [r.kind, r.kind === "ask" ? r.status : r.rule.id]), [["rule", "r-loose"], ["ask", "settled"]]);
  assert.equal(settled.related[1].rule.id, "r-ask");
  assert.equal(settled.related[1].text, "身份由你定。", "the file's words are still there");
});

test("a related rule id missing on this machine is left out without a problem", () => {
  const w = buildJudgments(book, new Map([["who-leads", mk()]]), [])[0];
  assert.deepEqual(w.related.map((r) => r.kind), ["ask"]);
});

test("an unready judgment carries only its id, name and where the book has it", () => {
  const j = buildJudgments(book, new Map(), [])[1];
  assert.deepEqual(Object.keys(j).sort(), ["book", "href", "id", "name", "ready", "where"]);
});

function rootWith(content) {
  const root = mkdtempSync(join(tmpdir(), "judgments-"));
  mkdirSync(join(root, "references", "lunhui", "judgments"), { recursive: true });
  if (content !== undefined) writeFileSync(join(root, "references", "lunhui", "judgments", "who-leads.json"), content);
  return root;
}

test("reading: a missing directory or file is fine, a broken one is named, unknown files are named", () => {
  assert.deepEqual(readJudgmentFiles(mkdtempSync(join(tmpdir(), "none-"))), { files: new Map(), problems: [] });
  assert.deepEqual(readJudgmentFiles(rootWith()), { files: new Map(), problems: [] });
  const broken = readJudgmentFiles(rootWith("{nope"));
  assert.equal(broken.files.get("who-leads"), null);
  assert.deepEqual(broken.problems, ["判法文件 who-leads.json 读不出来。"]);
  const root = rootWith(JSON.stringify(mk()));
  writeFileSync(join(root, "references", "lunhui", "judgments", "extra.json"), "{}");
  const read = readJudgmentFiles(root);
  assert.deepEqual(read.files.get("who-leads"), mk());
  assert.deepEqual(read.problems, ["判法文件 extra.json 不在名单里，没有读。"]);
});

test("the real file: no problems, 31 paragraphs over four chapters, 11 gaps, one ask", () => {
  const realBook = readBook(REPO_ROOT);
  const { files, problems } = readJudgmentFiles(REPO_ROOT);
  assert.deepEqual(problems, []);
  const data = files.get("who-leads");
  assert.deepEqual(checkJudgmentFile("who-leads.json", data, realBook), []);
  assert.deepEqual(sourceSpan(data), { paragraphs: 31, chapters: ["大周期", "情绪周期", "龙头与接力", "预期"] });
  assert.equal(data.reviewedOn, null);
  assert.equal(data.gaps.length, 11);
  assert.deepEqual(data.gaps.map((g) => g.with), [...Array(8).fill("memory"), ...Array(3).fill("workbench")]);
  assert.equal(data.asks.length, 1);
  assert.equal(data.relatedRules.length, 2);
  const items = data.groups.flatMap((g) => g.items);
  assert.equal(items.length, 15);
  assert.equal(Math.max(...items.map((i) => [...i.text].length)), 105, "总龙 is the longest, 105 characters");
  const w = buildJudgments(realBook, files, [])[0];
  assert.ok(w.gaps.every((g) => g.status === "open"));
  const touched = (id) => w.gaps.filter((g) => g.items.includes(id)).map((g) => g.n);
  assert.deepEqual(touched("role-top"), [2, 3, 7]);
  assert.deepEqual(touched("role-cut-in"), [2, 3]);
  assert.deepEqual(touched("role-catch-up"), [6]);
  assert.deepEqual(touched("role-survivor"), [5]);
  assert.deepEqual(touched("role-day-leader"), [4]);
  assert.deepEqual(touched("look-theme"), [9]);
  assert.deepEqual(touched("broken-first"), [1]);
  assert.deepEqual(touched("broken-where"), [8]);
});

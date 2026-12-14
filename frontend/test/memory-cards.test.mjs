import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, cardStages, checkCardFile, inAppNote, readBook } from "../memory-book.mjs";

const SHA = "abc";
const paragraphs = new Map([
  ["P0372", "表头一"], ["P0373", "表头二"], ["P0374", "退潮时短则3天，要空仓。"], ["P0375", "已用"],
  ["P0376", "第二个 2.5 倍"], ["P0377", "跳过我"], ["P0378", "别的"], ["P0380", "后面"],
  ["P0100", "别章的段"],
]);
const inApp = { P0372: ["mode"], P0373: ["mode"], P0375: ["mode"] };
const book = { paragraphs, sha256: SHA, inApp };
const rows = [
  { from: "P0372", to: "P0375", label: "退潮", stages: ["退潮"] },
  { from: "P0376", to: "P0380", label: "修复", stages: ["修复"] },
];
const mk = () => ({
  v: 1, chapter: "emotion-cycle", bookSha256: SHA, reviewedOn: null,
  rows: structuredClone(rows),
  cards: [
    { id: "ec-001", text: "退潮短则3天就空仓", kind: "do", sources: ["P0374"] },
    { id: "ec-002", text: "修复看 2.5 倍", kind: "see", stages: ["修复"], sources: ["P0376"] },
  ],
  skipped: [{ id: "P0377", why: "无内容" }, { id: "P0378", why: "无内容" }, { id: "P0380", why: "无内容" }],
});
const check = (mut, name = "emotion-cycle.json") => { const d = mk(); mut(d); return checkCardFile(name, d, book); };
const one = (problems, re) => { assert.equal(problems.length, 1, problems.join("\n")); assert.match(problems[0], re); };

test("a file that keeps every rule has no problems", () => assert.deepEqual(checkCardFile("emotion-cycle.json", mk(), book), []));

test("each broken rule is named", () => {
  one(check((d) => { d.bookSha256 = "x"; }), /指纹/);
  one(check(() => {}, "other.json"), /文件名/);
  one(check((d) => { d.reviewedOn = "yesterday"; }), /reviewedOn/);
  one(check((d) => { d.rows[1].to = "P0100"; }), /P0100.*不在这一章/);
  one(check((d) => { d.rows[1].from = "P0374"; d.rows[1].to = "P0376"; }), /重叠/);
  one(check((d) => { d.rows[0].stages = ["乱来"]; }), /乱来/);
  one(check((d) => { d.rows[0].stages = []; d.cards[0].stages = ["退潮"]; }), /stages 不能为空/);
  one(check((d) => { d.cards[1].stages = ["修复", "不分阶段"]; }), /不分阶段/);
  one(check((d) => { d.cards[1].id = "ec-001"; }), /ec-001.*重复/);
  one(check((d) => { d.cards[0].text = "字".repeat(121); }), /1 到 120/);
  one(check((d) => { d.cards[0].kind = "x"; }), /类别/);
  one(check((d) => { d.cards[0].sources = ["P0375"]; d.cards[0].text = "已用"; d.skipped.push({ id: "P0374", why: "z" }); }), /P0375.*已在 app/);
  assert.ok(check((d) => { d.cards[0].sources = ["P0100"]; }).some((m) => /P0100.*不在这一章/.test(m)));
  one(check((d) => { d.cards[0].text = "短则 4 天"; }), /数字 4/);
  one(check((d) => { d.skipped[0].id = "P0374"; d.cards[0].sources = ["P0374"]; d.skipped.push({ id: "P0377", why: "z" }); d.skipped.shift(); }), /P0374.*同时被卡片引用/);
  one(check((d) => { d.skipped.pop(); }), /P0380.*既没被卡片引用/);
  one(check((d) => { d.skipped[0].why = " "; }), /why/);
});

test("a card takes the stages of its first source's row unless it names its own", () => {
  assert.deepEqual(cardStages({ sources: ["P0374"] }, rows), ["退潮"]);
  assert.deepEqual(cardStages({ sources: ["P0374"], stages: ["回踩"] }, rows), ["回踩"]);
  assert.deepEqual(cardStages({ sources: ["P0100"] }, rows), []);
});

test("inAppNote names the paragraphs already in the app, by tab", () => {
  assert.equal(inAppNote("退潮", rows, inApp), "这个阶段书里有 3 段已经做进模式栏，不在这里重复：P0372、P0373、P0375。");
  assert.equal(inAppNote("修复", rows, inApp), "");
  const mixedRows = [{ from: "P0191", to: "P0195", stages: ["启动"] }];
  const mixedInApp = { P0191: ["mode"], P0192: ["cycle"], P0195: ["playbooks"] };
  assert.equal(inAppNote("启动", mixedRows, mixedInApp), "这个阶段书里有 3 段已经做进模式栏、复盘栏和打法库，不在这里重复：P0191、P0192、P0195。");
  assert.equal(inAppNote("启动", mixedRows, { P0191: ["other"], P0192: ["playbooks"] }), "这个阶段书里有 2 段已经做进打法库和工作台别处，不在这里重复：P0191、P0192。");
  assert.equal(inAppNote("混沌", rows, inApp), "");
});

test("every card file in the repo keeps the rules", () => {
  const b = readBook(REPO_ROOT);
  for (const f of b.cardFiles) assert.deepEqual(checkCardFile(f.name, f.data, b), [], f.name);
});

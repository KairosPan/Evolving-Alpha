import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { MEMORY_STAGES } from "../mode-words.js";
import { KINDS, REPO_ROOT } from "../memory-book.mjs";

const SHA = "a".repeat(64);
const NOW = new Date("2026-12-14T03:00:00.000Z");
const OP1 = "00000000-0000-4000-8000-000000000001";
const OP2 = "00000000-0000-4000-8000-000000000002";

function dataDir() {
  return join(mkdtempSync(join(tmpdir(), "memory-data-")), "data");
}

// A small book: two chapters, one paragraph already in the app per chapter.
function fakeRoot({ cards = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-root-"));
  const dir = join(root, "references", "lunhui");
  mkdirSync(dir, { recursive: true });
  const paragraphs = ["P0050", "P0051", "P0200", "P0201", "P0202", "P0203"].map((id) => ({ id, text: `原文${id}` }));
  writeFileSync(join(dir, "paragraphs.json"), JSON.stringify(paragraphs));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ sha256: SHA }));
  writeFileSync(join(dir, "in-app.json"), JSON.stringify({ v: 1, paragraphs: { P0050: ["cycle"], P0201: ["mode"] } }));
  if (cards) {
    mkdirSync(join(dir, "cards"));
    writeFileSync(join(dir, "cards", "emotion-cycle.json"), JSON.stringify({
      chapter: "emotion-cycle", bookSha256: SHA, reviewedOn: "2026-12-10",
      rows: [{ from: "P0200", to: "P0203", stages: ["退潮"] }],
      cards: [{ id: "c-one", text: "退潮里不接力", kind: "dont", sources: ["P0200"] }],
      skipped: [{ id: "P0202", why: "只是过渡" }, { id: "P0203", why: "只是过渡" }],
    }));
  }
  return { root, dir };
}

const ids = () => { let n = 0; return () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`; };
const make = (root, dir = dataDir()) => ({ dir, service: createMemoryService({ store: createStore({ dir }), now: () => NOW, root, newId: ids() }) });

test("view puts the book, the cards and the owner's rules together (real repo)", () => {
  const { service } = make(REPO_ROOT);
  const v = service.view();
  const inApp = Object.keys(JSON.parse(readFileSync(join(REPO_ROOT, "references/lunhui/in-app.json"), "utf8")).paragraphs).length;
  assert.equal(v.servedAt, NOW.toISOString());
  assert.deepEqual(v.stages, [...MEMORY_STAGES]);
  assert.deepEqual(v.kinds, KINDS.map((k) => [...k]));
  assert.equal(v.totals.paragraphs, 1206);
  assert.equal(v.totals.inApp, inApp);
  assert.equal(v.totals.left, 1206 - inApp);
  assert.equal(v.chapters.length, 9);
  assert.equal(v.chapters.reduce((s, c) => s + c.total, 0), 1206);
  assert.equal(v.chapters.reduce((s, c) => s + c.inApp, 0), inApp);
  assert.deepEqual(v.rules, []);
  assert.equal(v.damagedLines, 0);
});

test("view on a small book: chapters, cards, paragraphs of uncarded chapters, in-app notes", () => {
  const { root } = fakeRoot();
  const { service } = make(root);
  const v = service.view();
  assert.deepEqual(v.totals, { paragraphs: 6, inApp: 2, left: 4 });
  assert.deepEqual(v.problems, []);
  const emo = v.chapters.find((c) => c.id === "emotion-cycle");
  assert.deepEqual([emo.total, emo.inApp, emo.left, emo.places, emo.carded, emo.reviewedOn], [4, 1, 3, ["模式栏"], true, "2026-12-10"]);
  const big = v.chapters.find((c) => c.id === "big-cycle");
  assert.deepEqual([big.total, big.inApp, big.left, big.places, big.carded, big.reviewedOn], [2, 1, 1, ["模式栏", "复盘栏"], false, null]);
  assert.deepEqual(v.cards, [{ id: "c-one", chapter: "emotion-cycle", text: "退潮里不接力", kind: "dont", stages: ["退潮"], sources: [{ id: "P0200", text: "原文P0200" }] }]);
  // only the chapter without a readable card file lists paragraphs, and not the ones the app uses
  assert.deepEqual(v.paragraphs, [{ id: "P0051", chapter: "big-cycle", text: "原文P0051" }]);
  assert.deepEqual(Object.keys(v.inAppNotes), ["退潮"]);
  assert.match(v.inAppNotes.退潮, /1 段已经做进模式栏.*P0201/);
});

test("a rule recorded is in the next view, newest first; a void takes it out", () => {
  const { root } = fakeRoot({ cards: false });
  const { service, dir } = make(root);
  const a = service.recordRule({ opId: OP1, text: "第一条", stages: ["退潮"] });
  assert.equal(a.duplicate, false);
  assert.equal(service.recordRule({ opId: OP1, text: "第一条", stages: ["退潮"] }).duplicate, true);
  const b = service.recordRule({ opId: OP2, text: "第二条" });
  let v = service.view();
  assert.deepEqual(v.rules.map((r) => r.text), ["第二条", "第一条"]);
  assert.deepEqual(Object.keys(v.rules[0]).sort(), ["by", "id", "note", "recordedAt", "stages", "text"]);
  assert.equal(readFileSync(join(dir, "memory.jsonl"), "utf8").trim().split("\n").length, 2);
  const VOP = "00000000-0000-4000-8000-0000000000aa";
  const voided = service.voidRule(a.record.id, { opId: VOP });
  assert.equal(voided.duplicate, false);
  assert.equal(service.voidRule(a.record.id, { opId: VOP }).duplicate, true);
  v = service.view();
  assert.deepEqual(v.rules.map((r) => r.id), [b.record.id]);
  // The rules alone, without the book.
  assert.deepEqual(service.rules(), [{ id: b.record.id, recordedAt: v.rules[0].recordedAt, text: "第二条", by: "owner" }]);
  assert.equal(readFileSync(join(dir, "memory.jsonl"), "utf8").trim().split("\n").length, 3);
});

test("a book file that cannot be read: the view still answers, the rules are there, the problem is named", () => {
  const { root, dir } = fakeRoot();
  writeFileSync(join(dir, "cards", "emotion-cycle.json"), "{ not json");
  const { service } = make(root);
  service.recordRule({ opId: OP1, text: "还在" });
  let v = service.view();
  assert.ok(v.problems.includes("卡片文件 emotion-cycle.json 读不出来。"));
  assert.equal(v.chapters.find((c) => c.id === "emotion-cycle").carded, false);
  assert.equal(v.rules.length, 1);

  const bare = mkdtempSync(join(tmpdir(), "memory-bare-"));
  const { service: s2 } = make(bare);
  s2.recordRule({ opId: OP1, text: "没有书也在" });
  v = s2.view();
  assert.ok(v.problems.includes("书的段落文件读不到。"));
  assert.equal(v.totals.paragraphs, 0);
  assert.equal(v.rules.length, 1);
});

test("a card file that breaks the rules is named in problems, its cards still show", () => {
  const { root, dir } = fakeRoot();
  const file = join(dir, "cards", "emotion-cycle.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.bookSha256 = "b".repeat(64);
  writeFileSync(file, JSON.stringify(data));
  const v = make(root).service.view();
  assert.ok(v.problems.some((p) => p.includes("bookSha256")));
  assert.equal(v.cards.length, 1);
});

test("unreadable lines in memory.jsonl are counted, not lost", () => {
  const { root } = fakeRoot({ cards: false });
  const { service, dir } = make(root);
  service.recordRule({ opId: OP1, text: "好的一条" });
  const path = join(dir, "memory.jsonl");
  writeFileSync(path, readFileSync(path, "utf8") + "not json\n" + JSON.stringify({ kind: "void", id: "x", opId: "y", recordedAt: "z", targetId: "nothing" }) + "\n");
  const v = service.view();
  assert.equal(v.damagedLines, 2);
  assert.equal(v.rules.length, 1);
});

test("view never writes: the data dir is not created by reading", () => {
  const { root } = fakeRoot();
  const { service, dir } = make(root);
  service.view();
  assert.equal(existsSync(dir), false);
});

test("in-app ids the book does not hold are not counted, so left never goes negative", () => {
  const { root, dir } = fakeRoot();
  rmSync(join(dir, "paragraphs.json"));
  const v = make(root).service.view();
  assert.equal(v.totals.paragraphs, 0);
  assert.equal(v.totals.inApp, 0);
  assert.equal(v.totals.left, 0);
  assert.ok(v.chapters.every((c) => c.inApp === 0 && c.left === 0));
});

// ---- 怎么判 (spec 2026-12-14) ----
const OP3 = "00000000-0000-4000-8000-000000000003";
const OP4 = "00000000-0000-4000-8000-000000000004";

test("view gives the four judgments; the real who-leads: 32 paragraphs over four chapters, 11 gaps waiting", () => {
  const v = make(REPO_ROOT).service.view();
  assert.deepEqual(v.problems, []);
  assert.deepEqual(v.judgments.map((j) => [j.id, j.ready]), [["who-leads", true], ["pullback-or-retreat", false], ["mainline-over", false], ["turning-point", false]]);
  const w = v.judgments[0];
  assert.deepEqual(w.span, { paragraphs: 32, chapters: ["大周期", "情绪周期", "龙头与接力", "预期"] });
  assert.equal(w.reviewedOn, null);
  assert.equal(w.gaps.length, 11);
  assert.ok(w.gaps.every((g) => g.status === "open" && g.rule === null));
  // the two old rules are not in this data dir, so only the ask shows, waiting
  assert.deepEqual(w.related.map((r) => [r.kind, r.status]), [["ask", "open"]]);
  assert.equal(w.groups[1].items[0].sources[0].id, "P0177");
  assert.ok(w.groups[1].items[0].sources[0].text.includes("板"));
});

test("a rule settling a gap marks it settled; a second is refused; a void opens it again", () => {
  const { service } = make(REPO_ROOT);
  const settle = { text: "冰点改叫大跌那天还能板。", by: "claude", note: "12-14 你看出入页时定的", judgment: "who-leads", settles: "ice-point" };
  const first = service.recordRule({ opId: OP1, ...settle });
  assert.equal(first.record.settles, "ice-point");
  let w = service.view().judgments[0];
  const gap = w.gaps.find((g) => g.id === "ice-point");
  assert.equal(gap.status, "settled");
  assert.equal(gap.rule.text, settle.text);
  assert.equal(w.groups[1].items[0].openGaps.includes("ice-point"), false);
  assert.ok(w.groups[1].items[0].openGaps.length > 0, "总龙 still touches other open gaps");
  assert.equal(service.view().rules[0].settles, "ice-point");
  assert.equal(service.rules()[0].settles, "ice-point");
  assert.throws(() => service.recordRule({ opId: OP2, ...settle, text: "换一句" }), (e) => e.code === "ALREADY_SETTLED");
  assert.throws(() => service.recordRule({ opId: OP2, text: "x", judgment: "who-leads", settles: "nope" }), (e) => e.code === "INVALID_RULE");
  assert.throws(() => service.recordRule({ opId: OP2, text: "x", judgment: "turning-point" }), (e) => e.code === "INVALID_RULE", "a judgment without a file");
  service.voidRule(first.record.id, { opId: OP3 });
  w = service.view().judgments[0];
  assert.equal(w.gaps.find((g) => g.id === "ice-point").status, "open");
  assert.equal(service.recordRule({ opId: OP4, ...settle, text: "换一句" }).duplicate, false);
});

test("the rules alone name who recorded them, and the judgment they belong to when they belong to one", () => {
  const { service } = make(REPO_ROOT);
  service.recordRule({ opId: OP1, text: "龙头要带出跟风。", by: "claude", judgment: "who-leads" });
  service.recordRule({ opId: OP2, text: "退潮不接力。" });
  assert.deepEqual(service.rules().map(({ text, by, judgment }) => [text, by, judgment]), [["退潮不接力。", "owner", undefined], ["龙头要带出跟风。", "claude", "who-leads"]]);
  assert.ok(!("judgment" in service.rules()[0]));
  assert.ok(!("settles" in service.rules()[0]));
});

test("a rule is found by its id, voided or not, and a record by its opId", () => {
  const { service } = make(REPO_ROOT);
  const { record } = service.recordRule({ opId: OP1, text: "退潮不接力。" });
  assert.deepEqual([service.ruleById(record.id), service.byOpId(OP1)], [record, record]);
  const { record: gone } = service.voidRule(record.id, { opId: OP2 });
  assert.deepEqual(service.ruleById(record.id), record);
  assert.deepEqual(service.byOpId(OP2), gone);
  assert.deepEqual([service.ruleById(gone.id), service.ruleById("nope"), service.byOpId("nope")], [null, null, null], "a void is no rule");
});

test("a rule is tried without being written, as if some others were voided", () => {
  const { service } = make(REPO_ROOT);
  const old = service.recordRule({ opId: OP1, text: "旧的", judgment: "who-leads", settles: "ice-point" }).record;
  const next = { opId: OP2, text: "新的", judgment: "who-leads", settles: "ice-point" };
  assert.throws(() => service.tryRule(next), (e) => e.code === "ALREADY_SETTLED");
  service.tryRule(next, { voided: [old.id] });
  assert.throws(() => service.tryRule({ ...next, settles: "nope" }, { voided: [old.id] }), (e) => e.code === "INVALID_RULE");
  assert.deepEqual(service.rules().map((rule) => rule.text), ["旧的"]);
  assert.equal(service.byOpId(OP2), null);
});

test("a rule settling an ask shows in place of the ask; one naming only the judgment shows among the related rules", () => {
  const { service } = make(REPO_ROOT);
  service.recordRule({ opId: OP1, text: "身份带日期。", by: "claude", judgment: "who-leads", settles: "dated-identity" });
  service.recordRule({ opId: OP2, text: "复盘先读这条判法。", by: "claude", judgment: "who-leads" });
  const w = service.view().judgments[0];
  assert.deepEqual(w.related.map((r) => [r.kind, r.kind === "ask" ? r.status : r.rule.text]),
    [["rule", "复盘先读这条判法。"], ["ask", "settled"]]);
});

test("a broken judgment file: the view still answers, the judgment shows as not written, the problem is named", () => {
  const { root, dir } = fakeRoot();
  mkdirSync(join(dir, "judgments"));
  writeFileSync(join(dir, "judgments", "who-leads.json"), JSON.stringify({ id: "who-leads" }));
  const { service } = make(root);
  const v = service.view();
  assert.equal(v.judgments[0].ready, false);
  assert.ok(v.problems.some((p) => p.startsWith("who-leads.json：")), v.problems.join("\n"));
  assert.equal(v.cards.length, 1, "the rest is as before");
  assert.throws(() => service.recordRule({ opId: OP1, text: "x", judgment: "who-leads" }), (e) => e.code === "INVALID_RULE");
  writeFileSync(join(dir, "judgments", "who-leads.json"), "{ nope");
  const v2 = service.view();
  assert.ok(v2.problems.includes("判法文件 who-leads.json 读不出来。"));
  assert.equal(v2.judgments[0].ready, false);
});

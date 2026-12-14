import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAPTERS, KINDS, REPO_ROOT, chapterOf, citedIds, readBook, scanInApp } from "../memory-book.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "../mode-words.js";

const BOOK = join(REPO_ROOT, "references", "lunhui");
const IN_APP = join(BOOK, "in-app.json");
const bookList = JSON.parse(readFileSync(join(BOOK, "paragraphs.json"), "utf8"));
const bookIds = new Set(bookList.map((p) => p.id));

test("the ten stages end with 不分阶段", () => {
  assert.equal(MEMORY_STAGES.length, 10);
  assert.equal(MEMORY_STAGES.at(-1), ANY_STAGE);
  assert.equal(ANY_STAGE, "不分阶段");
  assert.equal(KINDS.length, 4);
});

test("the nine chapters cover the book: 1206 paragraphs, each in exactly one chapter", () => {
  assert.equal(CHAPTERS.length, 9);
  assert.equal(bookList.length, 1206);
  const counts = Object.fromEntries(CHAPTERS.map((c) => [c.id, 0]));
  for (const { id } of bookList) counts[chapterOf(id)]++;
  assert.deepEqual(Object.values(counts), [104, 202, 151, 453, 138, 61, 31, 48, 18]);
  assert.equal(chapterOf("P0380"), "emotion-cycle");
  assert.equal(chapterOf("nope"), null);
});

test("citedIds expands ranges and keeps single ids", () => {
  assert.deepEqual(citedIds("见 P0372、P1108–P1110 和 P0011-P0012"), ["P0372", "P1108", "P1109", "P1110", "P0011", "P0012"]);
  assert.deepEqual(citedIds("P0001-P0900"), ["P0001"]); // a range over 200 is taken as its start
});

test("scanInApp counts only what the running app cites, and only paragraphs the book has", () => {
  const scan = scanInApp(REPO_ROOT, bookIds);
  assert.ok(!("P1111" in scan.paragraphs) && !("P1112" in scan.paragraphs)); // cited in a range, not in the book
  assert.deepEqual(scan.paragraphs.P0375, ["mode"]);
  assert.deepEqual(scan.paragraphs.P0429, ["cycle", "mode"]);
  assert.deepEqual(scan.paragraphs.P0980, ["playbooks"]);
  assert.ok(!("P1640" in scan.paragraphs)); // analysis-contract.mjs does not count
});

test("in-app.json is what the code cites now: run `npm run memory:in-app` when this fails", () => {
  assert.deepEqual(JSON.parse(readFileSync(IN_APP, "utf8")), scanInApp(REPO_ROOT, bookIds));
});

test("readBook reads what is there and says what is not", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-book-"));
  const dir = join(root, "references", "lunhui");
  mkdirSync(join(dir, "cards"), { recursive: true });
  writeFileSync(join(dir, "paragraphs.json"), JSON.stringify([{ id: "P0001", text: "a" }]));
  writeFileSync(join(dir, "cards", "broken.json"), "{");
  writeFileSync(join(dir, "cards", "ok.json"), JSON.stringify({ cards: [] }));
  const b = readBook(root);
  assert.equal(b.paragraphs.get("P0001"), "a");
  assert.equal(b.sha256, null);
  assert.deepEqual(b.inApp, {});
  assert.deepEqual(b.cardFiles, [{ name: "broken.json", data: null }, { name: "ok.json", data: { cards: [] } }]);
  assert.deepEqual(b.problems, ["\"已在 app\"清单读不到。", "卡片文件 broken.json 读不出来。"]);
  const none = readBook(mkdtempSync(join(tmpdir(), "memory-book-")));
  assert.equal(none.paragraphs.size, 0);
  assert.ok(none.problems.includes("书的段落文件读不到。"));
  const real = readBook(REPO_ROOT);
  assert.equal(real.sha256, JSON.parse(readFileSync(join(BOOK, "manifest.json"), "utf8")).sha256);
  assert.deepEqual(real.problems, []);
});

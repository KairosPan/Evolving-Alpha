import assert from "node:assert/strict";
import test from "node:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { REPO_ROOT } from "../memory-book.mjs";
import { RULES_FILE } from "../memory-rules.mjs";
import { answerRulesOf } from "../line-answer-evidence.mjs";
import { createTeachingBook, TEACHINGS_FILE } from "../line-teachings.mjs";
import { settleExample, stepId } from "../line-settle.mjs";

// 02:16 on 12-23 in Beijing; the answer it corrects is of 12-22.
const AT = "2026-12-22T18:16:00.000Z";
const DRAFT = "主营与题材无关、只靠参股沾上的，判为跟风。";
const EDITED = "只靠参股沾上题材的，一律判为跟风。";
const op = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The real memory and book on one folder. `rules`: the owner's rules before
// (a place each settles, null for none); `state.fail(file, record)` stops a write.
function setup(t, { places = [null, null], lesson = {}, judged = true, root = REPO_ROOT } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "line-settle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  const state = { fail: () => false };
  const { appendLine } = store;
  store.appendLine = (file, record) => {
    if (state.fail(file, record)) throw new Error("磁盘满了");
    return appendLine(file, record);
  };
  const memory = createMemoryService({ store, now: () => new Date(AT), root });
  const old = places.map((settles, i) => memory.recordRule({ opId: op(i + 1), text: `旧规矩${i + 1}`, judgment: "who-leads", ...(settles ? { settles } : {}) }).record.id);
  const open = () => createTeachingBook({ store, now: () => new Date(AT), newId: () => crypto.randomUUID() });
  let book = open();
  const add = (opId = "x1", over = {}) => book.add({ opId, by: "owner", lineId: "L1", lineName: "机器人", themeId: "robot", symbol: "sh600376", name: "首开股份", day: "2026-12-22", identity: "跟风", why: "只靠参股", answerId: "a1", ...over });
  add();
  if (judged) book.judged({ exampleId: "x1", run: "r1", answerId: "a2", after: null, lesson: { text: DRAFT, same: null, against: old, ...lesson } });
  const settle = (input) => settleExample({ example: book.byId("x1"), lesson: book.lessonOf("x1"), memory, book, ...input });
  return {
    store, state, memory, old, settle, add, book: () => book, reopen: () => { book = open(); },
    rules: () => memory.rules().map(({ text }) => text),
    written: () => store.readLines(RULES_FILE).records.slice(places.length),
    settled: () => store.readLines(TEACHINGS_FILE).records.filter((r) => r.kind === "settled"),
  };
}
const openGaps = (memory) => memory.view().judgments[0].gaps.filter((gap) => gap.status === "open").map((gap) => gap.id);

test("a step's id is a lower-case UUID of the example, the step and the rule", () => {
  const id = stepId("x1", "void", "r1");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(stepId("x1", "void", "r1"), id);
  assert.equal(stepId("x1", "rule"), stepId("x1", "rule", ""));
  assert.equal(new Set([id, stepId("x1", "void", "r2"), stepId("x2", "void", "r1"), stepId("x1", "rule", "r1"), stepId("x1", "rule")]).size, 5);
});

test("rule records the draft as the owner's", (t) => {
  const all = setup(t);
  const done = all.settle({ choice: "rule" });
  const [record] = all.written();
  const { id, opId, recordedAt, ...rest } = record;
  assert.equal(opId, stepId("x1", "rule"));
  assert.deepEqual(rest, { kind: "rule", text: DRAFT, stages: ["不分阶段"], by: "owner", note: "12-23 教首开股份时定的，模型起草", judgment: "who-leads" });
  assert.deepEqual([done.rule, done.duplicate], [{ id, text: DRAFT }, false]);
  assert.deepEqual([done.settled.choice, done.settled.ruleId, done.settled.voided], ["rule", id, []]);
  assert.deepEqual(all.rules(), [DRAFT, "旧规矩2", "旧规矩1"], "the old ones stay when nothing is said of them");
});

test("edited records the owner's words", (t) => {
  const all = setup(t);
  const done = all.settle({ choice: "edited", text: `  ${EDITED}\n` });
  assert.deepEqual([done.settled.choice, done.rule.text], ["edited", EDITED]);
  assert.deepEqual(all.written().map((r) => [r.text, r.note]), [[EDITED, "12-23 教首开股份时定的，模型起草，你改过字"]]);
  // Sent as edited with nothing changed, it is the draft.
  const same = setup(t);
  assert.equal(same.settle({ choice: "edited", text: ` ${DRAFT} ` }).settled.choice, "rule");
  assert.equal(same.written()[0].note, "12-23 教首开股份时定的，模型起草");
});

test("only records no rule", (t) => {
  const all = setup(t);
  const done = all.settle({ choice: "only" });
  assert.deepEqual([done.rule, done.duplicate, done.settled.choice, done.settled.ruleId], [null, false, "only", null]);
  assert.deepEqual(all.written(), []);
});

test("a voided rule's place goes to the new one", (t) => {
  const all = setup(t, { places: [null, "ice-point"] });
  const done = all.settle({ choice: "rule", voids: [all.old[1]] });
  assert.deepEqual(all.rules(), [DRAFT, "旧规矩1"]);
  assert.equal(all.memory.ruleById(done.rule.id).settles, "ice-point");
  assert.deepEqual(done.settled.voided, [all.old[1]]);
  assert.ok(!openGaps(all.memory).includes("ice-point"));
});

test("a place is handed on only when it is free and of this judgment", (t) => {
  // Voided on the 记忆 tab before, and settled by another since.
  const all = setup(t, { places: ["ice-point"] });
  all.memory.voidRule(all.old[0], { opId: op(8) });
  all.memory.recordRule({ opId: op(9), text: "后来定的", judgment: "who-leads", settles: "ice-point" });
  const done = all.settle({ choice: "rule", voids: all.old });
  assert.equal(all.memory.ruleById(done.rule.id).settles, undefined);
  assert.deepEqual(done.settled.voided, all.old, "voided already counts as done");
  // A place the judgment no longer has does not keep the new rule from being recorded.
  const gone = setup(t, { places: [null] });
  gone.store.appendLine(RULES_FILE, { kind: "rule", id: "old-9", opId: op(9), recordedAt: AT, text: "旧的一处", stages: ["不分阶段"], by: "owner", note: null, judgment: "who-leads", settles: "no-such-place" });
  gone.book().judged({ exampleId: "x1", run: "r1", answerId: "a2", after: null, lesson: { text: DRAFT, same: null, against: ["old-9"] } });
  assert.equal(gone.memory.ruleById(gone.settle({ choice: "rule", voids: ["old-9"] }).rule.id).settles, undefined);
});

test("voiding two with places hands on the first", (t) => {
  const [first, second] = openGaps(setup(t, { places: [] }).memory);
  const all = setup(t, { places: [first, second] });
  // The order is that of `against`, not of the request.
  const done = all.settle({ choice: "rule", voids: [all.old[1], all.old[0]] });
  assert.equal(all.memory.ruleById(done.rule.id).settles, first);
  assert.deepEqual(done.settled.voided, all.old);
  assert.deepEqual([openGaps(all.memory).includes(first), openGaps(all.memory).includes(second)], [false, true]);
});

test("cut off after each step, sending it again finishes it", (t) => {
  const cuts = {
    "after the first void": (all) => (file, r) => r.kind === "void" && r.targetId === all.old[1],
    "after the voids": () => (file, r) => file === RULES_FILE && r.kind === "rule",
    "after the new rule": () => (file) => file === TEACHINGS_FILE,
  };
  for (const [what, cut] of Object.entries(cuts)) {
    const all = setup(t, { places: ["ice-point", null] });
    const input = { choice: "rule", voids: all.old };
    all.state.fail = cut(all);
    assert.throws(() => all.settle(input), /磁盘满了/, what);
    assert.equal(all.book().settledOf("x1"), null);
    all.state.fail = () => false;
    all.reopen(); // the page, and the workbench, started again
    const done = all.settle(input);
    assert.deepEqual([done.duplicate, done.settled.voided], [false, all.old], what);
    assert.deepEqual(all.written().map((r) => [r.kind, r.targetId ?? r.text]), [["void", all.old[0]], ["void", all.old[1]], ["rule", DRAFT]], what);
    assert.equal(all.written()[2].settles, "ice-point", what);
    assert.equal(all.settle(input).duplicate, true);
    assert.deepEqual([all.written().length, all.settled().length], [3, 1], what);
  }
});

test("what an earlier try recorded stands, whatever the next one says", async (t) => {
  const stopped = (t, input, cut) => {
    const all = setup(t, { places: ["ice-point", null] });
    all.state.fail = cut;
    assert.throws(() => all.settle({ ...input, voids: [all.old[0]] }), /磁盘满了/);
    all.state.fail = () => false;
    all.reopen();
    return all;
  };
  const atRule = (file, r) => file === RULES_FILE && r.kind === "rule";
  const atSettled = (file) => file === TEACHINGS_FILE;
  await t.test("the rule is recorded: other words, or only this one", (t) => {
    for (const next of [{ choice: "edited", text: EDITED }, { choice: "only" }]) {
      const all = stopped(t, { choice: "rule" }, atSettled);
      const done = all.settle(next);
      assert.deepEqual([done.settled.choice, done.rule.text, done.settled.voided], ["rule", DRAFT, [all.old[0]]]);
      assert.deepEqual(all.rules(), [DRAFT, "旧规矩2"]);
    }
    const all = stopped(t, { choice: "edited", text: EDITED }, atSettled);
    const done = all.settle({ choice: "rule" });
    assert.deepEqual([done.settled.choice, done.rule.text], ["edited", EDITED]);
  });
  await t.test("only the void is recorded: it counts, with its place, whatever is to be voided now", (t) => {
    for (const second of [false, true]) {
      const all = stopped(t, { choice: "rule" }, atRule);
      const done = all.settle({ choice: "edited", text: EDITED, voids: second ? [all.old[1]] : [] });
      assert.deepEqual([done.settled.choice, done.settled.voided], ["edited", second ? all.old : [all.old[0]]]);
      assert.equal(all.memory.ruleById(done.rule.id).settles, "ice-point");
      assert.deepEqual(all.rules(), second ? [EDITED] : [EDITED, "旧规矩2"]);
    }
  });
  await t.test("the void is recorded, then only this one: no rule, and the void is told", (t) => {
    const all = stopped(t, { choice: "rule" }, atRule);
    const done = all.settle({ choice: "only" });
    assert.deepEqual([done.rule, done.settled.choice, done.settled.voided], [null, "only", [all.old[0]]]);
    assert.ok(openGaps(all.memory).includes("ice-point"));
  });
  await t.test("the rule is recorded: a rule to be voided now still is", (t) => {
    const all = stopped(t, { choice: "rule" }, atSettled);
    assert.deepEqual(all.settle({ choice: "rule", voids: [all.old[1]] }).settled.voided, all.old);
    assert.deepEqual(all.rules(), [DRAFT]);
  });
});

test("one settled gives back what was settled, whatever is sent, taken back since or not", (t) => {
  const all = setup(t);
  const first = all.settle({ choice: "rule" });
  const lines = all.written().length;
  for (const input of [{ choice: "rule" }, { choice: "only", voids: all.old }, { choice: "edited", text: "" }, { choice: "nope" }, { choice: "rule", voids: ["no"] }])
    assert.deepEqual(all.settle(input), { ...first, duplicate: true });
  // The rule voided on the 记忆 tab, the example taken back: still what was settled.
  all.memory.voidRule(first.rule.id, { opId: op(9) });
  all.book().void({ targetId: "x1", why: "撤" });
  assert.deepEqual(all.settle({ choice: "only" }), { ...first, duplicate: true });
  assert.equal(all.written().length, lines + 1);
  // One the model closed itself.
  const same = setup(t, { lesson: { same: "r-gone" } });
  assert.deepEqual([same.settle({ choice: "rule" }).settled.choice, same.settle({ choice: "rule" }).rule], ["same", null]);
});

test("what cannot be settled is refused in the owner's words, and nothing is written", async (t) => {
  const LONG = "规矩最多 200 个字。", DIRTY = "规矩里不要写段落号或链接，写了模型就看不到这条。";
  const refused = (all, input, message) => {
    assert.throws(() => all.settle(input), (error) => error instanceof RangeError && error.message === message, `${JSON.stringify(input)} ${message}`);
    assert.deepEqual([all.written(), all.settled()], [[], []]);
  };
  await t.test("the request", (t) => {
    const all = setup(t);
    for (const [input, message] of [
      [{ choice: "same" }, "先选一个：记下、改几个字再记，或者只管这一只。"], [{}, "先选一个：记下、改几个字再记，或者只管这一只。"],
      [{ choice: "rule", voids: ["r-other"] }, "要作废的只能是列出来的那几条，刷新页面后再试。"],
      [{ choice: "rule", voids: all.old[0] }, "要作废的只能是列出来的那几条，刷新页面后再试。"],
      [{ choice: "only", voids: [all.old[0]] }, "只管这一只，就不记规矩，也不作废旧的。"],
      [{ choice: "only", text: EDITED }, "只管这一只，就不记规矩，也不作废旧的。"],
      [{ choice: "rule", text: EDITED }, "改过字的，要选改几个字再记。"],
      [{ choice: "edited" }, "写一句规矩。"], [{ choice: "edited", text: " \u3000\n" }, "写一句规矩。"], [{ choice: "edited", text: 7 }, "写一句规矩。"],
      [{ choice: "edited", text: "字".repeat(201) }, LONG],
      [{ choice: "edited", text: "见 P0402" }, DIRTY], [{ choice: "edited", text: "看https://a.b" }, DIRTY], [{ choice: "edited", text: "看www.a.b" }, DIRTY],
      // 200 of them as the page counts, and more than the 记忆 tab takes: refused before anything is voided.
      [{ choice: "edited", text: "👨‍👩‍👧‍👦".repeat(100), voids: all.old }, "这句太长，记忆栏放不下，改短一点。"],
    ]) refused(all, input, message);
    assert.equal(all.settle({ choice: "edited", text: "字".repeat(200) }).rule.text.length, 200);
  });
  await t.test("the example", (t) => {
    const NOTHING = "这条例子没有要你定的规矩，刷新页面后再看。";
    refused(setup(t, { judged: false }), { choice: "rule" }, "模型还没把这条例子写成规矩，等它判完再定。");
    const taken = setup(t);
    taken.book().void({ targetId: "x1", why: "撤" });
    refused(taken, { choice: "rule" }, "这条例子已经撤了，刷新页面后再试。");
    const anew = setup(t);
    anew.add("x2", { identity: "淘汰" });
    refused(anew, { choice: "rule" }, "这只票你后来又教过，以后来那条为准，刷新页面后再试。");
    // Closed by the model, its closing record lost.
    for (const lesson of [{ text: null }, { same: "r-1" }]) {
      const all = setup(t, { judged: false });
      all.store.appendLine(TEACHINGS_FILE, { v: 1, kind: "judged", id: "j1", at: AT, exampleId: "x1", run: "r1", answerId: "a2", after: null, lesson: { text: DRAFT, same: null, against: [], ...lesson } });
      all.reopen();
      refused(all, { choice: "rule" }, NOTHING);
    }
  });
  await t.test("a rule the memory does not have", (t) => {
    const all = setup(t, { places: [null], lesson: { against: ["r-gone"] } });
    refused(all, { choice: "rule", voids: ["r-gone"] }, "要作废的那条规矩找不到了，刷新页面后再试。");
  });
});

// A copy of the book whose who-leads file a test can break and repair.
function bookCopy(t) {
  const root = mkdtempSync(join(tmpdir(), "line-settle-book-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, "references", "lunhui"), join(root, "references", "lunhui"), { recursive: true });
  const file = join(root, "references", "lunhui", "judgments", "who-leads.json");
  const good = readFileSync(file, "utf8");
  return { root, write: (text) => writeFileSync(file, text), good };
}
const NOT_TAKEN = { httpStatus: 503, code: "RULE_NOT_ACCEPTED", message: "这条规矩现在记不进记忆栏，这次什么都没改，过一会儿再点一次。" };

test("nothing is voided while the memory would not take the new rule; once it does, the same request completes", (t) => {
  const copy = bookCopy(t);
  for (const broken of ["{ nope", JSON.stringify({ ...JSON.parse(copy.good), bookSha256: "0".repeat(64) })]) {
    for (const input of [{ choice: "rule" }, { choice: "edited", text: EDITED }]) {
      copy.write(copy.good);
      const all = setup(t, { places: ["ice-point", null], root: copy.root });
      copy.write(broken);
      for (let i = 0; i < 2; i += 1) assert.throws(() => all.settle({ ...input, voids: all.old }), NOT_TAKEN);
      assert.deepEqual([all.written(), all.settled(), all.rules()], [[], [], ["旧规矩2", "旧规矩1"]]);
      copy.write(copy.good);
      const done = all.settle({ ...input, voids: all.old });
      assert.deepEqual([done.duplicate, done.settled.voided, all.rules()], [false, all.old, [done.rule.text]]);
      assert.equal(all.memory.ruleById(done.rule.id).settles, "ice-point", "the place the old one held until then");
    }
  }
});

test("cut off after the voids with the judgment file broken since, it is refused, and finishes once repaired", (t) => {
  const copy = bookCopy(t);
  const all = setup(t, { places: ["ice-point", null], root: copy.root });
  all.state.fail = (file, r) => file === RULES_FILE && r.kind === "rule";
  assert.throws(() => all.settle({ choice: "rule", voids: [all.old[0]] }), /磁盘满了/);
  all.state.fail = () => false;
  copy.write("{ nope");
  assert.throws(() => all.settle({ choice: "rule", voids: all.old }), NOT_TAKEN);
  assert.equal(all.written().length, 1, "the second is not voided");
  copy.write(copy.good);
  const done = all.settle({ choice: "rule", voids: [all.old[0]] });
  assert.equal(all.memory.ruleById(done.rule.id).settles, "ice-point");
  assert.deepEqual(all.rules(), [DRAFT, "旧规矩2"]);
});

test("an example whose time cannot be read is refused before anything is voided", (t) => {
  for (const at of ["不是时间", undefined]) {
    const all = setup(t);
    const example = { ...all.book().byId("x1"), at };
    assert.throws(() => all.settle({ example, choice: "rule", voids: all.old }), (error) => error instanceof RangeError && error.message === "这条例子记的时间读不出来，写不成规矩，这次什么都没改。撤掉它，重新教一次。");
    assert.deepEqual([all.written(), all.settled()], [[], []]);
  }
});

test("the drafted rule is among no rules until the owner settles it", (t) => {
  const all = setup(t);
  const read = () => [all.memory.rules().some((r) => r.text === DRAFT), answerRulesOf(all.memory.rules()).some((r) => r.text === DRAFT), all.memory.view().rules.some((r) => r.text === DRAFT)];
  assert.deepEqual(read(), [false, false, false]);
  all.settle({ choice: "rule" });
  assert.deepEqual(read(), [true, true, true]);
});

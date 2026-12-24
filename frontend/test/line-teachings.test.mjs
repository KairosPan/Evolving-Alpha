import assert from "node:assert/strict";
import test from "node:test";
import { createTeachingBook, GIVE_UP_DAYS, MAX_EXAMPLES, TEACHINGS_FILE } from "../line-teachings.mjs";

const AT = "2026-12-23T06:16:00.000Z";

function memoryStore(lines = []) {
  return {
    lines,
    readLines(file) {
      assert.equal(file, TEACHINGS_FILE);
      return { records: lines.map((line) => JSON.parse(JSON.stringify(line))), damaged: 0 };
    },
    appendLine(file, record) {
      assert.equal(file, TEACHINGS_FILE);
      lines.push(JSON.parse(JSON.stringify(record)));
    },
  };
}

function open(store = memoryStore(), deps = {}) {
  let n = 0;
  return createTeachingBook({ store, now: () => new Date(AT), newId: () => `n${store.lines.length}-${++n}`, ...deps });
}

const example = (opId, over = {}) => ({
  id: opId, opId, by: "owner", lineId: "a", lineName: "机器人", themeId: "t1", symbol: "sh600376", name: "首开股份",
  day: "2026-12-22", identity: "跟风", why: "只靠间接持股宇树", answerId: "ans-1",
  before: { identity: "龙头", suffix: null }, evidenceFile: "teach-1.json", ...over,
});
const ids = (list) => list.map((r) => r.id);

test("the constants are the design's", () => {
  assert.deepEqual([TEACHINGS_FILE, MAX_EXAMPLES, GIVE_UP_DAYS], ["teachings.jsonl", 12, 3]);
});

test("each kind of record is written in the design's shape", () => {
  const store = memoryStore();
  const book = open(store);
  const { record, duplicate } = book.add(example("op1"));
  assert.equal(duplicate, false);
  book.failed({ exampleId: "op1", day: "2026-12-23", reason: "超时" });
  book.judged({ exampleId: "op1", run: "r1", answerId: "ans-2", after: { identity: "跟风", suffix: null } });
  assert.equal(book.void({ targetId: "op1", why: "所有者撤回" }), true);
  assert.deepEqual(store.lines[0], { v: 1, kind: "example", at: AT, ...example("op1") });
  assert.deepEqual(record, store.lines[0]);
  const [, failed, judged, voided] = store.lines.map(({ id, ...rest }) => { assert.ok(id); return rest; });
  assert.deepEqual(failed, { v: 1, kind: "failed", at: AT, day: "2026-12-23", exampleId: "op1", run: null, reason: "超时" });
  assert.deepEqual(judged, { v: 1, kind: "judged", at: AT, exampleId: "op1", run: "r1", answerId: "ans-2", after: { identity: "跟风", suffix: null } });
  assert.deepEqual(voided, { v: 1, kind: "void", at: AT, targetId: "op1", why: "所有者撤回" });
});

test("the newest example of a stock on a line is the one in use", () => {
  const book = open();
  book.add(example("op1"));
  book.add(example("op2", { symbol: "sz000001", name: "平安银行" }));
  book.add(example("op3", { identity: "前龙头" }));
  assert.deepEqual(ids(book.inUse("a")), ["op3", "op2"]);
  assert.deepEqual(ids(book.pending("a")), ["op3", "op2"]);
});

test("voiding the newest does not bring the older one back", () => {
  const store = memoryStore();
  const book = open(store);
  book.add(example("op1"));
  book.add(example("op2"));
  assert.equal(book.void({ targetId: "op2", why: "撤" }), true);
  for (const b of [book, open(store)]) {
    assert.deepEqual(b.inUse("a"), []);
    assert.deepEqual(b.pending("a"), []);
    assert.deepEqual(b.view("a"), []);
    assert.equal(b.byId("op2").id, "op2");
  }
});

test("voiding twice, or voiding nothing, writes nothing", () => {
  const store = memoryStore();
  const book = open(store);
  book.add(example("op1"));
  assert.equal(book.void({ targetId: "op1", why: "撤" }), true);
  assert.equal(book.void({ targetId: "op1", why: "撤" }), false);
  assert.equal(book.void({ targetId: "nope", why: "撤" }), false);
  assert.equal(store.lines.length, 2);
  assert.equal(book.byId("nope"), null);
});

test("an example follows its line when lines are merged", () => {
  let merged = false;
  const book = open(memoryStore(), { lineOf: (id) => (merged && id === "a" ? "b" : id) });
  book.add(example("op1", { lineId: "b" }));
  book.add(example("op2", { lineId: "a" }));
  book.add(example("op3", { lineId: "a", symbol: "sz000001" }));
  assert.deepEqual(ids(book.inUse("b")), ["op1"]);
  merged = true;
  assert.deepEqual(ids(book.inUse("b")), ["op3", "op2"]);
  assert.deepEqual(ids(book.inUse("a")), ["op3", "op2"]);
  book.void({ targetId: "op2", why: "撤" });
  assert.deepEqual(ids(book.inUse("b")), ["op3"]);
});

test("a line lineOf does not know is only itself", () => {
  for (const none of [null, undefined]) {
    const book = open(memoryStore(), { lineOf: (id) => (id === "a" ? "b" : none) });
    book.add(example("op1", { lineId: "gone1" }));
    book.add(example("op2", { lineId: "gone2" }));
    book.add(example("op3", { lineId: "a" }));
    assert.deepEqual(ids(book.inUse("gone1")), ["op1"]);
    assert.deepEqual(ids(book.inUse("gone2")), ["op2"]);
    assert.deepEqual(book.inUse("gone3"), []);
    assert.deepEqual(ids(book.inUse("b")), ["op3"]);
  }
});

test("a voided example says so", () => {
  const store = memoryStore();
  const book = open(store);
  book.add(example("op1"));
  assert.deepEqual([book.isVoid("op1"), book.isVoid("nope")], [false, false]);
  book.void({ targetId: "op1", why: "撤" });
  assert.equal(book.isVoid("op1"), true);
  assert.equal(open(store).isVoid("op1"), true);
});

test("an example of another line is not given", () => {
  const book = open();
  book.add(example("op1"));
  book.add(example("op2", { lineId: "c" }));
  assert.deepEqual(ids(book.inUse("a")), ["op1"]);
  assert.deepEqual(ids(book.view("c")), ["op2"]);
  assert.deepEqual(book.inUse("b"), []);
});

test("the same opId twice is one record", () => {
  const store = memoryStore();
  const { record } = open(store).add(example("op1"));
  const book = open(store);
  // What the server works out itself may differ by the time of a retry.
  assert.deepEqual(book.add(example("op1", { evidenceFile: null, lineId: "b", before: null })), { record, duplicate: true });
  assert.equal(store.lines.length, 1);
  for (const over of [{ why: "别的原因" }, { identity: "龙头" }, { symbol: "sz000001" }, { themeId: "t2" }]) {
    assert.throws(() => book.add(example("op1", over)), { httpStatus: 409, code: "OPERATION_CONFLICT" });
  }
  assert.equal(store.lines.length, 1);
});

test("failures count by day", () => {
  const store = memoryStore();
  const book = open(store);
  book.add(example("op1"));
  const fail = (day, reason) => book.failed({ exampleId: "op1", day, run: null, reason });
  for (let i = 0; i < 5; i += 1) fail("2026-12-22", `第 ${i + 1} 次`);
  assert.deepEqual(ids(book.pending("a")), ["op1"]);
  assert.deepEqual([book.view("a")[0].state, book.view("a")[0].reason], ["failed", "第 5 次"]);
  fail("2026-12-23", "超时");
  assert.deepEqual(ids(book.pending("a")), ["op1"]);
  fail("2026-12-24", "没答上");
  for (const b of [book, open(store)]) {
    assert.deepEqual(b.pending("a"), []);
    assert.deepEqual([b.view("a")[0].state, b.view("a")[0].reason], ["gaveUp", "没答上"]);
    assert.deepEqual(ids(b.inUse("a")), ["op1"]);
  }
});

test("judged once is not pending", () => {
  const store = memoryStore();
  const book = open(store);
  book.add(example("op1"));
  assert.deepEqual(book.view("a"), [{
    id: "op1", symbol: "sh600376", name: "首开股份", day: "2026-12-22", at: AT, by: "owner", identity: "跟风",
    why: "只靠间接持股宇树", before: { identity: "龙头", suffix: null }, after: null, answerId: null, state: "waiting", reason: null,
  }]);
  book.judged({ exampleId: "op1", run: "r1", answerId: "ans-2", after: null });
  assert.deepEqual(book.pending("a"), []);
  assert.deepEqual(ids(book.inUse("a")), ["op1"]);
  const [row] = book.view("a");
  assert.deepEqual([row.state, row.after, row.answerId], ["judged", null, "ans-2"]);
  book.judged({ exampleId: "op1", run: "r2", answerId: "ans-3", after: { identity: "跟风", suffix: null } });
  for (const b of [book, open(store)]) {
    assert.deepEqual(b.pending("a"), []);
    assert.deepEqual([b.view("a")[0].after, b.view("a")[0].answerId], [{ identity: "跟风", suffix: null }, "ans-3"]);
  }
});

test("a damaged line is skipped and counted", () => {
  const { lineId, ...noLine } = example("op1");
  const store = memoryStore([
    { v: 1, kind: "example", at: AT, ...noLine },
    { v: 1, kind: "whatever", id: "x", at: AT },
    { v: 1, kind: "example", at: AT, ...example("op2") },
    { v: 1, kind: "settled", id: "s", at: AT, exampleId: "op2", choice: "only", ruleId: null, voided: [] },
    { v: 1, kind: "failed", id: "f1", at: AT, day: "2026-12-23", exampleId: "op2", run: null },
    { v: 1, kind: "failed", id: "f2", at: AT, day: "2026-12-23", exampleId: "op2", run: null, reason: " " },
  ]);
  const book = open(store);
  assert.equal(book.damaged(), 4);
  assert.deepEqual(ids(book.inUse("a")), ["op2"]);
  assert.equal(book.view("a")[0].state, "waiting");
});

test("lines the store itself could not read are counted too", () => {
  const book = open({ ...memoryStore(), readLines: () => ({ records: [], damaged: 3 }) });
  assert.equal(book.damaged(), 3);
});

test("a record the file could not read back is refused, not written", () => {
  const store = memoryStore();
  const book = open(store);
  assert.throws(() => book.add(example("op1", { lineId: "" })), TypeError);
  assert.throws(() => book.add(example("op1", { day: "2026-02-30" })), TypeError);
  book.add(example("op1"));
  assert.throws(() => book.failed({ exampleId: "op1", day: "今天", run: null, reason: "x" }), TypeError);
  for (const reason of [undefined, null, "", "  ", 7])
    assert.throws(() => book.failed({ exampleId: "op1", day: "2026-12-22", run: null, reason }), TypeError);
  assert.throws(() => book.judged({ exampleId: "nope", run: "r", answerId: "x", after: null }), RangeError);
  assert.throws(() => book.failed({ exampleId: "nope", day: "2026-12-22", run: null, reason: "x" }), RangeError);
  assert.equal(store.lines.length, 1);
});

test("a write that fails leaves the book as it was", () => {
  const store = memoryStore();
  const write = store.appendLine;
  const book = open(store);
  const full = () => { throw new Error("disk full"); };
  store.appendLine = full;
  assert.throws(() => book.add(example("op1")), /disk full/);
  assert.equal(book.byId("op1"), null);
  store.appendLine = write;
  assert.equal(book.add(example("op1")).duplicate, false);
  store.appendLine = full;
  assert.throws(() => book.judged({ exampleId: "op1", run: "r", answerId: "x", after: null }), /disk full/);
  assert.throws(() => book.void({ targetId: "op1", why: "撤" }), /disk full/);
  assert.deepEqual(ids(book.pending("a")), ["op1"]);
});

test("a file that cannot be read is the caller's to handle", () => {
  const store = { ...memoryStore(), readLines: () => { throw new Error("EACCES"); } };
  assert.throws(() => open(store), /EACCES/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { ANSWERS_FILE, createAnswerBook } from "../line-answers.mjs";

const stk = (symbol, identity, suffix = null) => ({ symbol, name: `名${symbol}`, identity, suffix, since: "2026-12-01", basis: [], watch: null });
const resolved = (...stocks) => ({ ignition: { kind: "kept" }, catalysts: [], stocks, stage: { pick: "还在走", events: [] }, conclusion: "x", unclear: [] });
const summary = { from: "2026-11-30", ignition: { date: "2026-11-30" }, columns: ["a"] };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "answers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir });
  let n = 0;
  const make = () => createAnswerBook({ store, now: () => Date.parse("2026-12-15T07:00:00Z"), newId: () => `id${++n}` });
  return { dir, store, make, book: make() };
}
const add = (book, day, resolvedAnswer, lineId = "L1") =>
  book.add({ lineId, lineName: "量子科技", day, run: { steps: 1 }, themeIds: ["t1"], resolved: resolvedAnswer, evidenceSummary: summary });

test("one answer per line per day", async (t) => {
  const { book, make } = await setup(t);
  assert.equal(book.has("L1", "2026-12-14"), false);
  const r = add(book, "2026-12-14", resolved(stk("a", "总龙")));
  assert.equal(r.kind, "answer");
  assert.deepEqual(r.facts, summary);
  assert.equal(r.at, "2026-12-15T07:00:00.000Z");
  assert.equal(book.has("L1", "2026-12-14"), true);
  assert.throws(() => add(book, "2026-12-14", resolved()), (e) => e instanceof RangeError && e.message === "这条线这一天已经有答案了。");
  add(book, "2026-12-14", resolved(), "L2");
  assert.equal(make().has("L1", "2026-12-14"), true);
  assert.throws(() => add(book, "2026-02-30", resolved()), TypeError);
  assert.throws(() => add(book, "2026-12-14", resolved(), ""), TypeError);
});

test("a failure does not count as the day's answer", async (t) => {
  const { book } = await setup(t);
  const f = book.fail({ lineId: "L1", day: "2026-12-14", run: null, reason: "依据不过" });
  assert.equal(f.kind, "answer.failed");
  assert.equal(book.has("L1", "2026-12-14"), false);
  assert.equal(book.latest("L1"), null);
  add(book, "2026-12-14", resolved());
  assert.equal(book.ofDay("2026-12-14").length, 2);
});

test("a damaged line is skipped", async (t) => {
  const { dir, store, make } = await setup(t);
  await writeFile(join(dir, ANSWERS_FILE), `not json\n${JSON.stringify({ kind: "answer", lineId: "L1", day: "bad" })}\n${JSON.stringify({ v: 1, id: "x", kind: "answer", lineId: "L1", day: "2026-12-10", answer: resolved() })}\n`);
  const book = make();
  assert.equal(book.damaged(), 2);
  assert.equal(book.has("L1", "2026-12-10"), true);
  assert.ok(store);
});

test("latest before a day", async (t) => {
  const { book } = await setup(t);
  add(book, "2026-12-11", resolved());
  add(book, "2026-12-14", resolved());
  assert.equal(book.latest("L1").day, "2026-12-14");
  assert.equal(book.latest("L1", { before: "2026-12-14" }).day, "2026-12-11");
  assert.equal(book.latest("L1", { before: "2026-12-11" }), null);
});

test("history says when an identity changed", async (t) => {
  const { book } = await setup(t);
  add(book, "2026-12-14", resolved(stk("a", "龙头"), stk("b", "跟风")));
  add(book, "2026-12-11", resolved(stk("a", "龙头")));
  add(book, "2026-12-15", resolved(stk("a", "前龙头", "已断板"), stk("b", "跟风"), stk("c", "补涨龙")));
  book.fail({ lineId: "L1", day: "2026-12-16", run: null, reason: "x" });
  const h = book.history("L1");
  assert.deepEqual(h.map((d) => d.day), ["2026-12-11", "2026-12-14", "2026-12-15"]);
  assert.equal(h[0].identities[0].changedFrom, null);
  assert.equal(h[1].identities[0].changedFrom, null);
  assert.equal(h[1].identities[1].changedFrom, null);
  assert.equal(h[2].identities[0].changedFrom, "龙头");
  assert.equal(h[2].identities[0].suffix, "已断板");
  assert.equal(h[2].identities[1].changedFrom, null);
  assert.equal(h[2].identities[2].changedFrom, null);
  assert.deepEqual(book.history("none"), []);
});

test("a failed round stays the line's failure in the next session, until a newer answer or round", async (t) => {
  const { book } = await setup(t);
  assert.equal(book.failedLastRound("L1"), null, "no round yet");
  add(book, "2026-12-11", resolved(stk("a", "总龙")));
  book.fail({ lineId: "L1", day: "2026-12-14", run: null, reason: "依据不过" });
  // Read on 12-15 (the board's today): the last round ran for 12-14 and L1 failed in it.
  assert.equal(book.lastDay(), "2026-12-14");
  assert.equal(book.failedLastRound("L1"), "依据不过");
  assert.equal(book.failedLastRound("L2"), null, "another line did not fail");
  // A newer round (another line answered for 12-15): L1's old failure is no longer the last round's.
  add(book, "2026-12-15", resolved(), "L2");
  assert.equal(book.failedLastRound("L1"), null);
  // A failure and then an answer the same day: no failure shown.
  book.fail({ lineId: "L1", day: "2026-12-16", run: null, reason: "依据不过" });
  assert.equal(book.failedLastRound("L1"), "依据不过");
  add(book, "2026-12-16", resolved());
  assert.equal(book.failedLastRound("L1"), null);
});

test("the days a line failed on, since a moment and since its last answer", async (t) => {
  const { store } = await setup(t);
  let at = "2026-12-10T12:00:00.000Z";
  let n = 0;
  const book = createAnswerBook({ store, now: () => at, newId: () => `id${++n}` });
  const fail = (day, lineId = "L1") => { at = `${day}T12:00:00.000Z`; book.fail({ lineId, day, run: null, reason: "x" }); };
  assert.equal(book.failedDays("L1", "2026-12-01T00:00:00.000Z"), 0);
  fail("2026-12-10");
  fail("2026-12-11");
  fail("2026-12-11");
  fail("2026-12-11", "L2");
  assert.equal(book.failedDays("L1", "2026-12-01T00:00:00.000Z"), 2);
  assert.equal(book.failedDays("L1", "2026-12-11T00:00:00.000Z"), 1);
  at = "2026-12-14T12:00:00.000Z";
  add(book, "2026-12-14", resolved());
  assert.equal(book.failedDays("L1", "2026-12-01T00:00:00.000Z"), 0, "an answer starts the count again");
  fail("2026-12-15");
  assert.equal(book.failedDays("L1", "2026-12-01T00:00:00.000Z"), 1);
});

test("the newest failed round of a line, whatever the day of the last round", async (t) => {
  const { book } = await setup(t);
  assert.equal(book.lastFailure("L1"), null);
  book.fail({ lineId: "L1", day: "2026-12-10", run: null, reason: "一" });
  book.fail({ lineId: "L1", day: "2026-12-11", run: null, reason: "二" });
  book.fail({ lineId: "L2", day: "2026-12-14", run: null, reason: "三" });
  add(book, "2026-12-14", resolved());
  assert.deepEqual([book.lastFailure("L1").day, book.lastFailure("L1").reason], ["2026-12-11", "二"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLook, closePoolOf, closingOf, foldLooks, lookDates, lookFile, marketOn, openingOf, readLooks } from "../look-log.mjs";
import { createStore } from "../workbench-store.mjs";

const fresh = () => createStore({ dir: join(mkdtempSync(join(tmpdir(), "wb-looks-")), "data") });
let n = 0;
const MODE = { 退潮: "RETREAT", 修复: "REPAIR", 发酵: "EXPANSION" };
// One look record: a complete key board look at 10:00 on 2026-12-07 unless told otherwise.
function rec({ date = "2026-12-07", clock = "10:00", kind = "board", trigger = "key", keyTime = trigger === "key" ? clock : null, complete = true, stage = "退潮", attempt = 1, ...over } = {}) {
  return {
    v: 1, id: `look-${++n}`, date, at: new Date(`${date}T${clock}:00+08:00`).toISOString(), kind, trigger, keyTime, attempt,
    complete, missing: complete ? [] : ["跌停池"], notes: [], auction: null, snapshot: null,
    judged: complete && kind === "board" && stage ? { stage, mode: MODE[stage], because: `${stage}的理由。` } : null, members: null, ...over,
  };
}

test("a day's looks go to its own file and read back in order; a damaged line is counted", () => {
  const store = fresh();
  const a = rec({ clock: "10:00" }), b = rec({ clock: "11:30" }), c = rec({ date: "2026-12-08" });
  for (const r of [a, b, c]) appendLook(store, r);
  assert.equal(lookFile("2026-12-07"), "looks-2026-12-07.jsonl");
  appendFileSync(join(store.dir, "looks-2026-12-07.jsonl"), `{oops\n${JSON.stringify({ ...rec(), v: 2 })}\n`);
  const { records, damaged } = readLooks(store, "2026-12-07");
  assert.deepEqual(records.map((r) => r.id), [a.id, b.id]);
  assert.equal(damaged, 2);
  assert.throws(() => appendLook(store, { ...rec(), v: 2 }), RangeError);
  assert.throws(() => appendLook(store, { ...rec(), date: "2026-02-30" }), RangeError);
  assert.throws(() => appendLook(store, { ...rec(), kind: "other" }), RangeError);
});

test("the days with looks, newest first, at most 20; reading creates nothing", () => {
  const store = fresh();
  assert.deepEqual(lookDates(store), []);
  assert.deepEqual(readLooks(store, "2026-12-07"), { records: [], damaged: 0 });
  assert.equal(existsSync(store.dir), false);
  const days = Array.from({ length: 22 }, (_, i) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10));
  for (const date of days) appendLook(store, rec({ date }));
  const listed = lookDates(store);
  assert.equal(listed.length, 20);
  assert.equal(listed[0], "2026-11-22");
  assert.equal(listed[19], "2026-11-03");
});

test("the closing mode is the last complete key board look that judged a stage", () => {
  const records = [
    rec({ clock: "09:25", kind: "auction" }),
    rec({ clock: "10:00", stage: "退潮" }),
    rec({ clock: "13:12", trigger: "manual", stage: "修复" }),
    rec({ clock: "14:30", stage: "修复", complete: false }),
  ];
  const closing = closingOf(records);
  assert.deepEqual([closing.mode, closing.stage, closing.keyTime, closing.date, closing.at], ["RETREAT", "退潮", "10:00", "2026-12-07", records[1].at]);
  assert.equal(closingOf([]), null);
});

test("a day without a judged look carries the mode from an earlier day, labeled with that day", () => {
  const store = fresh();
  appendLook(store, rec({ date: "2026-12-03", clock: "15:00", stage: "修复" }));
  appendLook(store, rec({ date: "2026-12-04", clock: "10:00", complete: false }));
  const opening = openingOf(store, "2026-12-08");
  assert.deepEqual([opening.mode, opening.date, opening.keyTime], ["REPAIR", "2026-12-03", "15:00"]);
  assert.equal(openingOf(fresh(), "2026-12-08"), null);
  // Only 20 trading days back.
  const old = fresh();
  appendLook(old, rec({ date: "2026-11-05", clock: "15:00" }));
  assert.equal(openingOf(old, "2026-12-08"), null);
});

test("the market's mode on a day: today's last judged key look, else the carried opening", () => {
  const store = fresh();
  appendLook(store, rec({ date: "2026-12-04", clock: "15:00", stage: "修复" }));
  assert.deepEqual([marketOn(store, "2026-12-07").mode, marketOn(store, "2026-12-07").carried, marketOn(store, "2026-12-07").date], ["REPAIR", true, "2026-12-04"]);
  appendLook(store, rec({ date: "2026-12-07", clock: "10:00", stage: "退潮" }));
  assert.deepEqual([marketOn(store, "2026-12-07").mode, marketOn(store, "2026-12-07").carried], ["RETREAT", false]);
  assert.equal(marketOn(fresh(), "2026-12-07"), null);
});

test("a closed day's limit-up pool is its complete close look's: the source's count and the stocks kept", () => {
  const members = [{ symbol: "sh600001", name: "甲", streak: 5, industry: "通信" }, { symbol: "sz000002", name: null, streak: 1, industry: "其他" }];
  const snapshot = { limitUp: { count: 3 } }; // the source's own count holds stocks the workbench does not quote
  const close = rec({ clock: "15:00", snapshot, members });
  assert.deepEqual(closePoolOf([rec({ clock: "10:00", snapshot }), rec({ clock: "15:00", complete: false }), close]), { total: 3, stocks: members });
  const not = {
    "no look": [],
    "the close did not get everything": [rec({ clock: "15:00", complete: false, snapshot, members })],
    "another key look's": [rec({ clock: "14:30", snapshot, members })],
    "no stocks kept": [rec({ clock: "15:00", snapshot })],
    "an empty list": [rec({ clock: "15:00", snapshot, members: [] })],
    "no count": [rec({ clock: "15:00", snapshot: null, members })],
    "a pool cut off at one page": [rec({ clock: "15:00", snapshot: { limitUp: { count: 250, truncated: true } }, members })],
    "boards known to be short": [rec({ clock: "15:00", snapshot: { limitUp: { count: 3, streakGaps: 1 } }, members })],
    "a stock without its boards": [rec({ clock: "15:00", snapshot, members: [members[0], { symbol: "sz000002", streak: null }] })],
  };
  for (const [why, records] of Object.entries(not)) assert.equal(closePoolOf(records), null, why);
});

test("attempts of one key time fold into one row; manual looks are each a row; changed marks a new mode", () => {
  const records = [
    rec({ clock: "10:00", stage: "修复" }),
    rec({ clock: "11:30", complete: false }),
    rec({ clock: "11:40", keyTime: "11:30", attempt: 2, stage: "退潮" }),
    rec({ clock: "13:12", trigger: "manual", stage: "修复" }),
  ];
  const items = foldLooks(records, { mode: "REPAIR" });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => [i.keyTime, i.trigger, i.attempts, i.complete, i.changed]), [
    ["10:00", "key", 1, true, false], ["11:30", "key", 2, true, true], [null, "manual", 1, true, false]]);
  assert.equal(items[1].at, records[1].at);
  assert.equal(items[1].doneAt, records[2].at);
  assert.deepEqual([items[1].stage, items[1].mode, items[1].id], ["退潮", "RETREAT", records[1].id]);
  // A key time never completed keeps the last attempt's missing.
  const open = foldLooks([rec({ clock: "14:30", complete: false })], null);
  assert.deepEqual([open[0].complete, open[0].missing, open[0].stage, open[0].changed], [false, ["跌停池"], null, false]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { KEY_LOOKS, RETRY_MS, dueLooks, msToNextKeyLook } from "../look-schedule.mjs";

const bj = (date, clock) => new Date(`${date}T${clock}+08:00`);
const EPOCH = new Date(0);
// The records a test has written, by date.
function book(entries = []) {
  const byDate = new Map();
  for (const [date, keyTime, clock, complete = true, kind = keyTime === "09:25" ? "auction" : "board"] of entries) {
    const list = byDate.get(date) ?? [];
    list.push({ v: 1, date, keyTime, kind, trigger: "key", complete, at: bj(date, clock).toISOString() });
    byDate.set(date, list);
  }
  return (date) => byDate.get(date) ?? [];
}
const due = (date, clock, entries, resumedAt = EPOCH) => dueLooks({ at: bj(date, clock), records: book(entries), resumedAt });
const keys = (list) => list.map((item) => `${item.date} ${item.keyTime} ${item.kind} ${item.attempt}`);
const FRIDAY_DONE = ["2026-12-04", "15:00", "15:05:10"];

test("the key looks are the owner's table", () => {
  assert.deepEqual(KEY_LOOKS.map((k) => [k.keyTime, k.fireAt, k.kind, k.until]), [
    ["09:25", "09:25:30", "auction", "15:00:00"], ["10:00", "10:00:00", "board", "11:30:30"], ["11:30", "11:30:30", "board", "14:30:00"],
    ["14:30", "14:30:00", "board", "15:05:00"], ["15:00", "15:05:00", "board", "17:05:00"]]);
  assert.equal(RETRY_MS, 600_000);
});

test("nothing is due before 9:25:30, from 9:15 to 10:00, or on a weekend with Friday's close done", () => {
  assert.deepEqual(due("2026-12-07", "09:25:29", [FRIDAY_DONE]), []);
  assert.deepEqual(due("2026-12-07", "09:40:00", [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31"]]), []);
  assert.deepEqual(due("2026-12-05", "10:00:00", [FRIDAY_DONE]), []);
});

test("at 9:25:30 the auction look is due, at 10:00 the board look, each once", () => {
  assert.deepEqual(keys(due("2026-12-07", "09:25:30", [FRIDAY_DONE])), ["2026-12-07 09:25 auction 1"]);
  assert.deepEqual(keys(due("2026-12-07", "10:00:05", [FRIDAY_DONE])), ["2026-12-07 09:25 auction 1", "2026-12-07 10:00 board 1"]);
  assert.deepEqual(due("2026-12-07", "10:00:40", [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31"], ["2026-12-07", "10:00", "10:00:05"]]), []);
});

test("the time to the next key look is to the moment, and past the day's last it is to the next day's first", () => {
  const left = (clock) => msToNextKeyLook(bj("2026-12-07", clock)) / 1000;
  assert.equal(left("09:25:10"), 20);
  assert.equal(left("09:25:30"), 34 * 60 + 30, "the one due now is not the next");
  assert.equal(left("11:30:29"), 1);
  assert.equal(left("15:04:59"), 1);
  assert.equal(left("15:05:00"), 18 * 3600 + 20 * 60 + 30);
  assert.equal(msToNextKeyLook(new Date(bj("2026-12-07", "09:25:29").getTime() + 250)), 750);
});

test("after a gap only the latest board look is due: waking at 14:40 takes 14:30", () => {
  assert.deepEqual(keys(due("2026-12-07", "14:40:00", [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31"]])), ["2026-12-07 14:30 board 1"]);
});

test("an incomplete key look is retried every ten minutes inside its window, and not after it", () => {
  const tried = [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31"], ["2026-12-07", "10:00", "10:00:10", false]];
  assert.deepEqual(due("2026-12-07", "10:05:00", tried), []);
  assert.deepEqual(keys(due("2026-12-07", "10:10:10", tried)), ["2026-12-07 10:00 board 2"]);
  assert.deepEqual(keys(due("2026-12-07", "11:31:00", tried)), ["2026-12-07 11:30 board 1"]);
  // A restart lets the next look try again at once.
  assert.deepEqual(keys(due("2026-12-07", "10:05:00", tried, bj("2026-12-07", "10:04:00"))), ["2026-12-07 10:00 board 2"]);
  // An incomplete auction look too, until 15:00.
  const auction = [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31", false], ["2026-12-07", "10:00", "10:00:05"]];
  assert.deepEqual(keys(due("2026-12-07", "10:30:00", auction)), ["2026-12-07 09:25 auction 2"]);
  assert.deepEqual(due("2026-12-07", "15:00:00", [...auction, ["2026-12-07", "14:30", "14:30:05"]]), []);
});

test("the 15:00 look retries until 17:05, then only a first attempt or a restart takes it, until the next trading day's 9:15", () => {
  const tried = [["2026-12-04", "15:00", "15:05:10", false]];
  assert.deepEqual(keys(due("2026-12-04", "17:00:00", tried)), ["2026-12-04 15:00 board 2"]);
  assert.deepEqual(due("2026-12-04", "17:10:00", tried), []);
  assert.deepEqual(due("2026-12-05", "10:00:00", tried), []);
  const restarted = bj("2026-12-05", "10:00:00");
  assert.deepEqual(keys(due("2026-12-05", "10:00:30", tried, restarted)), ["2026-12-04 15:00 board 2"]);
  assert.deepEqual(keys(due("2026-12-07", "09:14:59", tried, restarted)), ["2026-12-04 15:00 board 2"]);
  assert.deepEqual(due("2026-12-07", "09:15:00", tried, restarted), []);
});

test("Friday's close never looked at is caught up on Saturday", () => {
  assert.deepEqual(keys(due("2026-12-05", "11:00:00", [])), ["2026-12-04 15:00 board 1"]);
  assert.deepEqual(keys(due("2026-12-07", "08:00:00", [])), ["2026-12-04 15:00 board 1"]);
});

test("the attempt counts the records already there", () => {
  const tried = [FRIDAY_DONE, ["2026-12-07", "09:25", "09:25:31"], ["2026-12-07", "11:30", "11:30:31", false], ["2026-12-07", "11:30", "11:40:31", false]];
  assert.deepEqual(keys(due("2026-12-07", "11:50:40", tried)), ["2026-12-07 11:30 board 3"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { ignitionCandidates, IGNITION_RULES } from "../line-ignition.mjs";

const c = ([date, lineUp, marketUp, firstBoards = lineUp]) => ({ date, read: lineUp !== null, lineUp, firstBoards, marketUp, marketDown: 0, symbols: [] });

test("quantum: 11-30 is a candidate, 11-27 (one limit-up on a broad day) is not", () => {
  const counts = [["2026-11-25", 0, 60], ["2026-11-26", 0, 70], ["2026-11-27", 1, 413], ["2026-11-30", 4, 221], ["2026-12-01", 1, 64],
    ["2026-12-02", 0, 50], ["2026-12-03", 14, 90], ["2026-12-04", 6, 40], ["2026-12-07", 7, 55]].map(c);
  assert.deepEqual(ignitionCandidates(counts).map((x) => [x.date, x.lineUp, x.why, x.broad]),
    [["2026-11-30", 4, "first", false], ["2026-12-03", 14, "jump", false]]);
});

test("a line that never has three limit-ups a day has no candidate", () => {
  assert.deepEqual(ignitionCandidates([["d1", 1, 50], ["d2", 2, 50], ["d3", 2, 50]].map(c)), []);
});

test("a first day on a broad market day is marked, not dropped; at most three; unread days are skipped", () => {
  const counts = [["d1", 3, 400], ["d2", null, null], ["d3", 1, 50], ["d4", 4, 50], ["d5", 1, 50], ["d6", 5, 50], ["d7", 1, 50], ["d8", 6, 50]].map(c);
  const got = ignitionCandidates(counts);
  assert.deepEqual(got.map((x) => [x.date, x.why, x.broad]), [["d1", "first", true], ["d4", "jump", false], ["d6", "jump", false]]);
});

test("only this round counts: a burst before five quiet days is not offered", () => {
  const counts = [["d1", 8, 50], ["d2", 0, 50], ["d3", 0, 50], ["d4", 0, 50], ["d5", 0, 50], ["d6", 0, 50], ["d7", 3, 50]].map(c);
  assert.deepEqual(ignitionCandidates(counts).map((x) => x.date), ["d7"]);
});

test("empty, all-unread, and unread-only input give no candidates and do not throw", () => {
  assert.deepEqual(ignitionCandidates([]), []);
  assert.deepEqual(ignitionCandidates([["d1", null, null], ["d2", null, null]].map(c)), []);
});

test("a jump is measured against the previous read day, skipping unread days", () => {
  const counts = [["d1", 3, 50], ["d2", null, null], ["d3", 6, 50], ["d4", 7, 50]].map(c);
  // d3: 6 > 2*3? no (equal), so not a jump; d4: 7 > 2*6? no
  assert.deepEqual(ignitionCandidates(counts).map((x) => x.date), ["d1"]);
  const counts2 = [["d1", 3, 50], ["d2", null, null], ["d3", 7, 50]].map(c);
  assert.deepEqual(ignitionCandidates(counts2).map((x) => [x.date, x.why]), [["d1", "first"], ["d3", "jump"]]);
});

test("a missing or non-positive marketUp never marks broad; the median ignores unusable days", () => {
  const counts = [["d1", 3, null], ["d2", 0, 0], ["d3", 3, 50], ["d4", 0, 50], ["d5", 7, 50]].map(c);
  const got = ignitionCandidates(counts);
  assert.deepEqual(got.map((x) => [x.date, x.broad]), [["d1", false], ["d3", false], ["d5", false]]);
});

test("median over an even number of days is the mean of the middle two", () => {
  // marketUp 10,20,30,100 -> median 25; threshold 2x = 50; d4 (100) is broad if lineUp/marketUp<1%: 3/100 = 3% so not broad.
  // use marketUp 1000 on a day with lineUp 3: share 0.3% -> broad
  const counts = [["d1", 3, 10], ["d2", 0, 20], ["d3", 0, 30], ["d4", 4, 1000]].map(c);
  // median of [10,20,30,1000] = 25; d1 10 not broad; d4 1000 >= 50 and 4/1000 < 1% -> broad, jump 4 > 2*0 -> yes
  assert.deepEqual(ignitionCandidates(counts).map((x) => [x.date, x.broad]), [["d1", false], ["d4", true]]);
});

test("rules are frozen with the planned starting values", () => {
  assert.deepEqual({ ...IGNITION_RULES }, { minUp: 3, jump: 2, max: 3, broadTimes: 2, broadShare: 0.01 });
  assert.ok(Object.isFrozen(IGNITION_RULES));
});

import test from "node:test";
import assert from "node:assert/strict";
import { MONITOR_INITIAL, divergenceAlarm, incompleteAlarm, monitorCheck, rollbackAlarm, runMonitor } from "#evaluation/monitors.ts";

const rep = <T>(v: T, n: number): T[] => Array.from({ length: n }, () => v);
const X = [0.01, -0.01, 0.02, -0.02, 0.01, -0.01, 0.0, 0.0, 0.015, -0.015];

test("a monitor arms after the minimum and triggers on a significant loss", () => {
  assert.deepEqual(monitorCheck(rep(-0.01, 19), MONITOR_INITIAL).armed, false);
  const r = monitorCheck([...rep(0, 10), ...rep(-0.01, 10)], MONITOR_INITIAL);
  assert.equal(r.armed, true);
  assert.equal(r.triggered, true);
  assert.equal(monitorCheck([...X, ...X], MONITOR_INITIAL).triggered, false);
});
test("monitorCheck uses only the last window values", () => {
  const long = [...rep(-0.05, 100), ...rep(0.01, 60)];
  assert.equal(monitorCheck(long, MONITOR_INITIAL).triggered, false);
  assert.equal(monitorCheck(long, MONITOR_INITIAL).stat?.n, 60);
});
test("runMonitor skips incomplete days and restarts after a trigger", () => {
  const series = [...rep(-0.01, 20), null, ...rep(-0.01, 19), ...rep(-0.01, 1)];
  const r = runMonitor(series, MONITOR_INITIAL);
  assert.deepEqual(r.triggers, [19, 40]);
  assert.equal(r.armedDays, 2);
});
test("alarms", () => {
  assert.equal(rollbackAlarm([10, 40, 69], 69, { count: 3, windowDays: 60 }), true);
  assert.equal(rollbackAlarm([9, 40, 69], 69, { count: 3, windowDays: 60 }), false);
  assert.equal(incompleteAlarm([...rep(false, 17), true, true, true], { window: 20, maxRatio: 0.1 }), true);
  assert.equal(divergenceAlarm([0.01], [0.01], null), false);
  assert.equal(divergenceAlarm(rep(0.01, 5), rep(0, 5), { window: 5, tolerance: 0.03 }), true);
});
test("exact-threshold inputs follow the strict inequalities", () => {
  // ratio exactly at the limit does not fire; one more does (2/20 === 0.1, 3/30 === 0.1, 3/10 === 0.3 as doubles)
  assert.equal(incompleteAlarm([...rep(false, 18), true, true], { window: 20, maxRatio: 0.1 }), false);
  assert.equal(incompleteAlarm([...rep(false, 27), true, true, true], { window: 30, maxRatio: 0.1 }), false);
  assert.equal(incompleteAlarm([...rep(false, 7), true, true, true], { window: 10, maxRatio: 0.3 }), false);
  assert.equal(incompleteAlarm([...rep(false, 6), true, true, true, true], { window: 10, maxRatio: 0.3 }), true);
  // compounded difference exactly equal to the tolerance does not fire despite rounding in (1 + r) - 1
  assert.equal(divergenceAlarm([0.03], [0], { window: 1, tolerance: 0.03 }), false);
  assert.equal(divergenceAlarm([0], [0.03], { window: 1, tolerance: 0.03 }), false);
  assert.equal(divergenceAlarm([0.0301], [0], { window: 1, tolerance: 0.03 }), true);
  assert.equal(divergenceAlarm([0], [-0.0301], { window: 1, tolerance: 0.03 }), true);
  // window boundary: day d with today - d === windowDays is outside
  assert.equal(rollbackAlarm([9, 40, 69], 69, { count: 3, windowDays: 60 }), false);
  assert.equal(rollbackAlarm([10, 40, 69], 69, { count: 3, windowDays: 60 }), true);
});
test("z threshold is an exact inequality (<=)", () => {
  const diffs = [...rep(-0.01, 10), ...rep(-0.011, 10)];
  const z = monitorCheck(diffs, MONITOR_INITIAL).stat!.z;
  assert.equal(monitorCheck(diffs, { ...MONITOR_INITIAL, z: -z }).triggered, true);
  assert.equal(monitorCheck(diffs, { ...MONITOR_INITIAL, z: -z * (1 + 1e-14) }).triggered, false);
});
test("divergence rejects mismatched series and uses only the window", () => {
  assert.throws(() => divergenceAlarm([0.01], [0.01, 0.02], { window: 1, tolerance: 0.01 }));
  assert.equal(divergenceAlarm([...rep(0.5, 3), ...rep(0.001, 5)], [...rep(0, 3), ...rep(0.001, 5)], { window: 5, tolerance: 0.01 }), false);
});
test("monitors fail loud on non-finite diffs", () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => monitorCheck([...rep(0.01, 25), bad], MONITOR_INITIAL), RangeError);
    assert.throws(() => monitorCheck([bad, ...rep(0.01, 5)], MONITOR_INITIAL), RangeError);
    assert.throws(() => runMonitor([0.01, null, bad], MONITOR_INITIAL), RangeError);
  }
  assert.doesNotThrow(() => runMonitor([0.01, null, 0.02], MONITOR_INITIAL));
});
test("rollbackAlarm ignores future days and counts each day once", () => {
  assert.equal(rollbackAlarm([69, 69, 69], 69, { count: 3, windowDays: 60 }), false);
  assert.equal(rollbackAlarm([60, 65, 70, 80], 69, { count: 3, windowDays: 60 }), false);
  assert.equal(rollbackAlarm([60, 65, 69, 69, 70], 69, { count: 3, windowDays: 60 }), true);
});

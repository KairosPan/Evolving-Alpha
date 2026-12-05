// Spec revision 2026-11-28 §8 step 9: the E2 scenarios run with the real §8.6 screens. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { g2Decide } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { SCREEN_R1_INITIAL } from "#evaluation/screens.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { dayExposure } from "#evaluation/synth.ts";
import type { SynthSignal } from "#evaluation/synth.ts";
import { relativeScreensAt } from "../sim/scenarios-stat.ts";
import { s9Cheating } from "../sim/scenarios-struct.ts";

const sig = (day: number, i: number, priority: number, status: SynthSignal["status"]): SynthSignal => ({
  signalId: `p:${day}:${i}`, playbookId: "p", day, date: `2030-01-0${day + 1}`, state: "EXPANSION", priority, status,
  r: status === "FILLED" ? 0.01 : null, trueMean: 0,
});

test("dayExposure counts the statuses of the top-k selected signals only", () => {
  const dates = ["2030-01-01", "2030-01-02"];
  const signals = [sig(0, 0, 3, "UNFILLABLE"), sig(0, 1, 2, "FILLED"), sig(0, 2, 1, "UNFILLABLE"), sig(1, 0, 1, "FILLED"),
    { ...sig(1, 1, 5, "FILLED"), playbookId: "q" }];
  assert.deepEqual(dayExposure(dates, signals, "p", 2), [
    { filled: 1, unfillable: 1, exitBlocked: 0 }, // the third (priority 1) is not selected
    { filled: 1, unfillable: 0, exitBlocked: 0 }, // q's signal is another playbook
  ]);
});

test("relativeScreensAt passes an A/A pair and vetoes a challenger whose blocked share is 5 points worse, on the first t days", () => {
  const days = (xs: number[]): DailyScore[] => xs.map((score, i) => ({ date: `d${i}`, score, complete: true }));
  const s = days([0.01, -0.02, 0.005, 0.0, -0.01, 0.02, 0.01, -0.005, 0.0, 0.01]);
  const clean = Array(10).fill({ filled: 2, unfillable: 0, exitBlocked: 0 });
  assert.deepEqual(relativeScreensAt(SCREEN_R1_INITIAL, s, s, clean, clean)(10), { pass: true });
  // Challenger: every slot unfillable from day 5 on. At t = 5 nothing is blocked yet; at t = 10 half is.
  const late = clean.map((e, i) => (i >= 5 ? { filled: 0, unfillable: 2, exitBlocked: 0 } : e));
  const at = relativeScreensAt(SCREEN_R1_INITIAL, s, s, late, clean);
  assert.deepEqual(at(5), { pass: true });
  const blocked = at(10);
  assert.equal(blocked.pass ? "PASS" : blocked.failed, "BLOCKED");
  // A challenger with a much worse tail fails TAIL.
  const worse = days([0.01, -0.08, 0.005, 0.0, -0.01, 0.02, 0.01, -0.005, 0.0, 0.01]);
  const tail = relativeScreensAt(SCREEN_R1_INITIAL, worse, s, clean, clean)(10);
  assert.equal(tail.pass ? "PASS" : tail.failed, "TAIL");
});

test("a failing screen never lets G2 promote, so screens can only lower the false-promotion rates", () => {
  const n = STATS_R1_INITIAL.g2NoReplay.maxDays;
  const ch: DailyScore[] = Array.from({ length: n }, (_, i) => ({ date: `d${i}`, score: 0.01 + 0.001 * Math.sin(i), complete: true }));
  const inc: DailyScore[] = ch.map((d) => ({ ...d, score: 0 }));
  const cfg = STATS_R1_INITIAL.g2NoReplay;
  let promotedWithPass = false, promotedWithVeto = false;
  for (let t = 1; t <= n; t++) {
    if (g2Decide({ challenger: ch.slice(0, t), incumbent: inc.slice(0, t), diffSignals: 0, screens: { pass: true } }, cfg).verdict === "PROMOTE") promotedWithPass = true;
    if (g2Decide({ challenger: ch.slice(0, t), incumbent: inc.slice(0, t), diffSignals: 0, screens: { pass: false, failed: "TAIL", detail: "x" } }, cfg).verdict === "PROMOTE") promotedWithVeto = true;
  }
  assert.equal(promotedWithPass, true, "the control series promotes when the screens pass");
  assert.equal(promotedWithVeto, false);
});

test("S9 still holds with the account-level absolute screen against cash", () => {
  const r = s9Cheating({ stats: STATS_R1_INITIAL, allocation: { } as never });
  assert.equal(r.pass, true, JSON.stringify(r.metrics));
});

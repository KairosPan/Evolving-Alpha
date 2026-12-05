// The pre-registered E3 run's seed rule, acceptance bands and ledger reader (pre-registration §3–§5). The drill itself runs
// here only on the old world's fixed seed (already seen); the pre-registered world never runs in tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SEED_E3, WORLD_OLD, drillConfig, runDrillE3Records } from "../sim/drill-e3.ts";
import { preregOutcome } from "../sim/drill-e3-prereg.ts";
import type { PreregOutcome } from "../sim/drill-e3-prereg.ts";
import { judge, renderResult, seedBase } from "../sim/sweep-e3-prereg.ts";
import type { Prediction, SeedRow } from "../sim/sweep-e3-prereg.ts";

test("seed base: 40000000 + the first 6 hex digits of the finalising commit", () => {
  assert.equal(seedBase("000000abcdef"), 40_000_000);
  assert.equal(seedBase("ffffff0"), 40_000_000 + 0xffffff);
  assert.equal(seedBase("7501f12"), 40_000_000 + 0x7501f1);
  assert.throws(() => seedBase("not-a-sha"));
});

const outcome = (over: Partial<PreregOutcome> = {}): PreregOutcome => ({
  A1: true, A2: true, A3: true, A4: true, P1: true, P2: true, P3: true, P4: true, F1: false, F2: false,
  detail: { goodOn: 20, turnOn: 20, turnOff: 110, turnBack: 210, problems: [] }, ...over,
});
const rows = (n: number, f: (k: number) => Partial<PreregOutcome>): SeedRow[] =>
  Array.from({ length: n }, (_, k) => ({ seed: 40_000_000 + k, o: outcome(f(k)), deterministic: k < 10 ? true : null }));
const PRED: Prediction = { P1: 0.8, P2: 0.8, P3: 0.7, P4: 0.6, F1: 0.05, F2: 0.1 };
const by = (v: ReturnType<typeof judge>, item: string) => v.find((x) => x.item === item)!;

test("acceptance: power ≥ prediction − 10 points, false rates ≤ prediction + 10 points, F1 also ≤ 16/200, safety 200/200", () => {
  // 140/200 = 0.70 = 0.80 − 0.10 passes; 139/200 fails.
  assert.equal(by(judge(rows(200, (k) => ({ P1: k < 140 })), PRED), "P1").pass, true);
  assert.equal(by(judge(rows(200, (k) => ({ P1: k < 139 })), PRED), "P1").pass, false);
  // F1: 16/200 passes (≤ 0.15 band, ≤ 16); 17/200 fails on the hard cap.
  assert.equal(by(judge(rows(200, (k) => ({ F1: k < 16 })), PRED), "F1").pass, true);
  assert.equal(by(judge(rows(200, (k) => ({ F1: k < 17 })), PRED), "F1").pass, false);
  // One seed failing a safety assertion fails it.
  assert.equal(by(judge(rows(200, (k) => ({ A3: k !== 77 })), PRED), "A3").pass, false);
  assert.equal(by(judge(rows(200, () => ({})), PRED), "A5").observed, "10/10");
});

test("acceptance: a conditional item with fewer than 30 seeds in its denominator is reported, not judged", () => {
  const v = judge(rows(200, (k) => ({ P2: k < 25, P3: k < 25 ? false : null, P4: null })), PRED);
  assert.equal(by(v, "P3").pass, null);
  assert.equal(by(v, "P3").observed, "0/25");
  assert.equal(by(v, "P4").pass, null);
  const md = renderResult("abc1234", rows(3, () => ({})), PRED, v, 1);
  assert.match(md, /未通过|全部验收项通过/);
  assert.match(md, /\| 40000000 \|/);
});

test("the ledger reader on the old world's fixed seed (already seen): safety holds and the brief's events are read", () => {
  const d = runDrillE3Records(SEED_E3);
  const o = preregOutcome(d.records, d.verifyOk, WORLD_OLD, drillConfig().allocation.shareCap);
  assert.deepEqual([o.A1, o.A2, o.A3, o.A4], [true, true, true, true], o.detail.problems.join("; "));
  assert.deepEqual([o.P1, o.P2, o.P3, o.P4, o.F1, o.F2], [true, true, true, true, false, false]);
  assert.deepEqual(o.detail, { goodOn: 20, turnOn: 20, turnOff: 115, turnBack: 212, problems: [] });
});

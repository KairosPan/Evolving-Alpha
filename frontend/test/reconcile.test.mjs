import test from "node:test";
import assert from "node:assert/strict";
import { loadEngine } from "../evolution-engine.mjs";
import { modeAt, reconcileDay, summarize } from "../reconcile.mjs";

const D = "2026-12-08";
const at = (hhmm) => new Date(`${D}T${hhmm}:00+08:00`).toISOString();
const A = "S01", B = "R05", C = "R06";
const SHARES = { [A]: { REPAIR: 0.22, EXPANSION: 0.25 }, [B]: { REPAIR: 0.12, EXPANSION: 0.18 }, [C]: { REPAIR: 0.15, IGNITION: 0.11 } };
const shares = (playbookId, mode) => (mode === null ? 0 : SHARES[playbookId]?.[mode] ?? 0);
const open = (signalId, playbookId, code, priority = 1) => ({ signalId, playbookId, code, priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1000 } });
const passive = (signalId, playbookId, code, priority = 1) => ({ signalId, playbookId, code, priority, entry: { mode: "PASSIVE_LIMIT", limitCents: 1000 } });
const filled = (r) => ({ status: "FILLED", r });
const close6 = (a, b) => Math.abs(a - b) < 1e-12;

// A day of the engine's own making: each playbook's top-k as playbookDayScore picks it.
async function day(signals, outcomes, k = 2) {
  const engine = await loadEngine();
  const days = new Map();
  for (const playbookId of new Set(signals.map((s) => s.playbookId))) {
    const own = signals.filter((s) => s.playbookId === playbookId);
    const result = engine.playbookDayScore(own, outcomes, k);
    days.set(playbookId, { status: result.status, score: result.score, selected: result.selected });
  }
  return { engine, days };
}

test("the row in force at a moment: the last correction at or before it, else the plan's own mode", () => {
  const corrections = [{ at: at("10:12"), to: "EXPANSION" }, { at: at("10:40"), to: null }, { at: at("13:05"), to: "REPAIR" }];
  assert.equal(modeAt([], "REPAIR", Date.parse(at("09:30"))), "REPAIR");
  assert.equal(modeAt(corrections, "REPAIR", Date.parse(at("10:11"))), "REPAIR");
  assert.equal(modeAt(corrections, "REPAIR", Date.parse(at("10:12"))), "EXPANSION");
  assert.equal(modeAt(corrections, "REPAIR", Date.parse(at("11:00"))), null, "a plan given up is no row");
  assert.equal(modeAt(corrections, "REPAIR", Date.parse(at("14:00"))), "REPAIR");
});

test("with the mode unchanged all day, the plan's number is the engine's own day score, and both sides agree", async () => {
  const signals = [open("a1", A, "sh600001", 3), open("a2", A, "sh600002", 2), open("a3", A, "sh600003", 1), open("b1", B, "sh600004"), passive("c1", C, "sh600005"), passive("c2", C, "sh600006")];
  const outcomes = new Map([["a1", filled(0.031)], ["a2", filled(-0.018)], ["a3", filled(0.2)], ["b1", { status: "UNFILLABLE", r: null }], ["c1", filled(0.044)], ["c2", { status: "UNFILLABLE", r: null }]]);
  const { engine, days } = await day(signals, outcomes);
  const result = reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections: [], touches: new Map() });
  const arm = engine.armDayScore([...days].map(([playbookId, d]) => ({ playbookId, share: shares(playbookId, "REPAIR"), day: d })));
  assert.equal(result.status, "done");
  assert.ok(close6(result.plan, arm.score), `${result.plan} vs ${arm.score}`);
  assert.ok(close6(result.corrected, result.plan));
  assert.equal(result.uncertain, 0);
  assert.equal(result.signals.find((s) => s.signalId === "a3").picked, false, "third by priority: outside the top two");
});

test("the same holds on many made-up days, in every mode", async () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let n = 0; n < 40; n += 1) {
    const signals = [], outcomes = new Map();
    for (const playbookId of [A, B, C]) {
      for (let i = 0; i < Math.floor(rand() * 4); i += 1) {
        const id = `${playbookId}-${n}-${i}`;
        signals.push((rand() < 0.5 ? open : passive)(id, playbookId, `sh6${String(n * 10 + i).padStart(5, "0")}`, Math.floor(rand() * 5)));
        outcomes.set(id, rand() < 0.7 ? filled(Math.round((rand() - 0.45) * 1e4) / 1e5) : { status: "UNFILLABLE", r: null });
      }
    }
    const { engine, days } = await day(signals, outcomes, 2);
    for (const base of ["REPAIR", "EXPANSION", "IGNITION", "RETREAT"]) {
      const result = reconcileDay({ date: D, base, k: 2, shares, signals, days, outcomes, corrections: [], touches: new Map() });
      const arm = engine.armDayScore([...days].map(([playbookId, d]) => ({ playbookId, share: shares(playbookId, base), day: d })));
      assert.ok(close6(result.plan, arm.score ?? 0) && close6(result.corrected, result.plan), `day ${n} ${base}: ${result.plan} vs ${arm.score}`);
    }
  }
});

test("an opening buy counts under the row in force at 9:30; a switch before the open changes it, one after does not", async () => {
  const signals = [open("a1", A, "sh600001"), open("b1", B, "sh600004")];
  const outcomes = new Map([["a1", filled(0.02)], ["b1", filled(0.04)]]);
  const { days } = await day(signals, outcomes);
  const run = (corrections) => reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections, touches: new Map() });
  // Plan: (0.22×0.02 + 0.12×0.04)/2.
  const plan = (0.22 * 0.02 + 0.12 * 0.04) / 2;
  const before = run([{ at: at("09:20"), to: "EXPANSION" }]);
  assert.ok(close6(before.plan, plan));
  assert.ok(close6(before.corrected, (0.25 * 0.02 + 0.18 * 0.04) / 2));
  assert.ok(close6(run([{ at: at("09:31"), to: "EXPANSION" }]).corrected, plan), "after the open the opening buys were done");
  assert.equal(run([{ at: at("09:25"), to: null }]).corrected, 0, "given up before the open: nothing bought");
});

test("a resting order counts under the row in force when the workbench saw it touched; when that is not known it is uncertain and counts 0 on both sides", async () => {
  const signals = [passive("c1", C, "sh600005"), open("a1", A, "sh600001")];
  const outcomes = new Map([["c1", filled(0.05)], ["a1", filled(0.01)]]);
  const { days } = await day(signals, outcomes);
  const corrections = [{ at: at("10:00"), to: "IGNITION" }];
  const run = (touches) => reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections, touches: new Map(touches) });
  // Seen untouched at 10:30, touched by 10:31: IGNITION was in force the whole time.
  const seen = run([["c1", { from: at("10:30"), to: at("10:31") }]]);
  assert.equal(seen.uncertain, 0);
  assert.ok(close6(seen.corrected, (0.11 * 0.05 + 0.22 * 0.01) / 2));
  assert.ok(close6(seen.plan, (0.15 * 0.05 + 0.22 * 0.01) / 2));
  // Touched somewhere between 9:45 and 10:15: the row changed in between.
  const spanning = run([["c1", { from: at("09:45"), to: at("10:15") }]]);
  assert.equal(spanning.uncertain, 1);
  assert.ok(close6(spanning.plan, (0.22 * 0.01) / 2), "the uncertain one counts 0 on the plan's side too");
  assert.ok(close6(spanning.corrected, (0.22 * 0.01) / 2));
  // Not seen at all: anywhere in the session, and the row changed in it.
  assert.equal(run([]).uncertain, 1);
  // Without corrections nothing is uncertain, seen or not.
  assert.equal(reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections: [], touches: new Map() }).uncertain, 0);
  // A resting order that was not filled counts 0 whatever the row: nothing to be uncertain about.
  const unfilled = new Map([...outcomes, ["c1", { status: "UNFILLABLE", r: null }]]);
  assert.equal(reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes: unfilled, corrections, touches: new Map() }).uncertain, 0);
});

test("a day waits for every playbook with signals to be scored; an incomplete day says so", async () => {
  const signals = [open("a1", A, "sh600001"), open("b1", B, "sh600004")];
  const outcomes = new Map([["a1", filled(0.02)]]);
  const { days } = await day(signals.slice(0, 1), outcomes);
  const waiting = reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections: [], touches: new Map() });
  assert.deepEqual([waiting.status, waiting.plan, waiting.corrected], ["pending", null, null]);
  days.set(B, { status: "INCOMPLETE", score: null, selected: ["b1"] });
  const incomplete = reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals, days, outcomes, corrections: [], touches: new Map() });
  assert.deepEqual([incomplete.status, incomplete.plan], ["incomplete", null]);
  // A day without signals is done at once, at 0.
  assert.deepEqual(reconcileDay({ date: D, base: "REPAIR", k: 2, shares, signals: [], days: new Map(), outcomes: new Map(), corrections: [], touches: new Map() }),
    { date: D, status: "done", plan: 0, corrected: 0, uncertain: 0, signals: [] });
});

test("the thirty days: how many were corrected, how many came out better, only counting days that are done", () => {
  const days = [
    { date: "2026-12-01", status: "done", plan: 0.002, corrected: 0.004 },
    { date: "2026-12-02", status: "done", plan: 0.002, corrected: -0.001 },
    { date: "2026-12-03", status: "done", plan: 0.001, corrected: 0.001 },
    { date: "2026-12-04", status: "pending", plan: null, corrected: null },
    { date: "2026-12-07", status: "incomplete", plan: null, corrected: null },
  ];
  assert.deepEqual(summarize(days), { corrected: 3, better: 1, same: 1, worse: 1, waiting: 1, incomplete: 1 });
});

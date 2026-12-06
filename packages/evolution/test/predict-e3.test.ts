// The E3 predictor (packages/evolution/sim/predict-e3.ts): determinism, well-formed proportions, and agreement with the real
// drill on one seed of the old world. Never runs the pre-registered world (its drill may run once, under §7 of the
// pre-registration). All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WORLD_OLD, drillConfig, runDrillE3Records } from "../sim/drill-e3.ts";
import { preregOutcome } from "../sim/drill-e3-prereg.ts";
import { SIMPLIFICATIONS, predictE3, predictRep } from "../sim/predict-e3.ts";
import type { E3TraceEvent } from "../sim/predict-e3.ts";

const BASE = 70_000_000, REPS = 6;

test("predictE3 is deterministic: same world, reps and seed base give the same prediction", () => {
  assert.deepEqual(predictE3(WORLD_OLD, REPS, BASE), predictE3(WORLD_OLD, REPS, BASE));
});

test("predictE3 returns proportions in [0, 1] with the §5 conditional denominators", () => {
  const p = predictE3(WORLD_OLD, REPS, BASE);
  assert.equal(p.reps, REPS);
  for (const k of ["P1", "P2", "P3", "P4", "F1", "F2"] as const) {
    const x = p[k];
    if (x !== null) assert.ok(x >= 0 && x <= 1, `${k} = ${x}`);
  }
  const reps = Array.from({ length: REPS }, (_, i) => predictRep(WORLD_OLD, BASE + i));
  assert.equal(p.denominators.P3, reps.filter((r) => r.P2).length, "P3 is conditional on P2");
  assert.equal(p.denominators.P4, reps.filter((r) => r.P3 === true).length, "P4 is conditional on P3");
  assert.equal(p.denominators.F2, reps.filter((r) => r.detail.goodOn !== null).length, "F2 is conditional on good activated");
  assert.equal(p.P3 === null, p.denominators.P3 === 0);
  assert.deepEqual(p.simplifications, [...SIMPLIFICATIONS]);
  assert.ok(p.simplifications.length > 0);
  assert.throws(() => predictE3(WORLD_OLD, 0, BASE), RangeError);
});

test("a rep reads its events consistently: conditional items are null exactly when their condition fails", () => {
  for (let i = 0; i < REPS; i++) {
    const r = predictRep(WORLD_OLD, BASE + i);
    assert.equal(r.P1, r.detail.goodOn !== null && r.detail.goodOn <= 67);
    assert.equal(r.P2, r.detail.turnOn !== null && r.detail.turnOn < WORLD_OLD.reversalDay - WORLD_OLD.history);
    assert.equal(r.P3 === null, !r.P2);
    assert.equal(r.P4 === null, r.P3 !== true);
    assert.equal(r.F2 === null, r.detail.goodOn === null);
    if (r.P3 === true) assert.ok(r.detail.turnOff! >= 100 && r.detail.turnOff! <= 140);
    if (r.P4 === true) assert.ok(r.detail.turnBack! >= 200 && r.detail.turnBack! <= 260 && r.detail.turnBack! > r.detail.turnOff!);
  }
});

test("on the old world the predictor reproduces the drill's ledger outcome of a seed, every event day included", () => {
  const seed = BASE;
  const d = runDrillE3Records(seed, { world: WORLD_OLD });
  const o = preregOutcome(d.records, d.verifyOk, WORLD_OLD, drillConfig({ world: WORLD_OLD }).allocation.shareCap);
  const trace: E3TraceEvent[] = [];
  const p = predictRep(WORLD_OLD, seed, (e) => trace.push(e));
  for (const k of ["P1", "P2", "P3", "P4", "F1", "F2"] as const) assert.equal(p[k], o[k], k);
  assert.deepEqual(p.detail, { goodOn: o.detail.goodOn, turnOn: o.detail.turnOn, turnOff: o.detail.turnOff, turnBack: o.detail.turnBack });
  // One frozen table per runner day, each the same as the drill's applied table.
  const tables = d.records.flatMap((r) => (r.type === "AllocationFrozen" ? [r.payload] : []));
  const mine = trace.filter((e) => e.kind === "table");
  assert.equal(mine.length, tables.length);
  mine.forEach((t, i) => assert.deepEqual(t.applied, tables[i]!.applied, `table ${i}`));
  // The same gate verdicts (G0, G1 with trial index, terminal G2 and observation verdicts).
  const scopeOf = new Map(d.records.flatMap((r) => (r.type === "ProposalSubmitted" ? [[r.payload.proposal.proposalId, r.payload.proposal.scope] as const] : [])));
  const drill = d.records.flatMap((r) => (r.type === "GateVerdict" && r.payload.outcome !== "CONTINUE"
    ? [`${r.payload.date}|${scopeOf.get(r.payload.proposalId)}|${r.payload.gate}|${r.payload.outcome}|${r.payload.trialIndex}`] : []));
  const dates = new Map(d.records.flatMap((r) => (r.type === "SegmentStarted" ? [[r.payload.date, r.payload.date] as const] : [])));
  const fwdDate = [...dates.keys()].sort();
  const ours = trace.flatMap((e) => (e.kind === "gate" ? [`${fwdDate[e.day + 1]}|playbook:${e.playbookId}|${e.gate}|${e.outcome}|${e.trialIndex}`] : []));
  assert.deepEqual([...ours].sort(), [...drill].sort());
});

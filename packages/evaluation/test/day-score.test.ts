import { test } from "node:test";
import assert from "node:assert/strict";
import type { Outcome, OutcomeStatus, Signal } from "#ledger/types.ts";
import { armDayScore, playbookDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";

// Synthetic fixtures.
function s(code: string, priority: number): Signal {
  return {
    signalId: `id-${code}`, playbookId: "pb", playbookHash: "h", code, signalDate: "2024-01-02", decisionDate: "2024-01-03",
    priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 3, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "snap", env: "replay",
  } as Signal;
}
function outcomes(spec: Record<string, [OutcomeStatus, number | null]>): Map<string, Outcome> {
  const m = new Map<string, Outcome>();
  for (const [code, [status, r]] of Object.entries(spec)) {
    m.set(`id-${code}`, {
      signalId: `id-${code}`, rulerHash: "r", profile: "base", status, fillModel: null, entry: null, exit: null,
      blockedDays: 0, corporateActionFactor: 1, r, b: null, a: null, tags: [], touchedDates: null,
    });
  }
  return m;
}

test("top-k by priority; unfillable keeps its slot and scores zero", () => {
  const sigs = [s("a", 5), s("b", 3), s("c", 1)];
  const res = playbookDayScore(sigs, outcomes({ a: ["FILLED", 0.04], b: ["UNFILLABLE", null], c: ["FILLED", 0.5] }), 2);
  assert.deepEqual(res, { status: "SCORED", score: 0.02, selected: ["id-a", "id-b"] });
});
test("priority ties break by code", () => {
  assert.deepEqual(playbookDayScore([s("b", 1), s("a", 1)], outcomes({ a: ["FILLED", 0], b: ["FILLED", 0] }), 1).selected, ["id-a"]);
});
test("an empty slot scores zero", () => {
  assert.equal(playbookDayScore([s("a", 1)], outcomes({ a: ["FILLED", 0.03] }), 2).score, 0.015);
});
test("missing among selected is incomplete; open is pending; unselected missing is ignored", () => {
  assert.equal(playbookDayScore([s("a", 2), s("b", 1)], outcomes({ a: ["MISSING", null], b: ["FILLED", 0] }), 1).status, "INCOMPLETE");
  assert.equal(playbookDayScore([s("a", 2)], outcomes({ a: ["OPEN", null] }), 2).status, "PENDING");
  assert.equal(playbookDayScore([s("a", 2), s("b", 1)], outcomes({ a: ["FILLED", 0.01], b: ["MISSING", null] }), 1).status, "SCORED");
});
test("no signals is a scored zero day", () => {
  assert.deepEqual(playbookDayScore([], new Map(), 2), { status: "SCORED", score: 0, selected: [] });
});
test("pending outranks incomplete; exit-blocked and absent outcomes are pending", () => {
  assert.equal(playbookDayScore([s("a", 2), s("b", 1)], outcomes({ a: ["MISSING", null], b: ["OPEN", null] }), 2).status, "PENDING");
  assert.equal(playbookDayScore([s("a", 1)], outcomes({ a: ["EXIT_BLOCKED", null] }), 1).status, "PENDING");
  assert.equal(playbookDayScore([s("a", 1)], new Map(), 1).status, "PENDING");
});
test("arm score weights playbook scores by share", () => {
  const day = (score: number): PlaybookDayResult => ({ status: "SCORED", score, selected: [] });
  const res = armDayScore([{ playbookId: "p1", share: 0.5, day: day(0.02) }, { playbookId: "p2", share: 0.3, day: day(-0.01) },
    { playbookId: "p3", share: 0, day: { status: "PENDING", score: null, selected: [] } }]);
  assert.equal(res.status, "SCORED");
  assert.ok(Math.abs((res.score ?? 0) - 0.007) < 1e-15);
  assert.throws(() => armDayScore([{ playbookId: "p1", share: 0.7, day: day(0) }, { playbookId: "p2", share: 0.5, day: day(0) }]));
});
test("arm status: pending beats incomplete beats scored", () => {
  const d = (status: PlaybookDayResult["status"]): PlaybookDayResult => ({ status, score: status === "SCORED" ? 0 : null, selected: [] });
  assert.deepEqual(armDayScore([{ playbookId: "a", share: 0.5, day: d("INCOMPLETE") }, { playbookId: "b", share: 0.5, day: d("PENDING") }]), { status: "PENDING", score: null });
  assert.deepEqual(armDayScore([{ playbookId: "a", share: 0.5, day: d("INCOMPLETE") }, { playbookId: "b", share: 0.5, day: d("SCORED") }]), { status: "INCOMPLETE", score: null });
});

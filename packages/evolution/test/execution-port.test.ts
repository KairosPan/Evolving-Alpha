import { test } from "node:test";
import assert from "node:assert/strict";
import type { AllocationFrozen, Signal } from "#ledger/types.ts";
import { MissingPlaybookHashError, SHADOW_EXECUTION, buildInstruction, instructionHash } from "#evolution/execution-port.ts";

// All data here is synthetic.
const state = (shares: Record<string, Record<string, number>>) => ({ on: {}, shares }) as AllocationFrozen["applied"];
const frozen: AllocationFrozen = {
  effectiveDate: "2026-12-02", versionId: "v1", mode: "ADAPTIVE", adaptive: state({}), static: state({}),
  applied: state({ p: { REPAIR: 0.1 }, q: { REPAIR: 0 } }), configHash: "c", basis: { segment: "2026-12-01", head: "h" },
};
const sig = (playbookId: string, code: string, priority: number): Signal => ({
  signalId: `${playbookId}-${code}`, playbookId, playbookHash: `h${playbookId}`, code, signalDate: "2026-12-01", decisionDate: "2026-12-02", priority,
  entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  state: { state: "REPAIR", ruleVersion: "r" }, snapshotId: "s", env: "shadow",
});
const signals = [sig("p", "000003", 1), sig("p", "000001", 5), sig("p", "000002", 5), sig("q", "000009", 9)];
const HASHES = new Map([["p", "hp"], ["q", "hq"]]);
const instr = () => buildInstruction(frozen, signals, 2, "REPAIR", HASHES);

test("the shadow port executes nothing and reports nothing", () => {
  const r = SHADOW_EXECUTION.submitDailyBudget(instr());
  assert.equal(r.port, "SHADOW");
  assert.equal(r.receipt, `shadow:${instructionHash(instr())}`);
  assert.deepEqual(SHADOW_EXECUTION.submitDailyBudget(instr()), r);
  assert.equal(SHADOW_EXECUTION.accountReturns("2026-12-01", "2026-12-31"), null);
  assert.equal(SHADOW_EXECUTION.riskGate(), null);
  assert.equal(SHADOW_EXECUTION.violations("2026-12-02"), 0);
});

test("instruction lists only positive shares and top-K entries with slot shares", () => {
  const i = instr();
  assert.deepEqual(i.lines, [{ playbookId: "p", playbookHash: "hp", state: "REPAIR", share: 0.1 }]);
  assert.deepEqual(i.entries.map((e) => [e.code, e.slotShare]), [["000001", 0.05], ["000002", 0.05]]);
  assert.equal(i.effectiveDate, "2026-12-02");
  assert.notEqual(instructionHash(i), instructionHash({ ...i, versionId: "v2" }));
});

test("a playbook with zero share in the signal-date state proposes no entries", () => {
  assert.deepEqual(buildInstruction(frozen, signals, 2, "CLIMAX", HASHES).entries, []);
});

test("the port interface offers no high-water-mark reset", () => {
  assert.deepEqual(Object.keys(SHADOW_EXECUTION).sort(), ["accountReturns", "kind", "riskGate", "submitDailyBudget", "violations"]);
});

test("a positive share without a playbook hash fails closed", () => {
  assert.throws(() => buildInstruction(frozen, signals, 2, "REPAIR", new Map()), MissingPlaybookHashError);
});

test("the instruction hash does not depend on whether a signal fired today", () => {
  assert.deepEqual(buildInstruction(frozen, [], 2, "REPAIR", HASHES).lines, instr().lines);
  const a = buildInstruction(frozen, [], 2, "REPAIR", HASHES), b = buildInstruction(frozen, [sig("p", "000001", 1)], 2, "REPAIR", HASHES);
  assert.deepEqual(a.lines, b.lines);
});

test("k must be a positive integer", () => {
  for (const k of [0, -1, 1.5, NaN]) assert.throws(() => buildInstruction(frozen, signals, k, "REPAIR", HASHES), /positive integer/);
});

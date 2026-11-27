// E5 Task 10: the drift report of an agent rerun (design §14). The CLI side (recording tree, ledger untouched, verify) is
// tested in cli-e5.test.ts through the real process.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAction, AgentReviewed } from "#ledger/types.ts";
import { driftReport } from "#evolution/weekly-report.ts";

const H = "a".repeat(64);
const original = (n: number, action: (i: number) => AgentAction = () => "CONFIRM", over: Partial<AgentReviewed> = {}): AgentReviewed[] =>
  Array.from({ length: n }, (_, i) => ({
    signalId: `s${i}`, decisionId: `d${i}`, action: action(i), reason: "r", agentConfigHash: H, role: "INCUMBENT", proposalId: null,
    snapshotHash: `snap-${i % 2}`, runId: "run", requestedModel: "m", responseModel: null, ...over,
  }));

test("10 signals, 3 changed: changedShare 0.3", () => {
  const orig = original(10);
  const rerun = orig.map((o, i) => ({ signalId: o.signalId, action: (i < 3 ? "VETO" : "CONFIRM") as AgentAction }));
  assert.deepEqual(driftReport(orig, rerun), { agentConfigHash: H, snapshots: 2, signals: 10, changed: 3, changedShare: 0.3 });
});

test("identical reruns drift 0; every signal flipped drifts 1; both directions count", () => {
  const orig = original(4, (i) => (i % 2 === 0 ? "CONFIRM" : "VETO"));
  assert.equal(driftReport(orig, orig.map((o) => ({ signalId: o.signalId, action: o.action }))).changedShare, 0);
  const flipped = orig.map((o) => ({ signalId: o.signalId, action: (o.action === "CONFIRM" ? "VETO" : "CONFIRM") as AgentAction }));
  assert.deepEqual(driftReport(orig, flipped), { agentConfigHash: H, snapshots: 2, signals: 4, changed: 4, changedShare: 1 });
});

test("only compared pairs count: a signal the rerun did not review, or one it invented, is not a change", () => {
  const orig = original(4);
  const rerun = [{ signalId: "s0", action: "VETO" as AgentAction }, { signalId: "s1", action: "CONFIRM" as AgentAction }, { signalId: "extra", action: "VETO" as AgentAction }];
  assert.deepEqual(driftReport(orig, rerun), { agentConfigHash: H, snapshots: 2, signals: 2, changed: 1, changedShare: 0.5 });
  assert.deepEqual(driftReport(orig, []), { agentConfigHash: H, snapshots: 0, signals: 0, changed: 0, changedShare: 0 });
});

test("a drift report needs one configuration's reviews, each signal once", () => {
  assert.throws(() => driftReport([], []), /no original reviews/);
  const mixed = [...original(1), ...original(1, () => "CONFIRM", { signalId: "t", agentConfigHash: "b".repeat(64) })];
  assert.throws(() => driftReport(mixed, []), /originals of/);
  assert.throws(() => driftReport([...original(1), ...original(1)], []), /originals twice/);
  assert.throws(() => driftReport(original(1), [{ signalId: "s0", action: "VETO" }, { signalId: "s0", action: "VETO" }]), /rerun twice/);
});

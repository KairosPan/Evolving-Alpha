import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import type { MarketState } from "#ledger/types.ts";
import { cashArm, literalArm, referenceArmRegistration } from "#replay/arms.ts";
import { registrySources, toSignalSource } from "#replay/playbook-source.ts";

// Synthetic playbooks only.
const defD = (id: string, allowedStates: MarketState[], dataTier: PlaybookDef["dataTier"] = "D"): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier, allowedStates, params: { minBoards: 2 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const batchOf = (defs: PlaybookDef[]): PlaybookBatch => ({ schema: "playbook-batch/1", batchId: "b-test", playbooks: defs });

test("literal arm splits the budget among playbooks allowed in each state", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a", ["REPAIR", "EXPANSION"]), defD("R06-D-b", ["REPAIR"])]));
  const arm = literalArm(reg);
  assert.equal(arm.spec.armId, "arm:literal");
  assert.equal(arm.spec.share("R05-D-a", "REPAIR"), 0.5);
  assert.equal(arm.spec.share("R06-D-b", "REPAIR"), 0.5);
  assert.equal(arm.spec.share("R05-D-a", "EXPANSION"), 1);
  assert.equal(arm.spec.share("R06-D-b", "RETREAT"), 0);
  assert.equal(arm.spec.share("R05-D-a", "UNKNOWN"), 0);
  assert.deepEqual(arm.registration.shares, [
    { state: "EXPANSION", playbookId: "R05-D-a", share: 1 },
    { state: "REPAIR", playbookId: "R05-D-a", share: 0.5 }, { state: "REPAIR", playbookId: "R06-D-b", share: 0.5 }]);
  assert.equal(arm.registration.kind, "LITERAL");
});

test("literal arm ignores research-tier playbooks that have no compiled form", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a", ["REPAIR"]), defD("S01-M-b", ["REPAIR"], "M")]));
  const arm = literalArm(reg);
  assert.equal(arm.spec.share("R05-D-a", "REPAIR"), 1);
  assert.equal(arm.spec.share("S01-M-b", "REPAIR"), 0);
  assert.deepEqual(arm.registration.shares, [{ state: "REPAIR", playbookId: "R05-D-a", share: 1 }]);
  assert.deepEqual(registrySources(reg).map((s) => s.playbookId), ["R05-D-a"]);
});

test("cash arm is always zero", () => {
  assert.equal(cashArm().spec.share("anything", "EXPANSION"), 0);
  assert.deepEqual(cashArm().registration, { armId: "arm:cash", kind: "CASH", shares: [], holdDays: null });
});

test("reference arm registration and sources keep the compiled identity and file order", () => {
  assert.deepEqual(referenceArmRegistration(2), { armId: "arm:reference-pool", kind: "REFERENCE_POOL", shares: [], holdDays: 2 });
  const reg = buildRegistry(batchOf([defD("R06-D-b", ["REPAIR"]), defD("R05-D-a", ["REPAIR"])]));
  const sources = registrySources(reg);
  assert.deepEqual(sources.map((s) => s.playbookId), ["R06-D-b", "R05-D-a"]);
  const c = reg.entries[0]!.compiled!;
  assert.equal(toSignalSource(c).playbookHash, c.playbookHash);
});

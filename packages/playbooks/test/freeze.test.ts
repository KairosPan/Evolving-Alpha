import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { makeLock, readLock, verifyLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";

const defD = (id: string): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0980"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards: 2 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const batchOf = (defs: PlaybookDef[]): PlaybookBatch => ({ schema: "playbook-batch/1", batchId: "b-test", playbooks: defs });
const dir = mkdtempSync(join(tmpdir(), "freeze-test-"));
const tmpPath = (name = "lock.json"): string => join(dir, name);

test("a lock verifies against its registry and names the first mismatch", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a")])), v = stateRulesVersion(STATE_RULES_V1);
  const lock = makeLock(reg, v, "user", "2026-12-01");
  assert.deepEqual(verifyLock(lock, reg, v), { ok: true });
  const changed = buildRegistry(batchOf([{ ...defD("R05-D-a"), params: { minBoards: 3 } }]));
  assert.deepEqual(verifyLock(lock, changed, v), { ok: false, reason: "batchHash" });
  assert.deepEqual(verifyLock(lock, reg, "state-rules-v1:000000000000"), { ok: false, reason: "stateRulesVersion" });
  assert.equal(readLock(tmpPath()), null);
});

test("each field is checked in order and per-playbook hashes name the playbook", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a"), { ...defD("S01-D-b"), dataTier: "M" }])), v = stateRulesVersion(STATE_RULES_V1);
  const lock = makeLock(reg, v, "user", "2026-12-01");
  assert.deepEqual(verifyLock({ ...lock, batchId: "other" }, reg, v), { ok: false, reason: "batchId" });
  assert.deepEqual(verifyLock({ ...lock, featureLibrary: "old" }, reg, v), { ok: false, reason: "featureLibrary" });
  const tampered = { ...lock, playbooks: lock.playbooks.map((p) => p.playbookId === "S01-D-b" ? { ...p, playbookHash: "0" } : p) };
  assert.deepEqual(verifyLock(tampered, reg, v), { ok: false, reason: "playbookHash:S01-D-b" });
  assert.deepEqual(verifyLock({ ...lock, playbooks: [...lock.playbooks, { playbookId: "X", playbookHash: "0" }] }, reg, v), { ok: false, reason: "playbooks" });
});

test("readLock round-trips a written lock", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a")])), v = stateRulesVersion(STATE_RULES_V1);
  const lock = makeLock(reg, v, "user", "2026-12-01");
  const p = tmpPath("written.json");
  writeFileSync(p, JSON.stringify(lock));
  assert.deepEqual(readLock(p), lock);
});

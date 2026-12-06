import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AVAILABLE_TIERS, LifecycleError, assertTransition, buildRegistry, loadBatch, missingCitations, toRegistrations } from "#playbooks/registry.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";

const defD = (id: string): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0980"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards: 2 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const batchOf = (defs: PlaybookDef[]): PlaybookBatch => ({ schema: "playbook-batch/1", batchId: "b-test", playbooks: defs });
const dir = mkdtempSync(join(tmpdir(), "registry-test-"));
const writeTmp = (value: unknown, name = "batch.json"): string => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(value));
  return p;
};
const EXTRACTED = writeTmp("", "extracted.txt");
writeFileSync(EXTRACTED, "[P0980] 首阴反包\n");

test("tier decides shadow versus research", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a"), { ...defD("S01-D-b"), dataTier: "M" }]));
  assert.deepEqual(reg.entries.map((e) => [e.def.id, e.lifecycle, e.compiled === null]),
    [["R05-D-a", "shadow", false], ["S01-D-b", "research", true]]);
});

test("missing citations and duplicate ids are refused", () => {
  assert.deepEqual(missingCitations(batchOf([{ ...defD("R05-D-a"), sources: ["P0980", "P9999"] }]), "[P0980] 首阴反包\n"), ["P9999"]);
  assert.throws(() => loadBatch(writeTmp(batchOf([defD("R05-D-a"), defD("R05-D-a")])), EXTRACTED), /duplicate/);
  assert.throws(() => loadBatch(writeTmp(batchOf([{ ...defD("R05-D-a"), sources: ["P9999"] }])), EXTRACTED), /P9999/);
});

test("loadBatch refuses contract violations with a JSON path and accepts a valid batch", () => {
  assert.throws(() => loadBatch(writeTmp(batchOf([{ ...defD("R05-D-a"), dataTier: "Z" as never }])), EXTRACTED),
    (e: unknown) => e instanceof PlaybookDefinitionError && /\/playbooks\/0\/dataTier/.test(e.message));
  assert.throws(() => loadBatch(writeTmp(batchOf([{ ...defD("R05-D-a"), params: { x: 1 }, priority: { param: "nope" } }])), EXTRACTED),
    PlaybookDefinitionError);
  assert.equal(loadBatch(writeTmp(batchOf([defD("R05-D-a")])), EXTRACTED).batchId, "b-test");
});

test("lifecycle transitions follow the design table", () => {
  assert.doesNotThrow(() => assertTransition("shadow", "active"));
  assert.doesNotThrow(() => assertTransition("retired", "active"));
  assert.throws(() => assertTransition("research", "active"), LifecycleError);
  assert.throws(() => assertTransition("dormant", "research"), LifecycleError);
});

test("registrations carry batch identity", () => {
  const reg = buildRegistry(batchOf([defD("R05-D-a")]));
  assert.deepEqual(toRegistrations(reg)[0], { playbookId: "R05-D-a", playbookHash: reg.entries[0]!.compiled!.playbookHash,
    family: "R05", title: "t", sources: ["P0980"], dataTier: "D", allowedStates: ["REPAIR"], lifecycle: "shadow",
    batchId: "b-test", batchHash: reg.batchHash });
});

test("research entries still register with a hash of their definition", () => {
  const reg = buildRegistry(batchOf([{ ...defD("S01-D-b"), dataTier: "M" }]));
  const r = toRegistrations(reg)[0]!;
  assert.equal(r.lifecycle, "research");
  assert.match(r.playbookHash, /^[0-9a-f]{64}$/);
});

test("M and E stay out of AVAILABLE_TIERS until the user signs their certification (§16 forward archive)", () => {
  assert.deepEqual([...AVAILABLE_TIERS], ["D"]);
  for (const t of ["M", "E", "T"] as const) assert.equal(AVAILABLE_TIERS.has(t), false);
  const reg = buildRegistry(batchOf([{ ...defD("S01-M-a"), dataTier: "M" }, { ...defD("S02-E-b"), dataTier: "E" }]));
  assert.deepEqual(reg.entries.map((e) => [e.lifecycle, e.compiled]), [["research", null], ["research", null]]);
});

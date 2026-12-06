import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllocationFrozen, LedgerEvent, Proposal, ScopeDef } from "#ledger/types.ts";
import { GENESIS_HASH, LedgerIntegrityError, LedgerValidationError, LedgerWriter, manualSegmentPath, readLedger, readSegments, segmentFiles, segmentPath } from "#ledger/ledger.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ledger-e3-test-"));
  dirs.push(d);
  return d;
}
const notice = (date: string, code: string): LedgerEvent => ({ type: "Notice", payload: { date, level: "INFO", code, text: "t" } });

test("segments chain across files and read back as one ledger", () => {
  const dir = tmpDir();
  const w1 = LedgerWriter.create(segmentPath(dir, "2026-12-01"));
  const a = w1.append(notice("2026-12-01", "X")); w1.commit();
  const w2 = LedgerWriter.create(segmentPath(dir, "2026-12-02"), { prevHash: a.hash, firstSeq: 2 });
  const b = w2.append(notice("2026-12-02", "Y")); w2.commit();
  const r = readSegments(dir);
  assert.deepEqual(r.records, [a, b]);
  assert.deepEqual(r.segments.map((s) => s.date), ["2026-12-01", "2026-12-02"]);
  assert.equal(r.segments[1]!.head, b.hash);
  assert.equal(b.prevHash, a.hash);
  assert.equal(b.seq, 2);
  assert.deepEqual(readLedger(segmentPath(dir, "2026-12-01")), [a]);
});

test("an empty directory reads as an empty ledger", () => {
  assert.deepEqual(readSegments(tmpDir()), { records: [], segments: [] });
});

test("a broken link between segments names the file", () => {
  const dir = tmpDir();
  const w1 = LedgerWriter.create(segmentPath(dir, "2026-12-01"));
  w1.append(notice("2026-12-01", "X")); w1.commit();
  const w2 = LedgerWriter.create(segmentPath(dir, "2026-12-02"));
  w2.append(notice("2026-12-02", "Y")); w2.commit();
  assert.throws(() => readSegments(dir), (e: unknown) => e instanceof LedgerIntegrityError && e.message.includes("2026-12-02.jsonl"));
});

test("a seq gap between segments is rejected", () => {
  const dir = tmpDir();
  const w1 = LedgerWriter.create(segmentPath(dir, "2026-12-01"));
  const a = w1.append(notice("2026-12-01", "X")); w1.commit();
  const w2 = LedgerWriter.create(segmentPath(dir, "2026-12-02"), { prevHash: a.hash, firstSeq: 5 });
  w2.append(notice("2026-12-02", "Y")); w2.commit();
  assert.throws(() => readSegments(dir), (e: unknown) => e instanceof LedgerIntegrityError && e.message.includes("2026-12-02.jsonl"));
});

test("a fresh writer still starts at genesis", () => {
  const w = LedgerWriter.create(segmentPath(tmpDir(), "2026-12-01"));
  const r = w.append(notice("2026-12-01", "X"));
  assert.equal(r.prevHash, GENESIS_HASH);
  assert.equal(r.seq, 1);
  w.abort();
});

const pb: ScopeDef = { kind: "playbook", playbookId: "X-D", playbookHash: "h", status: "shadow" };
const alloc = { on: { "X-D": { REPAIR: true } }, shares: { "X-D": { REPAIR: 0.5 } } };
const proposal: Proposal = {
  proposalId: "p1", scope: "playbook:X-D", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
  hypothesis: { text: "h", direction: "UP", magnitude: 0.001, states: ["REPAIR"] },
  basis: { ledgerRefs: [], tags: ["t"], passages: ["P0001"] },
  preregistration: { minDays: 10, minDiffSignals: 15, maxDays: 60 }, source: "ACTIVATION_SCAN", submittedOn: "2026-12-01",
  baseVersionId: "v0", newDef: { ...pb, status: "active" }, channel: "WITH_REPLAY",
};
const allocFrozen: AllocationFrozen = { effectiveDate: "2026-12-02", versionId: "v0", mode: "ADAPTIVE", adaptive: alloc, static: alloc, applied: alloc,
  configHash: "c", basis: { segment: "2026-12-01", head: "h" } };
const valid: LedgerEvent[] = [
  { type: "VersionRegistered", payload: { versionId: "v0", ordinal: 0, parentId: null, scopes: { "playbook:X-D": pb, state_rules: { kind: "state_rules", ruleVersion: "r1" },
    allocation_config: { kind: "allocation_config", configHash: "c" }, agent: { kind: "agent", configHash: null } },
    previous: { "playbook:X-D": null }, changed: ["playbook:X-D"], reason: "GENESIS", proposalId: null, rulerHash: "r", riskPolicyVersion: "rp1", effectiveDate: "2026-12-01" } },
  { type: "DefinitionStored", payload: { defHash: "d", kind: "playbook", body: { any: [1, 2] } } },
  { type: "ProposalSubmitted", payload: { proposal } },
  { type: "GateVerdict", payload: { proposalId: "p1", gate: "G1", date: "2026-12-01", outcome: "PASS", reasons: [], stats: { z: 1.2, n: null },
    alphaUsed: 0.01, trialIndex: 0, prediction: { mean: [0, 0.01], signalsPerDay: [1, 3], fillRate: [0.5, 1] } } },
  { type: "Promotion", payload: { proposalId: "p1", scope: "playbook:X-D", fromVersionId: "v0", toVersionId: "v1", effectiveDate: "2026-12-02" } },
  { type: "Rollback", payload: { scope: "agent", fromVersionId: "v1", toVersionId: "v0", effectiveDate: "2026-12-03", cause: "MONITOR", proposalId: null } },
  { type: "MonitorChecked", payload: { monitor: "ROLLBACK_COUNT", date: "2026-12-01", status: "ARMED", armedDays: 3, stat: { n: 3, mean: 0.1, z: 1 }, action: null } },
  { type: "EvolutionFrozen", payload: { kind: "SLOW_LOOP", on: true, cause: "MANUAL", by: "me", date: "2026-12-01" } },
  { type: "AllocationFrozen", payload: allocFrozen },
  { type: "SealedAccessed", payload: { proposalId: "p1", scope: "playbook:X-D", roles: ["SEALED"], ranges: [["2026-01-01", "2026-02-01"]], date: "2026-12-01" } },
  { type: "SegmentStarted", payload: { date: "2026-12-01", rulerHash: "r", addendumHash: "a", datasetHash: "d", stateRuleVersion: "r1", env: "shadow" } },
  { type: "ExecutionRef", payload: { date: "2026-12-01", port: "SHADOW", receipt: "x", instructionHash: "i" } },
  { type: "Notice", payload: { date: "2026-12-01", level: "WARN", code: "C", text: "t" } },
  { type: "ArmRegistered", payload: { armId: "a", kind: "ADAPTIVE", shares: [], holdDays: null } },
];

test("every E3 event appends and reads back", () => {
  const dir = tmpDir(), path = segmentPath(dir, "2026-12-01"), w = LedgerWriter.create(path);
  for (const e of valid) w.append(e);
  w.commit();
  assert.deepEqual(readLedger(path).map((r) => r.type), valid.map((e) => e.type));
  assert.deepEqual(readLedger(path).map((r) => ({ type: r.type, payload: r.payload })), valid);
});

test("E3 payloads that violate the contract are rejected", () => {
  const w = LedgerWriter.create(segmentPath(tmpDir(), "2026-12-01"));
  const rej = (e: unknown): void => assert.throws(() => w.append(e as LedgerEvent), LedgerValidationError);
  const v0 = valid[0]!.payload as { scopes: object };
  rej({ type: "VersionRegistered", payload: { ...v0, scopes: { ...v0.scopes, "playbook:X-D": { ...pb, status: "dormant" } } } });
  rej({ type: "VersionRegistered", payload: { ...v0, scopes: { bogus: pb } } });
  rej({ type: "AllocationFrozen", payload: { ...allocFrozen, mode: "MANUAL" } });
  rej({ type: "AllocationFrozen", payload: { ...allocFrozen, applied: { on: {}, shares: { "X-D": { REPAIR: 1.5 } } } } });
  rej({ type: "AllocationFrozen", payload: { ...allocFrozen, applied: { on: { "X-D": { NOPE: true } }, shares: {} } } });
  rej({ type: "ProposalSubmitted", payload: { proposal: { ...proposal, operator: "rewrite" } } });
  rej({ type: "ProposalSubmitted", payload: { proposal: { ...proposal, scope: "market" } } });
  rej({ type: "ProposalSubmitted", payload: { proposal: { ...proposal, channel: "OTHER" } } });
  rej({ type: "MonitorChecked", payload: { ...(valid[6]!.payload as object), monitor: "OTHER" } });
  rej({ type: "GateVerdict", payload: { ...(valid[3]!.payload as object), gate: "G3" } });
  rej({ type: "SealedAccessed", payload: { ...(valid[9]!.payload as object), ranges: [["2026-01-01"]] } });
  rej({ type: "Notice", payload: { date: "2026-12-01", level: "ERROR", code: "C", text: "t" } });
  rej({ type: "ArmRegistered", payload: { armId: "a", kind: "OTHER", shares: [], holdDays: null } });
  w.abort();
});

test("AllocationState is a payload shape, not an event type", () => {
  const w = LedgerWriter.create(segmentPath(tmpDir(), "2026-12-01"));
  assert.throws(() => w.append({ type: "AllocationState", payload: alloc } as never), LedgerValidationError);
  w.abort();
});

test("readSegments on a missing directory is an empty ledger", () => {
  assert.deepEqual(readSegments(join(tmpDir(), "nope")), { records: [], segments: [] });
});

test("create rejects a malformed prevHash", () => {
  const path = segmentPath(tmpDir(), "2026-12-01");
  for (const prevHash of ["abc", "G".repeat(64), "A".repeat(64)]) assert.throws(() => LedgerWriter.create(path, { prevHash, firstSeq: 2 }), /prevHash/);
});

test("the #evolution subpath import maps to packages/evolution", async () => {
  const missing = "#evolution/does-not-exist.ts";
  await assert.rejects(import(missing), /Cannot find module|ERR_MODULE_NOT_FOUND/);
});

test("manual segments follow their day's segment in numeric order (manual-2 before manual-10)", () => {
  const dir = tmpDir();
  const paths = [segmentPath(dir, "2026-12-01"), ...[1, 2, 10].map((n) => manualSegmentPath(dir, "2026-12-01", n)), segmentPath(dir, "2026-12-02")];
  let prev: { hash: string; seq: number } | null = null;
  // Written in chain order; segmentFiles must restore exactly this order from the directory listing.
  for (const path of paths) {
    const w = LedgerWriter.create(path, prev === null ? undefined : { prevHash: prev.hash, firstSeq: prev.seq + 1 });
    prev = w.append(notice("2026-12-01", "X"));
    w.commit();
  }
  assert.deepEqual(segmentFiles(dir).map((f) => [f.path, f.manual]), paths.map((p, k) => [p, k === 0 || k === 4 ? null : [1, 2, 10][k - 1]!]));
  assert.equal(readSegments(dir).records.length, 5);
});

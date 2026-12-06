import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerWriter, readLedger } from "#ledger/ledger.ts";
import type { LedgerEvent, ScopeDef, ScopeStatus } from "#ledger/types.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { playbookHash } from "#playbooks/compile.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { VersionError, foldVersions, genesisVersion, isGlobalScope, monitorVersion, promoteScope, rollbackScope, versionIdOf } from "#evolution/versions.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";

const pb = (id: string, h: string, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: h, status });
const GENESIS_INPUT = {
  scopes: {
    "playbook:A": pb("A", "a0", "shadow"), "playbook:B": pb("B", "b0", "shadow"),
    state_rules: { kind: "state_rules", ruleVersion: "state-rules-v1:abc" }, allocation_config: { kind: "allocation_config", configHash: "c0" },
    agent: { kind: "agent", configHash: null },
  } as Record<string, ScopeDef>,
  rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-12-01",
};
const g = genesisVersion(GENESIS_INPUT);

function ledgerOf(events: LedgerEvent[]) {
  const dir = mkdtempSync(join(tmpdir(), "versions-"));
  try {
    const w = LedgerWriter.create(join(dir, "l.jsonl"));
    for (const e of events) w.append(e);
    w.commit();
    return readLedger(join(dir, "l.jsonl"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("promotion keeps the replaced definition as the scope's previous definition", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  assert.deepEqual(v1.previous["playbook:A"], pb("A", "a0", "shadow"));
  assert.equal(v1.previous["playbook:B"], null);
  assert.deepEqual([v1.ordinal, v1.parentId, v1.changed, v1.rulerHash, v1.reason], [1, g.versionId, ["playbook:A"], "r", "PROMOTION"]);
});

test("Review Focus 1: rolling back one scope leaves later promotions of other scopes intact", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  const v2 = promoteScope(v1, "playbook:B", pb("B", "b0", "active"), { proposalId: "p2", effectiveDate: "2026-12-04" });
  const v3 = rollbackScope(v2, "playbook:A", { effectiveDate: "2026-12-05", proposalId: "p1" });
  assert.deepEqual(v3.scopes["playbook:A"], pb("A", "a0", "shadow"));
  assert.deepEqual(v3.scopes["playbook:B"], pb("B", "b0", "active"));
  assert.deepEqual(v3.previous["playbook:A"], pb("A", "a0", "active"));
  assert.deepEqual(v3.previous["playbook:B"], pb("B", "b0", "shadow"));
  assert.equal(v3.reason, "ROLLBACK");
  assert.throws(() => rollbackScope(g, "playbook:A", { effectiveDate: "2026-12-02", proposalId: null }), /no previous definition/);
});

test("effective dates may not move backwards and at(date) picks the version in force", () => {
  const def = pb("A", "a0", "active");
  assert.throws(() => promoteScope(g, "playbook:A", def, { proposalId: "p1", effectiveDate: "2026-11-30" }), VersionError);
  assert.throws(() => monitorVersion(g, { agent: { kind: "agent", configHash: null } }, "2026-11-30"), VersionError);
  const v1 = promoteScope(g, "playbook:A", def, { proposalId: "p1", effectiveDate: "2026-12-03" });
  const idx = foldVersions(ledgerOf([{ type: "VersionRegistered", payload: g }, { type: "VersionRegistered", payload: v1 }]));
  assert.equal(idx.at("2026-12-02").versionId, g.versionId);
  assert.equal(idx.at("2026-12-03").versionId, v1.versionId);
  assert.equal(idx.at("2027-01-01").versionId, v1.versionId);
  assert.equal(idx.current().versionId, v1.versionId);
  assert.deepEqual([idx.ordinalOf(g.versionId), idx.ordinalOf(v1.versionId)], [0, 1]);
  assert.throws(() => idx.at("2026-11-30"), VersionError);
  assert.throws(() => idx.ordinalOf("nope"), VersionError);
});

test("versionId is a content hash", () => {
  assert.equal(genesisVersion(GENESIS_INPUT).versionId, g.versionId);
  assert.equal(g.versionId.length, 16);
  assert.notEqual(genesisVersion({ ...GENESIS_INPUT, effectiveDate: "2026-12-02" }).versionId, g.versionId);
});

test("monitorVersion changes several scopes at once; global scopes are told apart from local ones", () => {
  const m = monitorVersion(g, { agent: { kind: "agent", configHash: null }, "playbook:B": pb("B", "b0", "retired") }, "2026-12-02");
  assert.deepEqual([m.reason, m.proposalId, m.changed], ["MONITOR", null, ["agent", "playbook:B"]]);
  assert.deepEqual(m.previous["playbook:B"], pb("B", "b0", "shadow"));
  assert.deepEqual([isGlobalScope("state_rules"), isGlobalScope("allocation_config"), isGlobalScope("agent"), isGlobalScope("playbook:A")], [true, true, true, false]);
});

test("a definition of the wrong kind cannot be put into a scope", () => {
  assert.throws(() => promoteScope(g, "playbook:A", pb("B", "x", "active"), { proposalId: "p", effectiveDate: "2026-12-03" }), VersionError);
  assert.throws(() => promoteScope(g, "agent", { kind: "allocation_config", configHash: "x" }, { proposalId: "p", effectiveDate: "2026-12-03" }), VersionError);
});

test("foldVersions rejects a broken chain", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  assert.throws(() => foldVersions(ledgerOf([{ type: "VersionRegistered", payload: v1 }])), VersionError);
  assert.throws(() => foldVersions(ledgerOf([{ type: "VersionRegistered", payload: g }, { type: "VersionRegistered", payload: { ...v1, rulerHash: "x" } }])), /content/);
});

const DEF: PlaybookDef = {
  id: "A01-D-test-pullback", family: "test", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["UNKNOWN"], params: { minBoards: 2 },
  when: { cmp: "lte", left: { feature: "pct_change" }, right: { const: -0.05 } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "pct_change" }, notes: "",
};

test("the definition library resolves stored definitions by hash and throws on missing ones", () => {
  const stored = (kind: "playbook" | "state_rules" | "allocation_config", body: unknown): LedgerEvent =>
    ({ type: "DefinitionStored", payload: { defHash: defHashOf(kind, body), kind, body } });
  const lib = foldDefinitions(ledgerOf([stored("playbook", DEF), stored("state_rules", STATE_RULES_V1), stored("allocation_config", ALLOCATION_CONFIG_INITIAL)]));
  const h = playbookHash(DEF);
  assert.equal(defHashOf("playbook", DEF), h);
  assert.equal(lib.playbook(h).playbookHash, h);
  assert.equal(lib.playbook(h), lib.playbook(h));
  assert.deepEqual(lib.stateRules(stateRulesVersion(STATE_RULES_V1)), STATE_RULES_V1);
  assert.deepEqual(lib.allocationConfig(defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL)), ALLOCATION_CONFIG_INITIAL);
  assert.equal(lib.has(h), true);
  assert.equal(lib.has("zzz"), false);
  assert.throws(() => lib.playbook("zzz"), VersionError);
  assert.throws(() => lib.stateRules("state-rules-v1:none"), VersionError);
  assert.throws(() => lib.allocationConfig(h), VersionError); // right hash, wrong kind
  assert.throws(() => foldDefinitions(ledgerOf([{ type: "DefinitionStored", payload: { defHash: "bad", kind: "agent", body: {} } }])), /does not match/);
});

test("several versions may share an effective date and at(date) returns the last of them", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  const v2 = promoteScope(v1, "playbook:B", pb("B", "b0", "active"), { proposalId: "p2", effectiveDate: "2026-12-03" });
  const v3 = rollbackScope(v2, "playbook:A", { effectiveDate: "2026-12-03", proposalId: "p1" });
  const idx = foldVersions(ledgerOf([g, v1, v2, v3].map((payload) => ({ type: "VersionRegistered" as const, payload }))));
  assert.deepEqual(idx.versions.map((v) => v.ordinal), [0, 1, 2, 3]);
  assert.equal(idx.at("2026-12-02").versionId, g.versionId);
  assert.equal(idx.at("2026-12-03").versionId, v3.versionId);
  assert.deepEqual(idx.at("2026-12-03").scopes["playbook:A"], pb("A", "a0", "shadow"));
  assert.deepEqual(idx.at("2026-12-03").scopes["playbook:B"], pb("B", "b0", "active"));
});

test("a second rollback of the same scope re-installs the removed definition, so callers must guard", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  const v2 = rollbackScope(v1, "playbook:A", { effectiveDate: "2026-12-04", proposalId: "p1" });
  const v3 = rollbackScope(v2, "playbook:A", { effectiveDate: "2026-12-05", proposalId: "p1" });
  assert.deepEqual(v3.scopes["playbook:A"], pb("A", "a0", "active"));
});

test("folded versions are frozen and may differ from their parent only in changed scopes", () => {
  const v1 = promoteScope(g, "playbook:A", pb("A", "a0", "active"), { proposalId: "p1", effectiveDate: "2026-12-03" });
  const idx = foldVersions(ledgerOf([g, v1].map((payload) => ({ type: "VersionRegistered" as const, payload }))));
  assert.equal(Object.isFrozen(idx.current()), true);
  assert.equal(Object.isFrozen(idx.current().scopes["playbook:A"]), true);
  const sneaky = { ...v1, scopes: { ...v1.scopes, "playbook:B": pb("B", "b9", "active") } };
  const { versionId: _drop, ...body } = sneaky;
  const forged = { ...body, versionId: versionIdOf(body) };
  assert.throws(() => foldVersions(ledgerOf([g, forged].map((payload) => ({ type: "VersionRegistered" as const, payload })))), /not listed as changed/);
});

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ArmRegistered, LedgerEvent, Operator, Proposal } from "#ledger/types.ts";
import { LedgerValidationError, LedgerWriter, readLedger, validateEvent } from "#ledger/ledger.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const table = { on: { "pb-a": { EXPANSION: true } }, shares: { "pb-a": { EXPANSION: 0.3 } } };
const events: LedgerEvent[] = [
  { type: "LlmRunRecorded", payload: {
    runId: "r1", role: "PROPOSER", date: "2026-12-01", inputHash: "a", presetHash: "b", harnessVersion: "0.2.0-rc.2", requestedModel: "deepseek-v4",
    responseModels: ["deepseek-v4"], usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, reasoningTokens: 3 }, costCny: 0.12,
    outcome: "SUBMITTED", outputHash: "c", recording: "recordings/r1" } },
  { type: "LlmRunRecorded", payload: {
    runId: "r2", role: "AGENT", date: "2026-12-01", inputHash: "a", presetHash: "b", harnessVersion: "0.2.0-rc.2", requestedModel: "deepseek-v4",
    responseModels: null, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: null,
    outcome: "ERROR", outputHash: null, recording: "recordings/r2" } },
  { type: "HiddenReplayGranted", payload: { grantId: "g1", proposalId: "p-1", playbookHashes: ["h1"], roles: ["VAL", "SEALED"], date: "2026-12-01" } },
  { type: "ChallengerTableFrozen", payload: { proposalId: "p-1", effectiveDate: "2026-12-02", table } },
  { type: "EvidenceRecomputed", payload: { proposalId: "p-1", date: "2026-12-02", reason: "GLOBAL_PROMOTION", baseVersionId: "v2", ruleVersion: "state-rules-v1", days: 12 } },
  { type: "WeeklyReportWritten", payload: { isoWeek: "2026-W49", sha256: "f".repeat(64), path: "reports/2026-W49.md" } },
];

test("each E4 event round-trips through the ledger file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-e4-"));
  dirs.push(dir);
  const path = join(dir, "l.jsonl");
  const w = LedgerWriter.create(path);
  for (const e of events) w.append(e);
  w.commit();
  const back = readLedger(path);
  assert.deepEqual(back.map((r) => ({ type: r.type, payload: r.payload })), events);
});

test("malformed E4 events are rejected", () => {
  const bad = (e: unknown) => assert.throws(() => validateEvent(e as LedgerEvent), LedgerValidationError);
  bad({ type: "LlmRunRecorded", payload: { ...(events[0] as { payload: object }).payload, role: "JUDGE" } });
  bad({ type: "HiddenReplayGranted", payload: { grantId: "g", proposalId: "p", playbookHashes: [], roles: ["NOPE"], date: "2026-12-01" } });
  bad({ type: "EvidenceRecomputed", payload: { proposalId: "p", date: "2026-12-02", reason: "OTHER", baseVersionId: "v", ruleVersion: "r", days: 1 } });
  bad({ type: "WeeklyReportWritten", payload: { isoWeek: "2026-W49", sha256: "short", path: "x" } });
});

test("HiddenReplayGranted roles must be non-empty and unique", () => {
  const p = { grantId: "g", proposalId: "p", playbookHashes: [], date: "2026-12-01" };
  assert.throws(() => validateEvent({ type: "HiddenReplayGranted", payload: { ...p, roles: [] } } as LedgerEvent), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "HiddenReplayGranted", payload: { ...p, roles: ["VAL", "VAL"] } } as LedgerEvent), LedgerValidationError);
});

test("ArmKind CHALLENGER registers", () => {
  const arm: ArmRegistered = { armId: "challenger:p-1", kind: "CHALLENGER", shares: [], holdDays: null };
  validateEvent({ type: "ArmRegistered", payload: arm });
});

const base = {
  proposalId: "p-1", scope: "playbook:pb-a",
  hypothesis: { text: "t", direction: "UP", magnitude: null, states: [] },
  basis: { ledgerRefs: [], tags: [], passages: [] },
  preregistration: { minDays: 5, minDiffSignals: 3, maxDays: 40 }, source: "LLM", submittedOn: "2026-12-01",
  baseVersionId: "v1", newDef: { kind: "playbook", playbookId: "pb-a", playbookHash: "h", status: "active" }, channel: "WITH_REPLAY",
};
const submit = (operator: string, diff: unknown) =>
  ({ type: "ProposalSubmitted", payload: { proposal: { ...base, operator: operator as Operator, diff } as Proposal } }) as LedgerEvent;

const GOOD: [string, unknown][] = [
  ["param_patch", { params: { k: 1.5 } }],
  ["predicate_add", { expr: { all: [{ cmp: "gt", left: { feature: "pct_change", n: 3 }, right: { const: 0.02 } }, { not: { cmp: "lt", left: { param: "p" }, right: { const: 1 } } }] } }],
  ["predicate_add", { expr: { cmp: "gte", left: { feature: "amount" }, right: { param: "x" } }, removeIndex: 0 }],
  ["predicate_add", { expr: { cmp: "gte", left: { feature: "amount" }, right: { param: "x" } }, insertIndex: 0 }],
  ["predicate_remove", { index: 1 }],
  ["allowed_states_patch", { add: ["EXPANSION"], remove: [] }],
  ["exit_policy_patch", { exit: { maxHoldDays: 3, stopLossPct: null } }],
  ["playbook_activate", {}],
  ["playbook_activate", { status: { from: "shadow", to: "active" } }],
  ["playbook_retire", {}],
  ["state_rule_patch", { rules: { confirmDays: 3, climax: { heightMin: 7 } } }],
  ["allocation_config_patch", { config: { shareCap: 0.4 } }],
  ["agent_patch", { config: { anything: 1 } }],
  ["ablate", { target: { kind: "predicate", index: 0 } }],
  ["ablate", { target: { kind: "playbook" } }],
  ["ablate", { target: { kind: "prompt_section", sectionId: "s1" } }],
];
for (const [op, diff] of GOOD) test(`proposal ${op} accepts ${JSON.stringify(diff).slice(0, 50)}`, () => validateEvent(submit(op, diff)));

const BAD: [string, unknown, string][] = [
  ["param_patch", { params: { k: "x" } }, "non-numeric param"],
  ["param_patch", {}, "missing params"],
  ["predicate_remove", {}, "missing index"],
  ["predicate_add", { expr: { cmp: "gt", left: { const: 1 }, right: { const: 0 } }, insertIndex: -1 }, "negative insertIndex"],
  ["predicate_add", { expr: { cmp: "gt", left: { const: 1 }, right: { const: 0 } }, insertIndex: 0, removeIndex: 1 }, "insertIndex with removeIndex"],
  ["predicate_remove", { index: -1 }, "negative index"],
  ["predicate_add", { expr: { cmp: "gt", left: { feature: "bogus" }, right: { const: 1 } } }, "unknown feature"],
  ["allowed_states_patch", { add: ["MOON"], remove: [] }, "unknown state"],
  ["exit_policy_patch", { exit: { maxHoldDays: 0 } }, "zero hold"],
  ["state_rule_patch", { rules: { id: "state-rules-v2" } }, "id not patchable"],
  ["allocation_config_patch", { config: { nope: 1 } }, "unknown config key"],
  ["ablate", { target: { kind: "rule" } }, "ablate kind rule"],
  ["ablate", { target: { kind: "prompt_section" } }, "missing sectionId"],
  ["playbook_activate", { status: { from: "shadow", to: "paused" } }, "activate status outside the lifecycle"],
  ["playbook_retire", [], "retire array diff"],
  ["playbook_activate", { to: "active" }, "activate unknown key"],
  ["playbook_activate", { status: { from: "shadow", to: "active" }, extra: 1 }, "activate extra key beside status"],
  ["playbook_retire", { status: { from: "active", to: "retired", extra: 1 } }, "retire extra key inside status"],
];
for (const [op, diff, why] of BAD) test(`proposal ${op} rejects ${why}`, () => assert.throws(() => validateEvent(submit(op, diff)), LedgerValidationError));

test("a diff that fits another operator does not satisfy the proposal operator", () => {
  assert.throws(() => validateEvent(submit("predicate_remove", { params: { k: 1 } })), LedgerValidationError);
});

const draftSchema = JSON.parse(readFileSync(new URL("../../../contracts/proposal-draft.schema.json", import.meta.url), "utf8"));
const proposalSchema = JSON.parse(readFileSync(new URL("../../../contracts/proposal.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(proposalSchema);
const validateDrafts = ajv.compile(draftSchema);
const draft = (over: Record<string, unknown> = {}) => ({
  scope: "playbook:pb-a", operator: "param_patch", diff: { params: { k: 1 } },
  hypothesis: { text: "raise k", direction: "UP", magnitude: null, states: [] },
  basis: { ledgerRefs: [], tags: [], passages: ["P0001"] }, ...over,
});

test("proposal drafts: 1-5 items accepted", () => {
  assert.ok(validateDrafts([draft()]));
  assert.ok(validateDrafts([draft(), draft(), draft(), draft(), draft({ preregistration: { minDays: 5, minDiffSignals: 1, maxDays: 9 } })]));
});

test("proposal drafts: rejects 0 and 6 items, long hypothesis, bad passage, bad diff, extra keys", () => {
  assert.equal(validateDrafts([]), false);
  assert.equal(validateDrafts(Array.from({ length: 6 }, () => draft())), false);
  assert.equal(validateDrafts([draft({ hypothesis: { text: "x".repeat(301), direction: "UP", magnitude: null, states: [] } })]), false);
  assert.ok(validateDrafts([draft({ hypothesis: { text: "x".repeat(300), direction: "UP", magnitude: null, states: [] } })]));
  assert.equal(validateDrafts([draft({ basis: { ledgerRefs: [], tags: [], passages: ["P12"] } })]), false);
  assert.equal(validateDrafts([draft({ diff: { params: { k: "x" } } })]), false);
  assert.equal(validateDrafts([draft({ source: "LLM" })]), false);
  assert.equal(validateDrafts([{ ...draft(), proposalId: "p" }]), false);
});

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AgentConfig, ArmRegistered, LedgerEvent } from "#ledger/types.ts";
import { LedgerIntegrityError, LedgerValidationError, LedgerWriter, manualSegmentPath, registerAgentConfigKeywords, readLedger, readSegments, segmentFiles, segmentPath, validateAgentConfig, validateEvent } from "#ledger/ledger.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmpDir = (): string => { const d = mkdtempSync(join(tmpdir(), "ledger-e5-")); dirs.push(d); return d; };

const events: LedgerEvent[] = [
  { type: "AgentReviewed", payload: { signalId: "s1", decisionId: "d".repeat(24), action: "VETO", reason: "limit-up trap", agentConfigHash: "c1", role: "INCUMBENT",
    proposalId: null, snapshotHash: "snap1", runId: "r1", requestedModel: "deepseek-v4", responseModel: "deepseek-v4" } },
  { type: "AgentReviewed", payload: { signalId: "s2", decisionId: "e".repeat(24), action: "CONFIRM", reason: "ok", agentConfigHash: "c2", role: "CHALLENGER",
    proposalId: "p-1", snapshotHash: "snap1", runId: "r2", requestedModel: "deepseek-v4", responseModel: null } },
  { type: "AgentSnapshotArchived", payload: { date: "2026-12-01", decisionDate: "2026-12-02", snapshotHash: "snap1", path: "agent/2026-12-01.json", signalIds: ["s1", "s2"] } },
  { type: "AgentUnavailable", payload: { date: "2026-12-01", agentConfigHash: "c1", role: "INCUMBENT", proposalId: null, reason: "NO_CREDENTIAL" } },
  { type: "ModelIdentityObserved", payload: { agentConfigHash: "c1", requestedModel: "deepseek-v4", responseModel: "deepseek-v4-0301", date: "2026-12-01", previous: null } },
];

test("each E5 event round-trips through the ledger file", () => {
  const dir = tmpDir();
  const path = join(dir, "l.jsonl");
  const w = LedgerWriter.create(path);
  for (const e of events) w.append(e);
  w.commit();
  assert.deepEqual(readLedger(path).map((r) => ({ type: r.type, payload: r.payload })), events);
});

test("malformed E5 events are rejected", () => {
  const bad = (e: unknown) => assert.throws(() => validateEvent(e as LedgerEvent), LedgerValidationError);
  const p = (i: number) => (events[i] as { payload: object }).payload;
  bad({ type: "AgentReviewed", payload: { ...p(0), action: "MAYBE" } });
  bad({ type: "AgentReviewed", payload: { ...p(0), role: "SHADOW" } });
  bad({ type: "AgentReviewed", payload: { ...p(0), extra: 1 } });
  bad({ type: "AgentUnavailable", payload: { ...p(3), reason: "SLEEPING" } });
  bad({ type: "AgentUnavailable", payload: { ...p(3), role: "SHADOW" } });
  bad({ type: "AgentSnapshotArchived", payload: { ...p(2), date: "12/01" } });
  bad({ type: "ModelIdentityObserved", payload: { ...p(4), responseModel: null } });
});

test("ArmKind RULE registers", () => {
  const arm: ArmRegistered = { armId: "rule", kind: "RULE", shares: [], holdDays: null };
  validateEvent({ type: "ArmRegistered", payload: arm });
});

test("agent, main and manual segments of one date read as 0, 1, 2.. despite filename order", () => {
  const dir = tmpDir();
  const notice = (code: string): LedgerEvent => ({ type: "Notice", payload: { date: "2026-12-01", level: "INFO", code, text: "t" } });
  const paths = [
    segmentPath(dir, "2026-12-01"), segmentPath(dir, "2026-12-01", "agent"),
    segmentPath(dir, "2026-12-01", { manual: 1 }), segmentPath(dir, "2026-12-01", { manual: 2 }), segmentPath(dir, "2026-12-02"),
  ];
  assert.equal(segmentPath(dir, "2026-12-01", "main"), paths[0]);
  assert.equal(segmentPath(dir, "2026-12-01", { manual: 2 }), manualSegmentPath(dir, "2026-12-01", 2));
  let prev: { hash: string; seq: number } | undefined;
  for (const [i, path] of paths.entries()) {
    const w = LedgerWriter.create(path, prev === undefined ? undefined : { prevHash: prev.hash, firstSeq: prev.seq + 1 });
    prev = w.append(notice(`N${i}`));
    w.commit();
  }
  // the lexicographic order of the names is agent < jsonl < manual-1 < manual-2: the rank must override it
  assert.deepEqual(segmentFiles(dir).map((f) => f.path), paths);
  const r = readSegments(dir);
  assert.deepEqual(r.records.map((x) => (x.payload as { code: string }).code), ["N0", "N1", "N2", "N3", "N4"]);
  assert.deepEqual(r.segments.map((s) => s.date), ["2026-12-01", "2026-12-01", "2026-12-01", "2026-12-01", "2026-12-02"]);
});

test("a wrongly chained agent segment is named in the integrity error", () => {
  const dir = tmpDir();
  const n = (code: string): LedgerEvent => ({ type: "Notice", payload: { date: "2026-12-01", level: "INFO", code, text: "t" } });
  const w1 = LedgerWriter.create(segmentPath(dir, "2026-12-01")); w1.append(n("A")); w1.commit();
  const w2 = LedgerWriter.create(segmentPath(dir, "2026-12-01", "agent")); w2.append(n("B")); w2.commit(); // genesis, not chained
  assert.throws(() => readSegments(dir), (e: unknown) => e instanceof LedgerIntegrityError && e.message.includes("2026-12-01.agent.jsonl"));
});

const validateConfig = (c: unknown): boolean => { try { validateAgentConfig(c); return true; } catch (e) { if (e instanceof LedgerValidationError) return false; throw e; } };
const config: AgentConfig = {
  schema: "agent-config/1", systemPrompt: "review", sections: [{ id: "risk-1", text: "t" }], tools: ["submit_reviews", "get_signal"],
  requestedModel: "deepseek-v4", modelCutoff: null, reasoningEffort: "medium", maxSteps: 4, maxToolCalls: 8,
};

test("agent-config contract", () => {
  assert.equal(validateConfig(config), true);
  assert.equal(validateConfig({ ...config, modelCutoff: "2026-06-30", reasoningEffort: "high", maxSteps: 8, maxToolCalls: 16 }), true);
  const no = (c: unknown) => assert.equal(validateConfig(c), false);
  no({ ...config, tools: ["get_signal"] });
  no({ ...config, sections: [{ id: "a", text: "x" }, { id: "a", text: "y" }] });
  no({ ...config, sections: [{ id: "Bad_ID", text: "x" }] });
  no({ ...config, sections: [{ id: "x".repeat(33), text: "x" }] });
  no({ ...config, maxSteps: 0 }); no({ ...config, maxSteps: 9 });
  no({ ...config, maxToolCalls: 0 }); no({ ...config, maxToolCalls: 17 });
  no({ ...config, reasoningEffort: "max" });
  no({ ...config, schema: "agent-config/2" });
  no({ ...config, extra: 1 });
});

test("the agent-config schema needs its custom keyword: a plain Ajv2020 refuses to compile it", () => {
  const schema = JSON.parse(readFileSync(new URL("../../../contracts/agent-config.schema.json", import.meta.url), "utf8"));
  assert.throws(() => new Ajv2020({ allErrors: true }).compile(schema), /uniqueBy/);
  const v = registerAgentConfigKeywords(new Ajv2020({ allErrors: true })).compile(schema);
  assert.equal(v(config), true);
  assert.equal(v({ ...config, sections: [{ id: "a", text: "x" }, { id: "a", text: "y" }] }), false);
});

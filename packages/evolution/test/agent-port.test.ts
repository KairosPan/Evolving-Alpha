import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "#data/hash.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import { snapshotHash } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot, ReviewItem } from "#evolution/agent-snapshot.ts";
import { AgentPortError, agentRecordingsPort, observeModelIdentity, scriptedAgentPort, validateReviews } from "#evolution/agent-port.ts";
import type { AgentRecording } from "#evolution/agent-port.ts";

// All data here is synthetic.
const item = (signalId: string): ReviewItem => ({ signalId, playbookId: "p", code: "sh600001", priority: 1, entry: {} as never, exit: {} as never, bars: [] });
const snap = (ids: string[]): AgentSnapshot => ({
  schema: "agent-snapshot/1", date: "2027-02-01", decisionDate: "2027-02-02", state: "UP" as never, market: {} as never,
  items: ids.map(item), playbookSpecs: [],
});
const CFG = "c".repeat(64);
const run = (over: Partial<AgentRecording["run"]> = {}): AgentRecording["run"] => ({
  runId: "r1", role: "AGENT", inputHash: "i", presetHash: "p", harnessVersion: "h", requestedModel: "deepseek-flash",
  responseModels: ["deepseek-flash-2027-01"], usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 },
  costCny: 0.1, outcome: "SUBMITTED", outputHash: "o", ...over,
});
const recOf = (reviews: unknown[], over: Partial<AgentRecording["run"]> = {}): AgentRecording =>
  ({ snapshotHash: "s".repeat(64), agentConfigHash: CFG, reviews: reviews as AgentRecording["reviews"], run: run(over) });
const rv = (signalId: string, action = "CONFIRM", reason = "ok") => ({ signalId, action, reason });
const S = snap(["a", "b"]);

test("validateReviews: exact coverage passes; missing, extra, duplicate fail", () => {
  assert.deepEqual(validateReviews(recOf([rv("a"), rv("b", "VETO")]), S), { ok: true });
  assert.equal(validateReviews(recOf([rv("a")]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), rv("b"), rv("z")]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), rv("a"), rv("b")]), S).ok, false);
  assert.deepEqual(validateReviews(recOf([]), snap([])), { ok: true });
});

test("validateReviews: every field's type and bounds are checked", () => {
  assert.equal(validateReviews(recOf([rv("a"), rv("b", "HOLD")]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), { signalId: "b", action: "CONFIRM", reason: 5 }]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), { signalId: 7, action: "CONFIRM", reason: "x" }]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), null]), S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), rv("b", "CONFIRM", "字".repeat(200))]), S).ok, true);
  assert.equal(validateReviews(recOf([rv("a"), rv("b", "CONFIRM", "字".repeat(201))]), S).ok, false);
  assert.equal(validateReviews({ ...recOf([]), reviews: {} as never }, S).ok, false);
  assert.equal(validateReviews(recOf([rv("a"), rv("b")], { outcome: "NO_SUBMISSION" }), S).ok, false);
});

const records = (...evs: LedgerEvent[]): LedgerRecord[] => evs.map((e, i) => ({ ...e, seq: i, prevHash: "0", hash: String(i) }) as LedgerRecord);
const observed = (agentConfigHash: string, responseModel: string, previous: string | null): LedgerEvent =>
  ({ type: "ModelIdentityObserved", payload: { agentConfigHash, requestedModel: "deepseek-flash", responseModel, date: "2027-02-01", previous } });

test("observeModelIdentity: first, repeat, change, null and per-config scoping", () => {
  const first = observeModelIdentity([], recOf([]), "2027-02-01");
  assert.deepEqual(first, { agentConfigHash: CFG, requestedModel: "deepseek-flash", responseModel: "deepseek-flash-2027-01", date: "2027-02-01", previous: null });
  const log = records(observed(CFG, "deepseek-flash-2027-01", null));
  assert.equal(observeModelIdentity(log, recOf([]), "2027-02-02"), null);
  const changed = observeModelIdentity(log, recOf([], { responseModels: ["deepseek-flash-2027-03"] }), "2027-03-01");
  assert.equal(changed?.responseModel, "deepseek-flash-2027-03");
  assert.equal(changed?.previous, "deepseek-flash-2027-01");
  // Only the last observation of the same config counts; another config's does not.
  const other = records(observed("d".repeat(64), "deepseek-flash-2027-03", null));
  assert.equal(observeModelIdentity(other, recOf([]), "2027-02-01")?.previous, null);
  const flipped = records(observed(CFG, "deepseek-flash-2027-01", null), observed(CFG, "deepseek-flash-2027-03", "deepseek-flash-2027-01"));
  assert.equal(observeModelIdentity(flipped, recOf([]), "2027-04-01")?.previous, "deepseek-flash-2027-03");
});

test("observeModelIdentity: a null or empty responseModels never produces an event", () => {
  assert.equal(observeModelIdentity([], recOf([], { responseModels: null }), "2027-02-01"), null);
  assert.equal(observeModelIdentity([], recOf([], { responseModels: [] }), "2027-02-01"), null);
  const log = records(observed(CFG, "deepseek-flash-2027-01", null));
  assert.equal(observeModelIdentity(log, recOf([], { responseModels: null }), "2027-02-02"), null);
});

test("scriptedAgentPort: deterministic, covers the batch, unknown snapshot is null", () => {
  const h = snapshotHash(S);
  const port = scriptedAgentPort((_c, _s, it) => (it.signalId === "a" ? "VETO" : "CONFIRM"), new Map([[h, S]]));
  const r1 = port.lookup(CFG, h)!, r2 = port.lookup(CFG, h)!;
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.reviews.map((x) => x.action), ["VETO", "CONFIRM"]);
  assert.deepEqual(validateReviews(r1, S), { ok: true });
  assert.equal(port.lookup(CFG, "f".repeat(64)), null);
});

test("agentRecordingsPort: reads a recording, null when absent, typed errors when corrupt", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-port-"));
  try {
    const h = snapshotHash(S), port = agentRecordingsPort(root);
    assert.equal(port.lookup(CFG, h), null);
    const d = join(root, "agent", CFG, h);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "input.json"), canonicalJson(S));
    writeFileSync(join(d, "reviews.json"), JSON.stringify([rv("a"), rv("b")]));
    writeFileSync(join(d, "run.json"), JSON.stringify(run()));
    const got = port.lookup(CFG, h)!;
    assert.equal(got.snapshotHash, h);
    assert.deepEqual(validateReviews(got, S), { ok: true });
    assert.throws(() => port.lookup("nope", h), AgentPortError);
    writeFileSync(join(d, "reviews.json"), "{not json");
    assert.throws(() => port.lookup(CFG, h), AgentPortError);
    writeFileSync(join(d, "reviews.json"), "{}");
    assert.throws(() => port.lookup(CFG, h), AgentPortError);
    writeFileSync(join(d, "reviews.json"), "[]");
    writeFileSync(join(d, "run.json"), JSON.stringify(run({ role: "PROPOSER" })));
    assert.throws(() => port.lookup(CFG, h), AgentPortError);
    writeFileSync(join(d, "run.json"), JSON.stringify(run()));
    writeFileSync(join(d, "input.json"), canonicalJson(snap(["a"])));
    assert.throws(() => port.lookup(CFG, h), AgentPortError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

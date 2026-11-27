import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { LedgerEvent, Outcome, Signal } from "#ledger/types.ts";
import {
  GENESIS_HASH, LedgerExistsError, LedgerIntegrityError, LedgerValidationError, LedgerWriter, readLedger, validateEvent,
} from "#ledger/ledger.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
let n = 0;
function tmpPath(): string {
  const d = mkdtempSync(join(tmpdir(), "ledger-test-"));
  dirs.push(d);
  return join(d, `ledger-${n++}.jsonl`);
}

function sampleSignal(): Signal {
  return {
    signalId: "sig-1", playbookId: "pb-synthetic", playbookHash: "h".repeat(8), code: "sh600000",
    signalDate: "2024-01-02", decisionDate: "2024-01-03", priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 3, stopLossPct: 0.05, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "snap-1", env: "replay",
  };
}
function sampleOutcome(): Outcome {
  return {
    signalId: "sig-1", rulerHash: "r".repeat(8), profile: "base", status: "FILLED", fillModel: "D_OPEN_APPROX",
    entry: { date: "2024-01-03", priceCents: 1001, basis: "OPEN_SLIPPED" },
    exit: { date: "2024-01-05", priceCents: 1050, basis: "OPEN_SLIPPED", reason: "TIME" },
    blockedDays: 0, corporateActionFactor: 1, r: 0.04, b: 0.01, a: 0.03, tags: ["synthetic"],
    touchedDates: ["2024-01-03", "2024-01-05"],
  };
}

test("records chain from the genesis hash and read back identically", () => {
  const p = tmpPath();
  const w = LedgerWriter.create(p);
  const r1 = w.append({ type: "SignalEmitted", payload: sampleSignal() });
  const r2 = w.append({ type: "OutcomeSettled", payload: sampleOutcome() });
  w.commit();
  assert.equal(r1.seq, 1);
  assert.equal(r1.prevHash, GENESIS_HASH);
  assert.equal(r2.prevHash, r1.hash);
  assert.equal(r1.hash, sha256Hex(GENESIS_HASH + canonicalJson({ seq: 1, type: "SignalEmitted", payload: sampleSignal() })));
  assert.equal(w.head, r2.hash);
  assert.deepEqual(readLedger(p), [r1, r2]);
});

test("an invalid payload is rejected and nothing is written", () => {
  const w = LedgerWriter.create(tmpPath());
  const bad = { ...sampleSignal(), env: "real" };
  assert.throws(() => w.append({ type: "SignalEmitted", payload: bad as never }), LedgerValidationError);
  assert.equal(w.head, GENESIS_HASH);
});

test("the contracts reject extra fields, bad tuples and unknown types, and accept nullable fields", () => {
  const sig = { ...sampleSignal(), decisionDate: null, entry: { mode: "PASSIVE_LIMIT" as const, limitCents: 990 } };
  validateEvent({ type: "SignalEmitted", payload: sig });
  validateEvent({ type: "OutcomeSettled", payload: { ...sampleOutcome(), status: "MISSING", fillModel: null, entry: null, exit: null, r: null, b: null, a: null, touchedDates: null } });
  assert.throws(() => validateEvent({ type: "SignalEmitted", payload: { ...sampleSignal(), extra: 1 } as never }), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "SignalEmitted", payload: { ...sampleSignal(), entry: { mode: "PASSIVE_LIMIT", upperBoundCents: 1 } } as never }), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "OutcomeSettled", payload: { ...sampleOutcome(), touchedDates: ["2024-01-03"] } as never }), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "OutcomeSettled", payload: { ...sampleOutcome(), tags: [1] } as never }), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "Nope", payload: {} } as never), LedgerValidationError);
  assert.throws(() => validateEvent({ type: "OutcomeSettled", payload: sampleSignal() } as never), LedgerValidationError);
});

test("every event type with a valid payload passes validation", () => {
  const events: LedgerEvent[] = [
    { type: "RunStarted", payload: { runId: "r", rulerId: "e0", rulerHash: "x", datasetHash: "d", dataCertified: false, env: "replay", profile: "base", start: "2024-01-02", end: "2024-01-31", sources: [{ playbookId: "p", playbookHash: "h" }] } },
    { type: "SignalRejected", payload: { playbookId: "p", playbookHash: "h", code: "sz000001", signalDate: "2024-01-02", reason: "halted" } },
    { type: "PlaybookDayScored", payload: { playbookId: "p", playbookHash: "h", decisionDate: "2024-01-03", profile: "base", status: "SCORED", score: 0.1, selected: ["sig-1"] } },
    { type: "ArmDayScored", payload: { armId: "a", decisionDate: "2024-01-03", profile: "base", state: "UNKNOWN", status: "INCOMPLETE", score: null, components: [{ playbookId: "p", share: 1, score: null }] } },
    { type: "RunCompleted", payload: { signals: 1, rejected: 0, settled: 1, pending: 0, dayScores: 2 } },
  ];
  for (const e of events) validateEvent(e);
});

function writeThree(p: string): void {
  const w = LedgerWriter.create(p);
  w.append({ type: "SignalEmitted", payload: sampleSignal() });
  w.append({ type: "OutcomeSettled", payload: sampleOutcome() });
  w.append({ type: "RunCompleted", payload: { signals: 1, rejected: 0, settled: 1, pending: 0, dayScores: 0 } });
  w.commit();
}

test("tampering is detected at the first broken record", () => {
  const p = tmpPath();
  writeThree(p);
  const lines = readFileSync(p, "utf8").split("\n");
  lines[1] = lines[1]!.replace('"priceCents":1001', '"priceCents":1002');
  assert.notEqual(lines[1], readFileSync(p, "utf8").split("\n")[1]);
  writeFileSync(p, lines.join("\n"));
  assert.throws(() => readLedger(p), (e: unknown) => e instanceof LedgerIntegrityError && /seq 2/.test(e.message));
});

test("a dropped record breaks the sequence", () => {
  const p = tmpPath();
  writeThree(p);
  const lines = readFileSync(p, "utf8").split("\n");
  writeFileSync(p, [lines[0], lines[2], ""].join("\n"));
  assert.throws(() => readLedger(p), (e: unknown) => e instanceof LedgerIntegrityError && /seq 2/.test(e.message));
});

test("an existing ledger is never overwritten and abort leaves nothing", () => {
  const p = tmpPath();
  writeThree(p);
  const before = readFileSync(p, "utf8");
  assert.throws(() => LedgerWriter.create(p), LedgerExistsError);
  assert.equal(readFileSync(p, "utf8"), before);
  const q = tmpPath();
  const w = LedgerWriter.create(q);
  w.append({ type: "SignalEmitted", payload: sampleSignal() });
  assert.equal(existsSync(q), false);
  assert.equal(existsSync(q + ".tmp"), true);
  w.abort();
  assert.equal(existsSync(q), false);
  assert.equal(existsSync(q + ".tmp"), false);
});

test("identical input produces byte-identical ledgers", () => {
  const a = tmpPath(), b = tmpPath();
  writeThree(a);
  writeThree(b);
  assert.equal(readFileSync(a, "utf8"), readFileSync(b, "utf8"));
});

function editLine(p: string, idx: number, f: (rec: Record<string, unknown>) => void): void {
  const lines = readFileSync(p, "utf8").split("\n");
  const rec = JSON.parse(lines[idx]!) as Record<string, unknown>;
  f(rec);
  lines[idx] = JSON.stringify(rec);
  writeFileSync(p, lines.join("\n"));
}

test("a record missing payload or type is an integrity error naming the seq", () => {
  const p = tmpPath();
  writeThree(p);
  editLine(p, 1, (r) => { delete r["payload"]; });
  assert.throws(() => readLedger(p), (e: unknown) => e instanceof LedgerIntegrityError && /seq 2/.test(e.message));
  const q = tmpPath();
  writeThree(q);
  editLine(q, 1, (r) => { delete r["type"]; });
  assert.throws(() => readLedger(q), (e: unknown) => e instanceof LedgerIntegrityError && /seq 2/.test(e.message));
});

test("a record with an extra key is an integrity error naming the seq", () => {
  const p = tmpPath();
  writeThree(p);
  editLine(p, 0, (r) => { r["foo"] = 1; });
  assert.throws(() => readLedger(p), (e: unknown) => e instanceof LedgerIntegrityError && /seq 1/.test(e.message));
});

test("append returns a record isolated from later caller mutation", () => {
  const w = LedgerWriter.create(tmpPath());
  const sig = sampleSignal();
  const rec = w.append({ type: "SignalEmitted", payload: sig });
  sig.priority = 99;
  assert.equal((rec.payload as Signal).priority, 1);
  w.abort();
});

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArmRegistered, MarketStateLabeled, PlaybookRegistered } from "#ledger/types.ts";
import { LedgerValidationError, LedgerWriter, readLedger } from "#ledger/ledger.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
let n = 0;
function tmpPath(): string {
  const d = mkdtempSync(join(tmpdir(), "ledger-e1-test-"));
  dirs.push(d);
  return join(d, `ledger-${n++}.jsonl`);
}

const labeled: MarketStateLabeled = { date: "2025-03-03", state: "REPAIR", candidate: "HOLD", ruleVersion: "state-rules-v1:abc" };
const reg: PlaybookRegistered = { playbookId: "X-D", playbookHash: "h", family: "R05", title: "t", sources: ["P0980"], dataTier: "D",
  allowedStates: ["REPAIR"], lifecycle: "shadow", batchId: "batch-1", batchHash: "bh" };
const arm: ArmRegistered = { armId: "arm:literal", kind: "LITERAL", shares: [{ state: "REPAIR", playbookId: "X-D", share: 1 }], holdDays: null };

test("the three E1 events append and read back", () => {
  const p = tmpPath(), w = LedgerWriter.create(p);
  for (const e of [{ type: "MarketStateLabeled", payload: labeled }, { type: "PlaybookRegistered", payload: reg },
    { type: "ArmRegistered", payload: arm }] as const) w.append(e);
  w.commit();
  assert.deepEqual(readLedger(p).map((r) => r.type), ["MarketStateLabeled", "PlaybookRegistered", "ArmRegistered"]);
});

test("invalid E1 payloads are rejected", () => {
  const w = LedgerWriter.create(tmpPath());
  assert.throws(() => w.append({ type: "PlaybookRegistered", payload: { ...reg, lifecycle: "live" } as never }), LedgerValidationError);
  assert.throws(() => w.append({ type: "ArmRegistered", payload: { ...arm, shares: [{ state: "REPAIR", playbookId: "X-D", share: 1.5 }] } }), LedgerValidationError);
  assert.throws(() => w.append({ type: "MarketStateLabeled", payload: { ...labeled, candidate: "MAYBE" } as never }), LedgerValidationError);
  assert.throws(() => w.append({ type: "PlaybookRegistered", payload: { ...reg, sources: ["p980"] } }), LedgerValidationError);
});

test("the new subpath imports resolve", async () => {
  const missing = "#features/does-not-exist.ts";
  await assert.rejects(import(missing), /Cannot find module|ERR_MODULE_NOT_FOUND/);
});

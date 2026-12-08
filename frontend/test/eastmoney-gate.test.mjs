import test from "node:test";
import assert from "node:assert/strict";
import { createPoolGate } from "../eastmoney-gate.mjs";

test("the gate refuses without asking while cooling, and opens again after ten minutes", async () => {
  let clock = Date.parse("2026-12-08T10:30:00+08:00");
  let calls = 0;
  const gate = createPoolGate({ now: () => new Date(clock) });
  assert.equal(gate.coolingUntil(), null);
  await assert.rejects(gate.run(async () => { calls++; throw new Error("timeout"); }), /timeout/);
  assert.equal(calls, 1);
  assert.equal(gate.coolingUntil().toISOString(), new Date(clock + 600_000).toISOString());
  clock += 599_000;
  await assert.rejects(gate.run(async () => { calls++; return "x"; }), (error) => error.code === "POOL_COOLING");
  assert.equal(calls, 1, "nothing is asked while cooling");
  clock += 1_000;
  assert.equal(gate.coolingUntil(), null);
  assert.equal(await gate.run(async () => { calls++; return "pool"; }), "pool");
  assert.equal(calls, 2);
});

test("a task that succeeds leaves the gate open", async () => {
  const gate = createPoolGate({ now: () => new Date("2026-12-08T02:30:00Z") });
  assert.deepEqual(await gate.run(async () => ({ total: 3 })), { total: 3 });
  assert.equal(gate.coolingUntil(), null);
});

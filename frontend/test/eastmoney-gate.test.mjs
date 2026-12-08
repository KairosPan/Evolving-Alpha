import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPoolGate, poolGateStateIn } from "../eastmoney-gate.mjs";
import { createStore } from "../workbench-store.mjs";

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

// A state kept in memory the way the cache file keeps it between processes.
const memoryState = () => {
  let saved = null;
  return { read: () => saved, write: (value) => { saved = structuredClone(value); }, peek: () => saved };
};

test("the cool-down is kept in the state, so a restarted gate still waits it out", async () => {
  const clock = Date.parse("2026-12-08T10:30:00+08:00");
  const state = memoryState();
  const first = createPoolGate({ now: () => new Date(clock), state });
  await assert.rejects(first.run(async () => { throw new Error("timeout"); }), /timeout/);
  let calls = 0;
  const restarted = createPoolGate({ now: () => new Date(clock + 60_000), state });
  assert.equal(restarted.coolingUntil().toISOString(), new Date(clock + 600_000).toISOString());
  await assert.rejects(restarted.run(async () => { calls++; }), (error) => error.code === "POOL_COOLING");
  assert.equal(calls, 0, "the restarted gate asks nothing while the old cool-down runs");
});

test("a cool-down in the state ends no later than one starting now", () => {
  const clock = Date.parse("2026-12-08T10:30:00+08:00");
  const state = memoryState();
  state.write({ v: 1, asks: [], coolUntil: clock + 86_400_000 });
  const gate = createPoolGate({ now: () => new Date(clock), state });
  assert.equal(gate.coolingUntil().toISOString(), new Date(clock + 600_000).toISOString());
});

test("at most three asks a minute: the fourth waits until the first is a minute old", async () => {
  let clock = Date.parse("2026-12-08T10:30:00+08:00");
  const waits = [];
  const asked = [];
  const gate = createPoolGate({
    now: () => new Date(clock),
    sleep: async (ms) => { waits.push(ms); clock += ms; },
  });
  for (let i = 0; i < 3; i++) {
    await gate.run(async () => { asked.push(clock); });
    clock += 5_000;
  }
  assert.deepEqual(waits, []);
  await gate.run(async () => { asked.push(clock); });
  assert.deepEqual(waits, [45_000], "waits until the first ask (15 s ago) is a minute old");
  assert.equal(asked[3] - asked[0], 60_000);
});

test("asks made by another process count toward the minute", async () => {
  const clock = Date.parse("2026-12-08T10:30:00+08:00");
  const state = memoryState();
  state.write({ v: 1, asks: [clock - 30_000, clock - 20_000, clock - 10_000], coolUntil: 0 });
  const waits = [];
  const gate = createPoolGate({ now: () => new Date(clock), state, sleep: async (ms) => { waits.push(ms); } });
  // The clock does not move: still no room after waiting, so it gives up without asking or cooling.
  let calls = 0;
  await assert.rejects(gate.run(async () => { calls++; }), (error) => error.code === "POOL_BUSY");
  assert.equal(calls, 0);
  assert.equal(waits[0], 30_000);
  assert.equal(gate.coolingUntil(), null, "a full minute is not the source failing");
});

test("one ask at a time: a second waits for the first to finish", async () => {
  const gate = createPoolGate({ now: () => new Date("2026-12-08T02:30:00Z") });
  let open = 0, most = 0;
  const task = async () => {
    open++; most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open--;
    return "pool";
  };
  assert.deepEqual(await Promise.all([gate.run(task), gate.run(task)]), ["pool", "pool"]);
  assert.equal(most, 1);
});

test("a state that cannot be read or written does not stop the gate", async () => {
  const broken = { read: () => { throw new Error("disk"); }, write: () => { throw new Error("disk"); } };
  const gate = createPoolGate({ now: () => new Date("2026-12-08T02:30:00Z"), state: broken });
  assert.equal(await gate.run(async () => "pool"), "pool");
  await assert.rejects(gate.run(async () => { throw new Error("timeout"); }), /timeout/);
  assert.ok(gate.coolingUntil() instanceof Date, "cools in memory all the same");
});

test("in a store the gate keeps pool-gate.json, and a broken file is read as nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-gate-"));
  const T0 = Date.parse("2026-12-08T10:30:00+08:00");
  const state = poolGateStateIn(() => createStore({ dir }));
  const gate = createPoolGate({ now: () => new Date(T0), state });
  await gate.run(async () => "pool");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "pool-gate.json"), "utf8")), { v: 1, asks: [T0], coolUntil: 0 });
  writeFileSync(join(dir, "pool-gate.json"), "{ half a fi");
  assert.equal(await gate.run(async () => "again"), "again");
  createStore({ dir }).writeJson("pool-gate.json", { v: 1, asks: ["soon", -5], coolUntil: "never" });
  assert.equal(gate.coolingUntil(), null);
  assert.equal(await gate.run(async () => "third"), "third");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "pool-gate.json"), "utf8")).asks, [T0]);
});

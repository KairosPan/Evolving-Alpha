import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZzshareGate, zzshareGateStateIn } from "../zzshare-gate.mjs";
import { createStore } from "../workbench-store.mjs";

// 2026-12-16 15:40 Beijing.
const T0 = Date.parse("2026-12-16T15:40:00+08:00");
const memoryState = () => {
  let saved = null;
  return { read: () => saved, write: (value) => { saved = structuredClone(value); }, peek: () => saved };
};
function rig({ state = memoryState(), start = T0 } = {}) {
  const clock = { at: start };
  const sleeps = [];
  const gate = createZzshareGate({
    now: () => new Date(clock.at),
    state,
    sleep: async (ms) => { sleeps.push(ms); clock.at += ms; },
  });
  return { clock, sleeps, gate, state };
}
const ok = async () => "ok";
const fail = (status) => async () => { throw Object.assign(new Error("bad"), status ? { status } : {}); };

test("two asks closer than 3.5 seconds: the second waits out the difference", async () => {
  const { clock, sleeps, gate } = rig();
  assert.equal(await gate.run(ok), "ok");
  clock.at += 1000;
  assert.equal(await gate.run(ok), "ok");
  assert.deepEqual(sleeps, [2500]);
});

test("the 41st ask of a Beijing day is refused without asking", async () => {
  const { clock, gate } = rig();
  for (let i = 0; i < 40; i++) { await gate.run(ok); clock.at += 4000; }
  let called = false;
  await assert.rejects(gate.run(async () => { called = true; }), { code: "ZZ_DAY_FULL" });
  assert.equal(called, false);
  // The next Beijing day starts a fresh count.
  clock.at = Date.parse("2026-12-17T00:00:10+08:00");
  assert.equal(await gate.run(ok), "ok");
});

test("a failure cools the gate for 30 minutes: nothing is asked meanwhile", async () => {
  const { clock, gate } = rig();
  await assert.rejects(gate.run(fail()), /bad/);
  clock.at += 29 * 60_000;
  let called = false;
  await assert.rejects(gate.run(async () => { called = true; }), { code: "ZZ_COOLING" });
  assert.equal(called, false);
  clock.at += 61_000;
  assert.equal(await gate.run(ok), "ok");
});

test("three failures in a day stop the gate until the next Beijing day", async () => {
  const { clock, gate } = rig();
  for (let i = 0; i < 3; i++) {
    await assert.rejects(gate.run(fail()), /bad/);
    clock.at += 31 * 60_000;
  }
  await assert.rejects(gate.run(ok), { code: "ZZ_STOPPED" });
  assert.equal(gate.status().stopped, true);
  clock.at = Date.parse("2026-12-17T08:40:00+08:00");
  assert.equal(await gate.run(ok), "ok");
});

test("a 406 stops the gate for the day at once", async () => {
  const { clock, gate } = rig();
  await assert.rejects(gate.run(fail(406)), /bad/);
  clock.at += 3 * 3_600_000;
  await assert.rejects(gate.run(ok), { code: "ZZ_STOPPED" });
});

test("the count and the cool-down are kept in the cache file: a restarted gate goes on from them", async () => {
  const store = createStore({ dir: mkdtempSync(join(tmpdir(), "zz-gate-")) });
  const state = zzshareGateStateIn(() => store);
  const first = rig({ state });
  await first.gate.run(ok);
  await assert.rejects(first.gate.run(fail()), /bad/);
  const saved = store.readJson("zzshare-gate.json", null);
  assert.equal(saved.day, "2026-12-16");
  assert.equal(saved.asks, 2);
  assert.equal(saved.failures, 1);
  const again = rig({ state, start: first.clock.at + 60_000 });
  await assert.rejects(again.gate.run(ok), { code: "ZZ_COOLING" });
  assert.equal(again.gate.status().asks, 2);
});

test("asks go one at a time", async () => {
  const { gate } = rig();
  let inside = 0, most = 0;
  const task = async () => { inside++; most = Math.max(most, inside); await new Promise((r) => setImmediate(r)); inside--; return 1; };
  await Promise.all([gate.run(task), gate.run(task), gate.run(task)]);
  assert.equal(most, 1);
});

test("two gates on one state keep the spacing between them, also after a wait", async () => {
  const state = memoryState();
  const clock = { at: T0 };
  const otherAsks = [];
  let other;
  let first = true;
  const mine = createZzshareGate({ now: () => new Date(clock.at), state, sleep: async (ms) => {
    // While this one sleeps, the other process asks.
    if (first) { first = false; await other.run(async () => { otherAsks.push(clock.at); }); }
    clock.at += ms;
  } });
  other = createZzshareGate({ now: () => new Date(clock.at), state, sleep: async (ms) => { clock.at += ms; } });
  await other.run(async () => { otherAsks.push(clock.at); });
  clock.at += 1000;
  const asked = [];
  await mine.run(async () => { asked.push(clock.at); });
  assert.equal(otherAsks.length, 2);
  assert.ok(asked[0] - otherAsks[1] >= 3500, `${asked[0] - otherAsks[1]}`);
});

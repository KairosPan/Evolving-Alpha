import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuoteGate, QUOTE_GATE_FILE } from "../quote-gate.mjs";
import { createStore } from "../workbench-store.mjs";

const T0 = Date.parse("2026-12-18T15:10:00+08:00");

test("the quote gate lets three reads a minute through; the fourth waits until the first is a minute old", async () => {
  let clock = T0;
  const waits = [];
  const asked = [];
  const gate = createQuoteGate({ now: () => new Date(clock), sleep: async (ms) => { waits.push(ms); clock += ms; } });
  for (let i = 0; i < 3; i++) {
    await gate.run(async () => { asked.push(clock); });
    clock += 10_000;
  }
  assert.deepEqual(waits, []);
  await gate.run(async () => { asked.push(clock); });
  assert.deepEqual(waits, [30_000]);
  assert.equal(asked[3] - asked[0], 60_000);
});

test("a failed read cools the quote gate for ten minutes, and nothing is sent meanwhile", async () => {
  let clock = T0;
  let calls = 0;
  const gate = createQuoteGate({ now: () => new Date(clock) });
  await assert.rejects(gate.run(async () => { calls++; throw new Error("timeout"); }), /timeout/);
  assert.equal(gate.coolingUntil().getTime(), T0 + 600_000);
  clock += 599_000;
  await assert.rejects(gate.run(async () => { calls++; }), (error) => error.code === "POOL_COOLING" && /腾讯报价/.test(error.message));
  assert.equal(calls, 1);
  clock += 1_000;
  assert.equal(await gate.run(async () => { calls++; return "quotes"; }), "quotes");
  assert.equal(calls, 2);
});

test("the quote gate keeps quote-gate.json in the cache directory, and two gates there count together", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quote-gate-"));
  const getStore = () => createStore({ dir });
  const clock = T0;
  const first = createQuoteGate({ getStore, now: () => new Date(clock), sleep: async () => {} });
  for (let i = 0; i < 3; i++) await first.run(async () => "quotes");
  assert.equal(QUOTE_GATE_FILE, "quote-gate.json");
  assert.deepEqual(readdirSync(dir), ["quote-gate.json"], "its own file, no other gate's");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "quote-gate.json"), "utf8")), { v: 1, asks: [T0, T0, T0], coolUntil: 0 });
  // Another process on the same machine: the minute is full, and the clock does not move.
  const second = createQuoteGate({ getStore, now: () => new Date(clock), sleep: async () => {} });
  let calls = 0;
  await assert.rejects(second.run(async () => { calls++; }), (error) => error.code === "POOL_BUSY" && /腾讯报价/.test(error.message));
  assert.equal(calls, 0);
});

test("a failure in one process cools the other's quote gate too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quote-gate-"));
  const getStore = () => createStore({ dir });
  const first = createQuoteGate({ getStore, now: () => new Date(T0) });
  await assert.rejects(first.run(async () => { throw new Error("HTTP 501"); }), /501/);
  const second = createQuoteGate({ getStore, now: () => new Date(T0 + 60_000) });
  assert.equal(second.coolingUntil().getTime(), T0 + 600_000);
  let calls = 0;
  await assert.rejects(second.run(async () => { calls++; }), (error) => error.code === "POOL_COOLING");
  assert.equal(calls, 0);
});

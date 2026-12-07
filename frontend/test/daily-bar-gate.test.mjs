import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyBarGate, gateStateIn } from "../daily-bar-gate.mjs";
import { fetchDailyBars } from "../market-provider.mjs";
import { createStore } from "../workbench-store.mjs";

const MIN = 60_000;
const T0 = Date.parse("2026-12-07T07:05:00Z"); // 15:05 in Beijing
function clock(start = T0) {
  let time = start;
  return { now: () => time, advance: (ms) => { time += ms; } };
}
const fresh = () => join(mkdtempSync(join(tmpdir(), "wb-gate-")), "cache");
const KLINE = JSON.stringify({ code: 0, data: { sh600519: { qfqday: [["2026-12-04", "10", "11", "12", "9", "1000"]] } } });
const answering = (status, body = KLINE) => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return new Response(body, { status }); };
  return { calls, fetchImpl };
};

test("reads are admitted up to the budget of the window, then held until the oldest one leaves it", () => {
  const time = clock();
  const gate = createDailyBarGate({ maxReads: 3, windowMs: 60 * MIN, now: time.now });
  assert.deepEqual(gate.admit(), { ok: true });
  time.advance(10 * MIN);
  assert.deepEqual([gate.admit(), gate.admit()], [{ ok: true }, { ok: true }]);
  assert.deepEqual(gate.admit(), { ok: false, reason: "budget", until: T0 + 60 * MIN });
  assert.equal(gate.status().reads, 3, "a read that was held is not counted");
  time.advance(50 * MIN - 1);
  assert.equal(gate.admit().ok, false);
  time.advance(1);
  assert.deepEqual(gate.admit(), { ok: true }, "the first read is an hour old: one place is free");
  assert.deepEqual(gate.admit(), { ok: false, reason: "budget", until: T0 + 70 * MIN });
});

test("a refusal stops every read for the cool-down, whatever is left of the budget", () => {
  const time = clock();
  const gate = createDailyBarGate({ maxReads: 40, windowMs: 60 * MIN, cooldownMs: 40 * MIN, now: time.now });
  gate.admit();
  gate.refuse();
  assert.deepEqual(gate.admit(), { ok: false, reason: "refused", until: T0 + 40 * MIN });
  time.advance(40 * MIN - 1);
  assert.equal(gate.admit().ok, false);
  time.advance(1);
  assert.deepEqual(gate.admit(), { ok: true });
  assert.deepEqual(gate.status(), { reads: 2, refusedUntil: T0 + 40 * MIN });
});

test("the defaults are 40 reads an hour and 40 minutes after a refusal", () => {
  const time = clock();
  const gate = createDailyBarGate({ now: time.now });
  for (let i = 0; i < 40; i += 1) assert.equal(gate.admit().ok, true, `read ${i + 1}`);
  assert.deepEqual(gate.admit(), { ok: false, reason: "budget", until: T0 + 60 * MIN });
  gate.refuse();
  assert.equal(gate.admit().until, T0 + 40 * MIN);
});

test("what the gate knows is kept: a new gate over the same file goes on from there, as after a restart", () => {
  const dir = fresh();
  const time = clock();
  const options = { maxReads: 2, windowMs: 60 * MIN, cooldownMs: 40 * MIN, now: time.now };
  const first = createDailyBarGate({ ...options, state: gateStateIn(() => createStore({ dir })) });
  first.admit();
  first.admit();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "daily-gate.json"), "utf8")), { v: 1, reads: [T0, T0], refusedUntil: 0 });
  const second = createDailyBarGate({ ...options, state: gateStateIn(() => createStore({ dir })) });
  assert.deepEqual(second.admit(), { ok: false, reason: "budget", until: T0 + 60 * MIN });
  second.refuse();
  // Two workbenches on one machine count together: the first sees what the second did.
  time.advance(61 * MIN);
  assert.deepEqual(first.admit(), { ok: true }, "an hour on, the budget and the cool-down are both over");
  const third = createDailyBarGate({ ...options, state: gateStateIn(() => createStore({ dir })) });
  assert.equal(third.status().reads, 1);
});

test("a refusal by one process holds the others", () => {
  const dir = fresh();
  const time = clock();
  const state = () => gateStateIn(() => createStore({ dir }));
  const one = createDailyBarGate({ now: time.now, state: state() }), other = createDailyBarGate({ now: time.now, state: state() });
  one.refuse();
  assert.deepEqual(other.admit(), { ok: false, reason: "refused", until: T0 + 40 * MIN });
});

test("a state file that cannot be read or written does not stop the gate: it counts in memory", () => {
  const time = clock();
  const broken = { read: () => { throw new Error("EACCES"); }, write: () => { throw new Error("EACCES"); } };
  const gate = createDailyBarGate({ maxReads: 1, now: time.now, state: broken });
  assert.deepEqual(gate.admit(), { ok: true });
  assert.equal(gate.admit().ok, false);
  // A file with something else in it is ignored and replaced by the next write.
  const dir = fresh();
  createStore({ dir }).writeJson("daily-gate.json", { v: 1, reads: ["soon", -5, T0 + 99 * MIN], refusedUntil: "never" });
  const kept = createDailyBarGate({ maxReads: 1, now: time.now, state: gateStateIn(() => createStore({ dir })) });
  assert.deepEqual(kept.status(), { reads: 0, refusedUntil: 0 }, "nothing in it is a read of the last hour");
  writeFileSync(join(dir, "daily-gate.json"), "{ half a fi");
  assert.deepEqual(kept.admit(), { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "daily-gate.json"), "utf8")).reads, [T0]);
});

test("reading the state creates nothing", () => {
  const dir = fresh();
  const gate = createDailyBarGate({ state: gateStateIn(() => createStore({ dir })) });
  gate.status();
  assert.equal(existsSync(dir), false);
});

test("a budget or a time that is not a positive number is refused", () => {
  for (const options of [{ maxReads: 0 }, { maxReads: 1.5 }, { windowMs: 0 }, { cooldownMs: -1 }, { windowMs: Infinity }])
    assert.throws(() => createDailyBarGate(options), RangeError, JSON.stringify(options));
});

// ---- the gate at the one door to the daily-bar source ----

test("a daily-bar read goes through the gate: counted when sent, not sent when held", async () => {
  const time = clock();
  const gate = createDailyBarGate({ maxReads: 1, now: time.now });
  const source = answering(200);
  assert.equal((await fetchDailyBars("sh600519", { fetchImpl: source.fetchImpl, gate })).bars.length, 1);
  await assert.rejects(fetchDailyBars("sh600519", { fetchImpl: source.fetchImpl, gate }),
    (error) => error.code === "PROVIDER_PAUSED" && error.until === T0 + 60 * MIN && /读得够多/.test(error.message));
  assert.equal(source.calls.length, 1, "the held read never reached the source");
});

test("an HTTP error from the source starts the cool-down; nothing more is sent until it is over", async () => {
  const time = clock();
  const gate = createDailyBarGate({ now: time.now });
  const refusing = answering(501, "");
  await assert.rejects(fetchDailyBars("sh600519", { fetchImpl: refusing.fetchImpl, gate }), (error) => error.code === "PROVIDER_HTTP_ERROR");
  await assert.rejects(fetchDailyBars("sz000001", { fetchImpl: refusing.fetchImpl, gate }),
    (error) => error.code === "PROVIDER_PAUSED" && error.until === T0 + 40 * MIN && /拒绝/.test(error.message));
  assert.equal(refusing.calls.length, 1);
  time.advance(40 * MIN);
  const back = answering(200);
  assert.equal((await fetchDailyBars("sh600519", { fetchImpl: back.fetchImpl, gate })).bars.length, 1);
});

test("a read that fails some other way is counted but starts no cool-down", async () => {
  const time = clock();
  const gate = createDailyBarGate({ now: time.now });
  await assert.rejects(fetchDailyBars("sh600519", { fetchImpl: async () => { throw new Error("socket hang up"); }, gate }));
  await assert.rejects(fetchDailyBars("sh600519", { fetchImpl: answering(200, "not json").fetchImpl, gate }));
  assert.deepEqual(gate.status(), { reads: 2, refusedUntil: 0 });
});

test("a symbol that is not one is refused before the gate counts anything", async () => {
  const gate = createDailyBarGate({ now: clock().now });
  await assert.rejects(fetchDailyBars("600519", { fetchImpl: answering(200).fetchImpl, gate }), (error) => error.code === "INVALID_SYMBOL");
  assert.equal(gate.status().reads, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCycleService } from "../cycle-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";

async function serve(t, options) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("GET /api/cycle answers the cycle snapshot, creates no data directory, and takes no other method", async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), "cycle-route-")), "data");
  const cycle = createCycleService({
    now: () => new Date("2026-12-07T02:30:00Z"),
    strongest: { snapshot: async () => ({ state: "unavailable", date: null, groups: [] }) },
    market: { quotes: async () => ({ quotes: [] }) },
    fetchPoolImpl: async () => ({ total: 3, quoteDate: "2026-12-07", stocks: [] }),
    fetchUpPoolImpl: async () => { throw new Error("none"); },
  });
  const base = await serve(t, { cycle, store: createStore({ dir }), cache: createStore({ dir: join(dir, "..", "cache") }) });
  const res = await fetch(`${base}/api/cycle`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.date, "2026-12-07");
  assert.deepEqual(body.limitDown, { count: 3 });
  assert.equal(body.reading.stage, null);
  assert.equal(existsSync(dir), false);
  assert.equal((await fetch(`${base}/api/cycle`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/cycle?x=1`)).status, 400);
});

test("one failing pool request cools every Eastmoney pool", async (t) => {
  let marketCalls = 0;
  const base = await serve(t, {
    now: () => new Date("2026-12-07T02:30:00Z"),
    market: { quotes: async () => ({ quotes: [] }) },
    poolFetchers: {
      up: async () => { throw new Error("no answer"); },
      market: async () => { marketCalls++; return { total: 1, quoteDate: "2026-12-07", stocks: [] }; },
    },
  });
  assert.equal((await fetch(`${base}/api/market/strongest`)).status, 200);
  const body = await (await fetch(`${base}/api/cycle`)).json();
  assert.equal(marketCalls, 0, "nothing more is asked of Eastmoney while it cools");
  assert.ok(body.notes.some((note) => /东方财富没回应，10:40 后再试/.test(note)), body.notes.join(" | "));
});

test("with followMarket the server hands the cycle reading to the mode every three minutes in the session; by default it does not", async (t) => {
  const looks = [];
  const cycle = { snapshot: async () => ({ dataAt: "2026-12-07T02:29:30.000Z", reading: { stage: "退潮", because: "亏钱效应，高标回落。" } }) };
  const mode = { follow: async (input) => { looks.push(input); return { switched: false, to: null }; }, close() {} };
  const at = new Date("2026-12-07T02:30:00Z"); // 10:30 in Beijing, a Monday
  await serve(t, { cycle, mode, now: () => at, followMarket: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(looks, [{ stage: "退潮", because: "亏钱效应，高标回落。", at, dataAt: "2026-12-07T02:29:30.000Z" }]);

  const quiet = [];
  await serve(t, { cycle, mode: { follow: async (input) => { quiet.push(input); }, close() {} }, now: () => at });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(quiet, []);

  const lunch = [];
  await serve(t, { cycle, mode: { follow: async (input) => { lunch.push(input); }, close() {} }, now: () => new Date("2026-12-07T04:00:00Z"), followMarket: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(lunch, [], "not in the lunch break");
});

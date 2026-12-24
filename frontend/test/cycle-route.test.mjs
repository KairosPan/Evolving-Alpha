import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCycleService } from "../cycle-service.mjs";
import { appendLook } from "../look-log.mjs";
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

test("after a restart the four days before come from the looks on disk: no pool of theirs is asked for", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cycle-kept-")), store = createStore({ dir: join(dir, "data") }), asked = [];
  const closes = { "2026-12-04": 7, "2026-12-03": 6, "2026-12-02": 5, "2026-12-01": 4 };
  for (const [date, streak] of Object.entries(closes)) appendLook(store, {
    v: 1, id: date, date, at: `${date}T07:05:00.000Z`, kind: "board", trigger: "key", keyTime: "15:00", attempt: 1, complete: true, missing: [], notes: [],
    auction: null, snapshot: { limitUp: { count: 30 + streak } }, judged: null, members: [{ symbol: "sh600001", name: "甲", streak, industry: "通信" }],
  });
  const base = await serve(t, {
    now: () => new Date("2026-12-07T02:30:00Z"),
    market: { quotes: async () => ({ quotes: [] }) },
    store, cache: createStore({ dir: join(dir, "cache") }),
    // Today's pool is there; the first of the others to fail cools the source, so one ask more would already show.
    poolFetchers: {
      up: async (day) => {
        asked.push(day);
        if (day !== "20261207") throw new Error("no answer");
        const stock = { symbol: "sz000002", name: "乙", changePercent: 10, streak: 1, brokenCount: 0, firstSealTime: null, industry: "其他" };
        return { total: 1, received: 1, truncated: false, quoteDate: "2026-12-07", stocks: [stock] };
      },
      market: async () => { throw new Error("no answer"); },
    },
  });
  const body = await (await fetch(`${base}/api/cycle`)).json();
  assert.deepEqual(body.history, Object.entries(closes).map(([date, streak]) => ({ date, limitUp: 30 + streak, maxHeight: streak })));
  assert.deepEqual(asked, ["20261207"]);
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
  assert.ok(body.notes.some((note) => /涨停池的来源都没回应，10:40 后再试/.test(note)), body.notes.join(" | "));
});

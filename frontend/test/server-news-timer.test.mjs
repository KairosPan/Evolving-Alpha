import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchServer } from "../server.mjs";

const NO_POOLS = { up: async () => { throw new Error("no pool in tests"); }, market: async () => { throw new Error("no pool in tests"); } };
const listen = (server) => new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const close = (server) => new Promise((resolve) => server.close(resolve));
const stub = (calls) => ({ start: () => calls.push("start"), stop: () => calls.push("stop"), view: async () => ({}) });

test("autoNews starts the news timer when the server listens and stops it when it closes", async () => {
  const calls = [];
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, autoNews: true, news: stub(calls) });
  await listen(server);
  assert.deepEqual(calls, ["start"]);
  await close(server);
  assert.deepEqual(calls, ["start", "stop"]);
});

test("without autoNews no timer is started", async () => {
  const calls = [];
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, news: stub(calls) });
  await listen(server);
  await close(server);
  assert.deepEqual(calls, []);
});

// ---- the live lines join the tracked ----

const memStore = () => ({
  files: {},
  readJson(name, fallback) { return name in this.files ? structuredClone(this.files[name]) : fallback; },
  writeJson(name, value) { this.files[name] = structuredClone(value); },
  names(prefix = "") { return Object.keys(this.files).filter((name) => name.startsWith(prefix)); },
});

// A day whose limit-ups all carry 量子 as their reason.
const dayOf = (stocks) => ({ reasons: true, totals: { up: stocks.length, down: 0 },
  up: Object.fromEntries(stocks.map(([symbol, name]) => [symbol, { s: 1, n: name, r: "量子科技+芯片" }])) });

async function trackedOver({ days, lineName = "量子科技", tags = [], broken = false }) {
  const state = {
    lines: new Map([["l1", { id: "l1", name: lineName, mergedInto: null }]]),
    tags: new Map(tags.map((tag) => [tag, { tag, lineId: "l1" }])),
    themes: new Map(),
  };
  const server = createWorkbenchServer({
    market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS,
    store: memStore(), cache: memStore(),
    holdings: { view: async () => ({ positions: [] }) },
    watchlist: { list: async () => ({ symbols: [] }) },
    themes: { list: () => [] },
    lines: { state: () => { if (broken) throw new Error("账本坏了"); return state; }, bootstrap: async () => {} },
    roleDays: { days: () => new Map(Object.entries(days)), reasonsOf: () => null, fill: async () => {}, status: () => ({}) },
    newsFetchers: { flash: async () => [], announcements: async () => [], tgb: async () => [], feed: async () => [] },
  });
  await listen(server);
  try {
    const { requestToken } = await (await fetch(`http://127.0.0.1:${server.address().port}/api/session`)).json();
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/news`, { headers: { "X-Workbench-Token": requestToken } });
    return await res.json();
  } finally {
    await close(server);
  }
}

test("a live line's limit-up stocks join the tracked, why 线, and no more than 20 of one line", async () => {
  const many = Array.from({ length: 25 }, (_, i) => [`sh6000${String(i).padStart(2, "0")}`, `股票${i}`]);
  const view = await trackedOver({ days: { "2026-12-12": dayOf(many.slice(0, 2)), "2026-12-14": dayOf(many) }, tags: ["量子科技"] });
  const fromLine = view.tracked.symbols.filter((item) => item.why.includes("线"));
  assert.equal(fromLine.length, 20);
  assert.ok(fromLine.every((item) => /^(sh|sz)\d{6}$/.test(item.symbol)));
});

test("a line that is not live adds nothing, and one that cannot be read does not break the tab", async () => {
  const quiet = await trackedOver({ days: { "2026-12-14": dayOf([["sh600001", "甲"]]) } });
  assert.deepEqual(quiet.tracked.symbols, []);
  const unreadable = await trackedOver({ days: { "2026-12-14": dayOf([["sh600001", "甲"]]) }, broken: true });
  assert.deepEqual(unreadable.tracked.symbols, []);
});

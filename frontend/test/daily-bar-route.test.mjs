import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-daily-route-"));
const bars = (symbol) => ({
  symbol, adjustment: "qfq", provider: "tencent",
  bars: [["2026-12-02", 10, 10.5], ["2026-12-03", 10.5, 11], ["2026-12-04", 11, 11.4]].map(([date, open, close]) =>
    ({ date, open, close, high: close + 0.2, low: open - 0.2, volumeShares: 1000 })),
});
// One theme without an index, so only the daily-bar reader is asked.
const themes = { list: () => [{ id: "t1", name: "题材", index: null, cores: [{ symbol: "sh600519", name: "贵州茅台", role: "龙头" }], followers: [{ symbol: "sz000001", name: "平安银行" }] }] };

async function start(t, options) {
  const dir = fresh();
  const server = createWorkbenchServer({ analysis: {}, themes, store: createStore({ dir: join(dir, "data") }), cache: createStore({ dir: join(dir, "cache") }), ...options });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("the server's own services read every daily bar through the one reader: a leader's daily K and the theme board alike", async (t) => {
  const asked = [];
  const base = await start(t, { readDailyBars: async (symbol) => { asked.push(symbol); return bars(symbol); } });
  const history = await (await fetch(`${base}/api/market/history?symbol=sh600519`)).json();
  assert.deepEqual(history.bars.map((bar) => bar.date), ["2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.deepEqual(asked, ["sh600519"]);
  const sectors = await (await fetch(`${base}/api/market/core-sectors`)).json();
  assert.equal(sectors.groups[0].cores[0].symbol, "sh600519");
  assert.deepEqual(asked.slice(1).sort(), ["sh600519", "sz000001"], "the board's own reads went the same way");
});

test("a read the gate holds reaches the page as daily bars not available, not as a broken service", async (t) => {
  const paused = async () => { throw Object.assign(new Error("腾讯日线刚拒绝过请求，停读到 16:15。"), { code: "PROVIDER_PAUSED", until: Date.now() + 60_000 }); };
  const base = await start(t, { readDailyBars: paused });
  const res = await fetch(`${base}/api/market/history?symbol=sh600519`);
  assert.equal(res.status, 200);
  const history = await res.json();
  assert.deepEqual([history.cache.state, history.bars], ["unavailable", []]);
  const sectors = await fetch(`${base}/api/market/core-sectors`);
  assert.equal(sectors.status, 200);
  assert.equal((await sectors.json()).cache.state, "unavailable");
});

test("a ChiNext or STAR stock on a theme's list gets its daily K through the same reader; one off every list does not", async (t) => {
  const asked = [];
  const listed = { list: () => [{ id: "hardtech-optical", name: "硬科技·光模块", index: null,
    cores: [{ symbol: "sz300308", name: "中际旭创", role: "中军" }], followers: [{ symbol: "sh688008", name: "澜起科技" }] }] };
  const base = await start(t, { themes: listed, readDailyBars: async (symbol) => { asked.push(symbol); return bars(symbol); } });
  for (const symbol of ["sz300308", "sh688008"]) {
    const res = await fetch(`${base}/api/market/history?symbol=${symbol}`);
    assert.equal(res.status, 200);
    const history = await res.json();
    assert.deepEqual([history.symbol, history.bars.length], [symbol, 3]);
  }
  assert.deepEqual(asked, ["sz300308", "sh688008"]);
  // Off the list, the main board only, as before; nothing is read for it.
  assert.equal((await fetch(`${base}/api/market/history?symbol=sz300502`)).status, 400);
  assert.equal((await fetch(`${base}/api/market/history?symbol=sh688256`, { method: "HEAD" })).status, 400);
  // A HEAD of a listed one reads nothing either.
  assert.equal((await fetch(`${base}/api/market/history?symbol=sz300308`, { method: "HEAD" })).status, 200);
  assert.deepEqual(asked, ["sz300308", "sh688008"]);
});

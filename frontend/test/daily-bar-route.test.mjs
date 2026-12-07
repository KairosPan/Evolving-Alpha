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

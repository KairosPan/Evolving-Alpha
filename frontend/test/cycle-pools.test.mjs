import test from "node:test";
import assert from "node:assert/strict";
import { fetchMarketPool, parseCountPool, parseYesterdayPool } from "../limit-up-provider.mjs";

test("count pools give the pool's own total, the source's day and the quotable codes", () => {
  assert.deepEqual(parseCountPool({ data: { tc: 42, qdate: 20261207, pool: [{ c: "600227", m: 1 }, { c: "830001", m: 2 }, { c: "600227", m: 1 }] } }),
    { total: 42, quoteDate: "2026-12-07", symbols: ["sh600227"] });
  // No tc: the entries received are the count.
  assert.deepEqual(parseCountPool({ data: { pool: [{ c: "600227", m: 1 }, { c: "000001", m: 0 }] } }), { total: 2, quoteDate: null, symbols: ["sh600227", "sz000001"] });
  assert.deepEqual(parseCountPool({ data: null }), { total: 0, quoteDate: null, symbols: [] });
  assert.throws(() => parseCountPool({ data: { pool: "x" } }), { code: "PROVIDER_FORMAT" });
  assert.throws(() => parseCountPool(null), { code: "PROVIDER_FORMAT" });
});

test("the yesterday pool keeps today's change and yesterday's streak of quotable stocks", () => {
  const parsed = parseYesterdayPool({ data: { tc: 4, qdate: 20261207, pool: [
    { c: "000066", m: 0, zdp: 2.68, ylbc: 1 },
    { c: "600001", m: 1, zdp: -3.5, ylbc: 3 },
    { c: "830001", m: 2, zdp: 5, ylbc: 1 },
    { c: "000002", m: 0, zdp: "x" },
  ] } });
  assert.equal(parsed.total, 4);
  assert.equal(parsed.quoteDate, "2026-12-07");
  assert.deepEqual(parsed.stocks, [
    { symbol: "sz000066", changePercent: 2.68, streak: 1 },
    { symbol: "sh600001", changePercent: -3.5, streak: 3 },
    { symbol: "sz000002", changePercent: null, streak: 1 },
  ]);
  assert.deepEqual(parseYesterdayPool({ data: null }), { total: 0, quoteDate: null, stocks: [] });
  assert.throws(() => parseYesterdayPool({ data: {} }), { code: "PROVIDER_FORMAT" });
});

test("each kind asks its own Eastmoney page for the day", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(new URL(url));
    return new Response(JSON.stringify({ data: { tc: 3, qdate: 20261207, pool: [] } }), { headers: { "Content-Type": "application/json" } });
  };
  assert.deepEqual(await fetchMarketPool("down", "20261207", { fetchImpl }), { total: 3, quoteDate: "2026-12-07", symbols: [] });
  await fetchMarketPool("broken", "20261207", { fetchImpl });
  const yesterday = await fetchMarketPool("yesterday", "20261207", { fetchImpl });
  assert.deepEqual(yesterday.stocks, []);
  assert.deepEqual(asked.map((url) => url.pathname), ["/getTopicDTPool", "/getTopicZBPool", "/getYesterdayZTPool"]);
  assert.ok(asked.every((url) => url.host === "push2ex.eastmoney.com" && url.searchParams.get("date") === "20261207"));
  await assert.rejects(fetchMarketPool("down", "2026-12-07", { fetchImpl }), RangeError);
  await assert.rejects(fetchMarketPool("up", "20261207", { fetchImpl }), RangeError);
});

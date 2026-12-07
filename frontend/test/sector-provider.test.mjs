import test from "node:test";
import assert from "node:assert/strict";
import { parseSectorKlines, fetchSectorDailyBars } from "../sector-provider.mjs";

const fixture = (rows = ["2026-11-06,100,102,103,99,123,12345,4,2,2,1.5"]) => ({ rc: 0, data: { code: "BK1090", market: 90, name: "测试板块", klines: rows } });

test("sector daily parser preserves dates, index prices, amounts and percent units", () => {
  const result = parseSectorKlines(JSON.stringify(fixture()), "BK1090");
  assert.equal(result.provider, "eastmoney");
  assert.equal(result.adjustment, "none");
  assert.deepEqual(result.bars[0], { date: "2026-11-06", open: 100, close: 102, high: 103, low: 99, volumeShares: 12300, amountCny: 12345, changePercent: 2, turnoverPercent: 1.5 });
});

test("invalid dates and OHLC are discarded; rows sorted and duplicate dates collapsed", () => {
  const result = parseSectorKlines(fixture([
    "2026-11-06,100,102,103,99,123,12345,4,2,2,1.5",
    "2026-02-30,100,102,103,99,123,12345,4,2,2,1.5",
    "2026-11-04,100,102,101,99,123,12345,4,2,2,1.5",
    "2026-11-05,100,102,103,99,-,--,4,-1,-1,--",
    "2026-11-06,100,101,103,99,0,0,4,1,1,0",
  ]), "BK1090");
  assert.deepEqual(result.bars.map(b => b.date), ["2026-11-05", "2026-11-06"]);
  assert.equal(result.bars[0].volumeShares, null);
  assert.equal(result.bars[0].amountCny, null);
  assert.equal(result.bars[1].close, 101);
  assert.equal(result.bars[1].volumeShares, 0);
});

test("only expected board JSON is accepted; provider errors and executable wrappers rejected", async () => {
  assert.throws(() => parseSectorKlines(fixture(), "BK0486"), /不匹配/);
  assert.throws(() => parseSectorKlines({ ...fixture(), rc: 1 }, "BK1090"), /不匹配/);
  assert.throws(() => parseSectorKlines(`callback(${JSON.stringify(fixture())})`, "BK1090"), /JSON/);
  assert.throws(() => parseSectorKlines(" ".repeat(300000), "BK1090"), /大小/);
  let calls = 0;
  await assert.rejects(fetchSectorDailyBars("https://example.com", { fetchImpl: () => { calls += 1; } }), RangeError);
  assert.equal(calls, 0);
});

test("a board that is not one of the seed themes' three is fetched like any other", async () => {
  const result = await fetchSectorDailyBars("BK0995", { fetchImpl: async (url) => {
    assert.equal(new URL(url).searchParams.get("secid"), "90.BK0995");
    return new Response(JSON.stringify({ rc: 0, data: { code: "BK0995", market: 90, name: "华为昇腾", klines: ["2026-12-04,100,102,103,99,123,12345,4,2,2,1.5"] } }));
  } });
  assert.equal(result.symbol, "BK0995");
  assert.equal(result.name, "华为昇腾");
  assert.deepEqual(result.bars.map((bar) => bar.date), ["2026-12-04"]);
});

test("a code that is not exactly BK plus four digits is refused before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response("{}"); };
  for (const code of ["BK099", "BK09955", "bk0995", "BK0995 ", "90.BK0995", "BK0995&secid=1.000001", "", null, 995, ["BK0995"]])
    await assert.rejects(fetchSectorDailyBars(code, { fetchImpl }), RangeError, `${JSON.stringify(code)} was not refused`);
  assert.equal(calls, 0);
});

test("fetch uses fixed endpoint, plain JSON and strict request timeout even when source ignores abort", async () => {
  const result = await fetchSectorDailyBars("BK1090", { fetchImpl: async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "91.push2his.eastmoney.com");
    assert.equal(parsed.searchParams.get("secid"), "90.BK1090");
    assert.equal(parsed.searchParams.get("fqt"), "0");
    assert.match(parsed.searchParams.get("beg"), /^\d{8}$/);
    assert.equal(options.redirect, "error");
    return new Response(JSON.stringify(fixture()));
  } });
  assert.equal(result.bars.length, 1);
  await assert.rejects(fetchSectorDailyBars("BK1090", { timeoutMs: 10, fetchImpl: () => new Promise(() => {}) }), { code: "PROVIDER_TIMEOUT" });
});

test("one verified alternate host recovers a network failure without changing index identity", async () => {
  const hosts = [];
  const result = await fetchSectorDailyBars("BK1090", { fetchImpl: async url => {
    hosts.push(new URL(url).hostname);
    if (hosts.length === 1) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(fixture()));
  } });
  assert.deepEqual(hosts, ["91.push2his.eastmoney.com", "7.push2his.eastmoney.com"]);
  assert.equal(result.symbol, "BK1090");
});

test("oversized or stalled bodies and HTTP failures are bounded", async () => {
  await assert.rejects(fetchSectorDailyBars("BK1090", { fetchImpl: async () => new Response("x", { headers: { "content-length": "300000" } }) }), { code: "RESPONSE_TOO_LARGE" });
  await assert.rejects(fetchSectorDailyBars("BK1090", { fetchImpl: async () => new Response("x".repeat(300000)) }), { code: "RESPONSE_TOO_LARGE" });
  await assert.rejects(fetchSectorDailyBars("BK1090", { fetchImpl: async () => new Response("down", { status: 503 }) }), { code: "PROVIDER_HTTP_ERROR" });
  await assert.rejects(fetchSectorDailyBars("BK1090", { timeoutMs: 10, fetchImpl: async () => new Response(new ReadableStream({ start() {} })) }), { code: "PROVIDER_TIMEOUT" });
});

import test from "node:test";
import assert from "node:assert/strict";
import { fetchLimitUpPool, parseLimitUpPool } from "../limit-up-provider.mjs";
import { createStrongestService, rankIndustries } from "../strongest-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const payload = { data: { tc: 4, pool: [
  { c: "000555", m: 0, n: "甲", zdp: 9.97, lbc: 2, zbc: 0, fbt: 92500, hybk: "IT服务" },
  { c: "002268", m: 0, n: "乙", zdp: 10.02, lbc: 3, zbc: 1, fbt: 93000, lbt: 101500, hybk: "IT服务" },
  { c: "603038", m: 1, n: "丙", zdp: 10.03, lbc: 1, zbc: 1, fbt: 100000, hybk: "装修建材" },
  { c: "830001", m: 2, n: "丁", zdp: 30, lbc: 1, zbc: 0, fbt: 93100, hybk: "其他" },
] } };
const at = (iso) => () => new Date(iso);

test("parse keeps Shanghai and Shenzhen stocks only", () => {
  const { total, stocks } = parseLimitUpPool(payload);
  assert.equal(total, 4);
  assert.deepEqual(stocks.map((s) => [s.symbol, s.streak, s.brokenCount, s.industry]), [
    ["sz000555", 2, 0, "IT服务"], ["sz002268", 3, 1, "IT服务"], ["sh603038", 1, 1, "装修建材"]]);
  // Fix round 1 added `received` and `truncated` to the parser result.
  assert.deepEqual(parseLimitUpPool({ data: null }), { total: 0, received: 0, stocks: [], truncated: false, quoteDate: null });
  assert.throws(() => parseLimitUpPool({ data: { pool: "nope" } }), { code: "PROVIDER_FORMAT" });
});

test("industries rank by limit-up count; the leader has the longest streak", () => {
  const groups = rankIndustries(parseLimitUpPool(payload).stocks);
  assert.deepEqual(groups.map((g) => [g.industry, g.limitUpCount, g.leader.symbol, g.leader.streak]), [
    ["IT服务", 2, "sz002268", 3], ["装修建材", 1, "sh603038", 1]]);
});

test("the service caches, serves stale after a failure, and never throws", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), calls = 0, fail = false;
  const service = createStrongestService({
    now: () => new Date(clock),
    fetchPoolImpl: async (date) => { calls++; assert.equal(date, "20261204"); if (fail) throw new Error("timeout"); return parseLimitUpPool(payload); },
  });
  assert.equal((await service.snapshot()).state, "ok");
  await service.snapshot();
  assert.equal(calls, 1);                                   // 60 秒内不重复请求
  clock += 61000; fail = true;
  const stale = await service.snapshot();
  assert.deepEqual([stale.state, stale.groups.length], ["stale", 2]);
});

test("nothing cached and the provider down: unavailable, with a plain message", async () => {
  const service = createStrongestService({ now: () => new Date("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => { throw new Error("x"); } });
  assert.deepEqual(await service.snapshot().then((s) => [s.state, s.message, s.groups]), ["unavailable", "涨停池暂时拿不到。", []]);
});

test("no calendar: say so instead of guessing a date", async () => {
  const service = createStrongestService({ now: () => new Date(`${PAST_CALENDAR}T10:00:00+08:00`), fetchPoolImpl: async () => { throw new Error("must not be called"); } });
  assert.deepEqual(await service.snapshot().then((s) => [s.state, s.message]), ["unavailable", "交易日历缺失，不知道该取哪一天。"]);
});

// ---- parser: what a real pool may leave out or add ----

test("the parser keeps every listed field and tolerates extra or missing optional ones", () => {
  const { stocks } = parseLimitUpPool(payload);
  assert.deepEqual(stocks[1], {
    symbol: "sz002268", name: "乙", changePercent: 10.02, streak: 3, brokenCount: 1, firstSealTime: 93000, lastSealTime: 101500, boardType: null, industry: "IT服务", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null,
  });
  const odd = parseLimitUpPool({ rc: 0, extra: true, data: { tc: 9, qdate: 20261204, pool: [
    { c: "600001", m: 1, n: "缺行业", zdp: 10, lbc: 1, zbc: 0, fbt: 93000, p: 1000, zttj: { days: 1, ct: 1 } },
    { c: "600002", m: 1, n: "空行业", hybk: "  " },
    { c: "600003", m: 1, lbc: 0, zdp: "10.01", zbc: null, fbt: "93000" },
    { c: "600004", m: 1, lbc: 2.5, zdp: Infinity, zbc: NaN, fbt: -Infinity },
    { c: "600005", m: 1, lbc: "3" },
    { c: "600006", m: 1, lbc: -2 },
    { m: 1, n: "没代码", lbc: 5 },
    { c: "600007", n: "没市场" },
    { c: "600008", m: "1", n: "市场是字符串" },
    { c: "600009", m: 3, n: "别的市场" },
    { c: 600010, m: 1, n: "代码是数字" },
    { c: "60001", m: 1, n: "五位代码" },
    null,
    "600011",
  ] } });
  assert.equal(odd.total, 9);
  assert.equal(odd.received, 14);
  assert.equal(odd.truncated, false);
  assert.deepEqual(odd.stocks, [
    { symbol: "sh600001", name: "缺行业", changePercent: 10, streak: 1, brokenCount: 0, firstSealTime: 93000, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
    { symbol: "sh600002", name: "空行业", changePercent: null, streak: 1, brokenCount: 0, firstSealTime: null, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
    { symbol: "sh600003", name: null, changePercent: null, streak: 1, brokenCount: 0, firstSealTime: null, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
    { symbol: "sh600004", name: null, changePercent: null, streak: 1, brokenCount: 0, firstSealTime: null, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
    { symbol: "sh600005", name: null, changePercent: null, streak: 1, brokenCount: 0, firstSealTime: null, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
    { symbol: "sh600006", name: null, changePercent: null, streak: 1, brokenCount: 0, firstSealTime: null, lastSealTime: null, boardType: null, industry: "其他", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
  ]);
});

test("a pool without a usable count counts its entries; a repeated code counts once", () => {
  const pool = [
    { c: "000001", m: 0, lbc: 2, hybk: "银行" },
    { c: "000001", m: 0, lbc: 9, hybk: "银行" },
    { c: "920001", m: 2 },
  ];
  const parsed = parseLimitUpPool({ data: { pool } });
  assert.equal(parsed.total, 3);
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.stocks.map((s) => [s.symbol, s.streak]), [["sz000001", 2]]);
  assert.equal(parseLimitUpPool({ data: { tc: "3", pool } }).total, 3);
  assert.equal(parseLimitUpPool({ data: { tc: "350", pool } }).truncated, false);
  assert.equal(parseLimitUpPool({ data: { tc: 0, pool: [] } }).total, 0);
});

test("only codes the workbench can quote are kept", () => {
  const { stocks, received } = parseLimitUpPool({ data: { tc: 10, pool: [
    { c: "600000", m: 1 }, { c: "688001", m: 1 }, { c: "000001", m: 0 }, { c: "300001", m: 0 }, { c: "001979", m: 0 },
    { c: "830001", m: 0 }, { c: "920001", m: 0 }, { c: "200001", m: 0 }, { c: "900901", m: 1 },
    { c: "000001", m: 1 },
  ] } });
  assert.equal(received, 10);
  assert.deepEqual(stocks.map((s) => s.symbol), ["sh600000", "sh688001", "sz000001", "sz300001", "sz001979"]);
  for (const symbol of ["sz830001", "sz920001", "sz200001", "sh900901", "sh000001"])
    assert.ok(!stocks.some((s) => s.symbol === symbol), symbol);
});

// 200 entries received out of a pool of 350: the page must say it is cut off.
const bigPool = { data: { tc: 350, pool: Array.from({ length: 200 }, (_, i) =>
  ({ c: String(600000 + i), m: 1, n: `股${i}`, zdp: 10, lbc: 1 + (i % 3), zbc: 0, fbt: 93000 + i, hybk: `行业${i % 7}` })) } };

test("a pool cut off at one page is flagged, counted against the entries received", () => {
  const big = parseLimitUpPool(bigPool);
  assert.deepEqual([big.total, big.received, big.stocks.length, big.truncated], [350, 200, 200, true]);
  // The brief's fixture: four received (one Beijing row dropped) out of four.
  const small = parseLimitUpPool(payload);
  assert.deepEqual([small.total, small.received, small.stocks.length, small.truncated], [4, 4, 3, false]);
});

test("a truncated pool is still ok, with a plain message saying how much is shown", async () => {
  const big = await createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => parseLimitUpPool(bigPool) }).snapshot();
  assert.deepEqual([big.state, big.total, big.truncated, big.message], ["ok", 350, true, "涨停的太多，这里只有前 200 只（共 350 只）。"]);
  assert.equal(big.groups.reduce((sum, g) => sum + g.limitUpCount, 0), 200);
  const small = await createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => parseLimitUpPool(payload) }).snapshot();
  assert.deepEqual([small.state, small.truncated, small.message], ["ok", false, null]);
});

test("a stale result keeps its truncation note", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), fail = false;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { if (fail) throw new Error("down"); return parseLimitUpPool(bigPool); } });
  await service.snapshot();
  clock += 60_000; fail = true;
  const stale = await service.snapshot();
  assert.deepEqual([stale.state, stale.truncated, stale.message], ["stale", true, "涨停的太多，这里只有前 200 只（共 350 只）。"]);
});

test("anything but a pool array, or data: null, is a format error", () => {
  for (const bad of [null, undefined, "{}", [], {}, { data: undefined }, { data: [] }, { data: "x" }, { data: {} }, { data: { pool: {} } }, { data: { pool: null } }])
    assert.throws(() => parseLimitUpPool(bad), { code: "PROVIDER_FORMAT" }, JSON.stringify(bad));
});

// ---- provider: one fixed request, never retried ----

const okResponse = (body = payload) => new Response(JSON.stringify(body));

test("fetch sends only the fixed query and the date, with the page's Referer", async () => {
  const seen = [];
  const result = await fetchLimitUpPool("20261204", { fetchImpl: async (url, options) => {
    seen.push({ url, options });
    return okResponse();
  } });
  assert.equal(seen.length, 1);
  const url = new URL(seen[0].url);
  assert.equal(`${url.origin}${url.pathname}`, "https://push2ex.eastmoney.com/getTopicZTPool");
  assert.deepEqual([...url.searchParams], [
    ["ut", "7eea3edcaed734bea9cbfc24409ed989"], ["dpt", "wz.ztzt"], ["Pageindex", "0"],
    ["pagesize", "200"], ["sort", "fbt:asc"], ["date", "20261204"]]);
  const { signal, ...rest } = seen[0].options;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(rest, {
    redirect: "error",
    headers: { Accept: "application/json", Referer: "https://quote.eastmoney.com/ztb/detail", "User-Agent": "Lunhui-Market-Dashboard/1.0" },
  });
  assert.deepEqual(result, parseLimitUpPool(payload));
});

test("a failed request is not retried: HTTP error, network error, timeout", async () => {
  for (const [fetchImpl, expected] of [
    [async () => new Response("down", { status: 503 }), { code: "PROVIDER_HTTP_ERROR" }],
    [async () => { throw new TypeError("fetch failed"); }, TypeError],
    [() => new Promise(() => {}), { code: "PROVIDER_TIMEOUT" }],
    [async () => new Response(new ReadableStream({ start() {} })), { code: "PROVIDER_TIMEOUT" }],
  ]) {
    let calls = 0;
    await assert.rejects(fetchLimitUpPool("20261204", { timeoutMs: 20, fetchImpl: (...args) => { calls++; return fetchImpl(...args); } }), expected);
    assert.equal(calls, 1);
  }
});

test("oversized, non-JSON or misshapen bodies are refused", async () => {
  const fetchWith = (response) => fetchLimitUpPool("20261204", { fetchImpl: async () => response });
  await assert.rejects(fetchWith(new Response("x", { headers: { "content-length": "300000" } })), { code: "RESPONSE_TOO_LARGE" });
  await assert.rejects(fetchWith(new Response("x".repeat(300000))), { code: "RESPONSE_TOO_LARGE" });
  await assert.rejects(fetchWith(new Response(`cb(${JSON.stringify(payload)})`)), { code: "PROVIDER_FORMAT" });
  await assert.rejects(fetchWith(new Response(new Uint8Array([0x7b, 0xff, 0x7d]))), { code: "PROVIDER_FORMAT" });
  await assert.rejects(fetchWith(okResponse({ data: { pool: "nope" } })), { code: "PROVIDER_FORMAT" });
  assert.deepEqual(await fetchWith(okResponse({ rc: 102, data: null })), { total: 0, received: 0, stocks: [], truncated: false, quoteDate: null });
});

test("a bad date or bad settings never reach the network", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return okResponse(); };
  for (const date of ["2026-12-04", "20261304", "20260230", "2026124", 20261204, undefined])
    await assert.rejects(fetchLimitUpPool(date, { fetchImpl }), RangeError, String(date));
  for (const options of [{ fetchImpl: "fetch" }, { fetchImpl, timeoutMs: 0 }, { fetchImpl, timeoutMs: 30001 }, { fetchImpl, timeoutMs: 1.5 }])
    await assert.rejects(fetchLimitUpPool("20261204", options), TypeError);
  assert.equal(calls, 0);
});

// ---- ranking ties ----

const stock = (symbol, industry, streak, firstSealTime) =>
  ({ symbol, name: symbol, changePercent: 10, streak, brokenCount: 0, firstSealTime, industry });

test("leader ties go to the earliest seal, then the smaller code; a missing seal time is last", () => {
  const [group] = rankIndustries([
    stock("sz000003", "电力", 2, null),
    stock("sz000002", "电力", 2, 93000),
    stock("sh600001", "电力", 1, 92500),
    stock("sz000001", "电力", 2, 93000),
  ]);
  assert.deepEqual(group.members.map((s) => s.symbol), ["sz000001", "sz000002", "sz000003", "sh600001"]);
  assert.equal(group.leader.symbol, "sz000001");
  assert.equal(group.limitUpCount, 4);
  assert.deepEqual(rankIndustries([]), []);
});

test("group ties go to the leader's longer streak, then the industry name", () => {
  const groups = rankIndustries([
    stock("sz000001", "乙行业", 2, 93000),
    stock("sz000002", "甲行业", 2, 93000),
    stock("sz000003", "丙行业", 4, 93000),
    stock("sz000004", "丁行业", 1, 93000),
    stock("sz000005", "丁行业", 1, 93000),
  ]);
  assert.deepEqual(groups.map((g) => [g.industry, g.limitUpCount]), [["丁行业", 2], ["丙行业", 1], ["乙行业", 1], ["甲行业", 1]]);
});

// ---- service: one request per window, never throws ----

test("concurrent callers share one in-flight request", async () => {
  let calls = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createStrongestService({
    now: at("2026-12-04T10:00:00+08:00"),
    fetchPoolImpl: async () => { calls++; await gate; return parseLimitUpPool(payload); },
  });
  const pending = [service.snapshot(), service.snapshot(), service.snapshot()];
  assert.equal(calls, 1);
  release();
  const results = await Promise.all(pending);
  assert.equal(calls, 1);
  assert.deepEqual(results.map((r) => r.state), ["ok", "ok", "ok"]);
});

test("a failure is not retried until the window passes", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), calls = 0;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { calls++; throw new Error("down"); } });
  assert.equal((await service.snapshot()).state, "unavailable");
  clock += 59_999;
  assert.equal((await service.snapshot()).state, "unavailable");
  assert.equal(calls, 1);
  clock += 1;
  await service.snapshot();
  assert.equal(calls, 2);
});

test("outside trading hours the window is five minutes", async () => {
  let clock = Date.parse("2026-12-04T16:00:00+08:00"), calls = 0;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { calls++; return parseLimitUpPool(payload); } });
  await service.snapshot();
  clock += 299_999;
  assert.equal((await service.snapshot()).state, "ok");
  assert.equal(calls, 1);
  clock += 1;
  await service.snapshot();
  assert.equal(calls, 2);
});

test("a fresh result carries its date, time received, count and groups", async () => {
  const service = createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => parseLimitUpPool(payload) });
  const snap = await service.snapshot();
  assert.deepEqual(Object.keys(snap), ["date", "state", "receivedAt", "sourceDate", "source", "total", "truncated", "groups", "message"]);
  assert.deepEqual([snap.date, snap.state, snap.receivedAt, snap.total, snap.truncated, snap.message], ["2026-12-04", "ok", "2026-12-04T02:00:00.000Z", 4, false, null]);
  // The source's own day comes through when the pool carries it, and is null when it does not.
  assert.equal(snap.sourceDate, null);
  const dated = createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => parseLimitUpPool({ data: { ...payload.data, qdate: 20261203 } }) });
  assert.equal((await dated.snapshot()).sourceDate, "2026-12-03");
  assert.deepEqual(snap.groups, rankIndustries(parseLimitUpPool(payload).stocks));
  snap.groups.length = 0;
  assert.equal((await service.snapshot()).groups.length, 2, "a caller cannot change the cached result");
});

test("an empty pool is a result, not a failure", async () => {
  const service = createStrongestService({ now: at("2026-12-04T09:16:00+08:00"), fetchPoolImpl: async () => parseLimitUpPool({ data: null }) });
  assert.deepEqual(await service.snapshot(), {
    date: "2026-12-04", state: "empty", receivedAt: "2026-12-04T01:16:00.000Z", sourceDate: null, source: null, total: 0, truncated: false, groups: [], message: null,
  });
});

test("stale keeps the date and time of the result it shows", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), fail = false;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { if (fail) throw new Error("down"); return parseLimitUpPool(payload); } });
  await service.snapshot();
  clock += 120_000; fail = true;
  const stale = await service.snapshot();
  assert.deepEqual([stale.date, stale.state, stale.receivedAt, stale.total], ["2026-12-04", "stale", "2026-12-04T02:00:00.000Z", 4]);
  fail = false; clock += 60_000;
  assert.equal((await service.snapshot()).state, "ok");
});

test("when the trading day turns inside a window, the old day is shown as stale until the window passes", async () => {
  let clock = Date.parse("2026-12-07T09:14:30+08:00");
  const dates = [];
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async (date) => { dates.push(date); return parseLimitUpPool(payload); } });
  assert.deepEqual(await service.snapshot().then((s) => [s.date, s.state]), ["2026-12-04", "ok"]);
  clock = Date.parse("2026-12-07T09:15:00+08:00");
  assert.deepEqual(await service.snapshot().then((s) => [s.date, s.state]), ["2026-12-04", "stale"]);
  assert.deepEqual(dates, ["20261204"]);
  clock = Date.parse("2026-12-07T09:15:30+08:00");
  assert.deepEqual(await service.snapshot().then((s) => [s.date, s.state]), ["2026-12-07", "ok"]);
  assert.deepEqual(dates, ["20261204", "20261207"]);
});

test("snapshot never throws, whatever the provider, clock or calendar does", async () => {
  const good = parseLimitUpPool(payload).stocks[0];
  const providers = [
    () => { throw new Error("sync"); },
    async () => { throw new Error("async"); },
    () => Promise.reject("not even an Error"),
    async () => null,
    async () => ({}),
    async () => ({ total: 1, stocks: "nope" }),
    async () => ({ total: -1, stocks: [] }),
    async () => ({ total: "1", stocks: [good] }),
    async () => ({ total: 1, stocks: [null] }),
    async () => ({ total: 1, stocks: [good] }),
    async () => ({ total: 1, received: 1, stocks: [good], truncated: "no" }),
    async () => ({ total: 1, received: 0, stocks: [good], truncated: false }),
    async () => ({ total: 1, received: 1, stocks: [{ ...good, symbol: "bj830001" }], truncated: false }),
    async () => ({ total: 1, received: 1, stocks: [{ ...good, symbol: "sz830001" }], truncated: false }),
    async () => ({ total: 1, stocks: [{ ...good, streak: 0 }] }),
    async () => ({ total: 1, stocks: [{ ...good, industry: "" }] }),
    async () => ({ total: 1, stocks: [{ ...good, brokenCount: null }] }),
    async () => ({ total: 2, stocks: [good, good] }),
  ];
  for (const fetchPoolImpl of providers) {
    const snap = await createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl }).snapshot();
    assert.deepEqual([snap.state, snap.message, snap.groups, snap.total, snap.receivedAt], ["unavailable", "涨停池暂时拿不到。", [], 0, null], String(fetchPoolImpl));
  }
  for (const options of [
    { now: () => { throw new Error("clock"); } },
    { now: () => "2026-12-04" },
    { now: () => new Date(NaN) },
    { getMarketSessionImpl: () => { throw new Error("calendar"); } },
    { getMarketSessionImpl: () => null },
    { getMarketSessionImpl: () => ({ expectedQuoteDate: "2026-13-01", isOpen: true }) },
  ]) {
    let calls = 0;
    const service = createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => { calls++; return parseLimitUpPool(payload); }, ...options });
    assert.equal((await service.snapshot()).state, "unavailable");
    assert.equal(calls, 0);
  }
});

test("cache windows must be positive durations", () => {
  for (const options of [{ openTtlMs: 0 }, { closedTtlMs: -1 }, { openTtlMs: NaN }, { closedTtlMs: "300000" }])
    assert.throws(() => createStrongestService(options), RangeError);
});

// ---- route ----

async function start(t, options) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("GET /api/market/strongest answers with the service's snapshot", async (t) => {
  const fake = { date: "2026-12-04", state: "ok", receivedAt: "2026-12-04T02:00:00.000Z", total: 1, groups: [{ industry: "IT服务", limitUpCount: 1 }], message: null };
  let calls = 0;
  const base = await start(t, { strongest: { snapshot: async () => { calls++; return fake; } } });
  const res = await fetch(`${base}/api/market/strongest`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), fake);
  const query = await fetch(`${base}/api/market/strongest?date=20261204`);
  assert.equal(query.status, 400);
  assert.equal((await query.json()).error.code, "INVALID_REQUEST");
  for (const method of ["POST", "HEAD"]) {
    const res = await fetch(`${base}/api/market/strongest`, { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET", method);
  }
  assert.equal(calls, 1);
});

test("the default service is built on first use and asks only the fixed address", async (t) => {
  const realFetch = globalThis.fetch;
  const outbound = [];
  globalThis.fetch = async (url) => {
    outbound.push(String(url));
    if (!String(url).startsWith("https://push2ex.eastmoney.com/getTopicZTPool?")) throw new Error(`unexpected request to ${url}`);
    return new Response(JSON.stringify({ data: null }));
  };
  t.after(() => { globalThis.fetch = realFetch; });
  // The server's clock, so the test does not depend on the wall clock: Monday 2026-11-30, 10:00 in Beijing.
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, now: at("2026-11-30T10:00:00+08:00") });
  assert.equal(outbound.length, 0, "constructing the server makes no request");
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const res = await realFetch(`http://127.0.0.1:${server.address().port}/api/market/strongest`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.date, body.state], ["2026-11-30", "empty"]);
  assert.equal(outbound.length, 1);
  const url = new URL(outbound[0]);
  assert.deepEqual([...url.searchParams.keys()], ["ut", "dpt", "Pageindex", "pagesize", "sort", "date"]);
  assert.equal(url.searchParams.get("date"), "20261130");
});

test("final fix S13: past the calendar the default service says so and asks nothing, whatever the wall clock says", async (t) => {
  const realFetch = globalThis.fetch;
  const outbound = [];
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`unexpected request to ${url}`); };
  t.after(() => { globalThis.fetch = realFetch; });
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, now: at(`${PAST_CALENDAR}T10:00:00+08:00`) });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const body = await (await realFetch(`http://127.0.0.1:${server.address().port}/api/market/strongest`)).json();
  assert.deepEqual([body.state, body.message], ["unavailable", "交易日历缺失，不知道该取哪一天。"]);
  assert.equal(outbound.length, 0);
  // The session route reads the same clock.
  const session = await (await realFetch(`http://127.0.0.1:${server.address().port}/api/session`)).json();
  assert.deepEqual([session.phase, session.date], ["unknown", PAST_CALENDAR]);
});

test("a caller that needs fresh figures gets a new request once the last is a minute old, even while closed", async () => {
  let clock = Date.parse("2026-12-04T12:00:00+08:00"), calls = 0;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { calls++; return parseLimitUpPool(payload); } });
  await service.snapshot();
  clock += 61_000;
  await service.snapshot({ maxAgeMs: 60_000 });
  assert.equal(calls, 2);
  clock += 61_000;
  await service.snapshot();
  assert.equal(calls, 2, "the lunch break's own window still holds for other callers");
});

test("a look asks again after a failed request, however recent; every other caller waits its window out", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), calls = 0, cooling = true;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: async () => { calls++; if (cooling) throw new Error("cooling"); return parseLimitUpPool(payload); } });
  await service.snapshot(); // the page's, while the sources cool
  clock += 10_000;
  cooling = false;
  assert.equal((await service.snapshot({ maxAgeMs: 60_000 })).state, "unavailable");
  assert.equal(calls, 1, "the paper account asks every few seconds: it must not ask on every failure");
  assert.equal((await service.snapshot({ maxAgeMs: 60_000, retryFailed: true })).state, "ok");
  assert.equal(calls, 2);
  clock += 10_000;
  await service.snapshot({ maxAgeMs: 60_000, retryFailed: true });
  assert.equal(calls, 2, "an answer within the minute is fresh");
});

test("a look shares a request already under way, whatever became of the one before", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), calls = 0, answer;
  const service = createStrongestService({ now: () => new Date(clock), fetchPoolImpl: () => { calls++; if (calls === 1) throw new Error("cooling"); return new Promise((resolve) => { answer = () => resolve(parseLimitUpPool(payload)); }); } });
  await service.snapshot();
  clock += 61_000;
  const page = service.snapshot(), look = service.snapshot({ maxAgeMs: 60_000, retryFailed: true });
  answer();
  assert.deepEqual([(await page).state, (await look).state, calls], ["ok", "ok", 2]);
});

test("the Eastmoney pool has no reasons, and the service keeps a stock's reasons", async () => {
  assert.ok(parseLimitUpPool(payload).stocks.every((s) => Array.isArray(s.reasons) && s.reasons.length === 0));
  const pool = (extra) => async () => {
    const parsed = parseLimitUpPool(payload);
    return { ...parsed, stocks: parsed.stocks.map((s) => ({ ...s, ...extra })) };
  };
  const first = async (fetchPoolImpl) => (await createStrongestService({
    now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl,
  }).snapshot()).groups[0].members[0];
  assert.deepEqual((await first(pool({ reasons: ["算力"] }))).reasons, ["算力"]);
  assert.deepEqual((await first(pool({}))).reasons, []);
});

test("turnover, seal amount and float cap come through; older shapes and odd values give null", async () => {
  const stock = (symbol, extra) => ({ symbol, name: symbol, changePercent: 10, streak: 1, brokenCount: 0, firstSealTime: 93000, industry: "行业", ...extra });
  const pool = { total: 4, received: 4, truncated: false, stocks: [
    stock("sh600001", { turnoverPercent: 12.5, sealAmount: 3e8, floatCap: 5e9 }),
    stock("sh600002", {}),
    stock("sh600003", { turnoverPercent: -1, sealAmount: NaN, floatCap: "5" }),
    stock("sh600004", { turnoverPercent: 0, sealAmount: 0, floatCap: 0 }),
  ] };
  const service = createStrongestService({ now: at("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => pool });
  const members = (await service.snapshot()).groups.flatMap((group) => group.members);
  const facts = (symbol) => { const m = members.find((x) => x.symbol === symbol); return [m.turnoverPercent, m.sealAmount, m.floatCap]; };
  assert.deepEqual(facts("sh600001"), [12.5, 3e8, 5e9]);
  assert.deepEqual(facts("sh600002"), [null, null, null]);
  assert.deepEqual(facts("sh600003"), [null, null, null]);
  assert.deepEqual(facts("sh600004"), [0, 0, 0]);
});

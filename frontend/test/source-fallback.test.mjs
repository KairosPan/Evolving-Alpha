import test from "node:test";
import assert from "node:assert/strict";
import { fetchThsLimitUpPool, fetchThsMarketPool, parseThsCountPool, parseThsLimitUpPool, reasonTags, sealTimeOf, streakOf } from "../ths-pool-provider.mjs";
import { createSinaDailyReader, parseSinaFactors, parseSinaKlines } from "../sina-daily-provider.mjs";
import { createDailyBarReader, createIndustryBook, createPoolSources } from "../source-fallback.mjs";
import { createPoolGate } from "../eastmoney-gate.mjs";
import { createDailyBarGate } from "../daily-bar-gate.mjs";
import { createStrongestService, FROM_THS } from "../strongest-service.mjs";
import { createWorkbenchServer } from "../server.mjs";

const row = (code, name, highDays, extra = {}) => ({
  code, name, high_days: highDays, change_rate: 10.01, open_num: 1, first_limit_up_time: "1796779843", ...extra,
});
const thsPayload = (info, total = info.length) => ({ status_code: 0, data: { page: { total, count: 1, page: 1 }, info } });
const jsonResponse = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("Tonghuashun's streaks: 首板 1, N天N板 N, a broken run 1", () => {
  assert.equal(streakOf("首板"), 1);
  assert.equal(streakOf("3天3板"), 3);
  assert.equal(streakOf("4连板"), 4);
  assert.equal(streakOf("6天4板"), 1);
  assert.equal(streakOf(null), 1);
});

test("a first seal time in Unix seconds reads as Beijing HHMMSS", () => {
  assert.equal(sealTimeOf("1796779843"), 93043); // 2026-12-09 09:30:43 Beijing
  assert.equal(sealTimeOf(1796779843), 93043);
  assert.equal(sealTimeOf(null), null);
  assert.equal(sealTimeOf("soon"), null);
});

test("the limit-up pool keeps quotable codes once, with industries from the book", () => {
  const pool = parseThsLimitUpPool(thsPayload([
    row("600173", "卧龙新能", "2天2板"),
    row("300215", "电科院", "首板", { open_num: 2, change_rate: 20, last_limit_up_time: "1796783400", limit_up_type: "换手板", reason_type: " 特高压+电力检测 " }),
    row("920001", "北交所的", "首板"),
    row("600173", "卧龙新能", "2天2板"),
    "junk",
  ], 7), { industryOf: (symbol) => (symbol === "sh600173" ? "电网设备" : null) });
  assert.deepEqual(pool, {
    total: 7, received: 5, truncated: true, quoteDate: null,
    stocks: [
      { symbol: "sh600173", name: "卧龙新能", changePercent: 10.01, streak: 2, brokenCount: 1, firstSealTime: 93043, lastSealTime: null, boardType: null, reason: null, industry: "电网设备", reasons: [], turnoverPercent: null, sealAmount: null, floatCap: null },
      { symbol: "sz300215", name: "电科院", changePercent: 20, streak: 1, brokenCount: 2, firstSealTime: 93043, lastSealTime: 103000, boardType: "换手板", reason: "特高压+电力检测", industry: "其他", reasons: ["特高压", "电力检测"], turnoverPercent: null, sealAmount: null, floatCap: null },
    ],
  });
  assert.deepEqual(parseThsLimitUpPool({ status_code: 0, data: null }), { total: 0, received: 0, truncated: false, quoteDate: null, stocks: [] });
  assert.throws(() => parseThsLimitUpPool({ status_code: 1 }), { code: "PROVIDER_FORMAT" });
  assert.throws(() => parseThsLimitUpPool({ status_code: 0, data: { info: "x" } }), { code: "PROVIDER_FORMAT" });
});

test("the limit-up pool reads turnover, seal amount and float cap, and nulls what is not a number", () => {
  const row = (extra) => ({ code: "600173", name: "卧龙新能", change_rate: 10.01, high_days: "首板", open_num: 0,
    first_limit_up_time: "1796972067", last_limit_up_time: "1796972067", limit_up_type: "换手板", reason_type: "电网设备", ...extra });
  const pool = parseThsLimitUpPool({ status_code: 0, data: { info: [
    row({ turnover_rate: 13.9996, order_amount: 8775885.0, currency_value: 3294629100.0 }),
    row({ code: "300215", turnover_rate: "13.9", order_amount: -1, currency_value: null }),
  ], page: { total: 2 } } });
  assert.deepEqual(pool.stocks.map((s) => [s.turnoverPercent, s.sealAmount, s.floatCap]),
    [[13.9996, 8775885, 3294629100], [null, null, null]]);
});

test("the limit-down and 炸板 pools are counts and codes", () => {
  assert.deepEqual(parseThsCountPool(thsPayload([row("600839", "四川长虹", null), row("600839", "四川长虹", null)], 7), "down"),
    { total: 7, quoteDate: null, symbols: ["sh600839"] });
});

test("a Tonghuashun request asks the dated page and nothing for a bad date", async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); return jsonResponse(thsPayload([row("603270", "金帝股份", null)])); };
  const pool = await fetchThsMarketPool("broken", "20261209", { fetchImpl });
  assert.deepEqual(pool.symbols, ["sh603270"]);
  assert.match(urls[0], /^https:\/\/data\.10jqka\.com\.cn\/dataapi\/limit_up\/open_limit_pool\?.*date=20261209/);
  await assert.rejects(fetchThsLimitUpPool("2026-12-09", { fetchImpl }), RangeError);
  await assert.rejects(fetchThsMarketPool("yesterday", "20261209", { fetchImpl }), RangeError);
  assert.equal(urls.length, 1);
});

const FACTORS = 'var sz000001qfq={"total":2,"data":[{"d":"2026-09-24", "f":"1.0000"},{"d":"2026-06-12", "f":"1.25"}]}\n/* signature */';
const KLINES = [
  { day: "2026-09-23", open: "12.500", high: "12.750", low: "12.250", close: "12.500", volume: "1000" },
  { day: "2026-09-24", open: "12.000", high: "12.200", low: "11.900", close: "12.100", volume: "2000" },
  { day: "2026-09-25", open: "x", high: "12.200", low: "11.900", close: "12.100", volume: "2000" },
];

test("Sina's bars are divided by the factor in force on their day", () => {
  const factors = parseSinaFactors(FACTORS, "sz000001");
  assert.deepEqual(factors, [{ date: "2026-09-24", factor: 1 }, { date: "2026-06-12", factor: 1.25 }]);
  assert.deepEqual(parseSinaKlines(KLINES, factors, "sz000001"), {
    symbol: "sz000001", adjustment: "qfq", provider: "sina",
    bars: [
      { date: "2026-09-23", open: 10, close: 10, high: 10.2, low: 9.8, volumeShares: 1000 },
      { date: "2026-09-24", open: 12, close: 12.1, high: 12.2, low: 11.9, volumeShares: 2000 },
    ],
  });
  assert.throws(() => parseSinaFactors("var sh600000qfq={}", "sz000001"), { code: "PROVIDER_FORMAT" });
  assert.throws(() => parseSinaFactors('var sz000001qfq={"data":[]}', "sz000001"), { code: "PROVIDER_FORMAT" });
});

test("the Sina reader counts every request, reads the factors once a day, and stops on a refusal", async () => {
  let time = Date.parse("2026-12-09T07:00:00Z");
  const gate = createDailyBarGate({ maxReads: 3, now: () => time });
  const asked = [];
  let fail = false;
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (fail) return jsonResponse("no", 503);
    return String(url).endsWith("qfq.js") ? new Response(FACTORS) : jsonResponse(KLINES);
  };
  const read = createSinaDailyReader({ gate, fetchImpl, now: () => new Date(time) });
  assert.equal((await read("sz000001")).bars.length, 2);
  assert.equal((await read("sz000001")).bars.length, 2);
  assert.equal(asked.length, 3, "the factors once, the bars twice");
  await assert.rejects(read("sz000001"), { code: "PROVIDER_PAUSED" });
  assert.equal(asked.length, 3);
  time += 3_600_000;
  fail = true;
  await assert.rejects(read("sz000001"), { code: "PROVIDER_HTTP_ERROR" }); // a new day: the factors again
  assert.equal(gate.status().refusedUntil > time, true);
  await assert.rejects(read("sz000001"), { code: "PROVIDER_PAUSED" });
  await assert.rejects(read("sz000001; rm"), RangeError);
});

test("the bar reader tries the second source only when the first fails", async () => {
  const calls = [];
  const reader = (fail) => createDailyBarReader({
    primary: async (symbol) => { calls.push("tencent"); if (fail.primary) throw new Error("tencent down"); return { symbol, provider: "tencent" }; },
    backup: async (symbol) => { calls.push("sina"); if (fail.backup) throw new Error("sina down"); return { symbol, provider: "sina" }; },
  });
  assert.equal((await reader({})("sz000001")).provider, "tencent");
  assert.deepEqual(calls.splice(0), ["tencent"]);
  assert.equal((await reader({ primary: true })("sz000001")).provider, "sina");
  assert.deepEqual(calls.splice(0), ["tencent", "sina"]);
  await assert.rejects(reader({ primary: true, backup: true })("sz000001"), /tencent down/);
});

function memoryStore() {
  const files = new Map();
  return { readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback), writeJson: (name, value) => files.set(name, structuredClone(value)), files };
}

test("the industry book keeps Eastmoney's industries, not 其他, and only so many", () => {
  const store = memoryStore();
  const book = createIndustryBook({ getStore: () => store, max: 2 });
  book.note([{ symbol: "sh600001", industry: "银行" }, { symbol: "sh600002", industry: "其他" }, { symbol: "sh600003", industry: "电力" }]);
  book.note([{ symbol: "sh600004", industry: "煤炭" }]);
  assert.equal(book.industryOf("sh600001"), null, "the oldest went first");
  assert.equal(book.industryOf("sh600002"), null);
  assert.equal(createIndustryBook({ getStore: () => store }).industryOf("sh600004"), "煤炭", "kept in the store");
});

const STOCK = { symbol: "sh600173", name: "卧龙新能", changePercent: 10, streak: 2, brokenCount: 0, firstSealTime: 93043, industry: "电网设备" };
const emPool = { total: 1, received: 1, truncated: false, quoteDate: "2026-12-09", stocks: [STOCK] };

function sources({ primaryFails = false, backupFails = false, now = () => new Date("2026-12-09T03:00:00Z"), quotes } = {}) {
  const asked = [];
  const made = createPoolSources({
    primary: {
      gate: createPoolGate({ now, sleep: async () => {} }),
      up: async (d) => { asked.push(`em up ${d}`); if (primaryFails) throw new Error("eastmoney down"); return structuredClone(emPool); },
      market: async (kind, d) => { asked.push(`em ${kind} ${d}`); if (primaryFails) throw new Error("eastmoney down"); return { total: 2, quoteDate: "2026-12-09", symbols: [] }; },
    },
    backup: {
      gate: createPoolGate({ now, name: "同花顺", sleep: async () => {} }),
      up: async (d, { industryOf }) => {
        asked.push(`ths up ${d}`);
        if (backupFails) throw new Error("ths down");
        return { total: 1, received: 1, truncated: false, quoteDate: null, stocks: [{ ...STOCK, streak: 1, industry: industryOf(STOCK.symbol) ?? "其他" }] };
      },
      market: async (kind, d) => { asked.push(`ths ${kind} ${d}`); if (backupFails) throw new Error("ths down"); return { total: 5, quoteDate: null, symbols: [] }; },
    },
    industries: createIndustryBook(),
    quotes,
    now,
  });
  return { made, asked };
}

test("the pools come from Eastmoney while it answers, and say so", async () => {
  const { made, asked } = sources();
  assert.equal((await made.up("20261209")).source, "eastmoney");
  assert.equal((await made.market("down", "20261209")).source, "eastmoney");
  assert.deepEqual(asked, ["em up 20261209", "em down 20261209"]);
  assert.equal(made.coolingUntil(), null);
});

test("when Eastmoney fails, Tonghuashun answers, and Eastmoney is not asked while it cools", async () => {
  const { made, asked } = sources({ primaryFails: true });
  const pool = await made.up("20261209");
  assert.deepEqual([pool.source, pool.stocks[0].industry], ["ths", "其他"], "no industry known yet");
  assert.equal((await made.market("broken", "20261209")).source, "ths");
  assert.deepEqual(asked, ["em up 20261209", "ths up 20261209", "ths broken 20261209"]);
  assert.equal(made.coolingUntil(), null, "one source still answers");
});

test("the second source gets the first one's industries through the shared book", async () => {
  let fail = false;
  const now = () => new Date("2026-12-09T03:00:00Z");
  const made = createPoolSources({
    primary: { gate: { run: (task) => task(), coolingUntil: () => null }, up: async () => { if (fail) throw new Error("down"); return structuredClone(emPool); }, market: async () => ({}) },
    backup: { gate: { run: (task) => task(), coolingUntil: () => null }, up: async (d, { industryOf }) => ({ ...emPool, quoteDate: null, stocks: [{ ...STOCK, industry: industryOf(STOCK.symbol) ?? "其他" }] }), market: async () => ({}) },
    now,
  });
  await made.up("20261208");
  fail = true;
  const pool = await made.up("20261209");
  assert.deepEqual([pool.source, pool.stocks[0].industry], ["ths", "电网设备"]);
});

test("when both fail, the error is Eastmoney's, and both cooling is said", async () => {
  const { made } = sources({ primaryFails: true, backupFails: true });
  await assert.rejects(made.up("20261209"), /eastmoney down/);
  assert.ok(made.coolingUntil() instanceof Date);
});

test("yesterday's limit-ups from Tonghuashun: the last trading day's pool with today's quotes, only for today", async () => {
  const quoted = [];
  const quotes = async (symbols) => { quoted.push(symbols); return symbols.map((symbol) => ({ symbol, changePercent: -3.5 })); };
  const { made, asked } = sources({ primaryFails: true, quotes });
  assert.deepEqual(await made.market("yesterday", "20261209"), {
    total: 1, quoteDate: null, source: "ths", stocks: [{ symbol: "sh600173", changePercent: -3.5, streak: 1 }],
  });
  assert.deepEqual(asked, ["em yesterday 20261209", "ths up 20261208"]);
  assert.deepEqual(quoted, [["sh600173"]]);
  await assert.rejects(made.market("yesterday", "20261208"), { code: "POOL_COOLING" }, "not today: no quotes to lend, and Eastmoney cools");
  assert.deepEqual(asked.slice(2), [], "nothing more was asked");
});

test("a pool from the second source tells the page so", async () => {
  const service = createStrongestService({
    now: () => new Date("2026-12-09T03:00:00Z"),
    fetchPoolImpl: async () => ({ ...emPool, quoteDate: null, source: "ths" }),
  });
  const snap = await service.snapshot();
  assert.equal(snap.source, "ths");
  assert.equal(snap.message, FROM_THS);
});

test("the server reads the second pool source when the first fails, and only when handed one", async (t) => {
  async function serve(options) {
    const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, now: () => new Date("2026-12-09T03:00:00Z"), ...options });
    await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
    t.after(() => new Promise((res) => server.close(res)));
    return `http://127.0.0.1:${server.address().port}`;
  }
  const failing = { up: async () => { throw new Error("eastmoney down"); }, market: async () => { throw new Error("eastmoney down"); } };
  let backupAsked = 0;
  const withBackup = await serve({
    poolFetchers: failing,
    backupPoolFetchers: { up: async () => { backupAsked++; return { ...emPool, quoteDate: null }; }, market: async () => ({ total: 0, quoteDate: null, symbols: [] }) },
  });
  const body = await (await fetch(`${withBackup}/api/market/strongest`)).json();
  assert.deepEqual([body.state, body.source, backupAsked], ["ok", "ths", 1]);
  const without = await serve({ poolFetchers: failing });
  assert.equal((await (await fetch(`${without}/api/market/strongest`)).json()).state, "unavailable");
});

test("a leader's daily K read from Sina says so", async () => {
  const { createMarketService } = await import("../market-service.mjs");
  const market = createMarketService({
    now: () => new Date("2026-12-09T07:30:00Z"),
    fetchDailyBarsImpl: async (symbol) => ({ symbol, adjustment: "qfq", provider: "sina", bars: [{ date: "2026-12-08", open: 10, close: 10.5, high: 10.6, low: 9.9, volumeShares: 1000 }] }),
  });
  const history = await market.history(["sz000001"]);
  assert.equal(history.bars.length, 1);
  assert.ok(history.warnings.some((w) => /新浪/.test(w)), history.warnings.join(" | "));
});

test("reasonTags splits a Tonghuashun reason into tags", () => {
  assert.deepEqual(reasonTags("DeepSeek概念+智算云服务+华为昇腾"), ["DeepSeek概念", "智算云服务", "华为昇腾"]);
  assert.deepEqual(reasonTags(" 算力 ＋算力+ +ＤeepSeek 概念"), ["算力", "DeepSeek概念"]);
  assert.deepEqual(reasonTags("a".repeat(21) + "+量子科技"), ["量子科技"]);
  assert.deepEqual(reasonTags(null), []);
  assert.equal(reasonTags(Array.from({ length: 12 }, (_, i) => `标签${i}`).join("+")).length, 8);
});

test("the Tonghuashun pool carries each stock's reasons", () => {
  const ths = parseThsLimitUpPool({ status_code: 0, data: { page: { total: 2 }, info: [
    { code: "600797", name: "浙大网新", change_rate: 9.96, high_days: "3天3板", open_num: 0, reason_type: "DeepSeek概念+智算云服务+华为昇腾" },
    { code: "600126", name: "杭钢股份", change_rate: 9.97, high_days: "2天2板", open_num: 0 },
  ] } });
  assert.deepEqual(ths.stocks.map((s) => s.reasons), [["DeepSeek概念", "智算云服务", "华为昇腾"], []]);
});

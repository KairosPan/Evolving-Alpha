import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuoteDays, closesIn, DAY_ASKS, QUOTE_PURPOSES } from "../quote-days.mjs";
import { createQuoteGate } from "../quote-gate.mjs";
import { createStore } from "../workbench-store.mjs";

// 2026-12-18 is a Friday; the trading day before is 12-17.
const DAY = "2026-12-18";
const BEFORE = "2026-12-17";
const at = (date, hms) => Date.parse(`${date}T${hms}+08:00`);
const stamp = (date, hms) => `${date}T${hms}+08:00`;
const codes = (n, from = 0) => Array.from({ length: n }, (_, i) => `sz${String(1 + from + i).padStart(6, "0")}`);

// A quote as market-provider's fetchQuotes gives it.
function quote(symbol, { last = 11, previousClose = 10, open = 10.5, volumeShares = 1000, quotedAt = stamp(DAY, "15:00:03"), name = `股${symbol.slice(-3)}` } = {}) {
  return { symbol, name, last, previousClose, open, high: null, low: null, change: null, changePercent: null, volumeShares, amountCny: null, quotedAt, provider: "tencent", kind: "equity" };
}

// A reader on a fresh cache directory with a clock the test moves, a fake
// source that answers every code with `answer(symbol)`, and a quote gate on
// the same clock whose waits move it.
function setup({ clock: start = at(DAY, "15:10:00"), answer = (symbol) => quote(symbol), fetch = null, getStore = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quote-days-"));
  const env = { dir, clock: start, calls: [], answer };
  env.store = () => createStore({ dir });
  env.now = () => new Date(env.clock);
  env.gate = createQuoteGate({ now: env.now, sleep: async (ms) => { env.clock += ms; } });
  env.fetch = fetch ?? (async (symbols) => { env.calls.push([...symbols]); return symbols.map((symbol) => env.answer(symbol)); });
  env.days = createQuoteDays({ getStore: getStore ?? env.store, gate: env.gate, fetchQuotesImpl: env.fetch, now: env.now });
  env.file = (date) => JSON.parse(readFileSync(join(dir, `quotes-${date}.json`), "utf8"));
  return env;
}

test("the day's closes after 15:00 are one request for up to a hundred codes, kept in the day's file", async () => {
  const env = setup();
  const symbols = codes(30);
  const out = await env.days.read({ day: DAY, purpose: "close", symbols });
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0], symbols);
  assert.equal(out.asked, 1);
  assert.equal(out.date, DAY);
  assert.deepEqual(out.missing, []);
  assert.equal(out.values.size, 30);
  assert.ok(Math.abs(out.values.get("sz000001").change - 10) < 1e-9);
  const file = env.file(DAY);
  assert.equal(Object.keys(file.quotes).length, 30);
  assert.equal(file.asks.length, 1);
  assert.equal(file.asks[0].purpose, "close");
  assert.equal(file.asks[0].codes, 30);
  assert.equal(file.asks[0].ok, true);
  assert.equal(env.days.closesOf(DAY).size, 30);
  assert.ok(Math.abs(env.days.closesOf(DAY).get("sz000030").change - 10) < 1e-9);
});

test("a hundred and fifty codes take two requests, a hundred at most each", async () => {
  const env = setup();
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(150) });
  assert.deepEqual(env.calls.map((call) => call.length), [100, 50]);
  assert.equal(out.asked, 2);
  assert.equal(out.values.size, 150);
});

test("what is kept for the day is not read again", async () => {
  const env = setup();
  await env.days.read({ day: DAY, purpose: "close", symbols: codes(30) });
  const again = await env.days.read({ day: DAY, purpose: "close", symbols: codes(32) });
  assert.deepEqual(env.calls[1], ["sz000031", "sz000032"], "only the two not kept");
  assert.equal(again.asked, 1);
  assert.equal(again.values.size, 32);
  const third = await env.days.read({ day: DAY, purpose: "close", symbols: codes(32) });
  assert.equal(env.calls.length, 2, "all kept: nothing sent");
  assert.equal(third.asked, 0);
  assert.equal(third.values.size, 32);
  assert.equal(env.days.account(DAY).used.close, 2);
});

test("at 08:50 the closes of the day before are kept as that day's, and counted on today's account", async () => {
  const env = setup({ clock: at(DAY, "08:50:00"), answer: (symbol) => quote(symbol, { quotedAt: stamp(BEFORE, "15:00:02") }) });
  const out = await env.days.read({ day: DAY, purpose: "previousClose", symbols: codes(3) });
  assert.equal(out.date, BEFORE);
  assert.equal(out.asked, 1);
  assert.equal(out.values.size, 3);
  assert.equal(Object.keys(env.file(BEFORE).quotes).length, 3, "the quotes are the day before's");
  assert.equal(env.days.account(DAY).used.previousClose, 1, "the ask is today's");
  assert.equal(env.days.account(BEFORE).total, 0);
  assert.equal(env.days.closesOf(BEFORE).size, 3, "scoring the day before finds them");
});

test("closes read the afternoon before are not read again at 08:50", async () => {
  const env = setup({ clock: at(BEFORE, "15:20:00"), answer: (symbol) => quote(symbol, { quotedAt: stamp(BEFORE, "15:00:02") }) });
  await env.days.read({ day: BEFORE, purpose: "close", symbols: codes(5) });
  env.clock = at(DAY, "08:50:00");
  const out = await env.days.read({ day: DAY, purpose: "previousClose", symbols: codes(6) });
  assert.deepEqual(env.calls[1], ["sz000006"]);
  assert.equal(out.values.size, 6);
});

test("a quote of another day does not count and is not kept", async () => {
  // A stock whose quote still carries 12-17 at 15:10 on 12-18 (suspended, say).
  const env = setup({ answer: (symbol) => quote(symbol, symbol === "sz000002" ? { quotedAt: stamp(BEFORE, "15:00:02") } : {}) });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.deepEqual([...out.values.keys()], ["sz000001", "sz000003"]);
  assert.deepEqual(out.missing, ["sz000002"]);
  assert.equal(env.file(DAY).quotes.sz000002, undefined);
  assert.equal(env.file(DAY).asks[0].other, 1);
  assert.equal(readdirSync(env.dir).includes(`quotes-${BEFORE}.json`), false, "nor kept as the other day's");
});

test("a quote from before 14:58 is not the close; a suspended stock has none and is not asked again", async () => {
  const env = setup({ answer: (symbol) => quote(symbol, {
    sz000001: { quotedAt: stamp(DAY, "13:41:00") },  // stopped in the afternoon
    sz000002: { volumeShares: 0, last: 10, open: null }, // suspended all day
  }[symbol] ?? {}) });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.deepEqual([...out.values.keys()], ["sz000003"]);
  assert.deepEqual(out.missing, ["sz000001", "sz000002"]);
  assert.equal(env.days.closesOf(DAY).has("sz000002"), false);
  await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.deepEqual(env.calls[1], ["sz000001"], "the suspended one is settled for the day");
});

test("each purpose has its count: three closes before, one opening, three closes; seven in all", async () => {
  assert.deepEqual(Object.fromEntries(Object.entries(QUOTE_PURPOSES).map(([key, purpose]) => [key, purpose.asks])), { previousClose: 3, open: 1, close: 3 });
  assert.equal(DAY_ASKS, 7);
  const env = setup({ clock: at(DAY, "08:50:00"), answer: (symbol) => quote(symbol, { quotedAt: stamp(BEFORE, "15:00:02") }) });
  const morning = await env.days.read({ day: DAY, purpose: "previousClose", symbols: codes(350) });
  assert.equal(morning.asked, 3);
  assert.equal(morning.values.size, 300);
  assert.equal(morning.missing.length, 50);
  assert.match(morning.reason, /上一交易日收盘今天已经读了 3 次/);
  env.clock = at(DAY, "09:26:00");
  env.answer = (symbol) => quote(symbol, { quotedAt: stamp(DAY, "09:26:00"), last: 10.6 });
  const opening = await env.days.read({ day: DAY, purpose: "open", symbols: ["sz000001"] });
  assert.equal(opening.asked, 1);
  const again = await env.days.read({ day: DAY, purpose: "open", symbols: ["sz000002"] });
  assert.equal(again.asked, 0);
  assert.match(again.reason, /开盘价今天已经读了 1 次/);
  env.clock = at(DAY, "15:10:00");
  env.answer = (symbol) => quote(symbol);
  const closing = await env.days.read({ day: DAY, purpose: "close", symbols: codes(350) });
  assert.equal(closing.asked, 3);
  assert.match(closing.reason, /当天收盘今天已经读了 3 次/);
  assert.equal(env.calls.length, DAY_ASKS);
  const account = env.days.account(DAY);
  assert.deepEqual([account.total, account.left, account.used], [7, 0, { previousClose: 3, open: 1, close: 3 }]);
});

test("seven a day are kept across processes: what another wrote counts", async () => {
  const env = setup({ clock: at(DAY, "15:30:00") });
  const asks = [
    ...["previousClose", "previousClose", "previousClose", "open"].map((purpose, i) => ({ id: `x${i}`, at: stamp(DAY, "09:00:00"), purpose, codes: 100, ok: true })),
    ...[1, 2, 3].map((i) => ({ id: `c${i}`, at: stamp(DAY, "15:11:00"), purpose: "close", codes: 100, ok: false, error: "PROVIDER_TIMEOUT" })),
  ];
  env.store().writeJson(`quotes-${DAY}.json`, { v: 1, date: DAY, asks, quotes: {} });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.equal(env.calls.length, 0);
  assert.equal(out.asked, 0);
  assert.match(out.reason, /当天收盘今天已经读了 3 次/);
  assert.deepEqual(env.days.account(DAY), { total: 7, left: 0, used: { previousClose: 3, open: 1, close: 3 }, asks });
});

test("the seven are seven whatever the asks were for", async () => {
  const env = setup();
  const asks = Array.from({ length: 7 }, (_, i) => ({ id: `y${i}`, at: stamp(DAY, "10:00:00"), purpose: "something else", codes: 1, ok: true }));
  env.store().writeJson(`quotes-${DAY}.json`, { v: 1, date: DAY, asks, quotes: {} });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(1) });
  assert.equal(env.calls.length, 0);
  assert.match(out.reason, /今天的 7 次报价已经用完/);
});

test("an ask is counted before it is sent: a failed one counts, and the gate then cools", async () => {
  let sent = 0;
  const env = setup({ fetch: async () => { sent++; throw Object.assign(new Error("腾讯行情请求超时。"), { code: "PROVIDER_TIMEOUT" }); } });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.equal(sent, 1);
  assert.equal(out.asked, 1);
  assert.equal(out.values.size, 0);
  assert.match(out.reason, /没读到/);
  const [ask] = env.file(DAY).asks;
  assert.equal(ask.ok, false);
  assert.equal(ask.error, "PROVIDER_TIMEOUT");
  assert.ok(env.gate.coolingUntil(), "the gate cools after the failure");
  const held = await env.days.read({ day: DAY, purpose: "close", symbols: codes(3) });
  assert.equal(sent, 1, "nothing is sent while cooling");
  assert.equal(held.asked, 0);
  assert.match(held.reason, /腾讯报价没回应/);
  assert.equal(env.days.account(DAY).used.close, 1, "a read the gate holds back is not counted");
});

test("an answer without one priced quote is a failure: counted, and the gate cools", async () => {
  const env = setup({ answer: (symbol) => quote(symbol, { last: null, quotedAt: null }) });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(2) });
  assert.equal(out.asked, 1);
  assert.equal(out.values.size, 0);
  assert.equal(env.file(DAY).asks[0].ok, false);
  assert.ok(env.gate.coolingUntil());
});

test("outside its hours, or for a day that is not today, a purpose sends nothing", async () => {
  const cases = [
    [at(DAY, "14:30:00"), DAY, "close", /15:00 之后/],
    [at(DAY, "09:20:00"), DAY, "previousClose", /09:15/],
    [at(DAY, "09:20:00"), DAY, "open", /09:25 之后/],
    [at(DAY, "15:10:00"), BEFORE, "close", /只读当天的/],
    [at("2026-12-19", "15:10:00"), "2026-12-19", "close", /不是交易日/],
  ];
  for (const [clock, day, purpose, reason] of cases) {
    const env = setup({ clock });
    const out = await env.days.read({ day, purpose, symbols: codes(2) });
    assert.equal(env.calls.length, 0, `${day} ${purpose}`);
    assert.equal(out.asked, 0);
    assert.match(out.reason, reason);
    assert.deepEqual(out.missing, codes(2));
  }
});

test("codes the quote source does not take are never sent", async () => {
  const env = setup();
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: ["bj920001", "sh000001", "sz000001", "sz000001"] });
  assert.deepEqual(env.calls, [["sz000001"]]);
  assert.deepEqual(out.unquotable, ["bj920001", "sh000001"]);
  assert.deepEqual(out.missing, []);
});

test("the opening price is read after 09:25 and still there after the close is read", async () => {
  const env = setup({ clock: at(DAY, "09:26:00"), answer: (symbol) => quote(symbol, { quotedAt: stamp(DAY, "09:26:00"), last: 10.6, open: 10.5 }) });
  const out = await env.days.read({ day: DAY, purpose: "open", symbols: ["sz000001"] });
  assert.equal(out.date, DAY);
  assert.deepEqual(Object.keys(out.values.get("sz000001")).sort(), ["change", "name", "open", "previousClose"]);
  assert.ok(Math.abs(out.values.get("sz000001").change - 5) < 1e-9);
  assert.equal(env.days.closesOf(DAY).size, 0, "09:26 is no close");
  env.clock = at(DAY, "15:10:00");
  const later = createQuoteDays({ getStore: env.store, gate: env.gate, fetchQuotesImpl: async (symbols) => symbols.map((symbol) => quote(symbol, { open: 10.5, last: 11 })), now: env.now });
  await later.read({ day: DAY, purpose: "close", symbols: ["sz000001"] });
  assert.equal(later.opensOf(DAY).get("sz000001").open, 10.5);
  assert.ok(Math.abs(later.closesOf(DAY).get("sz000001").change - 10) < 1e-9);
});

test("nothing is sent when the ask cannot be written down first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quote-days-"));
  const real = createStore({ dir });
  const broken = { ...real, writeJson: () => { throw new Error("disk full"); } };
  const env = setup({ getStore: () => broken });
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(2) });
  assert.equal(env.calls.length, 0);
  assert.equal(out.asked, 0);
  assert.match(out.reason, /记账写不进去/);
});

test("a damaged account file sends nothing that day", async () => {
  const env = setup();
  writeFileSync(join(env.dir, `quotes-${DAY}.json`), "{ half a fi");
  const out = await env.days.read({ day: DAY, purpose: "close", symbols: codes(2) });
  assert.equal(env.calls.length, 0);
  assert.match(out.reason, /记账文件读不了/);
  assert.equal(readFileSync(join(env.dir, `quotes-${DAY}.json`), "utf8"), "{ half a fi", "left as it is");
});

test("a bad purpose, day or list of codes is a caller's error", async () => {
  const env = setup();
  await assert.rejects(env.days.read({ day: DAY, purpose: "noon", symbols: [] }), RangeError);
  await assert.rejects(env.days.read({ day: "12-18", purpose: "close", symbols: [] }), RangeError);
  await assert.rejects(env.days.read({ day: DAY, purpose: "close", symbols: "sz000001" }), RangeError);
});

test("closesIn reads a kept file without the reader: the day's closes only", () => {
  const file = { v: 1, date: DAY, asks: [], quotes: {
    sz000001: { name: "甲", last: 11, previousClose: 10, open: 10.2, volumeShares: 5, quotedAt: stamp(DAY, "15:00:03") },
    sz000002: { name: "乙", last: 9, previousClose: 10, open: 10, volumeShares: 0, quotedAt: stamp(DAY, "15:00:03") },
    sz000003: { name: "丙", last: 9, previousClose: 10, open: 10, volumeShares: 5, quotedAt: stamp(DAY, "11:30:00") },
    sz000004: { name: "丁", last: 9, previousClose: 10, open: 10, volumeShares: 5, quotedAt: stamp(BEFORE, "15:00:03") },
  } };
  const closes = closesIn(file, DAY);
  assert.deepEqual([...closes.keys()], ["sz000001"]);
  assert.ok(Math.abs(closes.get("sz000001").change - 10) < 1e-9);
  assert.equal(closesIn(null, DAY).size, 0);
  assert.equal(closesIn({ quotes: "x" }, DAY).size, 0);
});

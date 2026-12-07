import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedgerBuilder } from "../evolution-drill.mjs";
import { createModeService } from "../mode-service.mjs";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-watch-"));
const S01 = "S01-D-core-repair", R06 = "R06-D-old-dragon-platform";
const bj = (hhmm) => new Date(`2026-12-07T${hhmm}:00+08:00`).toISOString();

// Today's plan (Monday 12-07) has two resting orders at 21.36 and one opening buy.
async function ledger() {
  const dir = join(fresh(), "store");
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-03");
  builder.day("2026-12-04", "2026-12-07", {
    state: "REPAIR", activate: [S01, R06], table: { [S01]: { REPAIR: 0.22 }, [R06]: { REPAIR: 0.15 } },
    signals: [
      { playbookId: S01, code: "sh600010", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } },
      { playbookId: R06, code: "sh600410", entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 } },
      { playbookId: R06, code: "sz000158", entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 } },
    ],
  });
  return { store: dir, namespace: "main" };
}
// Quotes whose low is set per code for each round.
function market() {
  const lows = new Map(), asked = [];
  return {
    asked, lows,
    quotes: async (symbols) => {
      asked.push(symbols);
      return { cache: { state: "fresh" }, quotes: symbols.map((symbol) => ({ symbol, last: 21.6, low: lows.get(symbol) ?? 21.5, changePercent: 0, quality: "current", qualityLabel: "实时" })) };
    },
  };
}
async function make({ at = "09:40", evolution, dataDir = join(fresh(), "data"), quotes = market() } = {}) {
  let time = bj(at);
  const service = createModeService({ store: createStore({ dir: dataDir }), evolution: evolution ?? (await ledger()), now: () => new Date(time), market: quotes, drillRoot: () => join(fresh(), "drill") });
  return { service, dataDir, quotes, setTime: (hhmm) => { time = bj(hhmm); } };
}
const lines = (dataDir) => (existsSync(join(dataDir, "touches.jsonl")) ? readFileSync(join(dataDir, "touches.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

test("in the session the resting orders are watched: one request for their codes, and a touch is kept with when it was last seen untouched", async () => {
  const { service, dataDir, quotes, setTime } = await make();
  await service.watchOnce();
  assert.deepEqual(quotes.asked, [["sh600410", "sz000158"]], "only the resting orders, the opening buy is decided at 9:30");
  assert.deepEqual(lines(dataDir), [], "nothing touched, nothing written");
  setTime("09:41");
  quotes.lows.set("sh600410", 21.3);
  await service.watchOnce();
  assert.deepEqual(lines(dataDir).map(({ date, signalId, from, to }) => [date, signalId, from, to]),
    [["2026-12-07", `${R06}:2026-12-04:sh600410`, bj("09:40"), bj("09:41")]]);
  // A touched order is not asked about again.
  setTime("09:42");
  await service.watchOnce();
  assert.deepEqual(quotes.asked.at(-1), ["sz000158"]);
  assert.deepEqual([...service.touchesFor("2026-12-07")], [[`${R06}:2026-12-04:sh600410`, { from: bj("09:40"), to: bj("09:41") }]]);
});

test("a touch seen at the first look has no untouched time: it may have been any time since the open", async () => {
  const quotes = market();
  quotes.lows.set("sz000158", 21.36);
  const { service, dataDir } = await make({ at: "10:05", quotes });
  await service.watchOnce();
  assert.deepEqual(lines(dataDir).map(({ signalId, from, to }) => [signalId, from, to]), [[`${R06}:2026-12-04:sz000158`, null, bj("10:05")]]);
});

test("nothing is watched outside the session, without a plan for today, or in a drill", async () => {
  for (const at of ["09:00", "15:30"]) {
    const { service, quotes, dataDir } = await make({ at });
    await service.watchOnce();
    assert.deepEqual([quotes.asked, existsSync(dataDir)], [[], false], at);
  }
  const none = createModeService({ store: createStore({ dir: join(fresh(), "data") }), evolution: null, now: () => new Date(bj("10:00")), market: market() });
  await none.watchOnce();
  const { service, quotes } = await make();
  await service.setDrill(true);
  await service.watchOnce();
  assert.deepEqual(quotes.asked, [], "a drill's codes are no stock's");
});

test("a quote that is not today's, or has no low, tells nothing", async () => {
  const stale = { asked: [], quotes: async (symbols) => ({ cache: { state: "stale" }, quotes: symbols.map((symbol) => ({ symbol, last: 20, low: 20, quality: "stale", qualityLabel: "x" })) }) };
  const a = await make({ quotes: stale });
  await a.service.watchOnce();
  assert.deepEqual(lines(a.dataDir), []);
  const down = { quotes: async () => { throw new Error("offline"); } };
  const b = await make({ quotes: down });
  await b.service.watchOnce(); // never rejects
  assert.deepEqual(lines(b.dataDir), []);
});

test("a broken line of the touches file is skipped; the first touch of a signal is the one that counts", async () => {
  const { service, dataDir, quotes, setTime } = await make();
  quotes.lows.set("sh600410", 21);
  await service.watchOnce();
  const id = `${R06}:2026-12-04:sh600410`;
  writeFileSync(join(dataDir, "touches.jsonl"), `${readFileSync(join(dataDir, "touches.jsonl"), "utf8")}{"half\n${JSON.stringify({ date: "2026-12-07", signalId: id, from: bj("11:00"), to: bj("11:01") })}\n`);
  setTime("11:30");
  assert.deepEqual(service.touchesFor("2026-12-07").get(id), { from: null, to: bj("09:40") });
});

test("the watch runs on a timer while started, and stops", async () => {
  const pending = [];
  const timers = { setTimeout: (fn, ms) => { pending.push({ fn, ms }); return pending.length; }, clearTimeout: (id) => { if (pending[id - 1]) pending[id - 1].fn = null; } };
  const quotes = market();
  const evolution = await ledger();
  const service = createModeService({ store: createStore({ dir: join(fresh(), "data") }), evolution, now: () => new Date(bj("10:00")), market: quotes, timers });
  service.startWatch();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quotes.asked.length, 1, "a first look at once");
  assert.equal(pending.at(-1).ms, 60000);
  service.stopWatch();
  assert.equal(pending.at(-1).fn, null);
});

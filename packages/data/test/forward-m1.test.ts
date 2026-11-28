import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { captureM, parseCodes, universeFromD1 } from "#data/capture.ts";
import type { CaptureMParams } from "#data/capture.ts";
import { DataContractError, formatManifestJson } from "#data/format.ts";
import { CaptureError, LOCK_NAME } from "#data/forward.ts";
import { sha256Hex } from "#data/hash.ts";
import { formatM1Csv, loadM1Day, m1AsOf, parseM1Csv } from "#data/m1.ts";
import type { MinuteBar } from "#data/m1.ts";
import { getText, SourceRequestError } from "#data/sources/http.ts";
import { EVENT_SOURCES, MINUTE_SOURCES } from "#data/sources/registry.ts";
import { parseTencentMinute, tencentMinute, TencentMinuteFormatError } from "#data/sources/tencent-minute.ts";
import type { MinuteSource } from "#data/sources/types.ts";
import { bar, sec, writeStoreDir } from "./helpers.ts";

// Authored from the documented Tencent mkline format (see tencent-minute.ts), not recorded from a live response.
const FIXTURE = readFileSync(new URL("./fixtures/tencent-m1-sh600519.json", import.meta.url), "utf8");
const D = "2026-11-27";
const AFTER_CLOSE = Date.parse(`${D}T15:10:00+08:00`);
const tmp = () => mkdtempSync(join(tmpdir(), "m1-test-"));
const noSleep = async () => {};

function mb(code: string, minute: string, c: number, v = 10_000): MinuteBar {
  return { code, minute, open: c, high: c + 1, low: c - 1, close: c, volume: v, amount: null };
}

// The original tests use tiny days and partial code lists; the coverage / bar-count floors get their own tests below.
const capM = (p: CaptureMParams, d?: Parameters<typeof captureM>[1]) => captureM({ minBarsPerCode: 1, minCoverage: 0, ...p }, d);

function fakeSource(data: Record<string, MinuteBar[] | Error>, calls: string[] = []): MinuteSource {
  return {
    name: "fake-minute",
    version: "test/1",
    supports: (code) => !code.startsWith("bj"),
    async fetchDay(code) {
      calls.push(code);
      const d = data[code];
      if (d instanceof Error) throw d;
      return d ?? [];
    },
  };
}

test("tencent parser: keeps only the requested date, converts 元->分 and 手->股, leaves amount empty", () => {
  const bars = parseTencentMinute(FIXTURE, "sh600519", D);
  assert.deepEqual(bars.map((b) => b.minute), ["09:30", "09:31", "09:32", "11:30", "13:01", "15:00"]);
  assert.deepEqual(bars[1], { code: "sh600519", minute: "09:31", open: 145500, close: 145620, high: 145688, low: 145490, volume: 8800, amount: null });
  assert.equal(parseTencentMinute(FIXTURE, "sh600519", "2026-11-26").length, 2);
  assert.equal(parseTencentMinute(FIXTURE, "sh600519", "2026-11-25").length, 0);
});

test("tencent parser: refuses error status, missing node, 3rd-decimal prices, fractional lots, unordered rows", () => {
  assert.throws(() => parseTencentMinute('{"code":-1,"data":{}}', "sh600519", D), TencentMinuteFormatError);
  assert.throws(() => parseTencentMinute("not json", "sh600519", D), TencentMinuteFormatError);
  assert.throws(() => parseTencentMinute(FIXTURE, "sz000001", D), /no "m1" rows/);
  const row = (r: unknown[]) => JSON.stringify({ code: 0, data: { sh600519: { m1: r } } });
  assert.throws(() => parseTencentMinute(row([["202611270931", "10.001", "10.00", "10.00", "10.00", "1"]]), "sh600519", D), /bad price/);
  assert.throws(() => parseTencentMinute(row([["202611270931", "10.00", "10.00", "10.00", "10.00", "1.5"]]), "sh600519", D), /bad volume/);
  assert.throws(() => parseTencentMinute(row([["202611270800", "10.00", "10.00", "10.00", "10.00", "1"]]), "sh600519", D), /outside the trading session/);
  assert.throws(
    () => parseTencentMinute(row([["202611270932", "10.00", "10.00", "10.00", "10.00", "1"], ["202611270931", "10.00", "10.00", "10.00", "10.00", "1"]]), "sh600519", D),
    /strictly ascending/,
  );
});

test("tencent adapter: one URL per code, no network for unsupported codes", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (u: string) => {
    urls.push(String(u));
    return new Response(FIXTURE, { status: 200 });
  }) as unknown as typeof fetch;
  const bars = await tencentMinute.fetchDay("sh600519", D, { fetchImpl, sleep: noSleep });
  assert.equal(bars.length, 6);
  assert.deepEqual(urls, ["https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=sh600519,m1,,320"]);
  await assert.rejects(tencentMinute.fetchDay("bj830001", D, { fetchImpl, sleep: noSleep }), /unsupported exchange/);
  assert.equal(urls.length, 1);
});

test("http: bounded retries with backoff and a per-request timeout signal", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const signals: (AbortSignal | undefined)[] = [];
  const flaky = (async (_u: string, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    if (++calls < 3) throw new Error("ECONNRESET");
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await getText("https://x.invalid/", "t", { fetchImpl: flaky, sleep: async (ms) => void sleeps.push(ms) }), "ok");
  assert.deepEqual(sleeps, [2000, 5000]);
  assert.ok(signals.every((s) => s instanceof AbortSignal));

  calls = 0;
  const down = (async () => {
    calls++;
    return new Response("", { status: 503 });
  }) as unknown as typeof fetch;
  await assert.rejects(getText("https://x.invalid/", "t", { fetchImpl: down, sleep: noSleep }), (e: unknown) => e instanceof SourceRequestError && /4 attempts: .*HTTP 503/.test(e.message));
  assert.equal(calls, 4);

  // A hung request is cut by the timeout, then retried, then given up on.
  // (AbortSignal.timeout's timer is unref'd; a real hung socket keeps the loop alive, so the fake holds a ref'd timer.)
  const hang = ((_u: string, init?: RequestInit) =>
    new Promise((_r, reject) => {
      const keepAlive = setTimeout(() => {}, 10_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason);
      });
    })) as unknown as typeof fetch;
  await assert.rejects(getText("https://x.invalid/", "t", { fetchImpl: hang, sleep: noSleep, timeoutMs: 5, backoffMs: [1] }), /2 attempts/);
});

test("registries: tencent-minute is the M adapter, E has no default source", () => {
  assert.deepEqual(Object.keys(MINUTE_SOURCES), ["tencent-minute"]);
  assert.deepEqual(Object.keys(EVENT_SOURCES), []);
});

test("capture-m writes one day file and a manifest whose sha256 matches; load validates it", async () => {
  const store = tmp();
  const calls: string[] = [];
  const src = fakeSource({ sz000001: [mb("sz000001", "09:31", 1000), mb("sz000001", "09:32", 1001)], sh600000: [mb("sh600000", "09:31", 800)], sz000002: new Error("timeout") }, calls);
  const r = await capM({ store, date: D, codes: ["sz000002", "sz000001", "sh600000"], source: src }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.deepEqual(calls, ["sh600000", "sz000001", "sz000002", "sz000002"]); // sorted, sequential; the network miss retried once
  assert.equal(r.dataPath, "m1/bars/2026/2026-11-27.csv");
  const csv = readFileSync(join(store, r.dataPath), "utf8");
  const manifest = JSON.parse(readFileSync(join(store, r.manifestPath), "utf8"));
  assert.equal(manifest.sha256, sha256Hex(csv));
  assert.equal(manifest.rows, 3);
  assert.equal(manifest.codes_captured, 2);
  assert.deepEqual(manifest.missing, [{ code: "sz000002", kind: "OTHER", reason: "timeout" }]); // unclassified, not presumed network
  assert.equal(manifest.availability_basis, "SOURCE_LABEL_RECEIVED_AFTER_CLOSE");
  assert.equal(csv, "code,minute,open,high,low,close,volume,amount\nsh600000,09:31,800,801,799,800,10000,\nsz000001,09:31,1000,1001,999,1000,10000,\nsz000001,09:32,1001,1002,1000,1001,10000,\n");
  const day = loadM1Day(store, D);
  assert.equal(day?.bars.get("sz000001")?.length, 2);
  assert.equal(existsSync(join(store, LOCK_NAME)), false);
});

test("capture-m is write-once: identical re-capture is a no-op, a different one is refused and changes nothing", async () => {
  const store = tmp();
  const data = { sz000001: [mb("sz000001", "09:31", 1000)] };
  await capM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const csvPath = join(store, "m1/bars/2026/2026-11-27.csv");
  const jsonPath = join(store, "m1/bars/2026/2026-11-27.json");
  const before = [readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")];
  const again = await capM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE + 60_000, sleep: noSleep });
  assert.equal(again.status, "noop");
  assert.deepEqual([readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")], before); // fetched_at not rewritten
  await assert.rejects(
    capM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 1005)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    (e: unknown) => e instanceof CaptureError && /write-once/.test(e.message),
  );
  assert.deepEqual([readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")], before);
});

test("capture-m finishes an interrupted commit only when the orphan data file is identical", async () => {
  const store = tmp();
  const data = { sz000001: [mb("sz000001", "09:31", 1000)] };
  await capM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const jsonPath = join(store, "m1/bars/2026/2026-11-27.json");
  const { rmSync } = await import("node:fs");
  rmSync(jsonPath);
  const r = await capM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.ok(loadM1Day(store, D));
  rmSync(jsonPath);
  await assert.rejects(
    capM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 999)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    /write-once/,
  );
});

test("capture-m refuses: another day, an open session, a held lock, and all-codes-failed writes nothing", async () => {
  const store = tmp();
  const src = fakeSource({ sz000001: [mb("sz000001", "09:31", 1000)] });
  const p = { store, date: D, codes: ["sz000001"], source: src };
  await assert.rejects(capM(p, { now: () => Date.parse("2026-11-28T10:00:00+08:00"), sleep: noSleep }), /must run on 2026-11-27/);
  await assert.rejects(capM(p, { now: () => Date.parse(`${D}T14:59:00+08:00`), sleep: noSleep }), /after 15:05/);
  writeFileSync(join(store, LOCK_NAME), "capture-m other\n");
  await assert.rejects(capM(p, { now: () => AFTER_CLOSE, sleep: noSleep }), /one at a time/);
  const { rmSync } = await import("node:fs");
  rmSync(join(store, LOCK_NAME));
  await assert.rejects(
    capM({ ...p, source: fakeSource({ sz000001: new Error("ETIMEDOUT") }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    /nothing written/,
  );
  assert.equal(existsSync(join(store, "m1/bars/2026/2026-11-27.csv")), false);
  assert.equal(existsSync(join(store, LOCK_NAME)), false);
  assert.throws(() => parseCodes("sz000001,600000"), /invalid code/);
});

test("capture-m --universe takes the stock codes of the latest D1 day on or before the date", () => {
  const store = tmp();
  writeStoreDir(store, {
    calendar: ["2026-11-25", "2026-11-26", D],
    securities: [sec("sh000001", "1991-07-15", null, "INDEX"), sec("sh600000"), sec("sz000001")],
    days: {
      "2026-11-25": [bar("sh600000", "2026-11-25", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 })],
      "2026-11-26": [
        bar("sh000001", "2026-11-26", { o: 300000, h: 300000, l: 300000, c: 300000, pc: 300000 }),
        bar("sh600000", "2026-11-26", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 }),
        bar("sz000001", "2026-11-26", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 }),
      ],
    },
  });
  assert.deepEqual(universeFromD1(store, D), ["sh600000", "sz000001"]);
  assert.throws(() => universeFromD1(store, "2026-11-01"), CaptureError);
});

test("load refuses a tampered day, a bad manifest and a bar received before it existed", async () => {
  const store = tmp();
  await capM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 1000)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const csvPath = join(store, "m1/bars/2026/2026-11-27.csv");
  const jsonPath = join(store, "m1/bars/2026/2026-11-27.json");
  const csv = readFileSync(csvPath, "utf8");
  const manifest = JSON.parse(readFileSync(jsonPath, "utf8"));
  writeFileSync(csvPath, csv.replace("1000,1001", "1000,1002"));
  assert.throws(() => loadM1Day(store, D), (e: unknown) => e instanceof DataContractError && /sha256/.test(e.message));
  writeFileSync(csvPath, csv);
  writeFileSync(jsonPath, formatManifestJson({ ...manifest, extra: 1 }));
  assert.throws(() => loadM1Day(store, D), /m1-day schema/);
  writeFileSync(jsonPath, formatManifestJson({ ...manifest, fetched_at: "2026-11-27T01:00:00Z" })); // 09:00 CST
  assert.throws(() => loadM1Day(store, D), /after fetched_at/);
  assert.throws(() => parseM1Csv("code,minute,open,high,low,close,volume,amount\nsz000001,09:31,10,9,9,10,1,\n", "x"), /outside/);
  assert.throws(() => formatM1Csv([mb("sz000001", "09:31", 10), mb("sz000001", "09:31", 10)]), /duplicate/);
});

test("m1 as-of view refuses future access and derives the same-minute volume baseline from earlier days only", async () => {
  const store = tmp();
  const days = ["2026-11-24", "2026-11-25", "2026-11-26", D];
  for (const [k, d] of days.entries()) {
    await capM(
      { store, date: d, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 1000, 1000 * (k + 1)), mb("sz000001", "10:00", 1000)] }) },
      { now: () => Date.parse(`${d}T15:10:00+08:00`), sleep: noSleep },
    );
  }
  const v = m1AsOf(store, `${D}T09:35:00+08:00`);
  assert.deepEqual(v.bars("sz000001", D)?.map((b) => b.minute), ["09:31"]); // 10:00 not yet available
  assert.equal(v.bar("sz000001", D, "09:31")?.volume, 4000);
  assert.throws(() => v.bar("sz000001", D, "10:00"), FutureDataAccessError);
  assert.throws(() => v.bar("sz000001", D, "09:35"), FutureDataAccessError); // label 09:35 is usable from 09:36
  assert.throws(() => v.bars("sz000001", "2026-11-28"), FutureDataAccessError);
  assert.deepEqual(v.sameMinuteVolumeBaseline("sz000001", "09:31", 2), { mean: 2500, days: 2 }); // 11-26, 11-25; never D
  assert.deepEqual(v.sameMinuteVolumeBaseline("sz000001", "09:31", 10), { mean: 2000, days: 3 });
  assert.equal(v.sameMinuteVolumeBaseline("sz000002", "09:31", 5), null);
  assert.equal(v.bars("sz000001", "2026-11-20"), undefined); // not archived
});

// ---- Fix round 1: breaker, coverage floor, second pass, commit-time clock, truncation, miss kinds, verification ----

const full = (code: string, n = 240): MinuteBar[] => {
  const out: MinuteBar[] = [];
  for (let t = 9 * 60 + 31; out.length < n && t <= 11 * 60 + 30; t++) out.push(mb(code, `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`, 1000));
  for (let t = 13 * 60 + 1; out.length < n && t <= 15 * 60; t++) out.push(mb(code, `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`, 1000));
  return out;
};
const codesN = (n: number) => Array.from({ length: n }, (_, i) => `sz${String(i + 1).padStart(6, "0")}`);
const m1Paths = (store: string) => [join(store, "m1/bars/2026/2026-11-27.csv"), join(store, "m1/bars/2026/2026-11-27.json")];

test("circuit breaker: N consecutive failed codes abort the run and write nothing", async () => {
  const store = tmp();
  const calls: string[] = [];
  const codes = codesN(30);
  const data: Record<string, MinuteBar[] | Error> = {};
  for (const c of codes) data[c] = new SourceRequestError("HTTP 403");
  data["sz000001"] = full("sz000001");
  await assert.rejects(
    captureM({ store, date: D, codes, source: fakeSource(data, calls), maxConsecutiveFailures: 5 }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    (e: unknown) => e instanceof CaptureError && /circuit breaker: 5 codes in a row/.test(e.message) && /nothing written/.test(e.message),
  );
  assert.equal(calls.length, 6); // one success, then five failures; no further requests
  assert.ok(m1Paths(store).every((f) => !existsSync(f)));
  assert.equal(existsSync(join(store, LOCK_NAME)), false);
  // A non-trading day (every code NO_BARS) trips it too, with the default N = 20.
  const calls2: string[] = [];
  await assert.rejects(captureM({ store, date: D, codes: codesN(50), source: fakeSource({}, calls2) }, { now: () => AFTER_CLOSE, sleep: noSleep }), /circuit breaker: 20/);
  assert.equal(calls2.length, 20);
});

test("coverage floor: below it nothing is written; the second pass recovers transient misses first", async () => {
  const store = tmp();
  const codes = codesN(20);
  const data: Record<string, MinuteBar[] | Error> = {};
  for (const c of codes) data[c] = full(c);
  data["sz000003"] = new SourceRequestError("timeout");
  data["sz000009"] = []; // suspended: NO_BARS, not retried
  // NO_BARS is out of the denominator: 18/19 = 94.7% < 95%
  await assert.rejects(
    captureM({ store, date: D, codes, source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    (e: unknown) => e instanceof CaptureError && /coverage 94\.7% \(18\/19 codes, UNSUPPORTED and NO_BARS excluded\) is below the floor 95\.0%; nothing written. Missing: NETWORK 1, NO_BARS 1/.test(e.message),
  );
  assert.ok(m1Paths(store).every((f) => !existsSync(f)));
  // The flaky code succeeds on the second pass: 19/19 passes.
  let tries = 0;
  const flaky: MinuteSource = {
    ...fakeSource(data),
    async fetchDay(code) {
      if (code === "sz000003" && tries++ === 0) throw new SourceRequestError("timeout");
      const d = data[code];
      if (code === "sz000003") return full(code);
      if (d instanceof Error) throw d;
      return d ?? [];
    },
  };
  const r = await captureM({ store, date: D, codes, source: flaky }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.equal(r.coverage, 1);
  assert.deepEqual(r.missing, [{ code: "sz000009", kind: "NO_BARS", reason: "no bars for 2026-11-27" }]);
  const manifest = JSON.parse(readFileSync(m1Paths(store)[1] as string, "utf8"));
  assert.deepEqual([manifest.coverage, manifest.min_coverage, manifest.min_bars_per_code], [1, 0.95, 235]);
});

test("truncated codes are missing, not archived; PARSE_ERROR is distinct from NETWORK; UNSUPPORTED is never requested", async () => {
  const store = tmp();
  const calls: string[] = [];
  const src = fakeSource(
    {
      sz000001: full("sz000001"),
      sz000002: full("sz000002", 120), // truncated
      sz000003: new TencentMinuteFormatError("tencent m1 sz000003: bad price 1.001"),
      sz000004: new SourceRequestError("HTTP 502"),
    },
    calls,
  );
  const r = await captureM({ store, date: D, codes: ["bj830001", "sz000001", "sz000002", "sz000003", "sz000004"], source: src, minCoverage: 0.25 }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.deepEqual(r.missing.map((m) => [m.code, m.kind]), [
    ["bj830001", "UNSUPPORTED"],
    ["sz000002", "TRUNCATED"],
    ["sz000003", "PARSE_ERROR"],
    ["sz000004", "NETWORK"],
  ]);
  assert.equal(r.coverage, 0.25); // 1 of 4 served codes; bj excluded from the denominator
  assert.ok(!calls.includes("bj830001"));
  assert.deepEqual(calls, ["sz000001", "sz000002", "sz000003", "sz000004", "sz000002", "sz000004"]); // PARSE_ERROR not retried
  assert.deepEqual([...(loadM1Day(store, D)?.bars.keys() ?? [])], ["sz000001"]);
});

test("the clock is re-checked right before committing: a run that crossed into the next day writes nothing", async () => {
  const store = tmp();
  let fetched = false;
  const src: MinuteSource = { ...fakeSource({}), async fetchDay(code) { fetched = true; return full(code); } };
  await assert.rejects(
    captureM({ store, date: D, codes: ["sz000001"], source: src }, { now: () => (fetched ? Date.parse("2026-11-28T00:00:01+08:00") : AFTER_CLOSE), sleep: noSleep }),
    /passed into 2026-11-28 before committing.*nothing was written/,
  );
  assert.ok(m1Paths(store).every((f) => !existsSync(f)));
});

test("verify: minute volumes summed against D1 daily volume, with unit hints per board", async () => {
  const { verifyM1AgainstD1 } = await import("#data/m1-verify.ts");
  const { storeFromBars } = await import("#data/store.ts");
  const store = tmp();
  const codes = ["sh600000", "sh688001", "sz000001", "sz300001"];
  const data: Record<string, MinuteBar[]> = {};
  for (const c of codes) data[c] = full(c); // 240 bars x 10000 股 = 2,400,000 股
  await captureM({ store, date: D, codes, source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const day = loadM1Day(store, D);
  assert.ok(day);
  const d1 = storeFromBars(
    [
      bar("sh600000", D, { o: 1000, h: 1001, l: 999, c: 1000, pc: 1000, v: 2_400_000 }),
      bar("sh688001", D, { o: 1000, h: 1001, l: 999, c: 1000, pc: 1000, v: 24_000 }), // minutes read 100x too large: 手 taken as 股?
      bar("sz000001", D, { o: 1000, h: 1001, l: 999, c: 1000, pc: 1000, v: 2_410_000 }), // within 1%
    ],
    [sec("sh600000"), sec("sh688001"), sec("sz000001"), sec("sz300001")],
    [D],
  );
  const r = verifyM1AgainstD1(day, d1, 0.01);
  assert.equal(r.compared, 3);
  assert.equal(r.withinTolerance, 2);
  assert.deepEqual(r.noDailyRow, ["sz300001"]);
  assert.deepEqual(r.mismatches.map((m) => [m.code, m.board, m.ratio, m.hint]), [["sh688001", "STAR", 100, "UNIT_x100"]]);
  assert.equal(r.byBoard.STAR?.medianRatio, 100);
  assert.equal(r.byBoard.MAIN?.compared, 2);
});

test("capture-m CLI: --dry-run needs --out, and --out may not be the store (offline usage checks)", () => {
  const run = (args: string[]) => {
    try {
      execFileSync(process.execPath, ["packages/data/scripts/capture-m.ts", ...args], { stdio: "pipe" });
      return { status: 0, stderr: "" };
    } catch (e) {
      return { status: (e as { status: number }).status, stderr: String((e as { stderr: Buffer }).stderr) };
    }
  };
  const store = tmp();
  assert.deepEqual(run(["--store", store, "--date", D, "--codes", "sz000001", "--dry-run"]).status, 2);
  const same = run(["--store", store, "--date", D, "--codes", "sz000001", "--dry-run", "--out", store]);
  assert.equal(same.status, 2);
  assert.match(same.stderr, /scratch directory/);
});

// ---- Fix round 2 ----

test("persistent failures in the second pass do not trip the breaker: 25 of 5000 failing, coverage above the floor, commits", async () => {
  const store = tmp();
  const codes = codesN(5000);
  // Interleave the failures so the first pass never sees 20 in a row; all 25 fail again in the second pass (consecutively).
  const failing = new Set(codes.filter((_, i) => i % 200 === 7).slice(0, 25));
  assert.equal(failing.size, 25);
  const one = full("sz000000", 1)[0] as MinuteBar;
  const calls: string[] = [];
  const src: MinuteSource = {
    name: "fake-minute", version: "test/1", supports: () => true,
    async fetchDay(code) {
      calls.push(code);
      if (failing.has(code)) throw new SourceRequestError("HTTP 502");
      return [{ ...one, code }];
    },
  };
  const r = await captureM({ store, date: D, codes, source: src, minBarsPerCode: 1, delayMs: 0 }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.equal(r.coverage, 4975 / 5000);
  assert.equal(r.missing.length, 25);
  assert.ok(r.missing.every((m) => m.kind === "NETWORK"));
  assert.equal(calls.length, 5025); // every failure retried once, none aborted
});

test("suspended codes (NO_BARS) do not lower coverage; unknown errors are OTHER", async () => {
  const store = tmp();
  const codes = codesN(10);
  const data: Record<string, MinuteBar[] | Error> = {};
  for (const c of codes) data[c] = full(c);
  data["sz000002"] = [];
  data["sz000004"] = [];
  data["sz000006"] = [];
  data["sz000008"] = new TypeError("adapter bug");
  // 6 captured / (10 - 3 NO_BARS) = 85.7%; it would be 60% if the suspended codes counted.
  const r = await captureM({ store, date: D, codes, source: fakeSource(data), minCoverage: 0.85 }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.coverage, 6 / 7);
  assert.deepEqual(r.missing.map((m) => [m.code, m.kind]), [["sz000002", "NO_BARS"], ["sz000004", "NO_BARS"], ["sz000006", "NO_BARS"], ["sz000008", "OTHER"]]);
});

test("verify-m CLI: exit 0 when volumes agree, 1 with a unit hint when they do not, 2 without the D1 day", async () => {
  const mStore = tmp();
  const dStore = tmp();
  await captureM({ store: mStore, date: D, codes: ["sh600000", "sh688001"], source: fakeSource({ sh600000: full("sh600000"), sh688001: full("sh688001") }) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const run = (args: string[]) => {
    try {
      return { status: 0, out: execFileSync(process.execPath, ["packages/data/scripts/verify-m.ts", ...args], { stdio: "pipe" }).toString() };
    } catch (e) {
      return { status: (e as { status: number }).status, out: String((e as { stdout: Buffer }).stdout) + String((e as { stderr: Buffer }).stderr) };
    }
  };
  const args = ["--m-store", mStore, "--d-store", dStore, "--date", D];
  const d1 = (star: number) =>
    writeStoreDir(dStore, {
      calendar: ["2026-11-26", D],
      securities: [sec("sh600000"), sec("sh688001")],
      days: {
        [D]: [
          bar("sh600000", D, { o: 1000, h: 1001, l: 999, c: 1000, pc: 1000, v: 2_400_000 }),
          bar("sh688001", D, { o: 1000, h: 1001, l: 999, c: 1000, pc: 1000, v: star }),
        ],
      },
    });
  d1(2_400_000);
  const ok = run(args);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /compared 2, within ±1\.0%: 2, mismatches: 0/);
  d1(24_000);
  const bad = run(args);
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /sh688001 STAR: minutes 2400000 vs daily 24000 \(ratio 100\.0000, UNIT_x100\)/);
  assert.equal(run(["--m-store", mStore, "--d-store", tmp(), "--date", D]).status, 2);
});

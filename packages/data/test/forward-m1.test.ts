import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { captureM, parseCodes, universeFromD1 } from "#data/capture.ts";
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

function fakeSource(data: Record<string, MinuteBar[] | Error>, calls: string[] = []): MinuteSource {
  return {
    name: "fake-minute",
    version: "test/1",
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
  const r = await captureM({ store, date: D, codes: ["sz000002", "sz000001", "sh600000"], source: src }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.deepEqual(calls, ["sh600000", "sz000001", "sz000002"]); // sorted, sequential
  assert.equal(r.dataPath, "m1/bars/2026/2026-11-27.csv");
  const csv = readFileSync(join(store, r.dataPath), "utf8");
  const manifest = JSON.parse(readFileSync(join(store, r.manifestPath), "utf8"));
  assert.equal(manifest.sha256, sha256Hex(csv));
  assert.equal(manifest.rows, 3);
  assert.equal(manifest.codes_captured, 2);
  assert.deepEqual(manifest.missing, [{ code: "sz000002", reason: "timeout" }]);
  assert.equal(manifest.availability_basis, "LIVE_RECEIPT");
  assert.equal(csv, "code,minute,open,high,low,close,volume,amount\nsh600000,09:31,800,801,799,800,10000,\nsz000001,09:31,1000,1001,999,1000,10000,\nsz000001,09:32,1001,1002,1000,1001,10000,\n");
  const day = loadM1Day(store, D);
  assert.equal(day?.bars.get("sz000001")?.length, 2);
  assert.equal(existsSync(join(store, LOCK_NAME)), false);
});

test("capture-m is write-once: identical re-capture is a no-op, a different one is refused and changes nothing", async () => {
  const store = tmp();
  const data = { sz000001: [mb("sz000001", "09:31", 1000)] };
  await captureM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const csvPath = join(store, "m1/bars/2026/2026-11-27.csv");
  const jsonPath = join(store, "m1/bars/2026/2026-11-27.json");
  const before = [readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")];
  const again = await captureM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE + 60_000, sleep: noSleep });
  assert.equal(again.status, "noop");
  assert.deepEqual([readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")], before); // fetched_at not rewritten
  await assert.rejects(
    captureM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 1005)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    (e: unknown) => e instanceof CaptureError && /write-once/.test(e.message),
  );
  assert.deepEqual([readFileSync(csvPath, "utf8"), readFileSync(jsonPath, "utf8")], before);
});

test("capture-m finishes an interrupted commit only when the orphan data file is identical", async () => {
  const store = tmp();
  const data = { sz000001: [mb("sz000001", "09:31", 1000)] };
  await captureM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  const jsonPath = join(store, "m1/bars/2026/2026-11-27.json");
  const { rmSync } = await import("node:fs");
  rmSync(jsonPath);
  const r = await captureM({ store, date: D, codes: ["sz000001"], source: fakeSource(data) }, { now: () => AFTER_CLOSE, sleep: noSleep });
  assert.equal(r.status, "written");
  assert.ok(loadM1Day(store, D));
  rmSync(jsonPath);
  await assert.rejects(
    captureM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 999)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
    /write-once/,
  );
});

test("capture-m refuses: another day, an open session, a held lock, and all-codes-failed writes nothing", async () => {
  const store = tmp();
  const src = fakeSource({ sz000001: [mb("sz000001", "09:31", 1000)] });
  const p = { store, date: D, codes: ["sz000001"], source: src };
  await assert.rejects(captureM(p, { now: () => Date.parse("2026-11-28T10:00:00+08:00"), sleep: noSleep }), /must run on 2026-11-27/);
  await assert.rejects(captureM(p, { now: () => Date.parse(`${D}T14:59:00+08:00`), sleep: noSleep }), /after 15:05/);
  writeFileSync(join(store, LOCK_NAME), "capture-m other\n");
  await assert.rejects(captureM(p, { now: () => AFTER_CLOSE, sleep: noSleep }), /one at a time/);
  const { rmSync } = await import("node:fs");
  rmSync(join(store, LOCK_NAME));
  await assert.rejects(
    captureM({ ...p, source: fakeSource({ sz000001: new Error("ETIMEDOUT") }) }, { now: () => AFTER_CLOSE, sleep: noSleep }),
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
  await captureM({ store, date: D, codes: ["sz000001"], source: fakeSource({ sz000001: [mb("sz000001", "09:31", 1000)] }) }, { now: () => AFTER_CLOSE, sleep: noSleep });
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
    await captureM(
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

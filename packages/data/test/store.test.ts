import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataContractError, formatBarsCsv, formatManifestJson, parseBarsCsv } from "#data/format.ts";
import { sha256Hex } from "#data/hash.ts";
import { loadStore, storeFromBars } from "#data/store.ts";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { bar, sec, writeStoreDir } from "./helpers.ts";

const CALENDAR: IsoDate[] = ["2026-02-10", "2026-02-11", "2026-02-12", "2026-02-13", "2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-03-02"];
const DATA_DAYS = CALENDAR.slice(0, 8);
const SECURITIES = [
  sec("sh000001", "1991-07-15", null, "INDEX"),
  sec("sh600010"),
  sec("sh600030"),
  sec("sz000020"),
  sec("sz000040", "2026-02-24"),
];

function miniBars(date: IsoDate, k: number): DailyBar[] {
  const out: DailyBar[] = [
    bar("sh000001", date, { o: 300000 + k, h: 301000 + k, l: 299000 + k, c: 300500 + k, pc: 300000 + k }),
    bar("sh600010", date, { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 }),
    bar("sh600030", date, { o: 500, h: 520, l: 495, c: 510, pc: 500, rw: true }),
    date === "2026-02-12"
      ? bar("sz000020", date, { o: 2000, h: 2000, l: 2000, c: 2000, pc: 2000, v: 0, s: "SUSPENDED" })
      : bar("sz000020", date, { o: 2000, h: 2050, l: 1990, c: 2020, pc: 2000 }),
  ];
  if (date >= "2026-02-24") out.push(bar("sz000040", date, { o: 800, h: 880, l: 790, c: 870, pc: 800 }));
  return out;
}

function miniSpec() {
  const days: Record<IsoDate, DailyBar[]> = {};
  DATA_DAYS.forEach((d, k) => (days[d] = miniBars(d, k)));
  return { calendar: CALENDAR, securities: SECURITIES, days };
}

const tmpDirs: string[] = [];
function makeMiniStore(opts: { mutateDay?: [IsoDate, (csv: string) => string] } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "d1-store-"));
  tmpDirs.push(dir);
  writeStoreDir(dir, miniSpec());
  if (opts.mutateDay) {
    const [date, mutate] = opts.mutateDay;
    const base = join(dir, "d1/bars", date.slice(0, 4), date);
    const csv = mutate(readFileSync(`${base}.csv`, "utf8"));
    writeFileSync(`${base}.csv`, csv);
    const manifest = JSON.parse(readFileSync(`${base}.json`, "utf8"));
    manifest.sha256 = sha256Hex(csv); // keep the manifest consistent so the row-level check is what fires
    writeFileSync(`${base}.json`, formatManifestJson(manifest));
  }
  return dir;
}
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function mapLine(csv: string, prefix: string, fn: (line: string) => string): string {
  return csv.split("\n").map((l) => (l.startsWith(prefix) ? fn(l) : l)).join("\n");
}
const dupCodeLine = (t: string) => mapLine(t, "sh600010,", (l) => `${l}\n${l}`);
const swapHighLow = (t: string) =>
  mapLine(t, "sh600010,", (l) => {
    const f = l.split(",");
    [f[2], f[3]] = [f[3] as string, f[2] as string];
    return f.join(",");
  });
const suspendedWithVolume = (t: string) => mapLine(t, "sz000020,", (l) => l.replace(",0,0,S,", ",500,500,S,"));

test("round trip: written store loads with identical bars and calendar", () => {
  const dir = makeMiniStore();
  const store = loadStore(dir);
  assert.equal(store.firstDate, "2026-02-10");
  assert.equal(store.lastDate, "2026-02-27");
  assert.deepEqual(store.tradingDays(), CALENDAR);
  assert.equal(store.nextTradingDay("2026-02-13"), "2026-02-24");
  assert.equal(store.prevTradingDay("2026-02-24"), "2026-02-13");
  assert.equal(store.nextTradingDay("2026-02-27"), "2026-03-02");
  assert.equal(store.nextTradingDay("2026-03-02"), null);
  assert.equal(store.prevTradingDay("2026-02-10"), null);
  assert.equal(store.nextTradingDay("2026-02-16"), "2026-02-24"); // non-trading day input
  assert.equal(store.prevTradingDay("2026-02-16"), "2026-02-13");
  assert.equal(store.bar("sz000020", "2026-02-12")?.status, "SUSPENDED");
  assert.equal(store.bar("sh600030", "2026-02-12")?.riskWarning, true);
  assert.equal(store.bar("sz000040", "2026-02-13"), undefined);
  assert.deepEqual(store.codesOn("2026-02-24"), ["sh000001", "sh600010", "sh600030", "sz000020", "sz000040"]);
  assert.deepEqual(store.codesOn("2026-02-13"), ["sh000001", "sh600010", "sh600030", "sz000020"]);
  assert.deepEqual(store.codesOn("2026-03-02"), []);
  assert.equal(store.lastBarBefore("sh600010", "2026-02-24")?.date, "2026-02-13");
  assert.equal(store.lastBarBefore("sh600010", "2026-02-10"), undefined);
  assert.equal(store.lastBarBefore("sh600010", "2026-02-16")?.date, "2026-02-13");
  assert.equal(store.lastBarBefore("sz000040", "2026-02-24"), undefined);
  assert.deepEqual(store.barsBetween("sh600010", "2026-02-12", "2026-02-24").map((b) => b.date), ["2026-02-12", "2026-02-13", "2026-02-24"]);
  assert.deepEqual(store.barsBetween("sh600010", "2026-02-14", "2026-02-15"), []);
  assert.deepEqual(store.barsBetween("sz000040", "2026-02-10", "2026-03-02").map((b) => b.date), ["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27"]);
  assert.deepEqual(store.barsBetween("sh999999", "2026-02-10", "2026-03-02"), []);
  assert.equal(store.availability("2026-02-10"), "SYNTHETIC");
  assert.equal(store.availability("2026-03-02"), undefined);
  assert.equal(store.security("sz000040")?.listDate, "2026-02-24");
  assert.equal(store.security("sh000001")?.kind, "INDEX");
  assert.equal(store.certified, false);
  // every bar survives the typed-array round trip exactly
  const spec = miniSpec();
  for (const [date, bars] of Object.entries(spec.days)) {
    for (const b of bars) assert.deepEqual(store.bar(b.code, date), b);
  }
});

test("riskWarning null survives the round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "d1-store-"));
  tmpDirs.push(dir);
  writeStoreDir(dir, {
    calendar: ["2026-02-10"],
    securities: [sec("sh600010")],
    days: { "2026-02-10": [bar("sh600010", "2026-02-10", { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000, rw: null })] },
  });
  assert.equal(loadStore(dir).bar("sh600010", "2026-02-10")?.riskWarning, null);
});

test("datasetHash is stable and changes when any day changes", () => {
  const a = loadStore(makeMiniStore()).datasetHash;
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(loadStore(makeMiniStore()).datasetHash, a);
  const changed = loadStore(makeMiniStore({ mutateDay: ["2026-02-26", (t) => t.replace("sh600030,500,", "sh600030,501,")] })).datasetHash;
  assert.notEqual(changed, a);
});

test("storeFromBars produces the same datasetHash and data as loadStore on the same content", () => {
  const spec = miniSpec();
  const mem = storeFromBars(Object.values(spec.days).flat().reverse(), SECURITIES, CALENDAR);
  const disk = loadStore(makeMiniStore());
  assert.equal(mem.datasetHash, disk.datasetHash);
  assert.equal(mem.lastDate, "2026-02-27");
  assert.equal(mem.availability("2026-02-10"), "SYNTHETIC");
  assert.deepEqual(mem.bar("sz000020", "2026-02-12"), disk.bar("sz000020", "2026-02-12"));
});

test("certification.json marks the store as certified", () => {
  const dir = makeMiniStore();
  writeFileSync(join(dir, "d1/certification.json"), JSON.stringify({ certified: true, doc: "docs/sign.md", signed_at: "2026-03-01", split_hash: "x" }));
  assert.equal(loadStore(dir).certified, true);
  writeFileSync(join(dir, "d1/certification.json"), JSON.stringify({ certified: false }));
  assert.equal(loadStore(dir).certified, false);
});

test("loadStore with from skips earlier day files", () => {
  const dir = makeMiniStore();
  rmSync(join(dir, "d1/bars/2026/2026-02-10.csv")); // would fail if read
  const store = loadStore(dir, { from: "2026-02-24" });
  assert.equal(store.firstDate, "2026-02-24");
  assert.deepEqual(store.tradingDays(), CALENDAR);
  assert.equal(store.bar("sh600010", "2026-02-13"), undefined);
  assert.equal(store.bar("sh600010", "2026-02-24")?.close, 1005);
});

for (const [name, mutate, pattern] of [
  ["duplicate code", dupCodeLine, /2026-02-12\.csv:\d+: duplicate code/],
  ["non-integer price", (t: string) => t.replace(",1000,", ",1000.5,"), /2026-02-12\.csv:\d+: /],
  ["high below low", swapHighLow, /2026-02-12\.csv:\d+: high/],
  ["suspended with volume", suspendedWithVolume, /2026-02-12\.csv:\d+: suspended/],
] as const) {
  test(`loader rejects ${name} with file and line`, () => {
    const dir = makeMiniStore({ mutateDay: ["2026-02-12", mutate] });
    assert.throws(() => loadStore(dir), (e: unknown) => e instanceof DataContractError && pattern.test(String(e)));
  });
}

test("loader rejects a manifest hash or row-count mismatch and a missing manifest", () => {
  const rel = "d1/bars/2026/2026-02-12";
  const dirHash = makeMiniStore();
  writeFileSync(join(dirHash, `${rel}.csv`), readFileSync(join(dirHash, `${rel}.csv`), "utf8").replace("sh600030,500,", "sh600030,501,"));
  assert.throws(() => loadStore(dirHash), (e: unknown) => e instanceof DataContractError && /2026-02-12\.json/.test(String(e)) && /sha256/.test(String(e)));

  const dirRows = makeMiniStore();
  const m = JSON.parse(readFileSync(join(dirRows, `${rel}.json`), "utf8"));
  writeFileSync(join(dirRows, `${rel}.json`), formatManifestJson({ ...m, rows: m.rows + 1 }));
  assert.throws(() => loadStore(dirRows), (e: unknown) => e instanceof DataContractError && /2026-02-12\.json/.test(String(e)) && /rows/.test(String(e)));

  const dirMissing = makeMiniStore();
  rmSync(join(dirMissing, `${rel}.json`));
  assert.throws(() => loadStore(dirMissing), (e: unknown) => e instanceof DataContractError && /2026-02-12\.json/.test(String(e)));
});

test("loader rejects a malformed manifest, a day outside the calendar and a hole in the day files", () => {
  const rel = "d1/bars/2026/2026-02-12";
  const bad = makeMiniStore();
  const m = JSON.parse(readFileSync(join(bad, `${rel}.json`), "utf8"));
  writeFileSync(join(bad, `${rel}.json`), formatManifestJson({ ...m, availability_basis: "GUESS", extra: 1 }));
  assert.throws(() => loadStore(bad), (e: unknown) => e instanceof DataContractError && /2026-02-12\.json/.test(String(e)));

  const outside = makeMiniStore();
  writeFileSync(join(outside, "d1/bars/2026/2026-02-14.csv"), "x");
  assert.throws(() => loadStore(outside), (e: unknown) => e instanceof DataContractError && /2026-02-14/.test(String(e)));

  const hole = makeMiniStore();
  rmSync(join(hole, `${rel}.csv`));
  rmSync(join(hole, `${rel}.json`));
  assert.throws(() => loadStore(hole), (e: unknown) => e instanceof DataContractError && /2026-02-12/.test(String(e)));
});

test("CSV and manifest layouts are byte-exact (cross-language contract)", () => {
  const csv = formatBarsCsv([
    bar("sz000020", "2026-02-12", { o: 2000, h: 2000, l: 2000, c: 2000, pc: 2000, v: 0, s: "SUSPENDED", rw: null }),
    bar("sh600010", "2026-02-12", { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000, v: 300, rw: true }),
  ]);
  assert.equal(
    csv,
    "code,open,high,low,close,preclose,volume,amount,status,risk_warning\n" +
      "sh600010,1000,1010,990,1005,1000,300,301500,T,1\n" +
      "sz000020,2000,2000,2000,2000,2000,0,0,S,\n",
  );
  assert.deepEqual(parseBarsCsv(csv, "2026-02-12", "x.csv").map((b) => b.riskWarning), [true, null]);
  assert.equal(
    formatManifestJson({ source: "百度股票", schema: "d1-day/1", rows: 2, notes: [], date: "2026-02-12" }),
    '{\n  "date": "2026-02-12",\n  "notes": [],\n  "rows": 2,\n  "schema": "d1-day/1",\n  "source": "百度股票"\n}\n',
  );
});

test("parseBarsCsv rejects CRLF, quoting, bad header and unsorted rows", () => {
  const ok = "code,open,high,low,close,preclose,volume,amount,status,risk_warning\nsh600010,1000,1010,990,1005,1000,300,301500,T,1\n";
  assert.equal(parseBarsCsv(ok, "2026-02-12", "f.csv").length, 1);
  assert.throws(() => parseBarsCsv(ok.replace(/\n/g, "\r\n"), "2026-02-12", "f.csv"), /f\.csv:1: /);
  assert.throws(() => parseBarsCsv(ok.replace("code,", "Code,"), "2026-02-12", "f.csv"), /f\.csv:1: header/);
  assert.throws(() => parseBarsCsv(ok.replace("sh600010", '"sh600010"'), "2026-02-12", "f.csv"), /f\.csv:2: /);
  const unsorted = `${ok}sh600001,1000,1010,990,1005,1000,300,301500,T,1\n`;
  assert.throws(() => parseBarsCsv(unsorted, "2026-02-12", "f.csv"), /f\.csv:3: rows must be sorted/);
});

test("dot-files in the bars tree are ignored", () => {
  const dir = makeMiniStore();
  writeFileSync(join(dir, "d1/bars/.DS_Store"), "x");
  mkdirSync(join(dir, "d1/bars/.hidden"));
  writeFileSync(join(dir, "d1/bars/2026/.DS_Store"), "x");
  assert.equal(loadStore(dir).lastDate, "2026-02-27");
});

test("lastBars returns exactly n rows by row, skipping calendar gaps", () => {
  const cal: IsoDate[] = ["2026-02-10", "2026-02-11", "2026-02-12", "2026-02-13", "2026-02-24"];
  const mk = (d: IsoDate) => bar("sh600010", d, { o: 1000, h: 1010, l: 990, c: 1005, pc: 1000 });
  const filler = (d: IsoDate) => bar("sh600030", d, { o: 500, h: 520, l: 495, c: 510, pc: 500 });
  // sh600010 has no rows on 02-11 and 02-13
  const store = storeFromBars([mk("2026-02-10"), mk("2026-02-12"), mk("2026-02-24"), filler("2026-02-11"), filler("2026-02-13")], [sec("sh600010"), sec("sh600030")], cal);
  assert.deepEqual(store.lastBars("sh600010", "2026-02-24", 3).map((b) => b.date), ["2026-02-10", "2026-02-12", "2026-02-24"]);
  assert.deepEqual(store.lastBars("sh600010", "2026-02-13", 2).map((b) => b.date), ["2026-02-10", "2026-02-12"]);
  assert.deepEqual(store.lastBars("sh600010", "2026-02-24", 99).length, 3);
  assert.deepEqual(store.lastBars("sh600010", "2026-02-24", 0), []);
  assert.deepEqual(store.lastBars("nope", "2026-02-24", 3), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayForecast } from "../scripts/replay-forecast.mjs";

const SCRIPT = new URL("../scripts/replay-forecast.mjs", import.meta.url).pathname;

// One line, 量子科技, with no bound tag: its limit-ups say 抗量子密码, which
// only its theme's word 量子 finds. a is the owner's 总龙.
const up = (s, n) => ({ s, b: 0, f: 93000, l: 93000, t: "换手板", n, r: "抗量子密码+央企" });
const rec = (ups, extra = {}) => ({ up: ups, broken: [], down: [], totals: { up: 50, broken: 10, down: 5 }, truncated: false, reasons: true, ...extra });
const DAYS = {
  "2026-12-08": rec({ sz000001: up(1, "甲"), sz000002: up(1, "乙"), sz000003: up(1, "丙") }),
  "2026-12-09": rec({ sz000001: up(2, "甲"), sz000002: up(2, "乙"), sz000003: up(1, "丙"), sz000004: up(1, "丁") }),
  "2026-12-10": rec({ sz000001: up(3, "甲"), sz000004: up(2, "丁"), sz000005: up(1, "戊") }),
  "2026-12-11": rec({ sz000001: up(4, "甲"), sz000002: up(1, "乙"), sz000005: up(2, "戊") }),
  "2026-12-14": rec({ sz000001: up(5, "甲") }),
  "2026-12-15": rec({ sz000006: up(1, "己") }),
  "2026-12-16": rec({}),
};
const LEDGER = [
  { v: 1, id: "r1", at: "2026-12-08T07:00:00.000Z", by: "rule", run: null, why: "", evidence: [], kind: "line.create", line: { id: "l-q", name: "量子科技", catalyst: "", events: [], links: [], pending: false } },
  { v: 1, id: "r2", at: "2026-12-08T07:00:00.000Z", by: "rule", run: null, why: "", evidence: [], kind: "theme.link", themeId: "quantum", lineId: "l-q", lineName: "量子科技", owner: "owner", before: null },
];
const THEMES = { v: 1, themes: [{ id: "quantum", name: "量子科技", reasonWords: ["量子"], cores: [{ symbol: "sz000001", name: "甲", role: "总龙" }], followers: [{ symbol: "sz000002", name: "乙", role: "前龙头，被卡位" }, { symbol: "sz000009", name: "庚", role: "容量参照" }] }] };
// 12-14 in the store, in cents: a closes 11.00 on a previous close of 10.00
// (+10%, though no 12-11 file says what 12-11 closed at); the rest fall.
const STORE_1214 = ["code,open,high,low,close,preclose,volume,amount,status,risk_warning",
  "sz000001,1000,1100,1000,1100,1000,100,1000,T,", "sz000002,1000,1000,900,900,1000,100,1000,T,", "sz000003,1000,1000,950,950,1000,100,1000,T,",
  "sz000004,1000,1000,940,940,1000,100,1000,T,", "sz000005,1000,1000,960,960,1000,100,1000,T,", "sz000009,1000,1000,1000,1000,1000,0,0,S,"].join("\n");
// The workbench's daily bars (list stocks only): 12-15 of a and b, against 12-14.
const DAILY = { v: 1, entries: {
  "stock:sz000001": { receivedAt: 1, data: { bars: [{ date: "2026-12-11", close: 9.5, volumeShares: 1 }, { date: "2026-12-14", close: 11, volumeShares: 1 }, { date: "2026-12-15", close: 12.1, volumeShares: 1 }] } },
  "stock:sz000002": { receivedAt: 1, data: { bars: [{ date: "2026-12-14", close: 9, volumeShares: 1 }, { date: "2026-12-15", close: 8.1, volumeShares: 1 }] } },
} };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "replay-forecast-"));
  writeFileSync(join(dir, "role-days.json"), JSON.stringify({ v: 1, asked: 0, days: DAYS }));
  writeFileSync(join(dir, "lines.jsonl"), `${LEDGER.map((r) => JSON.stringify(r)).join("\n")}\n`);
  writeFileSync(join(dir, "themes.json"), JSON.stringify(THEMES));
  writeFileSync(join(dir, "daily-bars.json"), JSON.stringify(DAILY));
  mkdirSync(join(dir, "store", "d1", "bars", "2026"), { recursive: true });
  writeFileSync(join(dir, "store", "d1", "bars", "2026", "2026-12-14.csv"), `${STORE_1214}\n`);
  return dir;
}
const args = (dir, ...more) => ["--days", join(dir, "role-days.json"), "--lines", join(dir, "lines.jsonl"), "--themes", join(dir, "themes.json"),
  "--bars", join(dir, "store"), "--daily-bars", join(dir, "daily-bars.json"), ...more];
function hashes(dir) {
  const out = {};
  const walk = (path, rel) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name), `${rel}${entry.name}/`);
      else out[`${rel}${entry.name}`] = createHash("sha256").update(readFileSync(join(path, entry.name))).digest("hex");
    }
  };
  walk(dir, "");
  return out;
}

test("replay reads only the given files and prints a table", () => {
  const dir = fixture();
  const before = hashes(dir);
  const out = execFileSync(process.execPath, [SCRIPT, ...args(dir)], { encoding: "utf8" });
  assert.deepEqual(hashes(dir), before, "nothing written, nothing changed");
  assert.match(out, /^口径 v1（重放后定）；/);
  assert.match(out, /2026-12-14 +量子科技 +成员 5 只，报到 5 只，平均 −3\.0%，涨停 1 家（前一天 3 家），总龙甲（你定的）\+10\.0% +→ 走弱 +收盘：日线库/);
  assert.match(out, /2026-12-15 +量子科技 +成员 4 只，报到 2 只，平均 0\.0%，涨停 1 家（前一天 1 家），总龙甲（你定的）\+10\.0% +→ 分歧 +收盘：名单日线（只有名单里的）/);
  assert.match(out, /2026-12-16 +量子科技 +成员 4 只 +→ 没判成：日线库和名单日线都没有这一天的收盘/);
  assert.match(out, /共 4 天、4 条线日：走强 0、分歧 1、走弱 1、没判成 2/);
  assert.match(out, /按线：量子科技 走强 0、分歧 1、走弱 1、没判成 2/);
});

test("a line is live by its theme's words, as the frozen belongs reads them", () => {
  const dir = fixture();
  const { rows } = replayForecast(load(dir));
  assert.deepEqual([...new Set(rows.map((row) => row.lineName))], ["量子科技"]);
  assert.deepEqual(rows.find((row) => row.day === "2026-12-14").frozen, { tagKeys: [], words: ["量子科技", "量子"] });
});

test("a day missing in both bar sources is not scored, said", () => {
  const dir = fixture();
  const { rows } = replayForecast(load(dir));
  const row = rows.find((r) => r.day === "2026-12-16");
  assert.equal(row.source, null);
  assert.equal(row.unscored, "日线库和名单日线都没有这一天的收盘");
});

test("the store's prices are in cents and preclose is used as given", () => {
  const dir = fixture();
  const row = replayForecast(load(dir)).rows.find((r) => r.day === "2026-12-14");
  assert.equal(row.actual, "走弱");
  assert.equal(row.source, "store");
  assert.equal(row.figures.dragonChange, 10);
  assert.equal(row.figures.avg, -3);
  assert.equal(row.figures.quoted, 5);
  assert.deepEqual(row.dragon, { symbol: "sz000001", name: "甲", by: "owner" });
});

test("a suspended stock in the store is not a quote", () => {
  const dir = fixture();
  const loaded = load(dir);
  const store = loaded.closesOn("2026-12-14");
  assert.equal(store.source, "store");
  assert.equal(store.closes.has("sz000009"), false);
  assert.equal(store.closes.get("sz000002").change, -10);
});

test("the list's daily bars give a change only against the trading day before", () => {
  const dir = fixture();
  const { closes, source } = load(dir).closesOn("2026-12-15");
  assert.equal(source, "daily-bars");
  assert.ok(Math.abs(closes.get("sz000001").change - 10) < 1e-9);
  assert.ok(Math.abs(closes.get("sz000002").change + 10) < 1e-9);
  const { closes: onThe14th } = load(dir, { noStore: true }).closesOn("2026-12-14");
  assert.ok(Math.abs(onThe14th.get("sz000001").change - (11 / 9.5 - 1) * 100) < 1e-9, "12-11 is the trading day before 12-14");
  assert.equal(onThe14th.has("sz000002"), false, "no bar of 12-11");
});

test("with --features the features of the day's lines are printed", () => {
  const dir = fixture();
  const out = execFileSync(process.execPath, [SCRIPT, ...args(dir, "--line", "量子科技", "--features", "2026-12-14")], { encoding: "utf8" });
  assert.match(out, /2026-12-14 量子科技 的特征（截到 2026-12-11 收盘；重放没读公告，公告那条不作数）/);
  assert.match(out, /f1 甲（你定的总龙）：12-11 涨停，4 连板/);
  assert.match(out, /f2 乙（你定的前龙头，被卡位）：12-11 涨停，首板/);
  assert.doesNotMatch(out, /庚/, "容量参照 is not an identity of the method");
});

test("with --line the other live lines are still read for the features", () => {
  const dir = fixture();
  const ledger = [...LEDGER, { v: 1, id: "r3", at: "2026-12-08T07:00:00.000Z", by: "rule", run: null, why: "", evidence: [], kind: "line.create", line: { id: "l-w", name: "白酒", catalyst: "", events: [], links: [], pending: false } }];
  writeFileSync(join(dir, "lines.jsonl"), `${ledger.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const days = JSON.parse(readFileSync(join(dir, "role-days.json"), "utf8"));
  for (const [i, date] of ["2026-12-10", "2026-12-11"].entries())
    for (const n of [1, 2, 3]) days.days[date].up[`sh60000${i}${n}`] = { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: `酒${n}`, r: "白酒" };
  writeFileSync(join(dir, "role-days.json"), JSON.stringify(days));
  const out = execFileSync(process.execPath, [SCRIPT, ...args(dir, "--line", "量子科技", "--features", "2026-12-14")], { encoding: "utf8" });
  assert.doesNotMatch(out, /^2026-12-14 +白酒/m, "the table keeps the one line");
  assert.match(out, /别的线 12-11：白酒 3 家（前一天 3 家）/);
});

test("--from and --to keep the days between", () => {
  const dir = fixture();
  const out = execFileSync(process.execPath, [SCRIPT, ...args(dir, "--from", "2026-12-15", "--to", "2026-12-15")], { encoding: "utf8" });
  assert.doesNotMatch(out, /2026-12-14 +量子科技/);
  assert.match(out, /2026-12-15 +量子科技/);
  assert.doesNotMatch(out, /2026-12-16 +量子科技/);
});

test("a short pool on the day or the day before is said", () => {
  const dir = fixture();
  const days = JSON.parse(readFileSync(join(dir, "role-days.json"), "utf8"));
  days.days["2026-12-11"].truncated = true;
  writeFileSync(join(dir, "role-days.json"), JSON.stringify(days));
  const out = execFileSync(process.execPath, [SCRIPT, ...args(dir)], { encoding: "utf8" });
  assert.match(out, /2026-12-14 +量子科技 .*收盘：日线库；12-11 涨停池没读全/);
  assert.match(out, /2026-12-11 +量子科技 .*；12-11 涨停池没读全/);
  assert.doesNotMatch(out, /2026-12-15 +量子科技 .*没读全/);
});

test("a missing file is a Chinese error and exit 1", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--days", "/nonexistent/role-days.json", "--lines", "/nonexistent/x", "--themes", "/nonexistent/y", "--bars", "/nonexistent"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /读不了/);
  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /用法/);
});

// The replay's input, read from the fixture with the script's own readers.
import { loadInputs } from "../scripts/replay-forecast.mjs";
function load(dir, { noStore = false, quotes = null } = {}) {
  return loadInputs({ days: join(dir, "role-days.json"), lines: join(dir, "lines.jsonl"), themes: join(dir, "themes.json"),
    bars: noStore ? join(dir, "no-store") : join(dir, "store"), dailyBars: join(dir, "daily-bars.json"), quotes });
}

// The quotes kept by the workbench (quote-days.mjs), in a cache directory of
// their own: 12-15's closes of 丁 and 戊, who have no daily bars on the list,
// and of 甲, whose list bar comes first.
const kept = (last, date = "2026-12-15") => ({ name: null, last, previousClose: 10, open: 10, volumeShares: 100, quotedAt: `${date}T15:00:03+08:00` });
function withQuotes(dir) {
  const quotes = join(dir, "cache");
  mkdirSync(quotes);
  writeFileSync(join(quotes, "quotes-2026-12-15.json"), JSON.stringify({ v: 1, date: "2026-12-15", asks: [], quotes: {
    sz000001: kept(5), sz000004: kept(9.5), sz000005: kept(9.3), sz000003: kept(9, "2026-12-14"),
  } }));
  return quotes;
}
// Node with any fetch ending the process: the replay must never reach for the network.
const NO_NETWORK = ["--import", "data:text/javascript,globalThis.fetch=()=>process.exit(9)"];

test("with --quotes a member off the list takes the close kept from the quotes, read from the files alone", () => {
  const dir = fixture();
  const quotes = withQuotes(dir);
  const before = hashes(dir);
  const out = execFileSync(process.execPath, [...NO_NETWORK, SCRIPT, ...args(dir, "--quotes", quotes)], { encoding: "utf8" });
  assert.deepEqual(hashes(dir), before, "nothing written, nothing changed, the quotes' directory included");
  assert.match(out, /2026-12-15 +量子科技 +成员 4 只，报到 4 只（其中报价 2 只），平均 −3\.0%，涨停 1 家（前一天 1 家），总龙甲（你定的）\+10\.0% +→ 走弱 +收盘：名单日线，名单外的用存下的报价/);
  assert.match(out, /2026-12-16 +量子科技 +成员 4 只 +→ 没判成：日线库、名单日线和存下的报价都没有这一天的收盘/);
  assert.match(out, /2026-12-14 +量子科技 .*收盘：日线库$/m, "the store still comes first");
});

test("the kept quotes stand in where the list has no bar, never over it, and only of their own day", () => {
  const dir = fixture();
  const loaded = load(dir, { quotes: withQuotes(dir) });
  const { source, closes } = loaded.closesOn("2026-12-15");
  assert.equal(source, "daily-bars+quotes");
  assert.equal(closes.get("sz000001").from, "bars");
  assert.ok(Math.abs(closes.get("sz000001").change - 10) < 1e-9);
  assert.equal(closes.get("sz000004").from, "quotes");
  assert.ok(Math.abs(closes.get("sz000004").change + 5) < 1e-9);
  assert.equal(closes.has("sz000003"), false, "a quote of 12-14 is not 12-15's close");
  const row = replayForecast(loaded).rows.find((r) => r.day === "2026-12-15");
  assert.equal(row.fromQuotes, 2);
  assert.equal(row.actual, "走弱");
});

test("a day only the kept quotes speak of is scored from them; without --quotes nothing is read", () => {
  const dir = fixture();
  const quotes = withQuotes(dir);
  writeFileSync(join(quotes, "quotes-2026-12-16.json"), JSON.stringify({ v: 1, date: "2026-12-16", asks: [], quotes: { sz000001: kept(10.5, "2026-12-16") } }));
  writeFileSync(join(quotes, "quotes-2026-12-11.json"), "{ half a fi");
  const loaded = load(dir, { quotes });
  assert.equal(loaded.closesOn("2026-12-16").source, "quotes");
  assert.equal(loaded.closesOn("2026-12-11").source, null, "a damaged file is no quotes");
  assert.equal(load(dir).closesOn("2026-12-16").source, null);
});


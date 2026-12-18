import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { book, instant, quoteLine } from "./fixtures/paper-books.mjs";
import { replayFirstTouch, showRows } from "../scripts/replay-tape.mjs";

const SCRIPT = new URL("../scripts/replay-tape.mjs", import.meta.url).pathname;

// prev 307 → limit up 338, limit down 276.
const UP = 338;

/** One tape line: the books as Tencent's text, asked a second after their quote time. */
function tapeLine(at, books) {
  const when = instant(at);
  const fetched = new Date(when.getTime() + 1000);
  return {
    v: 1,
    at: fetched.toISOString(),
    ms: 80,
    symbols: books.map((b) => b.symbol),
    text: books.map(quoteLine).join("\n"),
  };
}

const plain = (at, last, extra = {}) =>
  book({ at, last, bids: [[last - 1, 50_000], [last - 2, 80_000]], asks: [[last, 40_000], [last + 1, 60_000]], ...extra });
const touching = (at, extra = {}) =>
  book({ at, last: UP, bids: [[UP - 1, 50_000]], asks: [[UP, 1_000]], ...extra });
const sealed = (at, sealQty, volume, extra = {}) =>
  book({ at, last: UP, high: UP, volume, bids: [[UP, sealQty], [UP - 1, 30_000]], asks: [], ...extra });
const opened = (at, volume, extra = {}) =>
  book({ at, last: UP - 1, high: UP, volume, bids: [[UP - 1, 20_000]], asks: [[UP, 30_000]], ...extra });

test("a stock sealed at first touch that never opens is not filled", () => {
  const lines = [
    tapeLine("09:31:00", [plain("09:31:00", 320)]),
    tapeLine("10:00:00", [sealed("10:00:00", 5_000_000, 10_000_000)]),
    tapeLine("10:00:03", [sealed("10:00:03", 5_200_000, 10_100_000)]),
    tapeLine("13:30:00", [sealed("13:30:00", 4_800_000, 10_400_000)]),
    tapeLine("14:49:57", [sealed("14:49:57", 4_500_000, 10_600_000)]),
    tapeLine("14:56:57", [opened("14:56:57", 10_700_000)]), // opens after the order was cancelled
  ];
  const { touched, results } = replayFirstTouch(lines);
  assert.equal(touched, 1);
  const [r] = results;
  assert.equal(r.symbol, "sz000796");
  assert.equal(r.name, "凯撒旅业");
  assert.equal(r.firstTouchAt, "10:00:00");
  assert.equal(r.stateAtTouch, "封住");
  assert.equal(r.ahead, 5_200_000); // joined the queue on the next look, behind its seal
  assert.equal(r.filledAt, null);
  assert.equal(r.filled, 0);
  assert.equal(r.how, null);
  assert.deepEqual(r.breaks, ["14:56:57"]);
  assert.match(r.why, /14:50 撤/);
});

test("a stock that touches, seals, then opens is filled at the limit when it opens", () => {
  const lines = [
    tapeLine("09:31:00", [plain("09:31:00", 320)]),
    tapeLine("10:00:00", [touching("10:00:00")]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000)]),
    tapeLine("10:00:06", [opened("10:00:06", 12_200_000)]),
  ];
  const [r] = replayFirstTouch(lines).results;
  assert.equal(r.firstTouchAt, "10:00:00");
  assert.equal(r.stateAtTouch, "触板");
  assert.equal(r.ahead, 2_000_000);
  assert.equal(r.filledAt, "10:00:06");
  assert.equal(r.how, "炸板时成交");
  assert.equal(r.priceCents, UP);
  assert.equal(r.filled, r.qty);
  assert.deepEqual(r.breaks, ["10:00:06"]);
});

test("a stock that never touches is left out and touched counts the rest", () => {
  const other = { symbol: "sh600000", name: "浦发银行", prev: 1000 };
  const lines = [
    tapeLine("09:31:00", [plain("09:31:00", 320), plain("09:31:00", 1005, other)]),
    tapeLine("10:00:00", [touching("10:00:00"), plain("10:00:00", 1010, other)]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000), plain("10:00:03", 1012, other)]),
  ];
  const { touched, results } = replayFirstTouch(lines);
  assert.equal(touched, 1);
  assert.deepEqual(results.map((r) => r.symbol), ["sz000796"]);
});

test("a touch in the auction or after 14:50 places nothing", () => {
  const lines = [
    tapeLine("09:24:57", [book({ at: "09:24:57", last: 0, open: 0, volume: 0, bids: [[UP, 900_000], [0, 300_000]], asks: [[UP, 900_000], [0, 0]] })]),
    tapeLine("14:50:00", [sealed("14:50:00", 3_000_000, 10_000_000)]),
  ];
  assert.deepEqual(replayFirstTouch(lines), { touched: 0, results: [] });
});

test("the order is 3 tenths of 100,000 at the limit, in lots", () => {
  const lines = [
    tapeLine("10:00:00", [touching("10:00:00")]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000)]),
  ];
  const [r] = replayFirstTouch(lines).results;
  assert.equal(r.priceCents, UP);
  assert.equal(r.qty, 8_800); // 30,000.00 / 3.38 = 8,875 shares → 88 lots
  const [own] = replayFirstTouch(lines, { qtyFor: (limitUp) => (limitUp === UP ? 500 : 0) }).results;
  assert.equal(own.qty, 500);
});

test("a stale look is not read, as the watcher would not", () => {
  const late = tapeLine("10:00:00", [touching("10:00:00")]);
  late.at = new Date(instant("10:00:30").getTime()).toISOString(); // the answer came back 30 s after its quote
  const lines = [late, tapeLine("10:00:33", [plain("10:00:33", 320)])];
  assert.equal(replayFirstTouch(lines).touched, 0);
});

test("showRows gives one row a look between from and to, all-zero books included", () => {
  const lines = [
    tapeLine("09:59:57", [plain("09:59:57", 320)]),
    tapeLine("10:00:00", [touching("10:00:00")]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000)]),
    { v: 1, at: instant("10:00:05").toISOString(), ms: 5000, symbols: ["sz000796"], error: "TIMEOUT" },
    tapeLine("10:00:06", [opened("10:00:06", 12_200_000)]),
  ];
  const rows = showRows(lines, "sz000796", "10:00:00", "10:00:04");
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^10:00:01 10:00:00 3\.38 /);
  assert.match(rows[1], /3\.38\/20000 3\.37\/300 0\.00\/0 \| 0\.00\/0 0\.00\/0 0\.00\/0/);
});

function writeTape(name, lines, { gz = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "replay-tape-"));
  const file = join(dir, name);
  const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n{half a line";
  writeFileSync(file, gz ? gzipSync(text) : text);
  return { dir, file };
}

test("--show prints the asked looks", () => {
  const { file } = writeTape("2026-12-21.jsonl", [
    tapeLine("09:59:57", [plain("09:59:57", 320)]),
    tapeLine("10:00:00", [touching("10:00:00")]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000)]),
  ]);
  const out = execFileSync(process.execPath, [SCRIPT, "--tape", file, "--show", "sz000796", "--from", "10:00:00", "--to", "10:00:05"], { encoding: "utf8" });
  assert.match(out, /sz000796 凯撒旅业 昨收 3\.07 涨停 3\.38 跌停 2\.76/);
  assert.match(out, /10:00:01 10:00:00 3\.38/);
  assert.match(out, /10:00:04 10:00:03 3\.38/);
  assert.doesNotMatch(out, /09:59:58/);
  assert.match(out, /坏行 1/);
});

test("the replay reads a gzipped tape and writes what happened to --out", () => {
  const { dir, file } = writeTape("2026-12-21.jsonl.gz", [
    tapeLine("10:00:00", [touching("10:00:00")]),
    tapeLine("10:00:03", [sealed("10:00:03", 2_000_000, 10_100_000)]),
    tapeLine("10:00:06", [opened("10:00:06", 12_200_000)]),
  ], { gz: true });
  const out = join(dir, "replay.json");
  const printed = execFileSync(process.execPath, [SCRIPT, "--tape", file, "--out", out], { encoding: "utf8" });
  assert.match(printed, /触板 1 只，成交 1 只/);
  assert.match(printed, /sz000796 凯撒旅业 10:00:00 触板 .*10:00:06 炸板时成交 8800 股/);
  const saved = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(saved.touched, 1);
  assert.equal(saved.results[0].filledAt, "10:00:06");
});

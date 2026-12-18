import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { TAPE_DAYS, createTape } from "../quote-tape.mjs";

const made = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-tape-"));
  made.push(dir);
  return dir;
};
const fresh = () => createTape({ dir: join(freshDir(), "tape") });
const ok = (n, over = {}) => ({ v: 1, at: `2026-12-21T01:3${n}:00.000Z`, ms: 120 + n, symbols: ["sz000796", "sh600000"], text: `v_sz000796="51~n${n}~000796";\n`, ...over });
const failed = (n) => ({ v: 1, at: `2026-12-21T01:3${n}:00.000Z`, ms: 6000, symbols: ["sz000796"], error: "timeout" });

test("a day's lines come back in order and a half line is counted, not read", () => {
  const tape = fresh();
  assert.deepEqual(tape.read("2026-12-21"), { lines: [], damaged: 0 });
  assert.equal(existsSync(tape.dir), false, "reading creates nothing");
  tape.append("2026-12-21", ok(1));
  tape.append("2026-12-21", failed(2));
  tape.append("2026-12-22", ok(3));
  // A crash mid-write leaves a half line with no newline; the next append starts a fresh line.
  appendFileSync(join(tape.dir, "2026-12-21.jsonl"), '{"v":1,"at":"2026-12-21T01:3');
  tape.append("2026-12-21", ok(4));
  appendFileSync(join(tape.dir, "2026-12-21.jsonl"), '{"v":1,"at":');
  const { lines, damaged } = tape.read("2026-12-21");
  assert.deepEqual(lines, [ok(1), failed(2), ok(4)]);
  assert.equal(damaged, 2);
  assert.deepEqual(tape.read("2026-12-22").lines, [ok(3)]);
  assert.throws(() => tape.append("2026-12-21", { ...ok(5), v: 2 }), RangeError);
  assert.throws(() => tape.append("2026-12-21", { ...ok(5), error: "both" }), RangeError);
  assert.throws(() => tape.append("2026-12-21", { v: 1, at: ok(5).at, ms: 1, symbols: [] }), RangeError);
});

test("close gzips the day, it still reads, and closing twice is harmless", () => {
  const tape = fresh();
  tape.close("2026-12-21"); // nothing to close
  assert.equal(existsSync(tape.dir), false);
  assert.equal(tape.isClosed("2026-12-21"), false);
  tape.append("2026-12-21", ok(1));
  tape.append("2026-12-21", failed(2));
  assert.equal(tape.isClosed("2026-12-21"), false);
  tape.close("2026-12-21");
  assert.equal(tape.isClosed("2026-12-21"), true);
  assert.deepEqual(readdirSync(tape.dir), ["2026-12-21.jsonl.gz"]);
  const raw = gunzipSync(readFileSync(join(tape.dir, "2026-12-21.jsonl.gz"))).toString("utf8");
  assert.equal(raw, `${JSON.stringify(ok(1))}\n${JSON.stringify(failed(2))}\n`);
  assert.deepEqual(tape.read("2026-12-21"), { lines: [ok(1), failed(2)], damaged: 0 });
  tape.close("2026-12-21");
  assert.deepEqual(readdirSync(tape.dir), ["2026-12-21.jsonl.gz"]);
  assert.deepEqual(tape.read("2026-12-21").lines, [ok(1), failed(2)]);
  assert.throws(() => tape.append("2026-12-21", ok(3)), /closed/);
});

test("prune keeps 30 calendar days", () => {
  assert.equal(TAPE_DAYS, 30);
  const tape = fresh();
  for (const date of ["2026-11-19", "2026-11-20", "2026-11-21", "2026-12-21"]) tape.append(date, ok(1));
  tape.close("2026-11-19");
  writeFileSync(join(tape.dir, "notes.txt"), "not a tape file");
  const removed = tape.prune("2026-12-21");
  assert.deepEqual(removed.sort(), ["2026-11-19.jsonl.gz", "2026-11-20.jsonl"]);
  assert.deepEqual(readdirSync(tape.dir).sort(), ["2026-11-21.jsonl", "2026-12-21.jsonl", "notes.txt"]);
  assert.deepEqual(fresh().prune("2026-12-21"), []);
});

test("files are 0600 in a 0700 folder and nothing is written outside it", () => {
  const parent = freshDir();
  const tape = createTape({ dir: join(parent, "tape") });
  tape.append("2026-12-21", ok(1));
  assert.equal(statSync(tape.dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(tape.dir, "2026-12-21.jsonl")).mode & 0o777, 0o600);
  tape.close("2026-12-21");
  assert.equal(statSync(join(tape.dir, "2026-12-21.jsonl.gz")).mode & 0o777, 0o600);
  tape.prune("2026-12-21");
  assert.deepEqual(readdirSync(parent), ["tape"]);
  assert.deepEqual(readdirSync(tape.dir), ["2026-12-21.jsonl.gz"]);
});

test("a date that is not a real YYYY-MM-DD is refused", () => {
  const tape = fresh();
  for (const bad of ["2026-02-30", "2026-13-01", "2026-1-05", "20261221", "../2026-12-21", "2026-12-21.jsonl", null, 20261221]) {
    assert.throws(() => tape.append(bad, ok(1)), RangeError, String(bad));
    assert.throws(() => tape.read(bad), RangeError, String(bad));
    assert.throws(() => tape.close(bad), RangeError, String(bad));
    assert.throws(() => tape.prune(bad), RangeError, String(bad));
  }
  assert.equal(existsSync(tape.dir), false);
});

// ---- Final review ----

test("prune removes a packed copy a crash left under its temporary name, once past 30 days or once its day is closed", () => {
  const tape = fresh();
  for (const date of ["2026-11-20", "2026-12-18", "2026-12-21"]) tape.append(date, ok(1));
  tape.close("2026-12-21");
  for (const date of ["2026-11-19", "2026-11-21", "2026-12-18", "2026-12-21"]) writeFileSync(join(tape.dir, `${date}.jsonl.gz.tmp`), "half");
  const removed = tape.prune("2026-12-21");
  assert.deepEqual(removed.sort(), ["2026-11-19.jsonl.gz.tmp", "2026-11-20.jsonl", "2026-12-21.jsonl.gz.tmp"]);
  // 2026-11-21 is within the 30 days; 2026-12-18 is not closed yet: its close writes the temporary copy again.
  assert.deepEqual(readdirSync(tape.dir).sort(), [
    "2026-11-21.jsonl.gz.tmp", "2026-12-18.jsonl", "2026-12-18.jsonl.gz.tmp", "2026-12-21.jsonl.gz",
  ]);
  tape.close("2026-12-18");
  assert.deepEqual(tape.read("2026-12-18").lines, [ok(1)]);
});

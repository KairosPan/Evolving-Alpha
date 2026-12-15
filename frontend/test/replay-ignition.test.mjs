import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replay } from "../scripts/replay-ignition.mjs";

const SCRIPT = new URL("../scripts/replay-ignition.mjs", import.meta.url).pathname;

const up = (r) => ({ s: 1, b: 0, f: 93000, l: 93000, t: null, n: "x", r });
const rec = (ups, marketUp) => ({ up: Object.fromEntries(ups.map((r, i) => [`s${i}`, up(r)])), broken: [], down: [], totals: { up: marketUp, broken: 0, down: 0 }, truncated: false, reasons: true });

test("replay counts a line's days off the kept records and offers its candidates", () => {
  const records = new Map([["2026-11-27", rec(["量子通信", "白酒"], 413)], ["2026-11-30", rec(["抗量子密码", "抗量子密码", "量子科技", "抗量子密码"], 221)]]);
  const out = replay({ records, dates: ["2026-11-27", "2026-11-30"], words: ["量子"] });
  assert.deepEqual(out.counts.map((c) => [c.date, c.lineUp]), [["2026-11-27", 1], ["2026-11-30", 4]]);
  assert.deepEqual(out.candidates.map((c) => c.date), ["2026-11-30"]);
});

test("a day with no record is read=false and the line count is null", () => {
  const out = replay({ records: new Map(), dates: ["2026-11-30"], words: ["量子"] });
  assert.deepEqual(out.counts.map((c) => [c.date, c.read, c.lineUp]), [["2026-11-30", false, null]]);
  assert.deepEqual(out.candidates, []);
  assert.equal(out.roundStart, null);
});

test("the CLI prints each day in plain Chinese and the candidate days, reading the file only", () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-ignition-"));
  const file = join(dir, "role-days.json");
  writeFileSync(file, JSON.stringify({
    v: 1,
    asked: 3,
    days: {
      "2026-11-27": rec(["量子通信", "白酒"], 413),
      "2026-11-30": rec(["抗量子密码", "抗量子密码", "量子科技", "抗量子密码"], 221),
    },
  }));
  const out = execFileSync(process.execPath, [SCRIPT, "--days", file, "--words", "量子"], { encoding: "utf8" });
  assert.match(out, /2026-11-27.*这条线涨停 1 家.*首板 1 家.*全场涨停 413 家/);
  assert.match(out, /2026-11-30.*这条线涨停 4 家/);
  assert.match(out, /候选日.*2026-11-30/);
  assert.doesNotMatch(out, /2026-11-27.*候选/);
});

test("the CLI with --from drops the days before it", () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-ignition-"));
  const file = join(dir, "role-days.json");
  writeFileSync(file, JSON.stringify({ v: 1, asked: 2, days: { "2026-11-27": rec(["量子通信"], 400), "2026-11-30": rec(["量子科技"], 200) } }));
  const out = execFileSync(process.execPath, [SCRIPT, "--days", file, "--words", "量子", "--from", "2026-11-30"], { encoding: "utf8" });
  assert.doesNotMatch(out, /2026-11-27/);
  assert.match(out, /2026-11-30/);
});

test("the CLI with a missing file prints a Chinese error and exits 1", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--days", "/nonexistent/role-days.json", "--words", "量子"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /读不了/);
});

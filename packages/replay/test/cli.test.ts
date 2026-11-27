import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { loadStore } from "#data/store.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { computeRunId, runReplay } from "#replay/driver.ts";
import { DEMO_SOURCES } from "#replay/demo-sources.ts";
import { bar, sec, writeStoreDir } from "../../data/test/helpers.ts";

// All data here is synthetic. Calendar covers the whole R0 history so the first weeks are DEV.
const CODE = "sh600010";
function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const CALENDAR = weekdays("2018-01-02", "2026-11-27");
const DATA_DAYS = CALENDAR.slice(0, 10);

function bars(): Record<IsoDate, DailyBar[]> {
  const days: Record<IsoDate, DailyBar[]> = {};
  let pc = 1000;
  DATA_DAYS.forEach((d, i) => {
    const up = i === 2 || i === 5;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.01);
    days[d] = [bar(CODE, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc })];
    pc = c;
  });
  return days;
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["packages/replay/src/cli.ts", ...args], { cwd: process.cwd(), encoding: "utf8" });
}

test("cli replay then report round-trips on a written store", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-store-"));
  writeStoreDir(dir, { calendar: CALENDAR, securities: [sec(CODE)], days: bars() });
  const run = cli("replay", "--store", dir, "--from", DATA_DAYS[0]!, "--to", DATA_DAYS[9]!, "--source", "demo:limit-up-follow");
  assert.equal(run.status, 0, run.stderr);
  const summary = JSON.parse(run.stdout) as { runId: string; ledgerPath: string; signals: number };
  assert.match(summary.runId, /^[0-9a-f]{16}$/);
  assert.deepEqual(readdirSync(join(dir, "ledger")), [`${summary.runId}-base.jsonl`]);
  const rep = cli("report", "--store", dir, "--ledger", summary.ledgerPath);
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(rep.stdout, /^工程报告/);
  assert.match(rep.stdout, new RegExp(summary.runId));
  assert.doesNotMatch(rep.stdout, /VAL|SEALED|EMBARGO|OUT_OF_RANGE|FORWARD_SEALED/);

  // Re-running the same replay fails fast and leaves no stray files.
  const again = cli("replay", "--store", dir, "--from", DATA_DAYS[0]!, "--to", DATA_DAYS[9]!, "--source", "demo:limit-up-follow");
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  assert.deepEqual(readdirSync(join(dir, "ledger")), [`${summary.runId}-base.jsonl`]);
});

test("cli report exits 2 when the ledger was made under a different ruler", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-store-"));
  writeStoreDir(dir, { calendar: CALENDAR, securities: [sec(CODE)], days: bars() });
  const store = loadStore(dir);
  const ledgerPath = join(dir, "other.jsonl");
  const other = { ...RULER_R0_DRAFT, slotsPerPlaybook: 3 };
  const sources = [DEMO_SOURCES.get("demo:limit-up-follow")!];
  const common = { store, ruler: other, sources, start: DATA_DAYS[0]!, end: DATA_DAYS[9]!, profile: "base" as const };
  const summary = runReplay({ ...common, ledgerPath });
  assert.equal(summary.runId, computeRunId(common));
  const rep = cli("report", "--store", dir, "--ledger", ledgerPath);
  assert.equal(rep.status, 2);
  assert.match(rep.stderr, /different ruler/);
});

test("cli rejects an unknown source and a missing option", () => {
  assert.equal(cli("replay", "--store", "/nonexistent").status, 1);
  assert.equal(cli("replay", "--store", "/nonexistent", "--from", "2018-01-02", "--to", "2018-01-05", "--source", "nope").status, 1);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { readLedger } from "#ledger/ledger.ts";
import { readLock, verifyLock } from "#playbooks/freeze.ts";
import { buildRegistry, loadBatch } from "#playbooks/registry.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { bar, sec, writeStoreDir } from "../../data/test/helpers.ts";

// All data here is synthetic.
const CODE = "sh600010";
function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function bars(days: readonly IsoDate[]): Record<IsoDate, DailyBar[]> {
  const out: Record<IsoDate, DailyBar[]> = {};
  let pc = 1000;
  days.forEach((d, i) => {
    const up = i % 7 === 3;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.002);
    out[d] = [bar(CODE, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc })];
    pc = c;
  });
  return out;
}

/** The whole R0 history as calendar, bars for the first 90 days only (the missing tail is legal). */
function devStore(): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-e1-store-"));
  const calendar = weekdays("2018-01-02", "2026-11-27");
  writeStoreDir(dir, { calendar, securities: [sec(CODE)], days: bars(calendar.slice(0, 90)) });
  return dir;
}

/** 90 trading days ending four days after R0's historyEnd (2026-11-27), all with bars. */
function forwardStore(): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-e1-store-"));
  const all = weekdays("2026-07-01", "2026-12-03");
  const calendar = all.slice(-90);
  assert.equal(calendar.filter((d) => d > "2026-11-27").length, 4);
  writeStoreDir(dir, { calendar, securities: [sec(CODE)], days: bars(calendar) });
  return dir;
}

/** A scratch playbook directory holding a copy of the real batch under another id. */
function playbookDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-e1-pb-"));
  const batch = JSON.parse(readFileSync(new URL("../../playbooks/data/batch-1.json", import.meta.url), "utf8")) as { batchId: string };
  writeFileSync(join(dir, "test-batch.json"), JSON.stringify({ ...batch, batchId: "test-batch" }));
  return dir;
}

function cli(pbDir: string, ...args: string[]) {
  return spawnSync(process.execPath, ["packages/replay/src/cli.ts", ...args], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, LUNHUI_PLAYBOOK_DIR: pbDir },
  });
}

test("cli replay --batch --dev then report --dev", () => {
  const store = devStore(), pb = playbookDir();
  const run = cli(pb, "replay", "--store", store, "--batch", "test-batch", "--dev");
  assert.equal(run.status, 0, run.stderr);
  const summary = JSON.parse(run.stdout) as { ledgerPath: string; runId: string };
  const records = readLedger(summary.ledgerPath);
  assert.equal(records[0]?.type, "RunStarted");
  assert.ok(records.some((r) => r.type === "ArmRegistered" && r.payload.kind === "LITERAL"));
  assert.ok(records.some((r) => r.type === "MarketStateLabeled"));
  const rep = cli(pb, "report", "--store", store, "--ledger", summary.ledgerPath, "--dev");
  assert.equal(rep.status, 0, rep.stderr);
  const lines = rep.stdout.split("\n");
  assert.equal(lines[0], "工程报告：不作有效性声明");
  assert.equal(lines[2], "统计范围：DEV");
  assert.match(rep.stdout, /arm:reference-pool/);
  assert.doesNotMatch(rep.stdout, /VAL|SEALED|FORWARD/);
  // E0 report stays available.
  const e0 = cli(pb, "report", "--store", store, "--ledger", summary.ledgerPath);
  assert.equal(e0.status, 0, e0.stderr);
});

test("replay --batch rejects --source, a missing range, and hidden roles without a lock", () => {
  const store = devStore(), pb = playbookDir();
  assert.equal(cli(pb, "replay", "--store", store, "--batch", "test-batch", "--source", "demo:limit-up-follow", "--dev").status, 1);
  assert.equal(cli(pb, "replay", "--store", store, "--batch", "test-batch").status, 1);
  const hidden = cli(pb, "replay", "--store", store, "--batch", "test-batch", "--from", "2018-04-02", "--to", "2026-01-02", "--allow-hidden-roles");
  assert.equal(hidden.status, 3);
  assert.match(hidden.stderr, /lock missing/);
  assert.equal(existsSync(join(store, "ledger")), false);
});

test("shadow without a lock exits 3 and writes nothing", () => {
  const store = forwardStore(), pb = playbookDir();
  const r = cli(pb, "shadow", "--store", store, "--batch", "test-batch");
  assert.equal(r.status, 3);
  assert.match(r.stderr, /lock missing/);
  assert.equal(existsSync(join(store, "ledger")), false);
  assert.deepEqual(readdirSync(pb), ["test-batch.json"]);
});

test("shadow with a lock that no longer matches exits 3 with the reason", () => {
  const store = forwardStore(), pb = playbookDir();
  assert.equal(cli(pb, "freeze-playbooks", "--batch", "test-batch", "--confirmed-by", "tester", "--date", "2026-11-27").status, 0);
  const lockFile = join(pb, "test-batch.lock.json");
  const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { stateRulesVersion: string };
  writeFileSync(lockFile, JSON.stringify({ ...lock, stateRulesVersion: "other" }));
  const r = cli(pb, "shadow", "--store", store, "--batch", "test-batch");
  assert.equal(r.status, 3);
  assert.match(r.stderr, /stateRulesVersion/);
  assert.equal(existsSync(join(store, "ledger")), false);
});

test("freeze-playbooks writes a lock once", () => {
  const pb = playbookDir();
  const first = cli(pb, "freeze-playbooks", "--batch", "test-batch", "--confirmed-by", "tester", "--date", "2026-11-27");
  assert.equal(first.status, 0, first.stderr);
  const lock = readLock(join(pb, "test-batch.lock.json"));
  assert.ok(lock !== null);
  assert.equal(lock.confirmedBy, "tester");
  const reg = buildRegistry(loadBatch(join(pb, "test-batch.json")));
  assert.deepEqual(verifyLock(lock, reg, stateRulesVersion(STATE_RULES_V1)), { ok: true });
  const before = readFileSync(join(pb, "test-batch.lock.json"), "utf8");
  const second = cli(pb, "freeze-playbooks", "--batch", "test-batch", "--confirmed-by", "someone-else", "--date", "2026-11-28");
  assert.equal(second.status, 4);
  assert.equal(readFileSync(join(pb, "test-batch.lock.json"), "utf8"), before);
  assert.equal(cli(pb, "freeze-playbooks", "--batch", "test-batch", "--confirmed-by", "x", "--date", "not-a-date").status, 1);
});

test("shadow with a lock runs over the forward range", () => {
  const store = forwardStore(), pb = playbookDir();
  assert.equal(cli(pb, "freeze-playbooks", "--batch", "test-batch", "--confirmed-by", "tester", "--date", "2026-11-27").status, 0);
  const run = cli(pb, "shadow", "--store", store, "--batch", "test-batch");
  assert.equal(run.status, 0, run.stderr);
  const summary = JSON.parse(run.stdout) as { ledgerPath: string };
  const records = readLedger(summary.ledgerPath);
  const started = records[0];
  assert.ok(started?.type === "RunStarted");
  assert.equal(started.payload.env, "shadow");
  assert.equal(started.payload.start, "2026-11-30");
  assert.equal(started.payload.end, "2026-12-03");
  const rep = cli(pb, "report", "--store", store, "--ledger", summary.ledgerPath, "--forward");
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(rep.stdout, /\n统计范围：FORWARD_PUBLIC\n/);
});

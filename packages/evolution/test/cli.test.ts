import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { readSegments } from "#ledger/ledger.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { addendumHash, e3AddendumInitial } from "#evolution/config.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, DAYS, GENESIS, ROWS, SECS } from "./runner-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "evo-cli-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let n = 0;

interface Env { store: string; env: NodeJS.ProcessEnv }

function writeDays(store: string, upTo: IsoDate): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: CALENDAR, securities: SECS, days });
}

/** A store holding data up to the genesis day, a rulers directory (signed unless told otherwise) and the frozen batch. */
function setup(signed = true): Env {
  const dir = join(root, `case-${n++}`);
  const store = join(dir, "store"), rulers = join(dir, "rulers"), pb = join(dir, "playbooks");
  mkdirSync(rulers, { recursive: true });
  mkdirSync(pb, { recursive: true });
  writeDays(store, GENESIS);
  const r1 = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
  });
  const h = rulerV1Hash(r1), add = e3AddendumInitial(h);
  const w = (d: string, name: string, v: unknown) => writeFileSync(join(d, name), JSON.stringify(v));
  w(rulers, "r1.json", r1);
  w(rulers, "r1-e3.json", add);
  w(rulers, "r1-e3.signature.json", { addendum: "r1-e3", addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  if (signed) w(rulers, "r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(pb, `${BATCH.batchId}.json`, BATCH);
  w(pb, `${BATCH.batchId}.lock.json`, makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "tester", GENESIS));
  return { store, env: { ...process.env, LUNHUI_RULERS_DIR: rulers, LUNHUI_PLAYBOOK_DIR: pb } };
}

function cli(e: Env, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, args[0]!, "--store", e.store, ...args.slice(1)], { env: e.env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Every file under `dir` with its contents. */
function snapshot(dir: string): Record<string, string> {
  const outMap: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p); else outMap[p] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return outMap;
}

const [D1, D2, D3] = [DAYS[1]!, DAYS[2]!, DAYS[3]!];
const segments = (e: Env) => join(e.store, "evolution", "main", "segments");

test("daily refuses a gap and is a no-op when repeated", () => {
  const e = setup();
  const init = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.equal(init.status, 0, init.stderr);
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 4);

  writeDays(e.store, D1);
  const first = cli(e, "daily", "--date", D1);
  assert.equal(first.status, 0, first.stderr);
  const summary = JSON.parse(first.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(summary), ["date", "head", "versionOrdinal", "inflight", "verdicts", "monitorsTriggered", "allocationMode"]);
  assert.equal(summary.date, D1);
  assert.equal(summary.versionOrdinal, 0);
  assert.equal(summary.allocationMode, "ADAPTIVE");

  const before = snapshot(join(e.store, "evolution"));
  const again = cli(e, "daily", "--date", D1);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`already processed ${String(summary.head)}`));
  assert.deepEqual(snapshot(join(e.store, "evolution")), before);

  writeDays(e.store, D3); // D2 is never run
  const gap = cli(e, "daily", "--date", D3);
  assert.equal(gap.status, 5, gap.stderr);
  assert.match(gap.stderr, /in order/);
  assert.deepEqual(snapshot(join(e.store, "evolution")), before);
  // A day other than the store's last day is refused as well.
  assert.equal(cli(e, "daily", "--date", D2).status, 1);
});

test("init refuses an unsigned ruler", () => {
  const e = setup(false);
  const r = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not signed/);
  assert.equal(existsSync(join(e.store, "evolution")), false);
});

test("manual freeze and unfreeze are recorded and continue the chain", () => {
  const e = setup();
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  writeDays(e.store, D1);
  assert.equal(cli(e, "daily", "--date", D1).status, 0);
  // Only the day of the last segment can take a manual segment, and only the manual kinds.
  assert.equal(cli(e, "freeze", "--kind", "ALLOCATION", "--by", "tester", "--date", GENESIS).status, 5);
  assert.equal(cli(e, "freeze", "--kind", "GATES", "--by", "tester", "--date", D1).status, 1);
  const frz = cli(e, "freeze", "--kind", "ALLOCATION", "--by", "tester", "--date", D1);
  assert.equal(frz.status, 0, frz.stderr);
  assert.ok(existsSync(join(segments(e), `${D1}.manual-1.jsonl`)));

  writeDays(e.store, D2);
  const d2 = cli(e, "daily", "--date", D2);
  assert.equal(d2.status, 0, d2.stderr);
  assert.equal((JSON.parse(d2.stdout) as { allocationMode: string }).allocationMode, "FROZEN");
  assert.equal(cli(e, "unfreeze", "--kind", "ALLOCATION", "--by", "tester", "--date", D2).status, 0);

  writeDays(e.store, D3);
  const d3 = cli(e, "daily", "--date", D3);
  assert.equal(d3.status, 0, d3.stderr);
  assert.equal((JSON.parse(d3.stdout) as { allocationMode: string }).allocationMode, "ADAPTIVE");

  const { records, segments: segs } = readSegments(segments(e));
  assert.deepEqual(segs.map((s) => s.path.slice(s.path.lastIndexOf("/") + 1)),
    [`${GENESIS}.jsonl`, `${D1}.jsonl`, `${D1}.manual-1.jsonl`, `${D2}.jsonl`, `${D2}.manual-1.jsonl`, `${D3}.jsonl`]);
  const manual = records.filter((r) => r.type === "EvolutionFrozen");
  assert.deepEqual(manual.map((r) => r.type === "EvolutionFrozen" && [r.payload.kind, r.payload.on, r.payload.cause, r.payload.by, r.payload.date]),
    [["ALLOCATION", true, "MANUAL", "tester", D1], ["ALLOCATION", false, "MANUAL", "tester", D2]]);

  const v = cli(e, "verify");
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), "ok");
  const st = cli(e, "status");
  assert.equal(st.status, 0, st.stderr);
  const status = JSON.parse(st.stdout) as { lastSegment: string; freezes: { allocation: boolean }; allocation: { mode: string }; monitors: Record<string, unknown> };
  assert.equal(status.lastSegment, D3);
  assert.equal(status.freezes.allocation, false);
  assert.equal(status.allocation.mode, "ADAPTIVE");
  assert.equal(Object.keys(status.monitors).length, 8);

  // Tampering with a runner segment is reported with exit code 2 and its date.
  const path = join(segments(e), `${D2}.jsonl`);
  writeFileSync(path, readFileSync(path, "utf8").replace(`"mode":"FROZEN"`, `"mode":"STATIC"`));
  const bad = cli(e, "verify");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, new RegExp(`mismatch ${D2}`));
});

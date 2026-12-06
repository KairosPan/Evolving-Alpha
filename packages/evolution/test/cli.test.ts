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
import { addendumHash, e3AddendumInitial, e4AddendumInitial } from "#evolution/config.ts";
import { LedgerWriter } from "#ledger/ledger.ts";
import { sec, writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, FORWARD, GEM, GENESIS, ROWS, SECS } from "./runner-fixture.ts";
import { writeProposerStub } from "./proposer-stub.ts";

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
  const add4 = e4AddendumInitial(addendumHash(add));
  w(rulers, "r1-e4.json", add4);
  w(rulers, "r1-e4.signature.json", { addendum: "r1-e4", addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer", signedOn: "2027-01-01" });
  if (signed) w(rulers, "r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(pb, `${BATCH.batchId}.json`, BATCH);
  w(pb, `${BATCH.batchId}.lock.json`, makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "tester", GENESIS));
  // A stub worker (E4 Task 13): plain dailies never start it; it is here so no test can reach the real one.
  return { store, env: { ...process.env, LUNHUI_RULERS_DIR: rulers, LUNHUI_PLAYBOOK_DIR: pb, LUNHUI_PROPOSER_CLI: writeProposerStub(join(dir, "worker"), "ok") } };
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

const [D1, D2, D3] = [FORWARD[0]!, FORWARD[1]!, FORWARD[2]!];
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
  assert.equal(cli(e, "freeze", "--kind", "BOGUS", "--by", "tester", "--date", D1).status, 1);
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
    // The first daily pins the proposer (a manual segment of the genesis day, effective D1).
    [`${GENESIS}.jsonl`, `${GENESIS}.manual-1.jsonl`, `${D1}.jsonl`, `${D1}.manual-1.jsonl`, `${D2}.jsonl`, `${D2}.manual-1.jsonl`, `${D3}.jsonl`]);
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

  // Fix 1 (I1): capture that extends the calendar and adds a later listing is not drift.
  writeStoreDir(e.store, { calendar: [...CALENDAR, "2028-01-03"], securities: [...SECS, sec("sh600999", "2027-06-01")], days: {} });
  const extended = cli(e, "verify");
  assert.equal(extended.status, 0, extended.stderr);
  // A rewritten past day file is reported as data drift (exit 6) on the first day that saw it.
  const d2Bars = ROWS.filter((r) => r.date === D2).map((r) => (r.code === GEM ? { ...r, volume: r.volume + 1, amount: (r.volume + 1) * r.close } : r));
  writeStoreDir(e.store, { calendar: [...CALENDAR, "2028-01-03"], securities: [...SECS, sec("sh600999", "2027-06-01")], days: { [D2]: d2Bars } });
  const drift = cli(e, "verify");
  assert.equal(drift.status, 6, drift.stderr);
  assert.match(drift.stderr, new RegExp(`data drift ${D2}`));
  writeStoreDir(e.store, { calendar: [...CALENDAR, "2028-01-03"], securities: [...SECS, sec("sh600999", "2027-06-01")], days: { [D2]: ROWS.filter((r) => r.date === D2) } });
  assert.equal(cli(e, "verify").status, 0);

  // Tampering with a runner segment is reported with exit code 2 and its date.
  const path = join(segments(e), `${D2}.jsonl`);
  writeFileSync(path, readFileSync(path, "utf8").replace(`"mode":"FROZEN"`, `"mode":"STATIC"`));
  const bad = cli(e, "verify");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, new RegExp(`mismatch ${D2}`));
});

test("fix 1 (I2): init pins the development ledger; daily and verify refuse another one", () => {
  const e = setup();
  const dev = (name: string, n: number): string => {
    const path = join(e.store, "..", name);
    const w = LedgerWriter.create(path);
    for (let k = 0; k < n; k++) w.append({ type: "Notice", payload: { date: "2019-01-02", level: "INFO", code: "DEV", text: String(k) } });
    w.commit();
    return path;
  };
  const pinned = dev("dev.jsonl", 3), other = dev("other.jsonl", 2);
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS, "--dev-ledger", pinned).status, 0);
  writeDays(e.store, D1);
  const r = cli(e, "daily", "--date", D1, "--dev-ledger", other);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /pinned/);
  assert.equal(existsSync(join(segments(e), `${D1}.jsonl`)), false);
  // §8.7 fix I1: init keeps a copy of the pinned ledger under <ns>/dev-ledgers/, so later commands may omit the flag.
  const ok = cli(e, "daily", "--date", D1);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(cli(e, "verify", "--dev-ledger", other).status, 1);
  assert.equal(cli(e, "verify").status, 0);
  assert.equal(cli(e, "verify", "--dev-ledger", pinned).status, 0);
  // A changed archive copy is refused.
  const copy = join(e.store, "evolution", "main", "dev-ledgers", readdirSync(join(e.store, "evolution", "main", "dev-ledgers"))[0]!);
  writeFileSync(copy, readFileSync(other));
  assert.equal(cli(e, "verify").status, 2);
});

test("a manual GATES freeze is recorded, is never auto-released, and a manual unfreeze lifts it", () => {
  const e = setup();
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  writeDays(e.store, D1);
  assert.equal(cli(e, "daily", "--date", D1).status, 0);
  const frz = cli(e, "freeze", "--kind", "GATES", "--by", "tester", "--date", D1);
  assert.equal(frz.status, 0, frz.stderr);
  assert.ok(existsSync(join(segments(e), `${D1}.manual-1.jsonl`)));
  const gates = (): boolean => (JSON.parse(cli(e, "status").stdout) as { freezes: { gates: boolean } }).freezes.gates;
  assert.equal(gates(), true);

  // The incomplete-rate condition is clear on these days (no INCOMPLETE scores): a MANUAL freeze must stay.
  for (const d of [D2, D3]) {
    writeDays(e.store, d);
    const r = cli(e, "daily", "--date", d);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(gates(), true);
  }
  assert.equal(cli(e, "verify").stdout.trim(), "ok");

  assert.equal(cli(e, "unfreeze", "--kind", "GATES", "--by", "tester", "--date", D3).status, 0);
  assert.equal(gates(), false);
  const { records } = readSegments(segments(e));
  const f = records.filter((r) => r.type === "EvolutionFrozen");
  assert.deepEqual(f.map((r) => r.type === "EvolutionFrozen" && [r.payload.kind, r.payload.on, r.payload.cause]), [["GATES", true, "MANUAL"], ["GATES", false, "MANUAL"]]);
});

test("report --week: the runner writes the file on the last trading day, verify and report check it, a missing file is regenerated", () => {
  const e = setup();
  // The store holds an old, DEV-era day (outside the facts window); the test later revises its bars, as a backfill would.
  const old = "2024-06-03";
  const writeAll = (upTo: IsoDate, backfill: boolean): void => {
    const days: Record<IsoDate, DailyBar[]> = {};
    for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
    days[old] = ROWS.filter((r) => r.date === GENESIS).map((r) => ({ ...r, date: old, volume: r.volume + (backfill ? 1 : 0) }));
    writeStoreDir(e.store, { calendar: [old, ...CALENDAR], securities: SECS, days });
  };
  writeAll(GENESIS, false);
  const init0 = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.equal(init0.status, 0, init0.stderr);
  const reports = join(e.store, "evolution", "main", "reports");
  assert.equal(cli(e, "report", "--week", "2027-W03").status, 1, "no report before the week ends");
  assert.equal(cli(e, "report", "--week", "2027-3").status, 1, "a malformed week is a usage error");
  for (const d of FORWARD.slice(0, 3)) {
    writeAll(d, false);
    const dr = cli(e, "daily", "--date", d);
    assert.equal(dr.status, 0, dr.stderr);
    assert.equal(existsSync(reports), false, `${d} is not the last day of its week`);
  }
  const friday = FORWARD[3]!;
  writeAll(friday, false);
  assert.equal(cli(e, "daily", "--date", friday).status, 0);
  const file = join(reports, "2027-W03.md");
  const text = readFileSync(file, "utf8");
  assert.match(text, /^进化周报  2027-W03    现役 v0    尺子 r1\n/);
  const ev = readSegments(segments(e)).records.find((r) => r.type === "WeeklyReportWritten");
  assert.deepEqual(ev?.type === "WeeklyReportWritten" && [ev.payload.isoWeek, ev.payload.path], ["2027-W03", "reports/2027-W03.md"]);

  // Same-date idempotency: nothing changes, the file included.
  const before = snapshot(join(e.store, "evolution"));
  assert.match(cli(e, "daily", "--date", friday).stdout, /already processed/);
  assert.deepEqual(snapshot(join(e.store, "evolution")), before);

  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  const printed = cli(e, "report", "--week", "2027-W03");
  assert.equal(printed.status, 0, printed.stderr);
  assert.ok(printed.stdout.startsWith(text));
  assert.match(printed.stdout.slice(text.length), /^\n诊断，不入账（不在账本哈希内）\n参数敏感性（开发段，诊断，不入账）\n/);
  const sens = join(reports, "2027-W03.sensitivity.md");
  assert.ok(existsSync(sens), "the diagnostic is written best effort (here as a note: the test store has no DEV history)");

  // verify ignores the diagnostic file; a changed one is not an error.
  writeFileSync(sens, "anything\n");
  assert.equal(cli(e, "verify").stdout.trim(), "ok");

  // A DEV-era backfill that predates the facts window changes neither the recorded sha nor verify.
  writeAll(friday, true);
  const afterBackfill = cli(e, "verify");
  assert.equal(afterBackfill.stdout.trim(), "ok", afterBackfill.stderr);
  assert.ok(cli(e, "report", "--week", "2027-W03").stdout.startsWith(text));

  // A changed file is caught by both commands; a missing one is rebuilt from the ledger, byte for byte.
  writeFileSync(file, `${text}tampered\n`);
  assert.equal(cli(e, "verify").status, 2);
  assert.equal(cli(e, "report", "--week", "2027-W03").status, 2);
  rmSync(file);
  const rebuilt = cli(e, "report", "--week", "2027-W03");
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.ok(rebuilt.stdout.startsWith(text));
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

/** A hand-written, correctly chained `<date>.agent.jsonl` after everything now on the ledger. */
function writeAgentSegment(e: Env, date: IsoDate): void {
  const { records } = readSegments(segments(e));
  const last = records[records.length - 1]!;
  const w = LedgerWriter.create(join(segments(e), `${date}.agent.jsonl`), { prevHash: last.hash, firstSeq: last.seq + 1 });
  w.append({ type: "Notice", payload: { date, level: "INFO", code: "AGENT_TEST", text: "t" } });
  w.commit();
}

test("an agent segment is never replayed as a runner day; since E5 Task 7 verify replays it, so a forged one is a mismatch", () => {
  const e = setup();
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  writeDays(e.store, D1);
  assert.equal(cli(e, "daily", "--date", D1).status, 0);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  writeAgentSegment(e, D1);
  // D1 needs no agent phase (its main segment wrote the ExecutionRef): the hand-written agent segment does not verify.
  const v = cli(e, "verify");
  assert.equal(v.status, 2, v.stderr);
  assert.match(v.stderr, new RegExp(`mismatch ${D1} \\(LOGIC\\)`));
  writeDays(e.store, D2);
  assert.equal(cli(e, "daily", "--date", D2).status, 0); // the next daily still chains after the agent file
});

test("an agent file alone does not make its date a runner day (freeze) and repin ignores it", () => {
  const e = setup();
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  writeDays(e.store, D1);
  assert.equal(cli(e, "daily", "--date", D1).status, 0);
  writeAgentSegment(e, D2);
  const frz = cli(e, "freeze", "--kind", "ALLOCATION", "--by", "tester", "--date", D2);
  assert.equal(frz.status, 5, frz.stderr);
  const rp = JSON.parse(cli(e, "repin", "--by", "tester").stdout) as { effectiveFrom: string };
  assert.equal(rp.effectiveFrom, D2); // the day after the last runner day D1, not after D2's agent file
});

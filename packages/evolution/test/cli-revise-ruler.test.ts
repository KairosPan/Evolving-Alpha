// Design §8.7 through the CLI: `revise-ruler` records a signed ruler change; the next `daily` recomputes the history as
// revision records and `verify` accepts it. All data is synthetic; signatures are written by the test, never by the CLI.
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
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { readSegments } from "#ledger/ledger.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial } from "#evolution/config.ts";
import { RULER_REVISION } from "#evolution/revision.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, FORWARD, GENESIS, ROWS, SECS } from "./runner-fixture.ts";
import { writeProposerStub } from "./proposer-stub.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "evo-revise-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function writeDays(store: string, upTo: IsoDate): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: CALENDAR, securities: SECS, days });
}

const w = (d: string, name: string, v: unknown): void => writeFileSync(join(d, name), JSON.stringify(v));

/** Writes r1 and the r1-e3/r1-e4 chain bound to it; r1's own signature only if `signR1`. */
function writeRulers(dir: string, r1: RulerV1, signR1: boolean): void {
  const h = rulerV1Hash(r1), add = e3AddendumInitial(h), add4 = e4AddendumInitial(addendumHash(add));
  w(dir, "r1.json", r1);
  w(dir, "r1-e3.json", add);
  w(dir, "r1-e3.signature.json", { addendum: "r1-e3", addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(dir, "r1-e4.json", add4);
  w(dir, "r1-e4.signature.json", { addendum: "r1-e4", addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer", signedOn: "2027-01-01" });
  if (signR1) w(dir, "r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  else rmSync(join(dir, "r1.signature.json"), { force: true });
}

/** A case directory: store up to the genesis, signed rulers (r1 returned) and the frozen batch. */
function setup(name: string) {
  const dir = join(root, name);
  const store = join(dir, "store"), rulers = join(dir, "rulers"), pb = join(dir, "playbooks");
  mkdirSync(rulers, { recursive: true });
  mkdirSync(pb, { recursive: true });
  writeDays(store, GENESIS);
  const r1 = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
  });
  writeRulers(rulers, r1, true);
  w(pb, `${BATCH.batchId}.json`, BATCH);
  w(pb, `${BATCH.batchId}.lock.json`, makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "tester", GENESIS));
  const env = { ...process.env, LUNHUI_RULERS_DIR: rulers, LUNHUI_PLAYBOOK_DIR: pb, LUNHUI_PROPOSER_CLI: writeProposerStub(join(dir, "worker"), "ok") };
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, args[0]!, "--store", store, ...args.slice(1)], { env, encoding: "utf8" });
  const ns = join(store, "evolution", "main");
  const r1b = { ...structuredClone(r1), slippageBps: { base: 80, conservative: 120, extreme: 200 } } as RulerV1;
  const day = (D: IsoDate): void => {
    writeDays(store, D);
    const r = cli("daily", "--date", D);
    assert.equal(r.status, 0, r.stderr);
  };
  return { store, rulers, cli, ns, segs: join(ns, "segments"), r1, r1b, day };
}

const revisions = (segs: string): number => readSegments(segs).records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length;

test("§8.7 CLI: revise-ruler needs a signed new chain, is written once, and the next daily recomputes; verify and report accept it", () => {
  const { store, rulers, cli, ns, segs, r1b, day } = setup("case");
  const PRE = FORWARD.slice(0, 4), POST = FORWARD.slice(4, 9); // ISO weeks 2027-W03 (before) and 2027-W04 (after)
  const last = PRE.at(-1)!, E = POST[0]!;

  assert.equal(cli("init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  assert.equal(readdirSync(join(ns, "rulers")).length, 1, "init archives the chain in force");
  for (const D of PRE) day(D);
  // Nothing to revise while the signed rulers are the chain in force.
  const same = cli("revise-ruler", "--by", "tester");
  assert.equal(same.status, 1);
  assert.match(same.stderr, /nothing to revise/);

  // A new r1 (higher slippage) whose own signature is missing: every command refuses it, revise-ruler included.
  writeRulers(rulers, r1b, false);
  const unsigned = cli("revise-ruler", "--by", "tester");
  assert.notEqual(unsigned.status, 0);
  assert.match(unsigned.stderr, /not signed/);
  // Signed now: daily refuses the drift until it is revised, and verify reports RULER_DRIFT.
  writeRulers(rulers, r1b, true);
  const rulerFiles = readdirSync(rulers).sort();
  writeDays(store, E);
  const drift = cli("daily", "--date", E);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /ruler drift/);
  const v0 = cli("verify");
  assert.equal(v0.status, 2);
  assert.match(v0.stderr, /ruler drift/);

  const rev = cli("revise-ruler", "--by", "tester");
  assert.equal(rev.status, 0, rev.stderr);
  const revOut = JSON.parse(rev.stdout) as { segment: string; effectiveFrom: string; signatureRef: string; devLedgerHead: string };
  assert.equal(revOut.effectiveFrom, E);
  assert.equal(revOut.devLedgerHead, "none");
  assert.ok(existsSync(join(segs, `${last}.manual-1.jsonl`)));
  assert.ok(existsSync(join(ns, revOut.signatureRef)));
  assert.equal(readdirSync(join(ns, "rulers")).length, 2);
  assert.deepEqual(readdirSync(rulers).sort(), rulerFiles, "revise-ruler writes no signature or ruler file");
  // Again: a no-op.
  const again = cli("revise-ruler", "--by", "tester");
  assert.equal(again.status, 0, again.stderr);
  assert.equal((JSON.parse(again.stdout) as { alreadyRevised: boolean }).alreadyRevised, true);
  assert.equal(readdirSync(segs).filter((f) => f.startsWith(`${last}.manual`)).length, 1);

  day(E);
  assert.equal(revisions(segs), 1);
  const againE = cli("daily", "--date", E);
  assert.equal(againE.status, 0);
  assert.match(againE.stdout, /already processed/);
  for (const D of POST.slice(1)) day(D);
  assert.equal(revisions(segs), 1);
  const v = cli("verify");
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /ok/);

  // report --week regenerates a week on each side of the revision under the chain it ran.
  const reports = readSegments(segs).records.flatMap((r) => (r.type === "WeeklyReportWritten" ? [r.payload] : []));
  assert.deepEqual(reports.map((r) => r.isoWeek), ["2027-W03", "2027-W04"]);
  for (const r of reports) {
    const file = join(ns, r.path);
    const text = readFileSync(file, "utf8");
    rmSync(file);
    const out = cli("report", "--week", r.isoWeek);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(readFileSync(file, "utf8"), text);
  }

  // An altered archive of the old chain is refused by verify (it is no longer signed, so nothing rebuilds it).
  const old = readdirSync(join(ns, "rulers")).map((f) => join(ns, "rulers", f)).find((p) => !p.endsWith(revOut.signatureRef.split("/")[1]!))!;
  const text = readFileSync(old, "utf8");
  writeFileSync(old, text.replace(`"base":30`, `"base":31`));
  const tampered = cli("verify");
  assert.equal(tampered.status, 2);
  assert.match(tampered.stderr, /ruler archive/);
  writeFileSync(old, text);
  // Fix M2: a corrupt archive of the signed chain in force is rebuilt by daily, the bad file kept beside it.
  const cur = join(ns, revOut.signatureRef);
  const good = readFileSync(cur, "utf8");
  writeFileSync(cur, good.replace(`"base":80`, `"base":81`));
  writeDays(store, FORWARD[9]!);
  const repaired = cli("daily", "--date", FORWARD[9]!);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stderr, /ruler archive rebuilt/);
  assert.ok(existsSync(`${cur}.corrupt-1`));
  assert.equal(readFileSync(cur, "utf8"), good);
  assert.equal(cli("verify").status, 0);
});

test("§8.7 CLI fix I3: a pending revision is withdrawn by signing the chain in force again; daily runs under it", () => {
  const { rulers, cli, segs, r1, r1b, day } = setup("supersede");
  assert.equal(cli("init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  day(FORWARD[0]!);
  writeRulers(rulers, r1b, true);
  assert.equal(cli("revise-ruler", "--by", "tester").status, 0);
  writeRulers(rulers, r1, true);
  const back = cli("revise-ruler", "--by", "tester");
  assert.equal(back.status, 0, back.stderr);
  assert.equal((JSON.parse(back.stdout) as { withdrawn: boolean }).withdrawn, true);
  day(FORWARD[1]!);
  const recs = readSegments(segs).records;
  const started = recs.findLast((r) => r.type === "SegmentStarted")!;
  const first = recs.find((r) => r.type === "SegmentStarted")!;
  assert.equal((started.payload as { rulerHash: string }).rulerHash, (first.payload as { rulerHash: string }).rulerHash);
  assert.ok(!recs.some((r) => r.type === "OutcomeSettled" && r.payload.rulerHash !== (first.payload as { rulerHash: string }).rulerHash));
  const v = cli("verify");
  assert.equal(v.status, 0, v.stderr);
});

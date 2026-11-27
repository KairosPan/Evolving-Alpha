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

test("§8.7 CLI: revise-ruler needs a signed new chain, is written once, and the next daily recomputes; verify accepts it", () => {
  const dir = join(root, "case");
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
  const ns = join(store, "evolution", "main"), segs = join(ns, "segments");
  const [D1, D2, D3, D4] = [FORWARD[0]!, FORWARD[1]!, FORWARD[2]!, FORWARD[3]!];

  assert.equal(cli("init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  assert.equal(readdirSync(join(ns, "rulers")).length, 1, "init archives the chain in force");
  for (const D of [D1, D2]) {
    writeDays(store, D);
    const r = cli("daily", "--date", D);
    assert.equal(r.status, 0, r.stderr);
  }
  // Nothing to revise while the signed rulers are the chain in force.
  const same = cli("revise-ruler", "--by", "tester");
  assert.equal(same.status, 1);
  assert.match(same.stderr, /nothing to revise/);

  // A new r1 (higher slippage) whose own signature is missing: every command refuses it, revise-ruler included.
  const r1b = { ...structuredClone(r1), slippageBps: { base: 80, conservative: 120, extreme: 200 } } as RulerV1;
  writeRulers(rulers, r1b, false);
  const unsigned = cli("revise-ruler", "--by", "tester");
  assert.notEqual(unsigned.status, 0);
  assert.match(unsigned.stderr, /not signed/);
  // Signed now: daily refuses the drift until it is revised, and verify reports RULER_DRIFT.
  writeRulers(rulers, r1b, true);
  const rulerFiles = readdirSync(rulers).sort();
  writeDays(store, D3);
  const drift = cli("daily", "--date", D3);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /ruler drift/);
  const v0 = cli("verify");
  assert.equal(v0.status, 2);
  assert.match(v0.stderr, /ruler drift/);

  const rev = cli("revise-ruler", "--by", "tester");
  assert.equal(rev.status, 0, rev.stderr);
  const revOut = JSON.parse(rev.stdout) as { segment: string; effectiveFrom: string; signatureRef: string };
  assert.equal(revOut.effectiveFrom, D3);
  assert.ok(existsSync(join(segs, `${D2}.manual-1.jsonl`)));
  assert.ok(existsSync(join(ns, revOut.signatureRef)));
  assert.equal(readdirSync(join(ns, "rulers")).length, 2);
  assert.deepEqual(readdirSync(rulers).sort(), rulerFiles, "revise-ruler writes no signature or ruler file");
  // Again: a no-op.
  const again = cli("revise-ruler", "--by", "tester");
  assert.equal(again.status, 0, again.stderr);
  assert.equal((JSON.parse(again.stdout) as { alreadyRevised: boolean }).alreadyRevised, true);
  assert.equal(readdirSync(segs).filter((f) => f.startsWith(`${D2}.manual`)).length, 1);

  const d3 = cli("daily", "--date", D3);
  assert.equal(d3.status, 0, d3.stderr);
  const { records } = readSegments(segs);
  assert.equal(records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length, 1);
  const again3 = cli("daily", "--date", D3);
  assert.equal(again3.status, 0);
  assert.match(again3.stdout, /already processed/);
  writeDays(store, D4);
  assert.equal(cli("daily", "--date", D4).status, 0);
  assert.equal(readSegments(segs).records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length, 1);
  const v = cli("verify");
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /ok/);

  // An altered archive of the old chain is refused by verify.
  const old = readdirSync(join(ns, "rulers")).map((f) => join(ns, "rulers", f)).find((p) => !p.endsWith(revOut.signatureRef.split("/")[1]!))!;
  const text = readFileSync(old, "utf8");
  writeFileSync(old, text.replace(`"base":30`, `"base":31`));
  const tampered = cli("verify");
  assert.equal(tampered.status, 2);
  assert.match(tampered.stderr, /ruler archive/);
  writeFileSync(old, text);
});

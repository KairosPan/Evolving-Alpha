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
import { readLedger, readSegments } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import type { Prediction } from "#evaluation/decide.ts";
import { buildSplit } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { canonicalJson } from "#data/hash.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { runReplay } from "#replay/driver.ts";
import { registrySources } from "#replay/playbook-source.ts";
import { cashArm, literalArm } from "#replay/arms.ts";
import { toRegistrations } from "#playbooks/registry.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial } from "#evolution/config.ts";
import { RULER_REVISION } from "#evolution/revision.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { manualSegmentPath } from "#ledger/ledger.ts";
import { defHashOf } from "#evolution/definitions.ts";
import { encodeSegment } from "#evolution/verify.ts";
import { foldVersions, promoteScope } from "#evolution/versions.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { bar, writeStoreDir } from "../../data/test/helpers.ts";
import { A, B, BATCH, CALENDAR, FORWARD, GEM, GENESIS, ROWS, SECS, weekdays } from "./runner-fixture.ts";
import { writeProposerStub } from "./proposer-stub.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "evo-revise-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

// A DEV stretch for the development-ledger cases: weekdays of the first half of 2019 (the only history days of these
// stores, so the first 60% are DEV), with limit-up days so the playbooks signal.
const DEV_CAL = weekdays("2025-01-02", "2025-06-27");
const DEV_ROWS: DailyBar[] = [A, B, GEM].flatMap((code, j) => {
  let pc = 1000;
  return DEV_CAL.map((d, i) => {
    const up = code !== GEM && (i + j) % 6 === 0;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.004);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
});

function writeDays(store: string, upTo: IsoDate, dev = false): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of [...(dev ? DEV_ROWS : []), ...ROWS]) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: dev ? [...DEV_CAL, ...CALENDAR] : CALENDAR, securities: SECS, days });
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
function setup(name: string, dev = false) {
  const dir = join(root, name);
  const store = join(dir, "store"), rulers = join(dir, "rulers"), pb = join(dir, "playbooks");
  mkdirSync(rulers, { recursive: true });
  mkdirSync(pb, { recursive: true });
  writeDays(store, GENESIS, dev);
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
    writeDays(store, D, dev);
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

test("§8.7 CLI fix N1/N3: init replays a DEV ledger of another caliber; revise-ruler replays it under the new r1 with its tail settled", () => {
  const { store, rulers, cli, ns, segs, r1, r1b, day } = setup("dev", true);
  // The original DEV replay, made as `npm run replay` makes it (r0-draft ruler, the whole store, DEV range).
  const split = buildSplit([...DEV_CAL, ...CALENDAR], RULER_R0_DRAFT.split);
  const devDays = DEV_CAL.filter((d) => split.roleOf(d) === "DEV");
  const range = { start: devDays[30]!, end: devDays[devDays.length - 1 - RULER_R0_DRAFT.maxHoldDays]! };
  const reg = buildRegistry(BATCH);
  const replayUnder = (ruler: typeof RULER_R0_DRAFT, path: string): LedgerRecord[] => {
    const s = loadStore(store, { to: devDays.at(-1)! });
    const cash = cashArm(), literal = literalArm(reg);
    runReplay({
      store: s, ruler, sources: registrySources(reg), start: range.start, end: range.end, profile: "base", env: "replay",
      stateLabeler: createStateLabeler(s), arms: [cash.spec, literal.spec], armRegistrations: [cash.registration, literal.registration],
      registrations: toRegistrations(reg), referenceArm: true, ledgerPath: path,
    });
    return readLedger(path);
  };
  const r0Path = join(store, "..", "dev-r0.jsonl");
  const r0Dev = replayUnder(RULER_R0_DRAFT, r0Path);
  assert.ok(r0Dev.some((r) => r.type === "OutcomeSettled"));

  const init = cli("init", "--batch", BATCH.batchId, "--date", GENESIS, "--dev-ledger", r0Path);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stderr, /replayed under the r1 in force/);
  const pinned = (JSON.parse(init.stdout) as { devLedgerHead: string }).devLedgerHead;
  assert.notEqual(pinned, r0Dev.at(-1)!.hash, "a DEV ledger of another caliber is never pinned as is");
  const genesisDev = readLedger(join(ns, "dev-ledgers", `${pinned}.jsonl`));
  assert.ok(genesisDev.filter((r) => r.type === "OutcomeSettled").every((r) => r.type === "OutcomeSettled" && r.payload.rulerHash === rulerV1Hash(r1)));
  for (const D of FORWARD.slice(0, 2)) day(D);

  writeRulers(rulers, r1b, true);
  const rev = cli("revise-ruler", "--by", "tester");
  assert.equal(rev.status, 0, rev.stderr);
  const devHead = (JSON.parse(rev.stdout) as { devLedgerHead: string }).devLedgerHead;
  assert.notEqual(devHead, pinned);
  const revised = readLedger(join(ns, "dev-ledgers", `${devHead}.jsonl`));
  const outcomes = revised.flatMap((r) => (r.type === "OutcomeSettled" ? [r.payload] : []));
  assert.ok(outcomes.every((o) => o.rulerHash === rulerV1Hash(r1b)));
  // Every signal settles, the tail included (the replay reads to the DEV settlement horizon).
  const signals = revised.flatMap((r) => (r.type === "SignalEmitted" ? [r.payload] : []));
  const settled = new Set(outcomes.map((o) => o.signalId));
  const tail = signals.filter((s) => s.signalDate > devDays[devDays.indexOf(range.end) - RULER_R0_DRAFT.maxHoldDays - 1]!);
  assert.ok(tail.length > 0, "the range ends with signals");
  assert.ok(signals.every((s) => settled.has(s.signalId)), "every signal settled");
  // The same settlements as a fresh DEV replay under the new r1 over the whole store.
  const fresh = replayUnder(r1b, join(store, "..", "dev-fresh.jsonl"));
  const key = (rs: readonly LedgerRecord[]) => {
    const sig = new Map(rs.flatMap((r) => (r.type === "SignalEmitted" ? [[r.payload.signalId, `${r.payload.playbookHash}|${r.payload.code}|${r.payload.signalDate}`] as const] : [])));
    return new Map(rs.flatMap((r) => (r.type === "OutcomeSettled" ? [[sig.get(r.payload.signalId)!, canonicalJson({ ...r.payload, signalId: null })] as const] : [])));
  };
  assert.deepEqual(key(revised), key(fresh));

  day(FORWARD[2]!);
  const v = cli("verify");
  assert.equal(v.status, 0, v.stderr);
  assert.equal(readSegments(segs).records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length, 1);
  // A broken chain inside a DEV copy is a verify mismatch.
  const copy = join(ns, "dev-ledgers", `${devHead}.jsonl`);
  const text = readFileSync(copy, "utf8");
  writeFileSync(copy, text.slice(0, -10));
  const broken = cli("verify");
  assert.equal(broken.status, 2, broken.stderr);
  writeFileSync(copy, text);
});

// Since the w decision of 2026-12-04 the calibrated shareCap (0.25) sits exactly on the bound w ÷ gross exposure (7.5% ÷ 30%).
// A revision that lowers w is therefore refused at load, by the calibrated allocation against the new r1, before the
// in-force / in-flight checks run; those two message paths are covered with a w = 10% ruler in revise-sharecap.test.ts.
test("spec revision 2026-11-28: revise-ruler refuses, writing nothing, a new chain whose shareCap bound falls below the allocation (in force 0.25)", () => {
  const { rulers, cli, ns, segs, r1, r1b, day } = setup("sharecap");
  assert.equal(cli("init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  day(FORWARD[0]!);
  // The allocation config in force gets shareCap 0.25, the most the ruler in force allows (w 7.5% ÷ gross exposure 30%).
  // A test-written manual segment registers it, standing in for a promoted allocation_config_patch (verify would refuse a
  // version written this way; revise-ruler does not run verify).
  const { records } = readSegments(segs);
  const third = { ...ALLOCATION_CONFIG_INITIAL, halfLifeSignals: 30, shareCap: 0.25 }, hash = defHashOf("allocation_config", third), last = records.at(-1)!;
  const v = promoteScope(foldVersions(records).current(), "allocation_config", { kind: "allocation_config", configHash: hash }, { proposalId: "p-test", effectiveDate: FORWARD[1]! });
  writeFileSync(manualSegmentPath(segs, FORWARD[0]!, 1), encodeSegment([
    { type: "DefinitionStored", payload: { defHash: hash, kind: "allocation_config", body: third } }, { type: "VersionRegistered", payload: v },
  ], last.hash, last.seq + 1).text);
  // A signed new r1 with playbookWeightCap 7.4%: bound 0.074 ÷ 0.30 ≈ 0.2467, which 0.25 (calibrated and in force) does not meet.
  const r1w = { ...structuredClone(r1), stats: { ...structuredClone(r1.stats), screens: { ...r1.stats.screens, playbookWeightCap: 0.074 } } } as RulerV1;
  writeRulers(rulers, r1w, true);
  const listing = () => ({ segs: readdirSync(segs).sort(), archives: readdirSync(join(ns, "rulers")).sort(), ns: readdirSync(ns).sort() });
  const before = listing();
  const refused = cli("revise-ruler", "--by", "tester");
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /allocation shareCap 0\.25 must not exceed playbookWeightCap ÷ grossExposureCap \(0\.2466/);
  assert.deepEqual(listing(), before, "nothing is written on refusal");
  // Control: the same ledger with a new r1 that keeps w at 7.5% (slippage changed) is revised.
  writeRulers(rulers, r1b, true);
  const ok = cli("revise-ruler", "--by", "tester");
  assert.equal(ok.status, 0, ok.stderr);
});

test("review I1: revise-ruler refuses, writing nothing, a lowered bound while an allocation_config proposal is in flight; an unchanged w revises", () => {
  const { rulers, cli, ns, segs, r1, r1b, day } = setup("sharecap-inflight");
  assert.equal(cli("init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  day(FORWARD[0]!);
  // The config in force is first lowered to shareCap 0.24 (a test-written manual segment standing in for a promoted patch).
  const first = readSegments(segs).records, low = { ...ALLOCATION_CONFIG_INITIAL, halfLifeSignals: 30, shareCap: 0.24 };
  const lowHash = defHashOf("allocation_config", low), lowLast = first.at(-1)!;
  const vLow = promoteScope(foldVersions(first).current(), "allocation_config", { kind: "allocation_config", configHash: lowHash }, { proposalId: "p-low", effectiveDate: FORWARD[1]! });
  writeFileSync(manualSegmentPath(segs, FORWARD[0]!, 1), encodeSegment([
    { type: "DefinitionStored", payload: { defHash: lowHash, kind: "allocation_config", body: low } }, { type: "VersionRegistered", payload: vLow },
  ], lowLast.hash, lowLast.seq + 1).text);
  // An allocation_config_patch to shareCap 0.25 (within the bound in force, 0.25) past G0 and G1: in G2. A test-written
  // manual segment stands in for the runner's verdicts (revise-ruler does not run verify).
  const { records } = readSegments(segs);
  const p = buildProposal({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { shareCap: 0.25 } }, hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] } },
    { source: "LLM", submittedOn: FORWARD[0]!, version: foldVersions(records).current(), defs: foldDefinitions(records, r1), ruler: r1, stats: r1.stats });
  assert.equal(p.channel, "WITH_REPLAY");
  const gv = (gate: "G0" | "G1", prediction: Prediction | null): LedgerEvent => ({
    type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date: FORWARD[0]!, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null, prediction },
  });
  const last = records.at(-1)!;
  writeFileSync(manualSegmentPath(segs, FORWARD[0]!, 2), encodeSegment([
    { type: "ProposalSubmitted", payload: { proposal: p } }, gv("G0", null), gv("G1", { mean: [-1, 1], signalsPerDay: [0, 10], fillRate: [0, 1] }),
  ], last.hash, last.seq + 1).text);
  // A signed new r1 with playbookWeightCap 7.35% (bound 0.245): the config in force (0.24) meets it, the proposal's 0.25 does not,
  // and neither does the calibrated 0.25, which refuses first (see the note above the previous test).
  const r1w = { ...structuredClone(r1), stats: { ...structuredClone(r1.stats), screens: { ...r1.stats.screens, playbookWeightCap: 0.0735 } } } as RulerV1;
  writeRulers(rulers, r1w, true);
  const listing = () => ({ segs: readdirSync(segs).sort(), archives: readdirSync(join(ns, "rulers")).sort(), ns: readdirSync(ns).sort() });
  const before = listing();
  const refused = cli("revise-ruler", "--by", "tester");
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /allocation shareCap 0\.25 must not exceed playbookWeightCap ÷ grossExposureCap \(0\.245\)/);
  assert.equal(readSegments(segs).records.filter((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === p.proposalId).length, 1);
  assert.deepEqual(listing(), before, "nothing is written on refusal");
  // Control: a new r1 that keeps w at 7.5% (slippage changed) is revised with the same proposal in flight.
  writeRulers(rulers, r1b, true);
  const ok = cli("revise-ruler", "--by", "tester");
  assert.equal(ok.status, 0, ok.stderr);
});

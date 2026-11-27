// Design §8.7: a signed ruler revision recomputes the forward history as revision records. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, manualSegmentPath, readSegments, segmentPath } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, Proposal, RulerRevised } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID } from "#replay/arms.ts";
import { INCUMBENT_ARM_ID } from "#evolution/allocation-layer.ts";
import { countedDays } from "#evolution/challenger-arms.ts";
import { addendumHash, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { activationProposal, buildProposal } from "#evolution/proposals.ts";
import {
  CaliberError, RULER_REVISION, RulerArchiveError, RulerDriftError, RulerRevisionError, archiveRulerChain, assertSingleCaliber, calibrated, chainKey, chainOf,
  loadArchivedChain, rulerArchivePath, rulerInForce,
} from "#evolution/revision.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { StepDayError, devLedgerHead, genesisEvents, stepDay, weeklyReportText } from "#evolution/step-day.ts";
import { replayDevLedger } from "#evolution/dev-revision.ts";
import { devReplayPriors } from "#evolution/allocation-layer.ts";
import { MONITOR_HISTORICAL_TRIGGER, runMonitors } from "#evolution/monitor-wiring.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { runReplay } from "#replay/driver.ts";
import { registrySources } from "#replay/playbook-source.ts";
import { cashArm, literalArm } from "#replay/arms.ts";
import { toRegistrations } from "#playbooks/registry.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type { ProposerInput } from "#evolution/proposer.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { foldVersions } from "#evolution/versions.ts";
import { BATCH, FORWARD, GENESIS, appendTo, makePorts, revisedConfig, storeUpTo } from "./runner-fixture.ts";

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const CONFIG = testEvolutionConfig();

/** Higher slippage: every filled return changes. */
const NEW = revisedConfig(CONFIG, { slippageBps: { base: 80, conservative: 120, extreme: 200 } });

const tmp = mkdtempSync(join(tmpdir(), "revision-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let dirs = 0;

const genesis = (): LedgerEvent[] => genesisEvents({
  registry: reg, lock, config: CONFIG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
  datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
});

function write(path: string, events: readonly LedgerEvent[], after: readonly LedgerRecord[]): LedgerRecord[] {
  const last = after[after.length - 1];
  const w = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  const out = events.map((e) => w.append(e));
  w.commit();
  return out;
}

const revisedEvent = (date: IsoDate, effectiveFrom: IsoDate, from = CONFIG, to = NEW): RulerRevised => ({
  date, from: chainOf(from), to: chainOf(to), signatureRef: rulerArchivePath(chainOf(to)), effectiveFrom, by: "tester", devLedgerHead: "none",
});

const K = 12; // days FORWARD[0..K-1] under CONFIG, then the revision, effective FORWARD[K]

/** Genesis, K days under CONFIG, optionally the RulerRevised (manual segment), then `after` days under `afterConfig`. */
function ledger(o: { revise: boolean; after: number; afterConfig?: EvolutionConfig }): { dir: string; records: LedgerRecord[]; revisionSeq: number } {
  const dir = join(tmp, `l-${dirs++}`);
  mkdirSync(dir, { recursive: true });
  const records = write(segmentPath(dir, GENESIS), genesis(), []);
  for (const D of FORWARD.slice(0, K)) records.push(...write(segmentPath(dir, D), stepDay(records, D, CONFIG, makePorts(CONFIG, D)), records));
  if (o.revise) records.push(...write(manualSegmentPath(dir, FORWARD[K - 1]!, 1), [{ type: "RulerRevised", payload: revisedEvent(FORWARD[K - 1]!, FORWARD[K]!) }], records));
  const revisionSeq = records.at(-1)!.seq;
  const cfg = o.afterConfig ?? NEW;
  for (const D of FORWARD.slice(K, K + o.after)) records.push(...write(segmentPath(dir, D), stepDay(records, D, cfg, makePorts(cfg, D)), records));
  return { dir, records, revisionSeq };
}

const archive = (chain: ReturnType<typeof chainOf>): EvolutionConfig | null => (chainKey(chain) === chainKey(chainOf(CONFIG)) ? CONFIG : null);
const ports = (d: IsoDate, _r: readonly LedgerRecord[], c: EvolutionConfig) => makePorts(c, d);

const revised = ledger({ revise: true, after: 5 });
const segmentOf = (records: readonly LedgerRecord[], date: IsoDate): LedgerRecord[] => {
  const at = records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === date);
  const end = records.findIndex((r, i) => i > at && r.type === "SegmentStarted");
  return records.slice(at, end < 0 ? undefined : end);
};

test("§8.7: a revision that raises slippage leaves old settlements untouched and stores new ones under the new ruler", () => {
  // The history before the revision is byte for byte the one written without it.
  const plain = ledger({ revise: false, after: 0 });
  assert.deepEqual(revised.records.slice(0, plain.records.length), plain.records);
  assert.deepEqual(readSegments(revised.dir).records, revised.records);
  const old = revised.records.filter((r) => r.seq <= revised.revisionSeq);
  assert.ok(old.filter((r) => r.type === "OutcomeSettled").every((r) => r.type === "OutcomeSettled" && r.payload.rulerHash === CONFIG.rulerHash));

  const day = segmentOf(revised.records, FORWARD[K]!);
  const notices = day.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION);
  assert.equal(notices.length, 1);
  const oldOutcomes = new Map(old.flatMap((r) => (r.type === "OutcomeSettled" ? [[r.payload.signalId, r.payload] as const] : [])));
  // The revision records sit between the notice and the day's own label (step 1c, before the day's facts).
  const revision = day.slice(day.indexOf(notices[0]!) + 1, day.findIndex((x) => x.type === "MarketStateLabeled"));
  const revOutcomes = revision.flatMap((r) => (r.type === "OutcomeSettled" ? [r.payload] : []));
  assert.ok(revOutcomes.every((o) => oldOutcomes.has(o.signalId)));
  assert.equal(revOutcomes.length, oldOutcomes.size, "every settled signal is settled again");
  assert.ok(revOutcomes.every((o) => o.rulerHash === NEW.rulerHash));
  const filled = revOutcomes.filter((o) => o.status === "FILLED");
  assert.ok(filled.length > 0);
  assert.ok(filled.every((o) => o.r! < oldOutcomes.get(o.signalId)!.r!), "higher slippage lowers every filled return");
  // Every playbook and reference-pool day scored before is scored again, after the notice and before the day's own facts.
  const oldDays = old.filter((r) => r.type === "PlaybookDayScored").length;
  assert.equal(JSON.parse((notices[0]!.payload as { text: string }).text).playbookDays, oldDays);
  const oldRef = old.filter((r) => r.type === "ArmDayScored" && r.payload.armId === REFERENCE_ARM_ID).length;
  assert.equal(JSON.parse((notices[0]!.payload as { text: string }).text).referenceDays, oldRef);
});

test("§8.7: downstream series read only the revision; mixing calibers is refused", () => {
  const all = revised.records;
  const view = calibrated(all, NEW.rulerHash);
  assertSingleCaliber(view, NEW.rulerHash);
  assert.throws(() => assertSingleCaliber(all, NEW.rulerHash), CaliberError);
  // No arm has two rows for a decision day in the view, and every arm day of the old history is there, rescored.
  for (const arm of [CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID, INCUMBENT_ARM_ID]) {
    const days = view.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === arm ? [r.payload.decisionDate] : []));
    assert.equal(new Set(days).size, days.length, `${arm}: one row per decision day`);
    const before = all.filter((r) => r.seq <= revised.revisionSeq).flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === arm ? [r.payload.decisionDate] : []));
    for (const d of before) assert.ok(days.includes(d), `${arm} ${d} rescored`);
  }
  // The revised history equals a ledger run under the new ruler from the start (signals do not depend on slippage).
  const fresh: LedgerRecord[] = [];
  appendTo(fresh, genesisEvents({
    registry: reg, lock, config: NEW, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }));
  for (const D of FORWARD.slice(0, K + 5)) appendTo(fresh, stepDay(fresh, D, NEW, makePorts(NEW, D)));
  const key = (r: LedgerRecord): string | null => (r.type === "OutcomeSettled" ? `o|${r.payload.signalId}`
    : r.type === "PlaybookDayScored" ? `p|${r.payload.playbookHash}|${r.payload.decisionDate}` : null);
  const byKey = (rs: readonly LedgerRecord[]) => new Map(rs.flatMap((r) => { const k = key(r); return k === null ? [] : [[k, canonicalJson(r.payload)] as const]; }));
  assert.deepEqual(byKey(view), byKey(fresh));
  // The genesis-ruler series is still on the ledger, readable under its own caliber only.
  const oldView = calibrated(all.filter((r) => r.seq < revised.revisionSeq), CONFIG.rulerHash);
  assertSingleCaliber(oldView, CONFIG.rulerHash);
  assert.ok(oldView.some((r) => r.type === "OutcomeSettled"));
});

test("§8.7: verify accepts a revision with its RulerRevised and reports RULER_DRIFT without one", () => {
  assert.deepEqual(verifyEvolution(revised.dir, NEW, ports, undefined, archive), { ok: true, firstMismatch: null, reason: null });
  // Without the archive of the old chain, the history cannot be recomputed.
  assert.deepEqual(verifyEvolution(revised.dir, NEW, ports), { ok: false, firstMismatch: FORWARD[0], reason: "RULER_DRIFT" });
  assert.deepEqual(verifyEvolution(revised.dir, NEW, ports, undefined, () => null), { ok: false, firstMismatch: FORWARD[0], reason: "RULER_ARCHIVE" });
  // A ledger written under the old ruler, checked against the new signed one with no RulerRevised: RULER_DRIFT, not LOGIC.
  const plain = ledger({ revise: false, after: 0 });
  assert.deepEqual(verifyEvolution(plain.dir, NEW, ports, undefined, archive), { ok: false, firstMismatch: FORWARD[0], reason: "RULER_DRIFT" });
  assert.deepEqual(verifyEvolution(plain.dir, CONFIG, ports), { ok: true, firstMismatch: null, reason: null });
  // A day cannot run the new ruler without the RulerRevised.
  assert.throws(() => stepDay(plain.records, FORWARD[K]!, NEW, makePorts(NEW, FORWARD[K]!)), RulerDriftError);
  // An addendum-only change without a RulerRevised stays ADDENDUM_DRIFT.
  const add4 = { ...CONFIG.addendum4, duplicateWindowDays: CONFIG.addendum4.duplicateWindowDays + 1 };
  const e4 = { ...CONFIG, addendum4: add4, addendum4Hash: addendumHash(add4) };
  assert.equal(verifyEvolution(plain.dir, e4, ports).reason, "ADDENDUM_DRIFT");
  // After the RulerRevised the old ruler is refused (the revision must be honoured).
  assert.throws(() => stepDay(revised.records.filter((r) => r.seq <= revised.revisionSeq), FORWARD[K]!, CONFIG, makePorts(CONFIG, FORWARD[K]!)), RulerDriftError);
});

test("§8.7: the revision is written once and recomputes deterministically", () => {
  const before = revised.records.filter((r) => r.seq <= revised.revisionSeq);
  const D = FORWARD[K]!;
  assert.deepEqual(stepDay(before, D, NEW, makePorts(NEW, D)), stepDay(before, D, NEW, makePorts(NEW, D)));
  assert.equal(revised.records.filter((r) => r.type === "Notice" && r.payload.code === RULER_REVISION).length, 1);
  assert.equal(revised.records.filter((r) => r.type === "RulerRevised").length, 1);
  // The day after carries no revision records: it runs under the chain its predecessor started.
  const next = segmentOf(revised.records, FORWARD[K + 1]!);
  assert.ok(!next.some((r) => r.type === "Notice" && r.payload.code === RULER_REVISION));
  const settledNext = next.filter((r) => r.type === "OutcomeSettled").length;
  assert.ok(settledNext < segmentOf(revised.records, D).filter((r) => r.type === "OutcomeSettled").length);
});

/** Records through FORWARD[K-1] with an activation proposal that passed G1 (a sealed read) on FORWARD[4], so it is in G2. */
function inFlightG2(build: (records: readonly LedgerRecord[], D: IsoDate) => Proposal = (records, D) => activationProposal({
  scope: "playbook:R05-D-a", version: foldVersions(records).current(), submittedOn: D, source: "ACTIVATION_SCAN",
  basis: { ledgerRefs: [], tags: [], passages: [] }, stats: CONFIG.ruler.stats,
})): { records: LedgerRecord[]; proposalId: string } {
  const records: LedgerRecord[] = [];
  appendTo(records, genesis());
  let proposalId = "";
  for (const [k, D] of FORWARD.slice(0, K).entries()) {
    appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D)));
    if (k !== 4) continue;
    const p = build(records, D);
    proposalId = p.proposalId;
    const verdict = (gate: "G0" | "G1"): LedgerEvent => ({
      type: "GateVerdict",
      payload: {
        proposalId, gate, date: D, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: gate === "G1" ? 1 : null,
        prediction: gate === "G1" ? { mean: [-1, 1], signalsPerDay: [0, 100], fillRate: [0, 1] } : null,
      },
    });
    appendTo(records, [
      { type: "ProposalSubmitted", payload: { proposal: p } }, verdict("G0"),
      { type: "HiddenReplayGranted", payload: { grantId: `g-${proposalId}`, proposalId, playbookHashes: [], roles: ["SEALED"], date: D } },
      { type: "SealedAccessed", payload: { proposalId, scope: p.scope, roles: ["SEALED"], ranges: [["2026-01-05", "2026-03-02"]], date: D } },
      verdict("G1"),
    ]);
  }
  return { records, proposalId };
}

test("§8.7: an in-flight G2 challenger continues on recomputed evidence, with no mixed days and no sealed re-read", () => {
  const { records, proposalId } = inFlightG2();
  const f = () => foldInFlight(records).find((x) => x.proposal.proposalId === proposalId)!;
  assert.equal(f().phase, "G2");
  const ruleVersion = stateRulesVersion(STATE_RULES_V1);
  const beforeDays = countedDays(f(), calibrated(records, CONFIG.rulerHash), f().registeredOn, ruleVersion);
  assert.ok(beforeDays.length > 0);
  const scoresOf = (rs: readonly LedgerRecord[], hash: string) => new Map(rs.flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.playbookHash === hash ? [[r.payload.decisionDate, r.payload.score] as const] : [])));
  const hash = (f().proposal.newDef as { playbookHash: string }).playbookHash;
  const oldScores = scoresOf(calibrated(records, CONFIG.rulerHash), hash);

  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(FORWARD[K - 1]!, FORWARD[K]!) }]);
  const D = FORWARD[K]!;
  // The replay port throws if called: nothing hidden is read again (NO_REPLAY in makePorts).
  const events = stepDay(records, D, NEW, makePorts(NEW, D));
  assert.ok(!events.some((e) => (e.type === "SealedAccessed" || e.type === "HiddenReplayGranted") && e.payload.proposalId === proposalId));
  assert.ok(!events.some((e) => e.type === "GateVerdict" && e.payload.proposalId === proposalId && e.payload.gate === "G1"), "the G1 verdict already issued stays");
  const recomputed = events.flatMap((e) => (e.type === "EvidenceRecomputed" ? [e.payload] : []));
  assert.equal(recomputed.length, 1);
  assert.equal(recomputed[0]!.proposalId, proposalId);
  assert.equal(recomputed[0]!.reason, "RULER_REVISION");
  appendTo(records, events);
  assert.equal(records.filter((r) => r.type === "SealedAccessed" && r.payload.proposalId === proposalId).length, 1);

  // The pair now counts the same decision days, every one recomputed under the new ruler.
  const view = calibrated(records, NEW.rulerHash);
  assertSingleCaliber(view, NEW.rulerHash);
  const afterDays = countedDays(f(), view, f().registeredOn, ruleVersion);
  for (const d of beforeDays) assert.ok(afterDays.includes(d), `${d} still counted`);
  assert.equal(recomputed[0]!.days, afterDays.length);
  const newScores = scoresOf(view, hash);
  assert.ok([...oldScores].some(([d, s]) => newScores.get(d) !== s), "some paired day changed under the new slippage");
  // It continues: still in G2 (judged today on the revision), and the next day adds no second recomputation.
  assert.ok(f().phase === "G2" || f().phase === "OBSERVATION" || f().phase === "DONE");
  assert.equal(f().phase, "G2");
  const next = stepDay(records, FORWARD[K + 1]!, NEW, makePorts(NEW, FORWARD[K + 1]!));
  assert.ok(!next.some((e) => e.type === "EvidenceRecomputed" || e.type === "SealedAccessed"));
  appendTo(records, next);
  assertSingleCaliber(calibrated(records, NEW.rulerHash), NEW.rulerHash);
});

test("§8.7: an addendum-only revision writes its notice and recomputes no settlement", () => {
  const records: LedgerRecord[] = [];
  appendTo(records, genesis());
  for (const D of FORWARD.slice(0, 3)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D)));
  const add4 = { ...CONFIG.addendum4, duplicateWindowDays: CONFIG.addendum4.duplicateWindowDays + 1 };
  const add5 = { ...CONFIG.addendum5!, parentAddendumHash: addendumHash(add4) };
  const e4 = { ...CONFIG, addendum4: add4, addendum4Hash: addendumHash(add4), addendum5: add5, addendum5Hash: addendumHash(add5) };
  assert.throws(() => stepDay(records, FORWARD[3]!, e4, makePorts(e4, FORWARD[3]!)), RulerDriftError);
  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(FORWARD[2]!, FORWARD[3]!, CONFIG, e4) }]);
  const events = stepDay(records, FORWARD[3]!, e4, makePorts(e4, FORWARD[3]!));
  const notice = events.find((e) => e.type === "Notice" && e.payload.code === RULER_REVISION);
  assert.ok(notice !== undefined);
  assert.equal(JSON.parse((notice.payload as { text: string }).text).outcomes, 0);
  assert.ok(!events.some((e) => e.type === "EvidenceRecomputed"));
});

test("§8.7: a revision back to an earlier ruler never mixes its first records with its revision", () => {
  const records = [...revised.records];
  const back = FORWARD[K + 4]!, D = FORWARD[K + 5]!;
  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(back, D, NEW, CONFIG) }]);
  const events = stepDay(records, D, CONFIG, makePorts(CONFIG, D));
  appendTo(records, events);
  const view = calibrated(records, CONFIG.rulerHash);
  assertSingleCaliber(view, CONFIG.rulerHash);
  for (const arm of [CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID, INCUMBENT_ARM_ID]) {
    const days = view.flatMap((r) => (r.type === "ArmDayScored" && r.payload.armId === arm ? [r.payload.decisionDate] : []));
    assert.equal(new Set(days).size, days.length, `${arm}: one row per decision day`);
  }
  const outcomes = view.filter((r) => r.type === "OutcomeSettled");
  assert.equal(new Set(outcomes.map((r) => (r.payload as { signalId: string }).signalId)).size, outcomes.length);
  // Settling under the first ruler again reproduces its first settlements.
  const first = new Map(revised.records.filter((r) => r.seq < revised.revisionSeq).flatMap((r) => (r.type === "OutcomeSettled" ? [[r.payload.signalId, canonicalJson(r.payload)] as const] : [])));
  for (const r of outcomes) if (r.type === "OutcomeSettled" && first.has(r.payload.signalId)) assert.equal(canonicalJson(r.payload), first.get(r.payload.signalId));
});

// ---- fix round 1 ----

const genesisWith = (devHead: string): LedgerEvent[] => genesisEvents({
  registry: reg, lock, config: CONFIG, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
  datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: devHead,
});

/** A development replay ledger over visible (FORWARD_PUBLIC) days of the fixture, under `config`'s r1. */
function devLedgerUnder(): LedgerRecord[] {
  const store = storeUpTo(FORWARD[FORWARD.length - 1]!);
  const cash = cashArm(), literal = literalArm(reg);
  const path = join(tmp, `dev-${dirs++}.jsonl`);
  runReplay({
    store, ruler: CONFIG.ruler, sources: registrySources(reg), start: "2027-02-08", end: "2027-02-12", profile: "base", env: "replay",
    stateLabeler: createStateLabeler(store), arms: [cash.spec, literal.spec], armRegistrations: [cash.registration, literal.registration],
    registrations: toRegistrations(reg), referenceArm: true, ledgerPath: path,
  });
  return readSegmentsFile(path);
}
const readSegmentsFile = (path: string): LedgerRecord[] => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LedgerRecord);

test("fix I1: after a revision the development ledger is the DEV replay under the new r1, pinned by the RulerRevised", () => {
  const devOld = devLedgerUnder();
  const filledOld = new Map(devOld.flatMap((r) => (r.type === "OutcomeSettled" && r.payload.status === "FILLED" ? [[r.payload.signalId, r.payload.r!] as const] : [])));
  assert.ok(filledOld.size > 0, "the DEV replay fills some signals");
  const devNew = replayDevLedger({ old: devOld, store: storeUpTo(FORWARD[FORWARD.length - 1]!), ruler: NEW.ruler, registry: reg, lock, ledgerPath: join(tmp, `dev-${dirs++}.jsonl`) });
  const outNew = devNew.flatMap((r) => (r.type === "OutcomeSettled" ? [r.payload] : []));
  assert.ok(outNew.length > 0 && outNew.every((o) => o.rulerHash === NEW.rulerHash));
  for (const o of outNew) if (o.status === "FILLED" && filledOld.has(o.signalId)) assert.ok(o.r! < filledOld.get(o.signalId)!);
  const rs = (l: readonly LedgerRecord[]) => { const { runId: _r, rulerHash: _h, ...rest } = (l[0]!.payload as Record<string, unknown>); return rest; };
  assert.deepEqual(rs(devNew), rs(devOld), "same range, profile, env and sources");
  assert.notDeepEqual(devReplayPriors(devNew), devReplayPriors(devOld));

  // A forward ledger that pinned devOld at genesis.
  const records: LedgerRecord[] = [];
  appendTo(records, genesisWith(devLedgerHead(devOld)));
  for (const D of FORWARD.slice(0, 4)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D, { devLedger: devOld })));
  const D = FORWARD[4]!;
  const revisedRecords = [...records];
  appendTo(revisedRecords, [{ type: "RulerRevised", payload: { ...revisedEvent(FORWARD[3]!, D), devLedgerHead: devLedgerHead(devNew) } }]);
  // Priors, the scans and λ read ports.devLedger: the day refuses any DEV ledger but the revised one.
  assert.throws(() => stepDay(revisedRecords, D, NEW, makePorts(NEW, D, { devLedger: devOld })), StepDayError);
  const events = stepDay(revisedRecords, D, NEW, makePorts(NEW, D, { devLedger: devNew }));
  appendTo(revisedRecords, events);
  assert.doesNotThrow(() => stepDay(revisedRecords, FORWARD[5]!, NEW, makePorts(NEW, FORWARD[5]!, { devLedger: devNew })));
  // A revision that pins the old DEV ledger (not replayed) is refused: the DEV caliber must be the day's.
  const forged = [...records];
  appendTo(forged, [{ type: "RulerRevised", payload: { ...revisedEvent(FORWARD[3]!, D), devLedgerHead: devLedgerHead(devOld) } }]);
  assert.throws(() => stepDay(forged, D, NEW, makePorts(NEW, D, { devLedger: devOld })), CaliberError);
});

// Monitors on a revision's effective day (fix I2), over a synthetic series.
test("fix I2: a trigger the revision reveals on an old decision day is a Notice only; a fresh trigger acts", () => {
  const STATS = CONFIG.ruler.stats;
  const cal: IsoDate[] = FORWARD.concat(["2027-03-02", "2027-03-03", "2027-03-04", "2027-03-05", "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11", "2027-03-12", "2027-03-15", "2027-03-16", "2027-03-17", "2027-03-18", "2027-03-19", "2027-03-22", "2027-03-23", "2027-03-24", "2027-03-25", "2027-03-26", "2027-03-29"]);
  const recs: LedgerRecord[] = [];
  const add = (e: LedgerEvent): void => { validateEvent(e); recs.push({ ...e, seq: recs.length, prevHash: "p", hash: `h${recs.length}` } as LedgerRecord); };
  add({ type: "VersionRegistered", payload: genesisVersion({
    scopes: { allocation_config: { kind: "allocation_config", configHash: "c0" }, agent: { kind: "agent", configHash: null }, "playbook:A": { kind: "playbook", playbookId: "A", playbookHash: "h-A", status: "active" } },
    rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: cal[0]!,
  }) });
  const arm = (k: number): void => add({ type: "ArmDayScored", payload: { armId: INCUMBENT_ARM_ID, decisionDate: cal[k]!, profile: "base", state: "UNKNOWN", status: "SCORED", score: -0.01, components: [] } });
  const run = (k: number, historical?: ReadonlySet<IsoDate>): LedgerEvent[] => {
    const out = runMonitors({
      records: recs, versions: foldVersions(recs), stats: STATS, date: cal[k]!, nextTradingDay: (d) => cal[cal.indexOf(d) + 1]!,
      prevTradingDay: (d) => cal[cal.indexOf(d) - 1] ?? null, port: SHADOW_EXECUTION, decisionDayIndex: (d) => cal.indexOf(d),
      ...(historical === undefined ? {} : { historical }),
    });
    for (const e of out) add(e);
    return out;
  };
  const n = STATS.monitor.minDays + 2;
  // The effective day: n losing days rescored at once, all decision days scored before the revision.
  for (let k = 1; k <= n; k++) arm(k);
  const day = run(n, new Set(cal.slice(1, n + 1)));
  const check = day.find((e) => e.type === "MonitorChecked" && e.payload.monitor === "INCUMBENT_VS_CASH")!;
  assert.notEqual((check.payload as { status: string }).status, "TRIGGERED");
  assert.ok(!day.some((e) => e.type === "VersionRegistered"), "no automatic action on a historical trigger");
  const notes = day.flatMap((e) => (e.type === "Notice" && e.payload.code === MONITOR_HISTORICAL_TRIGGER ? [JSON.parse(e.payload.text) as { monitor: string; day: string }] : []));
  assert.ok(notes.length > 0 && notes.every((x) => x.monitor === "INCUMBENT_VS_CASH" && x.day < cal[n + 1]!));
  // Days first scored after the revision: the warm window is kept, and a fresh trigger acts.
  let acted = false;
  for (let k = n + 1; k <= n + STATS.monitor.minDays + 1 && !acted; k++) {
    arm(k);
    const out = run(k);
    acted = out.some((e) => e.type === "MonitorChecked" && e.payload.monitor === "INCUMBENT_VS_CASH" && e.payload.status === "TRIGGERED")
      && out.some((e) => e.type === "VersionRegistered");
    assert.ok(!out.some((e) => e.type === "Notice" && e.payload.code === MONITOR_HISTORICAL_TRIGGER));
  }
  assert.ok(acted, "a trigger on a day first scored after the revision acts");
});

test("fix I3 / M4: a pending revision is superseded (the last one wins) and a segment cannot skip it", () => {
  const records = ledger({ revise: false, after: 0 }).records;
  const at = FORWARD[K - 1]!, D = FORWARD[K]!;
  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(at, D) }]);
  // M4: a pending revision effective later than the next segment is refused, never dropped.
  const later = [...records.slice(0, -1)];
  appendTo(later, [{ type: "RulerRevised", payload: revisedEvent(at, FORWARD[K + 1]!) }]);
  assert.throws(() => stepDay(later, D, CONFIG, makePorts(CONFIG, D)), RulerRevisionError);
  // Withdrawn before it takes effect: the chain in force again.
  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(at, D, CONFIG, CONFIG) }]);
  assert.throws(() => stepDay(records, D, NEW, makePorts(NEW, D)), RulerDriftError);
  const events = stepDay(records, D, CONFIG, makePorts(CONFIG, D));
  const notice = events.find((e) => e.type === "Notice" && e.payload.code === RULER_REVISION);
  assert.equal(JSON.parse((notice!.payload as { text: string }).text).outcomes, 0);
  appendTo(records, events);
  // The superseded change opened no epoch: the original settlements are still the view.
  const view = calibrated(records, CONFIG.rulerHash);
  assert.equal(view.filter((r) => r.type === "OutcomeSettled").length, records.filter((r) => r.type === "OutcomeSettled").length);
  assertSingleCaliber(view, CONFIG.rulerHash);
});

test("fix M1: r1-e5 X, then unsigned, then another Y needs a RulerRevised", () => {
  const records: LedgerRecord[] = [];
  appendTo(records, genesis());
  const unsigned = { ...CONFIG, addendum5: null, addendum5Hash: null };
  for (const D of FORWARD.slice(0, 2)) appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D)));
  appendTo(records, stepDay(records, FORWARD[2]!, unsigned, makePorts(unsigned, FORWARD[2]!)));
  const y5 = { ...CONFIG.addendum5!, archive: { minCleanSealedWeeks: 9, minReviewedSignals: 40 } };
  const y = { ...CONFIG, addendum5: y5, addendum5Hash: addendumHash(y5) };
  assert.throws(() => stepDay(records, FORWARD[3]!, y, makePorts(y, FORWARD[3]!)), RulerDriftError);
  assert.doesNotThrow(() => stepDay(records, FORWARD[3]!, CONFIG, makePorts(CONFIG, FORWARD[3]!)));
});

test("fix M3: verify refuses a RulerRevised whose from is not the chain in force", () => {
  const dir = join(tmp, `l-${dirs++}`);
  mkdirSync(dir, { recursive: true });
  const records = write(segmentPath(dir, GENESIS), genesis(), []);
  for (const D of FORWARD.slice(0, 2)) records.push(...write(segmentPath(dir, D), stepDay(records, D, CONFIG, makePorts(CONFIG, D)), records));
  write(manualSegmentPath(dir, FORWARD[1]!, 1), [{ type: "RulerRevised", payload: revisedEvent(FORWARD[1]!, FORWARD[2]!, NEW, CONFIG) }], records);
  assert.deepEqual(verifyEvolution(dir, CONFIG, ports, undefined, archive), { ok: false, firstMismatch: FORWARD[1], reason: "CHAIN" });
});

test("fix M2: a corrupt archive of the signed chain is rebuilt on request and the bad file is kept", () => {
  const ns = join(tmp, `ns-${dirs++}`);
  const { rel } = archiveRulerChain(ns, CONFIG, join(tmp, "no-rulers"));
  const path = join(ns, rel);
  writeFileSync(path, readFileSync(path, "utf8").replace(`"base":30`, `"base":31`));
  assert.throws(() => archiveRulerChain(ns, CONFIG, join(tmp, "no-rulers")), RulerArchiveError);
  const r = archiveRulerChain(ns, CONFIG, join(tmp, "no-rulers"), { repair: true });
  assert.equal(r.repaired, `${rel}.corrupt-1`);
  assert.ok(existsSync(join(ns, r.repaired!)));
  assert.notEqual(loadArchivedChain(ns, chainOf(CONFIG)), null);
});

// ---- fix I4: readers across a revision ----

test("fix I4: weekly reports on both sides of the revision recompute from one caliber each", () => {
  const recs = revised.records;
  const reports = recs.flatMap((r, i) => (r.type === "WeeklyReportWritten" ? [{ i, r: r.payload }] : []));
  const before = reports.filter((x) => recs[x.i]!.seq < revised.revisionSeq), after = reports.filter((x) => recs[x.i]!.seq > revised.revisionSeq);
  assert.ok(before.length > 0 && after.length > 0, "a report on each side");
  for (const { i, r } of reports) {
    const upto = recs.slice(0, i);
    const date = upto.findLast((x) => x.type === "SegmentStarted")!.payload as { date: IsoDate; rulerHash: string };
    const cfg = date.rulerHash === NEW.rulerHash ? NEW : CONFIG;
    // weeklyReportText calibrates the raw records itself (as `report --week` passes them).
    const text = weeklyReportText(upto, date.date, cfg, makePorts(cfg, date.date));
    assert.equal(text, weeklyReportText(calibrated(upto, cfg.rulerHash), date.date, cfg, makePorts(cfg, date.date)));
    assert.equal(sha256Hex(text), r.sha256);
  }
});

test("fix I4: the proposer input after a revision is the one a ledger under the new r1 from the start gives", () => {
  const D = FORWARD[K + 1]!; // the weekly day after the effective day: the proposer runs
  const captured = (records: readonly LedgerRecord[]): ProposerInput => {
    let input: ProposerInput | null = null;
    stepDay(records, D, NEW, makePorts(NEW, D, { proposer: { presetHash: "p".repeat(64), requestedModel: "deepseek-flash", port: { lookup: (_h, i) => { input = i; return null; } } } }));
    assert.ok(input !== null, "the proposer was asked");
    return input;
  };
  const before = revised.records.filter((r) => r.seq <= segmentOf(revised.records, FORWARD[K]!).at(-1)!.seq);
  assertSingleCaliber(calibrated(before, NEW.rulerHash), NEW.rulerHash);
  const fresh: LedgerRecord[] = [];
  appendTo(fresh, genesisEvents({
    registry: reg, lock, config: NEW, effectiveDate: GENESIS, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(storeUpTo(GENESIS), GENESIS).datasetHash, devLedgerHead: "none",
  }));
  for (const d of FORWARD.slice(0, K + 1)) appendTo(fresh, stepDay(fresh, d, NEW, makePorts(NEW, d)));
  const got = captured(before), want = captured(fresh);
  assert.ok(got.view.playbooks.some((p) => Object.values(p.byState).some((s) => (s?.filled ?? 0) > 0 && s?.meanR !== null)), "the view holds filled outcomes");
  assert.deepEqual(got.view.playbooks.map((p) => p.byState), want.view.playbooks.map((p) => p.byState));
  assert.deepEqual(got.view.lossClusters, want.view.lossClusters);
  assert.deepEqual(got.archive, want.archive);
});

test("fix I4: an in-flight local change continues on recomputed evidence with no mixed days", () => {
  const { records, proposalId } = inFlightG2((rs, D) => buildProposal({
    scope: "playbook:R05-D-a", operator: "param_patch", diff: { params: { minBoards: 2 } },
    hypothesis: { text: "h", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  }, { source: "LLM", submittedOn: D, version: foldVersions(rs).current(), defs: foldDefinitions(rs, CONFIG.ruler), ruler: CONFIG.ruler, stats: CONFIG.ruler.stats }));
  const f = () => foldInFlight(records).find((x) => x.proposal.proposalId === proposalId)!;
  assert.equal(f().phase, "G2");
  const ruleVersion = stateRulesVersion(STATE_RULES_V1);
  const beforeDays = countedDays(f(), calibrated(records, CONFIG.rulerHash), f().registeredOn, ruleVersion);
  appendTo(records, [{ type: "RulerRevised", payload: revisedEvent(FORWARD[K - 1]!, FORWARD[K]!) }]);
  const events = stepDay(records, FORWARD[K]!, NEW, makePorts(NEW, FORWARD[K]!));
  const rec = events.flatMap((e) => (e.type === "EvidenceRecomputed" && e.payload.proposalId === proposalId ? [e.payload] : []));
  assert.equal(rec.length, 1);
  assert.equal(rec[0]!.reason, "RULER_REVISION");
  assert.ok(!events.some((e) => e.type === "SealedAccessed" || e.type === "HiddenReplayGranted"));
  appendTo(records, events);
  const view = calibrated(records, NEW.rulerHash);
  assertSingleCaliber(view, NEW.rulerHash);
  const after = countedDays(f(), view, f().registeredOn, ruleVersion);
  assert.deepEqual(after.filter((d) => beforeDays.includes(d)), beforeDays);
  assert.equal(rec[0]!.days, after.length);
  appendTo(records, stepDay(records, FORWARD[K + 1]!, NEW, makePorts(NEW, FORWARD[K + 1]!)));
  assert.equal(f().phase, "G2");
  assertSingleCaliber(calibrated(records, NEW.rulerHash), NEW.rulerHash);
});

test("fix N2: r1-e5 X signed, then unsigned, then an r1 revision; a new r1-e5 Y is then a first signing; verify passes", () => {
  const dir = join(tmp, `l-${dirs++}`);
  mkdirSync(dir, { recursive: true });
  const unsigned: EvolutionConfig = { ...CONFIG, addendum5: null, addendum5Hash: null };
  const records = write(segmentPath(dir, GENESIS), genesis(), []);
  const runDay = (D: IsoDate, c: EvolutionConfig): void => { records.push(...write(segmentPath(dir, D), stepDay(records, D, c, makePorts(c, D)), records)); };
  for (const D of FORWARD.slice(0, 2)) runDay(D, CONFIG);
  for (const D of FORWARD.slice(2, 4)) runDay(D, unsigned);
  const newU = revisedConfig(unsigned, { slippageBps: { base: 80, conservative: 120, extreme: 200 } });
  const from = rulerInForce(records).chain!;
  assert.equal(from.addendum5Hash, CONFIG.addendum5Hash, "the last signed r1-e5 is in force");
  records.push(...write(manualSegmentPath(dir, FORWARD[3]!, 1), [{ type: "RulerRevised", payload: {
    date: FORWARD[3]!, from, to: chainOf(newU), signatureRef: rulerArchivePath(chainOf(newU)), effectiveFrom: FORWARD[4]!, by: "tester", devLedgerHead: "none",
  } }], records));
  runDay(FORWARD[4]!, newU);
  // The revision set r1-e5 in force to its `to` (none): signing Y now is a first signing, no revision needed.
  assert.equal(rulerInForce(records).chain!.addendum5Hash, null);
  const y5 = { ...CONFIG.addendum5!, parentAddendumHash: newU.addendum4Hash, archive: { minCleanSealedWeeks: 9, minReviewedSignals: 40 } };
  const newY: EvolutionConfig = { ...newU, addendum5: y5, addendum5Hash: addendumHash(y5) };
  runDay(FORWARD[5]!, newY);
  runDay(FORWARD[6]!, newY);
  const arch = (c: ReturnType<typeof chainOf>): EvolutionConfig | null => (c.rulerHash === CONFIG.rulerHash && c.addendum5Hash === CONFIG.addendum5Hash ? CONFIG : null);
  assert.deepEqual(verifyEvolution(dir, newY, ports, undefined, arch), { ok: true, firstMismatch: null, reason: null });
});

// Design §8.7: a signed ruler revision recomputes the forward history as revision records. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, manualSegmentPath, readSegments, segmentPath } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, RulerRevised } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID } from "#replay/arms.ts";
import { INCUMBENT_ARM_ID } from "#evolution/allocation-layer.ts";
import { countedDays } from "#evolution/challenger-arms.ts";
import { addendumHash, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { activationProposal } from "#evolution/proposals.ts";
import {
  CaliberError, RULER_REVISION, RulerDriftError, assertSingleCaliber, calibrated, chainKey, chainOf, rulerArchivePath,
} from "#evolution/revision.ts";
import { pinStore } from "#evolution/runner-ports.ts";
import { genesisEvents, stepDay } from "#evolution/step-day.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { foldVersions } from "#evolution/versions.ts";
import { BATCH, FORWARD, GENESIS, appendTo, makePorts, storeUpTo } from "./runner-fixture.ts";

const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "t", GENESIS);
const CONFIG = testEvolutionConfig();

/** `base` with a changed r1 and its addenda chain re-bound to it (what the user signs). */
function revisedConfig(base: EvolutionConfig, patch: Partial<RulerV1>): EvolutionConfig {
  const ruler = { ...structuredClone(base.ruler), ...patch } as RulerV1;
  const rulerHash = rulerV1Hash(ruler);
  const addendum = { ...base.addendum, parentRulerHash: rulerHash };
  const addendum4 = { ...base.addendum4, parentAddendumHash: addendumHash(addendum) };
  const addendum5 = base.addendum5 === null ? null : { ...base.addendum5, parentAddendumHash: addendumHash(addendum4) };
  return {
    ...base, ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4),
    addendum5, addendum5Hash: addendum5 === null ? null : addendumHash(addendum5),
  };
}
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
  date, from: chainOf(from), to: chainOf(to), signatureRef: rulerArchivePath(chainOf(to)), effectiveFrom, by: "tester",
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
function inFlightG2(): { records: LedgerRecord[]; proposalId: string } {
  const records: LedgerRecord[] = [];
  appendTo(records, genesis());
  let proposalId = "";
  for (const [k, D] of FORWARD.slice(0, K).entries()) {
    appendTo(records, stepDay(records, D, CONFIG, makePorts(CONFIG, D)));
    if (k !== 4) continue;
    const p = activationProposal({
      scope: "playbook:R05-D-a", version: foldVersions(records).current(), submittedOn: D, source: "ACTIVATION_SCAN",
      basis: { ledgerRefs: [], tags: [], passages: [] }, stats: CONFIG.ruler.stats,
    });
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

// E4 completion condition (plan Task 13): the synthetic drill of the full slow loop, run through stepDay and
// verifyEvolution with a scripted proposer. All data is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson } from "#data/hash.ts";
import { VISIBLE_ROLES } from "#data/split.ts";
import type { LedgerRecord } from "#ledger/types.ts";
import { challengerArmId } from "#evolution/challenger-arms.ts";
import { datesIn } from "#evolution/views.ts";
import { SEED_E4, drillConfig, drillE4Result, drillWorld, runDrillE4, runDrillE4Records, variantDef } from "../sim/drill-e4.ts";

// 种子写在 drill-e4.ts 中；不过时不改阈值或种子，把结果与功效表报告给用户。
test("E4 drill: the better variant is promoted, the worse rejected, and a global observation defers others", () => {
  const r = runDrillE4(SEED_E4);
  assert.ok(r.promoted.includes("better"));
  assert.ok(r.rejected.includes("worse"));
  assert.ok(r.deferred.length >= 1);
  assert.equal(r.verifyOk, true);      // 全程可由账本审计
  assert.equal(r.llmCalls, 0);         // 演练用脚本化端口
});

const drill = runDrillE4Records(SEED_E4);
const { records } = drill;
const proposalOf = new Map(records.flatMap((r) => (r.type === "ProposalSubmitted" ? [[r.payload.proposal.proposalId, r.payload.proposal] as const] : [])));
const idOf = (name: string): string => [...drill.names].find(([, n]) => n === name)![0];

test("the drill is deterministic: two runs write the same chain and read the same result", () => {
  const again = runDrillE4Records(SEED_E4);
  assert.deepEqual(again.records.map((r) => r.hash), records.map((r) => r.hash));
  assert.deepEqual(drillE4Result(again.records, again.verifyOk, again.names), drillE4Result(records, drill.verifyOk, drill.names));
});

test("the drill runs the whole slow loop: scans, the scripted proposer, both G1 kinds, promotion, observation and the hold", () => {
  const sources = new Set([...proposalOf.values()].map((p) => p.source));
  // REVIVAL_SCAN is not expected here: whether this seed produces one is timing coverage, not a brief assertion. Under the
  // 2026-11-28 tail-screen revision base's activation passes G1 and occupies its scope over the revival days, so the
  // seed's only revival draft (day 66) no longer appears; over the 20-seed sweep a revival proposal appears on 9/20 seeds
  // before the revision and 6/20 after (docs/calibration/drill-sweeps.md). The revival wiring is covered
  // deterministically through stepDay in slow-loop.test.ts (a replaced definition and a retired playbook).
  for (const s of ["LLM", "ACTIVATION_SCAN", "SUBTRACTION_SCAN"]) assert.ok(sources.has(s as never), s);
  const verdicts = records.flatMap((r) => (r.type === "GateVerdict" ? [r.payload] : []));
  const of = (name: string) => verdicts.filter((v) => v.proposalId === idOf(name));
  // The global proposal: G1 on arm evidence, G2 promotion, then its observation, during which another promotion waits.
  assert.ok(of("allocation").some((v) => v.gate === "G1" && v.outcome === "PASS"));
  assert.ok(records.some((r) => r.type === "Promotion" && r.payload.proposalId === idOf("allocation")));
  assert.ok(of("allocation").some((v) => v.gate === "OBSERVATION"));
  const deferred = verdicts.filter((v) => v.outcome === "DEFERRED");
  assert.ok(deferred.length > 0 && deferred.every((v) => v.reasons.includes("GLOBAL_OBSERVATION")));
  // Every scripted run is on the ledger as a scripted LLM run (no tokens, no cost).
  const runs = records.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.equal(runs.length, drill.inputs.length);
  assert.ok(runs.every((x) => x.harnessVersion === "scripted" && x.costCny === 0 && x.usage.inputTokens === 0));
});

test("order on the ledger: ProposalSubmitted before any verdict; HiddenReplayGranted, SealedAccessed, then the G1 verdict", () => {
  const seenAt = new Map<string, number>();
  records.forEach((r, i) => { if (r.type === "ProposalSubmitted") seenAt.set(r.payload.proposal.proposalId, i); });
  let g1 = 0;
  records.forEach((r, i) => {
    if (r.type !== "GateVerdict") return;
    assert.ok((seenAt.get(r.payload.proposalId) ?? Infinity) < i, `${r.payload.proposalId} judged before it was submitted`);
    const p = proposalOf.get(r.payload.proposalId)!;
    if (r.payload.gate !== "G1" || p.operator === "playbook_activate" || r.payload.trialIndex === null) return;
    g1 += 1;
    const sealed = records[i - 1]!, grant = records[i - 2]!;
    assert.ok(sealed.type === "SealedAccessed" && sealed.payload.proposalId === p.proposalId);
    assert.ok(grant.type === "HiddenReplayGranted" && grant.payload.proposalId === p.proposalId);
    assert.ok(grant.payload.roles.every((x) => !VISIBLE_ROLES.has(x)));
  });
  assert.ok(g1 >= 5, "local and global G1 verdicts were checked");
});

test("a challenger never reaches the live allocation, the monitors or the budget instruction", () => {
  const alloc = proposalOf.get(idOf("allocation"))!;
  const promo = records.find((r) => r.type === "Promotion" && r.payload.proposalId === alloc.proposalId);
  assert.ok(promo?.type === "Promotion" && alloc.newDef.kind === "allocation_config");
  const armC = challengerArmId(alloc.proposalId);
  assert.ok(records.some((r) => r.type === "ArmDayScored" && r.payload.armId === armC), "the challenger arm was scored");
  for (const r of records) {
    // The live table uses the proposed config only from the promotion's effective date.
    if (r.type === "AllocationFrozen" && r.payload.effectiveDate < promo.payload.effectiveDate) assert.notEqual(r.payload.configHash, alloc.newDef.configHash);
    if (r.type === "MonitorChecked") assert.ok(!JSON.stringify(r.payload).includes("arm:challenger:"));
  }
  // An unpromoted variant never enters a version, so never the live table or the budget instruction (both read only the
  // hashes of the version in force). Which variants go unpromoted depends on the seed and the calibration (worse always;
  // late since the 2026-12-04 calibration is promoted), so the set is read from the ledger, not fixed here.
  const promotedIds = new Set(records.flatMap((r) => (r.type === "Promotion" ? [r.payload.proposalId] : [])));
  const unpromoted = ["late", "worse"].filter((name) => !promotedIds.has(idOf(name)));
  assert.ok(unpromoted.includes("worse"), "the worse variant is never promoted");
  for (const name of unpromoted) {
    const p = proposalOf.get(idOf(name))!;
    assert.ok(p.newDef.kind === "playbook");
    const hash = p.newDef.playbookHash;
    assert.ok(!records.some((r) => r.type === "VersionRegistered" && Object.values(r.payload.scopes).some((s) => s.kind === "playbook" && s.playbookHash === hash)));
  }
});

test("hidden-role data never reaches the proposer's input", () => {
  assert.ok(drill.inputs.length >= 2);
  for (const input of drill.inputs) {
    for (const d of datesIn(canonicalJson(input))) assert.ok(VISIBLE_ROLES.has(drill.split.roleOf(d)), `${d} is a ${drill.split.roleOf(d)} day`);
  }
});

test("a variant's forward day scores are E2 pairedVariant's for its hash", () => {
  const config = drillConfig();
  const { variantScores } = drillWorld(SEED_E4, config);
  const hash = variantDef("base", config).playbookHash;
  const want = new Map(variantScores.get(hash)!.map((d) => [d.date, d]));
  const got = records.flatMap((r: LedgerRecord) => (r.type === "PlaybookDayScored" && r.payload.playbookHash === hash ? [r.payload] : []));
  assert.ok(got.length > 50);
  for (const d of got) {
    const w = want.get(d.decisionDate)!;
    assert.equal(d.status === "SCORED", w.complete);
    if (w.score !== null) assert.ok(Math.abs(d.score! - w.score) < 1e-12, d.decisionDate);
  }
});

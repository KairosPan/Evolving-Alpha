// E4 Task 5: G1 for local, global and ablation proposals. All data here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { g1Prediction, nonInferiority } from "#evaluation/decide.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { buildR1Candidate } from "#evaluation/ruler-v1.ts";
import { screenRelative } from "#evaluation/screens.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";
import { readLedger, validateEvent } from "#ledger/ledger.ts";
import type { HiddenReplayGranted, LedgerEvent, LedgerRecord, MarketState, Proposal, ProposalDraft } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { UnfrozenPlaybooksError } from "#replay/driver.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { activationProposal, buildProposal } from "#evolution/proposals.ts";
import {
  GrantError, SealedReuseError, assertHiddenGrant, grantFor, runG1, runG1Ablate, storeReplayEvidence,
} from "#evolution/replay-evidence.ts";
import type { G1Evidence } from "#evolution/replay-evidence.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const ds = (xs: readonly number[]): DailyScore[] => weekdays("2026-01-05", "2026-12-31").slice(0, xs.length).map((date, i) => ({ date, score: xs[i]!, complete: true }));
const rep = (v: number, n: number) => Array.from({ length: n }, () => v);
const X = [0.01, -0.02, 0.03, 0, 0.02, -0.01, 0.015, 0.005, -0.005, 0.01];

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;

// ---- A world: one playbook (active), the V1 state rules and the initial allocation config ----

const def = (exit: PlaybookDef["exit"] = { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }): PlaybookDef => ({
  id: "R05-D-x", family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR", "EXPANSION"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit, priority: { feature: "consecutive_boards" }, notes: "",
});

const CALENDAR = weekdays("2025-01-01", "2025-12-31");
const DATA_DAYS = CALENDAR.filter((d) => d <= "2025-07-31");
const A = "sh600010", B = "sh600011";
function path(code: string, every: number, offset: number): DailyBar[] {
  let pc = 1000;
  return DATA_DAYS.map((d, i) => {
    const up = i % every === offset;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : i % 2 === 0 ? Math.round(pc * 1.004) : Math.round(pc * 0.997);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.03) : pc, h: Math.max(pc, c) + 3, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}
const store = scenario([...path(A, 5, 1), ...path(B, 7, 3)], { securities: [sec(A), sec(B)], days: CALENDAR });
const base: Ruler = {
  ...RULER_R0_DRAFT, maxHoldDays: 3,
  split: { ...RULER_R0_DRAFT.split, historyStart: "2025-01-01", historyEnd: "2025-06-30", embargoTradingDays: 3 },
};
const ruler = buildR1Candidate({
  base, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(base.split) }, calibrationReport: "synthetic",
});
const split = buildSplit(CALENDAR, ruler.split);
const VAL = CALENDAR.filter((d) => split.roleOf(d) === "VAL");
const valDecision = VAL.slice(0, VAL.length - ruler.maxHoldDays).map((t) => store.nextTradingDay(t)!);

const old = compilePlaybook(def(), ruler);
const SCOPE = `playbook:${old.playbookId}`;
const allocHash = defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL);
const rulesV1 = stateRulesVersion(STATE_RULES_V1);
const stored: LedgerRecord[] = [
  rec({ type: "DefinitionStored", payload: { defHash: old.playbookHash, kind: "playbook", body: def() } }),
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf("state_rules", STATE_RULES_V1), kind: "state_rules", body: STATE_RULES_V1 } }),
  rec({ type: "DefinitionStored", payload: { defHash: allocHash, kind: "allocation_config", body: ALLOCATION_CONFIG_INITIAL } }),
];
const defs = foldDefinitions(stored, ruler);
const version = genesisVersion({
  scopes: {
    [SCOPE]: { kind: "playbook", playbookId: old.playbookId, playbookHash: old.playbookHash, status: "active" },
    state_rules: { kind: "state_rules", ruleVersion: rulesV1 },
    allocation_config: { kind: "allocation_config", configHash: allocHash },
    agent: { kind: "agent", configHash: null },
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2025-01-01",
});
const basis = { ledgerRefs: [], tags: [], passages: [] };
const propose = (d: Omit<ProposalDraft, "hypothesis" | "basis">, submittedOn: IsoDate = "2025-11-03"): Proposal => buildProposal(
  { ...d, hypothesis: { text: "h", direction: d.operator === "ablate" ? "NONINFERIOR" : "UP", magnitude: null, states: [] }, basis },
  { source: "LLM", submittedOn, version, defs, ruler, stats: STATS_R1_INITIAL },
);

/** Labels by calendar index: every third day EXPANSION, the rest REPAIR. */
const baseLabeler: StateLabeler = {
  ruleVersion: rulesV1,
  label: (date) => ({ date, state: CALENDAR.indexOf(date) % 3 === 0 ? "EXPANSION" : "REPAIR", candidate: "HOLD", ruleVersion: rulesV1 }),
};
const LOCK: PlaybookLock = {
  schema: "playbook-lock/1", batchId: "b", batchHash: "bh", featureLibrary: "f", stateRulesVersion: rulesV1,
  playbooks: [{ playbookId: old.playbookId, playbookHash: old.playbookHash }], confirmedBy: "tester", confirmedOn: "2025-01-01",
};
const tmp = () => mkdtempSync(join(tmpdir(), "g1-general-"));
const port = (workDir: string, labelerFor?: (rules: StateRules) => StateLabeler) =>
  storeReplayEvidence({ store, ruler, lock: LOCK, workDir, labeler: baseLabeler, forwardSealedMinDays: 5, ...(labelerFor ? { labelerFor } : {}) });
const granted = (g: HiddenReplayGranted, more: LedgerRecord[] = []): LedgerRecord[] => [...more, rec({ type: "HiddenReplayGranted", payload: g })];

// ---- Grants ----

test("grantFor authorises the hidden G1 roles only; a grant naming a visible role is refused", () => {
  const p = propose({ scope: SCOPE, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 2 } } });
  const g = grantFor(p, ["b", "a", "b"], "2025-11-04");
  assert.deepEqual(g, { grantId: `${p.proposalId}|2025-11-04`, proposalId: p.proposalId, playbookHashes: ["a", "b"], roles: ["VAL", "SEALED", "FORWARD_SEALED"], date: "2025-11-04" });
  validateEvent({ type: "HiddenReplayGranted", payload: g });
  for (const roles of [["DEV"], ["VAL", "FORWARD_PUBLIC"], [], ["VAL", "VAL"]] as const) {
    assert.throws(() => assertHiddenGrant({ ...g, roles: [...roles] }), GrantError);
  }
  assert.doesNotThrow(() => assertHiddenGrant({ ...g, roles: ["SEALED", "EMBARGO"] }));
});

// ---- Decisions on hand-made evidence ----

const evidence = (p: Proposal, input: G1Input): G1Evidence => ({
  input, sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [["2026-01-05", "2026-03-02"]], date: "2026-03-03" },
  ledgers: [], heads: {},
});
const counts = { days: 20, signals: 30, filled: 27, unfillable: 3 };

test("local: a new definition beating the old one by the E2 good series every day passes G1", () => {
  const p = propose({ scope: SCOPE, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 2 } } });
  // The new definition scores a flat 0.01; the old one scores 0.01 − d with d = X+X shifted by 0.005 (E2's good series).
  const d = [...X, ...X].map((x) => x + 0.005);
  const pair: Pair = { challenger: ds(rep(0.01, 20)), incumbent: ds(d.map((x) => 0.01 - x)) };
  const screens = screenRelative({
    violations: 0, challenger: rep(0.01, 20), incumbent: d.map((x) => 0.01 - x),
    challengerExposure: { filled: 27, unfillable: 3, exitBlocked: 0 }, incumbentExposure: { filled: 27, unfillable: 3, exitBlocked: 0 },
  }, STATS_R1_INITIAL.screens);
  assert.equal(screens.pass, true);
  const v = runG1(p, evidence(p, { val: pair, valConservative: pair, sealed: [pair], trialIndex: 1, neighborMeans: [0.001], byState: [], screens, valCounts: counts }),
    STATS_R1_INITIAL, "2026-03-03");
  assert.deepEqual([v.outcome, v.reasons], ["PASS", []]);
});

test("ablate (decision 4): equal days are NONINFERIOR and pass; −0.001 a day for 30 days is vetoed NOT_NONINFERIOR", () => {
  const p = propose({ scope: SCOPE, operator: "ablate", diff: { target: { kind: "playbook" } } });
  assert.equal(p.newDef.kind === "playbook" && p.newDef.status, "retired");
  const inc = ds([...X, ...X, ...X]);
  const same: Pair = { challenger: inc, incumbent: inc };
  const input = (val: Pair, sealed: Pair[] = [same]): G1Input => ({
    val, valConservative: val, sealed, trialIndex: 2, neighborMeans: [], byState: [], screens: { pass: true }, valCounts: counts,
  });

  assert.equal(nonInferiority(inc, inc, STATS_R1_INITIAL.nonInferiority).verdict, "NONINFERIOR");
  const pass = runG1Ablate(p, evidence(p, input(same)), STATS_R1_INITIAL, "2026-03-03");
  assert.deepEqual([pass.gate, pass.outcome, pass.reasons, pass.trialIndex], ["G1", "PASS", [], 2]);
  assert.equal(pass.alphaUsed, STATS_R1_INITIAL.nonInferiority.alpha / 2);
  assert.deepEqual(pass.prediction, g1Prediction(input(same), STATS_R1_INITIAL.g1));
  validateEvent({ type: "GateVerdict", payload: pass });

  const worse: Pair = { challenger: inc.map((d) => ({ ...d, score: d.score! - 0.001 })), incumbent: inc };
  assert.equal(nonInferiority(worse.incumbent, worse.challenger, STATS_R1_INITIAL.nonInferiority).verdict, "NOT_SHOWN");
  const veto = runG1Ablate(p, evidence(p, input(worse)), STATS_R1_INITIAL, "2026-03-03");
  assert.deepEqual([veto.outcome, veto.reasons, veto.prediction], ["VETO", ["NOT_NONINFERIOR"], null]);

  // The sealed check: z ≤ −stateHarmZ is harm; no sealed pair at all is SEALED_MISSING.
  const harm: Pair = { challenger: inc.map((d, k) => ({ ...d, score: d.score! - 0.01 - (k % 2) * 0.002 })), incumbent: inc };
  assert.deepEqual(runG1Ablate(p, evidence(p, input(same, [harm])), STATS_R1_INITIAL, "2026-03-03").reasons, ["SEALED_HARM"]);
  assert.deepEqual(runG1Ablate(p, evidence(p, input(same, [])), STATS_R1_INITIAL, "2026-03-03").reasons, ["SEALED_MISSING"]);
  // The margin comes from the passed StatsConfig: a margin above 0.001 lets the same series through.
  const loose = { ...STATS_R1_INITIAL, nonInferiority: { ...STATS_R1_INITIAL.nonInferiority, margin: 0.002 } };
  assert.equal(runG1Ablate(p, evidence(p, input(worse)), loose, "2026-03-03").outcome, "PASS");
});

// ---- Local evidence on the synthetic store ----

test("local evidence replays the old and the new definition over VAL and SEALED under the grant, new against old", () => {
  const p = propose({ scope: SCOPE, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 2 } } });
  assert.ok(p.newDef.kind === "playbook");
  const neu = compilePlaybook(def({ maxHoldDays: 2, stopLossPct: null, takeProfitPct: null }), ruler);
  assert.equal(neu.playbookHash, p.newDef.playbookHash);
  const g = grantFor(p, [old.playbookHash, neu.playbookHash], "2025-11-04"), records = granted(g);
  const workDir = tmp();
  const ev = port(workDir).localEvidence(p, old, neu, records, 2, g);

  assert.deepEqual(ev.ledgers.map((l) => basename(l)).sort(), [
    "sealed-base-new.jsonl", "sealed-base-old.jsonl", "val-base-new.jsonl", "val-base-old.jsonl", "val-conservative-new.jsonl", "val-conservative-old.jsonl",
  ]);
  // The grant is what authorised the replay: the new hash is not in the lock.
  const started = readLedger(ev.ledgers.find((l) => basename(l) === "val-base-new.jsonl")!)[0]!;
  assert.ok(started.type === "RunStarted" && started.payload.sources[0]!.playbookHash === neu.playbookHash);
  assert.ok(!LOCK.playbooks.some((x) => x.playbookHash === neu.playbookHash));

  // The incumbent series is exactly the old definition's activation series (E3, against cash).
  const shadow = genesisVersion({
    scopes: { ...version.scopes, [SCOPE]: { kind: "playbook", playbookId: old.playbookId, playbookHash: old.playbookHash, status: "shadow" } },
    rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2025-01-01",
  });
  const act = port(tmp()).activationEvidence(activationProposal({
    scope: SCOPE, version: shadow, submittedOn: "2025-11-03", source: "ACTIVATION_SCAN", basis, stats: STATS_R1_INITIAL,
  }), old, [], 1);
  assert.deepEqual(ev.input.val.incumbent, act.input.val.challenger);
  assert.deepEqual(ev.input.val.incumbent.map((d) => d.date), valDecision);
  assert.deepEqual(ev.input.val.challenger.map((d) => d.date), valDecision);
  assert.ok(ev.input.val.challenger.some((d, k) => d.score !== ev.input.val.incumbent[k]!.score), "a longer hold changes some days");
  assert.equal(ev.input.valConservative.incumbent.length, valDecision.length);
  assert.equal(ev.input.sealed.length, 1);
  assert.deepEqual(ev.sealedAccess.roles, ["SEALED"]);
  assert.equal(ev.input.trialIndex, 2);
  // Per-state pairs split the validation days by the signal day's label; neighbours are those of the new definition.
  assert.deepEqual(ev.input.byState.map((s) => s.state), ["EXPANSION", "REPAIR"]);
  assert.equal(ev.input.byState.reduce((n, s) => n + s.challenger.length, 0), valDecision.length);
  assert.equal(ev.input.neighborMeans.length, 2);
  // Screens are relative (new against old), not absolute.
  const usable = (xs: readonly DailyScore[]) => xs.flatMap((d) => (d.complete && d.score !== null ? [d.score] : []));
  const exposureOf = (file: string) => {
    const recs = readLedger(ev.ledgers.find((l) => basename(l) === file)!);
    const outcomes = new Map(recs.flatMap((r) => (r.type === "OutcomeSettled" ? [[r.payload.signalId, r.payload] as const] : [])));
    const picked = recs.flatMap((r) => (r.type === "PlaybookDayScored" ? r.payload.selected : [])).map((id) => outcomes.get(id));
    const filled = picked.filter((o) => o?.status === "FILLED");
    return { signals: picked.length, e: { filled: filled.length, unfillable: picked.filter((o) => o?.status === "UNFILLABLE").length, exitBlocked: filled.filter((o) => o!.blockedDays > 0).length } };
  };
  const ce = exposureOf("val-base-new.jsonl"), ie = exposureOf("val-base-old.jsonl");
  assert.deepEqual(ev.input.screens, screenRelative({
    violations: 0, challenger: usable(ev.input.val.challenger), incumbent: usable(ev.input.val.incumbent), challengerExposure: ce.e, incumbentExposure: ie.e,
  }, ruler.stats.screens));
  assert.deepEqual(ev.input.valCounts, { days: valDecision.length, signals: ce.signals, filled: ce.e.filled, unfillable: ce.e.unfillable });
  assert.ok(ce.signals > 0);

  // Archived with heads; a retry returns the archive without opening the store.
  const again = storeReplayEvidence({ ruler, lock: LOCK, workDir, forwardSealedMinDays: 5, load: () => { throw new Error("replayed"); } })
    .localEvidence(p, old, neu, records, 2, g);
  assert.deepEqual(again, ev);
  // A second sealed read is refused.
  const read = [...records, rec({ type: "SealedAccessed", payload: ev.sealedAccess })];
  assert.throws(() => port(tmp()).localEvidence(p, old, neu, read, 2, g), SealedReuseError);
});

test("local evidence refuses a grant that misses a hash, is not on the ledger or is another proposal's — before writing anything", () => {
  const p = propose({ scope: SCOPE, operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 2 } } });
  const neu = compilePlaybook(def({ maxHoldDays: 2, stopLossPct: null, takeProfitPct: null }), ruler);
  const short = grantFor(p, [old.playbookHash], "2025-11-04");
  const w1 = tmp();
  assert.throws(() => port(w1).localEvidence(p, old, neu, granted(short), 1, short), UnfrozenPlaybooksError);
  assert.deepEqual(readdirSync(w1), []);
  const g = grantFor(p, [old.playbookHash, neu.playbookHash], "2025-11-04");
  const w2 = tmp();
  assert.throws(() => port(w2).localEvidence(p, old, neu, [], 1, g), GrantError);
  const other = { ...g, proposalId: "p-other" };
  assert.throws(() => port(w2).localEvidence(p, old, neu, granted(other), 1, other), GrantError);
  const visible = { ...g, roles: ["DEV" as const] };
  assert.throws(() => port(w2).localEvidence(p, old, neu, granted(visible), 1, visible), GrantError);
  assert.deepEqual(readdirSync(w2), []);
});

test("a retirement (or ablate of a playbook) scores the new side 0 on the old definition's days", () => {
  const p = propose({ scope: SCOPE, operator: "ablate", diff: { target: { kind: "playbook" } } });
  const g = grantFor(p, [old.playbookHash], "2025-11-04");
  const ev = port(tmp()).localEvidence(p, old, old, granted(g), 1, g);
  assert.deepEqual(ev.ledgers.map((l) => basename(l)).sort(), ["sealed-base-old.jsonl", "val-base-old.jsonl", "val-conservative-old.jsonl"]);
  assert.deepEqual(ev.input.val.challenger, ev.input.val.incumbent.map((d) => ({ date: d.date, score: 0, complete: true })));
  assert.deepEqual(ev.input.neighborMeans, []);
  assert.equal(ev.input.valCounts.signals, 0);
  // Screens: relative, with zero challenger exposure and no violations, against the old definition's selected signals.
  const recs = readLedger(ev.ledgers.find((l) => basename(l) === "val-base-old.jsonl")!);
  const outcomes = new Map(recs.flatMap((r) => (r.type === "OutcomeSettled" ? [[r.payload.signalId, r.payload] as const] : [])));
  const picked = recs.flatMap((r) => (r.type === "PlaybookDayScored" ? r.payload.selected : [])).map((id) => outcomes.get(id));
  const filled = picked.filter((o) => o?.status === "FILLED");
  const usable = (xs: readonly DailyScore[]) => xs.flatMap((d) => (d.complete && d.score !== null ? [d.score] : []));
  assert.deepEqual(ev.input.screens, screenRelative({
    violations: 0, challenger: usable(ev.input.val.challenger), incumbent: usable(ev.input.val.incumbent),
    challengerExposure: { filled: 0, unfillable: 0, exitBlocked: 0 },
    incumbentExposure: { filled: filled.length, unfillable: picked.filter((o) => o?.status === "UNFILLABLE").length, exitBlocked: filled.filter((o) => o!.blockedDays > 0).length },
  }, ruler.stats.screens));
});

// ---- Global evidence (decision 3) ----

const statePatch = () => propose({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { confirmDays: 3 } } });

test("state_rule_patch: relabelling half the REPAIR days as RETREAT, where the applied table has no share, zeroes the challenger arm there", () => {
  const p = statePatch();
  assert.ok(p.newDef.kind === "state_rules");
  const newVersion = p.newDef.ruleVersion;
  const relabelled = (t: IsoDate): boolean => baseLabeler.label(t).state === "REPAIR" && CALENDAR.indexOf(t) % 2 === 0;
  const newLabeler: StateLabeler = {
    ruleVersion: newVersion,
    label: (date) => ({ ...baseLabeler.label(date), state: relabelled(date) ? "RETREAT" : baseLabeler.label(date).state, ruleVersion: newVersion }),
  };
  const labelerFor = (rules: StateRules) => (stateRulesVersion(rules) === newVersion ? newLabeler : baseLabeler);
  const shares: Partial<Record<MarketState, number>> = { REPAIR: 0.5, EXPANSION: 0.4, RETREAT: 0 };
  const table = { on: { [old.playbookId]: { REPAIR: true, EXPANSION: true, RETREAT: false } }, shares: { [old.playbookId]: shares } };
  const frozen = rec({
    type: "AllocationFrozen",
    payload: { effectiveDate: "2025-11-03", versionId: version.versionId, mode: "ADAPTIVE", adaptive: table, static: table, applied: table, configHash: allocHash, basis: { segment: "2025-10-31", head: "h" } },
  });
  const g = grantFor(p, [old.playbookHash], "2025-11-04");
  const ev = port(tmp(), labelerFor).globalEvidence(p, version, defs, granted(g, [frozen]), 1, g);

  // Hand computation from the playbook's own validation day scores.
  const pbDays = new Map(readLedger(ev.ledgers.find((l) => basename(l) === "val-base.jsonl")!)
    .flatMap((r) => (r.type === "PlaybookDayScored" ? [[r.payload.decisionDate, r.payload] as const] : [])));
  assert.deepEqual(ev.input.val.incumbent.map((d) => d.date), valDecision);
  assert.deepEqual(ev.input.val.challenger.map((d) => d.date), valDecision);
  let moved = 0, sum = 0;
  ev.input.val.incumbent.forEach((inc, k) => {
    const ch = ev.input.val.challenger[k]!, t = store.prevTradingDay(inc.date)!, day = pbDays.get(inc.date)!;
    const oldState = baseLabeler.label(t).state;
    assert.equal(inc.score, day.score === null ? null : shares[oldState]! * day.score);
    if (relabelled(t)) {
      moved++;
      assert.equal(ch.score, 0);
      const diff = ch.score! - inc.score!;
      if (day.score !== 0) assert.equal(Math.sign(diff), -Math.sign(day.score!)); // challenger 0 against 0.5·score
      sum += diff;
    } else assert.deepEqual(ch, inc);
  });
  const repair = valDecision.filter((D) => baseLabeler.label(store.prevTradingDay(D)!).state === "REPAIR").length;
  assert.ok(moved > 0 && Math.abs(moved - repair / 2) <= 1, `about half the REPAIR days move (${moved} of ${repair})`);
  const usable = (xs: readonly DailyScore[]) => xs.flatMap((d) => (d.complete && d.score !== null ? [d.score] : []));
  const total = (xs: readonly DailyScore[]) => usable(xs).reduce((s, x) => s + x, 0);
  assert.ok(Math.abs(total(ev.input.val.challenger) - total(ev.input.val.incumbent) - sum) < 1e-12);
  assert.equal(ev.input.sealed.length, 1);
  assert.deepEqual(ev.input.neighborMeans, []);
  assert.equal(ev.sealedAccess.scope, "state_rules");
});

test("allocation_config_patch: tables are replayed from an empty table with the old and with the new config", () => {
  const p = propose({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.02, offThreshold: 0.01 } } });
  assert.ok(p.newDef.kind === "allocation_config");
  const g = grantFor(p, [old.playbookHash], "2025-11-04");
  const ev = port(tmp(), () => baseLabeler).globalEvidence(p, version, defs, granted(g), 1, g);
  assert.deepEqual(ev.input.val.incumbent.map((d) => d.date), valDecision);
  assert.deepEqual(ev.input.val.challenger.map((d) => d.date), valDecision);
  // From an empty table the incumbent (onThreshold 0.6) is still in cash on the first day (p = 0.5 without results); the
  // near-zero thresholds open the playbook at once, so the arms part ways.
  assert.equal(ev.input.val.incumbent[0]!.score, 0);
  assert.ok(ev.input.val.challenger.some((d, k) => d.score !== ev.input.val.incumbent[k]!.score));
  // A second read is refused; an archived evidence is kept.
  const archive = readFileSync(join(ev.ledgers[0]!, "..", "evidence.json"), "utf8");
  assert.ok(archive.includes(p.proposalId));
  assert.throws(() => port(tmp()).globalEvidence(p, version, defs, [...granted(g), rec({ type: "SealedAccessed", payload: ev.sealedAccess })], 1, g), SealedReuseError);
});

test("ablate: the non-inferiority alpha is divided by the trial index, as G1's is (§11.5)", () => {
  const p = propose({ scope: SCOPE, operator: "ablate", diff: { target: { kind: "playbook" } } });
  // Upper bound ≈ 0.000457 at alpha 0.05 (below the 0.0005 margin) and ≈ 0.000544 at alpha 0.025 (above it).
  const days = (f: (k: number) => number) => ds(Array.from({ length: 30 }, (_, k) => f(k)));
  const inc = days((k) => X[k % 10]!), ch = days((k) => X[k % 10]! + (k % 2 === 0 ? 0.0034 : -0.0034));
  const pair: Pair = { challenger: ch, incumbent: inc }, same: Pair = { challenger: inc, incumbent: inc };
  const at = (trialIndex: number) => runG1Ablate(p, evidence(p, {
    val: pair, valConservative: pair, sealed: [same], trialIndex, neighborMeans: [], byState: [], screens: { pass: true }, valCounts: counts,
  }), STATS_R1_INITIAL, "2026-03-03");
  const t1 = at(1), t2 = at(2);
  assert.deepEqual([t1.outcome, t1.alphaUsed], ["PASS", 0.05]);
  assert.deepEqual([t2.outcome, t2.reasons, t2.alphaUsed], ["VETO", ["NOT_NONINFERIOR"], 0.025]);
  assert.ok(t1.stats.niUpper! < STATS_R1_INITIAL.nonInferiority.margin && t2.stats.niUpper! >= STATS_R1_INITIAL.nonInferiority.margin);
});

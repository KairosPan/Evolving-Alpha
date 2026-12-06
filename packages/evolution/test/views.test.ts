import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { VISIBLE_ROLES, buildSplit } from "#data/split.ts";
import type { DataRole } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import type {
  GateVerdict, LedgerEvent, LedgerRecord, MarketState, Outcome, Proposal, ScopeDef, ScopeStatus, Signal,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { e4AddendumInitial } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import {
  ViewLeakError, buildVisibleView, datesIn, lossClusters, sanitizeReason, stripForProposer, visibleNiche, visibleOutcomes,
} from "#evolution/views.ts";
import type { ArchiveHit, VisibleOutcome } from "#evolution/views.ts";

// All data here is synthetic.
const weekdays = (from: IsoDate, n: number): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
};
const HISTORY = weekdays("2025-01-01", 150);
const FWD = weekdays("2025-08-04", 60); // after historyEnd
const CAL = [...HISTORY, ...FWD];
const split = buildSplit(HISTORY, {
  historyStart: HISTORY[0]!, historyEnd: HISTORY[149]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 2, sealedWeekSalt: "s", sealedWeekShare: 0.5,
});
const days = (role: DataRole): IsoDate[] => CAL.filter((d) => split.roleOf(d) === role);
const DEV = days("DEV"), EMBARGO = days("EMBARGO"), VAL = days("VAL"), SEALED = days("SEALED");
const FPUB = days("FORWARD_PUBLIC"), FSEAL = days("FORWARD_SEALED");
const decisionDayIndex = (d: IsoDate): number => {
  const i = CAL.indexOf(d);
  if (i < 0) throw new Error(`not a decision day ${d}`);
  return i;
};
const TODAY = FPUB[FPUB.length - 1]!;

const def = (id: string, family: string, allowedStates: MarketState[], notes = ""): PlaybookDef => ({
  id, family, title: "t", sources: ["P0001"], dataTier: "D", allowedStates, params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes,
});
const pbScope = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const stored = (d: PlaybookDef): LedgerRecord => rec({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } });

function world(defsIn: { def: PlaybookDef; status: ScopeStatus }[]) {
  const version = genesisVersion({
    scopes: Object.fromEntries(defsIn.map(({ def: d, status }) => [`playbook:${d.id}`, pbScope(d, status)])),
    rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: DEV[0]!,
  });
  const defRecords = defsIn.map(({ def: d }) => stored(d));
  return { version, defRecords, defs: foldDefinitions(defRecords) };
}

function outcome(d: PlaybookDef, id: string, decision: IsoDate, touched: [IsoDate, IsoDate] | null, r: number | null, tags: string[],
  state: MarketState = "REPAIR", status: Outcome["status"] = "FILLED"): LedgerRecord[] {
  const s = {
    signalId: id, playbookId: d.id, playbookHash: defHashOf("playbook", d), code: "000001", signalDate: decision, decisionDate: decision, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: d.exit, state: { state, ruleVersion: "v" }, snapshotId: "x", env: "shadow",
  } as Signal;
  const o = { signalId: id, status, r, tags, touchedDates: touched } as unknown as Outcome;
  return [rec({ type: "SignalEmitted", payload: s }), rec({ type: "OutcomeSettled", payload: o })];
}

// ---- Review Focus 1 world ----
const P1 = def("p1", "R05", ["REPAIR", "EXPANSION"], `first seen ${DEV[3]}`); // a visible date in the definition text is allowed
const P2 = def("p2", "R06", ["REPAIR"]);
const P3 = def("p3", "R05", ["REPAIR"]);
const W = world([{ def: P1, status: "active" }, { def: P2, status: "active" }, { def: P3, status: "shadow" }]);

// Visible results: values chosen so no rendered number contains "777".
const visible: LedgerRecord[] = [
  ...[0.02, 0.01, -0.01, 0.03].flatMap((r, k) => outcome(P1, `p1-dev-${k}`, DEV[10 + k]!, [DEV[10 + k]!, DEV[11 + k]!], r, ["GOOD"])),
  ...[0.015, -0.005].flatMap((r, k) => outcome(P1, `p1-fp-${k}`, FPUB[k]!, [FPUB[k]!, FPUB[k]!], r, ["GOOD"], "EXPANSION")),
  ...[-0.04, -0.03, -0.05, -0.03, -0.04].flatMap((r, k) => outcome(P2, `p2-dev-${k}`, DEV[20 + k]!, [DEV[20 + k]!, DEV[20 + k]!], r, ["LOSS"])),
  ...outcome(P1, "p1-unfillable", DEV[30]!, null, null, ["NOFILL"], "REPAIR", "UNFILLABLE"),
];
// Hidden results: sentinel value and tag on every hidden role, plus a visible decision day whose settlement touched EMBARGO.
const hidden: LedgerRecord[] = [
  ...([[EMBARGO, "emb"], [VAL, "val"], [SEALED, "sea"], [FSEAL, "fse"]] as const).flatMap(([ds, tag]) =>
    [0, 1, 2, 3, 4, 5].map((k) => [k, ds[k % ds.length]!] as const).flatMap(([k, d]) => [
      ...outcome(P1, `${tag}-p1-${k}-${d}`, d, [d, d], 777, ["SENTINEL"], k % 2 === 0 ? "REPAIR" : "CHAOS"),
      ...outcome(P2, `${tag}-p2-${k}-${d}`, d, [d, d], -777, ["SENTINEL"]),
    ])),
  ...outcome(P1, `straddle-${DEV[DEV.length - 1]}`, DEV[DEV.length - 1]!, [DEV[DEV.length - 1]!, EMBARGO[0]!], 777, ["SENTINEL"]),
];

const proposal = (submittedOn: IsoDate, text: string): Proposal => ({
  proposalId: `prop-${submittedOn}`, scope: "playbook:p2", operator: "playbook_retire", diff: { status: "retired" },
  hypothesis: { text, direction: "UP", magnitude: null, states: ["REPAIR"] },
  basis: { ledgerRefs: ["p2-dev-0"], tags: ["LOSS"], passages: [] },
  preregistration: { minDays: 20, minDiffSignals: 10, maxDays: 60 }, source: "LLM", submittedOn, baseVersionId: W.version.versionId,
  newDef: { ...pbScope(P2, "retired") }, channel: "WITH_REPLAY",
});
const verdict = (p: Proposal, gate: GateVerdict["gate"], date: IsoDate, outcome: GateVerdict["outcome"], reasons: string[],
  stats: GateVerdict["stats"] = {}): LedgerRecord =>
  rec({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome, reasons, stats, alphaUsed: null, trialIndex: null, prediction: null } });
const vetoed = proposal(FSEAL[2]!, "retire p2 in repair");
const proposalRecords = [
  rec({ type: "ProposalSubmitted", payload: { proposal: vetoed } }),
  verdict(vetoed, "G0", FSEAL[2]!, "PASS", []),
  verdict(vetoed, "G1", FSEAL[3]!, "VETO", ["VAL_NOT_SIGNIFICANT", "SEALED_DIRECTION"], { valZ: 4.2, sealedMean: 777 }),
];

const input = (over: { records?: LedgerRecord[]; devLedger?: LedgerRecord[] } = {}) => ({
  records: over.records ?? [...W.defRecords, ...visible, ...hidden, ...proposalRecords],
  devLedger: over.devLedger ?? [],
  split, version: W.version, defs: W.defs, allocation: ALLOCATION_CONFIG_INITIAL, stats: STATS_R1_INITIAL, today: TODAY, decisionDayIndex,
  addendum4: e4AddendumInitial("h"),
});

test("Review Focus 1: no proposer view contains hidden-role data", () => {
  const view = buildVisibleView(input());
  const text = canonicalJson(view);
  assert.doesNotMatch(text, /777/);
  assert.doesNotMatch(text, /SENTINEL/);
  assert.doesNotMatch(text, /valZ/);
  const found = datesIn(text);
  assert.deepEqual(found, [DEV[3]]); // the definition note: the check is not vacuous
  for (const d of found) assert.ok(VISIBLE_ROLES.has(split.roleOf(d)), d);
  // The G1-vetoed proposal is listed, with codes but no statistics or dates.
  assert.equal(view.recentProposals.length, 1);
  assert.deepEqual(Object.keys(view.recentProposals[0]!).sort(),
    ["ageDecisionDays", "diff", "hypothesis", "operator", "outcome", "reached", "reasons", "scope", "source"]);
  assert.equal(view.recentProposals[0]!.reached, "G1");
  assert.equal(view.recentProposals[0]!.outcome, "VETO");
  assert.equal(view.recentProposals[0]!.ageDecisionDays, decisionDayIndex(TODAY) - decisionDayIndex(FSEAL[2]!));
});

test("hidden-role results change nothing in the view except through non-data events", () => {
  const withHidden = buildVisibleView(input());
  const withoutHidden = buildVisibleView(input({ records: [...W.defRecords, ...visible, ...proposalRecords] }));
  assert.deepEqual(withHidden, withoutHidden);
  const p1 = withHidden.playbooks.find((p) => p.playbookId === "p1")!;
  assert.deepEqual(p1.byState.REPAIR, { signals: 5, filled: 4, meanR: (0.02 + 0.01 - 0.01 + 0.03) / 4, topTags: ["GOOD", "NOFILL"] });
  assert.equal(p1.byState.CHAOS, undefined);
  assert.deepEqual(withHidden.lossClusters, [{ playbookId: "p2", state: "REPAIR", tag: "LOSS", count: 5, meanR: withHidden.lossClusters[0]!.meanR }]);
  assert.ok(Math.abs(withHidden.lossClusters[0]!.meanR - -0.038) < 1e-12);
  assert.equal(withHidden.asOfAge, 0);
  assert.equal(withHidden.playbooks.find((p) => p.playbookId === "p2")!.dormant, true); // negative visible evidence everywhere
  assert.equal(withHidden.playbooks.find((p) => p.playbookId === "p3")!.dormant, false); // shadow playbooks are never dormant
  assert.deepEqual(withHidden.playbooks.find((p) => p.playbookId === "p3")!.def, P3);
  assert.deepEqual(withHidden.trialBudget.map((t) => t.scope), ["playbook:p1", "playbook:p2", "playbook:p3"]);
  assert.deepEqual(withHidden.trialBudget.find((t) => t.scope === "playbook:p2"), { scope: "playbook:p2", used: 0, budget: STATS_R1_INITIAL.trials.quarterlyBudget });
});

test("dev-ledger results count as visible outcomes; their hidden-role rows do not", () => {
  const devOnly = buildVisibleView(input({ records: [...W.defRecords, ...proposalRecords], devLedger: [...visible, ...hidden] }));
  const both = buildVisibleView(input());
  assert.deepEqual(devOnly.playbooks, both.playbooks);
  assert.deepEqual(devOnly.lossClusters, both.lossClusters);
  assert.deepEqual(devOnly.niche, both.niche);
  const outs = visibleOutcomes(W.defRecords, [...visible, ...hidden], split);
  assert.deepEqual(visibleOutcomes([], [...visible, ...hidden], split), []); // no definition, no family: not a playbook result
  assert.equal(outs.length, 11);
  assert.ok(outs.every((o) => o.r !== 777 && o.r !== -777 && !o.tags.includes("SENTINEL")));
});

test("a leak trips the self-check", () => {
  const leaky = def("p1", "R05", ["REPAIR", "EXPANSION"], `note ${SEALED[1]}`);
  const L = world([{ def: leaky, status: "active" }]);
  assert.throws(() => buildVisibleView({ ...input({ records: L.defRecords }), version: L.version, defs: L.defs }), ViewLeakError);
  // A date that is not a trading day inside the history has no role: also refused.
  const odd = def("p1", "R05", ["REPAIR"], "note 2025-01-04");
  const O = world([{ def: odd, status: "active" }]);
  assert.throws(() => buildVisibleView({ ...input({ records: O.defRecords }), version: O.version, defs: O.defs }), ViewLeakError);
  // A hidden date reaching the archive hit through a hypothesis text is caught too.
  const p = proposal(FPUB[1]!, `like ${VAL[0]}`);
  const recs = [...W.defRecords, rec({ type: "ProposalSubmitted", payload: { proposal: p } }), verdict(p, "G0", FPUB[1]!, "VETO", ["CONTRACT"])];
  assert.throws(() => buildVisibleView(input({ records: recs })), ViewLeakError);
});

const vo = (r: number, tags = ["T"], state: MarketState = "REPAIR", playbookId = "a"): VisibleOutcome => ({ playbookId, family: "F", state, tags, r });

test("loss clusters need five outcomes with a mean of minus two percent or worse", () => {
  const cfg = e4AddendumInitial("h").proposer.lossCluster;
  const five = lossClusters(Array.from({ length: 5 }, () => vo(-0.03)), cfg);
  assert.equal(five.length, 1);
  assert.equal(five[0]!.playbookId, "a");
  assert.equal(five[0]!.state, "REPAIR");
  assert.equal(five[0]!.tag, "T");
  assert.equal(five[0]!.count, 5);
  assert.ok(Math.abs(five[0]!.meanR - -0.03) < 1e-12);
  assert.deepEqual(lossClusters(Array.from({ length: 4 }, () => vo(-0.03)), cfg), []);
  assert.deepEqual(lossClusters([-0.019, -0.019, -0.019, -0.019, -0.019].map((r) => vo(r)), cfg), []);
  // Exactly minus two percent qualifies; another tag, state or playbook is another cell.
  assert.equal(lossClusters(Array.from({ length: 5 }, () => vo(-0.02)), cfg).length, 1);
  assert.deepEqual(lossClusters([vo(-0.03), vo(-0.03), vo(-0.03, ["U"]), vo(-0.03, ["T"], "CHAOS"), vo(-0.03, ["T"], "REPAIR", "b")], cfg), []);
  // Only the most recent five decide: old losses followed by recovery no longer cluster.
  assert.deepEqual(lossClusters([...Array.from({ length: 5 }, () => vo(-0.05)), ...Array.from({ length: 5 }, () => vo(0.01))], cfg), []);
  const recent = lossClusters([...Array.from({ length: 3 }, () => vo(0.05)), ...Array.from({ length: 5 }, () => vo(-0.03))], cfg);
  assert.equal(recent.length, 1);
  assert.equal(recent[0]!.count, 8);
  assert.ok(Math.abs(recent[0]!.meanR - -0.03) < 1e-12);
});

test("the visible niche map marks an empty row", () => {
  const outs = visibleOutcomes([...W.defRecords, ...visible, ...hidden], [], split);
  const niche = visibleNiche(outs, W.version, W.defs, ALLOCATION_CONFIG_INITIAL);
  const chaos = niche.filter((c) => c.state === "CHAOS");
  assert.deepEqual(chaos.map((c) => c.family), ["R05", "R06"]);
  assert.ok(chaos.every((c) => c.bestPlaybookId === null && c.pPositive === null && c.mean === null));
  // REPAIR: R05 has only the active p1 (p3 is shadow); R06 has p2.
  const repair = niche.filter((c) => c.state === "REPAIR");
  assert.equal(repair.find((c) => c.family === "R05")!.bestPlaybookId, "p1");
  assert.equal(repair.find((c) => c.family === "R06")!.bestPlaybookId, "p2");
  assert.ok(repair.find((c) => c.family === "R06")!.mean! < 0);
  assert.equal(niche.length, 7 * 2);
});

test("datesIn finds every ISO date, including dates inside longer strings", () => {
  const text = canonicalJson({ a: "2025-03-04", b: "ref:strong-portfolio:2025-03-05:sh600010", c: ["x2025-03-06y", "2025-03-04"], d: "20250307", e: "2025-3-8" });
  assert.deepEqual(datesIn(text), ["2025-03-04", "2025-03-05", "2025-03-06"]);
  assert.deepEqual(datesIn("2025-03-0402-01-05"), ["2025-03-04", "0402-01-05"]); // overlapping matches are all reported
  assert.deepEqual(datesIn("{}"), []);
});

test("stripForProposer keeps only the archive fields of decision 8", () => {
  const hit: ArchiveHit & { stats?: unknown; proposalId?: string; date?: string } = {
    scope: "playbook:a", operator: "param_patch", diff: { params: { minBoards: 2 } }, hypothesis: "h", source: "LLM",
    reached: "G1", outcome: "VETO", reasons: ["VAL_NOT_SIGNIFICANT"], ageDecisionDays: 3, stats: { valZ: 4.2 }, proposalId: "x", date: "2025-01-02",
  };
  const out = stripForProposer(hit);
  assert.deepEqual(out, {
    scope: "playbook:a", operator: "param_patch", diff: { params: { minBoards: 2 } }, hypothesis: "h", source: "LLM",
    reached: "G1", outcome: "VETO", reasons: ["VAL_NOT_SIGNIFICANT"], ageDecisionDays: 3,
  });
  out.reasons.push("Z");
  assert.deepEqual(hit.reasons, ["VAL_NOT_SIGNIFICANT"]); // a copy, not an alias
});

test("dormant means off in every allowed state on visible evidence: no evidence and the hysteresis band are not dormant", () => {
  const dormantOf = (allowed: MarketState[], rows: (d: PlaybookDef) => LedgerRecord[]): boolean => {
    const q = def("q", "R09", allowed);
    const Q = world([{ def: q, status: "active" }]);
    const v = buildVisibleView({ ...input({ records: [...Q.defRecords, ...rows(q)] }), version: Q.version, defs: Q.defs });
    return v.playbooks[0]!.dormant;
  };
  const series = (d: PlaybookDef, rs: number[], state: MarketState = "REPAIR") =>
    rs.flatMap((r, k) => outcome(d, `q-${state}-${k}`, DEV[k]!, [DEV[k]!, DEV[k]!], r, ["X"], state));
  assert.equal(dormantOf(["REPAIR"], () => []), false); // no evidence: p = 0.5
  const band = (d: PlaybookDef) => series(d, [0.004, -0.002, 0.003]);
  const bandView = (() => {
    const q = def("q", "R09", ["REPAIR"]), Q = world([{ def: q, status: "active" }]);
    return buildVisibleView({ ...input({ records: [...Q.defRecords, ...band(q)] }), version: Q.version, defs: Q.defs });
  })();
  const pBand = bandView.niche.find((c) => c.state === "REPAIR")!.pPositive!;
  assert.ok(pBand > ALLOCATION_CONFIG_INITIAL.offThreshold && pBand < ALLOCATION_CONFIG_INITIAL.onThreshold, String(pBand));
  assert.equal(dormantOf(["REPAIR"], band), false); // inside the hysteresis band
  const bad = (d: PlaybookDef) => series(d, Array.from({ length: 20 }, (_, k) => (k % 2 === 0 ? -0.03 : -0.05)));
  assert.equal(dormantOf(["REPAIR"], bad), true); // every allowed state at or below offThreshold
  assert.equal(dormantOf(["REPAIR", "EXPANSION"], bad), false); // EXPANSION has no evidence: not off everywhere
  assert.equal(dormantOf(["REPAIR", "EXPANSION"], (d) => [...bad(d), ...series(d, Array.from({ length: 20 }, () => -0.04), "EXPANSION")]), true);
});

test("reasons reach the proposer only in code shape", () => {
  assert.equal(sanitizeReason("VAL_NOT_SIGNIFICANT"), "VAL_NOT_SIGNIFICANT");
  assert.equal(sanitizeReason("STATE_HARM:CHAOS"), "STATE_HARM:CHAOS");
  assert.equal(sanitizeReason("SCREEN:TAIL"), "SCREEN:TAIL");
  // Real codes written by G0, G1, G2 and the observation phase pass unchanged (digits in the code included).
  for (const code of ["TOUCHES_L0", "G1_NOT_AVAILABLE", "STATE_HARM:CHAOS", "SCREEN:TAIL", "LOCAL_CAP", "GLOBAL_IN_FLIGHT",
    "GLOBAL_OBSERVATION", "SCOPE_CHANGED", "BEYOND_HORIZON", "NOT_A_LOOK_DAY", "PROMOTIONS_PAUSED", "SLOW_LOOP_FROZEN",
    "EXCLUDED_RATIO", "GATES_PAUSED", "BOUNDARY_CROSSED", "MAX_DAYS", "MIN_DURATION", "WITHIN_PREDICTION", "BEHAVIOR_MISMATCH",
    "TRIAL_BUDGET", "UNTESTABLE", "AGENT_LAYER_NOT_AVAILABLE", "DUPLICATE", "COOLDOWN", "PREREG_LOOSER", "SEALED_MISSING"]) {
    assert.equal(sanitizeReason(code), code);
  }
  assert.equal(sanitizeReason("TOUCHES_L0:bad 1.5"), "TOUCHES_L0");
  assert.equal(sanitizeReason("0BAD"), "REDACTED");
  assert.equal(sanitizeReason("OPERATOR:newDef does not match version 3"), "OPERATOR");
  assert.equal(sanitizeReason("OPERATOR:X"), "OPERATOR");
  assert.equal(sanitizeReason("SCREEN:tail 0.0777"), "SCREEN");
  assert.equal(sanitizeReason("z=4.2"), "REDACTED");
  assert.equal(sanitizeReason("VAL 777"), "REDACTED");
  const p = proposal(FPUB[1]!, "h");
  const recs = [...W.defRecords, rec({ type: "ProposalSubmitted", payload: { proposal: p } }),
    verdict(p, "G1", FPUB[1]!, "VETO", ["OPERATOR:bad 777", "VAL_NOT_SIGNIFICANT", "valZ=4.2", "SEALED_DIRECTION:0.777"])];
  const view = buildVisibleView(input({ records: recs }));
  assert.deepEqual(view.recentProposals[0]!.reasons, ["OPERATOR", "VAL_NOT_SIGNIFICANT", "REDACTED", "SEALED_DIRECTION"]);
  assert.doesNotMatch(canonicalJson(view), /777|valZ/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IsoDate } from "#data/types.ts";
import { buildSplit } from "#data/split.ts";
import type { DataRole } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type {
  GateVerdict, LedgerEvent, LedgerRecord, MarketState, Outcome, Proposal, ScopeDef, ScopeStatus, Signal,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { buildArchive, fullNiche, searchArchive } from "#evolution/archive.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion, promoteScope, rollbackScope } from "#evolution/versions.ts";
import { ViewLeakError, datesIn, visibleNiche, visibleOutcomes } from "#evolution/views.ts";
import type { NicheCell } from "#evolution/views.ts";

// All data here is synthetic.
const weekdays = (from: IsoDate, n: number): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
};
const HISTORY = weekdays("2025-01-01", 150), FWD = weekdays("2025-08-04", 60), CAL = [...HISTORY, ...FWD];
const split = buildSplit(HISTORY, {
  historyStart: HISTORY[0]!, historyEnd: HISTORY[149]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 2, sealedWeekSalt: "s", sealedWeekShare: 0.5,
});
const days = (role: DataRole): IsoDate[] => CAL.filter((d) => split.roleOf(d) === role);
const DEV = days("DEV"), VAL = days("VAL"), SEALED = days("SEALED"), FPUB = days("FORWARD_PUBLIC");
const decisionDayIndex = (d: IsoDate): number => {
  const i = CAL.indexOf(d);
  if (i < 0) throw new Error(`not a decision day ${d}`);
  return i;
};
const TODAY = FPUB[FPUB.length - 1]!;
const hctx = { decisionDayIndex, today: TODAY };
const ctx = { ...hctx, split };

const def = (id: string, family: string, allowedStates: MarketState[], minBoards = 1): PlaybookDef => ({
  id, family, title: "t", sources: ["P0001"], dataTier: "D", allowedStates, params: { minBoards },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const pbScope = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });
const hashOf = (d: PlaybookDef): string => defHashOf("playbook", d);

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const stored = (d: PlaybookDef): LedgerRecord => rec({ type: "DefinitionStored", payload: { defHash: hashOf(d), kind: "playbook", body: d } });

const P1 = def("p1", "R05", ["REPAIR"]), P1B = def("p1", "R05", ["REPAIR"], 2), P2 = def("p2", "R06", ["REPAIR"]), P3 = def("p3", "R07", ["REPAIR"]);
const G = genesisVersion({
  scopes: { "playbook:p1": pbScope(P1, "active"), "playbook:p2": pbScope(P2, "active"), "playbook:p3": pbScope(P3, "shadow") },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: DEV[0]!,
});
const V1 = promoteScope(G, "playbook:p1", pbScope(P1B, "active"), { proposalId: "prop-rb", effectiveDate: FPUB[3]! });
const V2 = rollbackScope(V1, "playbook:p1", { effectiveDate: FPUB[10]!, proposalId: "prop-rb" });
const defRecords = [P1, P1B, P2, P3].map(stored);
const verReg = (v: typeof G): LedgerRecord => rec({ type: "VersionRegistered", payload: v });

const proposal = (id: string, scope: string, operator: Proposal["operator"], newDef: ScopeDef, submittedOn: IsoDate, text: string): Proposal => ({
  proposalId: id, scope, operator, diff: { x: 1 }, hypothesis: { text, direction: "UP", magnitude: null, states: ["REPAIR"] },
  basis: { ledgerRefs: [], tags: [], passages: [] }, preregistration: { minDays: 20, minDiffSignals: 10, maxDays: 60 }, source: "LLM",
  submittedOn, baseVersionId: G.versionId, newDef, channel: "WITH_REPLAY",
});
const verdict = (p: Proposal, gate: GateVerdict["gate"], date: IsoDate, outcome: GateVerdict["outcome"], reasons: string[], stats: GateVerdict["stats"] = {}): LedgerRecord =>
  rec({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate, date, outcome, reasons, stats, alphaUsed: null, trialIndex: null, prediction: null } });

const rb = proposal("prop-rb", "playbook:p1", "param_patch", pbScope(P1B, "active"), FPUB[0]!, "raise the board floor of p1");
const vt = proposal("prop-vt", "playbook:p2", "playbook_retire", pbScope(P2, "retired"), FPUB[5]!, "retire p2 in repair");
const ins = proposal("prop-in", "playbook:p3", "playbook_activate", pbScope(P3, "active"), FPUB[8]!, "activate p3");
const proposalRecords: LedgerRecord[] = [
  rec({ type: "ProposalSubmitted", payload: { proposal: rb } }),
  verdict(rb, "G0", FPUB[0]!, "PASS", []), verdict(rb, "G1", FPUB[1]!, "PASS", []), verdict(rb, "G2", FPUB[3]!, "PROMOTE", []),
  rec({ type: "Promotion", payload: { proposalId: "prop-rb", scope: "playbook:p1", fromVersionId: G.versionId, toVersionId: V1.versionId, effectiveDate: FPUB[3]! } }),
  rec({ type: "ProposalSubmitted", payload: { proposal: vt } }),
  verdict(vt, "G0", FPUB[5]!, "PASS", []),
  verdict(vt, "G1", FPUB[6]!, "VETO", ["VAL_NOT_SIGNIFICANT:4.2z", "SEALED_DIRECTION"], { valZ: 4.2, sealedMean: 0.0777 }),
  rec({ type: "ProposalSubmitted", payload: { proposal: ins } }),
  verdict(ins, "G0", FPUB[8]!, "PASS", []), verdict(ins, "G1", FPUB[9]!, "PASS", []), verdict(ins, "G2", FPUB[12]!, "INSUFFICIENT", ["TOO_FEW_DAYS"]),
  verdict(rb, "OBSERVATION", FPUB[10]!, "ROLLBACK", ["WORSE_THAN_BASE"]),
  rec({ type: "Rollback", payload: { scope: "playbook:p1", fromVersionId: V1.versionId, toVersionId: V2.versionId, effectiveDate: FPUB[10]!, cause: "OBSERVATION", proposalId: "prop-rb" } }),
];
const base = [verReg(G), ...defRecords];
const ledger = [...base, ...proposalRecords.slice(0, 5), verReg(V1), ...proposalRecords.slice(5), verReg(V2)];

function outcome(d: PlaybookDef, id: string, signalDate: IsoDate, touched: IsoDate[], r: number, state: MarketState = "REPAIR"): LedgerRecord[] {
  const s = {
    signalId: id, playbookId: d.id, playbookHash: hashOf(d), code: "000001", signalDate, decisionDate: signalDate, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: d.exit, state: { state, ruleVersion: "v" }, snapshotId: "x", env: "shadow",
  } as Signal;
  const o = { signalId: id, status: "FILLED", r, tags: [], touchedDates: touched } as unknown as Outcome;
  return [rec({ type: "SignalEmitted", payload: s }), rec({ type: "OutcomeSettled", payload: o })];
}

test("the archive keeps every proposal with its final outcome", () => {
  const a = buildArchive(ledger, 5);
  const by = Object.fromEntries(a.entries.map((e) => [e.proposal.proposalId, e]));
  assert.equal(a.entries.length, 3);
  assert.equal(by["prop-rb"]!.finalOutcome, "ROLLBACK");
  assert.equal(by["prop-rb"]!.rolledBack, true);
  assert.equal(by["prop-rb"]!.promotedVersionId, V1.versionId);
  assert.equal(by["prop-vt"]!.finalOutcome, "VETO");
  assert.equal(by["prop-vt"]!.rolledBack, false);
  assert.equal(by["prop-vt"]!.promotedVersionId, null);
  assert.equal(by["prop-in"]!.finalOutcome, "INSUFFICIENT");
  assert.equal(by["prop-rb"]!.verdicts.length, 4);
  assert.deepEqual(a.versions.map((v) => v.versionId), [G.versionId, V1.versionId, V2.versionId]);
  assert.equal(buildArchive(base, 5).entries.length, 0);
});

test("a replaced hash stays in definitions and ends retired; a rollback retires the replacement instead", () => {
  const promotedOnly = buildArchive([...base, ...proposalRecords.slice(0, 5), verReg(V1)], 5);
  const old = promotedOnly.definitions.find((d) => d.playbookHash === hashOf(P1))!;
  assert.deepEqual(old.statusHistory, [{ date: DEV[0]!, status: "active" }, { date: FPUB[3]!, status: "retired" }]);
  assert.equal(promotedOnly.definitions.find((d) => d.playbookHash === hashOf(P1B))!.statusHistory.at(-1)!.status, "active");
  assert.equal(promotedOnly.definitions.length, 4); // nothing dropped: the unpromoted p2 and p3 are there too

  const rolled = buildArchive(ledger, 5);
  const oldAfter = rolled.definitions.find((d) => d.playbookHash === hashOf(P1))!;
  assert.deepEqual(oldAfter.statusHistory.map((h) => h.status), ["active", "retired", "active"]);
  const replacement = rolled.definitions.find((d) => d.playbookHash === hashOf(P1B))!;
  assert.deepEqual(replacement.statusHistory.map((h) => h.status), ["challenger", "active", "retired"]);
  assert.equal(replacement.statusHistory[0]!.date, FPUB[1]!); // the challenger status starts at the G1 pass
  assert.equal(replacement.playbookId, "p1");
  assert.equal(replacement.family, "R05");
  assert.deepEqual(rolled.definitions.find((d) => d.playbookHash === hashOf(P3))!.statusHistory, [{ date: DEV[0]!, status: "shadow" }]);
});

test("by-state columns average all and the latest recentN results", () => {
  const rows = [0.01, 0.02, 0.03, -0.01].flatMap((r, k) => outcome(P1, `a${k}`, DEV[10 + k]!, [DEV[10 + k]!], r));
  const a = buildArchive([...ledger, ...rows], 2);
  const cell = a.definitions.find((d) => d.playbookHash === hashOf(P1))!.byState.REPAIR!;
  assert.equal(cell.all.n, 4);
  assert.ok(Math.abs(cell.all.meanR! - 0.0125) < 1e-12);
  assert.equal(cell.recent.n, 2);
  assert.ok(Math.abs(cell.recent.meanR! - 0.01) < 1e-12);
  assert.deepEqual(a.definitions.find((d) => d.playbookHash === hashOf(P2))!.byState, {});
});

test("PROPOSER search: a VETO query returns one hit with no statistics, no dates, whitelisted reasons", () => {
  const a = buildArchive(ledger, 5);
  const hits = searchArchive(a, { outcome: "VETO" }, "PROPOSER", ctx);
  assert.equal(hits.length, 1);
  const h = hits[0]!;
  assert.deepEqual(Object.keys(h).sort(), ["ageDecisionDays", "diff", "hypothesis", "operator", "outcome", "reached", "reasons", "scope", "source"]);
  assert.equal(h.reached, "G1");
  assert.deepEqual(h.reasons, ["VAL_NOT_SIGNIFICANT", "SEALED_DIRECTION"]);
  assert.equal(h.ageDecisionDays, decisionDayIndex(TODAY) - decisionDayIndex(FPUB[5]!));
  const text = JSON.stringify(hits);
  assert.deepEqual(datesIn(text), []);
  for (const banned of ["stats", "valZ", "sealedMean", "0.0777", "4.2", "proposalId", "verdicts"]) assert.ok(!text.includes(banned), banned);
  // The same query for a human returns the whole entry, statistics included.
  const human = searchArchive(a, { outcome: "VETO" }, "HUMAN", ctx);
  assert.equal(human.length, 1);
  assert.equal(human[0]!.verdicts[1]!.stats.valZ, 4.2);
  // The text filter sees what the proposer sees: a number inside a raw reason cannot be probed.
  assert.equal(searchArchive(a, { text: "4.2z" }, "PROPOSER", ctx).length, 0);
  assert.equal(searchArchive(a, { text: "4.2z" }, "HUMAN", ctx).length, 1);
});

test("search filters, orders youngest first and limits", () => {
  const a = buildArchive(ledger, 5);
  const ages = searchArchive(a, {}, "PROPOSER", ctx).map((h) => h.ageDecisionDays);
  assert.equal(ages.length, 3);
  assert.deepEqual(ages, [...ages].sort((x, y) => x - y));
  assert.equal(searchArchive(a, {}, "PROPOSER", ctx)[0]!.scope, "playbook:p3");
  assert.equal(searchArchive(a, { limit: 2 }, "PROPOSER", ctx).length, 2);
  assert.equal(searchArchive(a, { scope: "playbook:p1" }, "PROPOSER", ctx).length, 1);
  assert.equal(searchArchive(a, { scope: "playbook:p1" }, "PROPOSER", ctx)[0]!.outcome, "ROLLBACK");
  assert.equal(searchArchive(a, { operator: "playbook_activate" }, "PROPOSER", ctx)[0]!.scope, "playbook:p3");
  assert.equal(searchArchive(a, { text: "RETIRE p2" }, "HUMAN", ctx).length, 1); // hypothesis text
  assert.equal(searchArchive(a, { text: "too_few" }, "PROPOSER", ctx)[0]!.scope, "playbook:p3"); // reason code
  assert.equal(searchArchive(a, { text: "nothing like this" }, "HUMAN", ctx).length, 0);
  const many = { ...a, entries: Array.from({ length: 25 }, (_, i) => ({ ...a.entries[0]!, proposal: { ...a.entries[0]!.proposal, proposalId: `x${i}` } })) };
  assert.equal(searchArchive(many, {}, "HUMAN", ctx).length, 20);
  // An undecided proposal is in the human archive but gives a proposer nothing.
  const undecided = { ...a, entries: [{ ...a.entries[0]!, verdicts: [], finalOutcome: null }] };
  assert.equal(searchArchive(undecided, {}, "HUMAN", ctx).length, 1);
  assert.equal(searchArchive(undecided, {}, "PROPOSER", ctx).length, 0);
});

test("a hidden date in a hypothesis text is refused when a split is supplied", () => {
  const leaky = proposal("prop-lk", "playbook:p2", "playbook_retire", pbScope(P2, "retired"), FPUB[6]!, `like ${VAL[0]}`);
  const recs = [...ledger, rec({ type: "ProposalSubmitted", payload: { proposal: leaky } }), verdict(leaky, "G0", FPUB[6]!, "VETO", ["CONTRACT"])];
  const a = buildArchive(recs, 5);
  assert.throws(() => searchArchive(a, { outcome: "VETO" }, "PROPOSER", ctx), ViewLeakError);
  assert.equal(searchArchive(buildArchive(ledger, 5), { outcome: "VETO" }, "PROPOSER", ctx).length, 1);
});

test("a PROPOSER search without a split fails closed", () => {
  const a = buildArchive(ledger, 5);
  assert.throws(() => searchArchive(a, {}, "PROPOSER", hctx as never), ViewLeakError);
  assert.equal(searchArchive(a, {}, "HUMAN", hctx).length, 3);
});

test("text and outcome filters see only what the proposer receives", () => {
  const a = buildArchive(ledger, 5);
  // Later verdicts and their reasons: WORSE_THAN_BASE belongs to the OBSERVATION verdict dated FPUB[10].
  const early = { ...ctx, today: FPUB[4]! };
  assert.equal(searchArchive(a, { text: "WORSE_THAN_BASE" }, "PROPOSER", early).length, 0);
  assert.equal(searchArchive(a, { text: "WORSE_THAN_BASE" }, "PROPOSER", ctx).length, 1);
  // A reason of an earlier verdict than the last is not visible either (only the last verdict's codes are returned).
  assert.equal(searchArchive(a, { text: "SEALED_DIRECTION" }, "PROPOSER", ctx).length, 1);
  assert.equal(searchArchive(a, { text: "SEALED_DIRECTION" }, "HUMAN", ctx).length, 1);
  const h = proposal("prop-hr", "playbook:p2", "playbook_retire", pbScope(P2, "retired"), FPUB[0]!, "retire again");
  const recs = [...ledger, rec({ type: "ProposalSubmitted", payload: { proposal: h } }), verdict(h, "G0", FPUB[0]!, "PASS", ["HIDDEN_ONLY"]),
    verdict(h, "G1", FPUB[1]!, "VETO", ["OTHER"])];
  assert.equal(searchArchive(buildArchive(recs, 5), { text: "HIDDEN_ONLY" }, "PROPOSER", ctx).length, 0);
  assert.equal(searchArchive(buildArchive(recs, 5), { text: "HIDDEN_ONLY" }, "HUMAN", ctx).length, 1);
  // The outcome filter uses the outcome as of today, not the final one: prop-rb is a PROMOTE then, not a ROLLBACK.
  assert.equal(searchArchive(a, { outcome: "ROLLBACK" }, "PROPOSER", early).length, 0);
  assert.equal(searchArchive(a, { outcome: "PROMOTE" }, "PROPOSER", early)[0]!.scope, "playbook:p1");
});

test("a PROPOSER search has no lookahead: future proposals are dropped, future verdicts ignored", () => {
  const a = buildArchive(ledger, 5);
  const early = { ...ctx, today: FPUB[4]! }; // prop-rb decided up to PROMOTE; prop-vt (FPUB[5]) and prop-in (FPUB[8]) not submitted yet
  const hits = searchArchive(a, {}, "PROPOSER", early);
  assert.deepEqual(hits.map((x) => [x.scope, x.reached, x.outcome]), [["playbook:p1", "G2", "PROMOTE"]]);
  assert.equal(searchArchive(a, {}, "HUMAN", early).length, 3); // the human view keeps everything
  // Submitted, but with no verdict dated on or before today: undecided, so absent.
  const only = { ...a, entries: [{ ...a.entries[0]!, verdicts: a.entries[0]!.verdicts.filter((v) => v.gate === "G2") }] };
  assert.equal(searchArchive(only, {}, "PROPOSER", { ...ctx, today: FPUB[2]! }).length, 0);
  assert.equal(searchArchive(only, {}, "PROPOSER", { ...ctx, today: FPUB[3]! }).length, 1);
});

test("the full niche reads hidden results; the visible niche does not", () => {
  const visibleRows = [0.001, -0.002, 0.0015].flatMap((r, k) => outcome(P2, `v${k}`, DEV[10 + k]!, [DEV[10 + k]!], r));
  const hiddenRows = [VAL[0]!, VAL[1]!, SEALED[0]!, SEALED[1]!, VAL[2]!, SEALED[2]!].flatMap((d, k) => outcome(P2, `h${k}`, d, [d], -0.05));
  const records = [...ledger, ...visibleRows, ...hiddenRows];
  const defs = foldDefinitions(records);
  const full = fullNiche(records, V2, defs, ALLOCATION_CONFIG_INITIAL);
  const vis = visibleNiche(visibleOutcomes(records, [], split), V2, defs, ALLOCATION_CONFIG_INITIAL);
  const cell = (n: NicheCell[]) => n.find((c) => c.state === "REPAIR" && c.family === "R06")!;
  assert.notDeepEqual(full, vis);
  assert.ok(cell(full).mean! < cell(vis).mean!); // the hidden losses pull the full posterior down
  assert.ok(cell(full).pPositive! < cell(vis).pPositive!);
  assert.equal(cell(full).bestPlaybookId, "p2");
  // With no hidden rows the two maps agree: fullNiche is the same computation over more data.
  const same = [...ledger, ...visibleRows];
  assert.deepEqual(fullNiche(same, V2, foldDefinitions(same), ALLOCATION_CONFIG_INITIAL), visibleNiche(visibleOutcomes(same, [], split), V2, foldDefinitions(same), ALLOCATION_CONFIG_INITIAL));
});

test("nothing the proposer sees is built on the archive module", () => {
  const views = readFileSync(new URL("../src/views.ts", import.meta.url), "utf8");
  assert.doesNotMatch(views, /archive\.ts/);
});

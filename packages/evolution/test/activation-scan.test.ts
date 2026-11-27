import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { buildSplit } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import type { LedgerEvent, LedgerRecord, Outcome, ScopeDef, ScopeStatus, Signal } from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { e3AddendumInitial } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import type { InFlight } from "#evolution/gates.ts";
import { activationProposal } from "#evolution/proposals.ts";
import { activationScan, isWeeklyDay } from "#evolution/activation-scan.ts";
import type { ScanInput } from "#evolution/activation-scan.ts";

// All data here is synthetic.
const CAL: IsoDate[] = [];
for (let t = Date.parse("2025-01-01T00:00:00Z"); CAL.length < 150; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const split = buildSplit(CAL, {
  historyStart: CAL[0]!, historyEnd: CAL[149]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 2, sealedWeekSalt: "s", sealedWeekShare: 0.5,
});
const DEV = CAL.filter((d) => split.roleOf(d) === "DEV"), VAL = CAL.filter((d) => split.roleOf(d) === "VAL");

const def = (id: string): PlaybookDef => ({
  id, family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const A = def("a"), B = def("b");
const pb = (d: PlaybookDef, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: defHashOf("playbook", d), status });
const hashA = defHashOf("playbook", A), hashB = defHashOf("playbook", B);

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const version = genesisVersion({
  scopes: { "playbook:a": pb(A, "shadow"), "playbook:b": pb(B, "shadow") }, rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});
const defs = foldDefinitions([A, B].map((d) => rec({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } })));

function filled(id: string, hash: string, date: IsoDate, r: number, tags: string[] = []): LedgerRecord[] {
  const s = {
    signalId: id, playbookId: hash === hashA ? "a" : "b", playbookHash: hash, code: "000001", signalDate: date, decisionDate: date, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "x", env: "shadow",
  } as unknown as Signal;
  const o = { signalId: id, status: "FILLED", r, tags, touchedDates: [date, date] } as unknown as Outcome;
  return [rec({ type: "SignalEmitted", payload: s }), rec({ type: "OutcomeSettled", payload: o })];
}
const many = (n: number, days: IsoDate[], r: number, tags: string[], prefix: string, hash = hashA): LedgerRecord[] =>
  Array.from({ length: n }, (_, k) => filled(`${prefix}${k}`, hash, days[k % days.length]!, r, tags)).flat();

const input = (records: LedgerRecord[], over: Partial<ScanInput> = {}): ScanInput => ({
  devLedger: records, records: [], split, version, defs, inflight: [], addendum: e3AddendumInitial("h"),
  allocation: ALLOCATION_CONFIG_INITIAL, stats: STATS_R1_INITIAL, date: CAL[120]!, ...over,
});

test("thirty visible FILLED outcomes with a positive posterior trigger an activation proposal", () => {
  const out = activationScan(input(many(30, DEV, 0.01, ["x"], "s")));
  assert.equal(out.length, 1);
  const p = out[0]!;
  assert.equal(p.source, "ACTIVATION_SCAN");
  assert.equal(p.operator, "playbook_activate");
  assert.equal(p.scope, "playbook:a");
  assert.deepEqual(p.basis.ledgerRefs.length, 5);
  assert.deepEqual(p.basis.tags, ["x"]);
});

test("twenty-nine are not enough", () => {
  assert.deepEqual(activationScan(input(many(29, DEV, 0.01, [], "s"))), []);
});

test("Review Focus 5: hidden-role outcomes never count, whatever their value", () => {
  const recs = [...many(29, DEV, 0.01, [], "s"), ...many(10, VAL, 777, ["SENTINEL"], "v")];
  assert.deepEqual(activationScan(input(recs)), []);
  const out = activationScan(input([...many(30, DEV, 0.01, ["x"], "s"), ...many(10, VAL, 777, ["SENTINEL"], "v")]));
  assert.equal(out.length, 1);
  assert.ok(!out[0]!.basis.tags.includes("SENTINEL"));
});

test("a negative posterior, an active scope and an in-flight scope are skipped; dev and evolution ledgers are unioned", () => {
  assert.deepEqual(activationScan(input(many(30, DEV, -0.01, [], "s"))), []);
  const recs = many(30, DEV, 0.01, [], "s");
  const p = activationProposal({ scope: "playbook:a", version, submittedOn: CAL[100]!, source: "ACTIVATION_SCAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS_R1_INITIAL });
  const flight = (phase: InFlight["phase"]): InFlight => ({ proposal: p, phase, registeredOn: CAL[100]!, prediction: null, promotedOn: null });
  assert.deepEqual(activationScan(input(recs, { inflight: [flight("G2")] })), []);
  assert.equal(activationScan(input(recs, { inflight: [flight("DONE")] })).length, 1);
  const active = genesisVersion({ scopes: { "playbook:a": pb(A, "active") }, rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]! });
  assert.deepEqual(activationScan(input(recs, { version: active })), []);
  assert.equal(activationScan(input([], { devLedger: many(15, DEV, 0.01, [], "d"), records: many(15, DEV, 0.01, [], "e") })).length, 1);
  assert.equal(activationScan(input(many(30, DEV, 0.01, [], "q", hashB))).map((x) => x.scope).join(), "playbook:b");
});

test("weekly day is the last trading day of the ISO week", () => {
  assert.equal(isWeeklyDay("2026-12-04", "2026-12-07"), true);
  assert.equal(isWeeklyDay("2026-12-03", "2026-12-04"), false);
  assert.equal(isWeeklyDay("2026-12-31", "2027-01-04"), true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { storeFromBars } from "#data/store.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { canonicalJson } from "#data/hash.ts";
import type { AgentConfig, AllocationFrozen, LedgerEvent, LedgerRecord, MarketState, Signal } from "#ledger/types.ts";
import { playbookHash } from "#playbooks/compile.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion, promoteScope } from "#evolution/versions.ts";
import {
  AgentSnapshotError, archiveSnapshot, buildSnapshot, goLiveDate, isClean, reviewBatch, snapshotHash,
} from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { def, weekdays } from "./runner-fixture.ts";
import { bar, sec } from "../../data/test/helpers.ts";

// All data here is synthetic.
const rec = (events: LedgerEvent[]): LedgerRecord[] => events.map((e, i) => ({ ...e, seq: i, prevHash: "0", hash: String(i) }) as LedgerRecord);

const DAYS = weekdays("2027-01-04", "2027-02-26");
const DATE = DAYS[25]!, NEXT = DAYS[26]!; // signal date and its decision date
const P = def("R05-D-p", { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null });
const Q = def("R06-D-q", { maxHoldDays: 3, stopLossPct: null, takeProfitPct: null });
const PQ = { ...P, notes: "challenger notes" }; // an in-flight challenger of p: same playbookId, other hash
const HP = playbookHash(P), HQ = playbookHash(Q), HPQ = playbookHash(PQ);
const CODES = ["sh600001", "sh600002", "sh600003", "sh600004", "sh600005", "sh600006"];

const genesis = genesisVersion({
  scopes: {
    [`playbook:${P.id}`]: { kind: "playbook", playbookId: P.id, playbookHash: HP, status: "active" },
    [`playbook:${Q.id}`]: { kind: "playbook", playbookId: Q.id, playbookHash: HQ, status: "active" },
    state_rules: { kind: "state_rules", ruleVersion: "rv1" },
    allocation_config: { kind: "allocation_config", configHash: "c" },
    agent: { kind: "agent", configHash: null },
  },
  rulerHash: "r", riskPolicyVersion: "risk", effectiveDate: DAYS[0]!,
});
// A state_rules promotion written today, effective tomorrow: today is still labelled (and executed) with rv1.
const promoted = promoteScope(genesis, "state_rules", { kind: "state_rules", ruleVersion: "rv2" }, { proposalId: "x", effectiveDate: NEXT });

const table = (shares: Record<string, Partial<Record<MarketState, number>>>) => ({ on: {}, shares }) as AllocationFrozen["applied"];
const frozen = (applied: AllocationFrozen["applied"], segment: IsoDate = DATE, effectiveDate: IsoDate = NEXT, versionId = promoted.versionId): LedgerEvent => ({
  type: "AllocationFrozen",
  payload: { effectiveDate, versionId, mode: "ADAPTIVE", adaptive: table({}), static: table({}), applied, configHash: "c", basis: { segment, head: "h" } },
});

let n = 0;
const sig = (playbookId: string, hash: string, code: string, priority: number, signalDate: IsoDate = DATE): Signal => ({
  signalId: `s${n++}-${playbookId}-${code}`, playbookId, playbookHash: hash, code, signalDate, decisionDate: NEXT, priority,
  entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  state: { state: "CLIMAX", ruleVersion: "rv-stale" }, snapshotId: "snap", env: "shadow",
});
const pSigs = [sig(P.id, HP, CODES[0]!, 1), sig(P.id, HP, CODES[1]!, 5), sig(P.id, HP, CODES[2]!, 3)];
const qSigs = [sig(Q.id, HQ, CODES[3]!, 9), sig(Q.id, HQ, CODES[4]!, 8)];
const challengerSig = sig(P.id, HPQ, CODES[5]!, 99);
const yesterdaySig = sig(P.id, HP, CODES[5]!, 50, DAYS[24]!);

const labels = (state: MarketState, staleOther: MarketState): LedgerEvent[] => [
  { type: "MarketStateLabeled", payload: { date: DATE, state, candidate: state, ruleVersion: "rv1" } },
  // the same day relabelled by the promoted rules (not in force on DATE) must not be read
  { type: "MarketStateLabeled", payload: { date: DATE, state: staleOther, candidate: staleOther, ruleVersion: "rv2" } },
];

function ledger(applied: AllocationFrozen["applied"], extra: LedgerEvent[] = []): LedgerRecord[] {
  return rec([
    { type: "VersionRegistered", payload: genesis },
    { type: "DefinitionStored", payload: { defHash: HP, kind: "playbook", body: P } },
    { type: "DefinitionStored", payload: { defHash: HQ, kind: "playbook", body: Q } },
    { type: "DefinitionStored", payload: { defHash: HPQ, kind: "playbook", body: PQ } },
    frozen(table({ [P.id]: { REPAIR: 0.9 }, [Q.id]: { REPAIR: 0.9 } }), DAYS[24]!, DATE, genesis.versionId), // yesterday's table
    { type: "SignalEmitted", payload: yesterdaySig },
    ...labels("REPAIR", "CLIMAX"),
    ...[...pSigs, ...qSigs, challengerSig].map((payload): LedgerEvent => ({ type: "SignalEmitted", payload })),
    { type: "VersionRegistered", payload: promoted },
    frozen(applied),
    ...extra,
  ]);
}
const LEDGER = ledger(table({ [P.id]: { REPAIR: 0.1 }, [Q.id]: { REPAIR: 0 } }));

test("reviewBatch: the top K of playbooks with a positive applied share in the signal-day state; zero shares review nothing", () => {
  assert.deepEqual(reviewBatch(LEDGER, DATE, 2).map((s) => s.signalId), [pSigs[1]!.signalId, pSigs[2]!.signalId]);
  assert.deepEqual(reviewBatch(LEDGER, DATE, 1).map((s) => s.signalId), [pSigs[1]!.signalId]);
});

test("reviewBatch: an in-flight challenger's signals never enter the batch, even with the top priority", () => {
  const batch = reviewBatch(LEDGER, DATE, 3);
  assert.deepEqual(batch.map((s) => s.signalId), [pSigs[1]!.signalId, pSigs[2]!.signalId, pSigs[0]!.signalId]);
  assert.ok(batch.every((s) => s.playbookHash === HP));
});

test("reviewBatch reads the label of the rule version in force on the signal day, not the signal's own tag", () => {
  // In CLIMAX (the rv2 relabel and the signals' stale tag) only q has a share: neither is read.
  const climax = ledger(table({ [P.id]: { REPAIR: 0 }, [Q.id]: { CLIMAX: 0.5 } }));
  assert.deepEqual(reviewBatch(climax, DATE, 2), []);
  const repairQ = ledger(table({ [Q.id]: { REPAIR: 0.5 } }));
  assert.deepEqual(reviewBatch(repairQ, DATE, 2).map((s) => s.signalId), [qSigs[0]!.signalId, qSigs[1]!.signalId]);
});

test("reviewBatch takes the table frozen in the signal day's segment (effective the next trading day)", () => {
  // Yesterday's table gives both playbooks shares; today's gives none: the batch follows today's.
  assert.deepEqual(reviewBatch(ledger(table({})), DATE, 2), []);
  assert.throws(() => reviewBatch(LEDGER, DAYS[23]!, 2), AgentSnapshotError); // no table frozen that day
  for (const k of [0, -1, 1.5]) assert.throws(() => reviewBatch(LEDGER, DATE, k), /positive integer/);
});

// --- snapshots ---------------------------------------------------------------------------------------------------------

function rows(mutateAfter: IsoDate | null): DailyBar[] {
  return CODES.flatMap((code, ci) => {
    let pc = 1000 + ci * 10;
    return DAYS.map((d, di) => {
      const bump = mutateAfter !== null && d > mutateAfter ? 3 : 0;
      const c = pc + ((di + ci) % 3) - 1 + bump;
      const b = bar(code, d, { o: pc, h: Math.max(pc, c) + 2, l: Math.min(pc, c) - 2, c, pc });
      pc = c;
      return b;
    });
  });
}
const SECS = CODES.map((c) => sec(c));
const STORE = storeFromBars(rows(null), SECS, DAYS);
const DEFS = foldDefinitions(LEDGER);

test("buildSnapshot: today's batch with 20 bars each, the signal-day state and market, and playbook text only", () => {
  const batch = reviewBatch(LEDGER, DATE, 2);
  const s = buildSnapshot(STORE, DATE, batch, DEFS, LEDGER);
  assert.equal(s.schema, "agent-snapshot/1");
  assert.equal(s.date, DATE);
  assert.equal(s.decisionDate, NEXT);
  assert.equal(s.state, "REPAIR");
  assert.equal(s.market.date, DATE);
  assert.deepEqual(s.items.map((i) => i.signalId), batch.map((b) => b.signalId));
  for (const i of s.items) {
    assert.equal(i.bars.length, 20);
    assert.equal(i.bars.at(-1)!.date, DATE);
    assert.ok(i.bars.every((b) => b.code === i.code && b.date <= DATE));
    assert.deepEqual(Object.keys(i).sort(), ["bars", "code", "entry", "exit", "playbookId", "priority", "signalId"]);
  }
  assert.deepEqual(s.playbookSpecs, [{ playbookId: P.id, title: P.title, notes: P.notes, sources: P.sources }]);
  assert.deepEqual(Object.keys(s).sort(), ["date", "decisionDate", "items", "market", "playbookSpecs", "schema", "state"]);
});

test("buildSnapshot never reads past the signal day: a store with later bars changed gives a byte-identical snapshot", () => {
  const batch = reviewBatch(LEDGER, DATE, 2);
  const a = buildSnapshot(STORE, DATE, batch, DEFS, LEDGER);
  const b = buildSnapshot(storeFromBars(rows(DATE), SECS, DAYS), DATE, batch, DEFS, LEDGER);
  const c = buildSnapshot(storeFromBars(rows(null).filter((r) => r.date <= DATE), SECS, DAYS), DATE, batch, DEFS, LEDGER);
  assert.equal(canonicalJson(b), canonicalJson(a));
  assert.equal(canonicalJson(c), canonicalJson(a));
  assert.equal(snapshotHash(b), snapshotHash(a));
  // A day the store does not hold yet is the future.
  const short = storeFromBars(rows(null).filter((r) => r.date < DATE), SECS, DAYS);
  assert.throws(() => buildSnapshot(short, DATE, batch, DEFS, LEDGER), FutureDataAccessError);
});

test("buildSnapshot: an empty batch still makes a snapshot; a signal of another day is refused", () => {
  const s = buildSnapshot(STORE, DATE, [], DEFS, LEDGER);
  assert.deepEqual(s.items, []);
  assert.deepEqual(s.playbookSpecs, []);
  assert.equal(s.decisionDate, NEXT);
  assert.throws(() => buildSnapshot(STORE, DATE, [yesterdaySig], DEFS, LEDGER), AgentSnapshotError);
});

test("archiveSnapshot is content-addressed: written once, an identical archive is a no-op, a forged file is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-snap-"));
  try {
    const s = buildSnapshot(STORE, DATE, reviewBatch(LEDGER, DATE, 2), DEFS, LEDGER);
    const first = archiveSnapshot(dir, s);
    assert.equal(first.snapshotHash, snapshotHash(s));
    assert.ok(first.path.endsWith(`${first.snapshotHash}.json`));
    assert.deepEqual(JSON.parse(readFileSync(first.path, "utf8")), JSON.parse(canonicalJson(s)));
    const mtime = statSync(first.path).mtimeMs;
    assert.deepEqual(archiveSnapshot(dir, structuredClone(s)), first);
    assert.equal(statSync(first.path).mtimeMs, mtime);
    assert.deepEqual(readdirSync(dir), [`${first.snapshotHash}.json`]); // no tmp file left behind

    const forged: AgentSnapshot = { ...s, state: "CHAOS" };
    writeFileSync(first.path, canonicalJson(forged)); // other content under the same hash
    assert.throws(() => archiveSnapshot(dir, s), AgentSnapshotError);
    assert.equal(readFileSync(first.path, "utf8"), canonicalJson(forged)); // left as found

    const nested = join(dir, "a", "b");
    const r = archiveSnapshot(nested, s);
    assert.ok(existsSync(r.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- cleanliness -------------------------------------------------------------------------------------------------------

const cfg = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  schema: "agent-config/1", systemPrompt: "p", sections: [], tools: [], requestedModel: "deepseek-flash", modelCutoff: null,
  reasoningEffort: "low", maxSteps: 4, maxToolCalls: 4, ...over,
});

test("isClean: after a known model cutoff; with none, on or after go-live", () => {
  assert.equal(isClean("2027-01-05", cfg({ modelCutoff: "2027-01-05" }), "2026-12-01"), false);
  assert.equal(isClean("2027-01-06", cfg({ modelCutoff: "2027-01-05" }), "2026-12-01"), true);
  assert.equal(isClean("2026-11-30", cfg({ modelCutoff: null }), "2026-12-01"), false);
  assert.equal(isClean("2026-12-01", cfg({ modelCutoff: null }), "2026-12-01"), true);
  // A known cutoff decides alone, even before go-live.
  assert.equal(isClean("2026-11-01", cfg({ modelCutoff: "2026-10-01" }), "2026-12-01"), true);
});

test("goLiveDate is the date of the first AgentSnapshotArchived; without one there is no go-live", () => {
  const snap = (date: IsoDate): LedgerEvent => ({ type: "AgentSnapshotArchived", payload: { date, decisionDate: date, snapshotHash: date, path: date, signalIds: [] } });
  assert.equal(goLiveDate(rec([{ type: "VersionRegistered", payload: genesis }, snap("2027-01-07"), snap("2027-01-08")])), "2027-01-07");
  assert.throws(() => goLiveDate(rec([{ type: "VersionRegistered", payload: genesis }])), AgentSnapshotError);
});

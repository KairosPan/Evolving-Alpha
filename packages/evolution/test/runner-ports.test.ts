import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { splitHash } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { activationProposal } from "#evolution/proposals.ts";
import { StoreCoverageError, storeReplayEvidence } from "#evolution/replay-evidence.ts";
import { LOOKBACK_DAYS, daysBefore, runnerPorts } from "#evolution/runner-ports.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { bar, sec, writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, weekdays } from "./runner-fixture.ts";

// All data here is synthetic. A short split history (2025-01..2025-06) whose VAL and SEALED days lie more than
// LOOKBACK_DAYS before the run day, as they do for the real r1 split.
const CALENDAR = weekdays("2025-01-01", "2026-12-31");
const D = "2026-09-01";
const A = "sh600010", B = "sh600011";

function path(code: string, every: number, offset: number): DailyBar[] {
  let pc = 1000;
  return CALENDAR.filter((d) => d <= D).map((d, i) => {
    const up = i % every === offset;
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 0.995);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.03) : pc, h: Math.max(pc, c) + 3, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}

const base: Ruler = { ...RULER_R0_DRAFT, split: { ...RULER_R0_DRAFT.split, historyStart: "2025-01-01", historyEnd: "2025-06-30", embargoTradingDays: 3 } };
const ruler = buildR1Candidate({ base, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(base.split) }, calibrationReport: "synthetic" });
const config = testEvolutionConfig({ ruler, rulerHash: rulerV1Hash(ruler) });
const reg = buildRegistry(BATCH);
const lock = makeLock(reg, stateRulesVersion(STATE_RULES_V1), "tester", D);
const compiled = reg.entries[0]!.compiled!;
const scope = `playbook:${compiled.playbookId}`;

const root = mkdtempSync(join(tmpdir(), "runner-ports-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const storeDir = join(root, "store");
const days: Record<IsoDate, DailyBar[]> = {};
for (const b of [...path(A, 9, 2), ...path(B, 11, 5)]) (days[b.date] ??= []).push(b);
writeStoreDir(storeDir, { calendar: CALENDAR, securities: [sec(A), sec(B)], days });

const proposal = () => activationProposal({
  scope, submittedOn: D, source: "HUMAN", basis: { ledgerRefs: [], tags: [], passages: [] }, stats: STATS_R1_INITIAL,
  version: genesisVersion({
    scopes: { [scope]: { kind: "playbook", playbookId: compiled.playbookId, playbookHash: compiled.playbookHash, status: "shadow" } },
    rulerHash: config.rulerHash, riskPolicyVersion: "risk-paper-v0", effectiveDate: D,
  }),
});

test("fix 1 (C1): the runner's G1 replays the hidden segments years before the facts window", () => {
  assert.ok(daysBefore(D, LOOKBACK_DAYS) > "2025-06-30", "VAL and SEALED lie before the facts window");
  const workDir = join(root, "run");
  const ports = runnerPorts({ storeDir, date: D, config, lock, devLedger: [], workDir, genesisDate: "2026-08-03" });
  const p = proposal();
  const ev = ports.replay.activationEvidence(p, compiled, [], 1);
  assert.ok(ev.input.valCounts.days > 10, `VAL replayed (${ev.input.valCounts.days} days)`);
  assert.ok(ev.input.valCounts.signals > 0);
  assert.equal(ev.input.sealed.length, 1);
  assert.ok(ev.input.sealed[0]!.challenger.length > 0);
  assert.deepEqual(ev.sealedAccess.roles, ["SEALED"]);
  assert.equal(ev.sealedAccess.date, D);
  assert.deepEqual(ports.g1Archive!(p.proposalId), ev);

  // What the runner used to do: replay over the facts store. It is now refused before anything is read or written.
  const facts = loadStore(storeDir, { from: daysBefore(D, LOOKBACK_DAYS), to: D });
  const empty = join(root, "old");
  assert.throws(() => storeReplayEvidence({ store: facts, labeler: createStateLabeler(facts), ruler, lock, workDir: empty, forwardSealedMinDays: 5 })
    .activationEvidence(p, compiled, [], 1), StoreCoverageError);
  assert.ok(!existsSync(empty) || readdirSync(empty).length === 0);
});

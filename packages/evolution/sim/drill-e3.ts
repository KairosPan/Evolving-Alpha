// The E3 synthetic drill (plan Task 13, the E3 completion condition). One market state (REPAIR), 900 trading days:
// days 0–359 are DEV, 360–509 VAL, 510–599 SEALED (history only); from day 600 every day runs through stepDay, and the
// whole ledger is then recomputed by verifyEvolution. Three playbooks, two signals a day each: `good` (+2% per signal
// throughout), `null` (0 throughout) and `turn` (+2%, −3% from day 700, +2% again from day 800). Per-signal sd 6%,
// same-day correlation 0.3, t(5) tails, 20% unfillable. Thresholds are the calibrated r1 stats
// (rulers/r1-stats.json via loadCalibratedOrInitial) and the initial E3 addendum (e3AddendumInitial). All data is synthetic.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { sha256Hex } from "#data/hash.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import { generateWorld } from "#evaluation/synth.ts";
import type { ScreenConfig } from "#evaluation/screens.ts";
import type { SynthConfig, SynthPlaybook, SynthWorld } from "#evaluation/synth.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { GENESIS_HASH, segmentPath, validateEvent } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, MarketState, VersionRegistered } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { AVAILABLE_TIERS, buildRegistry } from "#playbooks/registry.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import { addendumHash, e3AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { devLedgerHead, genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { LOCAL_PREFIX } from "#evolution/versions.ts";
import { synthFactsSource, synthOutcome, synthReplayEvidence, synthSignal } from "./synth-facts.ts";

/** The drill's fixed seed. If it does not pass, do not change it or any threshold; report the result (plan Task 13). */
export const SEED_E3 = 20261127;

export const DRILL_START: IsoDate = "2027-01-04";
export const DRILL_DAYS = 900, HISTORY_DAYS = 600, VAL_FIRST = 360, SEALED_FIRST = 510, REVERSAL_DAY = 700, RECOVERY_DAY = 800;
const STATE: MarketState = "REPAIR";
const SIGNALS_PER_DAY = 2, SD = 0.06, RHO = 0.3, TAIL_DF = 5, UNFILLABLE = 0.2, GOOD = 0.02, BAD = -0.03;

/**
 * A drill world: calendar lengths (world-day indices) and the synthetic market. WORLD_OLD is the original drill (fallback
 * magnitudes); WORLD_PREREG is the pre-registered world of docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md
 * §2 (real DEV magnitudes, the calibration scenarios' signal rate and segment lengths). Forward days run from `history` to
 * `days − 1`; `turn` reverses at `reversalDay` and recovers at `recoveryDay`.
 */
export interface E3World {
  label: string; days: number; history: number; valFirst: number; sealedFirst: number; reversalDay: number; recoveryDay: number;
  signalsPerDay: number; sd: number; rho: number; tailDf: number; unfillable: number; good: number; bad: number;
}
export const WORLD_OLD: E3World = Object.freeze({
  label: "old", days: DRILL_DAYS, history: HISTORY_DAYS, valFirst: VAL_FIRST, sealedFirst: SEALED_FIRST, reversalDay: REVERSAL_DAY, recoveryDay: RECOVERY_DAY,
  signalsPerDay: SIGNALS_PER_DAY, sd: SD, rho: RHO, tailDf: TAIL_DF, unfillable: UNFILLABLE, good: GOOD, bad: BAD,
});
/** Pre-registration §2: DEV 360, VAL 550, SEALED 330 (history 1240), forward 300; turn −3% from forward day 100, +2% from 200. */
export const WORLD_PREREG: E3World = Object.freeze({
  label: "prereg-2026-12-04", days: 1540, history: 1240, valFirst: 360, sealedFirst: 910, reversalDay: 1340, recoveryDay: 1440,
  signalsPerDay: 3, sd: 0.07109053081556753, rho: 0.15804555821503577, tailDf: 7, unfillable: 0.1, good: 0.02, bad: -0.03,
});

/** Short drill names → PlaybookDef ids (the schema needs `X00-D-name`). */
export const DRILL_PLAYBOOKS = { good: "E01-D-good", null: "E02-D-null", turn: "E03-D-turn" } as const;
type Name = keyof typeof DRILL_PLAYBOOKS;
const NAMES = Object.keys(DRILL_PLAYBOOKS) as Name[];

export interface DrillResult {
  activatedOn: Record<string, IsoDate | null>; rolledBack: string[]; offInState: Record<string, IsoDate | null>;
  revivedOn: Record<string, IsoDate | null>; verifyOk: boolean;
}

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (const d = new Date(`${start}T00:00:00Z`); out.length < n; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** The drill calendar: the world's weekdays plus a margin, so the last runner day has a next trading day. */
const CALENDARS = new Map<number, IsoDate[]>();
/** A world's calendar: its weekdays plus a margin, so the last runner day has a next trading day. */
function calendarOf(w: E3World): IsoDate[] {
  let c = CALENDARS.get(w.days);
  if (c === undefined) { c = weekdays(DRILL_START, w.days + 20); CALENDARS.set(w.days, c); }
  return c;
}
// Every calendar starts on DRILL_START, so a date has the same index in all of them; the longest one serves dayIndex.
const LONGEST = weekdays(DRILL_START, Math.max(DRILL_DAYS, WORLD_PREREG.days) + 20);
const INDEX = new Map(LONGEST.map((d, k) => [d, k]));

/** World-day index of a drill date. */
export function dayIndex(date: IsoDate): number {
  const k = INDEX.get(date);
  if (k === undefined) throw new Error(`${date} is not a drill trading day`);
  return k;
}

const synthPlaybook = (w: E3World, id: string, mean: number, reversal: SynthPlaybook["reversal"]): SynthPlaybook => ({
  id, family: id, signalsPerDay: w.signalsPerDay, cells: { [STATE]: { mean, sd: w.sd } }, unfillableShare: w.unfillable, missingShare: 0,
  decayHalfLifeDays: null, reversal,
});

export function drillSynthConfig(turnReversal: SynthPlaybook["reversal"], w: E3World = WORLD_OLD): SynthConfig {
  return {
    days: w.days, startDate: DRILL_START, states: [STATE], transition: [[1]], initialState: STATE, tailDf: w.tailDf, sameDayRho: w.rho, k: 2,
    playbooks: [
      synthPlaybook(w, DRILL_PLAYBOOKS.good, w.good, null), synthPlaybook(w, DRILL_PLAYBOOKS.null, 0, null),
      synthPlaybook(w, DRILL_PLAYBOOKS.turn, w.good, turnReversal),
    ],
  };
}

/**
 * The drill world. generateWorld has one reversal per playbook, so `turn`'s second change is built from two worlds of the
 * same seed (their draws are identical; only the means differ): `turn` from the reversed world before day 800 and from
 * the unreversed one after.
 */
export function drillWorld(seed: number, w: E3World = WORLD_OLD): { world: SynthWorld; cfg: SynthConfig } {
  const cfg = drillSynthConfig({ day: w.reversalDay, factor: w.bad / w.good }, w);
  const reversed = generateWorld(cfg, seed), recovered = generateWorld(drillSynthConfig(null, w), seed);
  const back = new Map(recovered.signals.map((s) => [s.signalId, s]));
  const signals = reversed.signals.map((s) => {
    if (s.playbookId !== DRILL_PLAYBOOKS.turn || s.day < w.recoveryDay) return s;
    const b = back.get(s.signalId);
    if (b === undefined || b.status !== s.status || b.priority !== s.priority) throw new Error(`drill world: ${s.signalId} differs between the two draws`);
    return b;
  });
  const calendar = calendarOf(w);
  if (reversed.dates.some((d, k) => d !== calendar[k])) throw new Error("drill world: calendar mismatch");
  return { world: { ...reversed, signals }, cfg };
}

/** Calibrated r1 stats and allocation (rulers/r1-stats.json) with the initial E3 addendum; an unsigned test-mode config. */
/**
 * Test-only override of the calibrated screens (e.g. relaxing the account-level absolute tail screen so activation,
 * switch-off and revival run whatever the screen decides on this seed). The committed drill (runDrillE3 without options)
 * never uses it.
 */
export interface DrillOptions { screens?: Partial<ScreenConfig>; world?: E3World }

export function drillConfig(options: DrillOptions = {}): EvolutionConfig {
  const cal = loadCalibratedOrInitial();
  if (!cal.calibrated) throw new Error("the drill needs the calibrated r1 stats (packages/evaluation/rulers/r1-stats.json)");
  const ruler = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: options.screens === undefined ? cal.stats : { ...cal.stats, screens: { ...cal.stats.screens, ...options.screens } }, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "drill-e3",
  });
  const rulerHash = rulerV1Hash(ruler), addendum = e3AddendumInitial(rulerHash);
  return testEvolutionConfig({ ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), allocation: { ...cal.allocation }, namespace: "drill-e3" });
}

const playbookDef = (id: string): PlaybookDef => ({
  id, family: id, title: "synthetic drill playbook", sources: ["P0001"], dataTier: "D", allowedStates: [STATE], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "synthetic",
});

const BATCH: PlaybookBatch = { schema: "playbook-batch/1", batchId: "drill-e3", playbooks: NAMES.map((n) => playbookDef(DRILL_PLAYBOOKS[n])) };

/** The development ledger: signals, outcomes and base day scores of the DEV days (1 to VAL_FIRST − 1) of every playbook. */
function devLedger(world: SynthWorld, cfg: SynthConfig, config: EvolutionConfig, compiled: readonly CompiledPlaybook[], valFirst: number): LedgerRecord[] {
  const facts = synthFactsSource(world, cfg, { rulerHash: config.rulerHash, profile: "base", env: "replay" });
  const events: LedgerEvent[] = [];
  for (let d = 1; d < valFirst; d++) {
    for (const c of compiled) {
      const ws = world.signals.filter((s) => s.playbookId === c.playbookId && s.day === d);
      const signals = ws.map((s) => synthSignal(world, s, c.playbookHash, "replay"));
      for (const s of signals) events.push({ type: "SignalEmitted", payload: s });
      for (const s of ws) events.push({ type: "OutcomeSettled", payload: synthOutcome(s, { rulerHash: config.rulerHash, profile: "base" }) });
      // Every DEV day is scored, a day without signals as 0 (the definition emitted the day before).
      const day = facts.factsFor(world.dates[d]!, [], { signals, outcomes: new Map(), scoredDays: new Set() }, [c]).playbookDays;
      for (const p of day) events.push({ type: "PlaybookDayScored", payload: p });
    }
  }
  for (const e of events) validateEvent(e);
  return encodeSegment(events, GENESIS_HASH, 1).records;
}

interface Drill { records: LedgerRecord[]; verifyOk: boolean }

function run(seed: number, options: DrillOptions): Drill {
  const w = options.world ?? WORLD_OLD;
  const CALENDAR = calendarOf(w);
  const { world, cfg } = drillWorld(seed, w);
  const config = drillConfig(options);
  if (cfg.k !== config.ruler.slotsPerPlaybook) throw new Error(`drill k ${cfg.k} differs from the ruler's ${config.ruler.slotsPerPlaybook} slots`);
  const registry = buildRegistry(BATCH, AVAILABLE_TIERS, config.ruler);
  const ruleVersion = stateRulesVersion(STATE_RULES_V1);
  const genesisDay = CALENDAR[w.history - 1]!;
  const lock = makeLock(registry, ruleVersion, "drill-e3", genesisDay);
  const compiled = registry.entries.map((e) => {
    if (e.compiled === null) throw new Error(`drill playbook ${e.def.id} did not compile`);
    return e.compiled;
  });
  const dev = devLedger(world, cfg, config, compiled, w.valFirst);
  const datasetHash = (d: IsoDate): string => sha256Hex(`synth-e3|${seed}|${d}`);

  // The drill's own split: DEV, VAL and SEALED as above, no embargo; forward days by the ruler's sealed-week rule.
  const split = buildSplit(CALENDAR, {
    ...config.ruler.split, historyStart: CALENDAR[0]!, historyEnd: genesisDay, devFraction: w.valFirst / w.history,
    valFraction: (w.sealedFirst - w.valFirst) / w.history, embargoTradingDays: 0,
  });
  const facts = synthFactsSource(world, cfg, { rulerHash: config.rulerHash, profile: config.profile, env: "shadow" });
  const synthG1 = synthReplayEvidence(world, cfg, [w.valFirst, w.sealedFirst - 1], [w.sealedFirst, w.history - 1], config.ruler.stats.screens);
  const archive = new Map<string, G1Evidence>();
  // Every G1 evidence is archived (the subtraction scan's ablations included, E4 Task 13), so verify never replays.
  const kept = (p: { proposalId: string }, ev: G1Evidence): G1Evidence => {
    archive.set(p.proposalId, structuredClone(ev));
    return ev;
  };
  const replay: ReplayEvidencePort = {
    activationEvidence: (p, def, records, trialIndex) => kept(p, synthG1.activationEvidence(p, def, records, trialIndex)),
    localEvidence: (p, o, n, records, trialIndex, grant) => kept(p, synthG1.localEvidence(p, o, n, records, trialIndex, grant)),
    globalEvidence: (p, v, defs, records, trialIndex, grant) => kept(p, synthG1.globalEvidence(p, v, defs, records, trialIndex, grant)),
  };
  const ports = (D: IsoDate): Ports => ({
    facts, replay, execution: SHADOW_EXECUTION, split,
    nextTradingDay: (d) => {
      const n = CALENDAR[dayIndex(d) + 1];
      if (n === undefined) throw new Error(`no drill trading day after ${d}`);
      return n;
    },
    prevTradingDay: (d) => CALENDAR[dayIndex(d) - 1] ?? null,
    decisionDayIndex: dayIndex, devLedger: dev, datasetHash: datasetHash(D),
    g1Archive: (id) => (archive.has(id) ? structuredClone(archive.get(id)!) : null),
  });

  const dir = mkdtempSync(join(tmpdir(), "drill-e3-"));
  try {
    const records: LedgerRecord[] = [];
    const write = (date: IsoDate, events: readonly LedgerEvent[]): void => {
      const last = records.at(-1);
      const seg = encodeSegment(events, last?.hash ?? GENESIS_HASH, (last?.seq ?? 0) + 1);
      writeFileSync(segmentPath(dir, date), seg.text);
      records.push(...seg.records);
    };
    write(genesisDay, genesisEvents({
      registry, lock, config, effectiveDate: genesisDay, stateRuleVersion: ruleVersion, datasetHash: datasetHash(genesisDay), devLedgerHead: devLedgerHead(dev),
    }));
    for (let t = w.history; t < w.days; t++) {
      const D = CALENDAR[t]!;
      write(D, stepDay(records, D, config, ports(D)));
    }
    const verified = verifyEvolution(dir, config, ports);
    return { records, verifyOk: verified.ok };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isActive = (v: VersionRegistered, id: string): boolean => {
  const s = v.scopes[`${LOCAL_PREFIX}${id}`];
  return s !== undefined && s.kind === "playbook" && s.status === "active";
};

/**
 * Reads the drill result from the ledger. activatedOn: effective date of the first Promotion of the playbook's scope.
 * rolledBack: playbooks whose scope went from active back to another status (Rollback or monitor version). A playbook
 * is "on" under a frozen table when its scope is active in the table's version and the applied table switches it on in
 * REPAIR. offInState: the first table after activation that turns it from on to off; revivedOn: the first table after that
 * which turns it on again. Dates are the tables' effective dates.
 */
export function drillResult(records: readonly LedgerRecord[], verifyOk: boolean): DrillResult {
  const versions = new Map<string, VersionRegistered>();
  const out: DrillResult = { activatedOn: {}, rolledBack: [], offInState: {}, revivedOn: {}, verifyOk };
  for (const r of records) if (r.type === "VersionRegistered") versions.set(r.payload.versionId, r.payload);
  for (const name of NAMES) {
    const id = DRILL_PLAYBOOKS[name], scope = `${LOCAL_PREFIX}${id}`;
    const promo = records.find((r) => r.type === "Promotion" && r.payload.scope === scope);
    const activated = promo?.type === "Promotion" ? promo.payload.effectiveDate : null;
    out.activatedOn[name] = activated;
    if ([...versions.values()].some((v) => v.parentId !== null && isActive(versions.get(v.parentId)!, id) && !isActive(v, id))) out.rolledBack.push(name);
    let off: IsoDate | null = null, revived: IsoDate | null = null, wasOn = false;
    if (activated !== null) {
      for (const r of records) {
        if (r.type !== "AllocationFrozen" || r.payload.effectiveDate < activated) continue;
        const t = r.payload, on = isActive(versions.get(t.versionId)!, id) && t.applied.on[id]?.[STATE] === true;
        if (off === null && wasOn && !on) off = t.effectiveDate;
        else if (off !== null && on) { revived = t.effectiveDate; break; }
        wasOn = on;
      }
    }
    out.offInState[name] = off;
    out.revivedOn[name] = revived;
  }
  return out;
}

export function runDrillE3(seed: number, options: DrillOptions = {}): DrillResult {
  const d = run(seed, options);
  return drillResult(d.records, d.verifyOk);
}

/** The full drill ledger (for reports). */
export function runDrillE3Records(seed: number, options: DrillOptions = {}): Drill {
  return run(seed, options);
}

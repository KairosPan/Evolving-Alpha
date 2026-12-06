// The E4 synthetic drill (plan Task 13, the E4 completion condition): the full slow loop through stepDay and
// verifyEvolution, with a scripted proposer (recordings made by the drill, no model). One market state (REPAIR), weekdays
// from Friday 2027-01-15: world days 0–359 DEV, 360–509 VAL, 510–599 SEALED (history only); from day 600 (2029-05-04)
// every day runs through stepDay, then the whole ledger is recomputed by verifyEvolution. Forward days 0, 5, 10, … are the
// last trading day of their week; forward days 19, 40, 62 and 85 the last of their month (the subtraction scan's days).
//
// World (per-signal sd 6%, same-day correlation 0.3, t(5) tails, 20% unfillable, Poisson(2) signals a day, k = 2 — the
// E3 drill's magnitudes): `base`, `twin` and `alt` (+0.5% a signal, shadow, not in the development ledger), `star` (+3%,
// active: enough that the incumbent arm stays clearly above cash while it funds fader, so the INCUMBENT_VS_CASH monitor
// does not shadow every active playbook) and `fader` (active; +10% a signal in DEV, −2% from day 360 on: its development-ledger replay prior, capped at
// priorWeightCapSignals = 20 signals, keeps its posterior positive, so the live allocation keeps funding it).
// Scripted proposer (on the first proposer run on or after the forward day; drafts as an LLM would submit them):
// - day 10: `better` = param_patch of base (minBoards 2) whose differing slots earn +1.5% a signal; `worse` = the same
//   patch of twin, −2% a signal; `late` = the same patch of alt, +1.5%, preregistered minDays 30. Variant day scores are E2
//   pairedVariant's (diffSlotShare 0.5); a variant's hash is the patch applied to the synthetic definition.
// - day 20: an allocation_config_patch, priorWeightCapSignals 20 → 1 (the stale prior stops funding fader). Its
//   differing signals are fader's selected ones (about 1.3 a day), so minDiffSignals 15 is met at the n = 15 look: it can
//   be promoted around day 36 and is then observed for 20 days, to about day 56. `late` reaches its first possible
//   promotion (n = 30) around day 41, and the subtraction scan's ablation of fader (submitted on the month end, day 19;
//   non-inferiority minimum 20 days) around day 40: both fall inside that observation and would be held (DEFERRED). The
//   month end is placed (by the start date) after the global G1 and late enough that the fader retirement cannot be
//   promoted before the global proposal, which it would otherwise pre-empt (it removes the patch's edge). The brief's
//   "day 60" cannot overlap a global observation started by a day-20 submission without a longer preregistered global G2,
//   which the fader retirement would then pre-empt.
// What the fixed seed (SEED_E4) did under the fallback-magnitude calibration: better passes G1 (day 11) and is promoted
// (day 21); worse and late are vetoed at G1 (day 11; late VAL_NOT_SIGNIFICANT). Under the real-magnitude calibration with
// screens (2026-12-04, G1 alpha 0.05) late also passes G1, is held by GLOBAL_OBSERVATION while the allocation patch is
// observed, and is promoted (G2 WITHIN_PREDICTION, effective 2029-07-31); the rest is unchanged. The allocation patch is promoted on day 36 and observed until day 56;
// the held proposal is the subtraction scan's retirement of fader (DEFERRED on days 39, 44, 49 and 54, GLOBAL_OBSERVATION;
// promoted on day 59). Over 20 seeds (`npm run drill:e4:sweep`, task-13 report) the brief's assertions hold on 4: the
// drill's 150-day validation segment gives a +1.5% variant much less G1 power than the E2 power table's 550-day one.
// Thresholds are the calibrated r1 stats (rulers/r1-stats.json) and the initial E3/E4 addenda. All data is synthetic.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import type { Split } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import { generateWorld, pairedVariant } from "#evaluation/synth.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import type { SynthConfig, SynthPlaybook, SynthSignal, SynthWorld } from "#evaluation/synth.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { GENESIS_HASH, segmentPath, validateEvent } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, MarketState, Proposal, ProposalDraft, VersionRegistered } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { AVAILABLE_TIERS, buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import { devReplayPriors } from "#evolution/allocation-layer.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { proposerInputHash, scriptedPort } from "#evolution/proposer.ts";
import type { ProposerInput, ProposerPort, Recording } from "#evolution/proposer.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { devLedgerHead, genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { LOCAL_PREFIX, genesisVersion } from "#evolution/versions.ts";
import { synthFactsSource, synthOutcome, synthReplayEvidence, synthSignal, synthVisibleSignals } from "./synth-facts.ts";
import type { SynthVariants } from "./synth-facts.ts";

/** The drill's fixed seed. If it does not pass, do not change it or any threshold; report the result (plan Task 13). */
export const SEED_E4 = 20261128;

export const DRILL_START: IsoDate = "2027-01-15"; // a Friday: forward days 0, 5, 10, … are the last trading day of their week
export const HISTORY_DAYS = 600, VAL_FIRST = 360, SEALED_FIRST = 510, FORWARD_DAYS = 100, DRILL_DAYS = HISTORY_DAYS + FORWARD_DAYS;
const STATE: MarketState = "REPAIR";
const SIGNALS_PER_DAY = 2, SD = 0.06, RHO = 0.3, TAIL_DF = 5, UNFILLABLE = 0.2;
const BASE_MEAN = 0.005, STAR_MEAN = 0.03, FADER_DEV = 0.10, FADER_LATER = -0.02;
const DIFF_SLOT_SHARE = 0.5, BETTER = 0.015, WORSE = -0.02;

/** Short drill names → PlaybookDef ids (the schema needs `X00-D-name`). */
export const DRILL_PLAYBOOKS = { base: "F01-D-base", twin: "F02-D-twin", alt: "F03-D-alt", star: "F04-D-star", fader: "F05-D-fader" } as const;
type PlaybookName = keyof typeof DRILL_PLAYBOOKS;
const NAMES = Object.keys(DRILL_PLAYBOOKS) as PlaybookName[];
const ACTIVE: readonly PlaybookName[] = ["star", "fader"];

/** The scripted proposals: name → (forward day on or after which it is submitted, playbook it patches or null for global). */
export const SCRIPT = {
  better: { day: 10, playbook: "base", delta: BETTER },
  worse: { day: 10, playbook: "twin", delta: WORSE },
  late: { day: 10, playbook: "alt", delta: BETTER },
  allocation: { day: 20, playbook: null, delta: 0 },
} as const;
export type ProposalName = keyof typeof SCRIPT;

export interface DrillE4Result { promoted: string[]; rejected: string[]; deferred: string[]; verifyOk: boolean; llmCalls: number }

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (const d = new Date(`${start}T00:00:00Z`); out.length < n; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const CALENDAR = weekdays(DRILL_START, DRILL_DAYS + 20);
const INDEX = new Map(CALENDAR.map((d, k) => [d, k]));

export function dayIndex(date: IsoDate): number {
  const k = INDEX.get(date);
  if (k === undefined) throw new Error(`${date} is not a drill trading day`);
  return k;
}

const synthPlaybook = (id: string, mean: number, reversal: SynthPlaybook["reversal"] = null): SynthPlaybook => ({
  id, family: id, signalsPerDay: SIGNALS_PER_DAY, cells: { [STATE]: { mean, sd: SD } }, unfillableShare: UNFILLABLE, missingShare: 0,
  decayHalfLifeDays: null, reversal,
});

export function drillSynthConfig(): SynthConfig {
  return {
    days: DRILL_DAYS, startDate: DRILL_START, states: [STATE], transition: [[1]], initialState: STATE, tailDf: TAIL_DF, sameDayRho: RHO, k: 2,
    playbooks: [
      synthPlaybook(DRILL_PLAYBOOKS.base, BASE_MEAN), synthPlaybook(DRILL_PLAYBOOKS.twin, BASE_MEAN), synthPlaybook(DRILL_PLAYBOOKS.alt, BASE_MEAN),
      synthPlaybook(DRILL_PLAYBOOKS.star, STAR_MEAN), synthPlaybook(DRILL_PLAYBOOKS.fader, FADER_DEV, { day: VAL_FIRST, factor: FADER_LATER / FADER_DEV }),
    ],
  };
}

/** Calibrated r1 stats and allocation with the initial E3 and E4 addenda; an unsigned test-mode config. */
export function drillConfig(): EvolutionConfig {
  const cal = loadCalibratedOrInitial();
  if (!cal.calibrated) throw new Error("the drill needs the calibrated r1 stats (packages/evaluation/rulers/r1-stats.json)");
  const ruler = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: cal.stats, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "drill-e4",
  });
  const rulerHash = rulerV1Hash(ruler), addendum = e3AddendumInitial(rulerHash), addendum4 = e4AddendumInitial(addendumHash(addendum));
  return testEvolutionConfig({
    ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4),
    allocation: { ...cal.allocation }, namespace: "drill-e4",
  });
}

const playbookDef = (id: string): PlaybookDef => ({
  id, family: id, title: "synthetic drill playbook", sources: ["P0001"], dataTier: "D", allowedStates: [STATE], params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "synthetic",
});
const BATCH: PlaybookBatch = { schema: "playbook-batch/1", batchId: "drill-e4", playbooks: NAMES.map((n) => playbookDef(DRILL_PLAYBOOKS[n])) };
/** The patch every scripted param_patch applies. */
const PATCH = { params: { minBoards: 2 } };

/** A playbook's synthetic definition with the scripted patch applied: the variant's definition and hash. */
export function variantDef(name: PlaybookName, config: EvolutionConfig): CompiledPlaybook {
  const d = playbookDef(DRILL_PLAYBOOKS[name]);
  return compilePlaybook({ ...d, params: { ...d.params, ...PATCH.params } }, config.ruler);
}

/** The drill world and the variants of the scripted param_patches (E2 pairedVariant, own seeds). */
export function drillWorld(seed: number, config: EvolutionConfig): {
  world: SynthWorld; cfg: SynthConfig; variants: Map<string, SynthSignal[]>; variantScores: Map<string, DailyScore[]>;
} {
  const cfg = drillSynthConfig();
  const world = generateWorld(cfg, seed);
  if (world.dates.some((d, k) => d !== CALENDAR[k])) throw new Error("drill world: calendar mismatch");
  const variants = new Map<string, SynthSignal[]>(), variantScores = new Map<string, DailyScore[]>();
  (Object.keys(SCRIPT) as ProposalName[]).forEach((name, k) => {
    const s = SCRIPT[name];
    if (s.playbook === null) return;
    const v = pairedVariant(world, DRILL_PLAYBOOKS[s.playbook], cfg, { diffSlotShare: DIFF_SLOT_SHARE, deltaPerSignal: s.delta, seed: seed + 1 + k });
    const hash = variantDef(s.playbook, config).playbookHash;
    variants.set(hash, v.challengerSignals);
    variantScores.set(hash, v.challenger);
  });
  return { world, cfg, variants, variantScores };
}

/** The development ledger: signals, outcomes and base day scores of the DEV days of the active playbooks only. */
function devLedger(world: SynthWorld, cfg: SynthConfig, config: EvolutionConfig, compiled: readonly CompiledPlaybook[]): LedgerRecord[] {
  const facts = synthFactsSource(world, cfg, { rulerHash: config.rulerHash, profile: "base", env: "replay" });
  const events: LedgerEvent[] = [];
  for (let d = 1; d < VAL_FIRST; d++) {
    for (const c of compiled) {
      const ws = world.signals.filter((s) => s.playbookId === c.playbookId && s.day === d);
      const signals = ws.map((s) => synthSignal(world, s, c.playbookHash, "replay"));
      for (const s of signals) events.push({ type: "SignalEmitted", payload: s });
      for (const s of ws) events.push({ type: "OutcomeSettled", payload: synthOutcome(s, { rulerHash: config.rulerHash, profile: "base" }) });
      const day = facts.factsFor(world.dates[d]!, [], { signals, outcomes: new Map(), scoredDays: new Set() }, [c]).playbookDays;
      for (const p of day) events.push({ type: "PlaybookDayScored", payload: p });
    }
  }
  for (const e of events) validateEvent(e);
  return encodeSegment(events, GENESIS_HASH, 1).records;
}

/** The genesis segment with star and fader active (as an earlier activation would have left them). */
function drillGenesis(i: Parameters<typeof genesisEvents>[0]): LedgerEvent[] {
  return genesisEvents(i).map((e) => {
    if (e.type !== "VersionRegistered") return e;
    const scopes = structuredClone(e.payload.scopes);
    for (const n of ACTIVE) {
      const s = scopes[`${LOCAL_PREFIX}${DRILL_PLAYBOOKS[n]}`];
      if (s?.kind !== "playbook") throw new Error(`drill genesis: no scope for ${n}`);
      s.status = "active";
    }
    const v: VersionRegistered = genesisVersion({ scopes, rulerHash: i.config.rulerHash, riskPolicyVersion: i.config.addendum.riskPolicyVersion, effectiveDate: i.effectiveDate });
    return { type: "VersionRegistered", payload: v };
  });
}

/** The draft each scripted proposal submits. */
function draftOf(name: ProposalName): ProposalDraft {
  const s = SCRIPT[name];
  if (s.playbook === null) {
    return {
      scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { priorWeightCapSignals: 1 } },
      hypothesis: { text: "a stale replay prior keeps a decayed playbook funded; capping its weight improves the daily score", direction: "UP", magnitude: null, states: [] },
      basis: { ledgerRefs: [], tags: [], passages: [] },
    };
  }
  return {
    scope: `${LOCAL_PREFIX}${DRILL_PLAYBOOKS[s.playbook]}`, operator: "param_patch", diff: structuredClone(PATCH),
    // Every scripted hypothesis says UP, as a proposer would; `worse` is simply wrong about it.
    hypothesis: { text: `requiring two boards improves ${s.playbook}'s daily score`, direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: ["P0001"] },
    ...(name === "late" ? { preregistration: { minDays: 30, minDiffSignals: 15, maxDays: 60 } } : {}),
  };
}

const SCRIPTED = "scripted";
/** A scripted run: no model, no tokens, no cost. */
function scriptedRecording(input: ProposerInput, inputHash: string, drafts: ProposalDraft[], k: number): Recording {
  return {
    input, drafts,
    run: {
      runId: `scripted-${k}`, role: "PROPOSER", inputHash, presetHash: input.presetHash, harnessVersion: SCRIPTED, requestedModel: SCRIPTED,
      responseModels: null, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0, outcome: "SUBMITTED",
      outputHash: sha256Hex(canonicalJson(drafts)),
    },
  };
}

/** The ledger, verify's result, the scripted names by proposal id, the recorded proposer inputs and the drill's split. */
interface Drill { records: LedgerRecord[]; verifyOk: boolean; names: Map<string, ProposalName>; inputs: ProposerInput[]; split: Split }

function run(seed: number): Drill {
  const config = drillConfig();
  const { world, cfg, variants } = drillWorld(seed, config);
  if (cfg.k !== config.ruler.slotsPerPlaybook) throw new Error(`drill k ${cfg.k} differs from the ruler's ${config.ruler.slotsPerPlaybook} slots`);
  const registry = buildRegistry(BATCH, AVAILABLE_TIERS, config.ruler);
  const ruleVersion = stateRulesVersion(STATE_RULES_V1);
  const genesisDay = CALENDAR[HISTORY_DAYS - 1]!;
  const lock = makeLock(registry, ruleVersion, "drill-e4", genesisDay);
  const compiled = registry.entries.map((e) => {
    if (e.compiled === null) throw new Error(`drill playbook ${e.def.id} did not compile`);
    return e.compiled;
  });
  const dev = devLedger(world, cfg, config, compiled.filter((c) => ACTIVE.some((n) => DRILL_PLAYBOOKS[n] === c.playbookId)));
  const datasetHash = (d: IsoDate): string => sha256Hex(`synth-e4|${seed}|${d}`);
  const split = buildSplit(CALENDAR, {
    ...config.ruler.split, historyStart: CALENDAR[0]!, historyEnd: genesisDay, devFraction: VAL_FIRST / HISTORY_DAYS,
    valFraction: (SEALED_FIRST - VAL_FIRST) / HISTORY_DAYS, embargoTradingDays: 0,
  });
  const vars: SynthVariants = variants;
  const facts = synthFactsSource(world, cfg, { rulerHash: config.rulerHash, profile: config.profile, env: "shadow" }, vars);
  const synthG1 = synthReplayEvidence(world, cfg, [VAL_FIRST, SEALED_FIRST - 1], [SEALED_FIRST, HISTORY_DAYS - 1], config.ruler.stats.screens,
    { variants: vars, replayPriors: devReplayPriors(dev), ruler: config.ruler });
  // Every G1 evidence is archived, so verify never replays sealed data.
  const archive = new Map<string, G1Evidence>();
  const kept = (p: { proposalId: string }, ev: G1Evidence): G1Evidence => {
    archive.set(p.proposalId, structuredClone(ev));
    return ev;
  };
  const replay: ReplayEvidencePort = {
    activationEvidence: (p, def, records, t) => kept(p, synthG1.activationEvidence(p, def, records, t)),
    localEvidence: (p, o, n, records, t, g) => kept(p, synthG1.localEvidence(p, o, n, records, t, g)),
    globalEvidence: (p, v, defs, records, t, g) => kept(p, synthG1.globalEvidence(p, v, defs, records, t, g)),
  };
  const recordings = new Map<string, Recording>();
  const presetHash = sha256Hex("drill-e4 scripted proposer");
  const proposer = (port: ProposerPort): Ports["proposer"] => ({ port, presetHash, requestedModel: SCRIPTED });
  const visibleSignals = synthVisibleSignals(world, vars);
  const ports = (D: IsoDate, port: ProposerPort = scriptedPort(recordings)): Ports => ({
    facts, replay, execution: SHADOW_EXECUTION, split,
    nextTradingDay: (d) => {
      const n = CALENDAR[dayIndex(d) + 1];
      if (n === undefined) throw new Error(`no drill trading day after ${d}`);
      return n;
    },
    prevTradingDay: (d) => CALENDAR[dayIndex(d) - 1] ?? null,
    decisionDayIndex: dayIndex, devLedger: dev, datasetHash: datasetHash(D), visibleSignals,
    g1Archive: (id) => (archive.has(id) ? structuredClone(archive.get(id)!) : null),
    proposer: proposer(port),
  });

  const dir = mkdtempSync(join(tmpdir(), "drill-e4-"));
  try {
    const records: LedgerRecord[] = [];
    const write = (date: IsoDate, events: readonly LedgerEvent[]): void => {
      const last = records.at(-1);
      const seg = encodeSegment(events, last?.hash ?? GENESIS_HASH, (last?.seq ?? 0) + 1);
      writeFileSync(segmentPath(dir, date), seg.text);
      records.push(...seg.records);
    };
    write(genesisDay, drillGenesis({
      registry, lock, config, effectiveDate: genesisDay, stateRuleVersion: ruleVersion, datasetHash: datasetHash(genesisDay), devLedgerHead: devLedgerHead(dev),
    }));
    const pending = new Set(Object.keys(SCRIPT) as ProposalName[]);
    const names = new Map<string, ProposalName>();
    let runs = 0;
    for (let t = HISTORY_DAYS; t < DRILL_DAYS; t++) {
      const D = CALENDAR[t]!, fwd = t - HISTORY_DAYS;
      const due = [...pending].filter((n) => SCRIPT[n].day <= fwd);
      if (due.length > 0) {
        // The CLI's order: capture the day's input (a dry stepDay), record the run, then run the day for real.
        let asked: { inputHash: string; input: ProposerInput } | null = null;
        stepDay(records, D, config, ports(D, { lookup: (inputHash, input) => { asked = { inputHash, input }; return null; } }));
        const a = asked as { inputHash: string; input: ProposerInput } | null;
        if (a !== null) {
          if (proposerInputHash(a.input) !== a.inputHash) throw new Error("drill: captured input does not hash to its key");
          recordings.set(a.inputHash, scriptedRecording(a.input, a.inputHash, due.map(draftOf), runs++));
          for (const n of due) pending.delete(n);
        }
      }
      const events = stepDay(records, D, config, ports(D));
      for (const e of events) {
        if (e.type !== "ProposalSubmitted" || e.payload.proposal.source !== "LLM") continue;
        const p = e.payload.proposal;
        const name = (Object.keys(SCRIPT) as ProposalName[]).find((n) => canonicalJson(draftOf(n).diff) === canonicalJson(p.diff) && draftOf(n).scope === p.scope);
        if (name !== undefined) names.set(p.proposalId, name);
      }
      write(D, events);
    }
    const verified = verifyEvolution(dir, config, (D) => ports(D));
    return { records, verifyOk: verified.ok, names, inputs: [...recordings.values()].map((r) => r.input), split };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Reads the drill result from the ledger. A proposal is named by its scripted name, any other by `<source>:<scope>`.
 * promoted: a G2 PROMOTE followed by its Promotion; rejected: G0 VETO, G1 VETO, G2 REJECT or INSUFFICIENT; deferred: any
 * G2 DEFERRED. llmCalls: LLM runs on the ledger that were not scripted (a real model call would be one).
 */
export function drillE4Result(records: readonly LedgerRecord[], verifyOk: boolean, names: ReadonlyMap<string, string>): DrillE4Result {
  const label = new Map<string, string>();
  for (const r of records) {
    if (r.type !== "ProposalSubmitted") continue;
    const p: Proposal = r.payload.proposal;
    label.set(p.proposalId, names.get(p.proposalId) ?? `${p.source}:${p.scope}`);
  }
  const promoted = new Set<string>(), rejected = new Set<string>(), deferred = new Set<string>();
  for (const r of records) {
    if (r.type === "Promotion") promoted.add(label.get(r.payload.proposalId) ?? r.payload.proposalId);
    if (r.type !== "GateVerdict") continue;
    const v = r.payload, name = label.get(v.proposalId) ?? v.proposalId;
    if ((v.gate === "G0" || v.gate === "G1") && v.outcome === "VETO") rejected.add(name);
    if (v.gate === "G2" && (v.outcome === "REJECT" || v.outcome === "INSUFFICIENT")) rejected.add(name);
    if (v.gate === "G2" && v.outcome === "DEFERRED") deferred.add(name);
  }
  const llmCalls = records.filter((r) => r.type === "LlmRunRecorded" && r.payload.harnessVersion !== SCRIPTED).length;
  const sorted = (s: Set<string>): string[] => [...s].sort();
  return { promoted: sorted(promoted), rejected: sorted(rejected), deferred: sorted(deferred), verifyOk, llmCalls };
}

export function runDrillE4(seed: number): DrillE4Result {
  const d = run(seed);
  return drillE4Result(d.records, d.verifyOk, d.names);
}

/** The full drill ledger and the scripted names (for tests and reports). */
export function runDrillE4Records(seed: number): Drill {
  return run(seed);
}

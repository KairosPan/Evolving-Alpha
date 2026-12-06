// Synthetic runner ports for the E3 and E4 drills (plan Task 13 of each). A SynthWorld (E2 generateWorld) is turned into the
// E0 facts the daily runner consumes: a world signal of day d is emitted on day d − 1, decided on day d with a one-day hold,
// and settled that same day. Synthetic playbook ids are the PlaybookDef ids. A definition emits the world's signals of its
// playbook id, unless `variants` gives its hash its own signals (E4: the challenger signals of E2 pairedVariant, so the
// variant's day scores are pairedVariant's). G1 evidence comes from the E2 day scores of the historical VAL and SEALED days.
// All data here is synthetic.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationConfig, AllocationState, CellEvidence } from "#evaluation/allocation.ts";
import { armDayScore } from "#evaluation/day-score.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { screenAbsolute, screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts, ScreenConfig } from "#evaluation/screens.ts";
import { loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import { dayScores } from "#evaluation/synth.ts";
import type { SynthConfig, SynthSignal, SynthWorld } from "#evaluation/synth.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type {
  Env, HiddenReplayGranted, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, ScopeDef, SealedAccessed, Signal, SlippageProfile,
} from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { FactsSource } from "#evolution/facts.ts";
import { EMPTY_ALLOCATION, sharesFor } from "#evolution/allocation-layer.ts";
import { applyOperator } from "#evolution/operators.ts";
import { GrantError, SealedReuseError, assertHiddenGrant } from "#evolution/replay-evidence.ts";
import type { ReplayEvidencePort } from "#evolution/replay-evidence.ts";

export class SynthFactsError extends Error {}

/** Ruler hash and profile written into synthetic outcomes; the drill passes its config's values. */
export interface SynthOutcomeTags { rulerHash: string; profile: SlippageProfile; env: Env }
const DEFAULT_TAGS: SynthOutcomeTags = { rulerHash: "synth", profile: "base", env: "shadow" };

const RULE_VERSION = stateRulesVersion(STATE_RULES_V1);

/** Signals of a definition by playbook hash (E4): the challenger signals of a pairedVariant. */
export type SynthVariants = ReadonlyMap<string, readonly SynthSignal[]>;

/** The ledger id of a variant's signal: its world id (the code) tagged with the definition, so two definitions never share one. */
export const variantSignalId = (s: SynthSignal, playbookHash: string): string => `${s.signalId}@${playbookHash.slice(0, 12)}`;

/**
 * World signals by `${playbookId}|${day}`, variant signals by `${playbookHash}|${day}`, and every signal by its ledger id
 * (world signals: their world id; variant signals: variantSignalId).
 */
interface WorldIndex {
  byDay: Map<string, SynthSignal[]>; variantByDay: Map<string, SynthSignal[]>; byId: Map<string, SynthSignal>; dayOf: Map<IsoDate, number>;
  variants: SynthVariants;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list === undefined) m.set(k, [v]); else list.push(v);
}

function indexWorld(world: SynthWorld, variants: SynthVariants = new Map()): WorldIndex {
  const byDay = new Map<string, SynthSignal[]>(), variantByDay = new Map<string, SynthSignal[]>(), byId = new Map<string, SynthSignal>();
  for (const s of world.signals) {
    push(byDay, `${s.playbookId}|${s.day}`, s);
    byId.set(s.signalId, s);
  }
  for (const [hash, signals] of variants) {
    for (const s of signals) {
      push(variantByDay, `${hash}|${s.day}`, s);
      byId.set(variantSignalId(s, hash), s);
    }
  }
  return { byDay, variantByDay, byId, dayOf: new Map(world.dates.map((d, k) => [d, k])), variants };
}

/** The synthetic signals a definition emits for world day `day` (its variant's when it has one, else its playbook's). */
function signalsOf(ix: WorldIndex, playbookId: string, playbookHash: string, day: number): SynthSignal[] {
  return ix.variants.has(playbookHash) ? ix.variantByDay.get(`${playbookHash}|${day}`) ?? [] : ix.byDay.get(`${playbookId}|${day}`) ?? [];
}

/** The E0 signal a definition emits for a synthetic signal: a world signal keeps its id, a variant's gets variantSignalId. */
function emitted(world: SynthWorld, ix: WorldIndex, s: SynthSignal, playbookHash: string, env: Env): Signal {
  const sig = synthSignal(world, s, playbookHash, env);
  return ix.variants.has(playbookHash) ? { ...sig, signalId: variantSignalId(s, playbookHash) } : sig;
}

/** The E0 signal of a world signal of day ≥ 1: emitted the day before, decided on its own day, held one day. */
export function synthSignal(world: SynthWorld, s: SynthSignal, playbookHash: string, env: Env): Signal {
  if (s.day < 1) throw new SynthFactsError(`signal ${s.signalId} of day 0 has no signal day`);
  return {
    signalId: s.signalId, playbookId: s.playbookId, playbookHash, code: s.signalId, signalDate: world.dates[s.day - 1]!,
    decisionDate: s.date, priority: s.priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }, state: { state: world.states[s.day - 1]!, ruleVersion: RULE_VERSION },
    snapshotId: `synth:${world.dates[s.day - 1]!}`, env,
  };
}

export function synthOutcome(s: SynthSignal, tags: Pick<SynthOutcomeTags, "rulerHash" | "profile">, signalId: string = s.signalId): Outcome {
  return {
    signalId, rulerHash: tags.rulerHash, profile: tags.profile, status: s.status, fillModel: null, entry: null, exit: null,
    blockedDays: 0, corporateActionFactor: 1, r: s.r, b: null, a: null, tags: [], touchedDates: null,
  };
}

/**
 * Facts of one day D (index t in the world): the state of day t; signals of the emitting definitions for day t + 1; the
 * outcomes of pending signals decided on D; day scores (E2 playbookDayScore, k = cfg.k) of every playbook with a pending
 * signal decided on D or that emitted the day before. No rejections and no reference-pool days.
 */
export function synthFactsSource(world: SynthWorld, cfg: SynthConfig, tags: SynthOutcomeTags = DEFAULT_TAGS, variants: SynthVariants = new Map()): FactsSource {
  const ix = indexWorld(world, variants);
  return {
    factsFor(date, emitting, pending, prevEmitting) {
      const t = ix.dayOf.get(date);
      if (t === undefined) throw new SynthFactsError(`${date} is not a day of the synthetic world`);
      const state = world.states[t]!;
      const label = { date, state, candidate: state, ruleVersion: RULE_VERSION };

      const signals: Signal[] = [];
      for (const c of [...emitting].sort((a, b) => (a.playbookHash < b.playbookHash ? -1 : a.playbookHash > b.playbookHash ? 1 : 0))) {
        for (const s of signalsOf(ix, c.playbookId, c.playbookHash, t + 1)) signals.push(emitted(world, ix, s, c.playbookHash, tags.env));
      }

      const decided = pending.signals.filter((s) => s.decisionDate === date);
      const outcomes: Outcome[] = [];
      const known = new Map(pending.outcomes);
      for (const s of decided) {
        if (known.has(s.signalId)) continue;
        const w = ix.byId.get(s.signalId);
        if (w === undefined) throw new SynthFactsError(`pending signal ${s.signalId} is not in the synthetic world`);
        const o = synthOutcome(w, tags, s.signalId);
        outcomes.push(o);
        known.set(s.signalId, o);
      }

      const owed = new Map<string, { playbookId: string; signals: Signal[] }>();
      for (const s of decided) {
        const e = owed.get(s.playbookHash) ?? { playbookId: s.playbookId, signals: [] };
        e.signals.push(s);
        owed.set(s.playbookHash, e);
      }
      if (t > 0) for (const c of prevEmitting) if (!owed.has(c.playbookHash)) owed.set(c.playbookHash, { playbookId: c.playbookId, signals: [] });
      const playbookDays: PlaybookDayScore[] = [];
      for (const hash of [...owed.keys()].sort()) {
        if (pending.scoredDays.has(`${hash}|${date}`)) continue;
        const { playbookId, signals: sigs } = owed.get(hash)!;
        const d = playbookDayScore(sigs, known, cfg.k);
        if (d.status === "PENDING") continue;
        playbookDays.push({ playbookId, playbookHash: hash, decisionDate: date, profile: tags.profile, status: d.status, score: d.score, selected: d.selected });
      }
      return { date, label, signals, rejected: [], outcomes, playbookDays, referenceDays: [] };
    },
  };
}

/**
 * The signals a definition emits on the given signal days (stepDay's visibleSignals port, for the testability λ of a
 * proposal): the synthetic signals of the next world day, as the facts source would emit them.
 */
export function synthVisibleSignals(world: SynthWorld, variants: SynthVariants = new Map()): (def: CompiledPlaybook, signalDays: readonly IsoDate[]) => Signal[] {
  const ix = indexWorld(world, variants);
  return (def, signalDays) => signalDays.flatMap((t) => {
    const k = ix.dayOf.get(t);
    if (k === undefined) throw new SynthFactsError(`${t} is not a day of the synthetic world`);
    return signalsOf(ix, def.playbookId, def.playbookHash, k + 1).map((x) => emitted(world, ix, x, def.playbookHash, "replay"));
  });
}

const againstZero = (days: readonly DailyScore[]): Pair =>
  ({ challenger: [...days], incumbent: days.map((d) => ({ date: d.date, score: 0, complete: true })) });

/**
 * G1 evidence from the synthetic history. `valDays` and `sealedDays` are inclusive world-day ranges.
 * - Activation (E3): E2 dayScores of the proposal's playbook against 0; screens are E2 screenAbsolute over the validation
 *   scores and the selected signals' fills.
 * - Local (E4): the new definition's day scores against the old one's (a variant's are E2 pairedVariant's, from its
 *   signals in `extra.variants`; a retirement scores 0); relative screens.
 * - Global (E4, allocation_config_patch only): the allocation arm replayed with the proposed config against the arm with
 *   the config in force, over the active playbooks (armOver); relative screens.
 * Not in the plan's signature: `screens` (defaults to the calibrated r1 screens) and `extra`. The synthetic world has no
 * parameter neighbours, no conservative cost profile and no forward sealed days, so neighborMeans is empty and the
 * conservative series equals the base one. Sealed data is read once per proposal; the access is dated on the runner day of
 * the records. `heads` hash the two series so an archive can be checked.
 */
export function synthReplayEvidence(world: SynthWorld, cfg: SynthConfig, valDays: [number, number], sealedDays: [number, number],
  screens: ScreenConfig = loadCalibratedOrInitial().stats.screens, extra: SynthEvidenceExtra = {}): ReplayEvidencePort {
  const ix = indexWorld(world, extra.variants);
  const range = (series: readonly DailyScore[], [a, b]: [number, number]) => series.slice(a, b + 1);
  return {
    activationEvidence(p, def: CompiledPlaybook, records, trialIndex) {
      if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
        throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
      }
      if (p.newDef.kind !== "playbook" || p.newDef.playbookHash !== def.playbookHash) {
        throw new SynthFactsError(`proposal ${p.proposalId} does not activate ${def.playbookId}`);
      }
      const started = records.findLast((r) => r.type === "SegmentStarted");
      if (started?.type !== "SegmentStarted") throw new SynthFactsError("G1 needs the runner day's SegmentStarted");
      const all = ix.variants.has(def.playbookHash) ? daysOf(ix, cfg, def.playbookId, def.playbookHash).map((d) => d.score) : dayScores(world, def.playbookId, cfg.k);
      const val = range(all, valDays), sealed = range(all, sealedDays);

      // Counts and screens over the selected signals of the validation days.
      let signals = 0, filled = 0, unfillable = 0;
      for (let d = Math.max(1, valDays[0]); d <= valDays[1]; d++) {
        const sigs = signalsOf(ix, def.playbookId, def.playbookHash, d).map((s) => emitted(world, ix, s, def.playbookHash, "replay"));
        const outcomes = new Map(sigs.map((s) => [s.signalId, synthOutcome(ix.byId.get(s.signalId)!, DEFAULT_TAGS, s.signalId)]));
        for (const id of playbookDayScore(sigs, outcomes, cfg.k).selected) {
          signals++;
          const st = outcomes.get(id)!.status;
          if (st === "FILLED") filled++;
          else if (st === "UNFILLABLE") unfillable++;
        }
      }
      const valPair = againstZero(val);
      // Per-state pairs: a decision day takes the state of its signal day (the day before), as the replay port does.
      const stateOf = (k: number) => world.states[Math.max(0, valDays[0] + k - 1)]!;
      const byState = [...new Set(val.map((_, k) => stateOf(k)))].sort()
        .map((state) => ({ state, ...againstZero(val.filter((_, k) => stateOf(k) === state)) }));
      const sealedAccess: SealedAccessed = {
        proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [[world.dates[sealedDays[0]]!, world.dates[sealedDays[1]]!]],
        date: started.payload.date,
      };
      const input = {
        val: valPair, valConservative: againstZero(val), sealed: [againstZero(sealed)], trialIndex, neighborMeans: [], byState,
        screens: screenAbsolute({
          violations: 0, scores: val.flatMap((d) => (d.complete && d.score !== null ? [d.score] : [])), exposure: { filled, unfillable, exitBlocked: 0 },
        }, screens),
        valCounts: { days: val.filter((d) => d.complete).length, signals, filled, unfillable },
      };
      const heads = { "synth-val": sha256Hex(canonicalJson(val)), "synth-sealed": sha256Hex(canonicalJson(sealed)) };
      return { input, sealedAccess, ledgers: [], heads };
    },
    localEvidence(p, oldDef, newDef, records, trialIndex, grant) {
      refuseReuse(p, records);
      const retire = p.newDef.kind === "playbook" && p.newDef.status === "retired";
      checkGrant(p, grant, retire ? [oldDef.playbookHash] : [oldDef.playbookHash, newDef.playbookHash]);
      const old = daysOf(ix, cfg, oldDef.playbookId, oldDef.playbookHash);
      const neu = retire ? null : daysOf(ix, cfg, newDef.playbookId, newDef.playbookHash);
      /** New against old on the world days of `[a, b]`; a retirement scores the new side 0 and selects nothing. */
      const pairOn = ([a, b]: [number, number]) => {
        const inc = old.slice(a, b + 1), chg = neu === null ? null : neu.slice(a, b + 1);
        return {
          pair: { challenger: chg === null ? inc.map((d) => ({ date: d.score.date, score: 0, complete: true })) : chg.map((d) => d.score), incumbent: inc.map((d) => d.score) },
          challengerSelected: chg === null ? [] : chg.flatMap((d) => d.selected), incumbentSelected: inc.flatMap((d) => d.selected),
        };
      };
      const val = pairOn(valDays), sealed = pairOn(sealedDays);
      const ce = exposureOfSignals(val.challengerSelected), ie = exposureOfSignals(val.incumbentSelected);
      const input = {
        val: val.pair, valConservative: val.pair, sealed: [sealed.pair], trialIndex, neighborMeans: [],
        byState: byStateOf(world, valDays, val.pair),
        screens: screenRelative({
          violations: 0, challenger: usable(val.pair.challenger), incumbent: usable(val.pair.incumbent),
          challengerExposure: ce.exposure, incumbentExposure: ie.exposure,
        }, screens),
        valCounts: { days: val.pair.challenger.filter((d) => d.complete).length, signals: ce.signals, filled: ce.exposure.filled, unfillable: ce.exposure.unfillable },
      };
      const heads = { "synth-val": sha256Hex(canonicalJson(val.pair)), "synth-sealed": sha256Hex(canonicalJson(sealed.pair)) };
      return { input, sealedAccess: sealedAccessOf(world, p, sealedDays, records), ledgers: [], heads };
    },
    globalEvidence(p, version, defs, records, trialIndex, grant) {
      refuseReuse(p, records);
      if (p.operator !== "allocation_config_patch") throw new SynthFactsError(`proposal ${p.proposalId}: the synthetic world models allocation_config_patch only`);
      if (extra.ruler === undefined) throw new SynthFactsError("global evidence needs the drill's ruler");
      const applied = applyOperator(p, version, defs, extra.ruler);
      if (applied.stored === null || canonicalJson(applied.newDef) !== canonicalJson(p.newDef)) {
        throw new SynthFactsError(`proposal ${p.proposalId}: newDef does not match the diff applied to version ${version.versionId}`);
      }
      const allocScope = version.scopes.allocation_config;
      if (allocScope?.kind !== "allocation_config") throw new SynthFactsError(`version ${version.versionId} has no allocation_config scope`);
      const active = Object.values(version.scopes)
        .filter((d): d is Extract<ScopeDef, { kind: "playbook" }> => d.kind === "playbook" && d.status === "active")
        .sort((a, b) => (a.playbookId < b.playbookId ? -1 : a.playbookId > b.playbookId ? 1 : 0));
      checkGrant(p, grant, active.map((d) => d.playbookHash));
      const members: ArmMember[] = active.map((d) => ({
        playbookId: d.playbookId, playbookHash: d.playbookHash, family: defs.playbook(d.playbookHash).def.family,
        allowed: [...defs.playbook(d.playbookHash).def.allowedStates], days: daysOf(ix, cfg, d.playbookId, d.playbookHash),
      }));
      const priors = extra.replayPriors ?? new Map();
      const oldConfig = defs.allocationConfig(allocScope.configHash), newConfig = applied.stored.body as AllocationConfig;
      const segment = (range: [number, number]) => {
        const inc = armOver(world, members, oldConfig, priors, range), chg = armOver(world, members, newConfig, priors, range);
        return { pair: { challenger: chg.scores, incumbent: inc.scores }, challengerSelected: chg.selected, incumbentSelected: inc.selected };
      };
      const val = segment(valDays), sealed = segment(sealedDays);
      const ce = exposureOfSignals(val.challengerSelected), ie = exposureOfSignals(val.incumbentSelected);
      const input = {
        val: val.pair, valConservative: val.pair, sealed: [sealed.pair], trialIndex, neighborMeans: [],
        byState: byStateOf(world, valDays, val.pair),
        screens: screenRelative({
          violations: 0, challenger: usable(val.pair.challenger), incumbent: usable(val.pair.incumbent),
          challengerExposure: ce.exposure, incumbentExposure: ie.exposure,
        }, screens),
        valCounts: { days: val.pair.challenger.filter((d) => d.complete).length, signals: ce.signals, filled: ce.exposure.filled, unfillable: ce.exposure.unfillable },
      };
      const heads = { "synth-val": sha256Hex(canonicalJson(val.pair)), "synth-sealed": sha256Hex(canonicalJson(sealed.pair)) };
      return { input, sealedAccess: sealedAccessOf(world, p, sealedDays, records), ledgers: [], heads };
    },
  };
}

/**
 * E4 additions to the synthetic evidence port: variant signals by hash, the replay priors the live allocation layer uses
 * (devReplayPriors of the development ledger; the synthetic global evidence replays with them so G1 and the forward arms
 * see the same layer), and the ruler (applyOperator rebuilds an allocation patch's config with it).
 */
export interface SynthEvidenceExtra { variants?: SynthVariants; replayPriors?: ReadonlyMap<string, { mean: number; n: number }>; ruler?: RulerV1 }

function refuseReuse(p: Proposal, records: readonly LedgerRecord[]): void {
  if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
    throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
  }
}

/** The grant must be this proposal's and cover every definition replayed (as the store port checks). */
function checkGrant(p: Proposal, grant: HiddenReplayGranted, hashes: readonly string[]): void {
  assertHiddenGrant(grant);
  if (grant.proposalId !== p.proposalId) throw new GrantError(`grant ${grant.grantId} belongs to ${grant.proposalId}, not ${p.proposalId}`);
  const missing = hashes.filter((h) => !grant.playbookHashes.includes(h));
  if (missing.length > 0) throw new GrantError(`grant ${grant.grantId} does not cover ${missing.join(", ")}`);
}

function sealedAccessOf(world: SynthWorld, p: Proposal, sealedDays: [number, number], records: readonly LedgerRecord[]): SealedAccessed {
  const started = records.findLast((r) => r.type === "SegmentStarted");
  if (started?.type !== "SegmentStarted") throw new SynthFactsError("G1 needs the runner day's SegmentStarted");
  return { proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [[world.dates[sealedDays[0]]!, world.dates[sealedDays[1]]!]], date: started.payload.date };
}

const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));

/** Per-state pairs: a decision day takes the state of its signal day (the day before), as the replay port does. */
function byStateOf(world: SynthWorld, [a]: [number, number], pair: Pair): (Pair & { state: MarketState })[] {
  const stateOf = (k: number): MarketState => world.states[Math.max(0, a + k - 1)]!;
  return [...new Set(pair.challenger.map((_, k) => stateOf(k)))].sort()
    .map((state) => ({ state, challenger: pair.challenger.filter((_, k) => stateOf(k) === state), incumbent: pair.incumbent.filter((_, k) => stateOf(k) === state) }));
}

/** A definition's E2 day score of a world day, the synthetic signals it selected (k slots) and every signal it emitted. */
interface SynthDay { score: DailyScore; selected: SynthSignal[]; all: SynthSignal[] }

function daysOf(ix: WorldIndex, cfg: SynthConfig, playbookId: string, playbookHash: string): SynthDay[] {
  const out: SynthDay[] = [];
  for (const [date, day] of ix.dayOf) {
    const synth = signalsOf(ix, playbookId, playbookHash, day);
    // Ledger shape as E2 scoreDays builds it (code = world id), so selection and score are E2's.
    const sigs: Signal[] = synth.map((x) => ({
      signalId: x.signalId, playbookId, playbookHash, code: x.signalId, signalDate: date, decisionDate: date, priority: x.priority,
      entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
      state: { state: x.state, ruleVersion: RULE_VERSION }, snapshotId: "synth", env: "replay",
    }));
    const outcomes = new Map(synth.map((x) => [x.signalId, synthOutcome(x, DEFAULT_TAGS)]));
    const r = playbookDayScore(sigs, outcomes, cfg.k);
    const byId = new Map(synth.map((x) => [x.signalId, x]));
    out[day] = {
      score: r.status === "SCORED" ? { date, score: r.score, complete: true } : { date, score: null, complete: false },
      selected: r.selected.map((id) => byId.get(id)!), all: synth,
    };
  }
  return out;
}

function exposureOfSignals(selected: readonly SynthSignal[]): { signals: number; exposure: ExposureCounts } {
  return {
    signals: selected.length,
    exposure: { filled: selected.filter((x) => x.status === "FILLED").length, unfillable: selected.filter((x) => x.status === "UNFILLABLE").length, exitBlocked: 0 },
  };
}

interface ArmMember { playbookId: string; playbookHash: string; family: string; allowed: MarketState[]; days: SynthDay[] }

/**
 * An allocation arm replayed over world days `[a, b]` with `config` (E2 cellPosteriors + nextAllocation, as the live layer
 * and the store port do): the table starts empty at a; the table for day D + 1 uses the FILLED results of every signal of
 * the members decided on or before D in the segment, in signal order, with the replay priors of each member's hash. Arm
 * day scores are E2 armDayScore of the members' day scores at the table's shares in the state of the signal day.
 */
function armOver(world: SynthWorld, members: readonly ArmMember[], config: AllocationConfig, priors: ReadonlyMap<string, { mean: number; n: number }>,
  [a, b]: [number, number]): { scores: DailyScore[]; selected: SynthSignal[] } {
  const allowed: Record<string, MarketState[]> = {};
  for (const m of members) allowed[m.playbookId] = m.allowed;
  const returns = new Map<string, { member: ArmMember; state: MarketState; returns: number[]; seqs: number[] }>();
  let seq = 0, table: AllocationState = EMPTY_ALLOCATION;
  const scores: DailyScore[] = [], selected: SynthSignal[] = [];
  for (let D = a; D <= b; D++) {
    if (D > a) {
      // Results known at the close of D − 1: every signal (selected or not) the members decided on D − 1.
      for (const m of members) {
        for (const x of m.days[D - 1]!.all) {
          if (x.status !== "FILLED" || x.r === null) continue;
          const key = `${m.playbookId}|${x.state}`;
          const c = returns.get(key) ?? { member: m, state: x.state, returns: [], seqs: [] };
          c.returns.push(x.r);
          c.seqs.push(seq++);
          returns.set(key, c);
        }
      }
      const evidence: CellEvidence[] = [];
      for (const m of members) for (const st of m.allowed) if (!returns.has(`${m.playbookId}|${st}`)) returns.set(`${m.playbookId}|${st}`, { member: m, state: st, returns: [], seqs: [] });
      for (const key of [...returns.keys()].sort()) {
        const c = returns.get(key)!, prior = priors.get(`${c.member.playbookHash}|${c.state}`);
        const e: CellEvidence = { playbookId: c.member.playbookId, family: c.member.family, state: c.state, returns: c.returns, seqs: c.seqs };
        evidence.push(prior === undefined ? e : { ...e, replayPrior: { mean: prior.mean, n: prior.n } });
      }
      table = nextAllocation(table, cellPosteriors(evidence, config), allowed, config);
    }
    const state = world.states[Math.max(0, D - 1)]!;
    const components = members.flatMap((m) => {
      const share = sharesFor(table, m.playbookId, state);
      if (!(share > 0)) return [];
      const d = m.days[D]!;
      return [{ playbookId: m.playbookId, share, day: { status: d.score.complete ? "SCORED" as const : "INCOMPLETE" as const, score: d.score.score, selected: [] }, picked: d.selected }];
    });
    const r = armDayScore(components);
    scores.push({ date: world.dates[D]!, score: r.status === "SCORED" ? r.score : null, complete: r.status === "SCORED" });
    for (const c of components) selected.push(...c.picked);
  }
  return { scores, selected };
}

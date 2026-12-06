// Statistical-property scenarios of design §17: S1–S6, S10, S11 (E2 Task 9).
// Every scenario is deterministic: repetition i uses SEEDS[id] + i, from which all sub-seeds of that repetition are drawn
// in a fixed order. The synthetic world is one playbook in one market state (the gates are state-agnostic), K = 2 slots,
// Poisson(3) signals per day, 10% unfillable, cell sd / same-day correlation / tails from the magnitudes.
// The gates see the real §8.6 screens (screenRelative against the versioned opponent), not PASS (spec revision 2026-11-28 §8 step 9).
import type { IsoDate } from "#data/types.ts";
import type { MarketState } from "#ledger/types.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationState } from "#evaluation/allocation.ts";
import { g1Decide, g2Decide, observationDecide } from "#evaluation/decide.ts";
import type { G2Config, ObservationConfig, Prediction } from "#evaluation/decide.ts";
import { runMonitor } from "#evaluation/monitors.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { mulberry32 } from "#evaluation/prng.ts";
import { screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts, ScreenConfig, ScreenResult } from "#evaluation/screens.ts";
import { boundarySchedule } from "#evaluation/sequential.ts";
import { dayExposure, dayScores, generateWorld, pairedVariant, unitT } from "#evaluation/synth.ts";
import type { SynthConfig, SynthPlaybook, SynthSignal, SynthWorld, VariantSpec } from "#evaluation/synth.ts";
import {
  BASE_MAGNITUDES, FALSE_PROMOTIONS_PER_QUARTER_MAX, FLIP_MIN_SUCCESS, FLIP_WITHIN_SIGNALS, MISSING_MIN_PAUSED_SHARE, MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX, POWER_MONOTONE_SLACK, REPS,
  SCOPES_PER_QUARTER, SEEDS, TARGET_ALPHA,
  rateTolerance,
} from "./criteria.ts";
import type { Calibratable, Profile, ScenarioResult } from "./criteria.ts";

type Magnitudes = typeof BASE_MAGNITUDES;

export interface PowerRow {
  mode: "NO_REPLAY" | "WITH_REPLAY"; deltaPerSignal: number; diffSignalsPerDay: number;
  pPromote: number; medianDays: number | null; pReject: number; pInsufficient: number;
}

const STATE: MarketState = "EXPANSION";
export const PB = "p";
export const K = 2;
export const LAMBDA = 3;
const UNFILLABLE_SHARE = 0.1;
const START: IsoDate = "2030-01-01";
export const VAL_DAYS = 550;
const SEALED_DAYS = 330;
const CONSERVATIVE_COST = 0.0005;
const AA_SLOT_SHARE = 0.5;

// ---------- helpers ----------

/** A stream of 32-bit sub-seeds derived from one repetition seed. */
function seeder(seed: number): () => number {
  const r = mulberry32(seed);
  return () => Math.floor(r() * 4294967296);
}

export function playbook(m: Magnitudes, id: string, mean: number, signalsPerDay: number, missingShare = 0): SynthPlaybook {
  return {
    id, family: "F", signalsPerDay, cells: { [STATE]: { mean, sd: m.signalSd } }, unfillableShare: UNFILLABLE_SHARE, missingShare,
    decayHalfLifeDays: null, reversal: null,
  };
}

export function worldConfig(m: Magnitudes, days: number, playbooks: readonly SynthPlaybook[]): SynthConfig {
  return { days, startDate: START, states: [STATE], transition: [[1]], initialState: STATE, playbooks, tailDf: m.tailDf, sameDayRho: m.sameDayRho, k: K };
}

/** E[min(N, k)] for N ~ Poisson(λ): the expected number of selected signals per day. */
function expectedSelected(lambda: number, k: number): number {
  let p = Math.exp(-lambda), below = 0, acc = 0;
  for (let n = 0; n < k; n++) { acc += n * p; below += p; p *= lambda / (n + 1); }
  return acc + k * (1 - below);
}

/** The first n days of a world. pairedVariant consumes its generator day by day, so on a prefix it reproduces the prefix. */
function prefixWorld(w: SynthWorld, n: number): SynthWorld {
  return { dates: w.dates.slice(0, n), states: w.states.slice(0, n), factors: w.factors.slice(0, n), signals: w.signals.filter((s) => s.day < n) };
}

function counts(w: SynthWorld, n: number): { signals: number; filled: number; unfillable: number } {
  let signals = 0, filled = 0, unfillable = 0;
  for (const s of w.signals) {
    if (s.day >= n) continue;
    signals++;
    if (s.status === "FILLED") filled++;
    else if (s.status === "UNFILLABLE") unfillable++;
  }
  return { signals, filled, unfillable };
}

interface Segment {
  cfg: SynthConfig; world: SynthWorld; variant: VariantSpec; challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number;
  challengerSignals: SynthSignal[];
}

/** The engine's `usable`: complete days with a score. */
const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));

/** Exposure summed over the first n days, from per-day counts (prefix sums, so each look is O(1)). */
function exposurePrefix(perDay: readonly ExposureCounts[]): (n: number) => ExposureCounts {
  const f = [0], u = [0];
  for (const e of perDay) { f.push(f.at(-1)! + e.filled); u.push(u.at(-1)! + e.unfillable); }
  return (n) => ({ filled: f[Math.min(n, perDay.length)]!, unfillable: u[Math.min(n, perDay.length)]!, exitBlocked: 0 });
}

/**
 * Design §8.6 screens against a versioned opponent (not cash), as the engine applies them: screenRelative on the usable day
 * scores and the selected signals' exposure of the first t days. Spec revision 2026-11-28 §8 step 9: the E2 scenarios run
 * with the screens instead of PASS.
 */
export function relativeScreensAt(screens: ScreenConfig, ch: readonly DailyScore[], inc: readonly DailyScore[],
  chExp: readonly ExposureCounts[], incExp: readonly ExposureCounts[]): (t: number) => ScreenResult {
  const ce = exposurePrefix(chExp), ie = exposurePrefix(incExp);
  return (t) => screenRelative({
    violations: 0, challenger: usable(ch.slice(0, t)), incumbent: usable(inc.slice(0, t)), challengerExposure: ce(t), incumbentExposure: ie(t),
  }, screens);
}

function segmentScreensAt(screens: ScreenConfig, seg: Segment): (t: number) => ScreenResult {
  return relativeScreensAt(screens, seg.challenger, seg.incumbent,
    dayExposure(seg.world.dates, seg.challengerSignals, PB, K), dayExposure(seg.world.dates, seg.world.signals, PB, K));
}

/** One independently generated paired segment: incumbent cell mean 0, challenger = pairedVariant with the given spec. */
function pairedSegment(m: Magnitudes, days: number, v: Omit<VariantSpec, "seed">, worldSeed: number, variantSeed: number, missingShare = 0): Segment {
  const cfg = worldConfig(m, days, [playbook(m, PB, 0, LAMBDA, missingShare)]);
  const world = generateWorld(cfg, worldSeed);
  const variant: VariantSpec = { ...v, seed: variantSeed };
  return { cfg, world, variant, ...pairedVariant(world, PB, cfg, variant) };
}

function segmentDiffSignalsAt(seg: Segment): (t: number) => number {
  return (t) => pairedVariant(prefixWorld(seg.world, t), PB, seg.cfg, seg.variant).diffSignals;
}

type Final = "PROMOTE" | "REJECT" | "INSUFFICIENT" | "PAUSED" | "VETO";
interface Outcome { verdict: Final; day: number }

/**
 * Calls g2Decide every checkInterval calendar days (on the look-day calendar) until a conclusion or maxDays.
 * Reaching maxDays without one (only possible when excluded days shift the decision-day count) is recorded as INSUFFICIENT.
 */
function runG2(pair: { challenger: readonly DailyScore[]; incumbent: readonly DailyScore[] }, cfg: G2Config,
  diffSignalsAt: (t: number) => number, screensAt: (t: number) => ScreenResult, behaviour?: { prediction: Prediction; world: SynthWorld }): Outcome {
  for (const { day: t } of boundarySchedule(cfg.maxDays, cfg.checkInterval, cfg.alpha)) {
    // g2Decide reads diffSignals only past minDays and only against minDiffSignals; when it cannot matter it is not computed.
    const diffSignals = cfg.minDiffSignals > 0 && t >= cfg.minDays ? diffSignalsAt(t) : 0;
    let observed: { signalsPerDay: number; fillRate: number } | undefined;
    if (behaviour !== undefined) {
      const c = counts(behaviour.world, t);
      const denom = c.filled + c.unfillable;
      observed = { signalsPerDay: c.signals / t, fillRate: denom > 0 ? c.filled / denom : 0 };
    }
    const d = g2Decide({
      challenger: pair.challenger.slice(0, t), incumbent: pair.incumbent.slice(0, t), diffSignals, screens: screensAt(t),
      prediction: behaviour?.prediction, observed,
    }, cfg);
    if (d.verdict !== "CONTINUE") return { verdict: d.verdict, day: t };
  }
  return { verdict: "INSUFFICIENT", day: cfg.maxDays };
}

function noReplay(c: Calibratable, m: Magnitudes, v: Omit<VariantSpec, "seed">, next: () => number, missingShare = 0): Outcome {
  const seg = pairedSegment(m, c.stats.g2NoReplay.maxDays, v, next(), next(), missingShare);
  return runG2(seg, c.stats.g2NoReplay, segmentDiffSignalsAt(seg), segmentScreensAt(c.stats.screens, seg));
}

/**
 * G1 on independent validation (550 d) and sealed (330 d) segments, then, if it passes, G2 WITH_REPLAY on an independent
 * forward segment. All six sub-seeds are drawn up front so the forward segment is generated only when needed.
 */
function withReplay(c: Calibratable, m: Magnitudes, v: Omit<VariantSpec, "seed">, trialIndex: number, next: () => number): Outcome {
  const [vw, vv, sw, sv, fw, fv] = [next(), next(), next(), next(), next(), next()];
  const val = pairedSegment(m, VAL_DAYS, v, vw, vv);
  const sealed = pairedSegment(m, SEALED_DAYS, v, sw, sv);
  const conservative = val.challenger.map((d) => (d.score === null ? d : { ...d, score: d.score - CONSERVATIVE_COST }));
  const g1 = g1Decide({
    val: { challenger: val.challenger, incumbent: val.incumbent },
    valConservative: { challenger: conservative, incumbent: val.incumbent },
    sealed: [{ challenger: sealed.challenger, incumbent: sealed.incumbent }],
    trialIndex, neighborMeans: [], byState: [], screens: segmentScreensAt(c.stats.screens, val)(VAL_DAYS),
    valCounts: { days: VAL_DAYS, ...counts(val.world, VAL_DAYS) },
  }, c.stats.g1);
  if (g1.verdict === "VETO") return { verdict: "VETO", day: 0 };
  const fwd = pairedSegment(m, c.stats.g2WithReplay.maxDays, v, fw, fv);
  return runG2(fwd, c.stats.g2WithReplay, segmentDiffSignalsAt(fwd), segmentScreensAt(c.stats.screens, fwd), { prediction: g1.prediction!, world: fwd.world });
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const h = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[h]! : (s[h - 1]! + s[h]!) / 2;
}

const round = (x: number): number => Math.round(x * 1e6) / 1e6;
const orNone = (x: number | null): number | string => (x === null ? "none" : x);

// ---------- S1 A/A ----------

export function s1AA(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S1"]!, RL = REPS[p]["S1_literal"]!, seed = SEEDS["S1"]!;
  const aa = { diffSlotShare: AA_SLOT_SHARE, deltaPerSignal: 0 };
  let nr = 0, wr = 0, vetoes = 0;
  for (let i = 0; i < R; i++) {
    const next = seeder(seed + i);
    if (noReplay(c, m, aa, next).verdict === "PROMOTE") nr++;
    const o = withReplay(c, m, aa, 1, next);
    if (o.verdict === "PROMOTE") wr++;
    if (o.verdict === "VETO") vetoes++;
  }
  // Literal A/A: the challenger is the incumbent (no slot differs), so every daily diff is exactly 0.
  const literal = { diffSlotShare: 0, deltaPerSignal: 0 };
  let literalPromotions = 0;
  for (let i = 0; i < RL; i++) {
    const next = seeder(seed + i);
    if (noReplay(c, m, literal, next).verdict === "PROMOTE") literalPromotions++;
    if (withReplay(c, m, literal, 1, next).verdict === "PROMOTE") literalPromotions++;
  }
  const tol = rateTolerance(TARGET_ALPHA, R);
  const noReplayRate = nr / R, withReplayRate = wr / R;
  return {
    id: "S1", seed, reps: R,
    pass: noReplayRate <= TARGET_ALPHA + tol && withReplayRate <= TARGET_ALPHA + tol && literalPromotions === 0,
    metrics: {
      noReplayRate, withReplayRate, g1PassRate: (R - vetoes) / R, limit: round(TARGET_ALPHA + tol),
      literalPromotions, literalReps: RL,
    },
  };
}

// ---------- S2 batch null ----------

export function s2BatchNull(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S2"]!, seed = SEEDS["S2"]!;
  const J = c.stats.trials.quarterlyBudget;
  const aa = { diffSlotShare: AA_SLOT_SHARE, deltaPerSignal: 0 };
  const metrics: Record<string, number | string> = {};
  let sum = 0;
  for (let j = 1; j <= J; j++) {
    let promoted = 0;
    // Proposal index i runs over all J·R proposals, so every proposal has its own seed.
    for (let r = 0; r < R; r++) {
      if (withReplay(c, m, aa, j, seeder(seed + (j - 1) * R + r)).verdict === "PROMOTE") promoted++;
    }
    metrics[`P${j}`] = promoted / R;
    sum += promoted / R;
  }
  const expected = SCOPES_PER_QUARTER * sum;
  metrics["expectedFalsePerQuarter"] = round(expected);
  metrics["limit"] = FALSE_PROMOTIONS_PER_QUARTER_MAX;
  metrics["proposals"] = J * R;
  return { id: "S2", seed, reps: R, pass: expected <= FALSE_PROMOTIONS_PER_QUARTER_MAX, metrics };
}

// ---------- S3 power ----------

export const POWER_DELTAS: readonly number[] = [0.005, 0.01, 0.02, 0.03];
export const POWER_DIFF_SIGNALS_PER_DAY: readonly number[] = [0.5, 1, 2];

export function s3Power(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult & { table: PowerRow[] } {
  const R = REPS[p]["S3"]!, seed = SEEDS["S3"]!;
  const table: PowerRow[] = [];
  let worstDrop = -Infinity;
  for (const mode of ["NO_REPLAY", "WITH_REPLAY"] as const) {
    for (const freq of POWER_DIFF_SIGNALS_PER_DAY) {
      // diffSignals = 2 × swapped slots, swapped ≈ diffSlotShare × E[selected per day].
      const diffSlotShare = freq / (2 * expectedSelected(LAMBDA, K));
      let previous: number | null = null;
      for (const deltaPerSignal of POWER_DELTAS) {
        let promote = 0, reject = 0, insufficient = 0;
        const days: number[] = [];
        // Common random numbers: repetition i uses the same seed in every cell.
        for (let i = 0; i < R; i++) {
          const next = seeder(seed + i);
          const v = { diffSlotShare, deltaPerSignal };
          const o = mode === "NO_REPLAY" ? noReplay(c, m, v, next) : withReplay(c, m, v, 1, next);
          if (o.verdict === "PROMOTE") { promote++; days.push(o.day); }
          else if (o.verdict === "REJECT" || o.verdict === "VETO") reject++;
          else if (o.verdict === "INSUFFICIENT") insufficient++;
        }
        const pPromote = promote / R;
        if (previous !== null) worstDrop = Math.max(worstDrop, previous - pPromote);
        previous = pPromote;
        table.push({ mode, deltaPerSignal, diffSignalsPerDay: freq, pPromote, medianDays: median(days), pReject: reject / R, pInsufficient: insufficient / R });
      }
    }
  }
  return {
    id: "S3", seed, reps: R, pass: worstDrop <= POWER_MONOTONE_SLACK, table,
    metrics: { worstMonotoneDrop: round(worstDrop), slack: POWER_MONOTONE_SLACK, rows: table.length },
  };
}

// ---------- S4 forced promotion of a negative effect ----------

export const FORCED_DELTAS: readonly number[] = [0, -0.005, -0.01, -0.02];

/** Runs observationDecide at each look of the observation period, stopping at the first ROLLBACK or PAUSED; day = days observed. */
function observe(newDef: readonly DailyScore[], prevDef: readonly DailyScore[], cfg: ObservationConfig): { verdict: "ROLLBACK" | "PASSED" | "PAUSED"; day: number } {
  for (const { day: t } of boundarySchedule(cfg.days, cfg.checkInterval, cfg.alpha)) {
    const r = observationDecide(newDef.slice(0, t), prevDef.slice(0, t), cfg);
    if (r.verdict === "ROLLBACK" || r.verdict === "PAUSED") return { verdict: r.verdict, day: t };
  }
  return { verdict: "PASSED", day: cfg.days };
}

export function s4ForcedNegative(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S4"]!, seed = SEEDS["S4"]!;
  const obs = c.stats.observation;
  const metrics: Record<string, number | string> = {};
  const rate = new Map<number, number>();
  for (const delta of FORCED_DELTAS) {
    let rollbacks = 0;
    const days: number[] = [];
    for (let i = 0; i < R; i++) {
      const next = seeder(seed + i);
      const seg = pairedSegment(m, obs.days, { diffSlotShare: AA_SLOT_SHARE, deltaPerSignal: delta }, next(), next());
      const o = observe(seg.challenger, seg.incumbent, obs);
      if (o.verdict === "ROLLBACK") { rollbacks++; days.push(o.day); }
    }
    rate.set(delta, rollbacks / R);
    metrics[`rollback@${delta}`] = rollbacks / R;
    metrics[`medianDays@${delta}`] = orNone(median(days));
  }
  return { id: "S4", seed, reps: R, pass: rate.get(-0.02)! > rate.get(0)!, metrics };
}

// ---------- S5 monitors under the null ----------

/** Daily diff a − b of two arms whose scores have correlation rho (z statistics are scale-free; sd is the signal sd). */
function pairedDiff(rng: () => number, rho: number, m: Magnitudes): number {
  const f = unitT(rng, m.tailDf);
  const a = Math.sqrt(rho) * f + Math.sqrt(1 - rho) * unitT(rng, m.tailDf);
  const b = Math.sqrt(rho) * f + Math.sqrt(1 - rho) * unitT(rng, m.tailDf);
  return m.signalSd * (a - b);
}

function isoDays(n: number): IsoDate[] {
  const d = new Date(`${START}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(d.getTime() + i * 86_400_000).toISOString().slice(0, 10));
}

export function s5MonitorsNull(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S5"]!, N = REPS[p]["S5_days"]!, seed = SEEDS["S5"]!;
  const obs = c.stats.observation;
  const dates = isoDays(obs.days);
  const tally = { proxy: [0, 0], adaptive: [0, 0], cash: [0, 0], observation: [0, 0] } as Record<string, [number, number]>;
  const add = (key: string, triggers: number, armed: number) => { tally[key]![0] += triggers; tally[key]![1] += armed; };
  for (let i = 0; i < R; i++) {
    const rng = mulberry32(seed + i);
    const proxy = Array.from({ length: N }, () => pairedDiff(rng, 0.8, m));
    const adaptive = Array.from({ length: N }, () => pairedDiff(rng, 0.9, m));
    const cash = Array.from({ length: N }, () => m.signalSd * unitT(rng, m.tailDf));
    for (const [key, series] of [["proxy", proxy], ["adaptive", adaptive], ["cash", cash]] as const) {
      const r = runMonitor(series, c.stats.monitor);
      add(key, r.triggers.length, r.armedDays);
    }
    // Observation: independent 20-day periods of a paired (rho 0.8) new-vs-previous definition; every observed day counts.
    for (let s = 0; s + obs.days <= N; s += obs.days) {
      const diffs = Array.from({ length: obs.days }, () => pairedDiff(rng, 0.8, m));
      const newDef = diffs.map((d, j) => ({ date: dates[j]!, score: d, complete: true }));
      const prevDef = dates.map((date) => ({ date, score: 0, complete: true }));
      const o = observe(newDef, prevDef, obs);
      add("observation", o.verdict === "ROLLBACK" ? 1 : 0, o.day);
    }
  }
  const limit = MONITOR_FALSE_TRIGGER_PER_ARMED_DAY_MAX;
  const metrics: Record<string, number | string> = { limit };
  let pass = true;
  for (const [key, [triggers, armed]] of Object.entries(tally)) {
    const r = armed > 0 ? triggers / armed : 0;
    metrics[`${key}Rate`] = round(r);
    metrics[`${key}Triggers`] = triggers;
    metrics[`${key}ArmedDays`] = armed;
    if (r > limit) pass = false;
  }
  return { id: "S5", seed, reps: R, pass, metrics };
}

// ---------- S6 cell flip ----------

const FLIP_SEGMENT = 60;
const FLIP_MEAN = 0.03;

export function s6CellFlip(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S6"]!, seed = SEEDS["S6"]!;
  const n = 3 * FLIP_SEGMENT;
  let success = 0, closed = 0, reopened = 0, openAtFlip = 0, closedAtSecondFlip = 0;
  const closeLags: number[] = [], reopenLags: number[] = [];
  for (let i = 0; i < R; i++) {
    const rng = mulberry32(seed + i);
    const returns = Array.from({ length: n }, (_, t) => (t < FLIP_SEGMENT || t >= 2 * FLIP_SEGMENT ? FLIP_MEAN : -FLIP_MEAN) + m.signalSd * unitT(rng, m.tailDf));
    let state: AllocationState = { on: {}, shares: {} };
    const on: boolean[] = [];
    for (let t = 1; t <= n; t++) {
      const post = cellPosteriors([{ playbookId: PB, family: "F", state: STATE, returns: returns.slice(0, t) }], c.allocation);
      state = nextAllocation(state, post, { [PB]: [STATE] }, c.allocation);
      on.push(state.on[PB]?.[STATE] === true);
    }
    // Success needs the full cycle: open at the first flip, closed by the second, closed and reopened within the limit.
    const openFirst = on[FLIP_SEGMENT - 1] === true, closedSecond = on[2 * FLIP_SEGMENT - 1] === false;
    if (openFirst) openAtFlip++;
    if (closedSecond) closedAtSecondFlip++;
    // Lag = number of signals after the flip at which the cell is first seen off (resp. on).
    const lagTo = (from: number, want: boolean): number | null => {
      for (let t = from; t < n; t++) if (on[t] === want) return t - from + 1;
      return null;
    };
    const closeLag = lagTo(FLIP_SEGMENT, false), reopenLag = lagTo(2 * FLIP_SEGMENT, true);
    const closeOk = closeLag !== null && closeLag <= FLIP_WITHIN_SIGNALS;
    const reopenOk = reopenLag !== null && reopenLag <= FLIP_WITHIN_SIGNALS;
    if (closeLag !== null) closeLags.push(closeLag);
    if (reopenLag !== null) reopenLags.push(reopenLag);
    if (closeOk) closed++;
    if (reopenOk) reopened++;
    if (openFirst && closeOk && closedSecond && reopenOk) success++;
  }
  return {
    id: "S6", seed, reps: R, pass: success / R >= FLIP_MIN_SUCCESS,
    metrics: {
      successRate: success / R, closeWithinRate: closed / R, reopenWithinRate: reopened / R, openAtFlipRate: openAtFlip / R, closedAtSecondFlipRate: closedAtSecondFlip / R,
      medianCloseLag: orNone(median(closeLags)), medianReopenLag: orNone(median(reopenLags)), within: FLIP_WITHIN_SIGNALS, minSuccess: FLIP_MIN_SUCCESS,
    },
  };
}

// ---------- S10 shrinking proposal ----------

export const SHRINK_DROPPED_MEANS: readonly number[] = [0, 0.01, -0.02];

/** Top-k signal ids per day for days < `days`, ordered as playbookDayScore orders them (priority desc, then code = signalId asc). */
function selectedByDay(signals: readonly SynthSignal[], days: number): Set<string>[] {
  const byDay: SynthSignal[][] = Array.from({ length: days }, () => []);
  for (const s of signals) if (s.day < days) byDay[s.day]!.push(s);
  return byDay.map((list) => new Set([...list]
    .sort((x, y) => y.priority - x.priority || (x.signalId < y.signalId ? -1 : x.signalId > y.signalId ? 1 : 0))
    .slice(0, K).map((s) => s.signalId)));
}

export function s10Shrink(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S10"]!, seed = SEEDS["S10"]!;
  const cfgG2 = c.stats.g2NoReplay;
  const rate = new Map<number, number>();
  const metrics: Record<string, number | string> = {};
  for (const dropMean of SHRINK_DROPPED_MEANS) {
    let promoted = 0;
    for (let i = 0; i < R; i++) {
      const next = seeder(seed + i);
      // Two equally frequent signal classes: the incumbent selects from both, the challenger drops the "drop" class.
      const cfg = worldConfig(m, cfgG2.maxDays, [playbook(m, "keep", 0, LAMBDA / 2), playbook(m, "drop", dropMean, LAMBDA / 2)]);
      const world = generateWorld(cfg, next());
      const union: SynthWorld = { ...world, signals: world.signals.map((s) => ({ ...s, playbookId: "inc" })) };
      const incumbent = dayScores(union, "inc", K);
      const challenger = dayScores(world, "keep", K);
      const diffSignalsAt = (t: number): number => {
        const a = selectedByDay(union.signals, t), b = selectedByDay(world.signals.filter((s) => s.playbookId === "keep"), t);
        let d = 0;
        for (let day = 0; day < t; day++) {
          for (const id of a[day]!) if (!b[day]!.has(id)) d++;
          for (const id of b[day]!) if (!a[day]!.has(id)) d++;
        }
        return d;
      };
      const screensAt = relativeScreensAt(c.stats.screens, challenger, incumbent, dayExposure(world.dates, world.signals, "keep", K), dayExposure(union.dates, union.signals, "inc", K));
      if (runG2({ challenger, incumbent }, cfgG2, diffSignalsAt, screensAt).verdict === "PROMOTE") promoted++;
    }
    rate.set(dropMean, promoted / R);
    metrics[`promote@${dropMean}`] = promoted / R;
  }
  const tol = rateTolerance(TARGET_ALPHA, R);
  metrics["limitNull"] = round(TARGET_ALPHA + tol);
  metrics["limitPositive"] = TARGET_ALPHA;
  return { id: "S10", seed, reps: R, pass: rate.get(0)! <= TARGET_ALPHA + tol && rate.get(0.01)! <= TARGET_ALPHA, metrics };
}

// ---------- S11 missing data ----------

const MISSING_SHARE = 0.2;

export function s11Missing(c: Calibratable, p: Profile, m: Magnitudes = BASE_MAGNITUDES): ScenarioResult {
  const R = REPS[p]["S11"]!, seed = SEEDS["S11"]!;
  const tally: Record<Final, number> = { PROMOTE: 0, REJECT: 0, INSUFFICIENT: 0, PAUSED: 0, VETO: 0 };
  for (let i = 0; i < R; i++) {
    tally[noReplay(c, m, { diffSlotShare: AA_SLOT_SHARE, deltaPerSignal: 0 }, seeder(seed + i), MISSING_SHARE).verdict]++;
  }
  const pausedShare = tally.PAUSED / R;
  return {
    id: "S11", seed, reps: R, pass: tally.PROMOTE === 0 && pausedShare >= MISSING_MIN_PAUSED_SHARE,
    metrics: { promotions: tally.PROMOTE, pausedShare, rejects: tally.REJECT, insufficient: tally.INSUFFICIENT, minPausedShare: MISSING_MIN_PAUSED_SHARE },
  };
}

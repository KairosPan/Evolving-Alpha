import type { IsoDate } from "#data/types.ts";
import type { MarketState, Outcome, Signal } from "#ledger/types.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { mulberry32 } from "#evaluation/prng.ts";
import type { ExposureCounts } from "#evaluation/screens.ts";

export interface CellTruth { mean: number; sd: number }
export interface SynthPlaybook {
  id: string; family: string; signalsPerDay: number; cells: Partial<Record<MarketState, CellTruth>>;
  unfillableShare: number; missingShare: number; decayHalfLifeDays: number | null; reversal: { day: number; factor: number } | null;
}
export interface SynthConfig {
  days: number; startDate: IsoDate; states: readonly MarketState[]; transition: readonly (readonly number[])[];
  initialState: MarketState; playbooks: readonly SynthPlaybook[]; tailDf: number | null; sameDayRho: number; k: number;
}
export interface SynthSignal {
  signalId: string; playbookId: string; day: number; date: IsoDate; state: MarketState; priority: number;
  status: "FILLED" | "UNFILLABLE" | "MISSING"; r: number | null; trueMean: number;
}
/** `factors` is the per-day common factor F, kept so that paired variants can share it. */
export interface SynthWorld { dates: IsoDate[]; states: MarketState[]; signals: SynthSignal[]; factors: number[] }

/** Box–Muller; consumes exactly two uniforms and discards the second variate. */
export function normalDraw(rng: () => number): number {
  const u1 = 1 - rng(); // (0, 1]
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Student-t scaled to unit variance; df must be an integer > 2. null means normal. */
export function unitT(rng: () => number, df: number | null): number {
  if (df === null) return normalDraw(rng);
  if (!Number.isInteger(df) || df <= 2) throw new Error(`tailDf must be null or an integer > 2, got ${df}`);
  const z = normalDraw(rng);
  let chi2 = 0;
  for (let i = 0; i < df; i++) { const g = normalDraw(rng); chi2 += g * g; }
  return (z / Math.sqrt(chi2 / df)) * Math.sqrt((df - 2) / df);
}

/** Knuth's multiplication method. */
export function poisson(rng: () => number, lambda: number): number {
  if (!(lambda >= 0) || lambda > 700) throw new Error(`poisson lambda must be in [0, 700], got ${lambda}`);
  const limit = Math.exp(-lambda);
  let n = 0, p = rng();
  while (p > limit) { n++; p *= rng(); }
  return n;
}

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const d = new Date(`${start}T00:00:00Z`);
  const out: IsoDate[] = [];
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function trueMeanOf(pb: SynthPlaybook, cell: CellTruth, day: number): number {
  const decay = pb.decayHalfLifeDays === null ? 1 : Math.pow(0.5, day / pb.decayHalfLifeDays);
  const reversal = pb.reversal !== null && day >= pb.reversal.day ? pb.reversal.factor : 1;
  return cell.mean * decay * reversal;
}

function drawStatus(rng: () => number, pb: SynthPlaybook): "FILLED" | "UNFILLABLE" | "MISSING" {
  const missing = rng() < pb.missingShare;
  const unfillable = rng() < pb.unfillableShare;
  return missing ? "MISSING" : unfillable ? "UNFILLABLE" : "FILLED";
}

function returnOf(cfg: SynthConfig, cell: CellTruth, mu: number, factor: number, idio: number): number {
  const rho = cfg.sameDayRho;
  return mu + cell.sd * (Math.sqrt(rho) * factor + Math.sqrt(1 - rho) * idio);
}

export function generateWorld(cfg: SynthConfig, seed: number): SynthWorld {
  const rng = mulberry32(seed);
  const dates = weekdays(cfg.startDate, cfg.days);
  const states: MarketState[] = [];
  const factors: number[] = [];
  const signals: SynthSignal[] = [];
  let stateIdx = cfg.states.indexOf(cfg.initialState);
  if (stateIdx < 0) throw new Error(`initialState ${cfg.initialState} not in states`);
  for (let day = 0; day < cfg.days; day++) {
    if (day > 0) {
      const row = cfg.transition[stateIdx]!;
      const u = rng();
      let acc = 0, next = row.length - 1;
      for (let j = 0; j < row.length; j++) { acc += row[j]!; if (u < acc) { next = j; break; } }
      stateIdx = next;
    }
    const state = cfg.states[stateIdx]!;
    states.push(state);
    const factor = unitT(rng, cfg.tailDf);
    factors.push(factor);
    for (const pb of cfg.playbooks) {
      const cell = pb.cells[state];
      if (cell === undefined) continue;
      const count = poisson(rng, pb.signalsPerDay);
      for (let i = 0; i < count; i++) {
        const mu = trueMeanOf(pb, cell, day);
        const idio = unitT(rng, cfg.tailDf);
        const status = drawStatus(rng, pb);
        const priority = rng();
        signals.push({
          signalId: `${pb.id}:${day}:${i}`, playbookId: pb.id, day, date: dates[day]!, state, priority, status,
          r: status === "FILLED" ? returnOf(cfg, cell, mu, factor, idio) : null, trueMean: mu,
        });
      }
    }
  }
  return { dates, states, signals, factors };
}

function toLedger(s: SynthSignal): { signal: Signal; outcome: Outcome } {
  const signal: Signal = {
    signalId: s.signalId, playbookId: s.playbookId, playbookHash: "synth", code: s.signalId, signalDate: s.date,
    decisionDate: s.date, priority: s.priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }, state: { state: s.state, ruleVersion: "synth" },
    snapshotId: "synth", env: "replay",
  };
  const outcome: Outcome = {
    signalId: s.signalId, rulerHash: "synth", profile: "base", status: s.status, fillModel: null, entry: null, exit: null,
    blockedDays: 0, corporateActionFactor: 1, r: s.r, b: null, a: null, tags: [], touchedDates: null,
  };
  return { signal, outcome };
}

function scoreDays(dates: readonly IsoDate[], signals: readonly SynthSignal[], playbookId: string, k: number): DailyScore[] {
  const byDay = new Map<number, SynthSignal[]>();
  for (const s of signals) {
    if (s.playbookId !== playbookId) continue;
    const list = byDay.get(s.day);
    if (list) list.push(s); else byDay.set(s.day, [s]);
  }
  return dates.map((date, day) => {
    const list = byDay.get(day) ?? [];
    const sigs: Signal[] = [];
    const outcomes = new Map<string, Outcome>();
    for (const s of list) { const l = toLedger(s); sigs.push(l.signal); outcomes.set(s.signalId, l.outcome); }
    const res = playbookDayScore(sigs, outcomes, k);
    return res.status === "SCORED" ? { date, score: res.score, complete: true } : { date, score: null, complete: false };
  });
}

export function dayScores(world: SynthWorld, playbookId: string, k: number): DailyScore[] {
  return scoreDays(world.dates, world.signals, playbookId, k);
}

/**
 * Per-day exposure of the signals playbookDayScore selects (top k), counted as the engine's `exposure` counts them:
 * FILLED and UNFILLABLE among the selected; synthetic outcomes never block an exit (blockedDays 0).
 */
export function dayExposure(dates: readonly IsoDate[], signals: readonly SynthSignal[], playbookId: string, k: number): ExposureCounts[] {
  const byDay = new Map<number, SynthSignal[]>();
  for (const s of signals) {
    if (s.playbookId !== playbookId) continue;
    const list = byDay.get(s.day);
    if (list) list.push(s); else byDay.set(s.day, [s]);
  }
  return dates.map((_, day) => {
    const list = byDay.get(day) ?? [];
    const sigs: Signal[] = [];
    const outcomes = new Map<string, Outcome>();
    for (const s of list) { const l = toLedger(s); sigs.push(l.signal); outcomes.set(s.signalId, l.outcome); }
    const picked = playbookDayScore(sigs, outcomes, k).selected.map((id) => outcomes.get(id)!);
    return { filled: picked.filter((o) => o.status === "FILLED").length, unfillable: picked.filter((o) => o.status === "UNFILLABLE").length, exitBlocked: 0 };
  });
}

export interface VariantSpec { diffSlotShare: number; deltaPerSignal: number; seed: number }

/**
 * The incumbent's day scores and a paired challenger's: each selected signal is swapped with probability diffSlotShare for
 * a new draw (same day factor, own idiosyncratic term and fill status, true mean + deltaPerSignal; id `<id>:chg`).
 * `challengerSignals` (E4 drill) are the challenger's signals, from which `challenger` is scored.
 */
export function pairedVariant(world: SynthWorld, playbookId: string, cfg: SynthConfig, v: VariantSpec):
  { incumbent: DailyScore[]; challenger: DailyScore[]; diffSignals: number; challengerSignals: SynthSignal[] } {
  const pb = cfg.playbooks.find((p) => p.id === playbookId);
  if (pb === undefined) throw new Error(`unknown playbook ${playbookId}`);
  const rng = mulberry32(v.seed);
  const incumbent = dayScores(world, playbookId, cfg.k);
  const mine = world.signals.filter((s) => s.playbookId === playbookId);
  const byDay = new Map<number, SynthSignal[]>();
  for (const s of mine) {
    const list = byDay.get(s.day);
    if (list) list.push(s); else byDay.set(s.day, [s]);
  }
  const challengerSignals: SynthSignal[] = [];
  let swapped = 0;
  for (let day = 0; day < world.dates.length; day++) {
    const list = [...(byDay.get(day) ?? [])]
      .sort((x, y) => y.priority - x.priority || (x.signalId < y.signalId ? -1 : x.signalId > y.signalId ? 1 : 0));
    const selected = new Set(list.slice(0, cfg.k).map((s) => s.signalId));
    for (const s of list) {
      if (!selected.has(s.signalId) || !(rng() < v.diffSlotShare)) { challengerSignals.push(s); continue; }
      const cell = pb.cells[s.state];
      if (cell === undefined) throw new Error(`no cell for state ${s.state}`);
      const mu = s.trueMean + v.deltaPerSignal;
      const idio = unitT(rng, cfg.tailDf);
      const status = drawStatus(rng, pb);
      swapped++;
      challengerSignals.push({
        ...s, signalId: `${s.signalId}:chg`, status, trueMean: mu,
        r: status === "FILLED" ? returnOf(cfg, cell, mu, world.factors[day]!, idio) : null,
      });
    }
  }
  const challenger = scoreDays(world.dates, challengerSignals, playbookId, cfg.k);
  return { incumbent, challenger, diffSignals: 2 * swapped, challengerSignals };
}

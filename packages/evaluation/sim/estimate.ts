// Magnitudes for the synthetic market (design §17): volatility, same-day correlation and tail weight of the reference
// pool's next-day net returns, estimated from DEV-role signal days only. No playbook result is read; the reference pool
// (strong portfolio, standard reference trade) is part of the ruler, not a strategy.
//
// Leakage guard: the store is cut at the last DEV trading day before anything is read, so no settlement, as-of view or
// pool membership can touch an embargo, validation or sealed bar. A settlement that would need a later bar comes back
// OPEN (not FILLED) and is skipped.
import type { DailyStore } from "#data/store.ts";
import type { Split } from "#data/split.ts";
import type { Code, IsoDate } from "#data/types.ts";
import { asOf } from "#data/as-of-view.ts";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";
import { referenceSignal, strongPortfolio } from "#replay/reference-pool.ts";
import type { SettleContext } from "#replay/settle.ts";
import { settleSignal } from "#replay/settle.ts";

export interface EstimatedMagnitudes { signalSd: number; sameDayRho: number; tailDf: number; days: number }

const TAIL_DF_MIN = 3;
const TAIL_DF_MAX = 30;

/** A read-only view of `store` that ends at `cut` (inclusive): later bars, rows and days do not exist. */
function cutStore(store: DailyStore, cut: IsoDate): DailyStore {
  const min = (a: IsoDate, b: IsoDate): IsoDate => (a < b ? a : b);
  const days = store.tradingDays().filter((d) => d <= cut);
  return {
    datasetHash: store.datasetHash,
    firstDate: store.firstDate,
    lastDate: min(store.lastDate, cut),
    certified: store.certified,
    tradingDays: () => days,
    nextTradingDay: (d) => { const n = store.nextTradingDay(d); return n !== null && n <= cut ? n : null; },
    prevTradingDay: (d) => store.prevTradingDay(d),
    bar: (code, date) => (date <= cut ? store.bar(code, date) : undefined),
    barsBetween: (code, from, to) => store.barsBetween(code, from, min(to, cut)),
    lastBarBefore: (code, date) => (date <= cut ? store.lastBarBefore(code, date) : store.lastBars(code, cut, 1)[0]),
    lastBars: (code, to, n) => store.lastBars(code, min(to, cut), n),
    codesOn: (date) => (date <= cut ? store.codesOn(date) : []),
    security: (code) => store.security(code),
    availability: (date) => (date <= cut ? store.availability(date) : undefined),
  };
}

/**
 * signalSd: standard deviation of reference-pool members' next-day net returns (standard reference trade, base slippage).
 * sameDayRho: mean pairwise correlation of same-day members (pooled cross products over all same-day pairs / variance).
 * tailDf: from the sample excess kurtosis κ, df = 4 + 6/κ, clipped to [3, 30] and rounded to an integer (unitT needs one);
 * κ ≤ 0 gives 30. days: DEV signal days that contributed at least one filled member.
 */
export function estimateMagnitudes(store: DailyStore, split: Split): EstimatedMagnitudes {
  const calendar = store.tradingDays().filter((d) => d >= store.firstDate && d <= store.lastDate);
  const devDays = calendar.filter((d) => split.roleOf(d) === "DEV");
  if (devDays.length === 0) throw new Error("estimateMagnitudes: the store has no DEV trading days");
  const view = cutStore(store, devDays[devDays.length - 1]!);
  const ruler = RULER_R0_DRAFT;
  const ctx: SettleContext = { store: view, ruler, rulerHash: rulerHash(ruler), profile: "base" };
  const hold = ruler.referenceHoldDays;

  const byDay: number[][] = [];
  for (const t of devDays) {
    const decisionDate = view.nextTradingDay(t);
    if (decisionDate === null) continue;
    const pool: Code[] = strongPortfolio(asOf(view, t));
    const rs: number[] = [];
    for (const code of pool) {
      const o = settleSignal(referenceSignal(code, t, decisionDate, hold, `est:${t}`), ctx);
      if (o.status === "FILLED" && o.r !== null) rs.push(o.r);
    }
    if (rs.length > 0) byDay.push(rs);
  }
  const all = byDay.flat();
  if (all.length < 2) throw new Error(`estimateMagnitudes: only ${all.length} filled DEV reference-pool returns`);

  const n = all.length;
  const mean = all.reduce((s, x) => s + x, 0) / n;
  let m2 = 0, m4 = 0;
  for (const x of all) { const d = x - mean; m2 += d * d; m4 += d * d * d * d; }
  const sampleVar = m2 / (n - 1);
  m2 /= n; m4 /= n;
  if (!(m2 > 0)) throw new Error("estimateMagnitudes: DEV reference-pool returns have zero variance");

  let cross = 0, pairs = 0;
  for (const rs of byDay) {
    let s = 0, ss = 0;
    for (const x of rs) { const d = x - mean; s += d; ss += d * d; }
    cross += (s * s - ss) / 2; // Σ_{i<j} d_i d_j
    pairs += (rs.length * (rs.length - 1)) / 2;
  }
  if (pairs === 0) throw new Error("estimateMagnitudes: no DEV day has two filled reference-pool members");
  // The synthetic world's one-factor model needs rho in [0, 1).
  const sameDayRho = Math.min(0.99, Math.max(0, cross / pairs / m2));

  const kappa = m4 / (m2 * m2) - 3;
  const rawDf = kappa > 0 ? 4 + 6 / kappa : TAIL_DF_MAX;
  const tailDf = Math.round(Math.min(TAIL_DF_MAX, Math.max(TAIL_DF_MIN, rawDf)));

  return { signalSd: Math.sqrt(sampleVar), sameDayRho, tailDf, days: byDay.length };
}

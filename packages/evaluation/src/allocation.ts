// Reference allocation-layer estimator (design §10.3, §10.4). E3's allocation layer wires these functions in; it does
// not rewrite them. All parameters here are L1c (they belong to a version and may be changed by the slow loop); they
// are NOT part of the ruler (L0) and are deliberately not read from the signed ruler.
//
// Pure, deterministic, no I/O. Floating point: threshold comparisons (on/off, minSdSamples, sum-above-one) allow a
// tiny tolerance in the direction of the inclusive/exact reading of the rule, so a decision cannot flip on float
// rounding of a value that is mathematically on the boundary.
import type { MarketState } from "#ledger/types.ts";
import { normCdf, normInv } from "#evaluation/normal.ts";

export interface AllocationConfig {
  priorWeightCapSignals: number; halfLifeSignals: number; onThreshold: number; offThreshold: number;
  shareCap: number; maxDailyShareChange: number; shrinkStrength: number; sdDefault: number; sdFloor: number; minSdSamples: number;
  conservativeQuantile: number;
}

/**
 * shareCap is bounded by the ruler (spec revision 2026-11-28, §8.6 and §10.4): at most playbookWeightCap ÷ grossExposureCap
 * (7.5% ÷ 30% = 0.25 since the pre-registered w decision of 2026-12-04, docs/calibration/w-decision.md; G0 vetoes a patch above it).
 * 0.25 lies on the bound; shareCapAboveBound tolerates float noise in the passing direction.
 */
export const ALLOCATION_CONFIG_INITIAL: AllocationConfig = {
  priorWeightCapSignals: 20, halfLifeSignals: 40, onThreshold: 0.60, offThreshold: 0.40, shareCap: 0.25,
  maxDailyShareChange: 0.10, shrinkStrength: 10, sdDefault: 0.06, sdFloor: 0.02, minSdSamples: 5, conservativeQuantile: 0.20,
};

const P_TOL = 1e-12;     // absolute, for probabilities against thresholds
const COUNT_TOL = 1e-9;  // absolute, for effective sample counts
const SHARE_TOL = 1e-12; // absolute, for share sums

/** Time-ordered x_1..x_n, weights w_i = 0.5^((n − i)/h): the newest sample has weight 1. */
export function weightedStats(returns: readonly number[], halfLife: number): { nEff: number; mean: number; variance: number } {
  if (!(Number.isFinite(halfLife) && halfLife > 0)) throw new RangeError(`weightedStats: halfLife must be > 0, got ${halfLife}`);
  const n = returns.length;
  if (n === 0) return { nEff: 0, mean: 0, variance: 0 };
  const w = new Array<number>(n);
  let sw = 0;
  let swx = 0;
  for (let i = 0; i < n; i++) {
    const x = returns[i]!;
    if (!Number.isFinite(x)) throw new RangeError(`weightedStats: non-finite return at ${i}`);
    w[i] = Math.pow(0.5, (n - 1 - i) / halfLife);
    sw += w[i]!;
    swx += w[i]! * x;
  }
  const mean = swx / sw;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i]! - mean;
    ss += w[i]! * d * d;
  }
  return { nEff: sw, mean, variance: ss / sw };
}

export interface CellEvidence {
  playbookId: string; family: string; state: MarketState; returns: readonly number[];
  /** Optional, parallel to `returns`: a global, strictly increasing sample sequence (e.g. signal settlement order). */
  seqs?: readonly number[];
  replayPrior?: { mean: number; n: number };
}
export interface CellPosterior { mean: number; sd: number; pPositive: number; nEff: number }

/** Upper-level pool: merged on seq when every member supplies seqs, else concatenated in evidence order. */
function poolReturns(members: readonly CellEvidence[]): number[] {
  if (!members.every((e) => e.seqs !== undefined)) return members.flatMap((e) => [...e.returns]);
  const pairs = members.flatMap((e) => e.returns.map((x, i) => ({ seq: e.seqs![i]!, x })));
  pairs.sort((a, b) => a.seq - b.seq);
  for (let i = 1; i < pairs.length; i++) {
    if (pairs[i]!.seq === pairs[i - 1]!.seq) throw new RangeError(`cellPosteriors: duplicate seq ${pairs[i]!.seq} across cells`);
  }
  return pairs.map((p) => p.x);
}

function validate(e: CellEvidence, key: string): void {
  if (e.seqs !== undefined) {
    if (e.seqs.length !== e.returns.length) throw new RangeError(`cellPosteriors: ${key} seqs length ${e.seqs.length} != returns length ${e.returns.length}`);
    e.seqs.forEach((q, i) => {
      if (!Number.isFinite(q)) throw new RangeError(`cellPosteriors: ${key} non-finite seq at ${i}`);
      if (i > 0 && !(q > e.seqs![i - 1]!)) throw new RangeError(`cellPosteriors: ${key} seqs must be strictly increasing`);
    });
  }
  if (e.replayPrior !== undefined) {
    const { mean, n } = e.replayPrior;
    if (!(Number.isFinite(n) && n >= 0) || !Number.isFinite(mean)) {
      throw new RangeError(`cellPosteriors: ${key} replayPrior needs finite n >= 0 and finite mean, got n=${n} mean=${mean}`);
    }
  }
}

/**
 * Three-level shrinkage: state baseline (prior mean 0) → family × state → cell (plus a capped replay prior).
 * Upper levels re-weight the pooled returns of all member cells. When every member cell of a pool supplies `seqs`,
 * the pool is merged on seq (time order). Otherwise the pooled sample is the concatenation of member cells' returns
 * in evidence order; callers wanting a strict time merge must then order the evidence accordingly.
 * Keys are `${playbookId}|${state}`, in evidence order.
 */
export function cellPosteriors(evidence: readonly CellEvidence[], cfg: AllocationConfig): Map<string, CellPosterior> {
  const h = cfg.halfLifeSignals;
  const k = cfg.shrinkStrength;
  const stateMembers = new Map<MarketState, CellEvidence[]>();
  const familyMembers = new Map<string, CellEvidence[]>();
  const seen = new Set<string>();
  for (const e of evidence) {
    const key = `${e.playbookId}|${e.state}`;
    if (seen.has(key)) throw new Error(`cellPosteriors: duplicate cell ${key}`);
    seen.add(key);
    validate(e, key);
    const sm = stateMembers.get(e.state) ?? [];
    sm.push(e);
    stateMembers.set(e.state, sm);
    const fk = `${e.family}|${e.state}`;
    const fm = familyMembers.get(fk) ?? [];
    fm.push(e);
    familyMembers.set(fk, fm);
  }
  const statePool = new Map([...stateMembers].map(([s, m]) => [s, poolReturns(m)] as const));
  const familyPool = new Map([...familyMembers].map(([f, m]) => [f, poolReturns(m)] as const));
  const stateStats = new Map<MarketState, { nEff: number; mean: number; variance: number; mu: number }>();
  for (const [s, xs] of statePool) {
    const st = weightedStats(xs, h);
    stateStats.set(s, { ...st, mu: (st.nEff * st.mean) / (st.nEff + k) });
  }
  const familyMu = new Map<string, number>();
  for (const [fk, xs] of familyPool) {
    const st = weightedStats(xs, h);
    const muS = stateStats.get(fk.slice(fk.lastIndexOf("|") + 1) as MarketState)!.mu;
    familyMu.set(fk, (st.nEff * st.mean + k * muS) / (st.nEff + k));
  }
  const out = new Map<string, CellPosterior>();
  for (const e of evidence) {
    const c = weightedStats(e.returns, h);
    const ss = stateStats.get(e.state)!;
    const muFs = familyMu.get(`${e.family}|${e.state}`)!;
    const nr = e.replayPrior ? Math.min(e.replayPrior.n, cfg.priorWeightCapSignals) : 0;
    const mr = e.replayPrior && nr > 0 ? e.replayPrior.mean : 0;
    const denom = c.nEff + nr + k;
    const mean = (c.nEff * c.mean + nr * mr + k * muFs) / denom;
    const sigma = c.nEff >= cfg.minSdSamples - COUNT_TOL ? Math.sqrt(c.variance)
      : ss.nEff >= cfg.minSdSamples - COUNT_TOL ? Math.sqrt(ss.variance) : cfg.sdDefault;
    const sd = Math.max(sigma, cfg.sdFloor) / Math.sqrt(denom);
    out.set(`${e.playbookId}|${e.state}`, { mean, sd, pPositive: normCdf(mean / sd), nEff: c.nEff });
  }
  return out;
}

export interface AllocationState { on: Record<string, Partial<Record<MarketState, boolean>>>; shares: Record<string, Partial<Record<MarketState, number>>> }

/**
 * One daily step. Output covers every playbook × state mentioned in `prev`, `post` or `allowed`.
 * A state outside `allowed[playbook]` is off with share 0. An allowed cell without a posterior throws (caller error).
 * On/off: p ≥ on opens, p ≤ off closes, otherwise prev (absent = off). Closing is immediate (share 0, no rate limit).
 * Shares per state among open playbooks: q = μ − z·sd, z = −normInv(conservativeQuantile); raw = max(q, 0);
 * Σraw = 0 → equal split, else raw/Σraw; cap at shareCap; limit |Δ| vs prev to maxDailyShareChange; scale if Σ > 1.
 */
export function nextAllocation(prev: AllocationState, post: ReadonlyMap<string, CellPosterior>,
  allowed: Readonly<Record<string, readonly MarketState[]>>, cfg: AllocationConfig): AllocationState {
  const z = -normInv(cfg.conservativeQuantile);
  const cells = new Map<string, { playbookId: string; state: MarketState }>();
  const add = (playbookId: string, state: MarketState) => {
    const key = `${playbookId}|${state}`;
    if (!cells.has(key)) cells.set(key, { playbookId, state });
  };
  for (const [pb, rec] of Object.entries(prev.on)) for (const s of Object.keys(rec)) add(pb, s as MarketState);
  for (const [pb, rec] of Object.entries(prev.shares)) for (const s of Object.keys(rec)) add(pb, s as MarketState);
  for (const key of post.keys()) {
    const i = key.lastIndexOf("|");
    add(key.slice(0, i), key.slice(i + 1) as MarketState);
  }
  for (const [pb, states] of Object.entries(allowed)) for (const s of states) add(pb, s);
  const sorted = [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const on: AllocationState["on"] = {};
  const shares: AllocationState["shares"] = {};
  const set = (pb: string, s: MarketState, isOn: boolean, share: number) => {
    (on[pb] ??= {})[s] = isOn;
    (shares[pb] ??= {})[s] = share;
  };
  const openByState = new Map<MarketState, { playbookId: string; p: CellPosterior }[]>();
  for (const [key, { playbookId, state }] of sorted) {
    const p = post.get(key);
    const permitted = (allowed[playbookId] ?? []).includes(state);
    if (permitted && !p) throw new Error(`nextAllocation: no posterior for allowed cell ${key}`);
    let isOn = false;
    if (permitted && p) {
      if (p.pPositive >= cfg.onThreshold - P_TOL) isOn = true;
      else if (p.pPositive <= cfg.offThreshold + P_TOL) isOn = false;
      else isOn = prev.on[playbookId]?.[state] === true;
    }
    set(playbookId, state, isOn, 0);
    if (isOn) {
      const list = openByState.get(state) ?? [];
      list.push({ playbookId, p: p! });
      openByState.set(state, list);
    }
  }
  for (const [state, list] of openByState) {
    const raw = list.map(({ p }) => Math.max(p.mean - z * p.sd, 0));
    const total = raw.reduce((a, b) => a + b, 0);
    const next = list.map(({ playbookId }, i) => {
      const target = Math.min(total > 0 ? raw[i]! / total : 1 / list.length, cfg.shareCap);
      const before = prev.shares[playbookId]?.[state] ?? 0;
      return Math.min(Math.max(target, before - cfg.maxDailyShareChange), before + cfg.maxDailyShareChange);
    });
    const sum = next.reduce((a, b) => a + b, 0);
    const scale = sum > 1 + SHARE_TOL ? 1 / sum : 1;
    list.forEach(({ playbookId }, i) => set(playbookId, state, true, Math.max(0, next[i]! * scale)));
  }
  return { on, shares };
}

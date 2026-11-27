/** Mean of the worst ceil(q*n) values; null for an empty series. */
export function cvar(values: readonly number[], q: number): number | null {
  const n = values.length;
  if (n === 0) return null;
  const k = Math.max(1, Math.ceil(q * n - 1e-12));
  const worst = [...values].sort((a, b) => a - b).slice(0, k);
  return worst.reduce((s, v) => s + v, 0) / k;
}

/** Maximum drawdown (positive) of the equity curve prod(1 + s). */
export function maxDrawdown(scores: readonly number[]): number {
  let equity = 1, peak = 1, worst = 0;
  for (const s of scores) {
    equity *= 1 + s;
    if (equity > peak) peak = equity;
    const dd = 1 - equity / peak;
    if (dd > worst) worst = dd;
  }
  return worst;
}

export interface ExposureCounts { filled: number; unfillable: number; exitBlocked: number }
export interface ScreenConfig {
  tailQ: number; relativeTailFactor: number; absCvarMin: number; absMaxDrawdown: number;
  relativeBlockedPp: number; absExitBlockedMax: number;
}
export const SCREEN_R1_INITIAL: ScreenConfig = {
  tailQ: 0.05, relativeTailFactor: 1.1, absCvarMin: -0.03, absMaxDrawdown: 0.15,
  relativeBlockedPp: 0.05, absExitBlockedMax: 0.05,
};
export type ScreenResult = { pass: true } | { pass: false; failed: "VIOLATIONS" | "TAIL" | "BLOCKED"; detail: string };

/** Boundary comparisons tolerate float noise in the passing direction. */
const EPS = 1e-12;
const above = (x: number, limit: number): boolean => x > limit + EPS;
const below = (x: number, limit: number): boolean => x < limit - EPS;

const fail = (failed: "VIOLATIONS" | "TAIL" | "BLOCKED", detail: string): ScreenResult => ({ pass: false, failed, detail });

function blockedShare(e: ExposureCounts): number {
  const denom = e.filled + e.unfillable;
  return denom === 0 ? 0 : (e.unfillable + e.exitBlocked) / denom;
}

/** Empty series pass the tail screens (cvar is null); minimum-days enforcement belongs to the gate. */
export function screenRelative(i: {
  violations: number; challenger: readonly number[]; incumbent: readonly number[];
  challengerExposure: ExposureCounts; incumbentExposure: ExposureCounts;
}, cfg: ScreenConfig): ScreenResult {
  if (i.violations > 0) return fail("VIOLATIONS", `${i.violations} violations`);
  const cc = cvar(i.challenger, cfg.tailQ), ci = cvar(i.incumbent, cfg.tailQ);
  const mc = maxDrawdown(i.challenger), mi = maxDrawdown(i.incumbent);
  if (cc !== null && ci !== null) {
    const slack = Math.round((cfg.relativeTailFactor - 1) * 1e9) / 1e9;
    const floor = ci - slack * Math.abs(ci);
    if (below(cc, floor)) return fail("TAIL", `cvar ${cc} below ${floor}`);
  }
  if (above(mc, cfg.relativeTailFactor * mi)) return fail("TAIL", `max drawdown ${mc} above ${cfg.relativeTailFactor * mi}`);
  const bc = blockedShare(i.challengerExposure), bi = blockedShare(i.incumbentExposure);
  if (above(bc, bi + cfg.relativeBlockedPp)) return fail("BLOCKED", `blocked share ${bc} above ${bi + cfg.relativeBlockedPp}`);
  return { pass: true };
}

export function screenAbsolute(i: { violations: number; scores: readonly number[]; exposure: ExposureCounts }, cfg: ScreenConfig): ScreenResult {
  if (i.violations > 0) return fail("VIOLATIONS", `${i.violations} violations`);
  const c = cvar(i.scores, cfg.tailQ);
  if (c !== null && below(c, cfg.absCvarMin)) return fail("TAIL", `cvar ${c} below ${cfg.absCvarMin}`);
  const m = maxDrawdown(i.scores);
  if (above(m, cfg.absMaxDrawdown)) return fail("TAIL", `max drawdown ${m} above ${cfg.absMaxDrawdown}`);
  if (i.exposure.filled > 0 && above(i.exposure.exitBlocked / i.exposure.filled, cfg.absExitBlockedMax)) {
    return fail("BLOCKED", `exit blocked ${i.exposure.exitBlocked}/${i.exposure.filled} above ${cfg.absExitBlockedMax}`);
  }
  return { pass: true };
}

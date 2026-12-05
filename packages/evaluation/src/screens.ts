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
/**
 * Design §8.6 screens (L0). The absolute screen is account-level (spec revision 2026-11-28): the playbook day scores are
 * multiplied by `playbookWeightCap` (the most a single playbook may weigh in the account) before their cvar is compared
 * with `accountTailMin` and their compounded maximum drawdown with `accountMaxDrawdown`. The two account limits are 0.9 ×
 * the risk policy's daily-loss and drawdown gates (checked at load against r1-e3's riskPolicyVersion); the allocation
 * layer's shareCap may not exceed playbookWeightCap ÷ grossExposureCap (G0 enforces it). The retired fields absCvarMin and
 * absMaxDrawdown (full-budget day scores against −3% / 15%) are refused, never reinterpreted.
 */
export interface ScreenConfig {
  tailQ: number; relativeTailFactor: number;
  accountTailMin: number; accountMaxDrawdown: number; playbookWeightCap: number;
  relativeBlockedPp: number; absExitBlockedMax: number;
}
export const SCREEN_R1_INITIAL: ScreenConfig = {
  tailQ: 0.05, relativeTailFactor: 1.1,
  accountTailMin: -0.009, accountMaxDrawdown: 0.045, playbookWeightCap: 0.075,
  relativeBlockedPp: 0.05, absExitBlockedMax: 0.05,
};
export type ScreenResult = { pass: true } | { pass: false; failed: "VIOLATIONS" | "TAIL" | "BLOCKED"; detail: string };

/** The screen fields every config must carry; none has a default. */
export const SCREEN_FIELDS = [
  "tailQ", "relativeTailFactor", "accountTailMin", "accountMaxDrawdown", "playbookWeightCap", "relativeBlockedPp", "absExitBlockedMax",
] as const satisfies readonly (keyof ScreenConfig)[];
/** Field names of the absolute screen before the 2026-11-28 revision. A config that still carries one is refused. */
export const RETIRED_SCREEN_FIELDS = ["absCvarMin", "absMaxDrawdown"] as const;

/** Why `screens` cannot be used, or null: a missing, non-finite or out-of-range field, or a retired field name. */
export function screenConfigProblem(screens: unknown): string | null {
  if (screens === null || typeof screens !== "object" || Array.isArray(screens)) return "screens: expected an object";
  const s = screens as Record<string, unknown>;
  const retired = RETIRED_SCREEN_FIELDS.filter((k) => k in s);
  if (retired.length > 0) {
    return `screens: retired field(s) ${retired.join(", ")} (spec revision 2026-11-28: the absolute screen is account-level; use accountTailMin, accountMaxDrawdown and playbookWeightCap)`;
  }
  const missing = SCREEN_FIELDS.filter((k) => typeof s[k] !== "number" || !Number.isFinite(s[k]));
  if (missing.length > 0) return `screens: missing or non-finite ${missing.join(", ")} (never defaulted)`;
  const n = s as unknown as ScreenConfig;
  const bad: string[] = [];
  if (!(n.tailQ > 0 && n.tailQ < 1)) bad.push("tailQ");
  if (!(n.relativeTailFactor >= 1)) bad.push("relativeTailFactor");
  if (!(n.accountTailMin < 0)) bad.push("accountTailMin");
  if (!(n.accountMaxDrawdown > 0 && n.accountMaxDrawdown <= 1)) bad.push("accountMaxDrawdown");
  if (!(n.playbookWeightCap > 0 && n.playbookWeightCap <= 1)) bad.push("playbookWeightCap");
  if (!(n.relativeBlockedPp >= 0)) bad.push("relativeBlockedPp");
  if (!(n.absExitBlockedMax >= 0)) bad.push("absExitBlockedMax");
  return bad.length === 0 ? null : `screens: out of range ${bad.join(", ")}`;
}

/** A screen config that cannot be applied (missing, retired or out-of-range fields). */
export class ScreenConfigError extends Error {}

/** The risk-policy values the account-level screen is derived from (evolution config RISK_POLICY_*). */
export interface AccountRiskPolicy { dailyLossGate: number; drawdownGate: number; grossExposureCap: number }
/** Spec §8.6: each account limit keeps a tenth of its risk gate in reserve. */
export const ACCOUNT_LIMIT_FACTOR = 0.9;
/** Load-time consistency tolerance: 0.9 × 0.01 is not exactly 0.009 in binary floating point. */
export const SCREEN_CONSISTENCY_TOL = 1e-12;

/** Spec §8.6 / §10.4: the L0 upper bound on the allocation layer's shareCap, playbookWeightCap ÷ grossExposureCap. */
export function shareCapBound(screens: Pick<ScreenConfig, "playbookWeightCap">, risk: Pick<AccountRiskPolicy, "grossExposureCap">): number {
  return screens.playbookWeightCap / risk.grossExposureCap;
}

/** Whether `shareCap` lies above the L0 bound (float noise in the passing direction tolerated). */
export function shareCapAboveBound(shareCap: number, screens: Pick<ScreenConfig, "playbookWeightCap">, risk: Pick<AccountRiskPolicy, "grossExposureCap">): boolean {
  return !(shareCap <= shareCapBound(screens, risk) + SCREEN_CONSISTENCY_TOL);
}

/**
 * Why `screens` (and the allocation `shareCap`, when given) do not agree with the risk policy, or null:
 * accountTailMin = −0.9 × dailyLossGate, accountMaxDrawdown = 0.9 × drawdownGate, playbookWeightCap ≤ grossExposureCap,
 * shareCap ≤ playbookWeightCap ÷ grossExposureCap, each within SCREEN_CONSISTENCY_TOL.
 */
export function accountScreenProblem(screens: ScreenConfig, risk: AccountRiskPolicy, shareCap: number | null): string | null {
  const own = screenConfigProblem(screens);
  if (own !== null) return own;
  const out: string[] = [];
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= SCREEN_CONSISTENCY_TOL;
  const tail = -ACCOUNT_LIMIT_FACTOR * risk.dailyLossGate, dd = ACCOUNT_LIMIT_FACTOR * risk.drawdownGate;
  if (!near(screens.accountTailMin, tail)) out.push(`accountTailMin ${screens.accountTailMin} must equal −0.9 × dailyLossGate ${risk.dailyLossGate} (${tail})`);
  if (!near(screens.accountMaxDrawdown, dd)) out.push(`accountMaxDrawdown ${screens.accountMaxDrawdown} must equal 0.9 × drawdownGate ${risk.drawdownGate} (${dd})`);
  if (!(screens.playbookWeightCap <= risk.grossExposureCap + SCREEN_CONSISTENCY_TOL)) {
    out.push(`playbookWeightCap ${screens.playbookWeightCap} must not exceed grossExposureCap ${risk.grossExposureCap}`);
  }
  if (shareCap !== null && shareCapAboveBound(shareCap, screens, risk)) {
    out.push(`allocation shareCap ${shareCap} must not exceed playbookWeightCap ÷ grossExposureCap (${shareCapBound(screens, risk)})`);
  }
  return out.length === 0 ? null : out.join("; ");
}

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
  const problem = screenConfigProblem(cfg);
  if (problem !== null) throw new ScreenConfigError(problem);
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

/**
 * Absolute screens against cash (design §8.6, account-level since the 2026-11-28 revision): `scores` are full-budget
 * playbook day scores; they are scaled by `playbookWeightCap` first, then the cvar and the compounded maximum drawdown of
 * the scaled series are compared with the account limits. A config without the account fields throws ScreenConfigError
 * (a NaN comparison would otherwise pass silently).
 */
export function screenAbsolute(i: { violations: number; scores: readonly number[]; exposure: ExposureCounts }, cfg: ScreenConfig): ScreenResult {
  const problem = screenConfigProblem(cfg);
  if (problem !== null) throw new ScreenConfigError(problem);
  if (i.violations > 0) return fail("VIOLATIONS", `${i.violations} violations`);
  const w = cfg.playbookWeightCap;
  const account = i.scores.map((s) => s * w);
  const c = cvar(account, cfg.tailQ);
  if (c !== null && below(c, cfg.accountTailMin)) return fail("TAIL", `account cvar ${c} (day scores × ${w}) below ${cfg.accountTailMin}`);
  const m = maxDrawdown(account);
  if (above(m, cfg.accountMaxDrawdown)) return fail("TAIL", `account max drawdown ${m} (day scores × ${w}) above ${cfg.accountMaxDrawdown}`);
  if (i.exposure.filled > 0 && above(i.exposure.exitBlocked / i.exposure.filled, cfg.absExitBlockedMax)) {
    return fail("BLOCKED", `exit blocked ${i.exposure.exitBlocked}/${i.exposure.filled} above ${cfg.absExitBlockedMax}`);
  }
  return { pass: true };
}

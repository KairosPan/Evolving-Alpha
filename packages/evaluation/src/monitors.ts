import { seqStat } from "#evaluation/sequential.ts";
import type { SeqStat } from "#evaluation/sequential.ts";

export interface MonitorConfig { window: number; minDays: number; z: number; nwLag: number }
export const MONITOR_INITIAL: MonitorConfig = { window: 60, minDays: 20, z: 1.6448536269514722, nwLag: 4 };

/**
 * Non-finite diffs throw RangeError (a monitor must fail loud, not silently never trigger).
 * Float policy: the z trigger is the exact inequality `z <= -cfg.z` (no tolerance; ties fire, i.e. the safe side).
 * Ratio alarms compare `count / length > maxRatio`; an integer division is correctly rounded, so a ratio that equals
 * a decimal limit exactly (2/20 vs 0.1) compares equal and does not fire. The divergence alarm computes each side's
 * compounded return as a product minus one and allows a few ulps of rounding (4·EPS·max(1,|tol|)) so a gap that
 * equals the tolerance exactly does not fire; that slack (~1e-15) is far below any meaningful return difference.
 */
export function monitorCheck(diffs: readonly number[], cfg: MonitorConfig): { armed: boolean; stat: SeqStat | null; triggered: boolean } {
  for (const d of diffs) if (!Number.isFinite(d)) throw new RangeError(`monitorCheck: non-finite diff ${d}`);
  const recent = diffs.slice(Math.max(0, diffs.length - cfg.window));
  if (recent.length < cfg.minDays) return { armed: false, stat: null, triggered: false };
  const stat = seqStat(recent, cfg.nwLag);
  return { armed: true, stat, triggered: stat.z <= -cfg.z };
}

/** Walks the series day by day; null (incomplete) days are skipped and the window restarts the day after a trigger. */
export function runMonitor(diffs: readonly (number | null)[], cfg: MonitorConfig): { triggers: number[]; armedDays: number } {
  const triggers: number[] = [];
  let armedDays = 0;
  let sinceTrigger: number[] = [];
  diffs.forEach((d, i) => {
    if (d === null) return;
    if (!Number.isFinite(d)) throw new RangeError(`runMonitor: non-finite diff ${d} at index ${i}`);
    sinceTrigger.push(d);
    const r = monitorCheck(sinceTrigger, cfg);
    if (r.armed) armedDays++;
    if (r.triggered) {
      triggers.push(i);
      sinceTrigger = [];
    }
  });
  return { triggers, armedDays };
}

/** Counts distinct rollback days d with d <= today and today - d < windowDays; future days and duplicates are ignored. */
export function rollbackAlarm(rollbackDays: readonly number[], today: number, cfg: { count: number; windowDays: number }): boolean {
  return new Set(rollbackDays.filter((d) => d <= today && today - d < cfg.windowDays)).size >= cfg.count;
}

export function incompleteAlarm(incomplete: readonly boolean[], cfg: { window: number; maxRatio: number }): boolean {
  const recent = incomplete.slice(Math.max(0, incomplete.length - cfg.window));
  if (recent.length === 0) return false;
  return recent.filter(Boolean).length / recent.length > cfg.maxRatio;
}

function compounded(returns: readonly number[]): number {
  return returns.reduce((p, r) => p * (1 + r), 1) - 1;
}

export function divergenceAlarm(
  scoreReturns: readonly number[],
  accountReturns: readonly number[],
  cfg: { window: number; tolerance: number } | null,
): boolean {
  if (cfg === null) return false;
  if (scoreReturns.length !== accountReturns.length) throw new Error("divergenceAlarm: series must be the same length");
  const from = Math.max(0, scoreReturns.length - cfg.window);
  const gap = Math.abs(compounded(scoreReturns.slice(from)) - compounded(accountReturns.slice(from)));
  return gap > cfg.tolerance + 4 * Number.EPSILON * Math.max(1, Math.abs(cfg.tolerance));
}

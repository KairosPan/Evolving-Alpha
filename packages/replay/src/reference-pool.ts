import type { Code, IsoDate } from "#data/types.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { isEntryEligible, limitPct, limitPrices } from "#data/rules.ts";
import type { Signal } from "#ledger/types.ts";
import type { SettleContext } from "#replay/settle.ts";
import { settleSignal } from "#replay/settle.ts";

export interface Baseline {
  status: "SCORED" | "PENDING" | "NO_DATA";
  b: number | null;
  members: number;
  filled: number;
  unfillable: number;
  missing: number;
  pending: number;
}

/** Eligible stocks that closed at the limit-up price without a one-word board, ascending by code. */
export function strongPortfolio(view: AsOfView): Code[] {
  const date = view.asOf;
  const out: Code[] = [];
  for (const code of view.universe()) {
    const bar = view.bar(code, date);
    if (bar === undefined) continue;
    const ok = isEntryEligible({
      security: view.security(code),
      bar,
      tradingDaysSinceListing: view.tradingDaysSinceListing(code),
      date,
    });
    if (!ok.ok) continue;
    const up = limitPrices(bar.preclose, limitPct(code, date, false)).up;
    if (bar.close !== up) continue;
    if (bar.open === up && bar.high === up && bar.low === up) continue;
    out.push(code);
  }
  return out.sort();
}

export function referenceSignal(
  code: Code,
  signalDate: IsoDate,
  decisionDate: IsoDate | null,
  holdDays: number,
  snapshotId: string,
): Signal {
  return {
    signalId: `ref:strong-portfolio:${signalDate}:${code}`,
    playbookId: "ref:strong-portfolio",
    playbookHash: "ref-v1",
    code,
    signalDate,
    decisionDate,
    priority: 0,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: holdDays, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" },
    snapshotId,
    env: "replay",
  };
}

export function baselineReturn(pool: readonly Code[], signalDate: IsoDate, holdDays: number, ctx: SettleContext): Baseline {
  const decisionDate = ctx.store.nextTradingDay(signalDate);
  const snapshotId = `ref:${signalDate}`;
  let filled = 0, unfillable = 0, missing = 0, pending = 0;
  let sum = 0;
  for (const code of pool) {
    const o = settleSignal(referenceSignal(code, signalDate, decisionDate, holdDays, snapshotId), ctx);
    if (o.status === "FILLED") {
      filled++;
      sum += o.r as number;
    } else if (o.status === "UNFILLABLE") unfillable++;
    else if (o.status === "MISSING") missing++;
    else pending++; // OPEN | EXIT_BLOCKED
  }
  const base = { members: pool.length, filled, unfillable, missing, pending };
  if (pool.length === 0) return { status: "SCORED", b: 0, ...base };
  if (pending > 0) return { status: "PENDING", b: null, ...base };
  const n = filled + unfillable;
  if (n === 0) return { status: "NO_DATA", b: null, ...base };
  return { status: "SCORED", b: sum / n, ...base };
}

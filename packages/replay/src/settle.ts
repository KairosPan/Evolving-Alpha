import type { DailyBar, IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { limitPct, limitPrices, UnknownRuleError } from "#data/rules.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { ExitPolicy, FillLeg, Outcome, Signal, SlippageProfile } from "#ledger/types.ts";
import { buyCostRate, sellCostRate } from "#replay/costs.ts";
import type { FillResult, Limits } from "#replay/fill.ts";
import { buyOpenMarketable, buyPassiveLimit, sellOpenMarketable, sellPassiveLimit } from "#replay/fill.ts";

export interface SettleContext {
  store: DailyStore;
  ruler: Ruler;
  rulerHash: string;
  profile: SlippageProfile;
}

export class InvalidSignalError extends Error {}

const round6 = (x: number): number => Number(x.toFixed(6));

type ExitReason = "TIME" | "STOP" | "TAKE_PROFIT";

/** Why an exit policy is unusable under `ruler`, or null when it is valid. */
export function exitPolicyProblem(exit: ExitPolicy, ruler: Pick<Ruler, "maxHoldDays">): string | null {
  const { maxHoldDays: h, stopLossPct: sl, takeProfitPct: tp } = exit;
  if (!Number.isInteger(h) || h < 1 || h > ruler.maxHoldDays) return `maxHoldDays ${h} outside 1..${ruler.maxHoldDays}`;
  if (sl !== null && !(sl > -1 && sl < 0)) return `stopLossPct ${sl} outside (-1, 0)`;
  if (tp !== null && !(tp > 0)) return `takeProfitPct ${tp} must be positive`;
  return null;
}

function validate(signal: Signal, ruler: Ruler): void {
  const problem = exitPolicyProblem(signal.exit, ruler);
  if (problem !== null) throw new InvalidSignalError(`${signal.signalId}: ${problem}`);
}

/** Limit band for a bar, or the tag explaining why it cannot be known. */
function limitsFor(code: string, bar: DailyBar): Limits | string[] {
  if (bar.riskWarning === null) return ["RULE_INPUT_UNKNOWN"];
  try {
    return limitPrices(bar.preclose, limitPct(code, bar.date, bar.riskWarning));
  } catch (e) {
    if (e instanceof UnknownRuleError) return ["RULE_UNKNOWN"];
    throw e;
  }
}

export function settleSignal(signal: Signal, ctx: SettleContext): Outcome {
  const { store, ruler } = ctx;
  validate(signal, ruler);

  const tags = new Set<string>();
  let factor = 1;
  let blockedDays = 0;
  let entry: FillLeg | null = null;
  let exit: (FillLeg & { reason: ExitReason }) | null = null;
  let lastUsed: IsoDate | null = null;
  let status: Outcome["status"] = "OPEN";
  let r: number | null = null;

  const result = (): Outcome => {
    const legs: FillLeg[] = [...(entry ? [entry] : []), ...(exit ? [exit] : [])];
    const fillModel = legs.length === 0 ? null : legs.some((l) => l.basis === "OPEN_SLIPPED") ? "D_OPEN_APPROX" : "D_PASSIVE";
    return {
      signalId: signal.signalId,
      rulerHash: ctx.rulerHash,
      profile: ctx.profile,
      status,
      fillModel,
      entry,
      exit,
      blockedDays,
      corporateActionFactor: factor,
      r,
      b: null,
      a: null,
      tags: [...tags].sort(),
      touchedDates: entry !== null || lastUsed !== null ? [signal.decisionDate as IsoDate, (lastUsed ?? signal.decisionDate) as IsoDate] : null,
    };
  };

  const D = signal.decisionDate;
  if (D === null || D > store.lastDate) return result();
  lastUsed = D;

  // Entry.
  const entryBar = store.bar(signal.code, D);
  if (entryBar === undefined) {
    status = "MISSING";
    tags.add("NO_BAR_AT_ENTRY");
    return result();
  }
  const entryLimits = limitsFor(signal.code, entryBar);
  if (Array.isArray(entryLimits)) {
    status = "MISSING";
    for (const t of entryLimits) tags.add(t);
    return result();
  }
  const slip = ruler.slippageBps[ctx.profile];
  const spec = signal.entry;
  const bought: FillResult = spec.mode === "OPEN_MARKETABLE"
    ? buyOpenMarketable(entryBar, entryLimits, spec.upperBoundCents, slip)
    : buyPassiveLimit(entryBar, entryLimits, spec.limitCents);
  if (!bought.filled) {
    status = "UNFILLABLE";
    tags.add(bought.reason);
    return result();
  }
  const buy: FillLeg = { date: D, priceCents: bought.priceCents, basis: bought.basis };
  entry = buy;

  // Holding.
  const { maxHoldDays: H, stopLossPct, takeProfitPct } = signal.exit;
  let pending: "TIME" | "STOP" | null = null;
  const stopHit = (bar: DailyBar): boolean =>
    stopLossPct !== null && bar.status === "TRADED" && round6(bar.close * factor) <= round6(buy.priceCents * (1 + stopLossPct));
  if (stopHit(entryBar)) {
    pending = "STOP";
    tags.add("STOP_HIT");
  }
  const targetCents = takeProfitPct === null ? null : Math.ceil(round6(buy.priceCents * (1 + takeProfitPct)));

  let day: IsoDate = D;
  for (let k = 1; ; k++) {
    const next = store.nextTradingDay(day);
    if (next === null || next > store.lastDate) {
      status = blockedDays > 0 ? "EXIT_BLOCKED" : "OPEN";
      return result();
    }
    day = next;
    lastUsed = day;

    const bar = store.bar(signal.code, day);
    if (bar === undefined) {
      const sc = store.security(signal.code);
      status = "MISSING";
      tags.add(sc?.delistDate != null && sc.delistDate <= day ? "DELISTED_WHILE_HELD" : "NO_BAR_DURING_HOLD");
      return result();
    }
    const limits = limitsFor(signal.code, bar);
    if (Array.isArray(limits)) {
      status = "MISSING";
      for (const t of limits) tags.add(t);
      return result();
    }

    const prev = store.lastBarBefore(signal.code, day);
    if (prev !== undefined && prev.close !== bar.preclose) {
      factor *= prev.close / bar.preclose;
      tags.add("CORPORATE_ACTION");
    }
    if (k >= H && pending === null) pending = "TIME";

    let sold: FillResult | null = null;
    let reason: ExitReason | null = null;
    if (pending !== null) {
      sold = sellOpenMarketable(bar, limits, slip);
      if (sold.filled) reason = pending;
      else {
        blockedDays++;
        tags.add("EXIT_WAS_BLOCKED");
        tags.add(sold.reason);
      }
    } else if (targetCents !== null && k < H) {
      sold = sellPassiveLimit(bar, limits, Math.ceil(round6(targetCents / factor)));
      if (sold.filled) {
        reason = "TAKE_PROFIT";
        tags.add("TAKE_PROFIT_HIT");
      }
    }

    if (sold !== null && sold.filled && reason !== null) {
      exit = { date: day, priceCents: sold.priceCents, basis: sold.basis, reason };
      const notional = ruler.orderNotionalCny;
      r = (sold.priceCents * factor * (1 - sellCostRate(day, notional))) / (buy.priceCents * (1 + buyCostRate(D, notional))) - 1;
      if (bar.open * 100 <= bar.preclose * 95) tags.add("GAP_DOWN_AT_EXIT");
      status = "FILLED";
      return result();
    }

    if (pending === null && stopHit(bar)) {
      pending = "STOP";
      tags.add("STOP_HIT");
    }
  }
}

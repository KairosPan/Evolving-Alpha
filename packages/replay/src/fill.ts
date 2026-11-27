import type { DailyBar } from "#data/types.ts";

export type FillResult =
  | { filled: true; priceCents: number; basis: "OPEN_SLIPPED" | "PASSIVE_LIMIT" }
  | {
      filled: false;
      reason:
        | "NO_BAR"
        | "SUSPENDED"
        | "LIMIT_UP_AT_OPEN"
        | "NEAR_LIMIT_UP"
        | "ABOVE_PLAN_BAND"
        | "LIMIT_DOWN_AT_OPEN"
        | "PASSIVE_OUT_OF_BAND"
        | "PASSIVE_NOT_REACHED";
    };

export interface Limits {
  up: number;
  down: number;
}

type Unfilled = Extract<FillResult, { filled: false }>;
const no = (reason: Unfilled["reason"]): FillResult => ({ filled: false, reason });

/** A missing row is checked before suspension. Returns the usable bar or the refusal. */
function usable(bar: DailyBar | undefined): DailyBar | FillResult {
  if (bar === undefined) return no("NO_BAR");
  if (bar.status === "SUSPENDED") return no("SUSPENDED");
  return bar;
}

function isRefusal(x: DailyBar | FillResult): x is FillResult {
  return "filled" in x;
}

export function buyOpenMarketable(bar: DailyBar | undefined, limits: Limits, upperBoundCents: number | null, slipBps: number): FillResult {
  const b = usable(bar);
  if (isRefusal(b)) return b;
  if (b.open >= limits.up) return no("LIMIT_UP_AT_OPEN");
  const p = Math.floor((b.open * (10000 + slipBps) + 9999) / 10000); // integer ceil
  if (p >= limits.up) return no("NEAR_LIMIT_UP");
  if (upperBoundCents !== null && p > upperBoundCents) return no("ABOVE_PLAN_BAND");
  return { filled: true, priceCents: p, basis: "OPEN_SLIPPED" };
}

export function sellOpenMarketable(bar: DailyBar | undefined, limits: Limits, slipBps: number): FillResult {
  const b = usable(bar);
  if (isRefusal(b)) return b;
  if (b.open <= limits.down) return no("LIMIT_DOWN_AT_OPEN");
  const p = Math.max(Math.floor((b.open * (10000 - slipBps)) / 10000), limits.down);
  return { filled: true, priceCents: p, basis: "OPEN_SLIPPED" };
}

export function buyPassiveLimit(bar: DailyBar | undefined, limits: Limits, limitCents: number): FillResult {
  const b = usable(bar);
  if (isRefusal(b)) return b;
  if (limitCents < limits.down || limitCents > limits.up) return no("PASSIVE_OUT_OF_BAND");
  if (b.low < limitCents) return { filled: true, priceCents: limitCents, basis: "PASSIVE_LIMIT" };
  return no("PASSIVE_NOT_REACHED");
}

export function sellPassiveLimit(bar: DailyBar | undefined, limits: Limits, limitCents: number): FillResult {
  const b = usable(bar);
  if (isRefusal(b)) return b;
  if (limitCents < limits.down || limitCents > limits.up) return no("PASSIVE_OUT_OF_BAND");
  if (b.high > limitCents) return { filled: true, priceCents: limitCents, basis: "PASSIVE_LIMIT" };
  return no("PASSIVE_NOT_REACHED");
}

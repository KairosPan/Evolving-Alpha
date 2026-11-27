import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { SlippageProfile } from "#ledger/types.ts";

export interface SplitConfig {
  historyStart: IsoDate;
  historyEnd: IsoDate;
  devFraction: number;
  valFraction: number;
  embargoTradingDays: number;
  sealedWeekSalt: string;
  sealedWeekShare: number;
}

export interface Ruler {
  id: string;
  slotsPerPlaybook: number;
  slippageBps: Record<SlippageProfile, number>;
  orderNotionalCny: number;
  maxHoldDays: number;
  referenceHoldDays: number;
  incompleteDayMaxRatio: number;
  split: SplitConfig;
  bootstrap: { blockLength: number; resamples: number; seed: number };
  costTableId: string;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export const RULER_R0_DRAFT: Readonly<Ruler> = deepFreeze<Ruler>({
  id: "r0-draft",
  slotsPerPlaybook: 2,
  slippageBps: { base: 30, conservative: 60, extreme: 120 },
  orderNotionalCny: 12_500,
  maxHoldDays: 10,
  referenceHoldDays: 1,
  incompleteDayMaxRatio: 0.1,
  split: {
    historyStart: "2018-01-02",
    historyEnd: "2026-11-27",
    devFraction: 0.6,
    valFraction: 0.25,
    embargoTradingDays: 10,
    sealedWeekSalt: "lunhui-r0",
    sealedWeekShare: 0.25,
  },
  bootstrap: { blockLength: 5, resamples: 10_000, seed: 20261127 },
  costTableId: "cn-a-2015-08",
});

export function rulerHash(r: Ruler): string {
  return sha256Hex(canonicalJson(r));
}

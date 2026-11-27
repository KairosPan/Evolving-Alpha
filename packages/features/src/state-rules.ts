import type { MarketState, StateCandidate } from "#ledger/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { MarketDayFeatures } from "#features/market.ts";

export interface StateRules {
  id: "state-rules-v1";
  warmupDays: number;
  minWindowDays: number;
  minUniverse: number;
  confirmDays: number;
  immediate: readonly MarketState[];
  conflict: { strongMa3Min: number; limitDownMin: number };
  retreat: { strongMa3Max: number; limitDownMin: number; brokenRateMin: number };
  climax: { limitUpMin: number; heightMin: number };
  repair: { from: readonly MarketState[]; strongMin: number; limitDownMax: number };
  ignition: { from: readonly MarketState[]; limitUpMin: number; strongMin: number };
  expansion: { strongMa3Min: number; heightMin: number; brokenRateMax: number };
  chaos: { heightMax: number; limitUpMax: number; strongMa3AbsMax: number };
}

function deepFreeze<T>(o: T): T {
  if (typeof o === "object" && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

// Prior initial values, to be calibrated on DEV only; see design section 4.
export const STATE_RULES_V1: StateRules = deepFreeze({
  id: "state-rules-v1",
  warmupDays: 60,
  minWindowDays: 20,
  minUniverse: 500,
  confirmDays: 2,
  immediate: ["UNKNOWN", "RETREAT"],
  conflict: { strongMa3Min: 0.01, limitDownMin: 20 },
  retreat: { strongMa3Max: -0.02, limitDownMin: 20, brokenRateMin: 0.4 },
  climax: { limitUpMin: 100, heightMin: 6 },
  repair: { from: ["RETREAT"], strongMin: 0.01, limitDownMax: 10 },
  ignition: { from: ["CHAOS", "REPAIR", "UNKNOWN"], limitUpMin: 60, strongMin: 0 },
  expansion: { strongMa3Min: 0.01, heightMin: 4, brokenRateMax: 0.35 },
  chaos: { heightMax: 3, limitUpMax: 40, strongMa3AbsMax: 0.01 },
} satisfies StateRules);

export function stateRulesVersion(r: StateRules): string {
  return `${r.id}:${sha256Hex(canonicalJson(r)).slice(0, 12)}`;
}

export interface StateMemory { state: MarketState; pending: MarketState | null; pendingCount: number }

/** Mean of the non-null prevStrongReturn over the last 3 days of the window; null if all are null. */
function strongMa3(window: readonly MarketDayFeatures[]): number | null {
  const xs = window.slice(-3).map((d) => d.prevStrongReturn).filter((x): x is number => x !== null);
  return xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length;
}

const ge = (x: number | null, min: number): boolean => x !== null && x >= min;
const le = (x: number | null, max: number): boolean => x !== null && x <= max;

/**
 * Today's candidate state from the window (ending today) and the previously confirmed state.
 * `strongMa3*` thresholds read the 3-day mean; `strongMin` thresholds read today's own prevStrongReturn.
 * Any comparison involving null is false.
 */
export function candidateOf(window: readonly MarketDayFeatures[], prev: MarketState, r: StateRules): StateCandidate {
  const today = window[window.length - 1];
  if (today === undefined || window.length < r.minWindowDays || today.universe < r.minUniverse) return "UNKNOWN";
  const ma3 = strongMa3(window);
  const ret = today.prevStrongReturn;
  if (ge(ma3, r.conflict.strongMa3Min) && today.limitDown >= r.conflict.limitDownMin) return "UNKNOWN";
  if (le(ma3, r.retreat.strongMa3Max) && (today.limitDown >= r.retreat.limitDownMin || ge(today.brokenRate, r.retreat.brokenRateMin))) return "RETREAT";
  if (today.limitUp >= r.climax.limitUpMin && today.maxHeight >= r.climax.heightMin) return "CLIMAX";
  if (r.repair.from.includes(prev) && ge(ret, r.repair.strongMin) && today.limitDown <= r.repair.limitDownMax) return "REPAIR";
  if (r.ignition.from.includes(prev) && today.limitUp >= r.ignition.limitUpMin && ge(ret, r.ignition.strongMin)) return "IGNITION";
  if (ge(ma3, r.expansion.strongMa3Min) && today.maxHeight >= r.expansion.heightMin && today.brokenRate !== null && today.brokenRate <= r.expansion.brokenRateMax) return "EXPANSION";
  if (ma3 !== null && Math.abs(ma3) < r.chaos.strongMa3AbsMax && today.maxHeight <= r.chaos.heightMax && today.limitUp <= r.chaos.limitUpMax) return "CHAOS";
  return "HOLD";
}

export function step(mem: StateMemory, cand: StateCandidate, r: StateRules): StateMemory {
  if (cand === "HOLD" || cand === mem.state) return { state: mem.state, pending: null, pendingCount: 0 };
  if (r.immediate.includes(cand)) return { state: cand, pending: null, pendingCount: 0 };
  if (cand === mem.pending) {
    const count = mem.pendingCount + 1;
    return count >= r.confirmDays ? { state: cand, pending: null, pendingCount: 0 } : { state: mem.state, pending: cand, pendingCount: count };
  }
  return { state: mem.state, pending: cand, pendingCount: 1 };
}

export function classifySeries(days: readonly MarketDayFeatures[], r: StateRules): { state: MarketState; candidate: StateCandidate }[] {
  let mem: StateMemory = { state: "UNKNOWN", pending: null, pendingCount: 0 };
  return days.map((_, i) => {
    const candidate = candidateOf(days.slice(0, i + 1), mem.state, r);
    mem = step(mem, candidate, r);
    return { state: mem.state, candidate };
  });
}

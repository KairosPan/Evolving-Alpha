import type { ArmRegistered, ArmShareRow, MarketState } from "#ledger/types.ts";
import type { Registry } from "#playbooks/registry.ts";
import type { ArmSpec } from "#replay/signal-source.ts";

export const CASH_ARM_ID = "arm:cash";
export const REFERENCE_ARM_ID = "arm:reference-pool";
export const LITERAL_ARM_ID = "arm:literal";
export const REFERENCE_PLAYBOOK_ID = "ref:strong-portfolio";

export interface RegisteredArm { spec: ArmSpec; registration: ArmRegistered }

/** Declaration order of MarketState; share rows are listed in this order. */
const STATES: readonly MarketState[] = ["UNKNOWN", "CHAOS", "IGNITION", "EXPANSION", "CLIMAX", "RETREAT", "REPAIR"];

export function cashArm(): RegisteredArm {
  return {
    spec: { armId: CASH_ARM_ID, share: () => 0 },
    registration: { armId: CASH_ARM_ID, kind: "CASH", shares: [], holdDays: null },
  };
}

/** In each state the whole budget is split equally among the compiled playbooks that allow that state. */
export function literalArm(reg: Registry): RegisteredArm {
  const eligible = new Map<MarketState, string[]>();
  for (const s of STATES) {
    eligible.set(s, reg.entries.filter((e) => e.compiled !== null && e.def.allowedStates.includes(s)).map((e) => e.def.id));
  }
  const share = (playbookId: string, state: MarketState): number => {
    const ids = eligible.get(state) ?? [];
    return ids.includes(playbookId) ? 1 / ids.length : 0;
  };
  const shares: ArmShareRow[] = [];
  for (const s of STATES) for (const id of eligible.get(s) ?? []) shares.push({ state: s, playbookId: id, share: share(id, s) });
  return {
    spec: { armId: LITERAL_ARM_ID, share },
    registration: { armId: LITERAL_ARM_ID, kind: "LITERAL", shares, holdDays: null },
  };
}

export function referenceArmRegistration(holdDays: number): ArmRegistered {
  return { armId: REFERENCE_ARM_ID, kind: "REFERENCE_POOL", shares: [], holdDays };
}

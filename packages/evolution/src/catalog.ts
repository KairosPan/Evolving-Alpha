// What a proposal may refer to (design §11.2): the E1 feature library, the operator table and the market states, plus
// the complexity measures G0 checks against the signed budget.
import type { MarketState, Operator, VersionRegistered } from "#ledger/types.ts";
import { NEEDS_N } from "#playbooks/predicate.ts";
import type { Expr, FeatureName } from "#playbooks/types.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";

export interface Catalog {
  features: { name: FeatureName; needsN: boolean; boolean: boolean }[];
  operators: { operator: Operator; layer: "L1c" | "L2" | "L3" | "L4" | "ANY"; scope: "LOCAL" | "GLOBAL" | "TARGET" }[];
  marketStates: MarketState[];
}

// Typed as Record<FeatureName, …> so a feature added to E1 without an entry here fails the typecheck.
const BOOLEAN_FEATURE: Record<FeatureName, boolean> = {
  pct_change: false, is_limit_up_close: true, is_one_word_limit_up: true, is_broken_board: true, is_limit_down_close: true,
  consecutive_boards: false, max_boards_within: false, upper_shadow_pct: false, close_to_ma: false, drawdown_from_peak: false,
  rel_strength: false, amount: false,
  mkt_limit_up: false, mkt_limit_down: false, mkt_broken_rate: false, mkt_max_height: false, mkt_breadth: false, mkt_prev_strong_return: false,
};

// Design §11.2 operator table.
const OPERATORS: Record<Operator, Omit<Catalog["operators"][number], "operator">> = {
  param_patch: { layer: "L2", scope: "LOCAL" },
  predicate_add: { layer: "L3", scope: "LOCAL" },
  predicate_remove: { layer: "L3", scope: "LOCAL" },
  allowed_states_patch: { layer: "L3", scope: "LOCAL" },
  exit_policy_patch: { layer: "L3", scope: "LOCAL" },
  playbook_activate: { layer: "L3", scope: "LOCAL" },
  playbook_retire: { layer: "L3", scope: "LOCAL" },
  state_rule_patch: { layer: "L3", scope: "GLOBAL" },
  allocation_config_patch: { layer: "L1c", scope: "GLOBAL" },
  agent_patch: { layer: "L4", scope: "GLOBAL" },
  ablate: { layer: "ANY", scope: "TARGET" },
};

const MARKET_STATES: Record<MarketState, true> = {
  UNKNOWN: true, CHAOS: true, IGNITION: true, EXPANSION: true, CLIMAX: true, RETREAT: true, REPAIR: true,
};

function deepFreeze<T>(o: T): T {
  if (typeof o === "object" && o !== null) {
    for (const x of Object.values(o)) deepFreeze(x);
    Object.freeze(o);
  }
  return o;
}

export const CATALOG: Catalog = deepFreeze({
  features: (Object.keys(BOOLEAN_FEATURE) as FeatureName[]).map((name) => ({ name, needsN: NEEDS_N.has(name), boolean: BOOLEAN_FEATURE[name] })),
  operators: (Object.keys(OPERATORS) as Operator[]).map((operator) => ({ operator, ...OPERATORS[operator] })),
  marketStates: Object.keys(MARKET_STATES) as MarketState[],
});

export interface ComplexityBudget { maxActivePlaybooks: number; maxLeavesPerPlaybook: number; maxPromptChars: number }

/** Number of comparison leaves. */
export function leafCount(e: Expr): number {
  if ("all" in e) return e.all.reduce((s, x) => s + leafCount(x), 0);
  if ("any" in e) return e.any.reduce((s, x) => s + leafCount(x), 0);
  if ("not" in e) return leafCount(e.not);
  return 1;
}

/** Active playbook scopes, and the leaf count of every playbook scope's `when`, keyed by playbook id. */
export function complexityOf(version: VersionRegistered, defs: DefinitionLibrary): { activePlaybooks: number; leaves: Record<string, number> } {
  let activePlaybooks = 0;
  const leaves: Record<string, number> = {};
  for (const id of Object.keys(version.scopes).sort()) {
    const s = version.scopes[id]!;
    if (s.kind !== "playbook") continue;
    if (s.status === "active") activePlaybooks++;
    leaves[s.playbookId] = leafCount(defs.playbook(s.playbookHash).def.when);
  }
  return { activePlaybooks, leaves };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson } from "#data/hash.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { STATE_RULES_V1, stateRulesProblem, stateRulesVersion } from "#features/state-rules.ts";
import type { LedgerEvent, LedgerRecord, Operator, ScopeDef, ScopeStatus } from "#ledger/types.ts";
import { isMarketFeature, isStockFeature, NEEDS_N } from "#playbooks/predicate.ts";
import type { Expr, PlaybookDef } from "#playbooks/types.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { CATALOG, complexityOf, leafCount } from "#evolution/catalog.ts";
import { OperatorError, applyOperator, diffDefs } from "#evolution/operators.ts";

// All definitions here are synthetic; R05-D-a mirrors the shape of batch-1's R05-D-first-yin.
const RULER = RULER_R0_DRAFT;
const cmp = (feature: string, param: string): Expr => ({ cmp: "gte", left: { feature } as never, right: { param } });
const A: PlaybookDef = {
  id: "R05-D-a", family: "R05", title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR", "EXPANSION"],
  params: { minPriorBoards: 2, yinDrop: -0.05 },
  when: { all: [
    { cmp: "gte", left: { feature: "consecutive_boards", lag: 1 }, right: { param: "minPriorBoards" } },
    { cmp: "eq", left: { feature: "is_one_word_limit_up", lag: 1 }, right: { const: 0 } },
    { cmp: "lte", left: { feature: "pct_change" }, right: { param: "yinDrop" } },
  ] },
  entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards", lag: 1 }, notes: "",
};
const B: PlaybookDef = { ...structuredClone(A), id: "R05-D-b", when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minPriorBoards" } } };
const C: PlaybookDef = { ...structuredClone(A), id: "R05-D-c" };
const hA = defHashOf("playbook", A), hB = defHashOf("playbook", B), hC = defHashOf("playbook", C);
const pb = (d: PlaybookDef, h: string, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: d.id, playbookHash: h, status });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const stored = (kind: "playbook" | "state_rules" | "allocation_config", body: unknown): LedgerRecord =>
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf(kind, body), kind, body } });
const defs = foldDefinitions([
  stored("playbook", A), stored("playbook", B), stored("playbook", C),
  stored("state_rules", STATE_RULES_V1), stored("allocation_config", ALLOCATION_CONFIG_INITIAL),
]);
const v = genesisVersion({
  scopes: {
    "playbook:R05-D-a": pb(A, hA, "active"), "playbook:R05-D-b": pb(B, hB, "shadow"), "playbook:R05-D-c": pb(C, hC, "retired"),
    state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) },
    allocation_config: { kind: "allocation_config", configHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL) },
    agent: { kind: "agent", configHash: null },
  },
  rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-12-01",
});

const pp = (operator: Operator, diff: unknown) => ({ scope: "playbook:R05-D-a", operator, diff });
const newPlaybook = (a: { stored: { body: unknown } | null }): PlaybookDef => a.stored!.body as PlaybookDef;
const pbDef = (a: { newDef: ScopeDef }) => a.newDef as Extract<ScopeDef, { kind: "playbook" }>;

test("param_patch yields a new playbook hash and keeps the status", () => {
  const a = applyOperator({ scope: "playbook:R05-D-a", operator: "param_patch", diff: { params: { minPriorBoards: 3 } } }, v, defs, RULER);
  assert.notEqual((a.newDef as { playbookHash: string }).playbookHash, hA);
  assert.equal((a.newDef as { status: string }).status, "active");
  assert.equal(a.stored?.kind, "playbook");
  assert.equal(a.stored?.defHash, pbDef(a).playbookHash);
  assert.equal(pbDef(a).playbookHash, defHashOf("playbook", newPlaybook(a)));
  assert.deepEqual(newPlaybook(a).params, { minPriorBoards: 3, yinDrop: -0.05 });
  assert.equal(A.params.minPriorBoards, 2, "the stored definition is not mutated");
  assert.equal(applyOperator({ scope: "playbook:R05-D-b", operator: "param_patch", diff: { params: { minPriorBoards: 3 } } }, v, defs, RULER).newDef.kind, "playbook");
  assert.equal(pbDef(applyOperator({ scope: "playbook:R05-D-b", operator: "param_patch", diff: { params: { minPriorBoards: 3 } } }, v, defs, RULER)).status, "shadow");
});

test("param_patch keys must already exist", () => {
  assert.throws(() => applyOperator(pp("param_patch", { params: { minPriorBoardz: 3 } }), v, defs, RULER), (e: unknown) => e instanceof OperatorError && /minPriorBoardz/.test(e.message));
});

test("operator bounds are enforced", () => {
  assert.throws(() => applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 11 } }), v, defs, RULER), /maxHoldDays/);
  assert.throws(() => applyOperator(pp("allowed_states_patch", { add: [], remove: ["REPAIR", "EXPANSION"] }), v, defs, RULER), /allowedStates/);
  assert.throws(() => applyOperator(pp("predicate_remove", { index: 7 }), v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.4, offThreshold: 0.6 } } }, v, defs, RULER), OperatorError);
});

test("a looser ruler is not capped at the draft's 10 days", () => {
  const loose = { ...RULER, maxHoldDays: 15 };
  const a = applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 15 } }), v, defs, loose);
  assert.equal(newPlaybook(a).exit.maxHoldDays, 15);
  assert.equal(foldDefinitions([stored("playbook", newPlaybook(a))], loose).playbook(pbDef(a).playbookHash).def.exit.maxHoldDays, 15);
  assert.throws(() => applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 16 } }), v, defs, loose), /maxHoldDays/);
});

test("the ruler passed in, not the draft ruler, bounds maxHoldDays", () => {
  assert.throws(() => applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 4 } }), v, defs, { ...RULER, maxHoldDays: 3 }), /maxHoldDays/);
  const a = applyOperator(pp("exit_policy_patch", { exit: { maxHoldDays: 3, stopLossPct: -0.05 } }), v, defs, RULER);
  assert.deepEqual(newPlaybook(a).exit, { maxHoldDays: 3, stopLossPct: -0.05, takeProfitPct: null });
});

test("predicate operators act on the top level of when.all and keep at least one predicate", () => {
  const extra: Expr = { cmp: "lte", left: { feature: "upper_shadow_pct" }, right: { const: 0.05 } };
  const added = newPlaybook(applyOperator(pp("predicate_add", { expr: extra }), v, defs, RULER));
  assert.equal((added.when as { all: Expr[] }).all.length, 4);
  assert.deepEqual((added.when as { all: Expr[] }).all[3], extra);
  const swapped = newPlaybook(applyOperator(pp("predicate_add", { expr: extra, removeIndex: 1 }), v, defs, RULER));
  assert.deepEqual((swapped.when as { all: Expr[] }).all, [(A.when as { all: Expr[] }).all[0], extra, (A.when as { all: Expr[] }).all[2]]);
  assert.throws(() => applyOperator(pp("predicate_add", { expr: extra, removeIndex: 3 }), v, defs, RULER), OperatorError);
  const removed = newPlaybook(applyOperator(pp("predicate_remove", { index: 0 }), v, defs, RULER));
  assert.deepEqual((removed.when as { all: Expr[] }).all, (A.when as { all: Expr[] }).all.slice(1));
  assert.throws(() => applyOperator(pp("predicate_add", { expr: { cmp: "gt", left: { feature: "no_such" }, right: { const: 0 } } }), v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator(pp("predicate_add", { expr: { cmp: "gt", left: { param: "nope" }, right: { const: 0 } } }), v, defs, RULER), OperatorError);
  // R05-D-b's `when` is a single comparison, not an `all`.
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-b", operator: "predicate_remove", diff: { index: 0 } }, v, defs, RULER), /when\.all/);
  const one = applyOperator(pp("predicate_remove", { index: 0 }), v, defs, RULER);
  const v1 = { ...v, scopes: { ...v.scopes, "playbook:R05-D-a": one.newDef } };
  const defs1 = foldDefinitions([stored("playbook", newPlaybook(one))]);
  const two = applyOperator(pp("predicate_remove", { index: 0 }), v1, defs1, RULER);
  const v2 = { ...v, scopes: { ...v.scopes, "playbook:R05-D-a": two.newDef } };
  assert.throws(() => applyOperator(pp("predicate_remove", { index: 0 }), v2, foldDefinitions([stored("playbook", newPlaybook(two))]), RULER), /at least one/);
});

test("predicate_add with insertIndex inserts at that position, and re-inserting a removed predicate restores the hash", () => {
  const all = (A.when as { all: Expr[] }).all;
  const extra: Expr = { cmp: "lte", left: { feature: "upper_shadow_pct" }, right: { const: 0.05 } };
  assert.deepEqual((newPlaybook(applyOperator(pp("predicate_add", { expr: extra, insertIndex: 0 }), v, defs, RULER)).when as { all: Expr[] }).all, [extra, ...all]);
  assert.deepEqual((newPlaybook(applyOperator(pp("predicate_add", { expr: extra, insertIndex: 3 }), v, defs, RULER)).when as { all: Expr[] }).all, [...all, extra]);
  assert.throws(() => applyOperator(pp("predicate_add", { expr: extra, insertIndex: 4 }), v, defs, RULER), /insertIndex/);
  assert.throws(() => applyOperator(pp("predicate_add", { expr: extra, insertIndex: 0, removeIndex: 0 }), v, defs, RULER), OperatorError);
  // Remove the middle predicate, then revive: diffDefs(current, old) must restore the old hash.
  const removed = applyOperator(pp("predicate_remove", { index: 1 }), v, defs, RULER);
  const cur = newPlaybook(removed);
  const back = diffDefs(cur, A);
  assert.deepEqual(back, { operator: "predicate_add", diff: { expr: all[1], insertIndex: 1 } });
  const v1 = { ...v, scopes: { ...v.scopes, "playbook:R05-D-a": removed.newDef } };
  const revived = applyOperator(pp(back!.operator, back!.diff), v1, foldDefinitions([stored("playbook", cur)]), RULER);
  assert.equal(pbDef(revived).playbookHash, hA);
});

test("allowed_states_patch adds and removes states", () => {
  const a = newPlaybook(applyOperator(pp("allowed_states_patch", { add: ["IGNITION"], remove: ["REPAIR"] }), v, defs, RULER));
  assert.deepEqual(a.allowedStates, ["EXPANSION", "IGNITION"]);
  assert.throws(() => applyOperator(pp("allowed_states_patch", { add: ["REPAIR"], remove: [] }), v, defs, RULER), /allowedStates/);
  assert.throws(() => applyOperator(pp("allowed_states_patch", { add: [], remove: ["CLIMAX"] }), v, defs, RULER), /allowedStates/);
});

test("a patch that leaves the definition unchanged is refused", () => {
  assert.throws(() => applyOperator(pp("param_patch", { params: { minPriorBoards: 2 } }), v, defs, RULER), /unchanged/);
  assert.throws(() => applyOperator(pp("allowed_states_patch", { add: [], remove: [] }), v, defs, RULER), /unchanged/);
});

test("playbook_activate and playbook_retire only change the status", () => {
  const act = applyOperator({ scope: "playbook:R05-D-b", operator: "playbook_activate", diff: {} }, v, defs, RULER);
  assert.deepEqual(act.newDef, pb(B, hB, "active"));
  assert.equal(act.stored, null);
  assert.deepEqual(applyOperator({ scope: "playbook:R05-D-c", operator: "playbook_activate", diff: { status: { from: "retired", to: "active" } } }, v, defs, RULER).newDef, pb(C, hC, "active"));
  assert.throws(() => applyOperator(pp("playbook_activate", {}), v, defs, RULER), /active/);
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-b", operator: "playbook_activate", diff: { status: { from: "retired", to: "active" } } }, v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-b", operator: "playbook_activate", diff: { status: { from: "shadow", to: "retired" } } }, v, defs, RULER), OperatorError);
  const ret = applyOperator(pp("playbook_retire", {}), v, defs, RULER);
  assert.deepEqual(ret.newDef, pb(A, hA, "retired"));
  assert.equal(ret.stored, null);
  assert.deepEqual(applyOperator({ scope: "playbook:R05-D-b", operator: "playbook_retire", diff: {} }, v, defs, RULER).newDef, pb(B, hB, "retired"));
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-c", operator: "playbook_retire", diff: {} }, v, defs, RULER), /retired/);
});

test("state_rule_patch changes the rule version", () => {
  const a = applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { retreat: { limitDownMin: 21 } } } }, v, defs, RULER);
  assert.match((a.newDef as { ruleVersion: string }).ruleVersion, /^state-rules-v1:[0-9a-f]{12}$/);
  assert.notEqual((a.newDef as { ruleVersion: string }).ruleVersion, stateRulesVersion(STATE_RULES_V1));
  const body = a.stored!.body as typeof STATE_RULES_V1;
  assert.equal(a.stored!.kind, "state_rules");
  assert.equal(a.stored!.defHash, defHashOf("state_rules", body));
  assert.equal((a.newDef as { ruleVersion: string }).ruleVersion, stateRulesVersion(body));
  assert.deepEqual(body.retreat, { strongMa3Max: -0.02, limitDownMin: 21, brokenRateMin: 0.4 });
  assert.equal(body.id, "state-rules-v1");
  assert.equal(STATE_RULES_V1.retreat.limitDownMin, 20);
  const arr = applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules: { repair: { from: ["RETREAT", "CHAOS"] } } } }, v, defs, RULER);
  assert.deepEqual((arr.stored!.body as typeof STATE_RULES_V1).repair.from, ["RETREAT", "CHAOS"]);
  for (const rules of [{ id: "x" }, { retreat: { nope: 1 } }, { nope: 1 }, { retreat: { limitDownMin: "21" } }, { retreat: 5 }, { repair: { from: ["NOPE"] } }]) {
    assert.throws(() => applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules } }, v, defs, RULER), OperatorError, JSON.stringify(rules));
  }
});

test("final review C1: state_rule_patch range-checks every rule field (warmupDays -1 wedged the labeler)", () => {
  assert.equal(stateRulesProblem(STATE_RULES_V1), null);
  const bad: unknown[] = [
    { warmupDays: -1 }, { warmupDays: -5 }, { warmupDays: 0 }, { warmupDays: 1.5 }, { warmupDays: 251 },
    { minWindowDays: 0 }, { minWindowDays: 62 }, { confirmDays: 0 }, { confirmDays: 2.5 }, { minUniverse: -1 }, { minUniverse: 0.5 },
    { conflict: { limitDownMin: -1 } }, { climax: { heightMin: -2 } }, { chaos: { limitUpMax: -1 } },
    { retreat: { strongMa3Max: -1.5 } }, { ignition: { strongMin: 2 } }, { retreat: { brokenRateMin: 1.2 } }, { expansion: { brokenRateMax: -0.1 } },
    { chaos: { strongMa3AbsMax: -0.01 } },
  ];
  for (const rules of bad) {
    assert.throws(() => applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules } }, v, defs, RULER), OperatorError, JSON.stringify(rules));
  }
  // In range: accepted.
  for (const rules of [{ warmupDays: 1, minWindowDays: 2, confirmDays: 1 }, { warmupDays: 250 }, { minUniverse: 0 }, { retreat: { strongMa3Max: -1 } }]) {
    assert.doesNotThrow(() => applyOperator({ scope: "state_rules", operator: "state_rule_patch", diff: { rules } }, v, defs, RULER), JSON.stringify(rules));
  }
});

test("allocation_config_patch validates the merged configuration", () => {
  const a = applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { onThreshold: 0.55 } } }, v, defs, RULER);
  const body = a.stored!.body as AllocationConfig;
  assert.deepEqual(body, { ...ALLOCATION_CONFIG_INITIAL, onThreshold: 0.55 });
  assert.deepEqual(a.newDef, { kind: "allocation_config", configHash: defHashOf("allocation_config", body) });
  assert.equal(a.stored!.defHash, defHashOf("allocation_config", body));
  const bad: Partial<AllocationConfig>[] = [
    { offThreshold: 0 }, { onThreshold: 1 }, { onThreshold: 0.4 }, { shareCap: 1.01 }, { shareCap: 0 },
    { maxDailyShareChange: 0 }, { maxDailyShareChange: 0.6 }, { halfLifeSignals: 0 }, { sdFloor: -1 }, { minSdSamples: Number.NaN },
    { conservativeQuantile: 1 }, { minSdSamples: 5.5 }, { priorWeightCapSignals: 20.5 }, { halfLifeSignals: 40.1 },
  ];
  for (const config of bad) {
    assert.throws(() => applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config } }, v, defs, RULER), OperatorError, JSON.stringify(config));
  }
  assert.throws(() => applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { slippageBps: 5 } } }, v, defs, RULER), OperatorError);
  assert.equal(applyOperator({ scope: "allocation_config", operator: "allocation_config_patch", diff: { config: { shareCap: 1, maxDailyShareChange: 1 } } }, v, defs, RULER).newDef.kind, "allocation_config");
});

test("agent_patch from the null agent scope needs a full configuration; prompt sections live on the agent scope only", () => {
  // E5 Task 2 replaced AGENT_LAYER_NOT_AVAILABLE; the agent operators are covered in agent-config.test.ts
  assert.throws(() => applyOperator({ scope: "agent", operator: "agent_patch", diff: { config: {} } }, v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator(pp("ablate", { target: { kind: "prompt_section", sectionId: "s" } }), v, defs, RULER), /applies to scope agent/);
  assert.throws(() => applyOperator({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "s" } } }, v, defs, RULER), /agent layer is off/);
});

test("ablate turns into predicate_remove or playbook_retire", () => {
  assert.deepEqual(applyOperator(pp("ablate", { target: { kind: "predicate", index: 2 } }), v, defs, RULER),
    applyOperator(pp("predicate_remove", { index: 2 }), v, defs, RULER));
  assert.deepEqual(applyOperator(pp("ablate", { target: { kind: "playbook" } }), v, defs, RULER), applyOperator(pp("playbook_retire", {}), v, defs, RULER));
  assert.throws(() => applyOperator(pp("ablate", { target: { kind: "predicate", index: 3 } }), v, defs, RULER), OperatorError);
});

test("scope and operator must match", () => {
  assert.throws(() => applyOperator({ scope: "state_rules", operator: "param_patch", diff: { params: { x: 1 } } }, v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-a", operator: "state_rule_patch", diff: { rules: {} } }, v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "playbook:missing", operator: "param_patch", diff: { params: { x: 1 } } }, v, defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "playbook:R05-D-a", operator: "param_patch", diff: null }, v, defs, RULER), OperatorError);
});

test("leaf count and diffDefs", () => {
  const e: Expr = { all: [cmp("pct_change", "a"), cmp("amount", "b"), cmp("upper_shadow_pct", "c"), cmp("close_to_ma", "d"), { any: [cmp("pct_change", "e"), { not: cmp("amount", "f") }] }] };
  assert.equal(leafCount(e), 6);
  assert.equal(leafCount(A.when), 3);
  const paramsOnly = { ...structuredClone(A), params: { minPriorBoards: 3, yinDrop: -0.05 } };
  assert.deepEqual(diffDefs(A, paramsOnly), { operator: "param_patch", diff: { params: { minPriorBoards: 3 } } });
  assert.equal(diffDefs(A, { ...paramsOnly, exit: { ...A.exit, maxHoldDays: 2 } }), null);
  assert.equal(diffDefs(A, structuredClone(A)), null);
  assert.equal(diffDefs(A, { ...structuredClone(A), title: "other" }), null);
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), exit: { ...A.exit, stopLossPct: -0.05 } }), { operator: "exit_policy_patch", diff: { exit: { stopLossPct: -0.05 } } });
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), allowedStates: ["EXPANSION", "CLIMAX"] }), { operator: "allowed_states_patch", diff: { add: ["CLIMAX"], remove: ["REPAIR"] } });
  const all = (A.when as { all: Expr[] }).all;
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), when: { all: [all[0]!, all[2]!] } }), { operator: "predicate_remove", diff: { index: 1 } });
  const extra = cmp("amount", "minPriorBoards");
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), when: { all: [...all, extra] } }), { operator: "predicate_add", diff: { expr: extra } });
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), when: { all: [all[0]!, extra, all[2]!] } }), { operator: "predicate_add", diff: { expr: extra, removeIndex: 1 } });
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), when: { all: [extra, ...all] } }), { operator: "predicate_add", diff: { expr: extra, insertIndex: 0 } });
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), when: { all: [all[0]!, extra, all[1]!, all[2]!] } }), { operator: "predicate_add", diff: { expr: extra, insertIndex: 1 } });
  assert.equal(diffDefs(A, { ...structuredClone(A), params: { minPriorBoards: 2 } }), null, "a removed param cannot be expressed");
  assert.deepEqual(diffDefs(A, { ...structuredClone(A), allowedStates: ["IGNITION", "EXPANSION"] }), { operator: "allowed_states_patch", diff: { add: ["IGNITION"], remove: ["REPAIR"] } },
    "allowedStates is a set, so the order of the target does not matter");
  assert.equal(diffDefs(A, { ...structuredClone(A), allowedStates: ["EXPANSION", "REPAIR"] }), null, "a reorder alone is no change");
});

test("diffDefs output, applied to the first definition, reproduces the second", () => {
  const targets: PlaybookDef[] = [
    { ...structuredClone(A), params: { minPriorBoards: 4, yinDrop: -0.07 } },
    { ...structuredClone(A), exit: { maxHoldDays: 3, stopLossPct: -0.05, takeProfitPct: 0.1 } },
    { ...structuredClone(A), allowedStates: ["IGNITION", "EXPANSION"] },
    { ...structuredClone(A), when: { all: (A.when as { all: Expr[] }).all.slice(0, 2) } },
    { ...structuredClone(A), when: { all: (A.when as { all: Expr[] }).all.slice(1) } },
    { ...structuredClone(A), when: { all: [cmp("amount", "yinDrop"), ...(A.when as { all: Expr[] }).all] } },
    { ...structuredClone(A), when: { all: [...(A.when as { all: Expr[] }).all, cmp("amount", "yinDrop")] } },
  ];
  for (const t of targets) {
    const d = diffDefs(A, t);
    assert.notEqual(d, null);
    const a = applyOperator(pp(d!.operator, d!.diff), v, defs, RULER);
    assert.equal(pbDef(a).playbookHash, defHashOf("playbook", t));
    assert.equal(canonicalJson((a.stored!.body as PlaybookDef).when), canonicalJson(t.when), "predicate order is reproduced exactly");
  }
});

test("the catalog lists every feature, operator and market state", () => {
  assert.equal(CATALOG.features.length, 18);
  for (const f of CATALOG.features) {
    assert.ok(isStockFeature(f.name) || isMarketFeature(f.name), f.name);
    assert.equal(f.needsN, NEEDS_N.has(f.name), f.name);
  }
  assert.deepEqual(CATALOG.features.filter((f) => f.boolean).map((f) => f.name).sort(),
    ["is_broken_board", "is_limit_down_close", "is_limit_up_close", "is_one_word_limit_up"]);
  const op = (o: Operator) => CATALOG.operators.find((x) => x.operator === o);
  assert.equal(CATALOG.operators.length, 11);
  assert.deepEqual(op("param_patch"), { operator: "param_patch", layer: "L2", scope: "LOCAL" });
  assert.deepEqual(op("playbook_retire"), { operator: "playbook_retire", layer: "L3", scope: "LOCAL" });
  assert.deepEqual(op("state_rule_patch"), { operator: "state_rule_patch", layer: "L3", scope: "GLOBAL" });
  assert.deepEqual(op("allocation_config_patch"), { operator: "allocation_config_patch", layer: "L1c", scope: "GLOBAL" });
  assert.deepEqual(op("agent_patch"), { operator: "agent_patch", layer: "L4", scope: "GLOBAL" });
  assert.deepEqual(op("ablate"), { operator: "ablate", layer: "ANY", scope: "TARGET" });
  assert.deepEqual([...CATALOG.marketStates].sort(), ["CHAOS", "CLIMAX", "EXPANSION", "IGNITION", "REPAIR", "RETREAT", "UNKNOWN"]);
  assert.ok(Object.isFrozen(CATALOG) && Object.isFrozen(CATALOG.features[0]));
});

test("complexityOf counts active playbooks and leaves per playbook", () => {
  assert.deepEqual(complexityOf(v, defs), { activePlaybooks: 1, leaves: { "R05-D-a": 3, "R05-D-b": 1, "R05-D-c": 3 } });
  const act = applyOperator({ scope: "playbook:R05-D-b", operator: "playbook_activate", diff: {} }, v, defs, RULER);
  assert.equal(complexityOf({ ...v, scopes: { ...v.scopes, "playbook:R05-D-b": act.newDef } }, defs).activePlaybooks, 2);
});

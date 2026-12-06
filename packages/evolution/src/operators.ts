// Applies a proposal's declarative diff to the definition its scope holds in a version (design §11.2). Pure: the caller
// stores `stored` (if any) and registers `newDef` only after the gates pass. Diffs come from untrusted proposers, so every
// shape and bound is checked here and reported as OperatorError.
import { canonicalJson } from "#data/hash.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { StateRules } from "#features/state-rules.ts";
import { stateRulesProblem, stateRulesVersion } from "#features/state-rules.ts";
import type { AgentConfig, DefinitionStored, MarketState, Operator, Proposal, ScopeDef, ScopeStatus, VersionRegistered } from "#ledger/types.ts";
import { compilePlaybook, playbookHash } from "#playbooks/compile.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { Expr, PlaybookDef } from "#playbooks/types.ts";
import { exitPolicyProblem } from "#replay/settle.ts";
import { AgentConfigError, agentConfigHash, applyAgentPatch, assertAgentConfig, removeSection } from "#evolution/agent-config.ts";
import { CATALOG } from "#evolution/catalog.ts";
import { defHashOf } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { LOCAL_PREFIX } from "#evolution/versions.ts";

export class OperatorError extends Error {
  override name = "OperatorError";
}

export interface Applied { newDef: ScopeDef; stored: DefinitionStored | null }

type PlaybookScope = Extract<ScopeDef, { kind: "playbook" }>;
type Obj = Record<string, unknown>;

const fail = (msg: string): never => {
  throw new OperatorError(msg);
};
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);

function obj(x: unknown, what: string, allowed: readonly string[]): Obj {
  if (!isObj(x)) fail(`${what} must be an object`);
  const o = x as Obj;
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`${what}: unknown key ${k}`);
  return o;
}

function index(x: unknown, length: number, what: string): number {
  if (!Number.isInteger(x) || (x as number) < 0 || (x as number) >= length) fail(`${what} ${String(x)} is out of range 0..${length - 1}`);
  return x as number;
}

const MARKET_STATES: ReadonlySet<string> = new Set(CATALOG.marketStates);
function states(x: unknown, what: string): MarketState[] {
  if (!Array.isArray(x) || !x.every((s) => typeof s === "string" && MARKET_STATES.has(s))) fail(`${what} must be an array of market states`);
  return [...(x as MarketState[])];
}

const PLAYBOOK_OPERATORS: ReadonlySet<Operator> = new Set<Operator>([
  "param_patch", "predicate_add", "predicate_remove", "allowed_states_patch", "exit_policy_patch",
]);

function topLevel(def: PlaybookDef): Expr[] {
  if (!("all" in def.when)) fail(`${def.id}: predicate operators act on when.all, and this when is not an all`);
  return [...(def.when as { all: Expr[] }).all];
}

/**
 * The structural change of a definition-changing playbook operator: key and index bounds only. Validation against the
 * ruler and the compiler happens in applyOperator. Never mutates `def`.
 */
function patchPlaybook(def: PlaybookDef, operator: Operator, diff: unknown): PlaybookDef {
  const next = structuredClone(def);
  switch (operator) {
    case "param_patch": {
      const params = obj(obj(diff, "param_patch diff", ["params"]).params, "params", Object.keys(def.params));
      if (Object.keys(params).length === 0) fail("params must not be empty");
      for (const [k, x] of Object.entries(params)) {
        if (typeof x !== "number" || !Number.isFinite(x)) fail(`param ${k} must be a finite number`);
        next.params[k] = x as number;
      }
      return next;
    }
    case "predicate_add": {
      // Appends; `insertIndex` (0..length) inserts at that position instead; `removeIndex` replaces that predicate.
      const d = obj(diff, "predicate_add diff", ["expr", "removeIndex", "insertIndex"]);
      if (!isObj(d.expr)) fail("predicate_add: expr must be an expression");
      if (d.removeIndex !== undefined && d.insertIndex !== undefined) fail("predicate_add: insertIndex and removeIndex exclude each other");
      const preds = topLevel(def);
      const expr = structuredClone(d.expr) as Expr;
      if (d.removeIndex !== undefined) preds[index(d.removeIndex, preds.length, "removeIndex")] = expr;
      else if (d.insertIndex !== undefined) preds.splice(index(d.insertIndex, preds.length + 1, "insertIndex"), 0, expr);
      else preds.push(expr);
      next.when = { all: preds };
      return next;
    }
    case "predicate_remove": {
      const d = obj(diff, "predicate_remove diff", ["index"]);
      const preds = topLevel(def);
      preds.splice(index(d.index, preds.length, "index"), 1);
      if (preds.length === 0) fail(`${def.id}: predicate_remove must leave at least one predicate`);
      next.when = { all: preds };
      return next;
    }
    case "allowed_states_patch": {
      const d = obj(diff, "allowed_states_patch diff", ["add", "remove"]);
      const add = states(d.add, "allowedStates add"), remove = states(d.remove, "allowedStates remove");
      for (const s of remove) if (!def.allowedStates.includes(s)) fail(`allowedStates: ${s} is not allowed now and cannot be removed`);
      for (const s of add) if (def.allowedStates.includes(s) || remove.includes(s)) fail(`allowedStates: ${s} is already allowed or also removed`);
      if (new Set(add).size !== add.length || new Set(remove).size !== remove.length) fail("allowedStates: add and remove must not repeat a state");
      next.allowedStates = [...def.allowedStates.filter((s) => !remove.includes(s)), ...add];
      if (next.allowedStates.length === 0) fail(`${def.id}: allowedStates must not become empty`);
      return next;
    }
    case "exit_policy_patch": {
      const exit = obj(obj(diff, "exit_policy_patch diff", ["exit"]).exit, "exit", ["maxHoldDays", "stopLossPct", "takeProfitPct"]);
      if (Object.keys(exit).length === 0) fail("exit must not be empty");
      if ("maxHoldDays" in exit && typeof exit.maxHoldDays !== "number") fail("exit.maxHoldDays must be a number");
      for (const k of ["stopLossPct", "takeProfitPct"] as const) {
        if (k in exit && exit[k] !== null && typeof exit[k] !== "number") fail(`exit.${k} must be a number or null`);
      }
      next.exit = { ...def.exit, ...(exit as Partial<PlaybookDef["exit"]>) };
      return next;
    }
    default:
      return fail(`${operator} does not patch a playbook definition`);
  }
}

function playbookScope(scope: string, version: VersionRegistered): PlaybookScope {
  const s = version.scopes[scope];
  if (!scope.startsWith(LOCAL_PREFIX) || s === undefined || s.kind !== "playbook") fail(`${scope} is not a playbook scope of version ${version.versionId}`);
  return s as PlaybookScope;
}

function setStatus(cur: PlaybookScope, diff: unknown, operator: Operator, allowedFrom: readonly ScopeStatus[], to: ScopeStatus): Applied {
  const d = obj(diff, `${operator} diff`, ["status"]);
  if (!allowedFrom.includes(cur.status)) fail(`${operator}: ${cur.playbookId} is ${cur.status}`);
  if (d.status !== undefined) {
    const st = obj(d.status, `${operator} status`, ["from", "to"]);
    if (st.from !== cur.status || st.to !== to) fail(`${operator}: status ${String(st.from)}->${String(st.to)} does not match ${cur.status}->${to}`);
  }
  return { newDef: { ...cur, status: to }, stored: null };
}

function applyPlaybook(cur: PlaybookScope, operator: Operator, diff: unknown, defs: DefinitionLibrary, ruler: Ruler): Applied {
  const body = patchPlaybook(defs.playbook(cur.playbookHash).def, operator, diff);
  const exitProblem = exitPolicyProblem(body.exit, ruler);
  if (exitProblem !== null) fail(`${body.id}: ${exitProblem}`);
  const hash = compiledHash(body, ruler);
  if (hash === cur.playbookHash) fail(`${operator} leaves ${body.id} unchanged`);
  return { newDef: { ...cur, playbookHash: hash }, stored: { defHash: hash, kind: "playbook", body } };
}

function compiledHash(body: PlaybookDef, ruler: Ruler): string {
  try {
    return compilePlaybook(body, ruler).playbookHash;
  } catch (e) {
    if (e instanceof PlaybookDefinitionError) throw new OperatorError(e.message);
    throw e;
  }
}

/** Deep merge onto a value of the same shape: numbers stay finite numbers, arrays are market-state lists and are replaced, strings are fixed. */
function mergeShaped(base: unknown, patch: unknown, path: string): unknown {
  if (Array.isArray(base)) return states(patch, path);
  if (typeof base === "number") {
    if (typeof patch !== "number" || !Number.isFinite(patch)) fail(`${path} must be a finite number`);
    return patch;
  }
  if (isObj(base)) {
    const p = obj(patch, path, Object.keys(base));
    const out: Obj = { ...base };
    for (const [k, x] of Object.entries(p)) out[k] = mergeShaped(base[k], x, `${path}.${k}`);
    return out;
  }
  return fail(`${path} cannot be patched`);
}

function applyStateRules(cur: Extract<ScopeDef, { kind: "state_rules" }>, diff: unknown, defs: DefinitionLibrary): Applied {
  const patch = obj(diff, "state_rule_patch diff", ["rules"]).rules;
  const body = mergeShaped(structuredClone(defs.stateRules(cur.ruleVersion)), patch, "rules") as StateRules;
  if (body.id !== "state-rules-v1") fail("state rules id must stay state-rules-v1");
  // Value ranges (final review C1): warmupDays ≤ −1 leaves the labeler an empty window and wedged every later day.
  const problem = stateRulesProblem(body);
  if (problem !== null) fail(`state rules: ${problem}`);
  const ruleVersion = stateRulesVersion(body);
  if (ruleVersion === cur.ruleVersion) fail("state_rule_patch leaves the state rules unchanged");
  return { newDef: { kind: "state_rules", ruleVersion }, stored: { defHash: defHashOf("state_rules", body), kind: "state_rules", body } };
}

function allocationProblem(c: AllocationConfig): string | null {
  for (const [k, x] of Object.entries(c)) if (!(Number.isFinite(x) && x > 0)) return `${k} ${x} must be positive`;
  if (!(c.offThreshold < c.onThreshold && c.onThreshold < 1)) return `need 0 < offThreshold < onThreshold < 1, got ${c.offThreshold}, ${c.onThreshold}`;
  // Structural bound only; the ruler's tighter bound (playbookWeightCap ÷ grossExposureCap, spec revision 2026-11-28) is
  // G0's TOUCHES_L0 (proposals.ts), since it depends on r1 and the risk policy.
  if (!(c.shareCap <= 1)) return `shareCap ${c.shareCap} must be at most 1`;
  if (!(c.conservativeQuantile < 1)) return `conservativeQuantile ${c.conservativeQuantile} must be below 1`;
  for (const k of ["minSdSamples", "priorWeightCapSignals", "halfLifeSignals"] as const) {
    if (!Number.isInteger(c[k])) return `${k} ${c[k]} must be an integer`;
  }
  if (!(c.maxDailyShareChange <= c.shareCap)) return `maxDailyShareChange ${c.maxDailyShareChange} must not exceed shareCap ${c.shareCap}`;
  return null;
}

function applyAllocation(cur: Extract<ScopeDef, { kind: "allocation_config" }>, diff: unknown, defs: DefinitionLibrary): Applied {
  const base = defs.allocationConfig(cur.configHash);
  const patch = obj(obj(diff, "allocation_config_patch diff", ["config"]).config, "config", Object.keys(base));
  for (const [k, x] of Object.entries(patch)) if (typeof x !== "number") fail(`config.${k} must be a number`);
  const body = { ...base, ...(patch as Partial<AllocationConfig>) };
  const problem = allocationProblem(body);
  if (problem !== null) fail(`allocation config: ${problem}`);
  const configHash = defHashOf("allocation_config", body);
  if (configHash === cur.configHash) fail("allocation_config_patch leaves the configuration unchanged");
  return { newDef: { kind: "allocation_config", configHash }, stored: { defHash: configHash, kind: "allocation_config", body } };
}

type AgentScope = Extract<ScopeDef, { kind: "agent" }>;

function agentScope(scope: string, version: VersionRegistered, operator: Operator): AgentScope {
  const s = version.scopes[scope];
  if (scope !== "agent" || s === undefined || s.kind !== "agent") fail(`${operator} applies to scope agent, not ${scope}`);
  return s as AgentScope;
}

function agentBody(make: () => AgentConfig): AgentConfig {
  try {
    return assertAgentConfig(make());
  } catch (e) {
    if (e instanceof AgentConfigError) throw new OperatorError(e.message);
    throw e;
  }
}

/** A new agent configuration: contract and bounds checked (the prompt budget is G0's COMPLEXITY_BUDGET), stored under its hash. */
function storeAgent(cur: AgentScope, operator: Operator, make: () => AgentConfig): Applied {
  const body = agentBody(make), configHash = agentConfigHash(body);
  if (configHash === cur.configHash) fail(`${operator} leaves the agent configuration unchanged`);
  return { newDef: { kind: "agent", configHash }, stored: { defHash: configHash, kind: "agent", body } };
}

function applyAgent(scope: string, version: VersionRegistered, diff: unknown, defs: DefinitionLibrary): Applied {
  const cur = agentScope(scope, version, "agent_patch");
  const d = obj(diff, "agent_patch diff", ["config"]);
  if (!isObj(d.config)) fail("agent_patch: config must be an object");
  const base = cur.configHash === null ? null : defs.agentConfig(cur.configHash);
  return storeAgent(cur, "agent_patch", () => applyAgentPatch(base, { config: d.config as Partial<AgentConfig> }));
}

function ablateSection(scope: string, version: VersionRegistered, sectionId: unknown, defs: DefinitionLibrary): Applied {
  const cur = agentScope(scope, version, "ablate");
  if (cur.configHash === null) fail("ablate: the agent layer is off; there is no prompt section to remove");
  if (typeof sectionId !== "string") fail("ablate: sectionId must be a string");
  const base = defs.agentConfig(cur.configHash as string);
  return storeAgent(cur, "ablate", () => removeSection(base, sectionId as string));
}

export function applyOperator(p: Pick<Proposal, "scope" | "operator" | "diff">, version: VersionRegistered, defs: DefinitionLibrary, ruler: Ruler): Applied {
  const { scope, operator, diff } = p;
  if (operator === "agent_patch") return applyAgent(scope, version, diff, defs);
  if (PLAYBOOK_OPERATORS.has(operator)) return applyPlaybook(playbookScope(scope, version), operator, diff, defs, ruler);
  switch (operator) {
    case "playbook_activate":
      return setStatus(playbookScope(scope, version), diff, operator, ["shadow", "retired"], "active");
    case "playbook_retire":
      return setStatus(playbookScope(scope, version), diff, operator, ["shadow", "active"], "retired");
    case "ablate": {
      const target = obj(obj(diff, "ablate diff", ["target"]).target, "ablate target", ["kind", "index", "sectionId"]);
      if (target.kind === "predicate") return applyOperator({ scope, operator: "predicate_remove", diff: { index: target.index } }, version, defs, ruler);
      if (target.kind === "playbook") return applyOperator({ scope, operator: "playbook_retire", diff: {} }, version, defs, ruler);
      if (target.kind === "prompt_section") return ablateSection(scope, version, target.sectionId, defs);
      return fail(`ablate: unknown target kind ${String(target.kind)}`);
    }
    case "state_rule_patch": {
      const cur = version.scopes[scope];
      if (scope !== "state_rules" || cur?.kind !== "state_rules") return fail(`state_rule_patch applies to scope state_rules, not ${scope}`);
      return applyStateRules(cur, diff, defs);
    }
    case "allocation_config_patch": {
      const cur = version.scopes[scope];
      if (scope !== "allocation_config" || cur?.kind !== "allocation_config") return fail(`allocation_config_patch applies to scope allocation_config, not ${scope}`);
      return applyAllocation(cur, diff, defs);
    }
    default:
      return fail(`unknown operator ${String(operator)}`);
  }
}

const same = (x: unknown, y: unknown): boolean => canonicalJson(x ?? null) === canonicalJson(y ?? null);
// allowedStates is a set (playbookHash sorts it), so field comparison follows suit.
const sameField = (a: PlaybookDef, b: PlaybookDef, k: keyof PlaybookDef): boolean =>
  k === "allowedStates" ? same([...a.allowedStates].sort(), [...b.allowedStates].sort()) : same(a[k], b[k]);

function candidate(a: PlaybookDef, b: PlaybookDef, field: keyof PlaybookDef): { operator: Operator; diff: unknown } | null {
  switch (field) {
    case "params": {
      const keys = Object.keys(a.params).sort();
      if (!same(keys, Object.keys(b.params).sort())) return null;
      return { operator: "param_patch", diff: { params: Object.fromEntries(keys.filter((k) => a.params[k] !== b.params[k]).map((k) => [k, b.params[k]])) } };
    }
    case "exit": {
      const keys = (["maxHoldDays", "stopLossPct", "takeProfitPct"] as const).filter((k) => a.exit[k] !== b.exit[k]);
      return { operator: "exit_policy_patch", diff: { exit: Object.fromEntries(keys.map((k) => [k, b.exit[k]])) } };
    }
    case "allowedStates":
      return {
        operator: "allowed_states_patch",
        diff: { add: b.allowedStates.filter((s) => !a.allowedStates.includes(s)), remove: a.allowedStates.filter((s) => !b.allowedStates.includes(s)) },
      };
    case "when": {
      if (!("all" in a.when) || !("all" in b.when)) return null;
      const x = a.when.all, y = b.when.all;
      if (y.length === x.length + 1) {
        const k = y.findIndex((_, i) => same(y.filter((__, j) => j !== i), x));
        if (k < 0) return null;
        return { operator: "predicate_add", diff: k === x.length ? { expr: y[k] } : { expr: y[k], insertIndex: k } };
      }
      if (y.length === x.length - 1) {
        const i = x.findIndex((_, k) => same(x.filter((__, j) => j !== k), y));
        return i < 0 ? null : { operator: "predicate_remove", diff: { index: i } };
      }
      if (y.length === x.length) {
        const changed = x.map((_, k) => k).filter((k) => !same(x[k], y[k]));
        return changed.length === 1 ? { operator: "predicate_add", diff: { expr: y[changed[0]!], removeIndex: changed[0] } } : null;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * The single operator that turns `a` into `b`, or null when they are equal, differ in more than one operator class, or
 * differ in a way no operator expresses exactly. Applying the returned diff to `a` reproduces `b`'s playbook hash
 * (checked here; ruler and compiler validity are left to applyOperator).
 */
export function diffDefs(a: PlaybookDef, b: PlaybookDef): { operator: Operator; diff: unknown } | null {
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])] as (keyof PlaybookDef)[];
  const differing = fields.filter((k) => !sameField(a, b, k));
  if (differing.length !== 1) return null;
  const c = candidate(a, b, differing[0]!);
  if (c === null) return null;
  try {
    return playbookHash(patchPlaybook(a, c.operator, c.diff)) === playbookHash(b) ? c : null;
  } catch (e) {
    if (e instanceof OperatorError) return null;
    throw e;
  }
}

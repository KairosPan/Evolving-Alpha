import type { DailyBar } from "#data/types.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { boardOf } from "#data/rules.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { FEATURE_LIBRARY_VERSION } from "#features/stock.ts";
import type { EntrySpec } from "#ledger/types.ts";
import { exitPolicyProblem } from "#replay/settle.ts";
import { NEEDS_N, evalExpr, evalTerm, isMarketFeature, isMarketLevel, isStockFeature, priceFromRule } from "#playbooks/predicate.ts";
import type { EvalContext } from "#playbooks/predicate.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { Expr, PlaybookDef, PlaybookDraft, PriceRule, Term } from "#playbooks/types.ts";

export interface CompiledPlaybook {
  readonly playbookId: string;
  readonly playbookHash: string;
  readonly def: PlaybookDef;
  emit(view: AsOfView): PlaybookDraft[];
}

/** The part of the ruler a playbook definition is checked against. */
export type PlaybookLimits = Pick<Ruler, "maxHoldDays">;

/**
 * allowedStates is a set: it is hashed sorted, so definitions that behave the same hash the same. Predicate order in
 * `when` is kept, because predicate operators address predicates by index.
 */
export function playbookHash(def: PlaybookDef): string {
  const canonical = { ...def, allowedStates: [...def.allowedStates].sort() };
  return sha256Hex(canonicalJson({ def: canonical, featureLibrary: FEATURE_LIBRARY_VERSION }));
}

const LAG_MAX = 20;
const N_MAX = 120;

function checkTerm(def: PlaybookDef, t: Term): void {
  const fail = (msg: string): never => {
    throw new PlaybookDefinitionError(`${def.id}: ${msg}`);
  };
  if ("const" in t) {
    if (!Number.isFinite(t.const)) fail(`const ${t.const} is not finite`);
    return;
  }
  if ("param" in t) {
    if (!Object.hasOwn(def.params, t.param)) fail(`param ${t.param} is not in params`);
    return;
  }
  if (!isStockFeature(t.feature) && !isMarketFeature(t.feature)) fail(`unknown feature ${String(t.feature)}`);
  if (t.lag !== undefined && !(Number.isInteger(t.lag) && t.lag >= 0 && t.lag <= LAG_MAX)) fail(`${t.feature}: lag ${t.lag} is not an integer in 0..${LAG_MAX}`);
  if (t.n !== undefined && !(Number.isInteger(t.n) && t.n >= 1 && t.n <= N_MAX)) fail(`${t.feature}: n ${t.n} is not an integer in 1..${N_MAX}`);
  if (NEEDS_N.has(t.feature) && t.n === undefined) fail(`${t.feature} requires n`);
}

function checkExpr(def: PlaybookDef, e: Expr): void {
  if ("all" in e || "any" in e) {
    const children = "all" in e ? e.all : e.any;
    if (!Array.isArray(children) || children.length === 0) throw new PlaybookDefinitionError(`${def.id}: all/any needs at least one operand`);
    for (const c of children) checkExpr(def, c);
  } else if ("not" in e) {
    checkExpr(def, e.not);
  } else if ("cmp" in e && ["gt", "gte", "lt", "lte", "eq"].includes(e.cmp)) {
    checkTerm(def, e.left);
    checkTerm(def, e.right);
  } else {
    throw new PlaybookDefinitionError(`${def.id}: malformed expression ${JSON.stringify(e)}`);
  }
}

function checkRule(def: PlaybookDef, r: PriceRule): void {
  if ((r.base !== "SIGNAL_CLOSE" && r.base !== "SIGNAL_HIGH") || !Number.isInteger(r.bps)) {
    throw new PlaybookDefinitionError(`${def.id}: invalid price rule ${JSON.stringify(r)}`);
  }
}

function validate(def: PlaybookDef, limits: PlaybookLimits): void {
  for (const [k, v] of Object.entries(def.params)) {
    if (!Number.isFinite(v)) throw new PlaybookDefinitionError(`${def.id}: param ${k} is not finite`);
  }
  checkExpr(def, def.when);
  checkTerm(def, def.priority);
  if (def.entry.mode === "OPEN_MARKETABLE") {
    if (def.entry.upperBound !== null) checkRule(def, def.entry.upperBound);
  } else {
    checkRule(def, def.entry.limit);
  }
  const problem = exitPolicyProblem(def.exit, limits);
  if (problem !== null) throw new PlaybookDefinitionError(`${def.id}: ${problem}`);
}

function entryAt(def: PlaybookDef, signalBar: DailyBar): EntrySpec {
  const e = def.entry;
  if (e.mode === "PASSIVE_LIMIT") return { mode: "PASSIVE_LIMIT", limitCents: priceFromRule(e.limit, signalBar) };
  return { mode: "OPEN_MARKETABLE", upperBoundCents: e.upperBound === null ? null : priceFromRule(e.upperBound, signalBar) };
}

/**
 * `limits` defaults to the draft ruler only for callers that have no ruler (E1 batch tooling and tests); callers that
 * hold a ruler pass it, so a looser ruler is not capped by the draft's maxHoldDays.
 */
export function compilePlaybook(input: PlaybookDef, limits: PlaybookLimits = RULER_R0_DRAFT): CompiledPlaybook {
  const def = structuredClone(input);
  validate(def, limits);
  const hash = playbookHash(def);
  const { when, priority, params } = def;
  // Conjuncts that read no per-stock feature have one value per day: test them once before visiting any stock.
  const gates = "all" in when ? when.all.filter(isMarketLevel) : isMarketLevel(when) ? [when] : [];

  return {
    playbookId: def.id,
    playbookHash: hash,
    def,
    emit(view) {
      const memo: EvalContext["memo"] = new Map();
      const gateCtx: EvalContext = { view, code: "", params, memo };
      if (gates.some((g) => evalExpr(g, gateCtx) === false)) return [];

      const drafts: PlaybookDraft[] = [];
      for (const code of [...view.universe()].sort()) {
        if (boardOf(code) !== "MAIN" || view.security(code)?.kind !== "STOCK") continue;
        const signalBar = view.bar(code, view.asOf);
        if (signalBar === undefined || signalBar.status !== "TRADED" || signalBar.riskWarning !== false) continue;
        const ctx: EvalContext = { view, code, params, memo };
        if (evalExpr(when, ctx) !== true) continue;
        const p = evalTerm(priority, ctx);
        if (p === null || !Number.isFinite(p)) continue;
        drafts.push({ code, priority: p, entry: entryAt(def, signalBar), exit: { ...def.exit } });
      }
      return drafts;
    },
  };
}

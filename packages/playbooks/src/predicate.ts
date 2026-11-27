import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import {
  closeToMa, consecutiveBoards, drawdownFromPeak, isBrokenBoard, isLimitDownClose, isLimitUpClose, isOneWordLimitUp,
  maxBoardsWithin, pctChange, relStrength, upperShadowPct,
} from "#features/stock.ts";
import { marketDay } from "#features/market.ts";
import type { MarketDayFeatures } from "#features/market.ts";
import type { Expr, FeatureName, MarketFeature, PriceRule, StockFeature, Term } from "#playbooks/types.ts";

export interface EvalContext {
  view: AsOfView;
  code: Code;
  params: Readonly<Record<string, number>>;
  /** Feature values already computed. Keys carry the code (stock features) and the day, so one map can serve a whole emit. */
  memo: Map<string, number | null>;
}

/** `n` is only meaningful for the features in NEEDS_N; the rest ignore it. */
type Run = (view: AsOfView, code: Code, date: IsoDate, n: number) => number | null;
const flag = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0);

/** Stock features; `n` is required exactly for the entries of NEEDS_N. `cost` orders evaluation: cheaper first. */
const STOCK: Record<StockFeature, { cost: 2 | 3; run: Run }> = {
  pct_change: { cost: 2, run: pctChange },
  is_limit_up_close: { cost: 2, run: (v, c, d) => flag(isLimitUpClose(v, c, d)) },
  is_one_word_limit_up: { cost: 2, run: (v, c, d) => flag(isOneWordLimitUp(v, c, d)) },
  is_broken_board: { cost: 2, run: (v, c, d) => flag(isBrokenBoard(v, c, d)) },
  is_limit_down_close: { cost: 2, run: (v, c, d) => flag(isLimitDownClose(v, c, d)) },
  upper_shadow_pct: { cost: 2, run: upperShadowPct },
  amount: { cost: 2, run: (v, c, d) => v.bar(c, d)?.amount ?? null },
  consecutive_boards: { cost: 3, run: consecutiveBoards },
  max_boards_within: { cost: 3, run: maxBoardsWithin },
  close_to_ma: { cost: 3, run: closeToMa },
  drawdown_from_peak: { cost: 3, run: drawdownFromPeak },
  rel_strength: { cost: 3, run: (v, c, d, n) => relStrength(v, c, d, n) },
};

export const NEEDS_N: ReadonlySet<FeatureName> = new Set(["max_boards_within", "close_to_ma", "drawdown_from_peak", "rel_strength"]);

const MARKET: Record<MarketFeature, (m: MarketDayFeatures) => number | null> = {
  mkt_limit_up: (m) => m.limitUp,
  mkt_limit_down: (m) => m.limitDown,
  mkt_broken_rate: (m) => m.brokenRate,
  mkt_max_height: (m) => m.maxHeight,
  mkt_breadth: (m) => m.breadth,
  mkt_prev_strong_return: (m) => m.prevStrongReturn,
};

export const isStockFeature = (f: string): f is StockFeature => Object.hasOwn(STOCK, f);
export const isMarketFeature = (f: string): f is MarketFeature => Object.hasOwn(MARKET, f);

function marketValue(feature: MarketFeature, date: IsoDate, ctx: EvalContext): number | null {
  const key = `m|${date}|${feature}`;
  const hit = ctx.memo.get(key);
  if (hit !== undefined || ctx.memo.has(key)) return hit ?? null;
  const day = marketDay(ctx.view, date); // one universe scan fills all six market features of the day
  for (const [name, pick] of Object.entries(MARKET)) ctx.memo.set(`m|${date}|${name}`, pick(day));
  return ctx.memo.get(key) ?? null;
}

export function evalTerm(t: Term, ctx: EvalContext): number | null {
  if ("const" in t) return t.const;
  if ("param" in t) {
    const v = ctx.params[t.param];
    if (v === undefined) throw new Error(`unknown param ${t.param}`);
    return v;
  }
  const lag = t.lag ?? 0;
  const days = ctx.view.tradingDays(lag + 1);
  if (days.length < lag + 1) return null;
  const date = days[0] as IsoDate;
  if (isMarketFeature(t.feature)) return marketValue(t.feature, date, ctx);
  const key = `s|${ctx.code}|${date}|${t.feature}|${t.n ?? ""}`;
  const hit = ctx.memo.get(key);
  if (hit !== undefined || ctx.memo.has(key)) return hit ?? null;
  const spec = STOCK[t.feature as StockFeature];
  const value = spec.run(ctx.view, ctx.code, date, t.n ?? 0);
  ctx.memo.set(key, value);
  return value;
}

function termCost(t: Term): number {
  if (!("feature" in t)) return 0;
  return isMarketFeature(t.feature) ? 1 : STOCK[t.feature].cost;
}

const costCache = new WeakMap<object, number>();
function exprCost(e: Expr): number {
  let c = costCache.get(e);
  if (c === undefined) {
    c = "all" in e ? e.all.reduce((s, x) => s + exprCost(x), 0)
      : "any" in e ? e.any.reduce((s, x) => s + exprCost(x), 0)
      : "not" in e ? exprCost(e.not)
      : termCost(e.left) + termCost(e.right);
    costCache.set(e, c);
  }
  return c;
}

const orderCache = new WeakMap<object, Expr[]>();
/** Children cheapest first; the connectives are commutative and short-circuiting is exact, so order never changes the value. */
function byCost(children: Expr[]): Expr[] {
  let o = orderCache.get(children);
  if (o === undefined) {
    o = children.map((e, i) => ({ e, i, c: exprCost(e) })).sort((a, b) => a.c - b.c || a.i - b.i).map((x) => x.e);
    orderCache.set(children, o);
  }
  return o;
}

/** True when the expression reads no per-stock feature, so its value is the same for every code on a day. */
export function isMarketLevel(e: Expr): boolean {
  if ("all" in e) return e.all.every(isMarketLevel);
  if ("any" in e) return e.any.every(isMarketLevel);
  if ("not" in e) return isMarketLevel(e.not);
  return [e.left, e.right].every((t) => !("feature" in t) || isMarketFeature(t.feature));
}

/** Three-valued (Kleene) evaluation: null means unknown. */
export function evalExpr(e: Expr, ctx: EvalContext): boolean | null {
  if ("all" in e) {
    let unknown = false;
    for (const child of byCost(e.all)) {
      const v = evalExpr(child, ctx);
      if (v === false) return false;
      if (v === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if ("any" in e) {
    let unknown = false;
    for (const child of byCost(e.any)) {
      const v = evalExpr(child, ctx);
      if (v === true) return true;
      if (v === null) unknown = true;
    }
    return unknown ? null : false;
  }
  if ("not" in e) {
    const v = evalExpr(e.not, ctx);
    return v === null ? null : !v;
  }
  const l = evalTerm(e.left, ctx);
  if (l === null) return null;
  const r = evalTerm(e.right, ctx);
  if (r === null) return null;
  switch (e.cmp) {
    case "gt": return l > r;
    case "gte": return l >= r;
    case "lt": return l < r;
    case "lte": return l <= r;
    case "eq": return l === r;
  }
}

/** floor(base × (10000 + bps) / 10000), in integer cents. */
export function priceFromRule(rule: PriceRule, signalBar: DailyBar): number {
  const base = rule.base === "SIGNAL_CLOSE" ? signalBar.close : signalBar.high;
  return Math.floor((base * (10000 + rule.bps)) / 10000);
}

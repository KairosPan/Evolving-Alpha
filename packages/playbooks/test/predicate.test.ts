import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { asOf } from "#data/as-of-view.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { evalExpr, evalTerm, priceFromRule } from "#playbooks/predicate.ts";
import type { EvalContext } from "#playbooks/predicate.ts";
import type { Expr } from "#playbooks/types.ts";
import { bar } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

const DAYS: IsoDate[] = ["2025-02-24", "2025-02-25", "2025-02-26", "2025-02-27", "2025-02-28"];
const S: DailyBar[] = [
  bar("sh600010", "2025-02-24", { o: 1000, h: 1100, l: 995, c: 1100, pc: 1000 }),
  bar("sh600010", "2025-02-25", { o: 1150, h: 1210, l: 1140, c: 1210, pc: 1100 }),
  bar("sh600010", "2025-02-26", { o: 1331, h: 1331, l: 1331, c: 1331, pc: 1210 }),
  bar("sh600010", "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331 }),
  bar("sh600010", "2025-02-28", { o: 1380, h: 1390, l: 1260, c: 1260, pc: 1400 }),
];
const store = scenario(S, { days: DAYS });

const ctx = (date: IsoDate, params: Record<string, number> = {}, view: AsOfView = asOf(store, date)): EvalContext =>
  ({ view, code: "sh600010", params, memo: new Map() });

const T: Expr = { cmp: "eq", left: { const: 1 }, right: { const: 1 } };
const F: Expr = { cmp: "eq", left: { const: 1 }, right: { const: 0 } };
const N: Expr = { cmp: "gt", left: { feature: "close_to_ma", n: 60 }, right: { const: 0 } }; // not enough history -> null

test("Kleene logic for all, any and not", () => {
  const c = ctx("2025-02-28");
  assert.equal(evalExpr({ all: [T, N] }, c), null);
  assert.equal(evalExpr({ all: [F, N] }, c), false);
  assert.equal(evalExpr({ all: [N, F] }, c), false);
  assert.equal(evalExpr({ all: [T, T] }, c), true);
  assert.equal(evalExpr({ any: [T, N] }, c), true);
  assert.equal(evalExpr({ any: [N, T] }, c), true);
  assert.equal(evalExpr({ any: [F, N] }, c), null);
  assert.equal(evalExpr({ any: [F, F] }, c), false);
  assert.equal(evalExpr({ not: N }, c), null);
  assert.equal(evalExpr({ not: F }, c), true);
  assert.equal(evalExpr({ not: T }, c), false);
});

test("comparison operators, with eq using strict equality", () => {
  const c = ctx("2025-02-28");
  const cmp = (op: "gt" | "gte" | "lt" | "lte" | "eq", l: number, r: number) =>
    evalExpr({ cmp: op, left: { const: l }, right: { const: r } }, c);
  assert.deepEqual([cmp("gt", 2, 1), cmp("gt", 1, 1), cmp("gte", 1, 1), cmp("lt", 1, 2), cmp("lte", 2, 2), cmp("eq", 1, 2)],
    [true, false, true, true, true, false]);
});

test("lag reads an earlier day and params resolve", () => {
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 2 }, ctx("2025-02-28")), 3);
  assert.equal(evalTerm({ feature: "is_limit_down_close" }, ctx("2025-02-28")), 1);
  assert.equal(evalTerm({ feature: "is_limit_up_close" }, ctx("2025-02-28")), 0);
  assert.equal(evalTerm({ feature: "amount" }, ctx("2025-02-28")), 1_000_000 * 1260);
  assert.equal(evalTerm({ param: "minBoards" }, ctx("2025-02-28", { minBoards: 2 })), 2);
  assert.equal(evalTerm({ const: 7 }, ctx("2025-02-28")), 7);
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 9 }, ctx("2025-02-28")), null);
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 4 }, ctx("2025-02-28")), 1);
  assert.equal(evalTerm({ feature: "consecutive_boards", lag: 5 }, ctx("2025-02-28")), null);
});

test("market features resolve on the lagged day and are memoized per date", () => {
  const c = ctx("2025-02-28");
  assert.equal(evalTerm({ feature: "mkt_limit_up", lag: 2 }, c), 1);
  assert.equal(evalTerm({ feature: "mkt_limit_down" }, c), 1);
  assert.equal(evalTerm({ feature: "mkt_max_height", lag: 2 }, c), 3);
  const size = c.memo.size;
  evalTerm({ feature: "mkt_limit_up", lag: 2 }, c);
  evalTerm({ feature: "mkt_breadth", lag: 2 }, c);
  assert.equal(c.memo.size, size);
});

test("a feature is computed once per code, day and parameter", () => {
  const c = ctx("2025-02-28");
  const e: Expr = { all: [
    { cmp: "gt", left: { feature: "pct_change" }, right: { const: -1 } },
    { cmp: "lt", left: { feature: "pct_change" }, right: { const: 1 } },
  ] };
  assert.equal(evalExpr(e, c), true);
  assert.equal(c.memo.size, 1);
});

test("price rules floor in integer cents", () => {
  const b = bar("sh600010", "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331 });
  assert.equal(priceFromRule({ base: "SIGNAL_CLOSE", bps: -200 }, b), 1372);
  assert.equal(priceFromRule({ base: "SIGNAL_HIGH", bps: 0 }, b), 1464);
  assert.equal(priceFromRule({ base: "SIGNAL_CLOSE", bps: 333 }, b), 1446);
});

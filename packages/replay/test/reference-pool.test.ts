import { test } from "node:test";
import assert from "node:assert/strict";
import { asOf } from "#data/as-of-view.ts";
import { baselineReturn, referenceSignal, strongPortfolio } from "#replay/reference-pool.ts";
import { settleSignal } from "#replay/settle.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { ctx, scenario } from "./fixtures.ts";

const S = "2025-02-28", D0 = "2025-03-03", D1 = "2025-03-04";
const up = { o: 1000, h: 1100, l: 1000, c: 1100, pc: 1000 }; // limit-up close, not one-word

test("strong portfolio keeps eligible non-one-word limit-up closes only", () => {
  const rows = [
    bar("sh600010", S, up),
    bar("sh600020", S, { o: 1100, h: 1100, l: 1100, c: 1100, pc: 1000 }), // one-word
    bar("sh600030", S, { o: 1000, h: 1050, l: 1000, c: 1050, pc: 1000, rw: true }), // ST
    bar("sh600040", S, { ...up, rw: null }),
    bar("sz300750", S, { o: 1000, h: 1200, l: 1000, c: 1200, pc: 1000 }), // ChiNext
    bar("sz000050", S, up), // listed on the signal day, inside the calendar
    bar("sh600060", S, { o: 1000, h: 1100, l: 1000, c: 1090, pc: 1000 }), // below limit
  ];
  const securities = [
    sec("sh600010"), sec("sh600020"), sec("sh600030"), sec("sh600040"), sec("sz300750"),
    sec("sz000050", "2025-02-28"), sec("sh600060"),
  ];
  const store = scenario(rows, { securities });
  assert.deepEqual(strongPortfolio(asOf(store, S)), ["sh600010"]);
});

test("baseline averages filled returns, counts unfillable as zero and excludes missing", () => {
  const A = "sh600010", B = "sh600020", M = "sh600030";
  const s = scenario([
    bar(A, D0, { o: 1100, h: 1120, l: 1090, c: 1110, pc: 1100 }),
    bar(A, D1, { o: 1150, h: 1160, l: 1140, c: 1155, pc: 1110 }),
    bar(B, D0, { o: 1210, h: 1210, l: 1200, c: 1205, pc: 1100 }), // opens at limit-up
    bar(B, D1, { o: 1210, h: 1220, l: 1200, c: 1215, pc: 1205 }),
    bar(M, "2025-03-05", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 }), // no row on D0
  ], { securities: [sec(A), sec(B), sec(M)] });
  const c = ctx(s);
  const x = settleSignal(referenceSignal(A, S, D0, 1, "x"), c).r as number;
  assert.ok(x > 0);
  const out = baselineReturn([A, B, M], S, 1, c);
  assert.equal(out.status, "SCORED");
  assert.ok(Math.abs((out.b as number) - x / 2) < 1e-12);
  assert.deepEqual({ ...out, b: null }, { status: "SCORED", b: null, members: 3, filled: 1, unfillable: 1, missing: 1, pending: 0 });
});

test("baseline is pending while any member is unsettled", () => {
  const s = scenario([bar("sh600010", D0, { o: 1100, h: 1120, l: 1090, c: 1110, pc: 1100 })]);
  assert.deepEqual(baselineReturn(["sh600010"], S, 1, ctx(s)),
    { status: "PENDING", b: null, members: 1, filled: 0, unfillable: 0, missing: 0, pending: 1 });
});

test("an empty pool is a zero baseline", () => {
  const s = scenario([bar("sh600010", S, up)]);
  assert.deepEqual(baselineReturn([], "2025-02-28", 1, ctx(s)),
    { status: "SCORED", b: 0, members: 0, filled: 0, unfillable: 0, missing: 0, pending: 0 });
});

test("a baseline whose members are all missing has no data", () => {
  const s = scenario([bar("sh600010", "2025-03-05", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000 })]);
  assert.deepEqual(baselineReturn(["sh600010"], S, 1, ctx(s)),
    { status: "NO_DATA", b: null, members: 1, filled: 0, unfillable: 0, missing: 1, pending: 0 });
});

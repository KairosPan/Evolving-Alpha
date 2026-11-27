import { test } from "node:test";
import assert from "node:assert/strict";
import { bar, sec } from "../../data/test/helpers.ts";
import { InvalidSignalError, settleSignal } from "#replay/settle.ts";
import { ctx, scenario, sig } from "./fixtures.ts";

const BUY = 0.00041, SELL = 0.00091; // 2025, notional 12,500 CNY
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
const C = "sh600010";
const D0 = "2025-03-03", D1 = "2025-03-04", D2 = "2025-03-05", D3 = "2025-03-06";
const H = (maxHoldDays: number, stopLossPct: number | null = null, takeProfitPct: number | null = null) => ({ maxHoldDays, stopLossPct, takeProfitPct });
const susp = (date: string, p: number) => bar(C, date, { o: p, h: p, l: p, c: p, pc: p, v: 0, s: "SUSPENDED" });

test("A: open buy, time exit next open", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1030, l: 995, c: 1020, pc: 1000 }),
    bar(C, D1, { o: 1050, h: 1060, l: 1040, c: 1055, pc: 1020 })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.deepEqual(o.entry, { date: D0, priceCents: 1003, basis: "OPEN_SLIPPED" });
  assert.deepEqual(o.exit, { date: D1, priceCents: 1046, basis: "OPEN_SLIPPED", reason: "TIME" });
  assert.equal(o.fillModel, "D_OPEN_APPROX");
  assert.deepEqual(o.touchedDates, [D0, D1]);
  assert.equal(o.b, null);
  assert.equal(o.a, null);
  near(o.r, (1046 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("blocked exit retries the next open and records the gap", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 900, h: 900, l: 900, c: 900, pc: 1000 }),
    bar(C, D2, { o: 850, h: 870, l: 840, c: 860, pc: 900 })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.equal(o.blockedDays, 1);
  assert.equal(o.exit?.date, D2);
  assert.equal(o.exit?.priceCents, 847);
  assert.deepEqual(o.tags, ["EXIT_WAS_BLOCKED", "GAP_DOWN_AT_EXIT", "LIMIT_DOWN_AT_OPEN"]);
  near(o.r, (847 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("Review Focus 1: an ex-dividend day inside the holding period is adjusted", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 960, h: 965, l: 950, c: 960, pc: 950 }),
    bar(C, D2, { o: 970, h: 975, l: 965, c: 972, pc: 960 })]);
  const o = settleSignal(sig({ exit: H(2) }), ctx(s));
  near(o.corporateActionFactor, 1000 / 950);
  assert.ok(o.tags.includes("CORPORATE_ACTION"));
  near(o.r, (967 * (1000 / 950) * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
  assert.ok((o.r ?? -1) > 0);
});

test("stop on close sells at the next open", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 940, c: 950, pc: 1000 }),
    bar(C, D1, { o: 940, h: 945, l: 930, c: 935, pc: 950 })]);
  const o = settleSignal(sig({ exit: H(5, -0.05) }), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.deepEqual(o.exit, { date: D1, priceCents: 937, basis: "OPEN_SLIPPED", reason: "STOP" });
  assert.ok(o.tags.includes("STOP_HIT"));
  near(o.r, (937 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("take profit is a passive sell from day 1", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1010, l: 995, c: 1005, pc: 1000 }),
    bar(C, D1, { o: 1010, h: 1060, l: 1005, c: 1050, pc: 1005 })]);
  const o = settleSignal(sig({ exit: H(5, null, 0.05) }), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.deepEqual(o.exit, { date: D1, priceCents: 1054, basis: "PASSIVE_LIMIT", reason: "TAKE_PROFIT" });
  assert.ok(o.tags.includes("TAKE_PROFIT_HIT"));
  assert.equal(o.fillModel, "D_OPEN_APPROX"); // the entry leg is an open fill
  near(o.r, (1054 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("passive entry fills only when low trades through", () => {
  const passive = { mode: "PASSIVE_LIMIT" as const, limitCents: 980 };
  const hit = scenario([bar(C, D0, { o: 1000, h: 1005, l: 975, c: 990, pc: 1000 }),
    bar(C, D1, { o: 995, h: 1000, l: 990, c: 998, pc: 990 })]);
  const o = settleSignal(sig({ entry: passive }), ctx(hit));
  assert.deepEqual(o.entry, { date: D0, priceCents: 980, basis: "PASSIVE_LIMIT" });
  assert.deepEqual(o.exit, { date: D1, priceCents: 992, basis: "OPEN_SLIPPED", reason: "TIME" });
  assert.equal(o.fillModel, "D_OPEN_APPROX");
  near(o.r, (992 * (1 - SELL)) / (980 * (1 + BUY)) - 1);

  const touch = scenario([bar(C, D0, { o: 1000, h: 1005, l: 980, c: 990, pc: 1000 }),
    bar(C, D1, { o: 995, h: 1000, l: 990, c: 998, pc: 990 })]);
  const u = settleSignal(sig({ entry: passive }), ctx(touch));
  assert.equal(u.status, "UNFILLABLE");
  assert.deepEqual(u.tags, ["PASSIVE_NOT_REACHED"]);
  assert.equal(u.entry, null);
  assert.equal(u.r, null);
  assert.equal(u.fillModel, null);
});

test("passive-only legs give D_PASSIVE", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 975, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 1000, h: 1040, l: 995, c: 1030, pc: 1000 })]);
  const o = settleSignal(sig({ entry: { mode: "PASSIVE_LIMIT", limitCents: 980 }, exit: H(3, null, 0.03) }), ctx(s));
  assert.equal(o.exit?.priceCents, 1010); // ceil(980 * 1.03) = 1010 (1009.4)
  assert.equal(o.fillModel, "D_PASSIVE");
});

test("suspended at entry is unfillable; no row at entry is missing", () => {
  const s = scenario([susp(D0, 1000)]);
  const u = settleSignal(sig({}), ctx(s));
  assert.equal(u.status, "UNFILLABLE");
  assert.deepEqual(u.tags, ["SUSPENDED"]);
  assert.equal(u.entry, null);

  const m = scenario([bar("sh600011", D0, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 })], { securities: [sec(C), sec("sh600011")] });
  const o = settleSignal(sig({}), ctx(m));
  assert.equal(o.status, "MISSING");
  assert.deepEqual(o.tags, ["NO_BAR_AT_ENTRY"]);
  assert.equal(o.r, null);
});

test("data ending before exit leaves the outcome open", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "OPEN");
  assert.deepEqual(o.entry, { date: D0, priceCents: 1003, basis: "OPEN_SLIPPED" });
  assert.equal(o.exit, null);
  assert.equal(o.r, null);

  const late = settleSignal(sig({ decisionDate: D1 }), ctx(s));
  assert.equal(late.status, "OPEN");
  assert.equal(late.entry, null);
  assert.equal(late.r, null);
  assert.equal(late.touchedDates, null);

  const noDate = settleSignal(sig({ decisionDate: null }), ctx(s));
  assert.equal(noDate.status, "OPEN");
  assert.equal(noDate.entry, null);
});

test("Review Focus 2: suspension until the end of data stays EXIT_BLOCKED; delisting is missing", () => {
  const d0 = bar(C, D0, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 });
  const blocked = settleSignal(sig({}), ctx(scenario([d0, susp(D1, 1000), susp(D2, 1000)])));
  assert.equal(blocked.status, "EXIT_BLOCKED");
  assert.equal(blocked.blockedDays, 2);
  assert.equal(blocked.r, null);
  assert.equal(blocked.exit, null);
  assert.deepEqual(blocked.tags, ["EXIT_WAS_BLOCKED", "SUSPENDED"]);

  const d1 = bar(C, D1, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 });
  const delisted = settleSignal(sig({ exit: H(3) }), ctx(scenario(
    [d0, d1, bar("sh600011", D2, { o: 10, h: 10, l: 10, c: 10, pc: 10 })],
    { securities: [sec(C, "2010-01-04", D2), sec("sh600011")] })));
  assert.equal(delisted.status, "MISSING");
  assert.deepEqual(delisted.tags, ["DELISTED_WHILE_HELD"]);
  assert.equal(delisted.r, null);

  const gap = settleSignal(sig({ exit: H(3) }), ctx(scenario(
    [d0, bar("sh600011", D1, { o: 10, h: 10, l: 10, c: 10, pc: 10 }), bar(C, D2, { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 })],
    { securities: [sec(C), sec("sh600011")] })));
  assert.equal(gap.status, "MISSING");
  assert.deepEqual(gap.tags, ["NO_BAR_DURING_HOLD"]);
});

test("Review Focus 4: a risk warning during holding recomputes limits", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 950, h: 950, l: 950, c: 950, pc: 1000, rw: true }),
    bar(C, D2, { o: 920, h: 925, l: 915, c: 920, pc: 950, rw: true })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.equal(o.blockedDays, 1);
  assert.deepEqual(o.exit, { date: D2, priceCents: 917, basis: "OPEN_SLIPPED", reason: "TIME" });
  assert.deepEqual(o.tags, ["EXIT_WAS_BLOCKED", "LIMIT_DOWN_AT_OPEN"]);
  near(o.r, (917 * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("Review Focus 4: an unknown risk-warning flag during holding is missing, not a crash", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000, rw: null })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "MISSING");
  assert.deepEqual(o.tags, ["RULE_INPUT_UNKNOWN"]);
  assert.equal(o.r, null);
  assert.equal(o.exit, null);
});

test("a board without a limit rule is missing with RULE_UNKNOWN", () => {
  const code = "sz300010"; // ChiNext: no rule in the table
  const s = scenario([bar(code, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 })], { securities: [sec(code)] });
  const o = settleSignal(sig({ code }), ctx(s));
  assert.equal(o.status, "MISSING");
  assert.deepEqual(o.tags, ["RULE_UNKNOWN"]);
});

test("unknown risk-warning flag at entry is missing", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000, rw: null })]);
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "MISSING");
  assert.deepEqual(o.tags, ["RULE_INPUT_UNKNOWN"]);
});

test("invalid exit policies are rejected", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 })]);
  for (const exit of [H(11), H(0), H(1.5), H(1, 0), H(1, -1), H(1, 0.1), H(1, null, 0), H(1, null, -0.1)]) {
    assert.throws(() => settleSignal(sig({ exit }), ctx(s)), InvalidSignalError);
  }
});

test("settlement is deterministic", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1030, l: 995, c: 1020, pc: 1000 }), bar(C, D1, { o: 1050, h: 1060, l: 1040, c: 1055, pc: 1020 })]);
  assert.deepEqual(settleSignal(sig({}), ctx(s)), settleSignal(sig({}), ctx(s)));
});

test("fix1: stop fires exactly on the <= boundary despite float error", () => {
  // entry 1000 via passive limit; 1000 * (1 - 0.07) = 929.9999999999999 in floating point
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 925, c: 930, pc: 1000 }),
    bar(C, D1, { o: 920, h: 925, l: 915, c: 920, pc: 930 })]);
  const o = settleSignal(sig({ entry: { mode: "PASSIVE_LIMIT", limitCents: 1000 }, exit: H(5, -0.07) }), ctx(s));
  assert.equal(o.entry?.priceCents, 1000);
  assert.equal(o.exit?.reason, "STOP");
  assert.equal(o.exit?.date, D1);
  assert.equal(o.exit?.priceCents, 917);
});

test("fix2: take-profit target is adjusted for corporate actions", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 960, h: 1003, l: 950, c: 960, pc: 950 })]);
  const o = settleSignal(sig({ exit: H(5, null, 0.05) }), ctx(s));
  assert.deepEqual(o.exit, { date: D1, priceCents: 1002, basis: "PASSIVE_LIMIT", reason: "TAKE_PROFIT" });
  near(o.r, (1002 * (1000 / 950) * (1 - SELL)) / (1003 * (1 + BUY)) - 1);
});

test("fix3: gap-down compares the exit open with that day's preclose", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 940, h: 945, l: 935, c: 940, pc: 950 })]); // ex-dividend; 940 > 950 * 0.95
  const o = settleSignal(sig({}), ctx(s));
  assert.equal(o.status, "FILLED");
  assert.ok(o.tags.includes("CORPORATE_ACTION"));
  assert.ok(!o.tags.includes("GAP_DOWN_AT_EXIT"));
});

test("fix4: blocked stop keeps its reason and ends EXIT_BLOCKED when data ends", () => {
  const d0 = bar(C, D0, { o: 1000, h: 1005, l: 940, c: 950, pc: 1000 });
  const blocked = settleSignal(sig({ exit: H(5, -0.05) }), ctx(scenario([d0, susp(D1, 950)])));
  assert.equal(blocked.status, "EXIT_BLOCKED");
  assert.equal(blocked.blockedDays, 1);
  assert.deepEqual(blocked.touchedDates, [D0, D1]);
  const filled = settleSignal(sig({ exit: H(5, -0.05) }), ctx(scenario([d0, susp(D1, 950),
    bar(C, D2, { o: 940, h: 945, l: 930, c: 935, pc: 950 })])));
  assert.equal(filled.status, "FILLED");
  assert.equal(filled.exit?.reason, "STOP");
  assert.equal(filled.blockedDays, 1);
});

test("fix4: take-profit is not attempted on day H", () => {
  const s = scenario([bar(C, D0, { o: 1000, h: 1005, l: 995, c: 1000, pc: 1000 }),
    bar(C, D1, { o: 1010, h: 1020, l: 1000, c: 1010, pc: 1000 }),
    bar(C, D2, { o: 1010, h: 1100, l: 1005, c: 1050, pc: 1010 })]);
  const o = settleSignal(sig({ exit: H(2, null, 0.05) }), ctx(s));
  assert.equal(o.exit?.reason, "TIME");
  assert.equal(o.exit?.priceCents, 1006);
});

test("fix4: touchedDates for UNFILLABLE", () => {
  const o = settleSignal(sig({}), ctx(scenario([susp(D0, 1000)])));
  assert.deepEqual(o.touchedDates, [D0, D0]);
});

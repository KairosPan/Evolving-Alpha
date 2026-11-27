import { test } from "node:test";
import assert from "node:assert/strict";
import { boardOf, isEntryEligible, limitPct, limitPrices, UnknownRuleError } from "#data/rules.ts";

test("boardOf separates the sh000001 index from the sz000001 stock", () => {
  assert.equal(boardOf("sh000001"), "INDEX");
  assert.equal(boardOf("sz399006"), "INDEX");
  assert.equal(boardOf("sz000001"), "MAIN");
  assert.equal(boardOf("sz002594"), "MAIN");
  assert.equal(boardOf("sh605001"), "MAIN");
  assert.equal(boardOf("sz300750"), "CHINEXT");
  assert.equal(boardOf("sh688001"), "STAR");
  assert.equal(boardOf("bj430047"), "BSE");
});

test("limitPrices rounds half up in integer cents", () => {
  assert.deepEqual(limitPrices(1000, 10), { up: 1100, down: 900 });
  assert.deepEqual(limitPrices(999, 10), { up: 1099, down: 899 });
  assert.deepEqual(limitPrices(333, 5), { up: 350, down: 316 });
  assert.deepEqual(limitPrices(950, 5), { up: 998, down: 903 });
});

test("main-board limit pct depends on date and risk warning", () => {
  assert.equal(limitPct("sh600000", "2025-03-03", false), 10);
  assert.equal(limitPct("sh600000", "2026-07-03", true), 5);
  assert.equal(limitPct("sh600000", "2026-07-06", true), 10);
  assert.equal(limitPct("sz000001", "2026-07-03", true), 5);
  // SZ branch is inferred from SZSE 2026 rules 3.3.13 (no risk-warning carve-out), effective per 10.9; see rules.ts.
  assert.equal(limitPct("sz000001", "2026-07-06", true), 10);
  assert.throws(() => limitPct("sz300750", "2025-03-03", false), UnknownRuleError);
  assert.throws(() => limitPct("sh600000", "2004-12-31", false), UnknownRuleError);
});

test("entry eligibility names every reason", () => {
  const sec = { code: "sh600010", kind: "STOCK", listDate: "2010-01-04", delistDate: null } as const;
  const bar = { code: "sh600010", date: "2025-03-03", open: 1000, high: 1010, low: 990, close: 1000,
    preclose: 1000, volume: 1, amount: 1000, status: "TRADED", riskWarning: false } as const;
  const base = { security: sec, bar, tradingDaysSinceListing: 100, date: "2025-03-03" };
  assert.deepEqual(isEntryEligible(base), { ok: true });
  assert.deepEqual(isEntryEligible({ ...base, security: undefined }), { ok: false, reason: "NO_SECURITY" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, kind: "INDEX" } }), { ok: false, reason: "NOT_STOCK" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, code: "sz300750" } }), { ok: false, reason: "NOT_MAIN_BOARD" });
  assert.deepEqual(isEntryEligible({ ...base, bar: undefined }), { ok: false, reason: "NO_BAR" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, status: "SUSPENDED" } }), { ok: false, reason: "SUSPENDED" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, riskWarning: true } }), { ok: false, reason: "RISK_WARNING" });
  assert.deepEqual(isEntryEligible({ ...base, bar: { ...bar, riskWarning: null } }), { ok: false, reason: "RISK_WARNING_UNKNOWN" });
  assert.deepEqual(isEntryEligible({ ...base, tradingDaysSinceListing: 5 }), { ok: false, reason: "NEW_LISTING" });
  assert.deepEqual(isEntryEligible({ ...base, tradingDaysSinceListing: 6 }), { ok: true });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, delistDate: "2025-03-03" } }), { ok: false, reason: "DELISTED" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, delistDate: "2024-12-31" } }), { ok: false, reason: "DELISTED" });
  assert.deepEqual(isEntryEligible({ ...base, security: { ...sec, delistDate: "2025-03-04" } }), { ok: true });
});

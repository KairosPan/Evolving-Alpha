import { test } from "node:test";
import assert from "node:assert/strict";
import { bar } from "../../data/test/helpers.ts";
import { buyOpenMarketable, buyPassiveLimit, sellOpenMarketable, sellPassiveLimit } from "#replay/fill.ts";

const L = { up: 1100, down: 900 };

test("open buy: limit-up open, near limit-up and plan band are unfillable", () => {
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1100, h: 1100, l: 1100, c: 1100, pc: 1000 }), L, null, 30),
    { filled: false, reason: "LIMIT_UP_AT_OPEN" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1097, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: false, reason: "NEAR_LIMIT_UP" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1096, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: false, reason: "NEAR_LIMIT_UP" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1095, h: 1100, l: 1090, c: 1099, pc: 1000 }), L, null, 30),
    { filled: true, priceCents: 1099, basis: "OPEN_SLIPPED" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }), L, 1002, 30),
    { filled: false, reason: "ABOVE_PLAN_BAND" });
  assert.deepEqual(buyOpenMarketable(bar("x", "d", { o: 1000, h: 1010, l: 990, c: 1000, pc: 1000 }), L, null, 60),
    { filled: true, priceCents: 1006, basis: "OPEN_SLIPPED" });
});

test("missing and suspended bars are distinguished", () => {
  assert.deepEqual(buyOpenMarketable(undefined, L, null, 30), { filled: false, reason: "NO_BAR" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000, v: 0, s: "SUSPENDED" }), L, 30),
    { filled: false, reason: "SUSPENDED" });
  assert.deepEqual(buyPassiveLimit(undefined, L, 980), { filled: false, reason: "NO_BAR" });
  assert.deepEqual(sellPassiveLimit(bar("x", "d", { o: 1000, h: 1000, l: 1000, c: 1000, pc: 1000, v: 0, s: "SUSPENDED" }), L, 1000),
    { filled: false, reason: "SUSPENDED" });
});

test("open sell: limit-down open blocks; otherwise slipped but not below limit-down", () => {
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 900, h: 900, l: 900, c: 900, pc: 1000 }), L, 30),
    { filled: false, reason: "LIMIT_DOWN_AT_OPEN" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 1050, h: 1060, l: 1040, c: 1055, pc: 1000 }), L, 30),
    { filled: true, priceCents: 1046, basis: "OPEN_SLIPPED" });
  assert.deepEqual(sellOpenMarketable(bar("x", "d", { o: 901, h: 910, l: 900, c: 905, pc: 1000 }), L, 30),
    { filled: true, priceCents: 900, basis: "OPEN_SLIPPED" });
});

test("passive orders need the price to trade strictly through the limit", () => {
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 975, c: 990, pc: 1000 }), L, 980),
    { filled: true, priceCents: 980, basis: "PASSIVE_LIMIT" });
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 980, c: 990, pc: 1000 }), L, 980),
    { filled: false, reason: "PASSIVE_NOT_REACHED" });
  assert.deepEqual(buyPassiveLimit(bar("x", "d", { o: 1000, h: 1010, l: 975, c: 990, pc: 1000 }), L, 1101),
    { filled: false, reason: "PASSIVE_OUT_OF_BAND" });
  assert.deepEqual(sellPassiveLimit(bar("x", "d", { o: 1010, h: 1060, l: 1005, c: 1040, pc: 1005 }), L, 1054),
    { filled: true, priceCents: 1054, basis: "PASSIVE_LIMIT" });
  assert.deepEqual(sellPassiveLimit(bar("x", "d", { o: 1010, h: 1054, l: 1005, c: 1040, pc: 1005 }), L, 1054),
    { filled: false, reason: "PASSIVE_NOT_REACHED" });
});

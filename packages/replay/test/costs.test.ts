import { test } from "node:test";
import assert from "node:assert/strict";
import { MissingCostModelError, buyCostRate, costRowFor, sellCostRate } from "#replay/costs.ts";

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-15, `${a} vs ${b}`);

test("cost rates follow the dated table with the 5 yuan minimum", () => {
  close(buyCostRate("2025-03-03", 12_500), 0.00041);
  close(sellCostRate("2025-03-03", 12_500), 0.00091);
  close(sellCostRate("2023-08-25", 12_500), 0.00141);
  close(buyCostRate("2022-04-28", 12_500), 0.00042);
  close(buyCostRate("2025-03-03", 1_000_000), 0.00026);
  assert.throws(() => costRowFor("2015-07-31"), MissingCostModelError);
});

test("table boundaries select the right row", () => {
  assert.equal(costRowFor("2015-08-01").transferFeeRate, 0.00002);
  assert.equal(costRowFor("2022-04-29").transferFeeRate, 0.00001);
  assert.equal(costRowFor("2023-08-27").stampDutySellRate, 0.001);
  assert.equal(costRowFor("2023-08-28").stampDutySellRate, 0.0005);
});

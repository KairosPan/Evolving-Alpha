import { test } from "node:test";
import assert from "node:assert/strict";
import { decideW } from "../sim/decide-w.ts";

test("decideW is deterministic and maps the median account cvar to w / shareCap", () => {
  const a = decideW({ signalSd: 0.06, sameDayRho: 0.3, tailDf: 5 }, 40);
  const b = decideW({ signalSd: 0.06, sameDayRho: 0.3, tailDf: 5 }, 40);
  assert.deepEqual(a, b);
  assert.ok(a.q05 <= a.medianCvar && a.medianCvar <= a.q95);
  assert.equal(a.w === 0.075, a.medianCvar < -0.009);
  assert.equal(a.shareCap, a.w === 0.075 ? 0.25 : 0.33);
});

test("decideW keeps w = 10% for a calm market and lowers it for a wild one", () => {
  assert.equal(decideW({ signalSd: 0.01, sameDayRho: 0.3, tailDf: 5 }, 20).w, 0.10);
  assert.equal(decideW({ signalSd: 0.20, sameDayRho: 0.3, tailDf: 5 }, 20).w, 0.075);
});

import test from "node:test";
import assert from "node:assert/strict";
import type { ScreenResult } from "#evaluation/screens.ts";
import { cvar, maxDrawdown, screenAbsolute, screenRelative, SCREEN_R1_INITIAL } from "#evaluation/screens.ts";

const xs = [-0.04, -0.02, 0, 0.01, 0.02, 0.03, 0.01, 0, -0.01, 0.02];
const mild = xs.map((x) => (x === -0.04 ? -0.025 : x));

function failed(r: ScreenResult): string | undefined {
  return r.pass ? undefined : r.failed;
}

test("cvar and max drawdown", () => {
  assert.equal(cvar(xs, 0.05), -0.04);
  assert.ok(Math.abs(cvar(xs, 0.2)! + 0.03) < 1e-15);
  assert.equal(cvar([], 0.05), null);
  assert.ok(Math.abs(maxDrawdown([0.1, -0.5, 0.2]) - 0.5) < 1e-15);
  assert.equal(maxDrawdown([0.01, 0.02]), 0);
});

test("screens fail in design order", () => {
  const ok = { filled: 100, unfillable: 10, exitBlocked: 2 };
  assert.equal(screenAbsolute({ violations: 1, scores: mild, exposure: ok }, SCREEN_R1_INITIAL).pass, false);
  assert.equal(failed(screenAbsolute({ violations: 1, scores: mild, exposure: ok }, SCREEN_R1_INITIAL)), "VIOLATIONS");
  assert.equal(failed(screenAbsolute({ violations: 0, scores: [...mild, -0.2], exposure: ok }, SCREEN_R1_INITIAL)), "TAIL");
  assert.equal(failed(screenAbsolute({ violations: 0, scores: xs, exposure: ok }, SCREEN_R1_INITIAL)), "TAIL");
  assert.equal(failed(screenAbsolute({ violations: 0, scores: mild, exposure: { filled: 100, unfillable: 0, exitBlocked: 6 } }, SCREEN_R1_INITIAL)), "BLOCKED");
  assert.deepEqual(screenAbsolute({ violations: 0, scores: mild, exposure: ok }, SCREEN_R1_INITIAL), { pass: true });
});

test("relative tail allows ten percent worse than the opponent", () => {
  const inc = xs, worse = xs.map((x) => (x === -0.04 ? -0.0441 : x)), same = xs.map((x) => (x === -0.04 ? -0.0439 : x));
  const e = { filled: 10, unfillable: 0, exitBlocked: 0 };
  assert.equal(screenRelative({ violations: 0, challenger: worse, incumbent: inc, challengerExposure: e, incumbentExposure: e }, SCREEN_R1_INITIAL).pass, false);
  assert.equal(screenRelative({ violations: 0, challenger: same, incumbent: inc, challengerExposure: e, incumbentExposure: e }, SCREEN_R1_INITIAL).pass, true);
});

test("relative blocked share allows five points more than the opponent", () => {
  const inc = { filled: 90, unfillable: 10, exitBlocked: 0 }; // share 0.10
  const base = { violations: 0, challenger: xs, incumbent: xs, incumbentExposure: inc, challengerExposure: inc };
  assert.equal(screenRelative({ ...base, challengerExposure: { filled: 86, unfillable: 14, exitBlocked: 1 } }, SCREEN_R1_INITIAL).pass, true); // 0.15 boundary-ish: 15/100
  assert.equal(failed(screenRelative({ ...base, challengerExposure: { filled: 80, unfillable: 20, exitBlocked: 0 } }, SCREEN_R1_INITIAL)), "BLOCKED"); // 0.20
  assert.equal(failed(screenRelative({ ...base, violations: 2 }, SCREEN_R1_INITIAL)), "VIOLATIONS");
  const zero = { filled: 0, unfillable: 0, exitBlocked: 0 };
  assert.equal(screenRelative({ ...base, challengerExposure: zero, incumbentExposure: zero }, SCREEN_R1_INITIAL).pass, true);
  assert.equal(screenAbsolute({ violations: 0, scores: mild, exposure: zero }, SCREEN_R1_INITIAL).pass, true);
});

test("boundaries pass on exactly representable limits", () => {
  const ok = { filled: 100, unfillable: 0, exitBlocked: 0 };
  const loose = { ...SCREEN_R1_INITIAL, absCvarMin: -1 };
  assert.equal(screenAbsolute({ violations: 0, scores: [-0.15], exposure: ok }, loose).pass, true);
  const s = [-0.03, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01];
  assert.equal(screenAbsolute({ violations: 0, scores: s, exposure: ok }, SCREEN_R1_INITIAL).pass, true);
  assert.equal(screenAbsolute({ violations: 0, scores: mild, exposure: { filled: 100, unfillable: 0, exitBlocked: 5 } }, SCREEN_R1_INITIAL).pass, true);
  const inc = { filled: 65, unfillable: 35, exitBlocked: 0 };
  const rel = (ch: { filled: number; unfillable: number; exitBlocked: number }) =>
    screenRelative({ violations: 0, challenger: xs, incumbent: xs, challengerExposure: ch, incumbentExposure: inc }, SCREEN_R1_INITIAL).pass;
  assert.equal(rel({ filled: 60, unfillable: 40, exitBlocked: 0 }), true);
  assert.equal(rel({ filled: 599, unfillable: 401, exitBlocked: 0 }), false);
});

test("relative drawdown limit is exactly factor times the opponent", () => {
  const e = { filled: 10, unfillable: 0, exitBlocked: 0 };
  const r = (ch: number[], inc: number[]) =>
    screenRelative({ violations: 0, challenger: ch, incumbent: inc, challengerExposure: e, incumbentExposure: e }, { ...SCREEN_R1_INITIAL, relativeTailFactor: 1.5 }).pass;
  assert.equal(r([-0.15], [-0.1]), true);
  assert.equal(r([-0.16], [-0.1]), false);
});

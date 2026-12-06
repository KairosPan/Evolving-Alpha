import test from "node:test";
import assert from "node:assert/strict";
import type { ScreenConfig, ScreenResult } from "#evaluation/screens.ts";
import {
  ScreenConfigError, accountScreenProblem, cvar, maxDrawdown, screenAbsolute, screenConfigProblem, screenRelative, shareCapAboveBound, shareCapBound,
  SCREEN_R1_INITIAL,
} from "#evaluation/screens.ts";

// Mechanism tests use w = 10% so the hand arithmetic below stays readable; the initial value (7.5%) is asserted separately.
const W10: ScreenConfig = { ...SCREEN_R1_INITIAL, playbookWeightCap: 0.10 };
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
  assert.equal(screenAbsolute({ violations: 1, scores: mild, exposure: ok }, W10).pass, false);
  assert.equal(failed(screenAbsolute({ violations: 1, scores: mild, exposure: ok }, W10)), "VIOLATIONS");
  // Account level: −0.2 × w 0.10 = −2% < −0.9% (cvar); ten days of −5% compound to a 4.89% account drawdown > 4.5%.
  assert.equal(failed(screenAbsolute({ violations: 0, scores: [...mild, -0.2], exposure: ok }, W10)), "TAIL");
  assert.equal(failed(screenAbsolute({ violations: 0, scores: Array(10).fill(-0.05), exposure: ok }, W10)), "TAIL");
  // xs (worst −4% full budget, −0.4% in the account) failed the retired full-budget −3% limit; it passes now.
  assert.deepEqual(screenAbsolute({ violations: 0, scores: xs, exposure: ok }, W10), { pass: true });
  assert.equal(failed(screenAbsolute({ violations: 0, scores: mild, exposure: { filled: 100, unfillable: 0, exitBlocked: 6 } }, W10)), "BLOCKED");
  assert.deepEqual(screenAbsolute({ violations: 0, scores: mild, exposure: ok }, W10), { pass: true });
});

test("relative tail allows ten percent worse than the opponent", () => {
  const inc = xs, worse = xs.map((x) => (x === -0.04 ? -0.0441 : x)), same = xs.map((x) => (x === -0.04 ? -0.0439 : x));
  const e = { filled: 10, unfillable: 0, exitBlocked: 0 };
  assert.equal(screenRelative({ violations: 0, challenger: worse, incumbent: inc, challengerExposure: e, incumbentExposure: e }, W10).pass, false);
  assert.equal(screenRelative({ violations: 0, challenger: same, incumbent: inc, challengerExposure: e, incumbentExposure: e }, W10).pass, true);
});

test("relative blocked share allows five points more than the opponent", () => {
  const inc = { filled: 90, unfillable: 10, exitBlocked: 0 }; // share 0.10
  const base = { violations: 0, challenger: xs, incumbent: xs, incumbentExposure: inc, challengerExposure: inc };
  assert.equal(screenRelative({ ...base, challengerExposure: { filled: 86, unfillable: 14, exitBlocked: 1 } }, W10).pass, true); // 0.15 boundary-ish: 15/100
  assert.equal(failed(screenRelative({ ...base, challengerExposure: { filled: 80, unfillable: 20, exitBlocked: 0 } }, W10)), "BLOCKED"); // 0.20
  assert.equal(failed(screenRelative({ ...base, violations: 2 }, W10)), "VIOLATIONS");
  const zero = { filled: 0, unfillable: 0, exitBlocked: 0 };
  assert.equal(screenRelative({ ...base, challengerExposure: zero, incumbentExposure: zero }, W10).pass, true);
  assert.equal(screenAbsolute({ violations: 0, scores: mild, exposure: zero }, W10).pass, true);
});

test("boundaries pass on exactly representable limits", () => {
  const ok = { filled: 100, unfillable: 0, exitBlocked: 0 };
  // Account cvar: −0.09 × 0.10 sits on −0.9% (passes, float noise tolerated); one basis point further fails.
  const s = [-0.09, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01];
  assert.equal(screenAbsolute({ violations: 0, scores: s, exposure: ok }, W10).pass, true);
  assert.equal(failed(screenAbsolute({ violations: 0, scores: [-0.0901, ...s.slice(1)], exposure: ok }, W10)), "TAIL");
  // Account drawdown: −0.45 × 0.10 sits on 4.5% (passes with the tail limit relaxed); −0.4501 fails.
  const loose = { ...W10, accountTailMin: -1 };
  assert.equal(screenAbsolute({ violations: 0, scores: [-0.45], exposure: ok }, loose).pass, true);
  assert.equal(failed(screenAbsolute({ violations: 0, scores: [-0.4501], exposure: ok }, loose)), "TAIL");
  assert.equal(screenAbsolute({ violations: 0, scores: mild, exposure: { filled: 100, unfillable: 0, exitBlocked: 5 } }, W10).pass, true);
  const inc = { filled: 65, unfillable: 35, exitBlocked: 0 };
  const rel = (ch: { filled: number; unfillable: number; exitBlocked: number }) =>
    screenRelative({ violations: 0, challenger: xs, incumbent: xs, challengerExposure: ch, incumbentExposure: inc }, W10).pass;
  assert.equal(rel({ filled: 60, unfillable: 40, exitBlocked: 0 }), true);
  assert.equal(rel({ filled: 599, unfillable: 401, exitBlocked: 0 }), false);
});

test("spec revision 2026-11-28: the absolute screen is the old comparison applied to day scores × playbookWeightCap", () => {
  const ok = { filled: 100, unfillable: 0, exitBlocked: 0 };
  const outcome = (r: ScreenResult) => (r.pass ? "PASS" : r.failed);
  const series: number[][] = [
    xs, mild, [...mild, -0.2], Array(10).fill(-0.05), Array(9).fill(-0.05), [-0.09, ...Array(9).fill(0.01)], [-0.0901, ...Array(9).fill(0.01)],
    Array.from({ length: 200 }, (_, k) => 0.06 * Math.sin(k * 1.7) - 0.004), Array.from({ length: 540 }, (_, k) => 0.05 * Math.cos(k * 2.3) + 0.002),
  ];
  for (const w of [0.10, 0.075, 0.15, 1]) {
    const cfg: ScreenConfig = { ...W10, playbookWeightCap: w };
    for (const xs0 of series) {
      const scaled = xs0.map((x) => x * w);
      // Same verdict as screening the pre-scaled series with weight 1 (the scaling is the only change).
      assert.equal(outcome(screenAbsolute({ violations: 0, scores: xs0, exposure: ok }, cfg)),
        outcome(screenAbsolute({ violations: 0, scores: scaled, exposure: ok }, { ...cfg, playbookWeightCap: 1 })), `w ${w}`);
      // cvar is homogeneous: account cvar = w × cvar of the day scores.
      assert.ok(Math.abs(cvar(scaled, cfg.tailQ)! - w * cvar(xs0, cfg.tailQ)!) < 1e-15);
    }
  }
  // The drawdown compounds the scaled series; it is not w × the full-budget drawdown. Ten days of −5%: w × 40.1% = 4.01%
  // would pass, the account curve's 4.89% does not.
  const ten = Array(10).fill(-0.05);
  assert.ok(0.10 * maxDrawdown(ten) < 0.045 && maxDrawdown(ten.map((x) => x * 0.10)) > 0.045);
  assert.equal(failed(screenAbsolute({ violations: 0, scores: ten, exposure: ok }, { ...W10, accountTailMin: -1 })), "TAIL");
});

test("spec revision 2026-11-28: a screen config without the account fields, or with a retired field, is refused", () => {
  assert.equal(screenConfigProblem(SCREEN_R1_INITIAL), null);
  // w = 7.5% since the pre-registered decision of 2026-12-04 (docs/calibration/w-decision.md).
  assert.deepEqual(SCREEN_R1_INITIAL, {
    tailQ: 0.05, relativeTailFactor: 1.1, accountTailMin: -0.009, accountMaxDrawdown: 0.045, playbookWeightCap: 0.075, relativeBlockedPp: 0.05, absExitBlockedMax: 0.05,
  });
  const { accountTailMin: _a, ...noTail } = W10;
  const { playbookWeightCap: _w, ...noWeight } = W10;
  assert.match(screenConfigProblem(noTail)!, /missing or non-finite accountTailMin.*never defaulted/);
  assert.match(screenConfigProblem(noWeight)!, /playbookWeightCap/);
  const old = { tailQ: 0.05, relativeTailFactor: 1.1, absCvarMin: -0.03, absMaxDrawdown: 0.15, relativeBlockedPp: 0.05, absExitBlockedMax: 0.05 };
  assert.match(screenConfigProblem(old)!, /retired field\(s\) absCvarMin, absMaxDrawdown/);
  assert.match(screenConfigProblem({ ...W10, absCvarMin: -0.03 })!, /retired/);
  assert.match(screenConfigProblem({ ...W10, playbookWeightCap: 0 })!, /out of range playbookWeightCap/);
  assert.match(screenConfigProblem({ ...W10, accountTailMin: 0.009 })!, /out of range accountTailMin/);
  assert.match(screenConfigProblem({ ...W10, accountMaxDrawdown: Number.NaN })!, /non-finite accountMaxDrawdown/);
  assert.match(screenConfigProblem(undefined)!, /expected an object/);
  // The screens themselves refuse such a config rather than compare against undefined (NaN would pass silently).
  const ok = { filled: 1, unfillable: 0, exitBlocked: 0 };
  assert.throws(() => screenAbsolute({ violations: 0, scores: [-0.5], exposure: ok }, old as unknown as ScreenConfig), ScreenConfigError);
  assert.throws(() => screenAbsolute({ violations: 0, scores: [-0.5], exposure: ok }, noWeight as unknown as ScreenConfig), ScreenConfigError);
  assert.throws(() => screenRelative({ violations: 0, challenger: xs, incumbent: xs, challengerExposure: ok, incumbentExposure: ok }, old as unknown as ScreenConfig), ScreenConfigError);
});

test("spec revision 2026-11-28: the account limits and the shareCap bound are checked against the risk policy within 1e-12", () => {
  const paper = { dailyLossGate: 0.01, drawdownGate: 0.05, grossExposureCap: 0.30 };
  assert.equal(accountScreenProblem(W10, paper, 0.33), null);
  assert.equal(accountScreenProblem(W10, paper, null), null);
  // 0.9 × 0.01 and 0.9 × 0.05 are not exactly −0.009 and 0.045 in floating point; both spellings are accepted.
  assert.notEqual(-0.9 * paper.dailyLossGate, -0.009);
  const computed = { ...W10, accountTailMin: -0.9 * paper.dailyLossGate, accountMaxDrawdown: 0.9 * paper.drawdownGate };
  assert.equal(accountScreenProblem(computed, paper, 0.33), null);
  assert.match(accountScreenProblem({ ...W10, accountTailMin: -0.0091 }, paper, null)!, /accountTailMin -0.0091 must equal −0.9 × dailyLossGate/);
  assert.match(accountScreenProblem({ ...W10, accountTailMin: -0.03 }, paper, null)!, /accountTailMin/);
  assert.match(accountScreenProblem({ ...W10, accountMaxDrawdown: 0.15 }, paper, null)!, /accountMaxDrawdown 0.15 must equal 0.9 × drawdownGate/);
  assert.match(accountScreenProblem({ ...W10, playbookWeightCap: 0.31 }, paper, null)!, /playbookWeightCap 0.31 must not exceed grossExposureCap/);
  assert.match(accountScreenProblem(W10, paper, 0.5)!, /allocation shareCap 0.5 must not exceed playbookWeightCap ÷ grossExposureCap/);
  // A risk policy with other gates moves the limits with it.
  assert.equal(accountScreenProblem({ ...W10, accountTailMin: -0.018, accountMaxDrawdown: 0.09 }, { dailyLossGate: 0.02, drawdownGate: 0.10, grossExposureCap: 0.30 }, 0.33), null);
  // shareCap bound: w ÷ gross exposure = 1/3 at the initial values; exactly 1/3 is on the boundary and passes.
  assert.ok(Math.abs(shareCapBound(W10, paper) - 1 / 3) < 1e-15);
  assert.equal(shareCapAboveBound(1 / 3, W10, paper), false);
  assert.equal(shareCapAboveBound(0.33, W10, paper), false);
  assert.equal(shareCapAboveBound(0.3334, W10, paper), true);
  assert.equal(shareCapAboveBound(0.25, { playbookWeightCap: 0.075 }, paper), false);
  // The initial values since the w decision: 7.5% ÷ 30% = 0.25, and the initial shareCap 0.25 lies on the bound and passes.
  assert.ok(Math.abs(shareCapBound(SCREEN_R1_INITIAL, paper) - 0.25) < 1e-15);
  assert.equal(accountScreenProblem(SCREEN_R1_INITIAL, paper, 0.25), null);
  assert.match(accountScreenProblem(SCREEN_R1_INITIAL, paper, 0.33)!, /allocation shareCap 0.33 must not exceed/);
  assert.equal(shareCapAboveBound(0.26, { playbookWeightCap: 0.075 }, paper), true);
});

test("relative drawdown limit is exactly factor times the opponent", () => {
  const e = { filled: 10, unfillable: 0, exitBlocked: 0 };
  const r = (ch: number[], inc: number[]) =>
    screenRelative({ violations: 0, challenger: ch, incumbent: inc, challengerExposure: e, incumbentExposure: e }, { ...W10, relativeTailFactor: 1.5 }).pass;
  assert.equal(r([-0.15], [-0.1]), true);
  assert.equal(r([-0.16], [-0.1]), false);
});

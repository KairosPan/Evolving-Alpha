import { test } from "node:test";
import assert from "node:assert/strict";
import { normCdf, normSf, normInv } from "#evaluation/normal.ts";

const rel = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${a} vs ${b}`);

test("cdf at reference points", () => {
  assert.equal(normCdf(0), 0.5);
  assert.ok(Math.abs(normCdf(1.959963984540054) - 0.975) < 1e-12);
  assert.ok(Math.abs(normCdf(-1) - 0.158655253931457) < 1e-12);
});

test("right tail keeps relative precision", () => {
  rel(normSf(6), 9.865876450377014e-10, 1e-9);
  rel(normSf(8), 6.22096057427182e-16, 1e-8);
});

test("inverse matches reference quantiles and round-trips", () => {
  assert.ok(Math.abs(normInv(0.95) - 1.6448536269514722) < 1e-12);
  assert.ok(Math.abs(normInv(1e-11) + 6.706023155495136) < 1e-9);
  for (const x of [-7, -3, -0.5, 0.2, 2.5]) assert.ok(Math.abs(normInv(normCdf(x)) - x) < 1e-9, String(x));
  assert.throws(() => normInv(0), RangeError);
  assert.throws(() => normInv(1), RangeError);
});

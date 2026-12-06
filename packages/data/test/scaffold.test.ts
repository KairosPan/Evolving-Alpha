import test from "node:test";
import assert from "node:assert/strict";

test("node runs TypeScript with type stripping", () => {
  const features = process.features as unknown as Record<string, unknown>;
  assert.equal(features.typescript, "strip");
});

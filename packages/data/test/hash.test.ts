import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, sha256Hex } from "#data/hash.ts";

test("canonicalJson sorts keys recursively without whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }),
    '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
});
test("canonicalJson rejects non-finite numbers and undefined", () => {
  assert.throws(() => canonicalJson({ a: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ a: undefined }), /undefined/);
});
test("sha256Hex matches the standard vector", () => {
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

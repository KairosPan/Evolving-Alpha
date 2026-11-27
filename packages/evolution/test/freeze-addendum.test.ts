import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AddendumRefusal, freezeAddendum, renderAddendumSignoff } from "../scripts/freeze-addendum.ts";
import { testEvolutionConfig } from "#evolution/config.ts";

function paths() {
  const d = mkdtempSync(join(tmpdir(), "fa-"));
  return { r1: join(d, "r1.json"), r1Signature: join(d, "r1.signature.json"), out: join(d, "r1-e3.json"), signature: join(d, "r1-e3.signature.json"), signoff: join(d, "signoff.md") };
}

test("freeze-addendum: a missing r1 is a listed refusal and writes nothing", () => {
  const p = paths();
  assert.throws(() => freezeAddendum(p), (e: unknown) => e instanceof AddendumRefusal && e.problems.some((m) => m.includes("r1.json 缺失")));
  assert.equal(existsSync(p.out), false);
  assert.equal(existsSync(p.signoff), false);
});

test("freeze-addendum: binds to the r1 hash, flags an unsigned parent, never writes a signature", () => {
  const p = paths(), c = testEvolutionConfig();
  writeFileSync(p.r1, JSON.stringify(c.ruler));
  const r = freezeAddendum(p);
  assert.equal(r.addendum.parentRulerHash, c.rulerHash);
  assert.equal(r.r1Signed, false);
  assert.equal(JSON.parse(readFileSync(p.out, "utf8")).parentRulerHash, c.rulerHash);
  assert.match(readFileSync(p.signoff, "utf8"), /r1 尚未签字/);
  assert.equal(existsSync(p.signature), false);
});

test("freeze-addendum: a signed r1-e3 is not overwritten without --force", () => {
  const p = paths();
  writeFileSync(p.r1, JSON.stringify(testEvolutionConfig().ruler));
  writeFileSync(p.signature, "{}");
  assert.throws(() => freezeAddendum(p), AddendumRefusal);
  assert.doesNotThrow(() => freezeAddendum(p, { force: true }));
});

test("sign-off template carries the open decision and the M3 contract", () => {
  const t = renderAddendumSignoff(null);
  assert.match(t, /Open decision before signing/);
  assert.match(t, /drill-e3\.test\.ts/);
  assert.match(t, /M3 接入约定/);
});

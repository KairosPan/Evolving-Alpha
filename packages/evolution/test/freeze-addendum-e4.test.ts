import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AddendumE4Refusal, freezeAddendumE4, renderAddendumE4Signoff } from "../scripts/freeze-addendum-e4.ts";
import { addendumHash, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";

function paths() {
  const d = mkdtempSync(join(tmpdir(), "fa4-"));
  return { e3: join(d, "r1-e3.json"), e3Signature: join(d, "r1-e3.signature.json"), out: join(d, "r1-e4.json"), signature: join(d, "r1-e4.signature.json"), signoff: join(d, "signoff.md") };
}

test("freeze-addendum-e4: a missing r1-e3 is a listed refusal and writes nothing", () => {
  const p = paths();
  assert.throws(() => freezeAddendumE4(p), (e: unknown) => e instanceof AddendumE4Refusal && e.problems.some((m) => m.includes("r1-e3.json 缺失")));
  assert.equal(existsSync(p.out), false);
  assert.equal(existsSync(p.signoff), false);
});

test("freeze-addendum-e4: an r1-e3 file that is not an r1-e3 is refused", () => {
  const p = paths();
  writeFileSync(p.e3, JSON.stringify({ id: "other" }));
  assert.throws(() => freezeAddendumE4(p), (e: unknown) => e instanceof AddendumE4Refusal && e.problems.some((m) => m.includes("不是合法的 r1-e3")));
  assert.equal(existsSync(p.out), false);
});

test("freeze-addendum-e4: binds to the r1-e3 hash, writes e4AddendumInitial values, flags an unsigned parent, never signs", () => {
  const p = paths(), c = testEvolutionConfig();
  writeFileSync(p.e3, JSON.stringify(c.addendum));
  const r = freezeAddendumE4(p);
  assert.equal(r.e3Signed, false);
  const written = JSON.parse(readFileSync(p.out, "utf8"));
  assert.deepEqual(written, e4AddendumInitial(c.addendumHash));
  assert.equal(written.parentAddendumHash, addendumHash(c.addendum));
  assert.equal(written.llm.dailyBudgetCny, 10);
  assert.deepEqual(written.llm.prices, {});
  assert.equal(written.duplicateWindowDays, 120);
  assert.equal(r.hash, addendumHash(written));
  const md = readFileSync(p.signoff, "utf8");
  assert.match(md, /r1-e3 尚未签字/);
  assert.equal(existsSync(p.signature), false);
});

test("freeze-addendum-e4: a signed r1-e4 is not overwritten without --force", () => {
  const p = paths();
  writeFileSync(p.e3, JSON.stringify(testEvolutionConfig().addendum));
  writeFileSync(p.signature, "{}");
  assert.throws(() => freezeAddendumE4(p), AddendumE4Refusal);
  assert.equal(existsSync(p.out), false);
  assert.doesNotThrow(() => freezeAddendumE4(p, { force: true }));
  assert.equal(readFileSync(p.signature, "utf8"), "{}");
});

test("sign-off template lists decisions 1, 8-12, the SPIKE conclusions and the six open items", () => {
  const t = renderAddendumE4Signoff(null);
  for (const d of ["决定 1", "决定 8", "决定 9", "决定 10", "决定 11", "决定 12"]) assert.match(t, new RegExp(d));
  assert.match(t, /SPIKE 结论/);
  assert.match(t, /responseModels. 记 .null./);
  assert.match(t, /Open items before signing \/ before first live run/);
  for (const k of ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)"]) assert.ok(t.includes(k), k);
  assert.match(t, /LLM_NO_PRICE/);
  assert.match(t, /npm --prefix apps\/research-worker audit/);
  // Open item (e) cites the E4 sweep: 5 of 20 after the 2026-11-28 tail-screen revision (4 of 20 before it).
  assert.match(t, /只在 20 个种子中的 5 个成立/);
  assert.match(t, /修订前为 4\/20/);
  assert.match(t, /REVIVAL_SCAN/);
});

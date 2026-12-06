import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AddendumE5Refusal, freezeAddendumE5, renderAddendumE5Signoff } from "../scripts/freeze-addendum-e5.ts";
import { addendumHash, e4AddendumInitial, e5AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";

function paths() {
  const d = mkdtempSync(join(tmpdir(), "fa5-"));
  return { e4: join(d, "r1-e4.json"), e4Signature: join(d, "r1-e4.signature.json"), out: join(d, "r1-e5.json"), signature: join(d, "r1-e5.signature.json"), signoff: join(d, "signoff.md") };
}
const e4 = () => e4AddendumInitial(testEvolutionConfig().addendumHash);

test("freeze-addendum-e5: a missing r1-e4 is a listed refusal and writes nothing", () => {
  const p = paths();
  assert.throws(() => freezeAddendumE5(p), (e: unknown) => e instanceof AddendumE5Refusal && e.problems.some((m) => m.includes("r1-e4.json 缺失")));
  assert.equal(existsSync(p.out), false);
  assert.equal(existsSync(p.signoff), false);
  assert.equal(existsSync(p.signature), false);
});

test("freeze-addendum-e5: an r1-e4 file that is not an r1-e4 is refused", () => {
  const p = paths();
  writeFileSync(p.e4, JSON.stringify({ id: "other" }));
  assert.throws(() => freezeAddendumE5(p), (e: unknown) => e instanceof AddendumE5Refusal && e.problems.some((m) => m.includes("不是合法的 r1-e4")));
  assert.equal(existsSync(p.out), false);
});

test("freeze-addendum-e5: every refusal is listed together (missing parent and an existing signature)", () => {
  const p = paths();
  writeFileSync(p.signature, "{}");
  assert.throws(() => freezeAddendumE5(p), (e: unknown) => e instanceof AddendumE5Refusal && e.problems.length === 2);
});

test("freeze-addendum-e5: binds to the r1-e4 hash, writes e5AddendumInitial values, flags an unsigned parent, never signs", () => {
  const p = paths(), parent = e4();
  writeFileSync(p.e4, JSON.stringify(parent));
  const r = freezeAddendumE5(p);
  assert.equal(r.e4Signed, false);
  const written = JSON.parse(readFileSync(p.out, "utf8"));
  assert.deepEqual(written, e5AddendumInitial(addendumHash(parent)));
  assert.equal(written.parentAddendumHash, addendumHash(parent));
  assert.equal(written.unavailablePolicy, "VETO_ALL");
  assert.equal(r.hash, addendumHash(written));
  const md = readFileSync(p.signoff, "utf8");
  assert.match(md, /r1-e4 尚未签字/);
  assert.ok(md.includes(r.hash));
  assert.equal(existsSync(p.signature), false);
});

test("freeze-addendum-e5: a signed r1-e5 is not overwritten without --force, and --force never touches the signature", () => {
  const p = paths();
  writeFileSync(p.e4, JSON.stringify(e4()));
  writeFileSync(p.signature, "{}");
  assert.throws(() => freezeAddendumE5(p), AddendumE5Refusal);
  assert.equal(existsSync(p.out), false);
  assert.doesNotThrow(() => freezeAddendumE5(p, { force: true }));
  assert.equal(readFileSync(p.signature, "utf8"), "{}");
});

test("freeze-addendum-e5: a signed parent is reported as signed", () => {
  const p = paths();
  writeFileSync(p.e4, JSON.stringify(e4()));
  writeFileSync(p.e4Signature, "{}");
  assert.equal(freezeAddendumE5(p).e4Signed, true);
  assert.doesNotMatch(readFileSync(p.signoff, "utf8"), /r1-e4 尚未签字/);
});

test("sign-off template lists decisions 1-10 and the four open-item groups, and decides none of them", () => {
  const t = renderAddendumE5Signoff(null);
  assert.match(t, /Open items before signing \/ before first live agent run/);
  for (let i = 1; i <= 10; i++) assert.match(t, new RegExp(`^${i}\\. `, "m"), `decision ${i}`);
  for (const k of ["(a)", "(b)", "(c)", "(d)"]) assert.ok(t.includes(k), k);
  assert.match(t, /npm --prefix apps\/research-worker audit/);
  assert.match(t, /3\/7/);
  assert.match(t, /0\/20|20 个种子中 0 个/);
  assert.match(t, /10\/20|20 个中 10 个/);
  assert.match(t, /agent-g1/);
  assert.match(t, /决定 9/);
  assert.match(t, /VETO_ALL/);
});

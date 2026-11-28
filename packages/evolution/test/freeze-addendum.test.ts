import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AddendumRefusal, freezeAddendum, renderAddendumSignoff } from "../scripts/freeze-addendum.ts";
import { renderAddendumE4Signoff } from "../scripts/freeze-addendum-e4.ts";
import { e3AddendumInitial, e4AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";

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
  // Spec revision 2026-11-28: the screen decision is recorded as made; the retired −3% / 15% rule is not presented as current.
  assert.match(t, /账户层口径/);
  assert.match(t, /accountTailMin/);
  assert.doesNotMatch(t, /可选项（互斥/);
  const committed = readFileSync(new URL("../../../docs/ruler/r1-e3-signoff.md", import.meta.url), "utf8");
  assert.equal(committed, t, "docs/ruler/r1-e3-signoff.md is the rendered template");
});

test("spec revision 2026-11-28: freeze-addendum refuses an r1 whose account screen disagrees with the paper risk policy", () => {
  const c = testEvolutionConfig();
  for (const screens of [{ ...c.ruler.stats.screens, accountTailMin: -0.03 }, { ...c.ruler.stats.screens, playbookWeightCap: 0.5 }]) {
    const p = paths();
    writeFileSync(p.r1, JSON.stringify({ ...c.ruler, stats: { ...c.ruler.stats, screens } }));
    assert.throws(() => freezeAddendum(p), (e: unknown) => e instanceof AddendumRefusal && e.problems.some((m) => m.includes("risk policy risk-paper-v0")));
    assert.equal(existsSync(p.out), false);
  }
});

test("final review minor: the r1-e3 and r1-e4 sign-off templates render their thresholds from the initial addenda, never literal copies", () => {
  const e3 = renderAddendumSignoff(null), a = e3AddendumInitial("x");
  for (const [k, v] of [["scans.activation.minFilled", a.scans.activation.minFilled], ["scans.activation.pMin", a.scans.activation.pMin],
    ["scans.revival.lastN", a.scans.revival.lastN], ["scans.revival.pMin", a.scans.revival.pMin], ["forwardSealedMinDays", a.forwardSealedMinDays],
    ["minPriorDaysForObservation", a.minPriorDaysForObservation]] as const) assert.ok(e3.includes(`| ${k} | ${v} |`), k);
  const src3 = readFileSync(new URL("../scripts/freeze-addendum.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src3, /\| scans\.(activation|revival)\.\w+ \| \d/);
  const src4 = readFileSync(new URL("../scripts/freeze-addendum-e4.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src4, /\| (duplicateWindowDays|llm\.dailyBudgetCny|proposer\.maxProposals|proposer\.minDaysBetweenRuns) \| \d/);
  assert.ok(renderAddendumE4Signoff(null).includes(`| duplicateWindowDays | ${e4AddendumInitial("x").duplicateWindowDays} |`));
});

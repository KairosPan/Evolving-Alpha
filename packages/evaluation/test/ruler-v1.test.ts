import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "#data/hash.ts";
import { splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { RulerFreezeError, UnsignedRulerError, buildR1Candidate, loadSignedRuler, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { SCREEN_R1_INITIAL } from "#evaluation/screens.ts";

const cert = { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) };
const build = () => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: cert, calibrationReport: "report" });

test("r1 inherits r0-draft and carries the calibrated statistics", () => {
  const r1 = build();
  assert.equal(r1.id, "r1"); assert.equal(r1.parentId, "r0-draft");
  assert.equal(r1.slotsPerPlaybook, 2); assert.deepEqual(r1.split, RULER_R0_DRAFT.split);
  assert.equal(r1.splitHash, cert.split_hash);
  assert.equal(r1.stats.g2NoReplay.maxDays, 120); assert.equal(r1.stats.divergence, null);
  assert.equal(r1.calibrationReportSha256, sha256Hex("report"));
  assert.throws(() => { (r1.stats.monitor as { z: number }).z = 0; }, TypeError);
  assert.equal(rulerV1Hash(r1), rulerV1Hash(build()));
});

test("r1 cannot be built before data certification or with a different split", () => {
  assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: null, calibrationReport: "" }), RulerFreezeError);
  assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: false, split_hash: cert.split_hash }, calibrationReport: "" }), /认证/);
  assert.throws(() => buildR1Candidate({ base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: "0".repeat(64) }, calibrationReport: "" }), /split/);
});

test("building r1 does not freeze or alias the inputs", () => {
  const stats = structuredClone(STATS_R1_INITIAL) as typeof STATS_R1_INITIAL;
  const r1 = buildR1Candidate({ base: RULER_R0_DRAFT, stats, certification: cert, calibrationReport: "" });
  assert.notEqual(r1.stats, stats);
  assert.equal(Object.isFrozen(stats), false);
});

test("an unsigned or mismatched ruler is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "r1-"));
  try {
    const r1 = build(), hash = rulerV1Hash(r1);
    const sign = (over: Record<string, unknown>) =>
      writeFileSync(join(dir, "r1.signature.json"), JSON.stringify({ ruler: "r1", rulerHash: hash, signedBy: "test-placeholder", signedOn: "2026-01-01", ...over }));
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError); // no ruler file
    writeFileSync(join(dir, "r1.json"), JSON.stringify(r1));
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError); // no signature
    sign({ rulerHash: (hash[0] === "0" ? "1" : "0") + hash.slice(1) });
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError); // hash off by one nibble
    sign({ signedBy: "  " });
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError); // nobody signed
    sign({ ruler: "r2" });
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError); // signature for another ruler
    sign({});
    assert.equal(rulerV1Hash(loadSignedRuler(dir, "r1")), hash);
    writeFileSync(join(dir, "r1.json"), JSON.stringify({ ...r1, orderNotionalCny: 1 })); // edited after signing
    assert.throws(() => loadSignedRuler(dir, "r1"), UnsignedRulerError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- freeze-ruler (temp dirs only; nothing is written to the repo, no signature is ever created) ---
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { FreezeRefusal, defaultPaths, diffAgainstInitial, freezeRuler, renderSignoff, tableAfter } from "../scripts/freeze-ruler.ts";

function fixture(over: {
  certified?: boolean; source?: string; profile?: string; allPass?: boolean; badHash?: boolean; noCert?: boolean; screens?: unknown; allocation?: unknown;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "freeze-"));
  const store = join(dir, "store");
  mkdirSync(join(store, "d1"), { recursive: true });
  if (!over.noCert) writeFileSync(join(store, "d1/certification.json"), JSON.stringify({ certified: over.certified ?? true, split_hash: cert.split_hash }));
  const report = `# r\n\n## 第 6 步：校准值下重跑全部十二个场景\n\n| 场景 | 通过 |\n|---|---|\n| S1 | 是 |\n\n${over.allPass === false ? "allPass: false" : "allPass: true"}\n`;
  const power = `# p\n\n## 功效表：x\n\n| 模式 | 晋级 |\n|---|---|\n| a | 0.1 |\n`;
  const stats = { ...structuredClone(STATS_R1_INITIAL), g1: { ...STATS_R1_INITIAL.g1, alpha: 0.04 }, ...(over.screens === undefined ? {} : { screens: over.screens }) };
  const file = {
    profile: over.profile ?? "full", stats, allocation: over.allocation ?? { ...ALLOCATION_CONFIG_INITIAL, halfLifeSignals: 20 },
    reportSha256: over.badHash ? "0".repeat(64) : sha256Hex(report), magnitudes: { source: over.source ?? "dev-reference-pool" },
  };
  writeFileSync(join(dir, "stats.json"), JSON.stringify(file)); writeFileSync(join(dir, "report.md"), report); writeFileSync(join(dir, "power.md"), power);
  const paths = { store, stats: join(dir, "stats.json"), report: join(dir, "report.md"), power: join(dir, "power.md"), out: join(dir, "rulers/r1.json"), signoff: join(dir, "docs/r1-signoff.md") };
  return { dir, paths };
}

test("freeze-ruler writes r1.json and a filled sign-off, and never a signature", () => {
  const { dir, paths } = fixture();
  try {
    const { hash, r1 } = freezeRuler(paths);
    assert.equal(hash, rulerV1Hash(r1));
    assert.equal(rulerV1Hash(JSON.parse(readFileSync(paths.out, "utf8"))), hash); // file round-trips to the same hash
    const doc = readFileSync(paths.signoff, "utf8");
    assert.ok(doc.includes(hash)); assert.ok(doc.includes("| S1 | 是 |")); assert.ok(doc.includes("| a | 0.1 |"));
    assert.match(doc, /stats\.g1\.alpha` \| 0\.05 \| 0\.04/);
    assert.match(doc, /\| 签字人 \| \|/); // sign-off block left blank
    assert.deepEqual(readdirSync(join(dir, "rulers")), ["r1.json"]);
    assert.equal(existsSync(join(dir, "rulers/r1.signature.json")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("freeze-ruler refuses each missing precondition and writes nothing", () => {
  const cases: Array<[Parameters<typeof fixture>[0], RegExp]> = [
    [{ noCert: true }, /d1\/certification\.json 缺失/],
    [{ certified: false }, /认证签字先于 r1/],
    [{ profile: "quick" }, /profile 必须是 full/],
    [{ allPass: false }, /allPass: true/],
    [{ badHash: true }, /sha256/],
    [{ source: "default" }, /默认量级/],
  ];
  for (const [over, re] of cases) {
    const { dir, paths } = fixture(over);
    try {
      assert.throws(() => freezeRuler(paths), (e: unknown) => e instanceof FreezeRefusal && re.test(e.message), JSON.stringify(over));
      assert.equal(existsSync(paths.out), false); assert.equal(existsSync(paths.signoff), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("spec revision 2026-11-28: freeze-ruler writes the account screen fields into r1 and refuses stats that lack them or disagree with the risk policy", () => {
  const ok = fixture();
  try {
    const { r1 } = freezeRuler(ok.paths);
    const written = JSON.parse(readFileSync(ok.paths.out, "utf8"));
    for (const k of ["accountTailMin", "accountMaxDrawdown", "playbookWeightCap"] as const) assert.equal(written.stats.screens[k], SCREEN_R1_INITIAL[k], k);
    assert.equal("absCvarMin" in written.stats.screens || "absMaxDrawdown" in written.stats.screens, false);
    assert.deepEqual(r1.stats.screens, SCREEN_R1_INITIAL);
    assert.match(readFileSync(ok.paths.signoff, "utf8"), /"playbookWeightCap": 0\.075/);
  } finally { rmSync(ok.dir, { recursive: true, force: true }); }
  const { accountTailMin: _t, accountMaxDrawdown: _d, playbookWeightCap: _w, ...kept } = SCREEN_R1_INITIAL;
  const cases: Array<[Parameters<typeof fixture>[0], RegExp]> = [
    [{ screens: { ...kept, absCvarMin: -0.03, absMaxDrawdown: 0.15 } }, /retired field/],
    [{ screens: kept }, /never defaulted/],
    [{ screens: { ...SCREEN_R1_INITIAL, accountTailMin: -0.03 } }, /风控版本 risk-paper-v0 不一致.*accountTailMin/],
    [{ screens: { ...SCREEN_R1_INITIAL, accountMaxDrawdown: 0.15 } }, /accountMaxDrawdown 0\.15 must equal/],
    [{ allocation: { ...ALLOCATION_CONFIG_INITIAL, shareCap: 0.5 } }, /allocation shareCap 0\.5 must not exceed/],
    [{ allocation: { halfLifeSignals: 20 } }, /allocation\.shareCap 缺失/],
  ];
  for (const [over, re] of cases) {
    const { dir, paths } = fixture(over);
    try {
      assert.throws(() => freezeRuler(paths), (e: unknown) => e instanceof FreezeRefusal && re.test(e.message), JSON.stringify(over));
      assert.equal(existsSync(paths.out), false); assert.equal(existsSync(paths.signoff), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("the real market-store state refuses r1 (no certification, fallback magnitudes)", () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-store-"));
  try {
    const p = { ...defaultPaths(dir), out: join(dir, "r1.json"), signoff: join(dir, "so.md") };
    assert.throws(() => freezeRuler(p), FreezeRefusal);
    assert.equal(existsSync(p.out), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sign-off helpers: diff lists changed parameters, template has the five sections and a blank signature block", () => {
  const stats = { ...structuredClone(STATS_R1_INITIAL), monitor: { ...STATS_R1_INITIAL.monitor, z: 2.326 } };
  assert.deepEqual(diffAgainstInitial(stats, { halfLifeSignals: 40 }).map((d) => d.param).filter((p) => p.startsWith("stats.")), ["stats.monitor.z"]);
  assert.deepEqual(tableAfter("## a\n| x |\n|--|\n| 1 |\n\ntext\n| y |\n", "a"), ["| x |", "|--|", "| 1 |"]);
  const t = renderSignoff(null);
  for (const h of ["## 1. 冻结对象", "## 2. 证据", "## 3. 与附录 C 的差异及理由", "## 4. 已知局限", "## 5. 签字栏"]) assert.ok(t.includes(h), h);
  assert.match(t, /\| 签字人 \| \|/);
});

test("freeze-ruler reports a split mismatch as a refusal, protects an existing signature, and states allocation is unsigned", () => {
  const a = fixture();
  try {
    writeFileSync(join(a.paths.store, "d1/certification.json"), JSON.stringify({ certified: true, split_hash: "0".repeat(64) }));
    assert.throws(() => freezeRuler(a.paths), (e: unknown) => e instanceof FreezeRefusal && /split/.test(e.message));
  } finally { rmSync(a.dir, { recursive: true, force: true }); }
  const b = fixture();
  try {
    mkdirSync(join(b.dir, "rulers"), { recursive: true });
    writeFileSync(join(b.dir, "rulers/r1.signature.json"), "{}");
    assert.throws(() => freezeRuler(b.paths), (e: unknown) => e instanceof FreezeRefusal && /--force/.test(e.message));
    assert.equal(existsSync(b.paths.out), false);
    freezeRuler(b.paths, { force: true });
    assert.ok(readFileSync(b.paths.signoff, "utf8").includes("不在签字覆盖范围内"));
  } finally { rmSync(b.dir, { recursive: true, force: true }); }
  assert.ok(renderSignoff(null).includes("不在签字覆盖范围内"));
});

test("final review I7 and the 2026-11-28 revision: the r1 sign-off states the calibration ran with the screens, the account-level screen at w = 7.5%, and the observation alpha", () => {
  const committed = readFileSync(new URL("../../../docs/ruler/r1-signoff.md", import.meta.url), "utf8");
  for (const t of [renderSignoff(null), committed]) {
    assert.ok(t.includes("E2 校准带筛查") && t.includes("包含筛查的影响") && t.includes("第 9 步") && !t.includes("`screens: PASS`"));
    assert.ok(t.includes("7.5%") && t.includes("w-decision.md") && t.includes("= 0.25"));
    assert.ok(t.includes("账户层口径") && t.includes("`playbookWeightCap`") && t.includes("`accountTailMin`") && t.includes("`accountMaxDrawdown`"));
    assert.ok(t.includes("−0.9%") && t.includes("4.5%") && t.includes("shareCap ≤ w ÷ 总敞口上限") && t.includes("TOUCHES_L0"));
    assert.ok(!t.includes("启用的功效为 0"), "the retired full-budget screen's 'activation power is 0' is no longer stated as current");
    assert.ok(t.includes("0.002") && t.includes("功效很低"));
  }
});

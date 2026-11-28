import test from "node:test";
import assert from "node:assert/strict";
import { ALLOCATION_CONFIG_INITIAL, cellPosteriors, nextAllocation, weightedStats } from "#evaluation/allocation.ts";
import type { AllocationState, CellPosterior } from "#evaluation/allocation.ts";
import { normInv } from "#evaluation/normal.ts";

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
// The mechanics tests below use an explicit shareCap of 0.5 (the initial value before the 2026-11-28 tail-screen revision)
// so their hand-computed shares stay as they were; the initial configuration (shareCap 0.33) is checked on its own.
const cfg = { ...ALLOCATION_CONFIG_INITIAL, shareCap: 0.5 };
const empty = (): AllocationState => ({ on: {}, shares: {} });
const post = (mean: number, sd: number, pPositive: number): CellPosterior => ({ mean, sd, pPositive, nEff: 10 });

test("initial config values", () => {
  assert.deepEqual(ALLOCATION_CONFIG_INITIAL, { priorWeightCapSignals: 20, halfLifeSignals: 40, onThreshold: 0.60, offThreshold: 0.40, shareCap: 0.33,
    maxDailyShareChange: 0.10, shrinkStrength: 10, sdDefault: 0.06, sdFloor: 0.02, minSdSamples: 5, conservativeQuantile: 0.20 });
});

test("sample-count forgetting", () => {
  const s = weightedStats([0.02, -0.01, 0.03], 40);
  near(s.nEff, 2.9487569274700967); near(s.mean, 0.013392260387812136); near(s.variance, 0.0002902203463499396);
});

test("weightedStats on an empty series and invalid input", () => {
  assert.deepEqual(weightedStats([], 40), { nEff: 0, mean: 0, variance: 0 });
  assert.throws(() => weightedStats([0.01], 0), RangeError);
  assert.throws(() => weightedStats([Number.NaN], 40), RangeError);
});

test("the newest sample has weight one and a half-life-old sample has weight one half", () => {
  const s = weightedStats([1, 0], 1); // weights 0.5, 1
  near(s.nEff, 1.5); near(s.mean, 1 / 3);
});

test("three-level shrinkage toward a zero prior", () => {
  const p = cellPosteriors([{ playbookId: "p", family: "R05", state: "REPAIR", returns: [0.02, -0.01, 0.03] }], cfg).get("p|REPAIR")!;
  near(p.mean, 0.007223901278438864); near(p.sd, 0.016673900715678827); near(p.pPositive, 0.667581978775757);
  near(p.nEff, 2.9487569274700967);
});

test("a replay prior is capped at twenty pseudo-signals", () => {
  const p = cellPosteriors([{ playbookId: "p", family: "R05", state: "REPAIR", returns: [0.02, -0.01, 0.03], replayPrior: { mean: 0.01, n: 50 } }],
    cfg).get("p|REPAIR")!;
  near(p.mean, 0.008909002010871438); near(p.sd, 0.010452778153795314); near(p.pPositive, 0.8029788297148363);
});

test("upper levels pool all member cells; sd falls back from cell to state pool to default", () => {
  const a = Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.01));
  const ev = [
    { playbookId: "a", family: "F", state: "REPAIR" as const, returns: a },
    { playbookId: "b", family: "F", state: "REPAIR" as const, returns: [0.01] },
    { playbookId: "c", family: "G", state: "REPAIR" as const, returns: [] },
    { playbookId: "d", family: "G", state: "CHAOS" as const, returns: [0.02] },
  ];
  const m = cellPosteriors(ev, cfg);
  assert.deepEqual([...m.keys()], ["a|REPAIR", "b|REPAIR", "c|REPAIR", "d|CHAOS"]);
  const k = cfg.shrinkStrength;
  const sPool = weightedStats([...a, 0.01], cfg.halfLifeSignals);
  const muS = (sPool.nEff * sPool.mean) / (sPool.nEff + k);
  // a: own sd (nEff ≥ 5); family F pool = state pool here (c is family G with no returns).
  const ca = weightedStats(a, cfg.halfLifeSignals);
  const muFsF = (sPool.nEff * sPool.mean + k * muS) / (sPool.nEff + k);
  const pa = m.get("a|REPAIR")!;
  near(pa.mean, (ca.nEff * ca.mean + k * muFsF) / (ca.nEff + k));
  near(pa.sd, Math.max(Math.sqrt(ca.variance), cfg.sdFloor) / Math.sqrt(ca.nEff + k));
  // b: too few samples for its own sd → state pool sd.
  const pb = m.get("b|REPAIR")!;
  near(pb.sd, Math.max(Math.sqrt(sPool.variance), cfg.sdFloor) / Math.sqrt(1 + k));
  // c: empty cell and empty family G×REPAIR → μ_fs = μ_s, μ_c = μ_s.
  const pc = m.get("c|REPAIR")!;
  near(pc.mean, muS); assert.equal(pc.nEff, 0);
  near(pc.sd, Math.max(Math.sqrt(sPool.variance), cfg.sdFloor) / Math.sqrt(k));
  // d: lone sample in its state → sdDefault.
  near(m.get("d|CHAOS")!.sd, cfg.sdDefault / Math.sqrt(1 + k));
});

test("duplicate cells are rejected", () => {
  const e = { playbookId: "p", family: "F", state: "REPAIR" as const, returns: [0.01] };
  assert.throws(() => cellPosteriors([e, e], cfg), /duplicate/);
});

test("on/off hysteresis and allowed states", () => {
  const prevOn: AllocationState = { on: { p: { REPAIR: true } }, shares: { p: { REPAIR: 0.3 } } };
  // p = 0.5, prev on → stays on.
  let n = nextAllocation(prevOn, new Map([["p|REPAIR", post(0.01, 0.01, 0.5)]]), { p: ["REPAIR"] }, cfg);
  assert.equal(n.on.p!.REPAIR, true); near(n.shares.p!.REPAIR!, 0.4); // target 0.5 (sole open, cap), limited from 0.3
  // p = 0.5, prev off (or absent) → stays off.
  n = nextAllocation(empty(), new Map([["p|REPAIR", post(0.01, 0.01, 0.5)]]), { p: ["REPAIR"] }, cfg);
  assert.equal(n.on.p!.REPAIR, false); assert.equal(n.shares.p!.REPAIR, 0);
  // p = 0.39 → off and share immediately 0 despite the daily change limit.
  n = nextAllocation(prevOn, new Map([["p|REPAIR", post(0.01, 0.01, 0.39)]]), { p: ["REPAIR"] }, cfg);
  assert.equal(n.on.p!.REPAIR, false); assert.equal(n.shares.p!.REPAIR, 0);
  // p = 0.9 but the state is not allowed → off.
  n = nextAllocation(prevOn, new Map([["p|REPAIR", post(0.01, 0.01, 0.9)], ["p|CHAOS", post(0, 0.01, 0.5)]]), { p: ["CHAOS"] }, cfg);
  assert.equal(n.on.p!.REPAIR, false); assert.equal(n.shares.p!.REPAIR, 0);
  // Thresholds are inclusive and robust to float noise: one ulp below 0.6 opens, one ulp above 0.4 closes.
  n = nextAllocation(empty(), new Map([["p|REPAIR", post(0.01, 0, 0.6 * (1 - Number.EPSILON))]]), { p: ["REPAIR"] }, cfg);
  assert.equal(n.on.p!.REPAIR, true);
  n = nextAllocation(prevOn, new Map([["p|REPAIR", post(0.01, 0, 0.4 * (1 + Number.EPSILON))]]), { p: ["REPAIR"] }, cfg);
  assert.equal(n.on.p!.REPAIR, false);
  // An allowed cell with no posterior is a caller error.
  assert.throws(() => nextAllocation(prevOn, new Map(), { p: ["REPAIR"] }, cfg), /no posterior/);
  // A non-allowed cell without a posterior (only in prev) is simply off.
  n = nextAllocation(prevOn, new Map(), {}, cfg);
  assert.equal(n.on.p!.REPAIR, false); assert.equal(n.shares.p!.REPAIR, 0);
});

test("shares follow the conservative quantile, the cap and the daily change limit", () => {
  const z = -normInv(cfg.conservativeQuantile);
  near(z, 0.8416212335729143);
  const sd = 0.01;
  const posts = new Map([["a|REPAIR", post(0.01 + z * sd, sd, 0.9)], ["b|REPAIR", post(0.03 + z * sd, sd, 0.9)]]);
  const allowed = { a: ["REPAIR" as const], b: ["REPAIR" as const] };
  const expected = [[0.10, 0.10], [0.20, 0.20], [0.25, 0.30], [0.25, 0.40], [0.25, 0.50], [0.25, 0.50]];
  let s = empty();
  for (const [ea, eb] of expected) {
    s = nextAllocation(s, posts, allowed, cfg);
    near(s.shares.a!.REPAIR!, ea!); near(s.shares.b!.REPAIR!, eb!);
  }
});

test("spec revision 2026-11-28: at the initial shareCap 0.33 a sole open playbook is capped at 0.33, reached within the daily limit", () => {
  const prevOn: AllocationState = { on: { p: { REPAIR: true } }, shares: { p: { REPAIR: 0.3 } } };
  const n = nextAllocation(prevOn, new Map([["p|REPAIR", post(0.05, 0.01, 0.9)]]), { p: ["REPAIR"] }, ALLOCATION_CONFIG_INITIAL);
  near(n.shares.p!.REPAIR!, 0.33); // target 1 (sole open) → cap 0.33, within +0.10 of 0.30
  const fresh = nextAllocation(empty(), new Map([["p|REPAIR", post(0.05, 0.01, 0.9)]]), { p: ["REPAIR"] }, ALLOCATION_CONFIG_INITIAL);
  near(fresh.shares.p!.REPAIR!, 0.10); // the daily change limit 0.10 still applies first
  assert.ok(ALLOCATION_CONFIG_INITIAL.maxDailyShareChange <= ALLOCATION_CONFIG_INITIAL.shareCap);
});

test("all conservative quantiles non-positive → equal split among the open playbooks", () => {
  const posts = new Map([["a|REPAIR", post(0.001, 0.05, 0.7)], ["b|REPAIR", post(0.0, 0.05, 0.7)], ["c|REPAIR", post(0.05, 0.01, 0.1)]]);
  const prev: AllocationState = { on: {}, shares: { a: { REPAIR: 0.45 }, b: { REPAIR: 0.45 } } };
  const n = nextAllocation(prev, posts, { a: ["REPAIR"], b: ["REPAIR"], c: ["REPAIR"] }, cfg);
  near(n.shares.a!.REPAIR!, 0.5); near(n.shares.b!.REPAIR!, 0.5); assert.equal(n.shares.c!.REPAIR, 0);
});

test("shares never sum above one within a state", () => {
  const ids = ["a", "b", "c"];
  const posts = new Map(ids.map((id) => [`${id}|REPAIR`, post(0.05, 0.01, 0.9)] as const));
  const prev: AllocationState = { on: {}, shares: { a: { REPAIR: 0.5 }, b: { REPAIR: 0.5 }, c: { REPAIR: 0.5 } } };
  const n = nextAllocation(prev, posts, { a: ["REPAIR"], b: ["REPAIR"], c: ["REPAIR"] }, cfg);
  // Targets 1/3 each; the daily limit holds each at 0.4, sum 1.2 → scaled to 1/3 each.
  for (const id of ids) near(n.shares[id]!.REPAIR!, 1 / 3);
});

test("nextAllocation is deterministic and does not mutate its inputs", () => {
  const prev: AllocationState = { on: { a: { REPAIR: true } }, shares: { a: { REPAIR: 0.2 } } };
  const snapshot = JSON.stringify(prev);
  const posts = new Map([["a|REPAIR", post(0.02, 0.01, 0.8)]]);
  const r1 = nextAllocation(prev, posts, { a: ["REPAIR"] }, cfg);
  const r2 = nextAllocation(prev, posts, { a: ["REPAIR"] }, cfg);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
  assert.equal(JSON.stringify(prev), snapshot);
});

test("replay priors are validated", () => {
  const base = { playbookId: "p", family: "F", state: "REPAIR" as const, returns: [0.01] };
  for (const replayPrior of [{ mean: 0.01, n: -1 }, { mean: 0.01, n: Number.NaN }, { mean: Number.POSITIVE_INFINITY, n: 5 }, { mean: Number.NaN, n: 5 }]) {
    assert.throws(() => cellPosteriors([{ ...base, replayPrior }], cfg), RangeError);
  }
  assert.doesNotThrow(() => cellPosteriors([{ ...base, replayPrior: { mean: 0.01, n: 0 } }], cfg));
});

test("with seqs, upper levels merge on seq so evidence order does not matter", () => {
  const a = { playbookId: "a", family: "F", state: "REPAIR" as const, returns: [0.05, -0.02, 0.04], seqs: [1, 4, 6] };
  const b = { playbookId: "b", family: "F", state: "REPAIR" as const, returns: [-0.03, 0.01], seqs: [2, 5] };
  const c = { playbookId: "c", family: "G", state: "REPAIR" as const, returns: [0.02], seqs: [3] };
  const m1 = cellPosteriors([a, b, c], cfg);
  const m2 = cellPosteriors([c, b, a], cfg);
  for (const key of ["a|REPAIR", "b|REPAIR", "c|REPAIR"]) assert.deepEqual(m1.get(key), m2.get(key));
  // μ_s from the seq-ordered pool [0.05, -0.03, 0.02, -0.02, 0.01, 0.04]; c's family G pool is c alone (empty → no, one sample).
  const k = cfg.shrinkStrength;
  const sp = weightedStats([0.05, -0.03, 0.02, -0.02, 0.01, 0.04], cfg.halfLifeSignals);
  const muS = (sp.nEff * sp.mean) / (sp.nEff + k);
  const cs = weightedStats([0.02], cfg.halfLifeSignals);
  const muFsG = (cs.nEff * cs.mean + k * muS) / (cs.nEff + k);
  near(m1.get("c|REPAIR")!.mean, (cs.nEff * cs.mean + k * muFsG) / (cs.nEff + k));
  // Without seqs the evidence order changes the pooled weights.
  const strip = ({ seqs: _s, ...rest }: typeof a) => rest;
  assert.notEqual(cellPosteriors([strip(a), strip(b), strip(c)], cfg).get("c|REPAIR")!.mean,
    cellPosteriors([strip(c), strip(b), strip(a)], cfg).get("c|REPAIR")!.mean);
  // If any cell in the pool lacks seqs, fall back to evidence-order concatenation.
  const mixed = cellPosteriors([a, strip(b), c], cfg).get("c|REPAIR")!.mean;
  const concat = cellPosteriors([strip(a), strip(b), strip(c)], cfg).get("c|REPAIR")!.mean;
  assert.equal(mixed, concat);
});

test("seqs are validated", () => {
  const base = { playbookId: "a", family: "F", state: "REPAIR" as const, returns: [0.01, 0.02] };
  assert.throws(() => cellPosteriors([{ ...base, seqs: [1] }], cfg), RangeError);
  assert.throws(() => cellPosteriors([{ ...base, seqs: [2, 1] }], cfg), RangeError);
  assert.throws(() => cellPosteriors([{ ...base, seqs: [1, Number.NaN] }], cfg), RangeError);
  const other = { playbookId: "b", family: "F", state: "REPAIR" as const, returns: [0.03], seqs: [2] };
  assert.throws(() => cellPosteriors([{ ...base, seqs: [1, 2] }, other], cfg), /duplicate seq/);
});

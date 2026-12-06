import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import { ALLOCATION_CONFIG_INITIAL, cellPosteriors } from "#evaluation/allocation.ts";
import type { AllocationState } from "#evaluation/allocation.ts";
import type {
  AllocationFrozen, LedgerEvent, LedgerRecord, MarketState, Outcome, PlaybookDayScore, ScopeDef, ScopeStatus, Signal, VersionRegistered,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import { foldVersions, genesisVersion, promoteScope } from "#evolution/versions.ts";
import {
  ADAPTIVE_ARM_ID, EMPTY_ALLOCATION, INCUMBENT_ARM_ID, STATIC_ARM_ID, allocationEvidence, devReplayPriors, dormantPlaybooks,
  dynamicArmScores, freezeAllocation, sharesFor, staticShares,
} from "#evolution/allocation-layer.ts";

// All data here is synthetic.
const def = (id: string, family: string, allowedStates: MarketState[]): PlaybookDef => ({
  id, family, title: "t", sources: ["P0001"], dataTier: "D", allowedStates, params: { minBoards: 1 },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const P = def("p", "R05", ["REPAIR"]), Q = def("q", "R05", ["REPAIR"]), R = def("r", "R05", ["REPAIR"]);
const HP = defHashOf("playbook", P), HQ = defHashOf("playbook", Q), HR = defHashOf("playbook", R);
const pb = (id: string, h: string, status: ScopeStatus): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: h, status });

const G = "2026-12-01", E = "2026-12-03";
const DAYS: IsoDate[] = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"];
const prevTradingDay = (d: IsoDate): IsoDate | null => DAYS[DAYS.indexOf(d) - 1] ?? null;

const genesis = genesisVersion({
  scopes: {
    "playbook:p": pb("p", HP, "shadow"), "playbook:q": pb("q", HQ, "shadow"), "playbook:r": pb("r", HR, "shadow"),
    allocation_config: { kind: "allocation_config", configHash: "c0" },
  },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: G,
});
const activeP = promoteScope(genesis, "playbook:p", pb("p", HP, "active"), { proposalId: "x1", effectiveDate: E });
const retiredR = promoteScope(activeP, "playbook:r", pb("r", HR, "retired"), { proposalId: "x2", effectiveDate: E });

function records(events: LedgerEvent[]): LedgerRecord[] {
  return events.map((e, i) => ({ ...e, seq: i, prevHash: "", hash: "" }) as LedgerRecord);
}
const defEvents: LedgerEvent[] = [P, Q, R].map((d) => ({ type: "DefinitionStored", payload: { defHash: defHashOf("playbook", d), kind: "playbook", body: d } }));
const DEFS = foldDefinitions(records(defEvents));

let n = 0;
function filled(playbookId: string, playbookHash: string, state: MarketState, r: number, signalDate: IsoDate, status: Outcome["status"] = "FILLED"): LedgerEvent[] {
  const signalId = `s${String(n++).padStart(3, "0")}`;
  const signal: Signal = {
    signalId, playbookId, playbookHash, code: "sh600010", signalDate, decisionDate: null, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: null, takeProfitPct: null },
    state: { state, ruleVersion: "v" }, snapshotId: "snap", env: "shadow",
  };
  const outcome: Outcome = {
    signalId, rulerHash: "r1", profile: "base", status, fillModel: null, entry: null, exit: null, blockedDays: 0, corporateActionFactor: 1,
    r: status === "FILLED" ? r : null, b: null, a: null, tags: [], touchedDates: null,
  };
  return [{ type: "SignalEmitted", payload: signal }, { type: "OutcomeSettled", payload: outcome }];
}
const RETURNS = [0.02, -0.01, 0.03];
const series = (id: string, h: string, state: MarketState): LedgerEvent[] =>
  RETURNS.flatMap((r, i) => filled(id, h, state, r, DAYS[i] as IsoDate));

const versionEvents = (...vs: VersionRegistered[]): LedgerEvent[] => vs.map((v) => ({ type: "VersionRegistered", payload: v }));
const frozenEvent = (f: AllocationFrozen): LedgerEvent => ({ type: "AllocationFrozen", payload: f });

function fixture(over: Partial<Parameters<typeof freezeAllocation>[0]> = {}): Parameters<typeof freezeAllocation>[0] {
  return {
    records: records([...defEvents, ...versionEvents(genesis, activeP), ...series("p", HP, "REPAIR")]),
    version: activeP, defs: DEFS, config: ALLOCATION_CONFIG_INITIAL, configHash: "c0", mode: "ADAPTIVE", effectiveDate: E,
    basis: { segment: "2026-12-02", head: "h" }, replayPriors: new Map(), ...over,
  };
}

test("first frozen table for a new active playbook: on, equal split, capped by the daily change", () => {
  /* 打法 p（族 R05，allowedStates ["REPAIR"]）在 REPAIR 下 FILLED 收益 [0.02, −0.01, 0.03]，无先验：
     后验 pPositive 0.667581978775757 ≥ 0.60 → on.p.REPAIR === true；
     μ − 0.8416·sd < 0 → 等分 1 → 截到 0.5 → 日变动上限 → shares.p.REPAIR === 0.1 */
  const i = fixture();
  const post = cellPosteriors(allocationEvidence(i.records, i.version, i.defs, i.replayPriors), i.config).get("p|REPAIR")!;
  assert.ok(Math.abs(post.pPositive - 0.667581978775757) < 1e-12);
  assert.ok(post.mean - 0.8416 * post.sd < 0);
  const f = freezeAllocation(i);
  assert.equal(f.adaptive.on.p?.REPAIR, true);
  assert.ok(Math.abs(f.adaptive.shares.p!.REPAIR! - 0.1) < 1e-12);
  assert.deepEqual(f.applied, f.adaptive);
  assert.deepEqual([f.effectiveDate, f.versionId, f.mode, f.configHash, f.basis], [E, activeP.versionId, "ADAPTIVE", "c0", { segment: "2026-12-02", head: "h" }]);
});

test("evidence: one cell per active playbook and state, in signal order, with the replay prior of the same hash and state", () => {
  const i = fixture();
  const ev = allocationEvidence(i.records, i.version, i.defs, new Map([[`${HP}|REPAIR`, { mean: 0.01, n: 50 }]]));
  assert.equal(ev.length, 1);
  assert.deepEqual({ ...ev[0], returns: [...ev[0]!.returns] }, {
    playbookId: "p", family: "R05", state: "REPAIR", returns: RETURNS, seqs: [0, 1, 2], replayPrior: { mean: 0.01, n: 50 },
  });
  // An allowed state without any filled result still gets a cell (nextAllocation needs a posterior for every allowed cell).
  const none = allocationEvidence(records([...defEvents, ...versionEvents(genesis, activeP)]), activeP, DEFS, new Map());
  assert.deepEqual(none.map((e) => [e.playbookId, e.state, e.returns.length]), [["p", "REPAIR", 0]]);
  // Non-filled outcomes and other hashes are ignored.
  const noisy = records([...defEvents, ...versionEvents(genesis, activeP), ...filled("p", HP, "REPAIR", 0, G, "UNFILLABLE"),
    ...filled("p", "old-hash", "REPAIR", 0.5, G), ...series("p", HP, "REPAIR")]);
  assert.deepEqual([...allocationEvidence(noisy, activeP, DEFS, new Map())[0]!.returns], RETURNS);
});

test("static shares stay at the activation-day value", () => {
  /* 启用生效日的冻结表 p.REPAIR = 0.1；之后两天自适应升到 0.2、0.25（份额上限 0.25）→ static.shares.p.REPAIR 始终为 0.1 */
  const base = fixture();
  assert.equal(staticShares(base.records, activeP).shares.p?.REPAIR ?? 0, 0); // no table for the activation day yet
  const f1 = freezeAllocation(base);
  const r2 = [...base.records, ...records([frozenEvent(f1)])];
  const f2 = freezeAllocation(fixture({ records: r2, effectiveDate: "2026-12-04" }));
  const r3 = [...r2, ...records([frozenEvent(f2)])];
  const f3 = freezeAllocation(fixture({ records: r3, effectiveDate: "2026-12-07" }));
  assert.deepEqual([f1, f2, f3].map((f) => Number(f.adaptive.shares.p!.REPAIR!.toFixed(12))), [0.1, 0.2, 0.25]);
  for (const f of [f1, f2, f3]) assert.ok(Math.abs(f.static.shares.p!.REPAIR! - 0.1) < 1e-12);
  assert.ok(Math.abs(staticShares(r3, activeP).shares.p!.REPAIR! - 0.1) < 1e-12);
  const st = freezeAllocation(fixture({ records: r3, effectiveDate: "2026-12-07", mode: "STATIC" }));
  assert.deepEqual(st.applied, st.static);
});

test("shadow and retired playbooks get no share; a disallowed state stays off", () => {
  /* 同样的收益给 shadow 打法 q 与 retired 打法 r → adaptive.shares 无 q、r 键；
     p 在 EXPANSION 下也有同样收益但 allowedStates 只有 REPAIR → on.p.EXPANSION 为 false 或缺省、份额 0 */
  const f = freezeAllocation(fixture({
    version: retiredR,
    records: records([...defEvents, ...versionEvents(genesis, activeP, retiredR), ...series("p", HP, "REPAIR"), ...series("q", HQ, "REPAIR"),
      ...series("r", HR, "REPAIR"), ...series("p", HP, "EXPANSION")]),
  }));
  assert.deepEqual(Object.keys(f.adaptive.shares), ["p"]);
  assert.deepEqual(Object.keys(f.adaptive.on), ["p"]);
  assert.notEqual(f.adaptive.on.p?.EXPANSION, true);
  assert.equal(f.adaptive.shares.p?.EXPANSION ?? 0, 0);
  assert.equal(f.adaptive.on.p?.REPAIR, true);
});

test("FROZEN mode repeats the last applied table", () => {
  /* mode "FROZEN" → applied deepEqual 上一份 applied */
  const empty = freezeAllocation(fixture({ mode: "FROZEN" }));
  assert.deepEqual(empty.applied, EMPTY_ALLOCATION);
  assert.equal(empty.adaptive.on.p?.REPAIR, true); // the adaptive table is still computed in the shadow
  const f1 = freezeAllocation(fixture());
  const f2 = freezeAllocation(fixture({ records: [...fixture().records, ...records([frozenEvent(f1)])], effectiveDate: "2026-12-04", mode: "FROZEN" }));
  assert.deepEqual(f2.applied, f1.applied);
  assert.ok(Math.abs(f2.adaptive.shares.p!.REPAIR! - 0.2) < 1e-12);
});

function table(share: number): AllocationState {
  return { on: { p: { REPAIR: share > 0 } }, shares: { p: { REPAIR: share } } };
}
function frozenOn(effectiveDate: IsoDate, applied: AllocationState, adaptive = applied, stat = applied): AllocationFrozen {
  return { effectiveDate, versionId: activeP.versionId, mode: "ADAPTIVE", adaptive, static: stat, applied, configHash: "c0", basis: { segment: "x", head: "h" } };
}
const dayScore = (playbookId: string, playbookHash: string, decisionDate: IsoDate, score: number | null): PlaybookDayScore => ({
  playbookId, playbookHash, decisionDate, profile: "base", status: score === null ? "INCOMPLETE" : "SCORED", score, selected: [],
});

test("incumbent arm weights the playbook day score by the frozen share", () => {
  /* 决策日 D 的冻结表 p.REPAIR 0.1，prevTradingDay(D) 标签 REPAIR，p 当日日分 0.02 → arm:incumbent 分数与 0.002 相差 < 1e-15 */
  const D = "2026-12-04";
  const recs = records([...versionEvents(genesis, activeP), frozenEvent(frozenOn(D, table(0.1), table(0.2), table(0)))]);
  const labels = new Map<IsoDate, MarketState>([["2026-12-03", "REPAIR"]]);
  const vi = foldVersions(recs);
  const arms = dynamicArmScores(recs, [dayScore("p", HP, D, 0.02)], labels, vi, prevTradingDay);
  assert.deepEqual(arms.map((a) => a.armId), [INCUMBENT_ARM_ID, ADAPTIVE_ARM_ID, STATIC_ARM_ID]);
  const inc = arms[0]!;
  assert.ok(Math.abs(inc.score! - 0.002) < 1e-15);
  assert.deepEqual({ ...inc, score: 0 }, {
    armId: INCUMBENT_ARM_ID, decisionDate: D, profile: "base", state: "REPAIR", status: "SCORED", score: 0,
    components: [{ playbookId: "p", share: 0.1, score: 0.02 }],
  });
  assert.ok(Math.abs(arms[1]!.score! - 0.004) < 1e-15);
  assert.deepEqual([arms[2]!.score, arms[2]!.components], [0, []]); // the static arm holds no share: cash
  // Without the playbook's day score only the zero-share arm can be written; once written, nothing is repeated.
  assert.deepEqual(dynamicArmScores(recs, [], labels, vi, prevTradingDay).map((a) => a.armId), [STATIC_ARM_ID]);
  const after = [...recs, ...records(arms.map((a) => ({ type: "ArmDayScored", payload: a }) as LedgerEvent))];
  assert.deepEqual(dynamicArmScores(after, [dayScore("p", HP, D, 0.02)], labels, vi, prevTradingDay), []);
  // A day score already in the ledger counts too, and an incomplete component makes the arm day incomplete.
  const withDay = [...recs, ...records([{ type: "PlaybookDayScored", payload: dayScore("p", HP, D, null) }])];
  assert.deepEqual(dynamicArmScores(withDay, [], labels, vi, prevTradingDay).map((a) => [a.armId, a.status, a.score]),
    [[INCUMBENT_ARM_ID, "INCOMPLETE", null], [ADAPTIVE_ARM_ID, "INCOMPLETE", null], [STATIC_ARM_ID, "SCORED", 0]]);
});

test("dormant is derived: active but off in every state", () => {
  /* p 为 active，applied.on.p 各状态均为 false → dormantPlaybooks(version, applied) deepEqual ["p"]；p 在 REPAIR 开启 → [] */
  assert.deepEqual(dormantPlaybooks(activeP, { on: { p: { REPAIR: false, EXPANSION: false } }, shares: { p: { REPAIR: 0, EXPANSION: 0 } } }), ["p"]);
  assert.deepEqual(dormantPlaybooks(activeP, EMPTY_ALLOCATION), ["p"]);
  assert.deepEqual(dormantPlaybooks(activeP, table(0.1)), []);
  assert.deepEqual(dormantPlaybooks(genesis, EMPTY_ALLOCATION), []); // shadow playbooks are not dormant
});

test("sharesFor reads a cell and defaults to 0", () => {
  assert.equal(sharesFor(table(0.1), "p", "REPAIR"), 0.1);
  assert.equal(sharesFor(table(0.1), "p", "CHAOS"), 0);
  assert.equal(sharesFor(EMPTY_ALLOCATION, "q", "REPAIR"), 0);
});

test("dev replay priors: mean and count of filled returns per playbook hash and signal state", () => {
  assert.deepEqual(devReplayPriors(null), new Map());
  const dev = records([...series("p", HP, "REPAIR"), ...filled("p", HP, "REPAIR", 9, G, "MISSING"), ...filled("q", HQ, "CHAOS", 0.04, G)]);
  const pri = devReplayPriors(dev);
  assert.deepEqual([...pri.keys()].sort(), [`${HP}|REPAIR`, `${HQ}|CHAOS`].sort());
  assert.equal(pri.get(`${HP}|REPAIR`)!.n, 3);
  assert.ok(Math.abs(pri.get(`${HP}|REPAIR`)!.mean - 0.04 / 3) < 1e-15);
  assert.deepEqual(pri.get(`${HQ}|CHAOS`), { mean: 0.04, n: 1 });
});

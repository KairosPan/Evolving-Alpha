import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngine, segmentsDir } from "../evolution-engine.mjs";
import { createLedgerBuilder, writeDrill } from "../evolution-drill.mjs";
import { MODES, createEvolutionLedger, unreadable } from "../evolution-ledger.mjs";

const fresh = () => join(mkdtempSync(join(tmpdir(), "wb-ledger-")), "store");
const S01 = "S01-D-core-repair", YIN = "R05-D-first-yin", SHADOW = "R05-D-upper-shadow", R06 = "R06-D-old-dragon-platform";
const DRILL_DAYS = ["2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];

// One more segment after what the store holds, written with the engine's own
// writer: for records the scripted builder has no words for.
async function appendSegment(dir, date, eventsOf) {
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const started = records.find((record) => record.type === "SegmentStarted").payload;
  const writer = engine.LedgerWriter.create(engine.segmentPath(segmentsDir(dir), date), { prevHash: records.at(-1).hash, firstSeq: records.length + 1 });
  const events = [{ type: "SegmentStarted", payload: { ...started, date } }, ...eventsOf({ engine, records, version: engine.foldVersions(records).current() })];
  for (const event of events) writer.append(event);
  writer.commit();
}
const row = (plan, mode, playbookId) => plan.rows[mode].find((item) => item.playbookId === playbookId);

test("a store with no ledger is a plain answer, not an error", async () => {
  const view = await createEvolutionLedger().read(fresh());
  assert.equal(view.problem.code, "NO_LEDGER");
  assert.match(view.problem.message, /还没有进化账本/);
  assert.deepEqual([view.lastDay, view.latestPlanDate, view.planFor("2026-12-07"), view.changes], [null, null, null, []]);
});

test("an engine that cannot be loaded is reported with what to do", async () => {
  const unavailable = async () => { throw Object.assign(new Error("引擎代码读不进来。先在仓库根目录运行 npm ci。"), { code: "ENGINE_UNAVAILABLE" }); };
  const view = await createEvolutionLedger({ engine: unavailable }).read(fresh());
  assert.deepEqual(view.problem, { code: "ENGINE_UNAVAILABLE", message: "引擎代码读不进来。先在仓库根目录运行 npm ci。" });
  assert.equal(view.planFor("2026-12-07"), null);
});

test("a ledger that was changed after it was written is reported, with the engine's reason", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR" });
  const file = join(segmentsDir(dir), "2026-12-02.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace('"REPAIR"', '"RETREAT"'));
  const view = await createEvolutionLedger().read(dir);
  assert.equal(view.problem.code, "UNREADABLE");
  assert.match(view.problem.message, /^进化账本读不出来/);
  assert.match(view.problem.message, /2026-12-02\.jsonl/);
  assert.equal(view.planFor("2026-12-03"), null);
});

test("a ledger that is only its first day has no plan yet", async () => {
  const dir = fresh();
  (await createLedgerBuilder({ dir })).genesis("2026-12-01");
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual([view.problem, view.lastDay, view.latestPlanDate, view.planFor("2026-12-01")], [null, "2026-12-01", null, null]);
});

test("the plan for a day: the mode of the day before, a row for every mode, the playbooks and that day's signals", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", {
    state: "EXPANSION",
    activate: [S01],
    table: { [S01]: { EXPANSION: 0.25 } },
    signals: [
      { playbookId: R06, code: "sh609903", entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 } },
      { playbookId: S01, code: "sh609902", priority: 1, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 882 } },
      { playbookId: S01, code: "sh609901", priority: 3, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } },
    ],
  });
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual([view.problem, view.lastDay, view.latestPlanDate], [null, "2026-12-02", "2026-12-03"]);
  assert.equal(view.planFor("2026-12-02"), null, "nothing was frozen for the day the ledger started");
  assert.equal(view.planFor("2026-12-04"), null);

  const plan = view.planFor("2026-12-03");
  assert.deepEqual([plan.date, plan.frozenOn, plan.base, plan.tableMode], ["2026-12-03", "2026-12-02", "EXPANSION", "ADAPTIVE"]);
  assert.deepEqual(Object.keys(plan.rows), MODES);
  assert.deepEqual(MODES, ["CHAOS", "IGNITION", "EXPANSION", "CLIMAX", "RETREAT", "REPAIR", "UNKNOWN"]);
  // The four playbooks in the order the ledger registered them.
  assert.deepEqual(plan.playbooks.map((playbook) => [playbook.id, playbook.status]), [[S01, "active"], [YIN, "shadow"], [SHADOW, "shadow"], [R06, "shadow"]]);
  assert.deepEqual(plan.playbooks[0], {
    id: S01, title: "核心分歧后的日线修复", status: "active", allowedStates: ["REPAIR", "EXPANSION"],
    entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } },
    exit: { maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null },
  });
  assert.deepEqual(plan.rows.EXPANSION.map((item) => item.playbookId), [S01, YIN, SHADOW, R06]);
  assert.deepEqual(row(plan, "EXPANSION", S01), { playbookId: S01, share: 0.25, reason: null });
  assert.deepEqual(row(plan, "REPAIR", S01), { playbookId: S01, share: 0, reason: "paused" }, "allowed and active, switched off by the table");
  assert.deepEqual(row(plan, "RETREAT", S01), { playbookId: S01, share: 0, reason: "not-allowed" });
  assert.deepEqual(row(plan, "EXPANSION", YIN), { playbookId: YIN, share: 0, reason: "observing" });
  assert.deepEqual(row(plan, "RETREAT", YIN), { playbookId: YIN, share: 0, reason: "observing" }, "observation comes first: it is why in every mode");
  // Signals in playbook order, then the engine's own order within a playbook: priority down, code up.
  assert.deepEqual(plan.signals.map((signal) => [signal.playbookId, signal.code]), [[S01, "sh609901"], [S01, "sh609902"], [R06, "sh609903"]]);
  assert.deepEqual(plan.signals[2], {
    signalId: `${R06}:2026-12-02:sh609903`, playbookId: R06, code: "sh609903", priority: 1,
    entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 },
    exit: { maxHoldDays: 5, stopLossPct: -0.07, takeProfitPct: 0.1 },
  });
});

test("a retired playbook, and a table that never gave a row anything, each get their own reason", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01, YIN] });
  await appendSegment(dir, "2026-12-03", ({ engine, version }) => {
    const scope = version.scopes[`playbook:${YIN}`];
    const to = engine.promoteScope(version, `playbook:${YIN}`, { ...scope, status: "retired" }, { proposalId: "p-retire", effectiveDate: "2026-12-04" });
    const empty = { on: {}, shares: {} };
    return [
      { type: "MarketStateLabeled", payload: { date: "2026-12-03", state: "REPAIR", candidate: "REPAIR", ruleVersion: version.scopes.state_rules.ruleVersion } },
      { type: "VersionRegistered", payload: to },
      { type: "AllocationFrozen", payload: { effectiveDate: "2026-12-04", versionId: to.versionId, mode: "FROZEN", adaptive: empty, static: empty, applied: empty, configHash: "c", basis: { segment: "2026-12-03", head: "h" } } },
    ];
  });
  const plan = (await createEvolutionLedger().read(dir)).planFor("2026-12-04");
  assert.equal(plan.tableMode, "FROZEN");
  assert.deepEqual(row(plan, "REPAIR", S01), { playbookId: S01, share: 0, reason: "no-budget" });
  assert.deepEqual(row(plan, "REPAIR", YIN), { playbookId: YIN, share: 0, reason: "retired" });
  assert.equal(plan.playbooks.find((playbook) => playbook.id === YIN).status, "retired");
});

test("a signal of a definition that was not in force is not a signal of the plan", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01] });
  await appendSegment(dir, "2026-12-03", ({ version }) => {
    const signal = (code, playbookHash) => ({
      type: "SignalEmitted",
      payload: {
        signalId: `s:${code}`, playbookId: S01, playbookHash, code, signalDate: "2026-12-03", decisionDate: "2026-12-04", priority: 1,
        entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null },
        state: { state: "REPAIR", ruleVersion: "v" }, snapshotId: "s", env: "shadow",
      },
    });
    const applied = { on: { [S01]: { REPAIR: true } }, shares: { [S01]: { REPAIR: 0.2 } } };
    return [
      { type: "MarketStateLabeled", payload: { date: "2026-12-03", state: "REPAIR", candidate: "REPAIR", ruleVersion: version.scopes.state_rules.ruleVersion } },
      signal("sh609901", version.scopes[`playbook:${S01}`].playbookHash),
      signal("sh609909", "a-challenger-under-test"),
      { type: "AllocationFrozen", payload: { effectiveDate: "2026-12-04", versionId: version.versionId, mode: "ADAPTIVE", adaptive: applied, static: applied, applied, configHash: "c", basis: { segment: "2026-12-03", head: "h" } } },
    ];
  });
  const plan = (await createEvolutionLedger().read(dir)).planFor("2026-12-04");
  assert.deepEqual(plan.signals.map((signal) => signal.code), ["sh609901"]);
});

test("a table the ledger's own versions cannot explain fails for its day only, with the engine's reason", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-03");
  builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", activate: [S01] });
  // A table for 12-08 that claims to rest on a day before the ledger began.
  await appendSegment(dir, "2026-12-07", ({ version }) => {
    const empty = { on: {}, shares: {} };
    return [{ type: "AllocationFrozen", payload: { effectiveDate: "2026-12-08", versionId: version.versionId, mode: "ADAPTIVE", adaptive: empty, static: empty, applied: empty, configHash: "c", basis: { segment: "2026-12-01", head: "h" } } }];
  });
  const view = await createEvolutionLedger().read(dir);
  assert.equal(view.problem, null);
  assert.equal(view.planFor("2026-12-07").base, "REPAIR");
  assert.throws(() => view.planFor("2026-12-08"), /2026-12-01/);
  assert.deepEqual(unreadable(new Error("no version in force on 2026-12-01")), { code: "UNREADABLE", message: "进化账本读不出来，可能被改动过或者只写了一半。原始原因：no version in force on 2026-12-01" });
});

test("the changes the ledger made, newest first: adopted, withdrawn, paused, back", async () => {
  const dir = fresh();
  await writeDrill({ dir, days: DRILL_DAYS, planDate: "2026-12-07" });
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual(view.changes.map(({ date, kind, playbookId, operator }) => [date, kind, playbookId, operator]), [
    ["2026-12-03", "withdraw", YIN, "allowed_states_patch"],
    ["2026-12-02", "resume", SHADOW, null],
    ["2026-11-30", "adopt", YIN, "allowed_states_patch"],
    ["2026-11-27", "pause", SHADOW, null],
    ["2026-11-25", "adopt", YIN, "playbook_activate"],
    ["2026-11-25", "adopt", SHADOW, "playbook_activate"],
    ["2026-11-24", "adopt", S01, "playbook_activate"],
    ["2026-11-24", "adopt", R06, "playbook_activate"],
  ]);
  assert.equal(view.changes[0].title, "连板股首阴次日反包");
  assert.equal(view.changes[0].cause, "OBSERVATION");
  // The drill's last table, read the same way as a real one.
  const plan = view.planFor("2026-12-07");
  assert.equal(plan.base, "REPAIR");
  assert.deepEqual(plan.rows.REPAIR.map((item) => [item.share, item.reason]), [[0.22, null], [0.12, null], [0, "paused"], [0.15, null]]);
  assert.deepEqual(plan.rows.EXPANSION.map((item) => [item.share, item.reason]), [[0.25, null], [0.18, null], [0.1, null], [0, "paused"]]);
  assert.equal(plan.signals.length, 4);
});

test("a playbook that was never given a budget is not reported as paused", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  // Switched on, and off in every mode from its first table on.
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01] });
  builder.day("2026-12-03", "2026-12-04", { state: "REPAIR" });
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual(view.changes.map((change) => change.kind), ["adopt"]);
});

test("a store that has not changed on disk is not read again", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR" });
  const real = await loadEngine();
  let reads = 0;
  const ledger = createEvolutionLedger({ engine: async () => ({ ...real, readSegments: (path) => { reads += 1; return real.readSegments(path); } }) });
  assert.equal((await ledger.read(dir)).lastDay, "2026-12-02");
  assert.equal((await ledger.read(dir)).lastDay, "2026-12-02");
  assert.equal(reads, 1);
  builder.day("2026-12-03", "2026-12-04", { state: "RETREAT" });
  assert.equal((await ledger.read(dir)).lastDay, "2026-12-03");
  assert.equal(reads, 2);
});

// ---- what the evolution tab reads: outcomes, days, gates, versions, monitors, reports ----

const R1 = new URL("../../packages/evaluation/rulers/r1.json", import.meta.url);
async function r1Hash() {
  const engine = await loadEngine();
  return engine.sha256Hex(engine.canonicalJson(JSON.parse(readFileSync(R1, "utf8"))));
}
// Two days of signals for YIN: one settled and scored, one still open.
async function settledLedger({ rulerHash } = {}) {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir, rulerHash: rulerHash ?? (await r1Hash()) });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", {
    state: "REPAIR", activate: [YIN, R06], table: { [YIN]: { REPAIR: 0.12 }, [R06]: { REPAIR: 0.15 } },
    signals: [
      { playbookId: YIN, code: "sh609921", priority: 2, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1000 } },
      { playbookId: YIN, code: "sh609922", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 800 } },
      { playbookId: R06, code: "sh609923", entry: { mode: "PASSIVE_LIMIT", limitCents: 2000 } },
    ],
  });
  builder.day("2026-12-03", "2026-12-04", { state: "REPAIR", table: { [YIN]: { REPAIR: 0.12 }, [R06]: { REPAIR: 0.15 } }, settle: [{ signalId: `${YIN}:2026-12-02:sh609922`, status: "UNFILLABLE", tags: ["OPEN_ABOVE_BOUND"] }] });
  builder.day("2026-12-04", "2026-12-07", {
    state: "EXPANSION", table: { [YIN]: { REPAIR: 0.1, EXPANSION: 0.15 }, [R06]: { REPAIR: 0.15 } },
    settle: [{ signalId: `${YIN}:2026-12-02:sh609921`, status: "FILLED", r: 0.034, buy: { date: "2026-12-03", cents: 950 }, sell: { date: "2026-12-04", cents: 985, reason: "TIME" } }],
    score: [{ playbookId: YIN, decisionDate: "2026-12-03" }],
    extra: [{ type: "MonitorChecked", payload: { monitor: "ADAPTIVE_VS_STATIC", date: "2026-12-04", status: "ARMED", armedDays: 3, stat: { n: 3, mean: 0.0006, z: 0.4 }, action: null } }],
  });
  return dir;
}

test("each playbook takes as many signals as the ruler the ledger names says; a ruler it cannot find leaves that unknown", async () => {
  assert.equal((await createEvolutionLedger().read(await settledLedger())).k, 2);
  assert.equal((await createEvolutionLedger().read(await settledLedger({ rulerHash: "f".repeat(64) }))).k, null);
});

test("what one day's run settled, joined to its signals; and what is still waiting", async () => {
  const view = await createEvolutionLedger().read(await settledLedger());
  assert.deepEqual(view.runnerDays, ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  const settled = view.settledOn("2026-12-04");
  assert.deepEqual(settled.map(({ code, title, status, r, signalDate, decisionDate }) => [code, title, status, r, signalDate, decisionDate]),
    [["sh609921", "连板股首阴次日反包", "FILLED", 0.034, "2026-12-02", "2026-12-03"]]);
  assert.deepEqual([settled[0].buy, settled[0].sell], [{ date: "2026-12-03", cents: 950 }, { date: "2026-12-04", cents: 985, reason: "TIME" }]);
  assert.deepEqual(view.settledOn("2026-12-03").map((item) => [item.code, item.status, item.tags]), [["sh609922", "UNFILLABLE", ["OPEN_ABOVE_BOUND"]]]);
  assert.deepEqual(view.unsettled().map((item) => [item.code, item.decisionDate, item.entry.mode]), [["sh609923", "2026-12-03", "PASSIVE_LIMIT"]]);
});

test("a day's inputs for 纠错对不对: the plan's mode, the frozen shares, the signals, the scored days and the outcomes", async () => {
  const view = await createEvolutionLedger().read(await settledLedger());
  const day = view.dayInputs("2026-12-03");
  assert.equal(day.base, "REPAIR");
  assert.deepEqual([day.shares(YIN, "REPAIR"), day.shares(R06, "REPAIR"), day.shares(YIN, "EXPANSION"), day.shares(YIN, null)], [0.12, 0.15, 0, 0]);
  assert.deepEqual(day.signals.map((signal) => signal.code), ["sh609921", "sh609922", "sh609923"]);
  assert.deepEqual([...day.days.keys()], [YIN], "R06's day is not scored yet");
  assert.equal(day.days.get(YIN).status, "SCORED");
  assert.deepEqual(day.outcomes.get(`${YIN}:2026-12-02:sh609921`), { status: "FILLED", r: 0.034 });
  assert.equal(view.dayInputs("2026-12-02"), null, "no table was frozen for the day the ledger began");
});

test("the gates, the versions and the monitors, as the engine folds them", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01, YIN] });
  builder.day("2026-12-03", "2026-12-04", {
    state: "REPAIR", observed: [S01],
    propose: [{ playbookId: R06, operator: "param_patch", diff: { params: { maBand: 0.02 } }, edit: (def) => ({ ...def, params: { ...def.params, maBand: 0.02 } }) }],
    extra: [{ type: "MonitorChecked", payload: { monitor: "ADAPTIVE_VS_STATIC", date: "2026-12-03", status: "ARMED", armedDays: 1, stat: { n: 4, mean: -0.0012, z: -0.8 }, action: null } }],
  });
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual(view.inFlight.map(({ playbookId, title, operator, phase, registeredOn }) => [playbookId, title, operator, phase, registeredOn]), [
    [YIN, "连板股首阴次日反包", "playbook_activate", "OBSERVATION", "2026-12-02"],
    [R06, "老龙回撤到 20 日线的平台低吸", "param_patch", "G2", "2026-12-03"],
  ]);
  assert.deepEqual(view.versions.map(({ ordinal, reason, effectiveDate, changed }) => [ordinal, reason, effectiveDate, changed]), [
    [2, "PROMOTION", "2026-12-03", [`playbook:${YIN}`]], [1, "PROMOTION", "2026-12-03", [`playbook:${S01}`]], [0, "GENESIS", "2026-12-01", view.versions[2].changed],
  ]);
  assert.deepEqual(view.monitors.ADAPTIVE_VS_STATIC, { date: "2026-12-03", status: "ARMED", stat: { n: 4, mean: -0.0012, z: -0.8 }, action: null });
  assert.deepEqual(view.library.map(({ id, status, allowedStates }) => [id, status, allowedStates.length]), [[S01, "active", 2], [YIN, "active", 2], [SHADOW, "shadow", 3], [R06, "shadow", 3]]);
  assert.deepEqual(view.library[0].sources.slice(0, 2), ["P0243", "P0249"]);
  assert.deepEqual(view.reports, []);
});

test("the weekly reports the ledger says were written, newest first", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", extra: [{ type: "WeeklyReportWritten", payload: { isoWeek: "2026-W49", sha256: "a".repeat(64), path: "reports/2026-W49.md" } }] });
  const view = await createEvolutionLedger().read(dir);
  assert.deepEqual(view.reports, [{ isoWeek: "2026-W49", sha256: "a".repeat(64), path: "reports/2026-W49.md", date: "2026-12-04" }]);
});

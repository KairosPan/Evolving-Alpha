import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngine, segmentsDir } from "../evolution-engine.mjs";
import { DRILL_QUOTES, createLedgerBuilder, writeDrill } from "../evolution-drill.mjs";

const fresh = () => join(mkdtempSync(join(tmpdir(), "wb-drill-")), "store");
const S01 = "S01-D-core-repair", YIN = "R05-D-first-yin", SHADOW = "R05-D-upper-shadow", R06 = "R06-D-old-dragon-platform";
const playbookScopes = (version) => Object.values(version.scopes).filter((scope) => scope.kind === "playbook");

test("the engine loads through one door, and a failed load says what to do", async () => {
  const engine = await loadEngine();
  assert.equal(typeof engine.readSegments, "function");
  assert.equal(typeof engine.foldVersions, "function");
  await assert.rejects(
    loadEngine(async () => { throw new Error("Cannot find package 'ajv'"); }),
    (error) => error.code === "ENGINE_UNAVAILABLE" && /npm ci/.test(error.message) && /22\.18/.test(error.message),
  );
});

test("the segments of a store are under evolution/<namespace>/segments", () => {
  assert.equal(segmentsDir("/x/store"), "/x/store/evolution/main/segments");
  assert.equal(segmentsDir("/x/store", "drill"), "/x/store/evolution/drill/segments");
});

test("the builder writes a ledger the engine reads back: the chain holds and the four playbooks start in observation", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR" });
  const engine = await loadEngine();
  const { records, segments } = engine.readSegments(segmentsDir(dir));
  assert.deepEqual(segments.map((segment) => segment.date), ["2026-12-01", "2026-12-02"]);
  const version = engine.foldVersions(records).current();
  assert.deepEqual(playbookScopes(version).map((scope) => [scope.playbookId, scope.status]).sort(),
    [[YIN, "shadow"], [SHADOW, "shadow"], [R06, "shadow"], [S01, "shadow"]].sort());
  // The definitions are the real batch: the library compiles each playbook it names.
  const defs = engine.foldDefinitions(records);
  assert.equal(defs.playbook(version.scopes[`playbook:${S01}`].playbookHash).def.title, "核心分歧后的日线修复");
  assert.deepEqual(readdirSync(segmentsDir(dir)).sort(), ["2026-12-01.jsonl", "2026-12-02.jsonl"], "no temp file left behind");
});

test("a day labels the market, emits its signals for the next trading day and freezes the table for it", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", {
    state: "EXPANSION",
    activate: [S01],
    signals: [{ playbookId: S01, code: "sh609901", priority: 2, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } }],
    table: { [S01]: { EXPANSION: 0.25, REPAIR: 0 } },
  });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const versions = engine.foldVersions(records);
  assert.equal(engine.labelsAsOfDay(records, versions).get("2026-12-02"), "EXPANSION");
  const signal = records.find((record) => record.type === "SignalEmitted").payload;
  assert.deepEqual([signal.signalDate, signal.decisionDate, signal.code, signal.playbookId], ["2026-12-02", "2026-12-03", "sh609901", S01]);
  assert.deepEqual(signal.exit, { maxHoldDays: 2, stopLossPct: -0.05, takeProfitPct: null }, "the playbook's own exit rule");
  const frozen = records.findLast((record) => record.type === "AllocationFrozen").payload;
  assert.equal(frozen.effectiveDate, "2026-12-03");
  assert.equal(frozen.basis.segment, "2026-12-02");
  assert.equal(frozen.versionId, versions.current().versionId, "the table names the version after the day's changes");
  assert.equal(versions.current().scopes[`playbook:${S01}`].status, "active");
  assert.equal(versions.current().effectiveDate, "2026-12-03", "a change takes effect the next trading day");
  assert.equal(engine.sharesFor(frozen.applied, S01, "EXPANSION"), 0.25);
  // An allowed state with no share is switched off, not left out.
  assert.equal(frozen.applied.on[S01].REPAIR, false);
  assert.deepEqual(engine.dormantPlaybooks(versions.current(), frozen.applied), []);
});

test("a change to a playbook can be adopted and then withdrawn", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [YIN] });
  builder.day("2026-12-03", "2026-12-04", {
    state: "REPAIR",
    change: { playbookId: YIN, operator: "allowed_states_patch", diff: { add: [], remove: ["EXPANSION"] }, edit: (def) => ({ ...def, allowedStates: ["REPAIR"] }) },
  });
  builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", rollback: YIN });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const versions = engine.foldVersions(records);
  const defs = engine.foldDefinitions(records);
  const allowedOn = (date) => defs.playbook(versions.at(date).scopes[`playbook:${YIN}`].playbookHash).def.allowedStates;
  assert.deepEqual(allowedOn("2026-12-04"), ["REPAIR"]);
  assert.deepEqual(allowedOn("2026-12-07"), ["REPAIR", "EXPANSION"]);
  assert.deepEqual(records.filter((record) => record.type === "Promotion" || record.type === "Rollback").map((record) => [record.type, record.payload.effectiveDate]),
    [["Promotion", "2026-12-03"], ["Promotion", "2026-12-04"], ["Rollback", "2026-12-07"]]);
});

test("a withdrawal names the change it withdraws, whatever else was adopted in between", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [YIN] });
  builder.day("2026-12-03", "2026-12-04", {
    state: "REPAIR",
    change: { playbookId: YIN, operator: "allowed_states_patch", diff: { add: [], remove: ["EXPANSION"] }, edit: (def) => ({ ...def, allowedStates: ["REPAIR"] }) },
  });
  builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", activate: [S01] });
  builder.day("2026-12-07", "2026-12-08", { state: "REPAIR", rollback: YIN });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const changed = records.find((record) => record.type === "ProposalSubmitted" && record.payload.proposal.operator === "allowed_states_patch").payload.proposal;
  assert.equal(records.find((record) => record.type === "Rollback").payload.proposalId, changed.proposalId);
  assert.throws(() => builder.day("2026-12-08", "2026-12-09", { state: "REPAIR", rollback: R06 }), RangeError, "nothing of R06's was adopted");
});

test("a script the ledger could not hold throws and leaves no segment for its day", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  // Still in observation, so it cannot have a share; and not allowed in RETREAT once active.
  assert.throws(() => builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", table: { [S01]: { REPAIR: 0.2 } } }), RangeError);
  assert.throws(() => builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01], table: { [S01]: { RETREAT: 0.2 } } }), RangeError);
  assert.throws(() => builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: ["no-such-playbook"] }), RangeError);
  assert.deepEqual(readdirSync(segmentsDir(dir)), ["2026-12-01.jsonl"]);
  // The builder is where it was: the same day can still be written, and S01 is still in observation.
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR" });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  assert.equal(engine.foldVersions(records).current().scopes[`playbook:${S01}`].status, "shadow");
});

test("the drill is a ledger that ends the day before the plan day, with every mode's row filled differently", async () => {
  const dir = fresh();
  const days = ["2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
  await writeDrill({ dir, days, planDate: "2026-12-07" });
  const engine = await loadEngine();
  const { records, segments } = engine.readSegments(segmentsDir(dir));
  assert.equal(segments.at(-1).date, "2026-12-04");
  const versions = engine.foldVersions(records);
  const frozen = records.findLast((record) => record.type === "AllocationFrozen").payload;
  assert.equal(frozen.effectiveDate, "2026-12-07");
  assert.equal(engine.labelsAsOfDay(records, versions).get("2026-12-04"), "REPAIR");
  assert.deepEqual(playbookScopes(versions.current()).map((scope) => scope.status), ["active", "active", "active", "active"]);
  const budget = (state) => [S01, YIN, SHADOW, R06].map((id) => engine.sharesFor(frozen.applied, id, state));
  assert.deepEqual(budget("REPAIR"), [0.22, 0.12, 0, 0.15]);
  assert.deepEqual(budget("EXPANSION"), [0.25, 0.18, 0.1, 0]);
  assert.deepEqual(budget("IGNITION"), [0, 0, 0.14, 0.11]);
  assert.deepEqual(budget("RETREAT"), [0, 0, 0, 0]);
  // Signals for the plan day, one per playbook, each quoted by the drill itself.
  const signals = records.filter((record) => record.type === "SignalEmitted" && record.payload.decisionDate === "2026-12-07").map((record) => record.payload);
  assert.deepEqual(signals.map((signal) => signal.playbookId).sort(), [YIN, SHADOW, R06, S01].sort());
  for (const signal of signals) {
    assert.match(signal.code, /^sh6099\d\d$/, "a code no real stock has");
    assert.ok(DRILL_QUOTES.has(signal.code), `${signal.code} has a drill quote`);
  }
  // The history holds one of each kind of change the mode page words.
  const kinds = records.filter((record) => record.type === "Promotion" || record.type === "Rollback").map((record) => record.type);
  assert.ok(kinds.includes("Promotion") && kinds.includes("Rollback"));
});

test("the drill needs enough days to tell its story, and writes nothing when it has too few", async () => {
  const dir = fresh();
  await assert.rejects(writeDrill({ dir, days: ["2026-12-03", "2026-12-04"], planDate: "2026-12-07" }), RangeError);
  assert.equal(existsSync(dir), false);
});

// ---- settling, scoring and the gates ----

test("an adoption goes through the gates as the engine's do, so nothing adopted is left looking in flight", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", { state: "REPAIR", activate: [S01, YIN] });
  builder.day("2026-12-03", "2026-12-04", { state: "REPAIR", observed: [S01] });
  builder.day("2026-12-04", "2026-12-07", {
    state: "REPAIR",
    propose: [{ playbookId: R06, operator: "param_patch", diff: { params: { maBand: 0.02 } }, edit: (def) => ({ ...def, params: { ...def.params, maBand: 0.02 } }) }],
  });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const flight = engine.foldInFlight(records).map((item) => [item.proposal.scope, item.proposal.operator, item.phase]);
  assert.deepEqual(flight, [[`playbook:${S01}`, "playbook_activate", "DONE"], [`playbook:${YIN}`, "playbook_activate", "OBSERVATION"], [`playbook:${R06}`, "param_patch", "G2"]]);
  assert.equal(engine.foldVersions(records).current().scopes[`playbook:${R06}`].status, "shadow", "a proposal in the gates changes nothing yet");
});

test("settled outcomes are written, and a playbook's day is scored with the engine's own day score", async () => {
  const dir = fresh();
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-01");
  builder.day("2026-12-02", "2026-12-03", {
    state: "REPAIR", activate: [YIN], table: { [YIN]: { REPAIR: 0.12 } },
    signals: [
      { playbookId: YIN, code: "sh609921", priority: 2, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1000 } },
      { playbookId: YIN, code: "sh609922", priority: 1, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 800 } },
    ],
  });
  const a = `${YIN}:2026-12-02:sh609921`, b = `${YIN}:2026-12-02:sh609922`;
  builder.day("2026-12-03", "2026-12-04", { state: "REPAIR", settle: [{ signalId: b, status: "UNFILLABLE", tags: ["OPEN_ABOVE_BOUND"] }] });
  assert.throws(() => builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", score: [{ playbookId: YIN, decisionDate: "2026-12-03" }] }), RangeError, "a signal still open: the day cannot be scored");
  builder.day("2026-12-04", "2026-12-07", {
    state: "REPAIR",
    settle: [{ signalId: a, status: "FILLED", r: 0.034, buy: { date: "2026-12-03", cents: 950 }, sell: { date: "2026-12-04", cents: 985, reason: "TIME" } }],
    score: [{ playbookId: YIN, decisionDate: "2026-12-03" }],
  });
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const outcome = records.find((record) => record.type === "OutcomeSettled" && record.payload.signalId === a).payload;
  assert.deepEqual([outcome.status, outcome.r, outcome.fillModel, outcome.entry.priceCents, outcome.exit.reason, outcome.touchedDates], ["FILLED", 0.034, "D_OPEN_APPROX", 950, "TIME", ["2026-12-03", "2026-12-04"]]);
  const scored = records.find((record) => record.type === "PlaybookDayScored").payload;
  assert.deepEqual([scored.decisionDate, scored.status, scored.score, scored.selected], ["2026-12-03", "SCORED", 0.034 / 2, [a, b]]);
});

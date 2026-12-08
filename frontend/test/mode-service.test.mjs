import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngine, segmentsDir } from "../evolution-engine.mjs";
import { createLedgerBuilder } from "../evolution-drill.mjs";
import { createModeService, resolveEvolutionStore } from "../mode-service.mjs";
import { LedgerError } from "../trades-ledger.mjs";
import { appendLook } from "../look-log.mjs";
import { STAGE_TO_MODE } from "../mode-words.js";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-mode-"));
const S01 = "S01-D-core-repair", YIN = "R05-D-first-yin", R06 = "R06-D-old-dragon-platform";
// Monday 2026-12-07 in Beijing: before the auction, in the session, after the close.
const PRE = "2026-12-07T00:30:00Z", MID = "2026-12-07T02:42:00Z", POST = "2026-12-07T08:00:00Z";
const TABLE = { [S01]: { REPAIR: 0.22, EXPANSION: 0.25 }, [R06]: { IGNITION: 0.11, REPAIR: 0.15 } };
const SIGNALS = [
  { playbookId: S01, code: "sh600010", priority: 2, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } },
  { playbookId: YIN, code: "sz002230", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 882 } },
  { playbookId: R06, code: "bj830001", entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 } },
];

// A ledger whose last day is Friday 2026-12-04 (REPAIR), with a table and signals for `planDate`.
async function ledger({ planDate = "2026-12-07", script = {} } = {}) {
  const dir = join(fresh(), "store");
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-03");
  builder.day("2026-12-04", planDate, { state: "REPAIR", activate: [S01, R06], table: TABLE, signals: SIGNALS, ...script });
  return { dir, builder };
}
function market() {
  const asked = [];
  return {
    asked,
    quotes: async (symbols) => {
      asked.push(symbols);
      return { cache: { state: "fresh" }, quotes: symbols.map((symbol) => ({ symbol, name: `名${symbol.slice(-2)}`, last: 12.05, changePercent: 0.4, low: 11.9, quality: "current", qualityLabel: "实时" })) };
    },
  };
}
function make({ at = MID, evolution, dataDir = join(fresh(), "data"), ...rest } = {}) {
  let time = at;
  const service = createModeService({ store: createStore({ dir: dataDir }), evolution, now: () => new Date(time), market: market(), drillRoot: () => join(fresh(), "drill"), ...rest });
  return { service, dataDir, setTime: (next) => { time = next; } };
}
const op = (input) => ({ opId: randomUUID(), ...input });
const bj = (clock, day = "2026-12-07") => new Date(`${day}T${clock}:00+08:00`);
// A key look at the market (look-log.mjs) at a Beijing time of Monday 2026-12-07 (or `day`).
let lookCount = 0;
function keyLook({ clock = "10:00", stage = "退潮", because = "亏钱效应，高标回落。", keyTime = "10:00", complete = true, trigger = "key", kind = "board", day = "2026-12-07" } = {}) {
  return {
    v: 1, id: `look-${++lookCount}`, date: day, at: bj(clock, day).toISOString(), kind, trigger, keyTime: trigger === "key" ? keyTime : null, attempt: 1,
    complete, missing: complete ? [] : ["跌停池"], notes: [], auction: null, snapshot: null,
    judged: complete && kind === "board" && stage ? { stage, mode: STAGE_TO_MODE[stage], because } : null, members: null,
  };
}
// The market switching the mode: a complete key look at `next` (`from` is kept for the callers' sake).
async function marketTo(made, stage, from = "10:42", next = "10:45", day) {
  made.setTime(bj(next, day).toISOString());
  return made.service.judge(keyLook({ clock: next, stage, day }));
}
const refused = (code, pattern) => (error) => error instanceof LedgerError && error.code === code && (!pattern || pattern.test(error.message));

test("the evolution store comes from the environment; without it there is none", () => {
  assert.equal(resolveEvolutionStore({}), null);
  assert.deepEqual(resolveEvolutionStore({ LUNHUI_EVOLUTION_STORE: "/x/store" }), { store: "/x/store", namespace: "main" });
  assert.deepEqual(resolveEvolutionStore({ LUNHUI_EVOLUTION_STORE: "/x/store", LUNHUI_EVOLUTION_NAMESPACE: "trial" }), { store: "/x/store", namespace: "trial" });
});

test("with no store named there is nothing to show, and the view says why", async () => {
  const { service, dataDir } = make({ evolution: null });
  const view = await service.view();
  assert.deepEqual([view.source, view.plan, view.ledgerDay], ["none", null, null]);
  assert.equal(view.problem.code, "NO_STORE");
  assert.match(view.problem.message, /LUNHUI_EVOLUTION_STORE/);
  assert.deepEqual([view.phase, view.date], ["mid", "2026-12-07"]);
  assert.equal(existsSync(dataDir), false, "looking writes nothing");
});

test("without a plan the view carries the playbook definitions, read once; with a plan it does not", async () => {
  let reads = 0;
  const playbookDefs = () => (reads++, { playbooks: [{ id: "S01", title: "甲", modes: ["REPAIR"], entry: {}, exit: { maxHoldDays: 1 } }], problem: null });
  const none = make({ evolution: null, playbookDefs });
  assert.deepEqual((await none.service.view()).defs.playbooks.map((p) => p.id), ["S01"]);
  await none.service.view();
  assert.equal(reads, 1);
  const { dir } = await ledger();
  assert.equal((await make({ evolution: { store: dir, namespace: "main" }, playbookDefs }).service.view()).defs, null);
  // A read that failed is not kept: the next view reads again.
  let tries = 0;
  const flaky = make({ evolution: null, playbookDefs: () => (++tries === 1 ? { playbooks: [], problem: "打法定义读不出来，这里不列打法。" } : { playbooks: [], problem: null }) });
  assert.equal((await flaky.service.view()).defs.problem, "打法定义读不出来，这里不列打法。");
  assert.equal((await flaky.service.view()).defs.problem, null);
});

test("the view names the next trading day, for the guidance after the close", async () => {
  assert.equal((await make({ evolution: null, at: POST }).service.view()).next, "2026-12-08");
  assert.equal((await make({ evolution: null, at: "2026-12-05T02:00:00Z" }).service.view()).next, "2026-12-07", "a Saturday's next is Monday");
});

test("a store that holds no ledger yet is reported as that", async () => {
  const { service } = make({ evolution: { store: join(fresh(), "empty"), namespace: "main" } });
  const view = await service.view();
  assert.deepEqual([view.source, view.plan, view.problem.code], ["none", null, "NO_LEDGER"]);
});

test("in the session the plan for today runs as frozen: the mode of the day before, and each mode's row", async () => {
  const { dir } = await ledger();
  const { service } = make({ evolution: { store: dir, namespace: "main" } });
  const view = await service.view();
  assert.deepEqual([view.source, view.problem, view.ledgerDay], ["ledger", null, "2026-12-04"]);
  const { plan } = view;
  assert.deepEqual([plan.date, plan.isToday, plan.frozenOn, plan.base, plan.current, plan.abandoned], ["2026-12-07", true, "2026-12-04", "REPAIR", "REPAIR", false]);
  assert.deepEqual([plan.status, plan.canCorrect, plan.whyNot, plan.allObserving], ["on-plan", true, null, false]);
  assert.deepEqual(plan.modes.map((mode) => [mode.id, mode.name, mode.budget]), [
    ["CHAOS", "混沌", 0], ["IGNITION", "启动", 0.11], ["EXPANSION", "发酵", 0.25], ["CLIMAX", "高潮", 0], ["RETREAT", "退潮", 0], ["REPAIR", "修复", 0.37], ["UNKNOWN", "未知", 0],
  ]);
  assert.deepEqual(plan.modes.find((mode) => mode.id === "REPAIR").playbooks.map((item) => [item.id, item.share, item.reason]),
    [[S01, 0.22, null], [YIN, 0, "observing"], ["R05-D-upper-shadow", 0, "observing"], [R06, 0.15, null]]);
  assert.deepEqual(plan.playbooks.map((playbook) => playbook.title), ["核心分歧后的日线修复", "连板股首阴次日反包", "人气股上影线次日反包", "老龙回撤到 20 日线的平台低吸"]);
  assert.deepEqual(plan.signals.map((signal) => signal.code), ["sh600010", "sz002230", "bj830001"]);
  assert.deepEqual([plan.corrections, plan.damaged], [[], 0]);
  assert.deepEqual(plan.changes.map((change) => [change.date, change.head, change.text]), [
    ["2026-12-07", "启用一个打法。", "核心分歧后的日线修复通过检验，开始给预算。"],
    ["2026-12-07", "启用一个打法。", "老龙回撤到 20 日线的平台低吸通过检验，开始给预算。"],
  ]);
});

test("before 9:15 the plan is only a preview, and nothing can be corrected yet", async () => {
  const { dir } = await ledger();
  const { service } = make({ at: PRE, evolution: { store: dir, namespace: "main" } });
  const { plan, phase } = await service.view();
  assert.equal(phase, "pre");
  assert.deepEqual([plan.status, plan.canCorrect], ["preview", false]);
  assert.match(plan.whyNot, /9:15 开始才能放弃计划/);
  await assert.rejects(service.correct(op({ action: "abandon" })), refused("CORRECTION_REFUSED", /9:15/));
});

test("after the close today's plan is read-only", async () => {
  const { dir } = await ledger();
  const { service, dataDir } = make({ at: POST, evolution: { store: dir, namespace: "main" } });
  const { plan } = await service.view();
  assert.deepEqual([plan.date, plan.status, plan.canCorrect], ["2026-12-07", "on-plan", false]);
  assert.match(plan.whyNot, /收盘/);
  await assert.rejects(service.correct(op({ action: "abandon" })), refused("CORRECTION_REFUSED", /收盘/));
  assert.equal(existsSync(dataDir), false, "a refused correction leaves no file");
});

test("once the ledger has run today, the page moves on to the next trading day's plan", async () => {
  const { dir, builder } = await ledger();
  builder.day("2026-12-07", "2026-12-08", { state: "EXPANSION", table: TABLE });
  const { service, setTime } = make({ at: POST, evolution: { store: dir, namespace: "main" } });
  const { plan, ledgerDay } = await service.view();
  assert.equal(ledgerDay, "2026-12-07");
  assert.deepEqual([plan.date, plan.isToday, plan.base, plan.status, plan.canCorrect], ["2026-12-08", false, "EXPANSION", "preview", false]);
  assert.match(plan.whyNot, /12-08/);
  // In the session it is still today's plan that runs, whatever the ledger holds for later.
  setTime(MID);
  assert.equal((await service.view()).plan.date, "2026-12-07");
});

test("on a day off the plan shown is the next trading day's", async () => {
  const { dir } = await ledger();
  const { service } = make({ at: "2026-12-05T03:00:00Z", evolution: { store: dir, namespace: "main" } });
  const { plan, phase } = await service.view();
  assert.equal(phase, "post");
  assert.deepEqual([plan.date, plan.isToday, plan.status], ["2026-12-07", false, "preview"]);
});

test("a ledger that stopped before today has no plan for today, and says where it stopped", async () => {
  const { dir } = await ledger({ planDate: "2026-12-04", script: {} });
  const { service } = make({ evolution: { store: dir, namespace: "main" } });
  const view = await service.view();
  assert.deepEqual([view.source, view.plan, view.ledgerDay, view.problem.code], ["ledger", null, "2026-12-04", "BEHIND"]);
  assert.match(view.problem.message, /12-04/);
  await assert.rejects(service.correct(op({ action: "abandon" })), refused("CORRECTION_REFUSED"));
});

test("a plan the ledger cannot give is said as that, not answered as a failed request", async () => {
  const { dir } = await ledger();
  const engine = await loadEngine();
  const { records } = engine.readSegments(segmentsDir(dir));
  const started = records.find((record) => record.type === "SegmentStarted").payload;
  const version = engine.foldVersions(records).current();
  const empty = { on: {}, shares: {} };
  // A later table for today that claims to rest on a day before the ledger began.
  const writer = engine.LedgerWriter.create(engine.segmentPath(segmentsDir(dir), "2026-12-05"), { prevHash: records.at(-1).hash, firstSeq: records.length + 1 });
  writer.append({ type: "SegmentStarted", payload: { ...started, date: "2026-12-05" } });
  writer.append({ type: "AllocationFrozen", payload: { effectiveDate: "2026-12-07", versionId: version.versionId, mode: "ADAPTIVE", adaptive: empty, static: empty, applied: empty, configHash: "c", basis: { segment: "2026-12-01", head: "h" } } });
  writer.commit();
  const { service, dataDir } = make({ evolution: { store: dir, namespace: "main" } });
  const view = await service.view();
  assert.deepEqual([view.source, view.plan, view.ledgerDay, view.problem.code], ["ledger", null, "2026-12-05", "UNREADABLE"]);
  assert.match(view.problem.message, /^进化账本读不出来.*2026-12-01/);
  await assert.rejects(service.correct(op({ action: "abandon" })), refused("CORRECTION_REFUSED", /读不出来/));
  assert.deepEqual((await service.signals()).signals, []);
  assert.deepEqual((await service.boardSignals()).symbols, []);
  assert.equal(await service.driftAlert(-5), null);
  assert.equal(existsSync(dataDir), false);
});

test("when every playbook is still in observation the plan says so", async () => {
  const { dir } = await ledger({ script: { activate: [], table: {} } });
  const { service } = make({ evolution: { store: dir, namespace: "main" } });
  const { plan } = await service.view();
  assert.equal(plan.allObserving, true);
  assert.deepEqual(plan.modes.map((mode) => mode.budget), [0, 0, 0, 0, 0, 0, 0]);
});

test("the market switches the mode, the owner can only give up the plan; both are kept and the plan stays as it was", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service, dataDir, setTime } = made;
  const before = readdirSync(segmentsDir(dir)).map((name) => readFileSync(join(segmentsDir(dir), name), "utf8"));

  assert.deepEqual(await marketTo(made, "发酵"), { switched: true, to: "EXPANSION" });
  let { plan, market } = await service.view();
  assert.deepEqual([plan.base, plan.current, plan.status, plan.abandoned], ["REPAIR", "EXPANSION", "market", false]);
  assert.deepEqual(market, { mode: "EXPANSION", stage: "发酵", because: "亏钱效应，高标回落。", since: "2026-12-07T02:45:00.000Z" });

  setTime("2026-12-07T02:50:00Z");
  const given = await service.correct(op({ action: "abandon" }));
  assert.equal(given.duplicate, false);
  assert.deepEqual([given.correction.action, given.correction.by, given.correction.from, given.correction.to], ["abandon", "owner", "EXPANSION", null]);
  assert.deepEqual([given.view.plan.current, given.view.plan.abandoned, given.view.plan.status], [null, true, "abandoned"]);
  assert.deepEqual(given.view.plan.corrections.map(({ clock, action, by, stage, from, to }) => [clock, action, by, stage, from, to]), [
    ["10:45", "switch", "market", "发酵", "REPAIR", "EXPANSION"], ["10:50", "abandon", "owner", null, "EXPANSION", null],
  ]);

  // Kept in the workbench's own file, one line each, and in no engine file.
  const lines = readFileSync(join(dataDir, "corrections.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.date, line.action, line.by, line.to, line.base, line.frozenOn]), [
    ["2026-12-07", "switch", "market", "EXPANSION", "REPAIR", "2026-12-04"], ["2026-12-07", "abandon", "owner", null, "REPAIR", "2026-12-04"],
  ]);
  assert.deepEqual(readdirSync(segmentsDir(dir)).map((name) => readFileSync(join(segmentsDir(dir), name), "utf8")), before, "the ledger has not changed by a byte");
  // A fresh service over the same files is where this one left off.
  const again = make({ at: "2026-12-07T05:20:00Z", evolution: { store: dir, namespace: "main" }, dataDir });
  assert.equal((await again.service.view()).plan.corrections.length, 2);
});

test("a switch or a return to the plan is the market's: the owner's request is refused and nothing is written", async () => {
  const { dir } = await ledger();
  const { service, dataDir } = make({ evolution: { store: dir, namespace: "main" } });
  await assert.rejects(service.correct(op({ action: "switch", to: "RETREAT" })), refused("INVALID_CORRECTION", /模式由市场判定，这里只能放弃计划/));
  await assert.rejects(service.correct(op({ action: "restore" })), refused("INVALID_CORRECTION", /只能放弃计划/));
  assert.equal(existsSync(dataDir), false);
  await service.correct(op({ action: "abandon" }));
  await assert.rejects(service.correct(op({ action: "abandon" })), refused("CORRECTION_REFUSED", /已经放弃/));
});

test("the same abandon sent twice is recorded once", async () => {
  const { dir } = await ledger();
  const { service, dataDir } = make({ evolution: { store: dir, namespace: "main" } });
  const input = op({ action: "abandon" });
  const first = await service.correct(input);
  const again = await service.correct({ ...input });
  assert.deepEqual([again.duplicate, again.correction.id], [true, first.correction.id]);
  assert.equal(again.view.plan.abandoned, true);
  assert.equal(readFileSync(join(dataDir, "corrections.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("two corrections sent together are applied one after the other", async () => {
  const { dir } = await ledger();
  const { service } = make({ evolution: { store: dir, namespace: "main" } });
  const results = await Promise.allSettled([service.correct(op({ action: "abandon" })), service.correct(op({ action: "abandon" }))]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected"]);
  assert.equal((await service.view()).plan.corrections.length, 1);
});

test("a correction that is not one is refused before anything is read or written", async () => {
  const { dir } = await ledger();
  const { service, dataDir } = make({ evolution: { store: dir, namespace: "main" } });
  for (const input of [
    null, [], { action: "switch", to: "REPAIR" }, { opId: "not-a-uuid", action: "abandon" }, op({ action: "sell-everything" }),
    op({ action: "switch" }), op({ action: "switch", to: "BULL" }), op({ action: "abandon", to: "RETREAT" }), op({ action: "restore", extra: 1 }),
  ]) await assert.rejects(service.correct(input), refused("INVALID_CORRECTION"), JSON.stringify(input));
  assert.equal(existsSync(dataDir), false);
});

test("yesterday's corrections are yesterday's: a new day starts from its own plan", async () => {
  const { dir, builder } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service, setTime } = made;
  await marketTo(made, "退潮");
  builder.day("2026-12-07", "2026-12-08", { state: "EXPANSION", table: TABLE });
  setTime("2026-12-08T02:00:00Z");
  const { plan } = await service.view();
  assert.deepEqual([plan.date, plan.base, plan.current, plan.status, plan.corrections], ["2026-12-08", "EXPANSION", "EXPANSION", "on-plan", []]);
});

test("a line of the corrections file that cannot be read is counted, the rest still apply", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service, dataDir } = made;
  await marketTo(made, "退潮");
  writeFileSync(join(dataDir, "corrections.jsonl"), `${readFileSync(join(dataDir, "corrections.jsonl"), "utf8")}{"half a li\n`);
  const { plan } = await service.view();
  assert.deepEqual([plan.current, plan.damaged], ["RETREAT", 1]);
});

test("the drill is a made-up ledger with its own corrections, kept nowhere", async () => {
  const drills = [];
  const { service, dataDir } = make({ at: POST, evolution: null, drillRoot: () => { drills.push(join(fresh(), "drill")); return drills.at(-1); } });
  const on = await service.setDrill(true);
  assert.deepEqual([on.source, on.problem], ["drill", null]);
  assert.deepEqual([on.plan.date, on.plan.base, on.plan.status, on.plan.canCorrect, on.plan.whyNot], ["2026-12-07", "REPAIR", "on-plan", true, null]);
  assert.deepEqual(on.plan.modes.map((mode) => mode.budget), [0, 0.25, 0.53, 0, 0, 0.49, 0]);
  assert.equal(on.plan.signals.length, 4);
  assert.equal(on.plan.changes[0].head, "撤回一个改动。");
  // Giving up works at any hour here, and stays in memory; the market switches it only in the session.
  assert.deepEqual(await service.judge(keyLook({ clock: "16:00", keyTime: "15:00" })), { switched: false, to: null });
  const corrected = await service.correct(op({ action: "abandon" }));
  assert.deepEqual([corrected.view.source, corrected.view.plan.current, corrected.view.plan.status], ["drill", null, "abandoned"]);
  assert.equal(existsSync(dataDir), false);
  assert.equal(existsSync(drills[0]), true);

  const off = await service.setDrill(false);
  assert.deepEqual([off.source, off.plan, off.problem.code], ["none", null, "NO_STORE"]);
  assert.equal(existsSync(drills[0]), false, "the drill's files go with it");
  // Switched on again it starts clean.
  assert.deepEqual((await service.setDrill(true)).plan.corrections, []);
  assert.equal(drills.length, 2);
});

test("a ledger that has only its first day says one run is still needed", async () => {
  const dir = join(fresh(), "store");
  (await createLedgerBuilder({ dir })).genesis("2026-12-04");
  const view = await make({ evolution: { store: dir, namespace: "main" } }).service.view();
  assert.deepEqual([view.source, view.plan, view.ledgerDay, view.problem.code], ["ledger", null, "2026-12-04", "BEHIND"]);
  assert.match(view.problem.message, /刚建立.*12-04.*daily/);
});

test("a drill that cannot be written is refused with the reason, and the drill stays off", async () => {
  const drills = [];
  const failing = async () => { throw Object.assign(new Error("引擎代码读不进来。先在仓库根目录运行 npm ci。"), { code: "ENGINE_UNAVAILABLE" }); };
  const { service } = make({ evolution: null, writeDrillImpl: failing, drillRoot: () => { drills.push(join(fresh(), "drill")); mkdirSync(drills.at(-1)); return drills.at(-1); } });
  await assert.rejects(service.setDrill(true), (error) => error.code === "DRILL_UNAVAILABLE" && error.httpStatus === 503 && /演练没能生成.*npm ci/.test(error.message));
  assert.equal(existsSync(drills[0]), false, "nothing of the failed drill is left");
  assert.equal((await service.view()).source, "none");
  await assert.rejects(service.setDrill("yes"), RangeError);
});

test("closing the service takes a running drill's files with it", async () => {
  const drills = [];
  const { service } = make({ evolution: null, drillRoot: () => { drills.push(join(fresh(), "drill")); return drills.at(-1); } });
  await service.setDrill(true);
  assert.equal(existsSync(drills[0]), true);
  service.close();
  assert.equal(existsSync(drills[0]), false);
  assert.equal((await service.view()).source, "none");
  service.close(); // nothing left to close
});

test("on a day off the drill plans for the next trading day, and follows the calendar when the day changes", async () => {
  const { service, setTime } = make({ at: "2026-12-05T03:00:00Z", evolution: null });
  assert.equal((await service.setDrill(true)).plan.date, "2026-12-07");
  await service.correct(op({ action: "abandon" }));
  setTime("2026-12-08T02:00:00Z");
  const { plan, source } = await service.view();
  assert.deepEqual([source, plan.date, plan.corrections], ["drill", "2026-12-08", []]);
});

test("the drill leaves the owner's ledger and corrections alone, and they are back when it ends", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service, dataDir } = made;
  await marketTo(made, "退潮");
  const kept = readFileSync(join(dataDir, "corrections.jsonl"), "utf8");
  await service.setDrill(true);
  await service.correct(op({ action: "abandon" }));
  assert.equal(readFileSync(join(dataDir, "corrections.jsonl"), "utf8"), kept);
  const back = await service.setDrill(false);
  assert.deepEqual([back.source, back.plan.current, back.plan.corrections.length], ["ledger", "RETREAT", 1]);
});

test("the signals' prices come from one request for the codes the source can quote", async () => {
  const { dir } = await ledger();
  const quotes = market();
  const { service } = make({ evolution: { store: dir, namespace: "main" }, market: quotes });
  const result = await service.signals();
  assert.deepEqual(quotes.asked, [["sh600010", "sz002230"]]);
  assert.deepEqual([result.date, result.quoteState], ["2026-12-07", "fresh"]);
  assert.deepEqual(result.signals.map((signal) => [signal.code, signal.name, signal.last, signal.changePercent, signal.low]), [
    ["sh600010", "名10", 12.05, 0.4, 11.9], ["sz002230", "名30", 12.05, 0.4, 11.9], ["bj830001", "bj830001", null, null, null],
  ]);
});

test("signals without a price source still list, and a drill quotes its own", async () => {
  const { dir } = await ledger();
  const down = { quotes: async () => { throw new Error("offline"); } };
  const real = make({ evolution: { store: dir, namespace: "main" }, market: down });
  const result = await real.service.signals();
  assert.equal(result.quoteState, "unavailable");
  assert.deepEqual(result.signals.map((signal) => [signal.code, signal.last]), [["sh600010", null], ["sz002230", null], ["bj830001", null]]);

  const never = { quotes: async () => { throw new Error("the drill must not ask the quote source"); } };
  const drill = make({ evolution: null, market: never });
  await drill.service.setDrill(true);
  const made = await drill.service.signals();
  assert.equal(made.quoteState, "drill");
  assert.deepEqual(made.signals.map((signal) => [signal.code, signal.name, signal.last, signal.low]), [
    ["sh609901", "演练甲", 12.05, 11.9], ["sh609902", "演练乙", 9.05, 8.95], ["sh609904", "演练丁", 5.31, 5.25], ["sh609903", "演练丙", 21.52, 21.5],
  ]);
  assert.deepEqual((await make({ evolution: null }).service.signals()).signals, []);
});

test("for the market board: the codes to quote with the rest, and each signal's line under the row in force", async () => {
  const { dir } = await ledger();
  const { service } = make({ evolution: { store: dir, namespace: "main" } });
  const quoteOf = (symbol) => (symbol === "sh600010" ? { symbol, name: "包钢股份", last: 12.05, changePercent: 0.4, low: 11.9, quality: "current", qualityLabel: "实时" } : undefined);
  let board = await service.boardSignals();
  assert.deepEqual(board.symbols, ["sh600010", "sz002230"]);
  assert.deepEqual(board.rows(quoteOf), [
    { symbol: "sh600010", name: "包钢股份", kind: "signal", last: 12.05, changePercent: 0.4, quality: "current", qualityLabel: "实时", drill: false, playbook: "核心分歧后的日线修复", condition: "不高于 12.60", note: "价格合适，低于上限 4.4%" },
    { symbol: "sz002230", name: "sz002230", kind: "signal", last: null, changePercent: null, quality: null, qualityLabel: null, drill: false, playbook: "连板股首阴次日反包", condition: "不高于 8.82", note: "观察中，系统不给预算" },
    { symbol: "bj830001", name: "bj830001", kind: "signal", last: null, changePercent: null, quality: null, qualityLabel: null, drill: false, playbook: "老龙回撤到 20 日线的平台低吸", condition: "挂 21.36", note: "还没有报价" },
  ]);
  // A switch changes the lines, not the list.
  await marketTo({ service, setTime: () => {} }, "发酵");
  board = await service.boardSignals();
  assert.deepEqual(board.rows(quoteOf).map((row) => row.note), ["价格合适，低于上限 4.4%", "观察中，系统不给预算", "这个模式不做"]);
  await service.correct(op({ action: "abandon" }));
  assert.deepEqual((await service.boardSignals()).rows(quoteOf).map((row) => row.note), ["已放弃", "观察中，系统不给预算", "已放弃"]);
});

test("a drill's signals reach the board with the drill's prices and nothing to quote; no plan, no signals", async () => {
  const { service } = make({ evolution: null });
  assert.deepEqual((await service.boardSignals()).symbols, []);
  assert.deepEqual((await service.boardSignals()).rows(() => undefined), []);
  await service.setDrill(true);
  const board = await service.boardSignals();
  assert.deepEqual(board.symbols, []);
  assert.ok(board.rows(() => undefined).every((row) => row.drill === true), "each row says it is a drill's");
  assert.deepEqual(board.rows(() => undefined).map((row) => [row.name, row.last, row.playbook, row.condition, row.note]), [
    ["演练甲", 12.05, "核心分歧后的日线修复", "不高于 12.60", "价格合适，低于上限 4.4%"],
    ["演练乙", 9.05, "连板股首阴次日反包", "不高于 8.82", "高出上限 2.6%，照现价买不到"],
    ["演练丁", 5.31, "人气股上影线次日反包", "不高于 5.47", "这个模式不做"],
    ["演练丙", 21.52, "老龙回撤到 20 日线的平台低吸", "挂 21.36", "离挂单价还差 0.7%"],
  ]);
});

test("a drill never raises the drift alert: the index is real, the drill's plan is not", async () => {
  const { service } = make({ evolution: null });
  await service.setDrill(true);
  assert.equal((await service.view()).plan.status, "on-plan");
  assert.equal(await service.driftAlert(-5), null);
});

test("a drill that cannot be made again on a new day ends quietly: the next read is the owner's own state", async () => {
  let fail = false;
  const { writeDrill } = await import("../evolution-drill.mjs");
  const { service, setTime } = make({ evolution: null, writeDrillImpl: (options) => { if (fail) throw new Error("disk full"); return writeDrill(options); } });
  assert.equal((await service.setDrill(true)).source, "drill");
  fail = true;
  setTime("2026-12-08T02:00:00Z");
  const view = await service.view();
  assert.deepEqual([view.source, view.problem.code], ["none", "NO_STORE"]);
  assert.deepEqual((await service.signals()).signals, []);
});

test("two requests to start the drill make one drill", async () => {
  const drills = [];
  const { writeDrill } = await import("../evolution-drill.mjs");
  const slow = async (options) => { await new Promise((resolve) => setTimeout(resolve, 20)); return writeDrill(options); };
  const { service } = make({ evolution: null, writeDrillImpl: slow, drillRoot: () => { drills.push(join(fresh(), "drill")); return drills.at(-1); } });
  const [a, b] = await Promise.all([service.setDrill(true), service.setDrill(true)]);
  assert.deepEqual([a.source, b.source, drills.length], ["drill", "drill", 1]);
  await service.setDrill(false);
  assert.equal(existsSync(drills[0]), false);
});

test("the drift alert: only in the session, only while not given up, only past the line", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service, dataDir, setTime } = made;
  assert.deepEqual(await service.driftAlert(-1.8), { changePercent: -1.8, threshold: -1.5, mode: "REPAIR", modeName: "修复", byMarket: false });
  assert.notEqual(await service.driftAlert(-1.5), null, "the line itself counts");
  assert.equal(await service.driftAlert(-1.49), null);
  assert.equal(await service.driftAlert(null), null);
  // The line is a setting of the workbench.
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ driftAlertPercent: -3 }));
  assert.equal(await service.driftAlert(-1.8), null);
  assert.equal((await service.driftAlert(-3.2)).threshold, -3);
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ driftAlertPercent: "soon" }));
  assert.equal((await service.driftAlert(-1.8)).threshold, -1.5, "a setting that is no number is the default");
  // After the market switched it still asks, naming the mode in force; once given up it does not.
  await marketTo(made, "退潮");
  assert.deepEqual(await service.driftAlert(-4), { changePercent: -4, threshold: -1.5, mode: "RETREAT", modeName: "退潮", byMarket: true });
  await service.correct(op({ action: "abandon" }));
  assert.equal(await service.driftAlert(-4), null);
  setTime(POST);
  assert.equal(await service.driftAlert(-4), null);
});

test("the ledger the evolution tab reads is the mode tab's: the owner's, or the drill's while one is on, with its corrections", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  const { service } = made;
  await marketTo(made, "退潮");
  const real = await service.ledgerSource();
  assert.deepEqual([real.kind, real.store, real.namespace, real.today, real.phase], ["ledger", dir, "main", "2026-12-07", "mid"]);
  assert.deepEqual(real.corrections.map((item) => [item.date, item.to]), [["2026-12-07", "RETREAT"]]);
  assert.equal(real.touchesFor("2026-12-07").size, 0);
  await service.setDrill(true);
  const drilled = await service.ledgerSource();
  assert.equal(drilled.kind, "drill");
  assert.notEqual(drilled.store, dir);
  assert.ok(drilled.corrections.every((item) => item.date < "2026-12-07"), "the drill's own past corrections, none of the owner's");
  assert.ok(drilled.corrections.length > 0);
  const none = await make({ evolution: null }).service.ledgerSource();
  assert.deepEqual([none.kind, none.store], ["none", null]);
});

// ---- the market's mode ----

test("a complete key look that judges another mode switches the plan at once, recorded as the market's with the look's id", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" }, at: bj("10:00").toISOString() });
  const look = keyLook({ clock: "10:00", stage: "退潮" });
  assert.deepEqual(await made.service.judge(look), { switched: true, to: "RETREAT" });
  const { plan, market } = await made.service.view();
  assert.deepEqual([plan.current, plan.status, market.stage, market.since], ["RETREAT", "market", "退潮", look.at]);
  const line = JSON.parse(readFileSync(join(made.dataDir, "corrections.jsonl"), "utf8").trim());
  assert.deepEqual([line.lookId, line.by, line.stage, line.from, line.to, line.at], [look.id, "market", "退潮", "REPAIR", "RETREAT", look.at]);
  // The mode in force judged again changes nothing.
  assert.deepEqual(await made.service.judge(keyLook({ clock: "11:30", keyTime: "11:30", stage: "退潮" })), { switched: false, to: null });
});

test("a manual, an incomplete, an auction or another day's look switches nothing", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" }, at: bj("10:30").toISOString() });
  for (const look of [keyLook({ trigger: "manual" }), keyLook({ complete: false }), keyLook({ kind: "auction", keyTime: "09:25" }), keyLook({ day: "2026-12-04" })])
    assert.deepEqual(await made.service.judge(look), { switched: false, to: null });
  assert.equal(existsSync(join(made.dataDir, "corrections.jsonl")), false);
});

test("the 11:30 look switches in the lunch break; after the close and once given up nothing switches", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" }, at: bj("11:30").toISOString() });
  assert.deepEqual(await made.service.judge(keyLook({ clock: "11:30", keyTime: "11:30" })), { switched: true, to: "RETREAT" });
  made.setTime(bj("13:20").toISOString());
  await made.service.correct(op({ action: "abandon" }));
  made.setTime(bj("14:30").toISOString());
  assert.equal((await made.service.judge(keyLook({ clock: "14:30", keyTime: "14:30", stage: "修复" }))).switched, false, "given up");
  const late = make({ evolution: { store: dir, namespace: "main" }, at: bj("15:05").toISOString() });
  assert.equal((await late.service.judge(keyLook({ clock: "15:05", keyTime: "15:00" }))).switched, false, "after the close");
});

test("分歧 uses the engine's UNKNOWN row", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" } });
  await marketTo(made, "分歧");
  const { plan, market } = await made.service.view();
  assert.deepEqual([plan.current, market.stage], ["UNKNOWN", "分歧"]);
});

test("without a plan the market's mode is read from the day's looks, survives a new service, and carries into the next day", async () => {
  const made = make({ evolution: null, at: bj("14:40").toISOString() });
  assert.equal((await made.service.view()).market, null);
  assert.deepEqual(await made.service.judge(keyLook({ clock: "14:30", keyTime: "14:30" })), { switched: false, to: null }, "nothing to switch without a plan");
  const look = keyLook({ clock: "14:30", keyTime: "14:30" });
  appendLook(createStore({ dir: made.dataDir }), look);
  const want = { mode: "RETREAT", stage: "退潮", because: "亏钱效应，高标回落。", since: look.at, date: "2026-12-07", keyTime: "14:30", carried: false };
  assert.deepEqual((await made.service.view()).market, want);
  const again = make({ evolution: null, dataDir: made.dataDir, at: bj("14:50").toISOString() });
  assert.deepEqual((await again.service.view()).market, want);
  again.setTime(bj("09:00", "2026-12-08").toISOString());
  assert.deepEqual((await again.service.view()).market, { ...want, carried: true });
  assert.equal(existsSync(join(made.dataDir, "corrections.jsonl")), false);
});

test("corrections the owner made before 2026-12-08 still read as the owner's", async () => {
  const { dir } = await ledger();
  const dataDir = join(fresh(), "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "corrections.jsonl"), `${JSON.stringify({ id: randomUUID(), opId: randomUUID(), at: "2026-12-07T02:30:00.000Z", date: "2026-12-07", action: "switch", from: "REPAIR", to: "EXPANSION", base: "REPAIR", frozenOn: "2026-12-04" })}\n`);
  const { service } = make({ evolution: { store: dir, namespace: "main" }, dataDir });
  const { plan, market } = await service.view();
  assert.deepEqual([plan.current, plan.status, plan.corrections[0].by, market], ["EXPANSION", "corrected", "owner", null]);
});

test("modeNow: the plan's mode in force on its day, none once given up; without a plan the looks' mode", async () => {
  const { dir } = await ledger();
  const made = make({ evolution: { store: dir, namespace: "main" }, at: bj("10:30").toISOString() });
  assert.equal(await made.service.modeNow("2026-12-07"), "REPAIR");
  await made.service.judge(keyLook({ clock: "10:00", stage: "退潮" }));
  assert.equal(await made.service.modeNow("2026-12-07"), "RETREAT");
  await made.service.correct(op({ action: "abandon" }));
  assert.equal(await made.service.modeNow("2026-12-07"), null);
  const bare = make({ evolution: null, at: bj("14:40").toISOString() });
  assert.equal(await bare.service.modeNow("2026-12-07"), null);
  appendLook(createStore({ dir: bare.dataDir }), keyLook({ clock: "14:30", keyTime: "14:30" }));
  assert.equal(await bare.service.modeNow("2026-12-07"), "RETREAT");
});

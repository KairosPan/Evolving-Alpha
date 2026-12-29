import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { COUNT_FILE, RUNS_FILE, createLineModel, createNamer, lineMembersOf, namerNewsOf, namerWordsOf, parseLinesModelSwitch, recentLimitUps } from "../line-model.mjs";
import { foldLedger, planDecision } from "../line-ledger.mjs";
import { createModelLane } from "../model-lane.mjs";
import { nextPlanTime } from "../plan-times.mjs";

// 2026-12-14 11:00 Beijing.
const NOW = "2026-12-14T03:00:00.000Z";
const CONFIG = { configured: true, runtime: { model: "gpt-6.3-astra" } };
const evidence = { v: 1, date: "2026-12-14", at: NOW, candidates: [], lines: [], news: [], rules: [] };
const OUTPUT = { candidates: [], merges: [], renames: [] };
const failure = (code) => Object.assign(new Error(code), { code });

async function setup(t, { runLines, runAnswer, configure = async () => CONFIG, enabled = true, clock, lane, planAhead, timers } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "line-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ dir: join(dir, "data") });
  const directory = join(dir, "runs");
  const calls = [];
  const answerCalls = [];
  const logs = [];
  let n = 0;
  const time = clock ?? { now: new Date(NOW) };
  const model = createLineModel({
    store, directory, enabled, configure,
    runLines: async (input) => { calls.push(input); return runLines ? runLines(input, calls.length) : { output: OUTPUT }; },
    runAnswer: async (input) => { answerCalls.push(input); return runAnswer ? runAnswer(input, answerCalls.length) : { output: OUTPUT }; },
    now: () => time.now,
    newId: () => `run-${++n}`,
    log: (line) => logs.push(line),
    ...(lane ? { lane } : {}),
    ...(planAhead ? { planAhead } : {}),
    ...(timers ? { timers } : {}),
  });
  return { model, calls, answerCalls, store, directory, time, logs };
}

test("eight runs a day, three of them during the session", async (t) => {
  const { model, calls, store } = await setup(t);
  for (let i = 0; i < 3; i += 1) assert.equal((await model.request({ kind: "intraday", evidence })).status, "done");
  const fourth = await model.request({ kind: "intraday", evidence });
  assert.equal(fourth.status, "skipped");
  assert.equal(fourth.reason, "今天盘中起名已经 3 轮。");
  assert.deepEqual(model.status().last, { at: NOW, kind: "intraday", status: "skipped", reason: "今天盘中起名已经 3 轮。" });
  const close = [];
  for (let i = 0; i < 6; i += 1) close.push(await model.request({ kind: "close", evidence }));
  assert.deepEqual(close.map((a) => a.status), ["done", "done", "done", "done", "done", "skipped"]);
  assert.equal(close[5].reason, "今天模型已经跑满 8 轮。");
  assert.equal(calls.length, 8);
  assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 8, intraday: 3, answers: 0, taught: 0 });
  assert.deepEqual(model.status(), { enabled: true, date: "2026-12-14", runs: 8, max: 8, answers: 0, maxAnswers: 12, last: { at: NOW, kind: "close", status: "skipped", reason: "今天模型已经跑满 8 轮。" } });
});

test("a failed run is tried once more, and both tries count", async (t) => {
  const { model, calls, directory } = await setup(t, { runLines: (input, n) => { if (n === 1) throw failure("HARNESS_FAILED"); return { output: OUTPUT }; } });
  const answer = await model.request({ kind: "close", evidence });
  assert.deepEqual(answer, { status: "done", run: "run-2", output: OUTPUT });
  assert.equal(model.status().runs, 2);
  // Each try has its own run directory under the model's directory; no login information is passed.
  assert.deepEqual(calls.map((c) => c.runDirectory), [join(directory, "run-1"), join(directory, "run-2")]);
  assert.equal(calls[0].evidence, evidence);
  assert.deepEqual(Object.keys(calls[0]).sort(), ["evidence", "model", "runDirectory"]);
  assert.equal(calls[0].model, "gpt-6.3-astra");
});

test("two failures answer failed with words for people", async (t) => {
  {
    const { model, calls } = await setup(t, { runLines: () => { throw failure("HARNESS_TIMEOUT"); } });
    const answer = await model.request({ kind: "close", evidence });
    assert.deepEqual(answer, { status: "failed", run: "run-2", reason: "分析超过时间预算，已停止本轮运行。" });
    assert.equal(calls.length, 2);
    assert.equal(model.status().runs, 2);
    assert.equal(model.status().last.status, "failed");
  }
  const { model } = await setup(t, { runLines: () => { throw new Error("odd"); } });
  assert.deepEqual(await model.request({ kind: "close", evidence }), { status: "failed", run: "run-2", reason: "模型这一轮没跑成。" });
});

test("no second try when the day's runs are used up", async (t) => {
  const { model, calls, store } = await setup(t, { runLines: () => { throw failure("HARNESS_FAILED"); } });
  store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 7, intraday: 0 });
  const answer = await model.request({ kind: "close", evidence });
  assert.deepEqual(answer, { status: "failed", run: "run-1", reason: "Codex CLI 执行失败，请检查项目登录状态、网络和模型可用性。" });
  assert.equal(calls.length, 1);
  assert.equal(model.status().runs, 8);
});

// ---- each run on record, for the page to say how the day went ----

test("every run the model makes is a line in the runs file, a retry too, under the day its evidence is about", async (t) => {
  const { model, store } = await setup(t, { runLines: (input, n) => { if (n === 1) throw failure("HARNESS_BUDGET_EXCEEDED"); return { output: OUTPUT }; } });
  await model.request({ kind: "close", evidence: { ...evidence, date: "2026-12-11" } });
  assert.deepEqual(store.readLines(RUNS_FILE).records, [
    { v: 1, at: NOW, day: "2026-12-11", kind: "close", run: "run-1", ok: false, code: "HARNESS_BUDGET_EXCEEDED" },
    { v: 1, at: NOW, day: "2026-12-11", kind: "close", run: "run-2", ok: true, code: null },
  ]);
  // Evidence without a day of its own: the Beijing day the run was made.
  await model.request({ kind: "answer", evidence: { v: 1 } });
  assert.equal(store.readLines(RUNS_FILE).records.at(-1).day, "2026-12-14");
  // An error without a code of ours is the harness failing.
  const odd = await setup(t, { runAnswer: () => { throw new Error("odd"); } });
  await odd.model.request({ kind: "answer", evidence });
  assert.deepEqual(odd.store.readLines(RUNS_FILE).records.map((r) => r.code), ["HARNESS_FAILED", "HARNESS_FAILED"]);
});

test("a request that starts nothing leaves no line", async (t) => {
  const off = await setup(t, { enabled: false });
  await off.model.request({ kind: "close", evidence });
  assert.deepEqual(off.store.readLines(RUNS_FILE).records, []);
  const { model, store } = await setup(t);
  store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 8, intraday: 0, answers: 0 });
  await model.request({ kind: "close", evidence });
  assert.deepEqual(store.readLines(RUNS_FILE).records, []);
});

test("roundsOf says how many runs a day had and how many came through, with the reasons of the others in plain words", async (t) => {
  const reasons = ["HARNESS_BUDGET_EXCEEDED", "HARNESS_TIMEOUT", "HARNESS_BUDGET_EXCEEDED"];
  let n = 0;
  const { model, store } = await setup(t, {
    runLines: () => { n += 1; if (n <= 3) throw failure(reasons[n - 1]); return { output: OUTPUT }; },
  });
  await model.request({ kind: "intraday", evidence });  // two failed tries
  await model.request({ kind: "close", evidence });     // one failed, then one through
  await model.request({ kind: "answer", evidence });    // through
  assert.deepEqual(model.roundsOf("2026-12-14"), {
    day: "2026-12-14", today: true, tried: 5, ok: 2, failed: 3,
    naming: { tried: 4, ok: 1 }, answers: { tried: 1, ok: 1 },
    reasons: ["步数用完了", "超时了"], lastOk: true,
  });
  assert.deepEqual(model.roundsOf("2026-12-11"), {
    day: "2026-12-11", today: false, tried: 0, ok: 0, failed: 0, naming: { tried: 0, ok: 0 }, answers: { tried: 0, ok: 0 }, reasons: [], lastOk: null,
  });
  // A line the file cannot read is skipped; the rest still count. A fresh model reads the file.
  store.appendLine(RUNS_FILE, { v: 1, day: "2026-12-14", kind: "answer", ok: "maybe" });
  const again = createLineModel({ store, directory: join(tmpdir(), "unused"), now: () => new Date(NOW) });
  assert.equal(again.roundsOf("2026-12-14").tried, 5);
  assert.throws(() => model.roundsOf("2026-13-01"), TypeError);
});

test("the last run of the day decides lastOk; a code of no known kind is 运行出错", async (t) => {
  const { model } = await setup(t, { runAnswer: () => { throw failure("SOMETHING_NEW"); } });
  await model.request({ kind: "answer", evidence });
  const rounds = model.roundsOf("2026-12-14");
  assert.deepEqual([rounds.failed, rounds.lastOk, rounds.reasons], [2, false, ["运行出错"]]);
});

test("switched off or without a login nothing is started", async (t) => {
  {
    const { model, calls, store } = await setup(t, { enabled: false });
    assert.deepEqual(await model.request({ kind: "close", evidence }), { status: "skipped", reason: "模型关着。" });
    assert.equal(calls.length, 0);
    assert.equal(store.readJson(COUNT_FILE, null), null);
    assert.equal(model.status().enabled, false);
  }
  const { model, calls } = await setup(t, { configure: async () => ({ configured: false, code: "MISSING_CREDENTIAL", setupMessage: "x" }) });
  assert.deepEqual(await model.request({ kind: "intraday", evidence }), { status: "skipped", reason: "本项目的 Codex CLI 尚未登录。" });
  assert.equal(calls.length, 0);
  assert.equal(model.status().runs, 0);
});

test("a second request while one runs is skipped", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { model, calls } = await setup(t, { runLines: async () => { await gate; return { output: OUTPUT }; } });
  const first = model.request({ kind: "close", evidence });
  while (calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await model.request({ kind: "close", evidence }), { status: "skipped", reason: "上一轮还在跑。", busy: true });
  release();
  assert.equal((await first).status, "done");
  assert.equal(calls.length, 1);
  assert.equal((await model.request({ kind: "close", evidence })).status, "done");
});

test("a naming request while a plan round holds the lane is skipped as busy", async (t) => {
  const clock = { now: new Date(NOW) };
  const lane = createModelLane({ now: () => clock.now });
  const { model, calls, answerCalls } = await setup(t, { clock, lane });
  const release = lane.tryHold("plan-midday");
  const busy = { status: "skipped", reason: "上一轮还在跑。", busy: true };
  assert.deepEqual(await model.ready("intraday"), { ok: false, reason: "上一轮还在跑。", busy: true });
  assert.deepEqual(await model.request({ kind: "intraday", evidence }), busy);
  assert.equal(calls.length + answerCalls.length, 0);
  assert.equal(model.status().runs, 0, "a skipped request counts nothing");
  release();
  assert.equal((await model.request({ kind: "intraday", evidence })).status, "done");
  assert.equal(lane.busy(), false, "the lane is given back after the run");
});

test("naming at 09:21 Beijing is turned down for the auction round", async (t) => {
  // 2026-12-15 09:21 Beijing.
  const clock = { now: new Date("2026-12-15T01:21:00.000Z") };
  const { model, calls, answerCalls } = await setup(t, { clock });
  const kept = { status: "skipped", reason: "09:20–09:30 留给竞价后那一轮。", busy: true };
  const waits = "09:20–09:30 留给竞价后那一轮。";
  assert.deepEqual(await model.ready("intraday"), { ok: false, reason: "09:20–09:30 留给竞价后那一轮。", busy: true });
  assert.deepEqual(await model.request({ kind: "intraday", evidence }), kept);
  // An answer waits for it, as for any plan round.
  assert.deepEqual(await model.ready("answer"), { ok: false, wait: true, reason: waits });
  assert.deepEqual(await model.request({ kind: "answer", evidence }), { status: "waiting", reason: waits });
  assert.deepEqual(model.status().last, { at: "2026-12-15T01:21:00.000Z", kind: "answer", status: "waiting", reason: "09:20–09:30 留给竞价后那一轮。" });
  assert.equal(calls.length + answerCalls.length, 0);
  // From 09:30:00 it runs.
  clock.now = new Date("2026-12-15T01:30:00.000Z");
  assert.deepEqual(await model.ready("intraday"), { ok: true });
  assert.equal((await model.request({ kind: "intraday", evidence })).status, "done");
});

test("the count starts again on the next Beijing day", async (t) => {
  const clock = { now: new Date(NOW) };
  const { model, store } = await setup(t, { clock });
  for (let i = 0; i < 3; i += 1) await model.request({ kind: "intraday", evidence });
  assert.equal((await model.request({ kind: "intraday", evidence })).status, "skipped");
  // 2026-12-14 23:59 Beijing is still the same day.
  clock.now = new Date("2026-12-14T15:59:00.000Z");
  assert.equal((await model.request({ kind: "intraday", evidence })).status, "skipped");
  // 2026-12-15 00:00 Beijing.
  clock.now = new Date("2026-12-14T16:00:00.000Z");
  assert.equal(model.status().runs, 0);
  assert.equal((await model.request({ kind: "intraday", evidence })).status, "done");
  assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-15", runs: 1, intraday: 1, answers: 0, taught: 0 });
});

test("run directories older than 45 days are removed", async (t) => {
  const { model, directory } = await setup(t);
  const day = 86_400_000;
  const at = (days) => new Date(Date.parse(NOW) - days * day);
  for (const [name, age] of [["old", 46], ["recent", 44]]) {
    await mkdir(join(directory, name, "nested"), { recursive: true });
    await writeFile(join(directory, name, "output.json"), "{}");
    await utimes(join(directory, name), at(age), at(age));
  }
  await writeFile(join(directory, "note.txt"), "x");
  await utimes(join(directory, "note.txt"), at(90), at(90));
  // Removed at every request, even one that starts nothing.
  const off = createLineModel({ store: createStore({ dir: join(directory, "..", "data") }), directory, enabled: false, now: () => new Date(NOW) });
  assert.equal((await off.request({ kind: "close", evidence })).reason, "模型关着。");
  assert.deepEqual((await readdir(directory)).sort(), ["note.txt", "recent"]);
  assert.equal((await model.request({ kind: "close", evidence })).status, "done");
  assert.deepEqual((await readdir(directory)).sort(), ["note.txt", "recent"]);
});

test("parseLinesModelSwitch reads on, off and nothing", () => {
  assert.equal(parseLinesModelSwitch(undefined), true);
  assert.equal(parseLinesModelSwitch(""), true);
  assert.equal(parseLinesModelSwitch("on"), true);
  assert.equal(parseLinesModelSwitch("off"), false);
  for (const bad of ["ON", "yes", "0", " off"]) {
    assert.throws(() => parseLinesModelSwitch(bad), (e) => e instanceof RangeError && e.message === "LUNHUI_LINES_MODEL 只能写 on 或 off。");
  }
});

// --- The namer ---------------------------------------------------------------

const member = (symbol, name, streak) => ({ symbol, name, streak, reasons: [] });
const group = (tag, count, streak) => {
  const members = Array.from({ length: count }, (_, i) => member(`sz00000${i}`, `股${i}`, i === 0 ? streak : 1));
  return { key: `tag:${tag}`, lineId: null, name: tag, tag, candidate: true, limitUpCount: count, leader: members[0], members };
};
const STATE = foldLedger([]);

test("the namer asks with the strongest candidates first and lands the answer by model", async (t) => {
  const asked = [];
  const decided = [];
  const logs = [];
  const output = { candidates: [
    { id: "c1", decision: "new", name: "量子科技", catalyst: "量子催化", events: [], tags: ["量子"], why: "新题材", evidence: ["c1", "n1"] },
    { id: "c2", decision: "generic", events: [], tags: [], why: "太泛", evidence: [] },
    { id: "c3", decision: "generic", events: [], tags: [], why: "太泛", evidence: [] },
  ], merges: [], renames: [] };
  const model = { request: async (input) => { asked.push(input); return { status: "done", run: "run-9", output }; } };
  const lines = { decide: async (decisions, m) => { decided.push({ decisions, m }); return { applied: decisions.length - 1, refused: [{ decision: decisions[1], reason: "不收" }] }; } };
  const news = [{ time: "2026-12-14 09:00", source: "s", title: "量子消息", summary: "", url: "https://example.com/n" }];
  const namer = createNamer({
    model, lines: () => lines, newId: () => "abc123def456",
    news: async (date) => { assert.equal(date, "2026-12-14"); return news; },
    rules: async () => ["规矩一"],
    recent: (date, state) => { assert.equal(state, STATE); return new Map(); },
    log: (m) => logs.push(m),
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE,
    candidates: [group("国企改革", 3, 1), group("量子", 5, 2), group("回购", 3, 4)] });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, "close");
  assert.deepEqual(asked[0].evidence.candidates.map((c) => c.tag), ["量子", "回购", "国企改革"]);
  assert.deepEqual(asked[0].evidence.rules, ["规矩一"]);
  assert.equal(asked[0].evidence.news[0].id, "n1");
  assert.equal(decided.length, 1);
  assert.deepEqual(decided[0].m, { by: "model", run: "run-9", why: "收盘后起名", day: "2026-12-14" }, "filed under the day named");
  assert.equal(decided[0].decisions[0].kind, "line.create");
  assert.equal(decided[0].decisions[0].line.id, "abc123def456");
  assert.deepEqual(decided[0].decisions[0].line.links, [{ label: "量子消息", url: "https://example.com/n" }]);
  assert.ok(logs.some((m) => m.includes("不收")));
});

test("the namer shows each line with the stocks of its themes", async () => {
  const create = planDecision(STATE, { kind: "line.create", line: { id: "l1", name: "国产算力", catalyst: "", events: [], links: [], pending: false } },
    { id: "r1", at: NOW, by: "rule", run: null, why: "", evidence: [] });
  const state = foldLedger([create.record]);
  let evidence;
  const namer = createNamer({
    model: { request: async (input) => { evidence = input.evidence; return { status: "skipped", reason: "模型关着。" }; } },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
    members: (s) => { assert.equal(s, state); return new Map([["l1", ["浙大网新", "云鼎科技"]]]); },
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state, candidates: [group("量子", 5, 2)] });
  assert.deepEqual(evidence.lines.map((l) => l.stocks), [["浙大网新", "云鼎科技"]]);
});

test("the namer goes on without stocks when they cannot be read", async () => {
  const logs = [];
  let evidence;
  const namer = createNamer({
    model: { request: async (input) => { evidence = input.evidence; return { status: "skipped", reason: "模型关着。" }; } },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
    members: () => { throw new Error("list down"); },
    log: (m) => logs.push(m),
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 5, 2)] });
  assert.ok(evidence);
  assert.ok(logs.some((m) => m.includes("list down")));
});

test("the namer decides nothing when the model did not answer", async (t) => {
  const logs = [];
  let decided = 0;
  const namer = createNamer({
    model: { request: async () => ({ status: "skipped", reason: "模型关着。" }) },
    lines: () => ({ decide: async () => { decided += 1; return { applied: 0, refused: [] }; } }),
    news: async () => { throw new Error("down"); },
    log: (m) => logs.push(m),
  });
  await namer.name({ kind: "intraday", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 5, 2)] });
  assert.equal(decided, 0);
  assert.ok(logs.some((m) => m.includes("模型关着。")));
  assert.ok(logs.some((m) => m.includes("down")));
});

test("the namer says how its round went", async () => {
  const output = { candidates: [], merges: [], renames: [] };
  const lines = () => ({ decide: async () => ({ applied: 0, refused: [] }) });
  const name = (model) => createNamer({ model, lines }).name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 5, 2)] });
  assert.deepEqual(await createNamer({ model: {}, lines }).name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [] }), { status: "none" });
  assert.deepEqual(await name({ ready: async () => ({ ok: false, reason: "模型关着。" }) }), { status: "skipped", reason: "模型关着。" });
  assert.deepEqual(await name({ ready: async () => ({ ok: false, reason: "上一轮还在跑。", busy: true }) }), { status: "busy", reason: "上一轮还在跑。" });
  assert.deepEqual(await name({ request: async () => ({ status: "skipped", reason: "上一轮还在跑。", busy: true }) }), { status: "busy", reason: "上一轮还在跑。" });
  assert.deepEqual(await name({ request: async () => ({ status: "skipped", reason: "今天模型已经跑满 8 轮。" }) }), { status: "skipped", reason: "今天模型已经跑满 8 轮。" });
  assert.deepEqual(await name({ request: async () => ({ status: "failed", run: "r2", reason: "步数" }) }), { status: "failed", run: "r2", reason: "步数" });
  assert.deepEqual(await name({ request: async () => ({ status: "done", run: "r3", output }) }), { status: "done", run: "r3" });
});

test("the default new line id is twelve hex characters", async () => {
  let decided;
  const output = { candidates: [{ id: "c1", decision: "new", name: "量子科技", catalyst: "量子催化", events: [], tags: ["量子"], why: "新题材", evidence: ["c1"] }], merges: [], renames: [] };
  const namer = createNamer({
    model: { request: async () => ({ status: "done", run: "r", output }) },
    lines: () => ({ decide: async (d) => { decided = d; return { applied: 1, refused: [] }; } }),
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 5, 2)] });
  assert.match(decided[0].line.id, /^[0-9a-f]{12}$/);
});

test("recent limit-ups come from the closed days of the day book", () => {
  const state = foldLedger([
    { v: 1, id: "a", at: NOW, by: "owner", run: null, why: "", evidence: [], kind: "line.create", line: { id: "l1", name: "国产算力", catalyst: "c", events: [], links: [], pending: false } },
    { v: 1, id: "b", at: NOW, by: "owner", run: null, why: "", evidence: [], kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" },
  ]);
  const up = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`sz00000${i}`, { r: ["DeepSeek概念"] }]));
  const book = new Map([["2026-12-11", { up: up(3) }], ["2026-12-09", { up: up(1) }], ["2026-12-08", { up: up(2) }]]);
  const dayBook = { days: () => book, reasonsOf: (d) => (d === "2026-12-08" ? null : book.has(d) ? new Map() : null) };
  const recent = recentLimitUps({ dayBook, date: "2026-12-14", state });
  assert.deepEqual(recent.get("l1"), [{ date: "2026-12-11", limitUps: 3 }, { date: "2026-12-09", limitUps: 1 }]);
  assert.equal(recent.size, 1);
  assert.equal(recentLimitUps({ dayBook: null, date: "2026-12-14", state }).size, 0);
});

test("ready says whether a run could start, with request's reasons in request's order, and starts nothing", async (t) => {
  const off = (await setup(t, { enabled: false })).model;
  assert.deepEqual(await off.ready("close"), { ok: false, reason: "模型关着。" });
  assert.deepEqual(off.status().last, { at: NOW, kind: "close", status: "skipped", reason: "模型关着。" });
  const noLogin = (await setup(t, { configure: async () => ({ configured: false, code: "MISSING_CREDENTIAL" }) })).model;
  assert.deepEqual(await noLogin.ready("close"), { ok: false, reason: "本项目的 Codex CLI 尚未登录。" });
  const { model, calls, store } = await setup(t);
  assert.deepEqual(await model.ready("intraday"), { ok: true });
  assert.equal(model.status().last, null, "a yes leaves no answer behind");
  for (let i = 0; i < 3; i += 1) await model.request({ kind: "intraday", evidence });
  assert.deepEqual(await model.ready("intraday"), { ok: false, reason: "今天盘中起名已经 3 轮。" });
  assert.deepEqual(await model.ready("close"), { ok: true });
  assert.equal(calls.length, 3);
  assert.equal(store.readJson(COUNT_FILE).runs, 3, "ready counts nothing");
  // While a run is going, ready says busy before anything else.
  let release;
  const slow = await setup(t, { runLines: () => new Promise((res) => { release = () => res({ output: OUTPUT }); }) });
  const going = slow.model.request({ kind: "close", evidence });
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(await slow.model.ready("close"), { ok: false, reason: "上一轮还在跑。", busy: true });
  release();
  await going;
  await assert.rejects(() => model.ready("other"), TypeError);
});

test("the namer gathers nothing when the model is not ready", async () => {
  const logs = [];
  const read = { news: 0, rules: 0, request: 0 };
  const namer = createNamer({
    model: { ready: async () => ({ ok: false, reason: "模型关着。" }), request: async () => { read.request += 1; return { status: "skipped", reason: "x" }; } },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
    news: async () => { read.news += 1; return []; },
    rules: async () => { read.rules += 1; return []; },
    log: (m) => logs.push(m),
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 5, 2)] });
  assert.deepEqual(read, { news: 0, rules: 0, request: 0 });
  assert.deepEqual(logs, ["起名这轮没用上模型（收盘后）：模型关着。"]);
});

test("the namer hands the news reader the candidates and the state", async () => {
  let seen;
  const candidates = [group("量子", 5, 2)];
  const namer = createNamer({
    model: { ready: async () => ({ ok: true }), request: async () => ({ status: "skipped", reason: "x" }) },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
    news: async (date, context) => { seen = { date, ...context }; return []; },
  });
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates });
  assert.deepEqual([seen.date, seen.candidates, seen.state], ["2026-12-14", candidates, STATE]);
});

function linkedState() {
  const m = (id) => ({ id, at: NOW, by: "rule", run: null, why: "", evidence: [] });
  const records = [];
  const add = (decision, id) => { const p = planDecision(foldLedger(records), decision, m(id)); assert.ok(p.record, JSON.stringify(p)); records.push(p.record); };
  add({ kind: "line.create", line: { id: "l1", name: "国产算力", catalyst: "", events: [], links: [], pending: false } }, "r1");
  add({ kind: "line.create", line: { id: "l2", name: "算力租赁", catalyst: "", events: [], links: [], pending: false } }, "r2");
  add({ kind: "theme.link", themeId: "a", themeName: "国产算力", lineId: "l1", owner: "owner" }, "r3");
  add({ kind: "theme.link", themeId: "b", themeName: "算力租赁", lineId: "l2", owner: "owner" }, "r4");
  add({ kind: "tag.bind", tag: "华为昇腾", lineId: "l1" }, "r5");
  add({ kind: "line.merge", from: "l2", into: "l1" }, "r6");
  return foldLedger(records);
}
const THEMES = [
  { id: "a", name: "国产算力", cores: [{ symbol: "sz000001", name: "常山北明" }], followers: [{ symbol: "sz000002", name: " 浙大网新 " }] },
  { id: "b", name: "算力租赁", cores: [{ symbol: "sz000003", name: "浙大网新" }, { symbol: "sz000004", name: "杭钢股份" }], followers: [] },
  { id: "c", name: "无线", cores: [{ symbol: "sz000005", name: "某股" }], followers: [] },
];

test("a line's stocks are the names on its themes, merges followed, each once", () => {
  assert.deepEqual([...lineMembersOf(THEMES, linkedState())], [["l1", ["常山北明", "浙大网新", "杭钢股份"]]]);
});

test("the namer's words: theme names, live line names, tags and candidate tags of two characters or more", () => {
  const words = namerWordsOf(THEMES, linkedState(), [{ tag: "DeepSeek概念" }, { tag: "A" }, null]);
  assert.deepEqual(words.sort(), ["DeepSeek概念", "华为昇腾", "国产算力", "无线", "算力租赁"].sort());
});

test("the namer's news: KOL posts, and flashes that mention a word; only the fields handed on", () => {
  const items = [
    { kind: "kol", time: "t1", source: "s", title: "帖子", summary: "", url: null, author: "x" },
    { kind: "flash", time: "t2", source: "s", title: "国产算力迎来利好", summary: "", url: "https://e.cn", about: ["sz000001"] },
    { kind: "flash", time: "t3", source: "s", title: "某银行公告", summary: "", url: null },
    { kind: "announcement", time: "t4", source: "s", title: "国产算力公告", summary: "", url: null },
    null,
  ];
  assert.deepEqual(namerNewsOf(items, ["国产算力"]), [
    { kind: "kol", time: "t1", source: "s", title: "帖子", summary: "", url: null },
    { kind: "flash", time: "t2", source: "s", title: "国产算力迎来利好", summary: "", url: "https://e.cn" },
  ]);
});

test("a count file that cannot be read, or is badly shaped, counts as a full day, said once", async (t) => {
  for (const bad of ["{ not json", JSON.stringify({ v: 1, date: "2026-12-14", runs: "2", intraday: 0 }), JSON.stringify({ v: 2 }), JSON.stringify([1])]) {
    const logged = [];
    const dir = await mkdtemp(join(tmpdir(), "line-model-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = createStore({ dir });
    await writeFile(join(dir, COUNT_FILE), bad);
    const calls = [];
    const model = createLineModel({
      store, directory: join(dir, "runs"), configure: async () => CONFIG,
      runLines: async (input) => { calls.push(input); return { output: OUTPUT }; },
      now: () => new Date(NOW), log: (line) => logged.push(line),
    });
    const answer = await model.request({ kind: "close", evidence });
    assert.equal(answer.status, "skipped", bad);
    assert.equal(answer.reason, "今天模型已经跑满 8 轮。");
    assert.equal(calls.length, 0);
    assert.equal(model.status().runs, 8);
    assert.equal(logged.filter((line) => line.startsWith("模型的轮数记录读不懂，今天先按跑满算")).length, 1, bad);
    assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 8, intraday: 3, answers: 12, taught: 4 }, "written as a full day, which a new day resets");
  }
});

const countOf = (store) => store.readJson(COUNT_FILE);

test("an old count file without answers counts zero answers", async (t) => {
  const { model, store, answerCalls } = await setup(t);
  store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 3, intraday: 1 });
  assert.equal(model.status().answers, 0);
  assert.equal(model.status().runs, 3);
  assert.deepEqual(await model.ready("answer"), { ok: true });
  assert.equal((await model.request({ kind: "answer", evidence })).status, "done");
  assert.equal(answerCalls.length, 1);
  assert.deepEqual(countOf(store), { v: 1, date: "2026-12-14", runs: 3, intraday: 1, answers: 1, taught: 0 });
});

test("answers have their own cap of twelve and do not use the naming runs", async (t) => {
  const { model, calls, answerCalls, store } = await setup(t);
  for (let i = 0; i < 8; i += 1) assert.equal((await model.request({ kind: "close", evidence })).status, "done");
  assert.equal((await model.request({ kind: "close", evidence })).status, "skipped");
  assert.deepEqual(await model.ready("answer"), { ok: true });
  for (let i = 0; i < 12; i += 1) assert.equal((await model.request({ kind: "answer", evidence })).status, "done");
  const over = await model.request({ kind: "answer", evidence });
  assert.deepEqual(over, { status: "skipped", reason: "今天答案已经跑满 12 次。" });
  assert.equal((await model.ready("answer")).ok, false);
  assert.equal(calls.length, 8);
  assert.equal(answerCalls.length, 12);
  assert.deepEqual(countOf(store), { v: 1, date: "2026-12-14", runs: 8, intraday: 0, answers: 12, taught: 0 });
  assert.equal(model.status().maxAnswers, 12);
  // Naming is not touched by the answers either.
  const fresh = await setup(t);
  for (let i = 0; i < 12; i += 1) await fresh.model.request({ kind: "answer", evidence });
  assert.equal((await fresh.model.request({ kind: "close", evidence })).status, "done");
});

test("the switch turns answers off too", async (t) => {
  const { model, answerCalls, store } = await setup(t, { enabled: false });
  assert.deepEqual(await model.ready("answer"), { ok: false, reason: "模型关着。" });
  assert.deepEqual(await model.request({ kind: "answer", evidence }), { status: "skipped", reason: "模型关着。" });
  assert.equal(answerCalls.length, 0);
  assert.equal(store.readJson(COUNT_FILE, null), null);
});

test("a damaged count file stops answers as well", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "line-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const bad of [JSON.stringify({ v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: "2" }), JSON.stringify({ v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: -1 }), "{ nope"]) {
    const store = createStore({ dir });
    await writeFile(join(dir, COUNT_FILE), bad);
    const answerCalls = [];
    const model = createLineModel({
      store, directory: join(dir, "runs"), configure: async () => CONFIG,
      runAnswer: async (input) => { answerCalls.push(input); return { output: OUTPUT }; },
      now: () => new Date(NOW),
    });
    const answer = await model.request({ kind: "answer", evidence });
    assert.equal(answer.status, "skipped", bad);
    assert.equal(answer.reason, "今天答案已经跑满 12 次。");
    assert.equal(answerCalls.length, 0);
    assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 8, intraday: 3, answers: 12, taught: 4 });
  }
});

test("kind answer runs runAnswer, not runLines, and its retry counts as answers", async (t) => {
  const { model, calls, answerCalls, store } = await setup(t, { runAnswer: (input, n) => { if (n === 1) throw failure("HARNESS_FAILED"); return { output: OUTPUT }; } });
  assert.deepEqual(await model.request({ kind: "answer", evidence }), { status: "done", run: "run-2", output: OUTPUT });
  assert.equal(calls.length, 0);
  assert.equal(answerCalls.length, 2);
  assert.deepEqual(Object.keys(answerCalls[0]).sort(), ["evidence", "model", "runDirectory", "signal", "timeoutMs"]);
  assert.deepEqual(countOf(store), { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 2, taught: 0 });
  await assert.rejects(() => model.ready("other"), TypeError);
});

test("the namer puts the new-word candidates after the regular ones, whatever their strength", async () => {
  const asked = [];
  const model = { request: async (input) => { asked.push(input); return { status: "failed", run: "r", reason: "x" }; } };
  const namer = createNamer({ model, lines: () => ({ decide: async () => ({ refused: [] }) }) });
  const word = { ...group("JEPA", 9, 5), key: "word:jepa", newWord: { word: "JEPA", merged: [], kpl: 3, ths: 0, likely: null, earlierFrom: null, record: "w1", at: null, quotes: [] } };
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [word, group("国企改革", 3, 1), group("量子", 5, 2)] });
  assert.deepEqual(asked[0].evidence.candidates.map((c) => c.tag), ["量子", "国企改革", "JEPA"]);
});

test("the namer hands the round's others on, and puts the candidates reaching more stocks first", async () => {
  let evidence;
  const namer = createNamer({
    model: { request: async (input) => { evidence = input.evidence; return { status: "skipped", reason: "模型关着。" }; } },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
  });
  const near = { ...group("储能电池", 2, 1), neighbors: [], reach: 6 };
  const alone = { ...group("量子", 3, 1), neighbors: [], reach: 3 };
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [alone, near], others: [{ tag: "智能音箱", count: 1, names: ["惠威科技"] }] });
  assert.deepEqual(evidence.candidates.map((c) => c.tag), ["储能电池", "量子"]);
  assert.deepEqual(evidence.others, [{ tag: "智能音箱", count: 1, names: ["惠威科技"] }]);
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [group("量子", 3, 1)] });
  assert.equal("others" in evidence, false);
});

test("the flashes the namer reads may mention a family's other tags or a neighbour", () => {
  const words = namerWordsOf([], STATE, [{ tag: "海南自贸港", tags: ["海南自贸港", "海南自贸区"], neighbors: [{ tag: "海南国资", members: [] }] }]);
  for (const word of ["海南自贸港", "海南自贸区", "海南国资"]) assert.ok(words.includes(word), word);
});

test("a candidate handed early comes after the ones over the bar on their own, whatever it reaches", async () => {
  let evidence;
  const namer = createNamer({
    model: { request: async (input) => { evidence = input.evidence; return { status: "skipped", reason: "模型关着。" }; } },
    lines: () => ({ decide: async () => ({ applied: 0, refused: [] }) }),
  });
  const early = { ...group("AI", 2, 1), neighbors: [], reach: 21, early: true };
  const own = { ...group("量子", 3, 1), neighbors: [], reach: 3 };
  await namer.name({ kind: "close", date: "2026-12-14", at: NOW, state: STATE, candidates: [early, own] });
  assert.deepEqual(evidence.candidates.map((c) => c.tag), ["量子", "AI"]);
});

// ---- when an answer may start, and how long it may run ----

const beijing = (time) => new Date(`2026-12-14T${time}+08:00`);
const MINUTE = 60_000;
const planAhead = nextPlanTime;
const NEAR = { status: "waiting", reason: "排在预案后面。" };
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await settle();
  assert.ok(check(), "never happened");
}

// A clock and timers moved by hand (as plan-model's tests): advance(ms) moves the clock and fires what falls due.
function manualTime(start) {
  const clock = { now: start };
  let next = 1;
  const pending = new Map();
  const timers = {
    setTimeout(fn, ms) { pending.set(next, { fn, due: clock.now.getTime() + Math.max(0, ms) }); return next++; },
    clearTimeout(id) { pending.delete(id); },
  };
  return {
    clock, timers,
    pending: () => pending.size,
    set: (date) => { clock.now = date; },
    advance(ms) {
      const end = clock.now.getTime() + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, t] = due[0];
        pending.delete(id);
        clock.now = new Date(Math.max(clock.now.getTime(), t.due)); // one the clock was set past fires late, as after a sleep
        t.fn();
      }
      clock.now = new Date(end);
    },
  };
}
// A model and its lane on one hand-moved clock.
async function timed(t, start, options = {}) {
  const time = manualTime(beijing(start));
  const lane = createModelLane({ now: () => time.clock.now, timers: time.timers });
  return { ...(await setup(t, { ...options, clock: time.clock, timers: time.timers, lane })), time, lane };
}

test("an answer runs until the next plan round, or half an hour", async (t) => {
  for (const [start, minutes] of [["20:00:00", 30], ["21:10:00", 19.5], ["21:31:00", 30], ["09:02:30", 5], ["09:08:00", 17 + 5 / 60], ["09:19:00", 6 + 5 / 60], ["12:39:30", 5]]) {
    for (const kind of ["answer", "teach", "cold"]) {
      const { model, answerCalls } = await timed(t, start, { planAhead });
      assert.equal((await model.request({ kind, evidence })).status, "done", `${kind} ${start}`);
      assert.equal(answerCalls[0].timeoutMs, Math.round(minutes * MINUTE), `${kind} ${start}`);
      assert.ok(answerCalls[0].signal instanceof AbortSignal);
    }
  }
});

test("no answer starts with less than five minutes left", async (t) => {
  for (const kind of ["answer", "teach", "cold"]) {
    for (const start of ["21:24:29", "21:24:30"]) {
      const { model } = await timed(t, start, { planAhead });
      assert.deepEqual(await model.ready(kind), { ok: true }, `${kind} ${start}`);
      assert.equal((await model.request({ kind, evidence })).status, "done", `${kind} ${start}`);
    }
    const { model, answerCalls, store, lane } = await timed(t, "21:24:31", { planAhead });
    assert.deepEqual(await model.ready(kind), { ok: false, wait: true, reason: NEAR.reason });
    assert.deepEqual(await model.request({ kind, evidence }), NEAR);
    assert.equal(model.status().last.status, "waiting");
    assert.equal(answerCalls.length, 0);
    assert.equal(store.readJson(COUNT_FILE, null), null);
    assert.deepEqual(store.readLines(RUNS_FILE).records, []);
    assert.equal(lane.busy(), false);
  }
});

test("an answer is over 30 seconds before the auction round opens", async (t) => {
  // The lane's own window (09:20 to 09:30) out of the way, to see the clock's part.
  const on = (start) => {
    const { clock, timers } = manualTime(beijing(start));
    return setup(t, { planAhead, clock, timers, lane: createModelLane({ now: () => clock.now, timers, reserved: () => false }) });
  };
  const last = await on("09:20:05");
  assert.equal((await last.model.request({ kind: "teach", evidence })).status, "done");
  assert.equal(last.answerCalls[0].timeoutMs, 5 * MINUTE);
  for (const start of ["09:20:06", "09:25:05", "09:25:35", "09:27:59"]) {
    const { model, answerCalls } = await on(start);
    assert.deepEqual([await model.request({ kind: "teach", evidence }), answerCalls.length], [NEAR, 0], start);
  }
});

test("naming does not look at the plan's clock", async (t) => {
  const { model, calls } = await timed(t, "21:29:00", { planAhead });
  assert.deepEqual(await model.ready("close"), { ok: true });
  assert.equal((await model.request({ kind: "close", evidence })).status, "done");
  assert.deepEqual(Object.keys(calls[0]).sort(), ["evidence", "model", "runDirectory"]);
});

test("the second try looks at the clock again", async (t) => {
  const late = await timed(t, "21:20:00", { planAhead, runAnswer: () => { late.time.set(beijing("21:26:00")); throw failure("HARNESS_TIMEOUT"); } });
  assert.deepEqual(await late.model.request({ kind: "answer", evidence }), { status: "failed", run: "run-1", reason: "分析超过时间预算，已停止本轮运行。" });
  assert.equal(late.answerCalls.length, 1);
  assert.equal(late.model.status().answers, 1);
  // With time left it is asked again, with what is left then.
  const early = await timed(t, "21:10:00", { planAhead, runAnswer: (input, n) => { if (n > 1) return { output: OUTPUT }; early.time.set(beijing("21:20:00")); throw failure("HARNESS_FAILED"); } });
  assert.equal((await early.model.request({ kind: "answer", evidence })).status, "done");
  assert.deepEqual(early.answerCalls.map((c) => c.timeoutMs), [19.5 * MINUTE, 9.5 * MINUTE]);
});

test("with no plan ahead nothing waits", async (t) => {
  for (const kind of ["answer", "teach", "cold"]) {
    const { model, answerCalls } = await timed(t, "21:29:00");
    assert.deepEqual(await model.ready(kind), { ok: true });
    assert.equal((await model.request({ kind, evidence })).status, "done");
    assert.equal(answerCalls[0].timeoutMs, 30 * MINUTE);
  }
});

test("an evening round waits behind a plan round holding the lane", async (t) => {
  const { model, answerCalls, lane } = await timed(t, "21:40:00", { planAhead });
  const plan = lane.tryHold("plan-close");
  assert.deepEqual(await model.ready("answer"), { ok: false, wait: true, reason: NEAR.reason });
  assert.deepEqual(await model.request({ kind: "answer", evidence }), NEAR);
  plan();
  // Held by the naming it is busy, as before.
  const naming = lane.tryHold("lines");
  assert.deepEqual(await model.ready("answer"), { ok: false, reason: "上一轮还在跑。", busy: true });
  assert.deepEqual(await model.request({ kind: "answer", evidence }), { status: "skipped", reason: "上一轮还在跑。", busy: true });
  naming();
  assert.equal(answerCalls.length, 0);
  assert.equal((await model.request({ kind: "answer", evidence })).status, "done");
});

test("teach queues for the lane, asks once, and counts in both", async (t) => {
  const { model, answerCalls, store, lane, time } = await timed(t, "20:00:00", { planAhead, runAnswer: (input, n) => { if (n === 1) throw failure("HARNESS_FAILED"); return { output: OUTPUT }; } });
  const held = lane.tryHold("lines");
  const asked = model.request({ kind: "teach", evidence });
  await until(() => time.pending() === 1);
  time.advance(11 * MINUTE);
  await settle();
  assert.equal(answerCalls.length, 0);
  held();
  // Its turn comes, it fails, and it is not asked again.
  assert.equal((await asked).status, "failed");
  assert.equal(answerCalls.length, 1);
  assert.equal(lane.busy(), false);
  assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 1, taught: 1 });
  for (let i = 0; i < 3; i += 1) assert.equal((await model.request({ kind: "teach", evidence })).status, "done");
  const over = { status: "skipped", reason: "今天重判已经 4 次。" };
  assert.deepEqual(await model.request({ kind: "teach", evidence }), over);
  assert.deepEqual(await model.ready("teach"), { ok: false, reason: over.reason });
  assert.equal(model.status().answers, 4);
  // The page's day leaves them out; the evening's own runs are counted as before.
  assert.equal((await model.request({ kind: "answer", evidence })).status, "done");
  const { records } = store.readLines(RUNS_FILE);
  assert.deepEqual(records.map((r) => [r.kind, r.taught]), [["answer", true], ["answer", true], ["answer", true], ["answer", true], ["answer", undefined]]);
  assert.equal(Object.hasOwn(records[4], "taught"), false);
  const rounds = model.roundsOf("2026-12-14");
  assert.deepEqual([rounds.tried, rounds.failed, rounds.answers, rounds.reasons], [1, 0, { tried: 1, ok: 1 }, []]);
});

test("a plan round queued behind a taught line still gets the lane before its last start", async (t) => {
  let end = null;
  const { model, answerCalls, lane, time } = await timed(t, "21:10:00", { planAhead,
    // As the runner: over when its time is up, and not before.
    runAnswer: ({ timeoutMs }) => new Promise((resolve, reject) => { end = time.timers.setTimeout(() => reject(failure("HARNESS_TIMEOUT")), timeoutMs); }) });
  const held = lane.tryHold("lines");
  const taught = model.request({ kind: "teach", evidence });
  await until(() => time.pending() === 1);
  let planAt = null;
  const plan = lane.wait("plan-close", { until: beijing("21:30:00") }).then((release) => { planAt = release && time.clock.now; return release; });
  time.advance(3 * MINUTE);
  held();
  await until(() => answerCalls.length === 1 && end !== null);
  assert.equal(answerCalls[0].timeoutMs, 16.5 * MINUTE, "up to 21:29:30");
  // In steps, as time goes by: the wake watch looks at the clock.
  for (let i = 0; i < 33 && planAt === null; i += 1) { time.advance(MINUTE / 2); await settle(); await settle(); }
  assert.equal((await taught).status, "failed");
  const release = await plan;
  assert.ok(release, "the plan round got the lane");
  assert.ok(planAt < beijing("21:30:00"), planAt.toISOString());
  release();
});

test("teach is turned down once the evening's twelve are used", async (t) => {
  const { model, store, answerCalls } = await timed(t, "20:00:00");
  store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 12, taught: 1 });
  assert.deepEqual(await model.request({ kind: "teach", evidence }), { status: "skipped", reason: "今天答案已经跑满 12 次。" });
  assert.equal(answerCalls.length, 0);
});

test("teach gives up after twelve minutes in the queue, counting nothing", async (t) => {
  const { model, answerCalls, store, lane, time } = await timed(t, "20:00:00", { planAhead });
  lane.tryHold("lines");
  const asked = model.request({ kind: "teach", evidence });
  await until(() => time.pending() === 1);
  time.advance(12 * MINUTE);
  assert.deepEqual(await asked, { status: "skipped", reason: "模型一直被占着。" });
  assert.equal(answerCalls.length, 0);
  assert.equal(store.readJson(COUNT_FILE, null), null);
});

test("one still queued behind a plan round after its twelve minutes is to come back", async (t) => {
  for (const kind of ["teach", "cold"]) {
    const { model, answerCalls, store, lane, time } = await timed(t, "21:40:00", { planAhead });
    lane.tryHold("plan-close");
    const asked = model.request({ kind, evidence });
    await until(() => time.pending() === 1);
    time.advance(12 * MINUTE);
    assert.deepEqual(await asked, NEAR, kind);
    assert.deepEqual([model.status().last.status, answerCalls.length, store.readJson(COUNT_FILE, null)], ["waiting", 0, null]);
  }
});

test("one that queues is told when the lane is its own, not before; a plan round ahead is said", async (t) => {
  for (const [holder, ahead] of [["plan-close", true], ["lines", false]]) {
    const { model, lane } = await timed(t, "21:40:00", { planAhead });
    const held = lane.tryHold(holder);
    let started = 0;
    const asked = model.request({ kind: "teach", evidence }, { started: () => { started += 1; } });
    await settle(); await settle();
    assert.deepEqual([started, model.planFirst()], [0, ahead], holder);
    held();
    assert.equal((await asked).status, "done");
    assert.equal(started, 1);
  }
  // Too near the next plan round to start: that one goes first too.
  assert.equal((await timed(t, "21:27:00", { planAhead })).model.planFirst(), true);
  assert.equal((await timed(t, "20:00:00", { planAhead })).model.planFirst(), false);
  // Turned down: never started.
  const off = await timed(t, "20:00:00", { enabled: false });
  await off.model.request({ kind: "teach", evidence }, { started: () => assert.fail("not started") });
});

test("what changed while it queued is looked at again when the lane is given", async (t) => {
  // The plan has come too near.
  const near = await timed(t, "21:15:00", { planAhead });
  const naming = near.lane.tryHold("lines");
  const asked = near.model.request({ kind: "teach", evidence });
  await until(() => near.time.pending() === 1);
  near.time.advance(10 * MINUTE);
  naming();
  assert.deepEqual(await asked, NEAR);
  assert.equal(near.lane.busy(), false);
  assert.equal(near.store.readJson(COUNT_FILE, null), null);
  // The day's answers were used up by others.
  const full = await timed(t, "20:00:00", { planAhead });
  const held = full.lane.tryHold("lines");
  const queued = full.model.request({ kind: "cold", evidence });
  await until(() => full.time.pending() === 1);
  full.store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 12, taught: 0 });
  held();
  assert.deepEqual(await queued, { status: "skipped", reason: "今天答案已经跑满 12 次。" });
  assert.equal(near.answerCalls.length + full.answerCalls.length, 0);
});

test("teach is not turned down because the lane is busy", async (t) => {
  for (const holder of ["lines", "plan-close"]) {
    const { model, lane } = await timed(t, "21:40:00", { planAhead });
    const held = lane.tryHold(holder);
    assert.deepEqual(await model.ready("teach"), { ok: true });
    assert.deepEqual(await model.ready("cold"), { ok: true });
    const asked = model.request({ kind: "teach", evidence });
    await settle();
    held();
    assert.equal((await asked).status, "done");
  }
});

test("the switch and the login turn teach and cold down at once, without queueing", async (t) => {
  for (const kind of ["teach", "cold"]) {
    const off = await timed(t, "20:00:00", { enabled: false });
    off.lane.tryHold("lines");
    assert.deepEqual(await off.model.ready(kind), { ok: false, reason: "模型关着。" });
    assert.deepEqual(await off.model.request({ kind, evidence }), { status: "skipped", reason: "模型关着。" });
    const out = await timed(t, "20:00:00", { configure: async () => ({ configured: false, code: "MISSING_CREDENTIAL" }) });
    out.lane.tryHold("lines");
    assert.deepEqual(await out.model.request({ kind, evidence }), { status: "skipped", reason: "本项目的 Codex CLI 尚未登录。" });
  }
});

test("cold counts among the day's answers but not among the four", async (t) => {
  const { model, answerCalls, store } = await timed(t, "20:00:00", { runAnswer: (input, n) => { if (n === 1) throw failure("HARNESS_FAILED"); return { output: OUTPUT }; } });
  assert.equal((await model.request({ kind: "cold", evidence })).status, "failed");
  assert.equal(answerCalls.length, 1, "asked once");
  for (let i = 0; i < 4; i += 1) assert.equal((await model.request({ kind: "cold", evidence })).status, "done");
  assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 5, taught: 0 });
  assert.ok(store.readLines(RUNS_FILE).records.every((r) => r.kind === "answer" && !Object.hasOwn(r, "taught")));
  assert.equal(model.roundsOf("2026-12-14").answers.tried, 5);
});

test("a count file without taught reads as none", async (t) => {
  const { model, store } = await timed(t, "20:00:00");
  store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 3, intraday: 1, answers: 2 });
  assert.equal((await model.request({ kind: "teach", evidence })).status, "done");
  assert.deepEqual(store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 3, intraday: 1, answers: 3, taught: 1 });
  // One that cannot be a count makes the day a full one.
  for (const bad of ["1", -1, null, 1.5]) {
    const damaged = await timed(t, "20:00:00");
    damaged.store.writeJson(COUNT_FILE, { v: 1, date: "2026-12-14", runs: 0, intraday: 0, answers: 0, taught: bad });
    assert.equal((await damaged.model.request({ kind: "teach", evidence })).status, "skipped", String(bad));
    assert.deepEqual(damaged.store.readJson(COUNT_FILE), { v: 1, date: "2026-12-14", runs: 8, intraday: 3, answers: 12, taught: 4 });
  }
});

test("a run is ended when the machine slept", async (t) => {
  const waiting = (input) => new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(failure("ABORTED"))));
  const { model, answerCalls, store, logs, time, lane } = await timed(t, "20:00:00", { planAhead, runAnswer: waiting });
  const asked = model.request({ kind: "teach", evidence });
  await until(() => answerCalls.length === 1);
  time.advance(20 * MINUTE); // awake
  assert.equal(answerCalls[0].signal.aborted, false);
  time.set(new Date(time.clock.now.getTime() + 14 * MINUTE)); // the lid was closed
  time.advance(10_000);
  assert.deepEqual(await asked, { status: "failed", run: "run-1", reason: "分析超过时间预算，已停止本轮运行。" });
  assert.deepEqual(store.readLines(RUNS_FILE).records.map((r) => [r.ok, r.code]), [[false, "HARNESS_TIMEOUT"]]);
  assert.equal(model.status().answers, 1, "it still counts");
  assert.ok(logs.some((line) => line.includes("电脑中途睡过")), logs.join("\n"));
  assert.equal(lane.busy(), false);
  assert.equal(time.pending(), 0, "its watch ends with it");
  // The naming is not watched.
  let named;
  const naming = await timed(t, "20:00:00", { runLines: () => new Promise((resolve) => { named = () => resolve({ output: OUTPUT }); }) });
  const naming1 = naming.model.request({ kind: "close", evidence });
  await until(() => named);
  assert.equal(naming.time.pending(), 0);
  named();
  assert.equal((await naming1).status, "done");
});

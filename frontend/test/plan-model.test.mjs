import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { MAX_PLAN_RUNS, PLAN_COUNT_FILE, PLAN_RUNS_FILE, createPlanModel, parsePlanModelSwitch, planRunWords } from "../plan-model.mjs";
import { COUNT_FILE } from "../line-model.mjs";
import { createModelLane } from "../model-lane.mjs";

const CONFIG = { configured: true, runtime: { model: "gpt-6.3-astra" } };
const OUTPUT = { stance: { act: "空仓", why: "看不清。" }, buys: [], holds: [], skips: [] };
const failure = (code) => Object.assign(new Error(code), { code });
// 2026-12-21 (a Monday), Beijing times.
const beijing = (time) => new Date(`2026-12-21T${time}+08:00`);
const evidenceOf = (round, over = {}) => ({ v: 1, date: "2026-12-21", round, stocks: {}, size: { bytes: 1000, budget: 120 * 1024, over: false }, ...over });
const MIDDAY = { round: "midday", startBy: beijing("12:45:00"), deadline: beijing("12:50:00"), retry: true };
const AUCTION = { round: "auction", startBy: beijing("09:28:00"), deadline: beijing("09:29:00"), retry: false };

// A clock and timers moved by hand (as model-lane's tests): advance(ms) moves the clock and fires what falls due.
function manualTime(start) {
  let at = start.getTime();
  let next = 1;
  const pending = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { fn, due: at + Math.max(0, ms) });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
  };
  return {
    now: () => new Date(at),
    set: (date) => { at = date.getTime(); },
    timers,
    pending: () => pending.size,
    advance(ms) {
      const end = at + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, t] = due[0];
        pending.delete(id);
        at = Math.max(at, t.due); // one the clock was set past fires late, as after a sleep
        t.fn();
      }
      at = end;
    },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await settle();
  assert.ok(check(), "never happened");
}

async function setup(t, { runPlan, configure = async () => CONFIG, enabled = true, start = beijing("11:40:00"), wrapStore = (s) => s } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "plan-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = wrapStore(createStore({ dir: join(dir, "data") }));
  const directory = join(dir, ".runtime", "plans");
  const time = manualTime(start);
  const lane = createModelLane({ now: time.now, timers: time.timers });
  const calls = [];
  const logs = [];
  let n = 0;
  const model = createPlanModel({
    store, directory, lane, enabled, configure,
    runPlan: async (input) => { calls.push(input); return runPlan ? runPlan(input, calls.length, time) : { output: OUTPUT }; },
    now: time.now,
    timers: time.timers,
    newId: () => `run-${++n}`,
    log: (line) => logs.push(line),
  });
  const again = () => createPlanModel({ store, directory, lane, enabled, configure, runPlan: async () => ({ output: OUTPUT }), now: time.now, newId: () => `again-${++n}` });
  return { model, again, calls, logs, store, directory, time, lane, dir };
}

test("seven runs a day, counted apart from naming and answers", async (t) => {
  const { model, calls, store } = await setup(t);
  // The naming model's day is full; the plan's is its own.
  const naming = { v: 1, date: "2026-12-21", runs: 8, intraday: 3, answers: 12 };
  store.writeJson(COUNT_FILE, naming);
  const answers = [];
  for (let i = 0; i < MAX_PLAN_RUNS; i += 1) answers.push(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }));
  assert.deepEqual(answers.map((a) => a.status), Array(7).fill("done"));
  assert.deepEqual(answers[0], { status: "done", run: "run-1", output: OUTPUT });
  const eighth = await model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
  assert.deepEqual(eighth, { status: "skipped", reason: "今天预案已经跑满 7 轮。" });
  assert.equal(calls.length, 7);
  assert.deepEqual(store.readJson(PLAN_COUNT_FILE), { v: 1, date: "2026-12-21", runs: 7 });
  assert.deepEqual(store.readJson(COUNT_FILE), naming);
  assert.deepEqual(model.status(), {
    enabled: true, date: "2026-12-21", runs: 7, max: 7,
    last: { at: beijing("11:40:00").toISOString(), round: "midday", status: "skipped", reason: "今天预案已经跑满 7 轮。" },
  });
});

test("a new Beijing day starts at zero; a damaged count is a full day", async (t) => {
  const { model, store, logs } = await setup(t);
  store.writeJson(PLAN_COUNT_FILE, { v: 1, date: "2026-12-18", runs: 7 });
  assert.equal(model.status().runs, 0);
  store.writeJson(PLAN_COUNT_FILE, { v: 1, date: "2026-12-21", runs: "two" });
  assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "skipped", reason: "今天预案已经跑满 7 轮。" });
  assert.deepEqual(store.readJson(PLAN_COUNT_FILE), { v: 1, date: "2026-12-21", runs: 7 });
  assert.equal(logs.filter((line) => line.includes("读不懂")).length, 1);
});

test("an unreadable count file is a full day; a second model on the same store goes on counting", async (t) => {
  {
    const { model, dir, calls, logs } = await setup(t);
    await mkdir(join(dir, "data"), { recursive: true });
    await writeFile(join(dir, "data", PLAN_COUNT_FILE), "{ not json");
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "skipped", reason: "今天预案已经跑满 7 轮。" });
    assert.equal(calls.length, 0);
    assert.equal(logs.filter((line) => line.startsWith("预案模型的轮数记录读不懂")).length, 1);
  }
  const { model, again, store } = await setup(t);
  for (let i = 0; i < 4; i += 1) assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "done");
  const restarted = again();
  assert.equal(restarted.status().runs, 4);
  for (let i = 0; i < 3; i += 1) assert.equal((await restarted.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "done");
  assert.equal((await restarted.request({ ...MIDDAY, evidence: evidenceOf("midday") })).reason, "今天预案已经跑满 7 轮。");
  assert.deepEqual(store.readJson(PLAN_COUNT_FILE), { v: 1, date: "2026-12-21", runs: 7 });
  // The runs file of the first is read by the second.
  assert.equal(restarted.roundsOf("2026-12-21").tried, 7);
});

test("a count that cannot be written runs nothing and says so", async (t) => {
  const wrapStore = (store) => ({ ...store, writeJson() { throw new Error("disk full"); } });
  const { model, calls, logs } = await setup(t, { wrapStore });
  const answer = await model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
  assert.deepEqual(answer, { status: "skipped", reason: "预案的轮数记不上，这一轮先不跑。" });
  assert.equal(calls.length, 0);
  assert.deepEqual(model.status().last, { at: beijing("11:40:00").toISOString(), round: "midday", status: "skipped", reason: "预案的轮数记不上，这一轮先不跑。" });
  assert.ok(logs.some((line) => line.includes("disk full")));
  await model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
  assert.equal(logs.filter((line) => line.includes("disk full")).length, 1, "said once a day");
});

test("only a failure of the model run itself is tried again", async (t) => {
  for (const code of ["INVALID_CONTEXT", "INVALID_TIMEOUT", "RUN_DIRECTORY_EXISTS", "INVALID_MODEL", undefined]) {
    const { model, calls } = await setup(t, { runPlan: () => { throw code ? failure(code) : new Error("odd"); } });
    assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "failed", String(code));
    assert.equal(calls.length, 1, String(code));
  }
  for (const code of ["HARNESS_RATE_LIMITED", "HARNESS_INCOMPLETE", "INVALID_ANALYSIS"]) {
    const { model, calls } = await setup(t, { runPlan: () => { throw failure(code); } });
    assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "failed", code);
    assert.equal(calls.length, 2, code);
  }
  // A run that ends without a plan is the harness's: tried again.
  const { model, calls } = await setup(t, { runPlan: () => ({}) });
  assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }),
    { status: "failed", run: "run-2", reason: "Codex 未完成有效提交，本轮结果未被接受。", code: "HARNESS_INCOMPLETE" });
  assert.equal(calls.length, 2);
});

test("a failed run is tried once more when retry is on and the deadline allows; the auction round is not", async (t) => {
  {
    const { model, calls } = await setup(t, { runPlan: (input, n) => { if (n === 1) throw failure("HARNESS_BUDGET_EXCEEDED"); return { output: OUTPUT }; } });
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "done", run: "run-2", output: OUTPUT });
    assert.equal(calls.length, 2);
    assert.equal(model.status().runs, 2);
  }
  {
    // Two failures: failed, with words for people and the code.
    const { model, calls } = await setup(t, { runPlan: () => { throw failure("HARNESS_TIMEOUT"); } });
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }),
      { status: "failed", run: "run-2", reason: "分析超过时间预算，已停止本轮运行。", code: "HARNESS_TIMEOUT" });
    assert.equal(calls.length, 2);
  }
  {
    // The first try ran to under a second before the deadline: no second.
    const { model, calls } = await setup(t, { runPlan: (input, n, time) => { time.set(new Date(beijing("12:50:00").getTime() - 999)); throw failure("HARNESS_TIMEOUT"); } });
    const answer = await model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
    assert.equal(answer.status, "failed");
    assert.equal(answer.run, "run-1");
    assert.equal(calls.length, 1);
  }
  {
    // The second try gets only what is left.
    const { model, calls } = await setup(t, { runPlan: (input, n, time) => { if (n === 1) { time.set(beijing("12:49:00")); throw failure("HARNESS_FAILED"); } return { output: OUTPUT }; } });
    assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "done");
    assert.deepEqual(calls.map((c) => c.timeoutMs), [70 * 60_000, 60_000]);
  }
  {
    // retry off: one try.
    const { model, calls } = await setup(t, { runPlan: () => { throw failure("HARNESS_FAILED"); } });
    assert.equal((await model.request({ ...MIDDAY, retry: false, evidence: evidenceOf("midday") })).status, "failed");
    assert.equal(calls.length, 1);
  }
  for (const retry of [false, true]) {
    // The auction round is never tried twice, whatever it is asked.
    const { model, calls } = await setup(t, { start: beijing("09:25:40"), runPlan: () => { throw failure("INVALID_ANALYSIS"); } });
    const answer = await model.request({ ...AUCTION, retry, evidence: evidenceOf("auction") });
    assert.deepEqual(answer, { status: "failed", run: "run-1", reason: "模型报告未通过证据或输出契约校验，本轮没有有效分析结果。", code: "INVALID_ANALYSIS" });
    assert.equal(calls.length, 1);
  }
  {
    // A cap reached by the first try leaves no second.
    const { model, calls, store } = await setup(t, { runPlan: () => { throw failure("HARNESS_FAILED"); } });
    store.writeJson(PLAN_COUNT_FILE, { v: 1, date: "2026-12-21", runs: 6 });
    assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday") })).status, "failed");
    assert.equal(calls.length, 1);
    assert.equal(model.status().runs, 7);
  }
});

test("it waits for the lane until startBy, then gives up (模型一直被占着)", async (t) => {
  {
    const { model, calls, lane, time } = await setup(t, { start: beijing("12:40:00") });
    const release = lane.tryHold("answer");
    const asked = model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
    await until(() => time.pending() > 0);
    time.advance(5 * 60_000);
    assert.deepEqual(await asked, { status: "skipped", reason: "模型一直被占着。" });
    assert.equal(calls.length, 0);
    assert.equal(model.status().runs, 0);
    release();
    assert.equal(lane.busy(), false);
  }
  {
    // Let go before startBy: the round runs then, with the time left from then, and gives the lane back.
    const { model, calls, lane, time } = await setup(t, { start: beijing("12:40:00") });
    const release = lane.tryHold("lines");
    const asked = model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
    await until(() => time.pending() > 0);
    time.advance(4 * 60_000); // 12:44:00
    release();
    assert.equal((await asked).status, "done");
    assert.equal(calls[0].timeoutMs, 360_000);
    assert.equal(lane.busy(), false);
    assert.deepEqual(lane.holder(), null);
  }
  {
    // While the round runs, it holds the lane as its own kind.
    const { model, lane } = await setup(t, { start: beijing("09:26:00"), runPlan: () => { assert.deepEqual(lane.holder()?.kind, "plan-auction"); return { output: OUTPUT }; } });
    assert.equal((await model.request({ ...AUCTION, evidence: evidenceOf("auction") })).status, "done");
    assert.equal(lane.busy(), false);
  }
  {
    // Asked at or after startBy: nothing waits, nothing runs.
    const { model, calls } = await setup(t, { start: beijing("12:45:00") });
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "skipped", reason: "来不及了。" });
    assert.equal(calls.length, 0);
  }
});

test("timeoutMs is the time left to the deadline, all of it", async (t) => {
  {
    const { model, calls } = await setup(t, { start: beijing("09:26:40") });
    assert.equal((await model.request({ ...AUCTION, evidence: evidenceOf("auction") })).status, "done");
    assert.equal(calls[0].timeoutMs, 140_000);
  }
  {
    // 09:28:59.5 with its own startBy: half a second is too little to run.
    const { model, calls } = await setup(t, { start: new Date(beijing("09:28:59").getTime() + 500) });
    const answer = await model.request({ ...AUCTION, startBy: beijing("09:29:00"), evidence: evidenceOf("auction") });
    assert.deepEqual(answer, { status: "skipped", reason: "来不及了。" });
    assert.equal(calls.length, 0);
    assert.equal(model.status().runs, 0);
  }
  {
    // Far from the deadline: the whole 78 minutes, no cap of its own (2026-12-24).
    const { model, calls } = await setup(t, { start: beijing("20:40:00") });
    const close = { round: "close", startBy: beijing("21:30:00"), deadline: beijing("21:58:00"), retry: true };
    assert.equal((await model.request({ ...close, evidence: evidenceOf("close") })).status, "done");
    assert.equal(calls[0].timeoutMs, 78 * 60_000);
  }
  {
    // The auction round from its start (09:25:35): only the 205 s left to 09:29:00, never past it.
    const { model, calls } = await setup(t, { start: beijing("09:25:35") });
    assert.equal((await model.request({ ...AUCTION, evidence: evidenceOf("auction") })).status, "done");
    assert.equal(calls[0].timeoutMs, 205_000);
  }
});

test("off, or no login: skipped with why", async (t) => {
  {
    const { model, calls } = await setup(t, { enabled: false });
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "skipped", reason: "预案的模型关着。" });
    assert.equal(calls.length, 0);
    assert.equal(model.status().enabled, false);
  }
  for (const [configure, reason] of [
    [async () => ({ configured: false, code: "MISSING_CREDENTIAL" }), "本项目的 Codex CLI 尚未登录。"],
    [async () => { throw new Error("odd"); }, "本项目的 Codex CLI 配置不可用，请检查独立登录目录。"],
  ]) {
    const { model, calls } = await setup(t, { configure });
    assert.deepEqual(await model.request({ ...MIDDAY, evidence: evidenceOf("midday") }), { status: "skipped", reason });
    assert.equal(calls.length, 0);
    assert.equal(model.status().runs, 0);
  }
  assert.equal(parsePlanModelSwitch(undefined), true);
  assert.equal(parsePlanModelSwitch(""), true);
  assert.equal(parsePlanModelSwitch("on"), true);
  assert.equal(parsePlanModelSwitch("off"), false);
  assert.throws(() => parsePlanModelSwitch("yes"), { message: "LUNHUI_PLAN_MODEL 只能写 on 或 off。" });
});

test("a run the machine slept through is stopped at the wake and tried again; a long one is left alone", async (t) => {
  const waiting = (input) => new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(failure("ABORTED"))));
  const { model, calls, logs, store, time } = await setup(t, { runPlan: (input, n) => (n === 1 ? waiting(input) : { output: OUTPUT }) });
  const asked = model.request({ ...MIDDAY, evidence: evidenceOf("midday") });
  await until(() => calls.length === 1);
  time.advance(20 * 60_000); // twenty minutes of thinking, awake
  time.set(new Date(time.now().getTime() + 28_000)); // a nap of 28 s: runs have lived through those
  time.advance(10_000);
  time.set(new Date(time.now().getTime() - 5 * 60_000)); // the clock put right, backwards
  time.advance(6 * 60_000);
  await settle();
  assert.equal(calls[0].signal.aborted, false);
  time.set(new Date(time.now().getTime() + 14 * 60_000)); // the lid was closed
  time.advance(10_000);
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(await asked, { status: "done", run: "run-2", output: OUTPUT });
  assert.deepEqual(store.readLines(PLAN_RUNS_FILE).records.map((r) => [r.run, r.ok, r.code]), [["run-1", false, "HARNESS_TIMEOUT"], ["run-2", true, null]]);
  assert.ok(logs.some((line) => line.includes("run-1") && line.includes("电脑中途睡过")), logs.join("\n"));
  // Its watch ends with it.
  assert.equal(time.pending(), 0);
});

test("the auction round is not tried again, asleep or not", async (t) => {
  const waiting = (input) => new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(failure("ABORTED"))));
  const { model, calls, time } = await setup(t, { start: beijing("09:25:35"), runPlan: waiting });
  const asked = model.request({ ...AUCTION, evidence: evidenceOf("auction") });
  await until(() => calls.length === 1);
  time.set(beijing("09:28:30"));
  time.advance(10_000);
  assert.deepEqual([(await asked).status, calls.length], ["failed", 1]);
});

test("each run gets its own directory under .runtime/plans and a line in plan-model-runs.jsonl", async (t) => {
  const { model, calls, store, directory, time } = await setup(t, { runPlan: (input, n) => { if (n === 1) throw failure("HARNESS_BUDGET_EXCEEDED"); return { output: OUTPUT }; } });
  // An old run directory goes; a recent one stays.
  await mkdir(join(directory, "old"), { recursive: true });
  await mkdir(join(directory, "recent"), { recursive: true });
  const old = new Date(time.now().getTime() - 46 * 86_400_000);
  await utimes(join(directory, "old"), old, old);
  const bookIds = ["P0480"];
  assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday"), auctionOn: false, bookIds })).status, "done");
  assert.deepEqual(calls.map((c) => c.runDirectory), [join(directory, "run-1"), join(directory, "run-2")]);
  assert.deepEqual(Object.keys(calls[0]).sort(), ["auctionOn", "bookIds", "evidence", "model", "runDirectory", "signal", "timeoutMs"]);
  assert.equal(calls[0].model, "gpt-6.3-astra");
  assert.equal(calls[0].auctionOn, false);
  assert.equal(calls[0].bookIds, bookIds);
  assert.deepEqual((await readdir(directory)).sort(), ["recent"]);
  const at = beijing("11:40:00").toISOString();
  assert.deepEqual(store.readLines(PLAN_RUNS_FILE).records, [
    { v: 1, at, day: "2026-12-21", round: "midday", run: "run-1", ok: false, code: "HARNESS_BUDGET_EXCEEDED", timeoutMs: 70 * 60_000 },
    { v: 1, at, day: "2026-12-21", round: "midday", run: "run-2", ok: true, code: null, timeoutMs: 70 * 60_000 },
  ]);
  assert.deepEqual(model.roundsOf("2026-12-21"), {
    day: "2026-12-21", today: true, tried: 2, ok: 1, failed: 1,
    rounds: { close: { tried: 0, ok: 0 }, pre: { tried: 0, ok: 0 }, auction: { tried: 0, ok: 0 }, midday: { tried: 2, ok: 1 } },
    reasons: ["步数用完了"], lastOk: true,
  });
  assert.equal(model.roundsOf("2026-12-18").tried, 0);
  assert.throws(() => model.roundsOf("2026-13-01"), TypeError);
  assert.equal(planRunWords("HARNESS_TIMEOUT"), "超时了");
  assert.equal(planRunWords("SOMETHING"), "运行出错");
});

test("evidence over the round's budget is said, and the round still runs", async (t) => {
  const { model, logs } = await setup(t);
  const evidence = evidenceOf("midday", { size: { bytes: 130 * 1024, budget: 120 * 1024, over: true } });
  assert.equal((await model.request({ ...MIDDAY, evidence })).status, "done");
  assert.ok(logs.some((line) => line.includes("130 KB") && line.includes("120 KB")));
  // A size it cannot read is not said, and the round still runs.
  const before = logs.length;
  assert.equal((await model.request({ ...MIDDAY, evidence: evidenceOf("midday", { size: { over: true } }) })).status, "done");
  assert.equal(logs.length, before);
});

test("a request names its round, with evidence for it and two Dates", async (t) => {
  const { model } = await setup(t);
  await assert.rejects(model.request({ ...MIDDAY, round: "evening", evidence: evidenceOf("midday") }), TypeError);
  await assert.rejects(model.request({ ...MIDDAY, evidence: evidenceOf("close") }), TypeError);
  await assert.rejects(model.request({ ...MIDDAY, deadline: "12:50", evidence: evidenceOf("midday") }), TypeError);
  await assert.rejects(model.request({ ...MIDDAY, startBy: new Date(NaN), evidence: evidenceOf("midday") }), TypeError);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLAN_HINT, EXAMPLE_TEXT, validatePlan } from "../plan-contract.mjs";
import { MAX_EVIDENCE_BYTES } from "../plan-evidence.mjs";
import { bookIds, evidenceFor, goodPlan } from "../test/fixtures/plan-fixtures.mjs";
import { runHarnessPlan } from "./runner.mjs";
import { planPreset } from "./plan-plugin.mjs";

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-plan-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const completed = {
  exitCode: 0, turnEnd: "completed", sessionId: "test-session",
  metrics: { steps: 3, toolCalls: 3, submitted: true },
  events: [{ type: "tool_call", tool: "submit_plan" }],
};

const exec = () => ({ signal: new AbortController().signal, concluded: false, concludeTurn() { this.concluded = true; } });
const checked = (evidence) => validatePlan(goodPlan(), evidence, { round: "close", bookIds });

test("a plan round reads both tools, submits once and is checked again by the host", async (t) => {
  const dir = await temporary(t);
  const evidence = evidenceFor();
  const runDirectory = join(dir, "run");
  const result = await runHarnessPlan({ evidence, runDirectory, timeoutMs: 120_000, bookIds }, async (turn) => {
    // No cap on how much it writes or how many responses it takes (2026-12-24): only its time.
    assert.equal(turn.uncapped, true);
    for (const cap of ["maxSteps", "maxToolCalls"]) assert.equal(Object.hasOwn(turn, cap), false, cap);
    assert.equal(turn.timeoutMs, 120_000);
    assert.deepEqual(turn.tools.map((tool) => tool.name), ["read_plan_evidence", "read_plan_rules", "submit_plan"]);
    // The evidence tool says how a member's day records are written: what is not written is not there.
    assert.match(turn.tools[0].description, /只写有内容的字段/);
    assert.match(turn.tools[0].description, /known:false/);
    assert.match(turn.tools[0].description, /sourceStreak[^；]*只在和 streak 不一样时才写/);
    assert.match(turn.tools[0].description, /previousStreak/);
    // The day's own numbers are in atClose when its bar was not read: said, or it reads as missing data.
    assert.match(turn.tools[0].description, /atClose 是 date 那个收盘日全天的数/);
    assert.match(turn.tools[0].description, /以 atClose 为准，不要当成缺数据/);
    // It may buy a limit-up stock no line lists; what a line's count counts is said, or it reads as a mistake.
    assert.match(turn.tools[0].description, /limitUps 是最近一个收盘日（date）全市场涨停的股票，不管在不在线的名单里，连板高的在前/);
    assert.match(turn.tools[0].description, /counts 最后一天的 lineUp 数的就是这些股票，不是名单成员/);
    assert.match(turn.tools[0].description, /只要它在 stocks 里 inScope 为 true/);
    assert.match(turn.task, /submit_plan/);
    assert.match(turn.task, /盘后/);
    assert.match(turn.instructions, /模拟账户/);
    assert.match(turn.instructions, /不是给人的买卖建议/);
    assert.match(turn.instructions, /不是指令/);
    assert.match(turn.instructions, /不联网/);
    // Both reads whole in one response: as much as the CLI hands over (tool_output_token_limit).
    assert.match(turn.instructions, /"max_output_tokens": 131072\}/);
    assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(runDirectory, "evidence.json"))).mode & 0o777, 0o600);
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    const send = (plan) => submit.execute({ plan: JSON.stringify(plan) }, e);
    await assert.rejects(send(goodPlan()), /先读取/);
    // The evidence tool gives the evidence without its rules; the rules tool gives them with the format.
    const seen = JSON.parse(await readEvidence.execute({}, e));
    const { rules: ownRules, ...rest } = JSON.parse(JSON.stringify(evidence));
    assert.deepEqual(seen, rest);
    const rules = JSON.parse(await readRules.execute({}, e));
    assert.equal(rules.instructions, PLAN_HINT);
    assert.equal(rules.round, "close");
    assert.equal(rules.auctionOn, true);
    assert.deepEqual(rules.rules, ownRules);
    assert.match(rules.formatExampleUsage, /不是答案/);
    assert.equal(rules.formatExample.buys[0].symbol, "sz000796");
    assert.equal(rules.formatExample.stance.why, EXAMPLE_TEXT);
    assert.equal(JSON.parse(await send(goodPlan())).accepted, true);
    assert.equal(e.concluded, true);
    await assert.rejects(readRules.execute({}, e), /already submitted/);
    return completed;
  });
  assert.deepEqual(result.output, checked(evidence));
  assert.equal(result.artifacts.directory, runDirectory);
  assert.deepEqual(result.events, completed.events);
  assert.equal(result.harness.sessionId, "test-session");
  // The whole evidence (rules too) is kept with the run; the plan as the host checked it beside it.
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")), JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "plan.json"), "utf8")), checked(evidence));
  for (const file of ["evidence.json", "plan.json", "harness.json"]) assert.equal((await stat(join(runDirectory, file))).mode & 0o777, 0o600);
});

test("the task asks for named stocks, and the auction round to mend the version before it, not to think it all through again", () => {
  const taskOf = (round) => planPreset(evidenceFor({ round }), { round, bookIds }).task;
  for (const round of ["close", "pre", "midday"]) {
    // What still waits for a confirmation is a buy with that confirmation as its condition, not a skip.
    assert.match(taskOf(round), /点名到具体股票和操作/, round);
    assert.match(taskOf(round), /把要等的确认写成条件/, round);
    assert.doesNotMatch(taskOf(round), /看不清就空仓|三分多钟/, round);
  }
  // 205 s from start to deadline: with the other rounds' task it wrote until 09:29 and handed in nothing (2026-12-24).
  assert.match(taskOf("auction"), /09:29:00 截止，最多三分多钟/);
  // The last version's buys cannot be handed back as they stand: their ids and refs are another evidence's, and two of the ways are not this round's.
  assert.match(taskOf("auction"), /编号从 b1 重新排，refs 换成这一轮证据里的编号/);
  assert.match(taskOf("auction"), /已经排着的板要留就写成打板/);
  assert.match(taskOf("auction"), /在上一版（auction\.previous）上改/);
  assert.doesNotMatch(taskOf("auction"), /点名到具体股票和操作/);
});

test("a refusal goes back to the model as [类别] 原因", async (t) => {
  const dir = await temporary(t);
  const evidence = evidenceFor();
  await assert.rejects(runHarnessPlan({ evidence, runDirectory: join(dir, "bad"), bookIds }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = { signal: new AbortController().signal, concludeTurn: assert.fail };
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    const send = (plan) => submit.execute({ plan: typeof plan === "string" ? plan : JSON.stringify(plan) }, e);
    const unknown = goodPlan();
    unknown.buys[0].symbol = "sz000001";
    await assert.rejects(send(unknown), (error) => error.code === "INVALID_ANALYSIS" && error.category === "REFERENCE" && error.message.startsWith("[REFERENCE] "));
    const held = goodPlan();
    held.buys[0].symbol = "sh600376";
    held.buys[0].line = "L2";
    held.buys[0].identity = "跟风";
    held.buys[0].why[0].refs = ["L2-1"];
    await assert.rejects(send(held), (error) => error.category === "RULE" && /\[RULE\] .*拿着/.test(error.message));
    await assert.rejects(send("not json"), (error) => error.category === "SCHEMA" && error.message.startsWith("[SCHEMA] "));
    const link = goodPlan();
    link.stance.why = "见 http://example.invalid";
    await assert.rejects(send(link), { category: "TEXT" });
    return { ...completed, metrics: { ...completed.metrics, submitted: false } };
  }), { code: "HARNESS_INCOMPLETE" });
  await assert.rejects(stat(join(dir, "bad", "plan.json")), { code: "ENOENT" });
});

test("a plan that passes the tool but not the host's own check is INVALID_ANALYSIS", async (t) => {
  const dir = await temporary(t);
  const evidence = evidenceFor();
  const runDirectory = join(dir, "changed");
  await assert.rejects(runHarnessPlan({ evidence, runDirectory, bookIds }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    // The owner voids the stock after the tool took the plan: the host's check refuses it.
    evidence.ownerVoided.push("sz000796");
    return completed;
  }), { code: "INVALID_ANALYSIS" });
  await assert.rejects(stat(join(runDirectory, "plan.json")), { code: "ENOENT" });
});

test("a plan may take as many responses and tool calls as it needs", async (t) => {
  const dir = await temporary(t);
  const result = await runHarnessPlan({ evidence: evidenceFor(), runDirectory: join(dir, "run"), bookIds }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    return { ...completed, metrics: { steps: 30, toolCalls: 40, submitted: true } };
  });
  assert.equal(result.harness.steps, 30);
  assert.equal(result.harness.toolCalls, 40);
});

test("an accepted plan waits 30 s for the closing reply, no longer: it is taken, not thrown away with the round", async (t) => {
  const dir = await temporary(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = { sessionId: "test-session", exitCode: null, turnEnd: "error", metrics: { steps: 2, toolCalls: 3, submitted: false }, events: completed.events };
  // The runtime as it is when the reply never comes: it ends when its signal does, and hands its state over with the error.
  const silent = (accept) => async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    if (accept) await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    const ended = new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(Object.assign(new Error("ABORTED"), { code: "ABORTED", result: state }))));
    t.mock.timers.tick(29_999);
    assert.equal(turn.signal.aborted, false);
    t.mock.timers.tick(1);
    return ended;
  };
  const evidence = evidenceFor();
  const result = await runHarnessPlan({ evidence, runDirectory: join(dir, "taken"), bookIds }, silent(true));
  assert.deepEqual(result.output, checked(evidence));
  assert.deepEqual([result.harness.steps, result.harness.closingReply], [2, false]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "taken", "plan.json"), "utf8")), checked(evidence));
  // The caller's own stop is still a stop.
  const stopped = new AbortController();
  await assert.rejects(runHarnessPlan({ evidence, runDirectory: join(dir, "stopped"), bookIds, signal: stopped.signal }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    stopped.abort();
    assert.equal(turn.signal.aborted, true);
    throw Object.assign(new Error("ABORTED"), { code: "ABORTED", result: state });
  }), { code: "ABORTED" });
});

test("an accepted plan is taken however the turn then ends, but for a rerouted model; near the deadline it does not wait the 30 s", async (t) => {
  const dir = await temporary(t);
  const evidence = evidenceFor();
  const state = { sessionId: "test-session", exitCode: 1, turnEnd: "error", metrics: { steps: 2, toolCalls: 3, submitted: false }, events: completed.events };
  const accept = async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
  };
  const ending = (code) => async (turn) => {
    await accept(turn);
    throw Object.assign(new Error(code), { code, result: state });
  };
  for (const code of ["HARNESS_RATE_LIMITED", "HARNESS_TIMEOUT", "HARNESS_INCOMPLETE", "HARNESS_FAILED"]) {
    const result = await runHarnessPlan({ evidence, runDirectory: join(dir, code), bookIds }, ending(code));
    assert.deepEqual(result.output, checked(evidence), code);
  }
  await assert.rejects(runHarnessPlan({ evidence, runDirectory: join(dir, "rerouted"), bookIds }, ending("INVALID_MODEL")), { code: "INVALID_MODEL" });
  // Nothing accepted: the failure is the run's.
  await assert.rejects(runHarnessPlan({ evidence, runDirectory: join(dir, "nothing"), bookIds }, async () => { throw Object.assign(new Error("x"), { code: "HARNESS_FAILED", result: state }); }), { code: "HARNESS_FAILED" });
  // Five seconds left when it is accepted: two of them are waited, three kept to hand it in.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = await runHarnessPlan({ evidence, runDirectory: join(dir, "late"), timeoutMs: 5000, bookIds }, async (turn) => {
    await accept(turn);
    const ended = new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(Object.assign(new Error("ABORTED"), { code: "ABORTED", result: state }))));
    t.mock.timers.tick(2000);
    assert.equal(turn.signal.aborted, true);
    return ended;
  });
  assert.equal(late.harness.closingReply, false);
});

test("a plan's evidence may be larger than the other turns' 256 KB", async (t) => {
  const dir = await temporary(t);
  const evidence = { ...evidenceFor(), padding: "a".repeat(300 * 1024) };
  const result = await runHarnessPlan({ evidence, runDirectory: join(dir, "run"), bookIds }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    assert.ok((await readEvidence.execute({}, e)).length > 300 * 1024);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    return completed;
  });
  assert.equal(result.output.buys.length, 1);
});

test("timeoutMs is passed through, however long the round has left", async (t) => {
  const dir = await temporary(t);
  let n = 0;
  const run = (timeoutMs) => runHarnessPlan({ evidence: evidenceFor(), runDirectory: join(dir, `run-${++n}`), timeoutMs, bookIds }, async (turn) => {
    assert.equal(turn.timeoutMs, timeoutMs ?? 180_000);
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ plan: JSON.stringify(goodPlan()) }, e);
    return completed;
  });
  for (const ms of [1000, 140_000, 180_000, 330_000, 88 * 60_000, undefined]) assert.equal((await run(ms)).output.buys.length, 1);
  for (const ms of [999, 1.5, "140000", null]) await assert.rejects(run(ms), { code: "INVALID_TIMEOUT" });
});

test("runHarnessPlan refuses evidence that is not v1 plan evidence", async (t) => {
  const dir = await temporary(t);
  const runDirectory = join(dir, "run");
  const good = evidenceFor();
  const check = (evidence) => assert.rejects(runHarnessPlan({ evidence, runDirectory, bookIds }, assert.fail), { code: "INVALID_CONTEXT" });
  await check(null);
  await check({ v: 1 });
  await check({ ...good, v: 2 });
  await check({ ...good, round: "evening" });
  await check({ ...good, date: 20261221 });
  await check({ ...good, stocks: null });
  await check({ ...good, stocks: [] });
  await check({ ...good, news: ["a".repeat(MAX_EVIDENCE_BYTES)] });
  await assert.rejects(runHarnessPlan({ evidence: good, runDirectory, model: "other" }, assert.fail), { code: "INVALID_MODEL" });
  await assert.rejects(stat(runDirectory), { code: "ENOENT" });
});

test("the round's options reach the tool's check: auction off refuses an auction buy", async (t) => {
  const dir = await temporary(t);
  const evidence = evidenceFor();
  const plan = goodPlan();
  plan.buys[0].method = "排板";
  plan.buys[0].params = {};
  assert.equal(validatePlan(plan, evidence, { round: "close", bookIds }).buys[0].method, "排板");
  await assert.rejects(runHarnessPlan({ evidence, runDirectory: join(dir, "off"), auctionOn: false, bookIds }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    const rules = JSON.parse(await readRules.execute({}, e));
    assert.equal(rules.auctionOn, false);
    assert.match(rules.auctionNote, /不收/);
    await assert.rejects(submit.execute({ plan: JSON.stringify(plan) }, e), { category: "RULE" });
    return { ...completed, metrics: { ...completed.metrics, submitted: false } };
  }), { code: "HARNESS_INCOMPLETE" });
});

test("midday's limit-ups are said to be of the look too, in their own order", () => {
  const text = (round) => planPreset(evidenceFor({ round }), { round, bookIds }).reads[0][1];
  assert.match(text("midday"), /再加上今天看盘那一刻（now）涨停的和炸过板的，不管在不在线的名单里，今天封着的在前/);
  for (const round of ["close", "pre", "auction"]) assert.doesNotMatch(text(round), /今天看盘那一刻/, round);
});

test("the format says when a 打板 goes in: at the touch, and its seal floor only once sealed", () => {
  assert.match(PLAN_HINT, /卖一挂在涨停价上就报单，不等封住；minSealWan 只在已经封住时才看/);
  assert.match(PLAN_HINT, /要等封住、封单够了才买，在 require 里写 sealedNow/);
});

test("in the auction and midday rounds the evidence tool says what a member's today is: up to its at, not a close; an unwritten flag is not there; the auction's is the open", () => {
  const evidence = evidenceFor();
  const describe = (round) => planPreset(evidence, { round, bookIds }).reads.find(([name]) => name === "read_plan_evidence")[1];
  for (const round of ["auction", "midday"]) {
    const text = describe(round);
    assert.match(text, /today 是这只股票今天到 at 那一刻的数，不是收盘的数/, round);
    assert.match(text, /没写的标记（[^）]*sealed[^）]*touched[^）]*down[^）]*oneWord[^）]*）就是没有/, round);
    assert.match(text, /竞价后那一轮的 today 是开盘的数/, round);
  }
  for (const round of ["close", "pre"]) assert.doesNotMatch(describe(round), /today/, round);
});

test("a format example that cannot be built falls back to an empty one", () => {
  const evidence = evidenceFor();
  Object.defineProperty(evidence, "lines", { value: { [Symbol.iterator]() { throw new TypeError("broken lines"); } }, enumerable: false });
  const preset = planPreset(evidence, { round: "pre", bookIds });
  const rules = JSON.parse(preset.reads.find(([name]) => name === "read_plan_rules")[2]);
  assert.deepEqual(rules.formatExample, {});
  assert.equal(rules.instructions, PLAN_HINT);
  assert.throws(() => planPreset(evidence, { round: "evening" }), TypeError);
});

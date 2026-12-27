import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAnswerEvidence } from "../line-answer-evidence.mjs";
import { ANSWER_HINT, EXAMPLE_TEXT, answerHintOf, validateAnswer } from "../line-answer-contract.mjs";
import { runHarnessAnswer } from "./runner.mjs";
import { answerPreset, buildFormatExample } from "./answer-plugin.mjs";

const DATES = ["2026-12-09", "2026-12-10", "2026-12-11"];
const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 1, gain: null, ...over });
const up = (date, streak) => day(date, { sealed: true, streak, first: 93000, last: 93000, broken: 0, change: 10, gain: 20 });
const cell = (d) => (d.sealed ? { k: "up", streak: d.streak, first: d.first, last: d.last, broken: d.broken, type: null, turnover: null, seal: null }
  : { k: "none", change: d.change, volumeTimes: null });
const event = (date, symbol, name, kind, fact) => ({ name, kind, id: `${date}|${symbol}|${kind}`, date, fact, para: "P0001" });

const A = "sz002268";
const B = "sh603232";

function facts() {
  const ms = [
    { symbol: A, name: "电科网安", short: "", days: DATES.map((d, i) => (i < 2 ? up(d, i + 1) : day(d, { change: -3, gain: 40 }))) },
    { symbol: B, name: "格尔软件", short: "", days: DATES.map((d, i) => (i === 0 ? up(d, 1) : day(d, { gain: 12 }))) },
  ];
  return {
    themeId: "q", themeName: "量子科技", owner: "owner", line: { id: "line-q", name: "量子科技", tags: [] },
    ignition: { date: DATES[0], driver: "量子通信新规" }, catalysts: [], dates: DATES, from: DATES[0], members: ms,
    columns: ms.map(({ symbol, name }) => ({ symbol, name })),
    events: new Map([
      [A, [event("2026-12-09", A, "首板", "firstBoard", "13:00 封板"), event("2026-12-11", A, "断板", "broke", "2 连板后断板，收 -3%")]],
      [B, [event("2026-12-09", B, "首板", "firstBoard", "09:32 封板")]],
    ]),
    counts: DATES.map((d) => ({ date: d, read: true, lineUp: 2, firstBoards: 1, marketUp: 60, marketDown: 5, symbols: [] })),
    candidates: [], stages: new Map(),
    table: {
      from: DATES[0],
      rows: DATES.map((d) => ({ date: d, marketUp: 60, marketDown: 5, cells: ms.map((m) => cell(m.days.find((x) => x.date === d))) })),
      gains: ms.map((m) => ({ symbol: m.symbol, percent: m.days.at(-1).gain })),
      columns: ms.map(({ symbol, name, short }) => ({ symbol, name, short })),
    },
    lead: { symbol: A, name: "电科网安" }, leadBy: "owner",
  };
}

function fixtureEvidence({ stocks = 2, lessonsFor } = {}) {
  const f = facts();
  if (stocks === 1) {
    f.members = f.members.slice(0, 1);
    f.columns = f.columns.slice(0, 1);
    f.table.columns = f.table.columns.slice(0, 1);
    f.table.gains = f.table.gains.slice(0, 1);
    f.table.rows = f.table.rows.map((r) => ({ ...r, cells: r.cells.slice(0, 1) }));
  }
  return buildAnswerEvidence({
    date: "2026-12-11", at: "2026-12-11T20:30:00+08:00", lineId: "line-q", lineName: "量子科技", facts: [f],
    news: { candidates: new Map(), after: [{ id: "f1", time: "2026-12-09 08:30", title: "量子通信新规发布", url: "https://example.test/f1" }] },
    judgment: { groups: [], gaps: [] }, rules: [{ id: "rule-1", text: "只选编号。" }], stageToday: null, previous: null,
    examples: [{ id: "example-1", symbol: B, name: "格尔软件", day: "2026-12-10", identity: "跟风", why: "没带出别人" }],
    ...(lessonsFor && { lessonsFor }),
  });
}

const evOf = (evidence, symbol, kind) => {
  for (const [id, of] of evidence.hidden.eventOf) if (of.symbol === symbol && of.kind === kind) return id;
  throw new Error("no event");
};

const validOutput = (evidence) => ({
  ignition: { pick: "kept" },
  catalysts: [{ date: "2026-12-09", text: "新规发布", news: ["n1"] }],
  stocks: [
    { stock: "s1", identity: "龙头", since: "2026-12-10", basis: [{ event: evOf(evidence, A, "broke"), text: "断板了" }] },
    { stock: "s2", identity: "前龙头", since: "2026-12-09", basis: [{ event: evOf(evidence, B, "firstBoard"), text: "首板" }] },
  ],
  stage: { pick: "震荡", events: [evOf(evidence, A, "broke")] },
  conclusion: "先看后排。",
});

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-answer-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const completed = {
  exitCode: 0, turnEnd: "completed", sessionId: "test-session",
  metrics: { steps: 3, toolCalls: 3, submitted: true },
  events: [{ type: "tool_call", tool: "submit_answer" }],
};

const exec = () => ({ signal: new AbortController().signal, concluded: false, concludeTurn() { this.concluded = true; } });

test("Codex gets only the answer tools, with the frozen evidence and a checked format example", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  const runDirectory = join(dir, "run");
  const result = await runHarnessAnswer({ evidence, runDirectory }, async (turn) => {
    assert.equal(turn.maxSteps, 8);
    assert.equal(turn.maxToolCalls, 10);
    assert.equal(turn.timeoutMs, 180000);
    assert.equal(Object.hasOwn(turn, "uncapped"), false, "only the plan's turn is uncapped");
    assert.deepEqual(turn.tools.map((tool) => tool.name), ["read_answer_evidence", "read_answer_rules", "submit_answer"]);
    assert.match(turn.task, /submit_answer/);
    assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(runDirectory, "evidence.json"))).mode & 0o777, 0o600);
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    const send = (output) => submit.execute({ output: JSON.stringify(output) }, e);
    await assert.rejects(send(validOutput(evidence)), /先读取/);
    // The model sees the enumerable JSON only; the hidden maps stay on the host.
    const seen = await readEvidence.execute({}, e);
    assert.equal(seen, JSON.stringify(evidence));
    assert.ok(!seen.includes("hidden"));
    const rules = JSON.parse(await readRules.execute({}, e));
    assert.equal(rules.instructions, ANSWER_HINT);
    assert.deepEqual(rules.judgment, evidence.judgment);
    assert.deepEqual(rules.rules, [{ id: "r1", text: "只选编号。" }]);
    assert.deepEqual(rules.examples, evidence.examples);
    assert.equal(rules.examples[0].why, "没带出别人");
    assert.doesNotMatch(seen, /rule-1|example-1/);
    assert.match(rules.formatExampleUsage, /不是答案/);
    assert.equal(rules.formatExample.stocks.length, 1);
    assert.equal(rules.formatExample.stocks[0].stock, "s1");
    assert.equal(rules.formatExample.stocks[0].basis[0].text, EXAMPLE_TEXT);
    assert.ok(evidence.events.some((x) => x.id === rules.formatExample.stocks[0].basis[0].event));
    assert.equal(JSON.parse(await send(validOutput(evidence))).accepted, true);
    assert.equal(e.concluded, true);
    await assert.rejects(readRules.execute({}, e), /already submitted/);
    return completed;
  });
  assert.deepEqual(result.output, validateAnswer(validOutput(evidence), evidence));
  assert.equal(result.artifacts.directory, runDirectory);
});

test("runHarnessAnswer refuses evidence that is not v1 answer evidence", async (t) => {
  const dir = await temporary(t);
  const runDirectory = join(dir, "run");
  await mkdir(runDirectory);
  const good = fixtureEvidence();
  const check = (evidence, code = "INVALID_CONTEXT") => assert.rejects(runHarnessAnswer({ evidence, runDirectory }, assert.fail), { code });
  await check(null);
  await check({ v: 1 });
  await check({ ...good, v: 2 });
  await check({ ...good, date: 20261211 });
  await check({ ...good, lineId: null });
  await check({ ...good, stocks: {} });
  await check({ ...good, events: null });
  await check({ ...good, news: "x" });
  await check({ ...good, news: ["a".repeat(256 * 1024)] });
  await assert.rejects(runHarnessAnswer({ evidence: good, runDirectory, model: "other" }, assert.fail), { code: "INVALID_MODEL" });
  await assert.rejects(runHarnessAnswer({ evidence: good, runDirectory, timeoutMs: 180001 }, assert.fail), { code: "INVALID_TIMEOUT" });
  await assert.rejects(runHarnessAnswer({ evidence: good, runDirectory, timeoutMs: 600000 }, assert.fail), { code: "INVALID_TIMEOUT" });
  await assert.rejects(runHarnessAnswer({ evidence: good, runDirectory }, assert.fail), { code: "RUN_DIRECTORY_EXISTS" });
});

test("a submission that fails the check is fed back with its category", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  await assert.rejects(runHarnessAnswer({ evidence, runDirectory: join(dir, "bad") }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = { signal: new AbortController().signal, concludeTurn: assert.fail };
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    const send = (output) => submit.execute({ output: typeof output === "string" ? output : JSON.stringify(output) }, e);
    const rule = validOutput(evidence);
    rule.stocks[0].identity = "总龙";
    rule.stocks[0].basis = [{ event: evOf(evidence, A, "firstBoard"), text: "首板" }];
    await assert.rejects(send(rule), (error) => error.category === "RULE" && error.code === "INVALID_ANALYSIS" && error.message.startsWith("[RULE] "));
    const reference = validOutput(evidence);
    reference.stocks[0].basis[0].event = "e99";
    await assert.rejects(send(reference), (error) => error.category === "REFERENCE" && error.message.startsWith("[REFERENCE] "));
    await assert.rejects(send("not json"), { category: "SCHEMA" });
    const link = validOutput(evidence);
    link.conclusion = "见 http://example.invalid";
    await assert.rejects(send(link), { category: "TEXT" });
    return { ...completed, metrics: { ...completed.metrics, submitted: false } };
  }), { code: "HARNESS_INCOMPLETE" });
  await assert.rejects(stat(join(dir, "bad", "output.json")), { code: "ENOENT" });
});

// The shape the pinned model gave a large line (人形机器人·物理AI on 2026-12-16, 38 KB of evidence and rules):
// a tool result reaches it at most 10,000 tokens a response, so the reads took five responses, the
// submission was the sixth and the closing reply the seventh. Three tool calls, as always.
test("a turn that pages through a large line's evidence fits the budget", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  const result = await runHarnessAnswer({ evidence, runDirectory: join(dir, "paged") }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await submit.execute({ output: JSON.stringify(validOutput(evidence)) }, e);
    return { ...completed, metrics: { ...completed.metrics, steps: 7 } };
  });
  assert.deepEqual(result.output, validateAnswer(validOutput(evidence), evidence));
  assert.equal(result.harness.steps, 7);
});

test("the host re-checks the submission with its own copy of the evidence", async (t) => {
  const dir = await temporary(t);
  for (const [label, change, code] of [
    ["steps", { metrics: { ...completed.metrics, steps: 9 } }, "HARNESS_BUDGET_EXCEEDED"],
    ["calls", { metrics: { ...completed.metrics, toolCalls: 11 } }, "HARNESS_BUDGET_EXCEEDED"],
    ["failed", { exitCode: 1 }, "HARNESS_INCOMPLETE"],
    ["aborted", {}, "ABORTED"],
    ["changed", {}, "INVALID_ANALYSIS"],
  ]) {
    const evidence = fixtureEvidence();
    const runDirectory = join(dir, label);
    const controller = new AbortController();
    await assert.rejects(runHarnessAnswer({ evidence, runDirectory, signal: controller.signal }, async (turn) => {
      const [readEvidence, readRules, submit] = turn.tools;
      const e = exec();
      await readEvidence.execute({}, e);
      await readRules.execute({}, e);
      await submit.execute({ output: JSON.stringify(validOutput(evidence)) }, e);
      if (label === "aborted") controller.abort();
      if (label === "changed") evidence.stocks.pop();
      return { ...completed, ...change };
    }), { code });
    await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
  }
});

test("a copied format example is refused", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence({ stocks: 1 });
  const runDirectory = join(dir, "copy");
  await assert.rejects(runHarnessAnswer({ evidence, runDirectory }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    const { formatExample } = JSON.parse(await readRules.execute({}, e));
    await assert.rejects(submit.execute({ output: JSON.stringify(formatExample) }, e), { category: "TEXT", code: "INVALID_ANALYSIS" });
    assert.equal(e.concluded, false);
    // With its own sentences the same shape passes the check.
    const own = structuredClone(formatExample);
    own.stocks[0].basis[0].text = "首板";
    own.stocks[0].watch = "明天再看";
    own.conclusion = "还要再看。";
    assert.equal(validateAnswer(own, evidence).stocks[0].stock, "s1");
    return completed;
  }), { code: "HARNESS_INCOMPLETE" });
});

test("evidence.json, output.json and harness.json are written to the run directory", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  const runDirectory = join(dir, "files");
  await runHarnessAnswer({ evidence, runDirectory }, async (turn) => {
    const [readEvidence, readRules, submit] = turn.tools;
    const e = exec();
    await readEvidence.execute({}, e);
    await readRules.execute({}, e);
    await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
    await submit.execute({ output: JSON.stringify(validOutput(evidence)) }, e);
    return completed;
  });
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")), JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "output.json"), "utf8")), validateAnswer(validOutput(evidence), evidence));
  for (const file of ["evidence.json", "output.json", "harness.json"]) assert.equal((await stat(join(runDirectory, file))).mode & 0o777, 0o600);
  const harness = JSON.parse(await readFile(join(runDirectory, "harness.json"), "utf8"));
  assert.equal(harness.sessionId, "test-session");
  assert.equal(harness.steps, 3);
  assert.equal(harness.toolCalls, 3);
  assert.equal(typeof harness.startedAt, "string");
  assert.equal(typeof harness.completedAt, "string");
});

test("a format example that cannot be built falls back to an empty one instead of failing the turn", () => {
  const evidence = fixtureEvidence();
  // The example's own check throws (an event list it cannot read): the turn still gets its tools.
  Object.defineProperty(evidence, "events", { value: { find() { throw new TypeError("broken events"); } }, enumerable: true });
  const preset = answerPreset(evidence);
  const rules = JSON.parse(preset.reads.find(([name]) => name === "read_answer_rules")[2]);
  assert.deepEqual(rules.formatExample, {});
  assert.deepEqual(rules.instructions, ANSWER_HINT);
});

test("the lessons are asked for in the rules and shown in the format example, whose copy is refused", () => {
  const rulesOf = (evidence) => JSON.parse(answerPreset(evidence).reads.find(([name]) => name === "read_answer_rules")[2]);
  const plain = fixtureEvidence();
  assert.equal(Object.hasOwn(rulesOf(plain).formatExample, "lessons"), false);
  assert.equal(JSON.stringify(rulesOf(fixtureEvidence({ lessonsFor: [] }))), JSON.stringify(rulesOf(plain)));

  const evidence = fixtureEvidence({ stocks: 1, lessonsFor: ["example-1"] });
  const rules = rulesOf(evidence);
  assert.equal(rules.instructions, answerHintOf(evidence));
  assert.match(rules.instructions, /要写的例子：x1。$/);
  assert.deepEqual(rules.formatExample, buildFormatExample(evidence));
  assert.deepEqual(rules.formatExample.lessons, [{ example: "x1", rule: EXAMPLE_TEXT, same: null, against: [] }]);
  assert.throws(() => validateAnswer(rules.formatExample, evidence), { category: "TEXT" });
  // The lesson's sentence alone, copied, is refused too.
  const own = structuredClone(rules.formatExample);
  own.stocks[0].basis[0].text = "首板";
  own.stocks[0].watch = "明天再看";
  own.conclusion = "还要再看。";
  assert.throws(() => validateAnswer(own, evidence), { category: "TEXT", message: /格式示例/ });
  own.lessons[0].rule = "没带出别人的，判跟风。";
  assert.equal(validateAnswer(own, evidence).lessons[0].rule, "没带出别人的，判跟风。");
});

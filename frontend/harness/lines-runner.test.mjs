import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateNaming, NAMING_HINT, EXAMPLE_WHY } from "../line-naming.mjs";
import { runHarnessLines } from "./runner.mjs";

// Shaped like buildNamingEvidence's result (line-naming.mjs).
const fixtureEvidence = () => ({
  v: 1,
  date: "2026-12-14",
  at: "2026-12-14 15:05",
  candidates: [
    {
      id: "c1",
      tag: "商业航天",
      limitUpCount: 5,
      members: [
        { symbol: "sz002000", name: "测试一", streak: 3, reasons: ["商业航天", "卫星互联网"] },
        { symbol: "sh600000", name: "测试二", streak: 1, reasons: ["商业航天"] },
      ],
    },
    {
      id: "c2",
      tag: "国企改革",
      limitUpCount: 3,
      members: [{ symbol: "sh600001", name: "测试三", streak: 1, reasons: ["国企改革"] }],
    },
  ],
  lines: [
    {
      id: "l:L1",
      lineId: "L1",
      name: "商业航天",
      catalyst: "火箭发射",
      pending: false,
      tags: ["商业航天"],
      recent: [{ date: "2026-12-12", limitUps: 4 }],
    },
  ],
  news: [
    {
      id: "n1",
      time: "2026-12-14 08:30",
      source: "测试来源",
      title: "测试消息",
      summary: "测试摘要",
      url: null,
    },
  ],
  rules: ["拿不准时判成新线。"],
});

const validOutput = () => ({
  candidates: [
    {
      id: "c1",
      decision: "continues",
      lineId: "L1",
      tags: ["商业航天", "卫星互联网"],
      why: "和已有的商业航天是同一个题材。",
      evidence: ["c1", "l:L1"],
    },
    { id: "c2", decision: "generic", why: "标签太泛。", evidence: ["c2"] },
  ],
  merges: [],
  renames: [],
});

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-lines-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const completed = {
  exitCode: 0,
  turnEnd: "completed",
  sessionId: "test-session",
  metrics: { steps: 3, toolCalls: 3, submitted: true },
  events: [{ type: "tool_call", tool: "submit_lines" }],
};

async function submit(turn, evidence) {
  assert.deepEqual(turn.tools.map((tool) => tool.name), ["read_lines_evidence", "read_lines_rules", "submit_lines"]);
  const [readEvidence, readRules, submitLines] = turn.tools;
  const exec = {
    signal: new AbortController().signal,
    concluded: false,
    concludeTurn() { this.concluded = true; },
  };
  const send = (output) => submitLines.execute({ output: JSON.stringify(output) }, exec);
  await assert.rejects(send(validOutput()), /先读取/);
  assert.equal(await readEvidence.execute({}, exec), JSON.stringify(evidence));
  await assert.rejects(send(validOutput()), /先读取/);
  const rules = JSON.parse(await readRules.execute({}, exec));
  assert.deepEqual(rules.rules, evidence.rules);
  assert.equal(rules.instructions, NAMING_HINT);
  assert.match(rules.formatExampleUsage, /不是答案/);
  if (evidence.candidates.length) {
    const oneCandidate = { ...evidence, candidates: evidence.candidates.slice(0, 1) };
    const example = rules.formatExample;
    assert.deepEqual(example.candidates.map((c) => c.id), ["c1"]);
    assert.deepEqual(example.candidates[0].evidence, ["c1"]);
    assert.equal(example.candidates[0].why, EXAMPLE_WHY);
    assert.throws(() => validateNaming(example, oneCandidate), { category: "TEXT" });
    const ownReason = { ...example, candidates: [{ ...example.candidates[0], why: "自己的理由" }] };
    assert.equal(validateNaming(ownReason, oneCandidate).candidates[0].id, "c1");
    if (evidence.candidates.length === 1) {
      await assert.rejects(send(example), { category: "TEXT", code: "INVALID_ANALYSIS" });
      assert.equal(exec.concluded, false);
      return;
    }
  } else {
    assert.deepEqual(validateNaming(rules.formatExample, evidence), { candidates: [], merges: [], renames: [] });
  }
  const output = evidence.candidates.length ? validOutput() : rules.formatExample;
  const answer = JSON.parse(await send(output));
  assert.equal(answer.accepted, true);
  assert.equal(exec.concluded, true);
  await assert.rejects(readRules.execute({}, exec), /already submitted/);
}

test("Codex gets only the lines tools, with frozen evidence and a checked format example", async (t) => {
  const dir = await temporary(t);
  for (const count of [0, 1, 2]) {
    const evidence = fixtureEvidence();
    evidence.candidates = evidence.candidates.slice(0, count);
    const runDirectory = join(dir, String(count));
    const seen = [];
    const promise = runHarnessLines({ evidence, runDirectory, onEvent: (event) => seen.push(event) }, async (turn) => {
      assert.equal(turn.maxSteps, 8);
      assert.equal(turn.maxToolCalls, 10);
      assert.equal(turn.timeoutMs, 180000);
      assert.equal(Object.hasOwn(turn, "maxStepOutputTokens"), false, "the runtime's default per-step output cap");
      assert.match(turn.instructions, /只使用本次工具提供的冻结证据/);
      assert.match(turn.task, /submit_lines/);
      assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
      assert.equal((await stat(join(runDirectory, "evidence.json"))).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")), evidence);
      await submit(turn, evidence);
      await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
      turn.onEvent(completed.events[0]);
      return completed;
    });
    if (count === 1) {
      // The runtime cannot claim a submission when the host refused the example.
      await assert.rejects(promise, { code: "HARNESS_INCOMPLETE" });
      await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
      continue;
    }
    const result = await promise;
    const expected = count ? validOutput() : { candidates: [], merges: [], renames: [] };
    assert.deepEqual(result.output, validateNaming(expected, evidence));
    assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "output.json"), "utf8")), result.output);
    assert.equal(result.artifacts.directory, runDirectory);
    assert.deepEqual(result.events, seen);
    assert.equal(result.harness.model, "gpt-6.3-astra");
    assert.equal(result.harness.reasoningEffort, "ultra");
    assert.equal(result.harness.toolCalls, 3);
    assert.equal(result.harness.sessionId, "test-session");
    assert.equal(result.harness.steps, 3);
  }
});

test("a bad submission gives the model a classified rejection but produces no output", async (t) => {
  const dir = await temporary(t);
  const runDirectory = join(dir, "bad");
  await assert.rejects(runHarnessLines({ evidence: fixtureEvidence(), runDirectory }, async (turn) => {
    const [readEvidence, readRules, submitLines] = turn.tools;
    const exec = { signal: new AbortController().signal, concludeTurn: assert.fail };
    await readEvidence.execute({}, exec);
    await readRules.execute({}, exec);
    const send = (output) => submitLines.execute({ output }, exec);
    const bad = validOutput();
    bad.candidates[0].lineId = "L404";
    await assert.rejects(send(JSON.stringify(bad)), (error) =>
      error.category === "REFERENCE" && error.message.startsWith("[REFERENCE] ") && /L404/.test(error.message));
    await assert.rejects(send("not json"), { category: "SCHEMA", code: "INVALID_ANALYSIS" });
    const linked = validOutput();
    linked.candidates[1].why = "见 http://example.invalid";
    await assert.rejects(send(JSON.stringify(linked)), { category: "TEXT", code: "INVALID_ANALYSIS" });
    return { ...completed, metrics: { ...completed.metrics, submitted: false } };
  }), { code: "HARNESS_INCOMPLETE" });
  await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
});

// Both naming rounds of 2026-12-17 (网络安全 waiting for a name) had this shape: five responses of
// reading the paged evidence, the submission on the sixth, the closing reply the seventh.
test("a naming turn that pages through its evidence fits the budget", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  const result = await runHarnessLines({ evidence, runDirectory: join(dir, "paged") }, async (turn) => {
    await submit(turn, evidence);
    return { ...completed, metrics: { ...completed.metrics, steps: 7 } };
  });
  assert.equal(result.harness.steps, 7);
});

test("fail closed on over-budget, unconfirmed, interrupted, or changed-evidence turns", async (t) => {
  const dir = await temporary(t);
  for (const [label, change, code] of [
    ["steps", { metrics: { ...completed.metrics, steps: 9 } }, "HARNESS_BUDGET_EXCEEDED"],
    ["calls", { metrics: { ...completed.metrics, toolCalls: 11 } }, "HARNESS_BUDGET_EXCEEDED"],
    ["failed", { exitCode: 1 }, "HARNESS_INCOMPLETE"],
    ["unconfirmed", { turnEnd: null }, "HARNESS_INCOMPLETE"],
    ["aborted", {}, "ABORTED"],
    ["changed", {}, "INVALID_ANALYSIS"],
  ]) {
    const evidence = fixtureEvidence();
    const runDirectory = join(dir, label);
    const controller = new AbortController();
    await assert.rejects(runHarnessLines({ evidence, runDirectory, signal: controller.signal }, async (turn) => {
      await submit(turn, evidence);
      if (label === "aborted") controller.abort();
      if (label === "changed") evidence.candidates.pop();
      return { ...completed, ...change };
    }), { code });
    await assert.rejects(stat(join(runDirectory, "output.json")), { code: "ENOENT" });
  }
});

test("refuse a bad deadline, bad evidence, a used run directory, or a cancelled run", async (t) => {
  const dir = await temporary(t);
  const runDirectory = join(dir, "run");
  await mkdir(runDirectory);
  const check = (overrides, code) => assert.rejects(
    runHarnessLines({ evidence: fixtureEvidence(), runDirectory, ...overrides }, assert.fail), { code });
  await check({ timeoutMs: 180001 }, "INVALID_TIMEOUT");
  await check({ timeoutMs: 600000 }, "INVALID_TIMEOUT");
  await check({ signal: AbortSignal.abort() }, "ABORTED");
  await check({ evidence: { v: 1 } }, "INVALID_CONTEXT");
  await check({ evidence: { ...fixtureEvidence(), news: ["a".repeat(256 * 1024)] } }, "INVALID_CONTEXT");
  await check({ model: "other" }, "INVALID_MODEL");
  await check({}, "RUN_DIRECTORY_EXISTS");
});

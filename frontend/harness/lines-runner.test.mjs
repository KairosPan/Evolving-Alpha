import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { validateNaming, NAMING_HINT, EXAMPLE_WHY } from "../line-naming.mjs";
import {
  HARNESS_VERSION,
  resolveHarnessRuntime,
  prepareHarnessLines,
  runHarnessLines,
  safeHarnessEvent,
  LINES_TOOLS,
} from "./runner.mjs";
import { apply } from "./lines-plugin.mjs";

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

// The plugin reads its run directory and runtime from the environment, as in the child process.
function pluginEnvironment(t, directory, packagePath) {
  const priorDirectory = process.env.LUNHUI_RUN_DIRECTORY;
  const priorPackage = process.env.LUNHUI_DSH_PACKAGE;
  process.env.LUNHUI_RUN_DIRECTORY = directory;
  process.env.LUNHUI_DSH_PACKAGE = packagePath;
  t.after(() => {
    if (priorDirectory === undefined) delete process.env.LUNHUI_RUN_DIRECTORY;
    else process.env.LUNHUI_RUN_DIRECTORY = priorDirectory;
    if (priorPackage === undefined) delete process.env.LUNHUI_DSH_PACKAGE;
    else process.env.LUNHUI_DSH_PACKAGE = priorPackage;
  });
}

async function loadPlugin(t, evidence = fixtureEvidence()) {
  const dir = await temporary(t);
  await writeFile(join(dir, "evidence.json"), JSON.stringify(evidence));
  const runtime = await resolveHarnessRuntime();
  pluginEnvironment(t, dir, runtime.packagePath);
  const tools = new Map(),
    hooks = new Map();
  let guard;
  const state = { concluded: false };
  await apply({
    on: (name, listener) => hooks.set(name, listener),
    tools: {
      register: (definition) => tools.set(definition.name, definition),
      guard: (value) => {
        guard = value;
      },
    },
  });
  const exec = {
    signal: new AbortController().signal,
    concludeTurn: () => {
      state.concluded = true;
    },
  };
  return { dir, tools, hooks, guard, exec, state, evidence };
}

test("official launcher mounts the lines tools and refuses a request without credentials", async (t) => {
  const dir = await temporary(t);
  const prepared = await prepareHarnessLines({
    evidence: fixtureEvidence(),
    runDirectory: join(dir, "run"),
  });
  assert.equal(prepared.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(prepared.env.DSH_TELEMETRY_DISABLED, "1");
  assert.equal((await stat(prepared.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(prepared.directory, "evidence.json"))).mode & 0o777, 0o600);
  const patch = await readFile(join(prepared.profile, "cordis.patch.yml"), "utf8");
  assert.match(patch, /lines-plugin\.mjs/);
  for (const name of [
    "dsh-base",
    "dsh-tool-bash",
    "dsh-plugin-manager",
    "dsh-session-log-deepseek",
    "dsh-plugin-package-inventory-deepseek",
    "dsh-mcp-client",
  ])
    assert.equal(patch.includes(`'@deepseek-ai/${name}'`), false);
  const { exit, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [prepared.runtime.cliPath, "--profile", "lunhui-lines", "--json", "Local bootstrap test without credentials."],
      { cwd: prepared.directory, env: prepared.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Bootstrap timed out"));
    }, 10000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exit) => {
      clearTimeout(timer);
      resolve({ exit, stdout, stderr });
    });
  });
  assert.equal(exit, 1);
  assert.match(stderr, /MISSING_CREDENTIAL/);
  assert.doesNotMatch(stderr, /did not activate|disabling profile plugin/);
  assert.match(stdout, /"type":"session"/);
  const ready = JSON.parse(await readFile(join(prepared.directory, "plugin-ready.json"), "utf8"));
  assert.deepEqual(ready.tools, ["read_lines_evidence", "read_lines_rules", "submit_lines"]);
});

test("the real plugin registers three tools and writes plugin-ready.json", async (t) => {
  const { dir, tools, guard } = await loadPlugin(t);
  assert.deepEqual([...tools.keys()], ["read_lines_evidence", "read_lines_rules", "submit_lines"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "plugin-ready.json"), "utf8")), {
    plugin: "lunhui-readonly-lines",
    tools: ["read_lines_evidence", "read_lines_rules", "submit_lines"],
    maxSteps: 6,
    maxToolCalls: 10,
  });
  assert.match(guard({ name: "bash" }), /allowlist/);
  assert.match(guard({ name: "submit_analysis" }), /allowlist/);
});

test("the read tools give the frozen evidence and the rules with a checked format example", async (t) => {
  const { dir, tools, exec, evidence } = await loadPlugin(t);
  assert.equal(await tools.get("read_lines_evidence").execute({}, exec), await readFile(join(dir, "evidence.json"), "utf8"));
  const rules = JSON.parse(await tools.get("read_lines_rules").execute({}, exec));
  assert.deepEqual(rules.rules, evidence.rules);
  assert.equal(rules.instructions, NAMING_HINT);
  // The example uses only ids from this round's evidence and is itself well-formed for its one candidate.
  assert.deepEqual(rules.formatExample.candidates.map((c) => c.id), ["c1"]);
  assert.deepEqual(rules.formatExample.candidates[0].evidence, ["c1"]);
  // Its shape is legal for its one candidate; only the placeholder reason is refused.
  assert.equal(rules.formatExample.candidates[0].why, EXAMPLE_WHY);
  const oneCandidate = { ...evidence, candidates: evidence.candidates.slice(0, 1) };
  const ownReason = { ...rules.formatExample, candidates: [{ ...rules.formatExample.candidates[0], why: "自己的理由" }] };
  assert.equal(validateNaming(ownReason, oneCandidate).candidates[0].id, "c1");
  assert.throws(() => validateNaming(rules.formatExample, oneCandidate), { category: "TEXT" });
  assert.match(rules.formatExampleUsage, /不是答案/);
  const metrics = JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.equal(metrics.toolCalls, 0); // counted by the guard, not by the tool
  assert.equal(metrics.submitted, false);
});

test("an empty candidate list still gives a well-formed example", async (t) => {
  const evidence = { ...fixtureEvidence(), candidates: [] };
  const { tools, exec } = await loadPlugin(t, evidence);
  const rules = JSON.parse(await tools.get("read_lines_rules").execute({}, exec));
  assert.deepEqual(validateNaming(rules.formatExample, evidence), { candidates: [], merges: [], renames: [] });
});

test("in a one-candidate round, copying the format example verbatim is refused", async (t) => {
  const evidence = { ...fixtureEvidence(), candidates: fixtureEvidence().candidates.slice(0, 1) };
  const { dir, tools, exec, state } = await loadPlugin(t, evidence);
  await tools.get("read_lines_evidence").execute({}, exec);
  const { formatExample } = JSON.parse(await tools.get("read_lines_rules").execute({}, exec));
  await assert.rejects(
    tools.get("submit_lines").execute({ output: JSON.stringify(formatExample) }, exec),
    (error) => error.message.startsWith("[TEXT] ") && /照抄了格式示例/.test(error.message),
  );
  assert.equal(state.concluded, false);
  await assert.rejects(stat(join(dir, "output.json")), { code: "ENOENT" });
});

test("submit_lines refuses before both reads, and answers a bad output with its category", async (t) => {
  const { dir, tools, exec, state } = await loadPlugin(t);
  await assert.rejects(
    tools.get("submit_lines").execute({ output: JSON.stringify(validOutput()) }, exec),
    /先读/,
  );
  await tools.get("read_lines_evidence").execute({}, exec);
  await tools.get("read_lines_rules").execute({}, exec);
  const bad = validOutput();
  bad.candidates[0].lineId = "L404";
  await assert.rejects(
    tools.get("submit_lines").execute({ output: JSON.stringify(bad) }, exec),
    (error) => error.message.startsWith("[REFERENCE] ") && /L404/.test(error.message),
  );
  await assert.rejects(tools.get("submit_lines").execute({ output: "not json" }, exec), (error) =>
    error.message.startsWith("[SCHEMA] "),
  );
  const linked = validOutput();
  linked.candidates[1].why = "见 http://example.invalid";
  await assert.rejects(tools.get("submit_lines").execute({ output: JSON.stringify(linked) }, exec), (error) =>
    error.message.startsWith("[TEXT] "),
  );
  assert.equal(state.concluded, false);
  await assert.rejects(stat(join(dir, "output.json")), { code: "ENOENT" });
  const metrics = JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.deepEqual(metrics.validationRejections, ["REFERENCE", "SCHEMA", "TEXT"]);
  assert.equal(JSON.stringify(metrics).includes("example.invalid"), false);
});

test("a good output writes output.json and ends the turn; nothing runs after it", async (t) => {
  const { dir, tools, guard, exec, state, evidence } = await loadPlugin(t);
  await tools.get("read_lines_evidence").execute({}, exec);
  await tools.get("read_lines_rules").execute({}, exec);
  const answer = JSON.parse(await tools.get("submit_lines").execute({ output: JSON.stringify(validOutput()) }, exec));
  assert.equal(answer.accepted, true);
  assert.equal(state.concluded, true);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, "output.json"), "utf8")),
    validateNaming(validOutput(), evidence),
  );
  await assert.rejects(stat(join(dir, "output.pending.json")), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(join(dir, "metrics.json"), "utf8")).submitted, true);
  assert.match(guard({ name: "read_lines_rules" }), /already submitted/);
});

test("budget: six model steps and ten tool calls", async (t) => {
  const { hooks, guard } = await loadPlugin(t);
  for (let i = 0; i < 6; i++) await hooks.get("agent/pre-step")({}, async () => ({ kind: "enter" }));
  await assert.rejects(hooks.get("agent/pre-step")({}, async () => ({})), /STEP_BUDGET/);
  for (let i = 0; i < 10; i++) assert.equal(guard({ name: "read_lines_evidence" }), undefined);
  assert.match(guard({ name: "read_lines_evidence" }), /TOOL_BUDGET/);
});

test("only the lines tool names cross the event boundary for a lines run", () => {
  assert.deepEqual(LINES_TOOLS, ["read_lines_evidence", "read_lines_rules", "submit_lines"]);
  assert.deepEqual(safeHarnessEvent({ type: "tool_call", tool: "submit_lines", input: { output: "x" } }, LINES_TOOLS), {
    type: "tool_call",
    tool: "submit_lines",
  });
  assert.equal(safeHarnessEvent({ type: "tool_call", tool: "submit_analysis" }, LINES_TOOLS), null);
  // The analysis run's projection is unchanged.
  assert.equal(safeHarnessEvent({ type: "tool_call", tool: "submit_lines" }), null);
});

test("refuse a missing key, a bad deadline, bad evidence, a used run directory, or a cancelled run", async (t) => {
  await assert.rejects(runHarnessLines({ evidence: fixtureEvidence(), apiKey: "" }), { code: "MISSING_CREDENTIAL" });
  await assert.rejects(runHarnessLines({ evidence: fixtureEvidence(), apiKey: "test-only", timeoutMs: 180001 }), {
    code: "INVALID_TIMEOUT",
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runHarnessLines({ evidence: fixtureEvidence(), apiKey: "test-only", signal: controller.signal }),
    { code: "ABORTED" },
  );
  const dir = await temporary(t);
  await assert.rejects(
    runHarnessLines({ evidence: { v: 1 }, apiKey: "test-only", runDirectory: join(dir, "bad") }),
    { code: "INVALID_CONTEXT" },
  );
  await assert.rejects(
    runHarnessLines({ evidence: fixtureEvidence(), apiKey: "test-only", runDirectory: join(dir, "x"), model: "other" }),
    { code: "INVALID_MODEL" },
  );
  const used = join(dir, "used");
  await mkdir(used);
  await assert.rejects(
    runHarnessLines({ evidence: fixtureEvidence(), apiKey: "test-only-never-sent", runDirectory: used }),
    { code: "RUN_DIRECTORY_EXISTS" },
  );
});

// A stand-in launcher, pinned like the official one, that plays back a finished turn without any model.
async function fakeLauncher(dir, body) {
  const root = join(dir, "fake-dsh");
  await mkdir(join(root, "lib"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: HARNESS_VERSION }));
  await writeFile(join(root, "lib/bin.js"), body);
  return join(root, "lib/bin.js");
}
const playback = (outputText, metrics) => `
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.LUNHUI_RUN_DIRECTORY;
if (!process.env.DEEPSEEK_API_KEY) process.exit(3);
writeFileSync(join(dir, "output.json"), ${JSON.stringify(outputText)});
writeFileSync(join(dir, "metrics.json"), ${JSON.stringify(JSON.stringify(metrics))});
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
say({ type: "session", sessionId: "fake-session" });
say({ type: "tool_call", tool: "submit_lines", input: { output: "MODEL_BODY_SENTINEL" } });
say({ type: "text", text: "MODEL_BODY_SENTINEL" });
say({ type: "status", phase: "turn_end", reason: "completed" });
`;

test("a finished turn returns the checked output, the counts and the run directory", async (t) => {
  const dir = await temporary(t);
  const evidence = fixtureEvidence();
  const dshCliPath = await fakeLauncher(
    dir,
    playback(JSON.stringify(validOutput()), { steps: 3, toolCalls: 3, submitted: true }),
  );
  const seen = [];
  const runDirectory = join(dir, "run");
  const result = await runHarnessLines({
    evidence,
    apiKey: "test-only-never-sent",
    runDirectory,
    dshCliPath,
    timeoutMs: 5000,
    onEvent: (event) => seen.push(event),
  });
  assert.deepEqual(result.output, validateNaming(validOutput(), evidence));
  assert.deepEqual(result.harness, { version: HARNESS_VERSION, model: "deepseek-flash", steps: 3, toolCalls: 3 });
  assert.equal(result.artifacts.directory, runDirectory);
  assert.deepEqual(
    result.events.map(({ type, phase, tool }) => ({ type, phase, tool })),
    [
      { type: "status", phase: "starting", tool: undefined },
      { type: "session", phase: undefined, tool: undefined },
      { type: "tool_call", phase: undefined, tool: "submit_lines" },
      { type: "status", phase: "turn_end", tool: undefined },
    ],
  );
  assert.deepEqual(seen, result.events);
  assert.equal(JSON.stringify(result.events).includes("MODEL_BODY_SENTINEL"), false);
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "events.json"), "utf8")), result.events);
  const harness = JSON.parse(await readFile(join(runDirectory, "harness.json"), "utf8"));
  assert.equal(harness.sessionId, "fake-session");
  assert.deepEqual(JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")), evidence);
});

test("an output that fails the check, or an over-budget turn, is not returned", async (t) => {
  const dir = await temporary(t);
  const bad = validOutput();
  bad.candidates.pop();
  await assert.rejects(
    runHarnessLines({
      evidence: fixtureEvidence(),
      apiKey: "test-only-never-sent",
      runDirectory: join(dir, "bad"),
      dshCliPath: await fakeLauncher(join(dir, "a"), playback(JSON.stringify(bad), { steps: 3, toolCalls: 3, submitted: true })),
      timeoutMs: 5000,
    }),
    { code: "INVALID_ANALYSIS" },
  );
  await assert.rejects(
    runHarnessLines({
      evidence: fixtureEvidence(),
      apiKey: "test-only-never-sent",
      runDirectory: join(dir, "over"),
      dshCliPath: await fakeLauncher(
        join(dir, "b"),
        playback(JSON.stringify(validOutput()), { steps: 7, toolCalls: 3, submitted: true }),
      ),
      timeoutMs: 5000,
    }),
    { code: "HARNESS_BUDGET_EXCEEDED" },
  );
});

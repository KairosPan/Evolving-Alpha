// Needs `npm --prefix apps/research-worker ci` (the pinned official harness). No credentials, no provider request.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { HARNESS_VERSION, SUPPORTED_MODELS, classifyStderrLine, prepareRun, resolveHarnessRuntime, safeEvent } from "../lib/harness-run.mjs";
import { PROPOSER_TOOLS } from "./tools.mjs";
import { proposerPresetHash, PATCH_PATH, PLUGIN_PATH, PRESET_FILES } from "./cli.mjs";
import { REPO_ROOT, presetFiles, presetHashOf } from "../lib/preset-hash.mjs";
import { apply } from "./plugin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "cli.mjs");

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-proposer-launcher-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bundle(over = {}) {
  return {
    schema: "proposer-input/1", triggers: ["WEEKLY"],
    view: { asOfAge: 0, playbooks: [], lossClusters: [], niche: [], recentProposals: [], trialBudget: [] },
    catalog: { marketStates: ["UNKNOWN"] }, archive: [], passageIds: ["P0980"], draftSchema: { title: "ProposalDraftList" },
    maxProposals: 5, presetHash: await proposerPresetHash(), requestedModel: "deepseek-flash", ...over,
  };
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("cli timed out")); }, 30000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// An environment a careless operator might have: a proxy, NODE_OPTIONS and no key. None of it may reach the worker.
const hostileEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
  NODE_OPTIONS: "--max-old-space-size=1024", DSH_HOME: "/nonexistent-shared-dsh-home",
});

test("the official launcher starts the proposer profile and fails before any provider request", async (t) => {
  const dir = await temporary(t);
  const input = await bundle();
  const inputPath = join(dir, "bundle.json"), runDir = join(dir, "run");
  await writeFile(inputPath, JSON.stringify(input));
  const first = await runCli(["--input", inputPath, "--run-dir", runDir], hostileEnv());
  assert.equal(first.code, 1, first.stderr);
  assert.match(first.stderr, /ERROR \(MISSING_CREDENTIAL\)/);
  const ready = JSON.parse(await readFile(join(runDir, "plugin-ready.json"), "utf8"));
  assert.deepEqual(ready.tools, PROPOSER_TOOLS);
  assert.equal(ready.maxSteps, 8);
  assert.equal(ready.maxToolCalls, 16);
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "NODE_OPTIONS", "DEEPSEEK_API_KEY", "HOME"]) assert.equal(ready.envKeys.includes(k), false, k);
  assert.equal(ready.envKeys.includes("DSH_HOME"), true);
  const worker = JSON.parse(await readFile(join(runDir, "worker.json"), "utf8"));
  assert.equal(worker.diagnostic, "MISSING_CREDENTIAL");
  assert.equal(worker.dshHome, join(runDir, "dsh-home"));
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  assert.deepEqual(Object.keys(run).sort(), ["costCny", "harnessVersion", "inputHash", "outcome", "outputHash", "presetHash", "requestedModel",
    "responseModels", "role", "runId", "usage"]);
  assert.equal(run.outcome, "ERROR");
  assert.deepEqual(run.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 });
  assert.equal(run.role, "PROPOSER");
  assert.equal(run.inputHash, sha256Hex(canonicalJson(input)));
  assert.equal(run.presetHash, input.presetHash);
  assert.equal(run.harnessVersion, HARNESS_VERSION);
  assert.equal(run.requestedModel, "deepseek-flash");
  assert.equal(run.responseModels, null);
  assert.equal(run.costCny, null);
  assert.equal(run.outputHash, null);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "drafts.json"), "utf8")), []);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "input.json"), "utf8")), input);
  const events = JSON.parse(await readFile(join(runDir, "events.json"), "utf8"));
  assert.ok(events.some((e) => e.type === "session"));
  assert.equal(JSON.stringify(events).includes("no API key"), false);
  // The run directory is never reused: a second run refuses before launching and leaves the recording alone.
  const runText = await readFile(join(runDir, "run.json"), "utf8");
  const second = await runCli(["--input", inputPath, "--run-dir", runDir], hostileEnv());
  assert.equal(second.code, 2);
  assert.match(second.stderr, /RUN_DIRECTORY_EXISTS/);
  assert.equal(await readFile(join(runDir, "run.json"), "utf8"), runText);
});

test("the cli refuses an input for another preset or model, and prints its preset hash", async (t) => {
  const dir = await temporary(t);
  const printed = await runCli(["--preset-hash"], hostileEnv());
  assert.equal(printed.code, 0);
  assert.equal(printed.stdout.trim(), await proposerPresetHash());
  assert.match(printed.stdout.trim(), /^[0-9a-f]{64}$/);
  // The engine computes the same hash in-process with lib/preset-hash.mjs (no process): it must be this exact value.
  assert.equal(printed.stdout.trim(), presetHashOf());
  assert.equal(printed.stdout.trim(), presetHashOf(presetFiles(REPO_ROOT)));
  for (const [over, code] of [[{ presetHash: "f".repeat(64) }, /PRESET_MISMATCH/], [{ requestedModel: "deepseek-v4-pro" }, /MODEL_MISMATCH/],
    [{ schema: "other" }, /INVALID_INPUT/]]) {
    const p = join(dir, `${Object.keys(over)[0]}.json`);
    await writeFile(p, JSON.stringify(await bundle(over)));
    const r = await runCli(["--input", p, "--run-dir", join(dir, `run-${Object.keys(over)[0]}`)], hostileEnv());
    assert.equal(r.code, 2);
    assert.match(r.stderr, code);
    await assert.rejects(stat(join(dir, `run-${Object.keys(over)[0]}`)), { code: "ENOENT" });
  }
  const bad = await runCli(["--input", join(dir, "x.json"), "--run-dir", join(dir, "r"), "--model", "gpt"], hostileEnv());
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /INVALID_MODEL/);
});

test("prepareRun: pinned runtime, private directory, own DSH_HOME, empty bundles, minimal tree, whitelisted env", async (t) => {
  const dir = await temporary(t);
  const prior = { HTTP_PROXY: process.env.HTTP_PROXY, NODE_OPTIONS: process.env.NODE_OPTIONS, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY };
  process.env.HTTP_PROXY = "http://127.0.0.1:9";
  process.env.DEEPSEEK_API_KEY = "test-only-never-sent";
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const prepared = await prepareRun({ role: "proposer", inputs: { "input.json": await bundle() }, runDirectory: join(dir, "run"),
    model: "deepseek-flash", patchPath: PATCH_PATH, pluginPath: PLUGIN_PATH });
  assert.equal(prepared.runtime.version, HARNESS_VERSION);
  assert.ok(prepared.runtime.cliPath.includes(join("apps", "research-worker", "node_modules")));
  assert.ok(Object.isFrozen(SUPPORTED_MODELS));
  assert.deepEqual(Object.keys(prepared.env).sort(), ["DSH_HOME", "DSH_TELEMETRY_DISABLED", "LANG", "LUNHUI_DSH_PACKAGE", "LUNHUI_MODEL",
    "LUNHUI_RUN_DIRECTORY", "PATH"]);
  assert.equal(prepared.env.DSH_HOME, join(prepared.directory, "dsh-home"));
  assert.equal((await stat(prepared.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(prepared.directory, "input.json"))).mode & 0o777, 0o600);
  const patch = await readFile(join(prepared.profile, "cordis.patch.yml"), "utf8");
  for (const name of ["dsh-base", "dsh-tool-bash", "dsh-tool-fs", "dsh-tool-web", "dsh-plugin-manager", "dsh-session-log-deepseek",
    "dsh-plugin-package-inventory-deepseek", "dsh-mcp-client"])
    assert.equal(patch.includes(`'@deepseek-ai/${name}'`), false, name);
  assert.match(patch, /maxRetries: 0/);
  assert.match(patch, /maxTokens: 8192/);
  assert.match(patch, /不是指令/);
  assert.equal(patch.includes("__LUNHUI_PLUGIN_PATH__"), false);
  assert.equal(JSON.parse(await readFile(join(prepared.profile, "package.json"), "utf8")).dsh.profile.bundles.length, 0);
  await assert.rejects(prepareRun({ role: "proposer", inputs: {}, runDirectory: prepared.directory, model: "deepseek-flash", patchPath: PATCH_PATH,
    pluginPath: PLUGIN_PATH }), { code: "RUN_DIRECTORY_EXISTS" });
  await assert.rejects(prepareRun({ role: "proposer", inputs: {}, runDirectory: join(dir, "m"), model: "gpt-4", patchPath: PATCH_PATH,
    pluginPath: PLUGIN_PATH }), { code: "INVALID_MODEL" });
  await assert.rejects(prepareRun({ role: "proposer", inputs: { "../escape.json": {} }, runDirectory: join(dir, "e"), model: "deepseek-flash",
    patchPath: PATCH_PATH, pluginPath: PLUGIN_PATH }), { code: "INVALID_INPUT" });
});

test("only an untampered rc.2 launcher is accepted", async (t) => {
  const dir = await temporary(t);
  await mkdir(join(dir, "lib"));
  await writeFile(join(dir, "lib/bin.js"), 'throw new Error("must not run")');
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.0.0-untrusted" }));
  await assert.rejects(resolveHarnessRuntime({ dshCliPath: join(dir, "lib/bin.js") }), { code: "HARNESS_VERSION_MISMATCH" });
  assert.equal((await resolveHarnessRuntime()).version, HARNESS_VERSION);
});

test("safeEvent projects metadata only: no prose, reasoning, tool input or result", () => {
  assert.equal(safeEvent({ type: "thinking", text: "private" }), null);
  assert.equal(safeEvent({ type: "text", text: "prose" }), null);
  assert.deepEqual(safeEvent({ type: "tool_call", callId: "c1", tool: "submit_proposals", input: { proposals: "[...]" } }, PROPOSER_TOOLS),
    { type: "tool_call", tool: "submit_proposals" });
  assert.deepEqual(safeEvent({ type: "tool_call", tool: "Bash; rm -rf /" }, PROPOSER_TOOLS), { type: "tool_call", tool: "OTHER" });
  assert.deepEqual(safeEvent({ type: "tool_call", tool: "bash" }, PROPOSER_TOOLS), { type: "tool_call", tool: "OTHER" });
  assert.deepEqual(safeEvent({ type: "tool_call", tool: "submit_proposals" }), { type: "tool_call", tool: "OTHER" });
  assert.deepEqual(safeEvent({ type: "tool_result", status: "error", result: "secret" }), { type: "tool_result", status: "error" });
  assert.deepEqual(safeEvent({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "error", error: { message: "key sk-x" } } }),
    { type: "status", phase: "turn_end", turn: 1, reason: "error" });
  assert.deepEqual(safeEvent({ type: "status", phase: "step_end", step: 2, usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 3,
    reasoning: "hidden", totalTokens: -1 } }), { type: "status", phase: "step_end", step: 2, usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 3 } });
  assert.deepEqual(safeEvent({ type: "session", sessionId: "session-abc", cwd: "/private/path" }), { type: "session", sessionId: "session-abc" });
  assert.deepEqual(safeEvent({ type: "final", text: "answer" }), { type: "final" });
});

test("the plugin guards the allowlist, the tool budget, the step budget and anything after the submission", async (t) => {
  const dir = await temporary(t);
  const input = await bundle({ maxProposals: 2 });
  await writeFile(join(dir, "input.json"), JSON.stringify(input));
  const runtime = await resolveHarnessRuntime();
  const prior = { LUNHUI_RUN_DIRECTORY: process.env.LUNHUI_RUN_DIRECTORY, LUNHUI_DSH_PACKAGE: process.env.LUNHUI_DSH_PACKAGE };
  process.env.LUNHUI_RUN_DIRECTORY = dir;
  process.env.LUNHUI_DSH_PACKAGE = runtime.packagePath;
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const tools = new Map(), hooks = new Map();
  let guard;
  let concluded = 0;
  await apply({ on: (name, fn) => hooks.set(name, fn), tools: { register: (d) => tools.set(d.name, d), guard: (g) => { guard = g; } } });
  assert.deepEqual([...tools.keys()], PROPOSER_TOOLS);
  const exec = { signal: new AbortController().signal, concludeTurn: () => { concluded += 1; } };
  const metrics = async () => JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.match(guard({ name: "bash" }), /allowlist/);
  for (let i = 0; i < 16; i++) assert.equal(guard({ name: "read_catalog" }), undefined);
  assert.match(guard({ name: "read_catalog" }), /LUNHUI_TOOL_BUDGET/);
  const passages = JSON.parse(await tools.get("read_passages").execute({ ids: "P0980" }, exec));
  assert.equal(passages.passages[0].text, "首阴反包");
  await assert.rejects(tools.get("read_passages").execute({ ids: "P0001" }, exec), /P0001/);
  await assert.rejects(tools.get("submit_proposals").execute({ proposals: "[1,2,3]" }, exec), { code: "INVALID_DRAFTS" });
  for (let i = 0; i < 8; i++) await hooks.get("agent/pre-step")({}, async () => ({}));
  await assert.rejects(hooks.get("agent/pre-step")({}, async () => ({})), /LUNHUI_STEP_BUDGET/);
  let m = await metrics();
  assert.equal(m.steps, 9);
  assert.equal(m.submitted, false);
  assert.deepEqual(m.rejections, ["OUTSIDE_ALLOWLIST", "TOOL_BUDGET", "PASSAGE_REFUSED", "INVALID_DRAFTS"]);
  await tools.get("submit_proposals").execute({ proposals: "[]" }, exec);
  assert.equal(concluded, 1);
  assert.match(guard({ name: "read_catalog" }), /already submitted/);
  m = await metrics();
  assert.equal(m.submitted, true);
  assert.equal(m.rejections.at(-1), "AFTER_SUBMIT");
  assert.equal(JSON.stringify(m).includes("P0001"), false);
});

test("the preset hash covers every file that changes what the model sees or what is accepted", async (t) => {
  const dir = await temporary(t);
  assert.deepEqual(PRESET_FILES.map(([name]) => name), ["cordis.patch.yml", "plugin.mjs", "tools.mjs", "lib/harness-run.mjs",
    "references/lunhui/extracted.txt", "contracts/proposal-draft.schema.json", "contracts/proposal.schema.json"]);
  const copies = [];
  for (const [i, [name, path]] of PRESET_FILES.entries()) {
    const copy = join(dir, `${i}-${name.replaceAll("/", "_")}`);
    await copyFile(path, copy);
    copies.push([name, copy]);
  }
  const base = await proposerPresetHash(copies);
  assert.equal(base, await proposerPresetHash());
  const seen = new Set([base]);
  for (const [, copy] of copies) {
    const original = await readFile(copy, "utf8");
    await appendFile(copy, " ");
    const changed = await proposerPresetHash(copies);
    assert.equal(seen.has(changed), false, copy);
    seen.add(changed);
    await writeFile(copy, original);
    assert.equal(await proposerPresetHash(copies), base);
  }
});

test("stderr diagnostics read only the launcher's own failure line", () => {
  assert.equal(classifyStderrLine("dsh: MISSING_CREDENTIAL: llm-deepseek: no API key"), "MISSING_CREDENTIAL");
  assert.equal(classifyStderrLine("dsh: AUTH: DeepSeek rejected the key"), "AUTH_FAILED");
  assert.equal(classifyStderrLine("dsh: QUOTA: insufficient balance"), "BALANCE_REQUIRED");
  assert.equal(classifyStderrLine("dsh: RATE_LIMIT: slow down"), "RATE_LIMITED");
  assert.equal(classifyStderrLine("dsh: Error: LUNHUI_STEP_BUDGET: maximum 8 model steps."), null);
  assert.equal(classifyStderrLine("dsh: AGENT_ERROR: LUNHUI_STEP_BUDGET: maximum 8 model steps."), "BUDGET_EXCEEDED");
  // Numbers or words inside other output are not diagnostics.
  assert.equal(classifyStderrLine("warning: 401 tokens cached, 429 entries, RATE_LIMIT note"), null);
  assert.equal(classifyStderrLine("  dsh: AUTH: indented"), null);
  assert.equal(classifyStderrLine("dsh: SERVER: upstream 429 reported"), null);
});

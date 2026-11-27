// Needs `npm --prefix apps/research-worker ci` (the pinned official harness). No credentials, no provider request.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { HARNESS_VERSION, resolveHarnessRuntime } from "../lib/harness-run.mjs";
import { REVIEWER_PRESET_FILE_PATHS, reviewerPresetFiles, reviewerPresetHashOf } from "../lib/preset-hash.mjs";
import { REVIEWER_TOOLS, reviewerPersona } from "./tools.mjs";
import { REVIEWER_PRESET_FILES, reviewerPresetHash } from "./cli.mjs";
import { apply } from "./plugin.mjs";
import { config, snapshot } from "./fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "cli.mjs");

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-reviewer-launcher-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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

// A careless operator's environment: a proxy, NODE_OPTIONS, a shared DSH_HOME, another model and no key.
const hostileEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9",
  NODE_OPTIONS: "--max-old-space-size=1024", DSH_HOME: "/nonexistent-shared-dsh-home", LUNHUI_MODEL: "deepseek-v4-pro",
});

const agentConfigHash = (c) => sha256Hex(canonicalJson(c));

test("the official launcher starts the reviewer profile and fails before any provider request", async (t) => {
  const dir = await temporary(t);
  const cfg = config({ tools: ["read_review_batch", "submit_reviews"], maxSteps: 3, maxToolCalls: 5 });
  const snap = snapshot();
  const snapshotPath = join(dir, "snapshot.json"), configPath = join(dir, "agent-config.json"), runDir = join(dir, "run");
  await writeFile(snapshotPath, JSON.stringify(snap));
  await writeFile(configPath, JSON.stringify(cfg));
  const first = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv());
  assert.equal(first.code, 1, first.stderr);
  assert.match(first.stderr, /ERROR \(MISSING_CREDENTIAL\)/);
  const ready = JSON.parse(await readFile(join(runDir, "plugin-ready.json"), "utf8"));
  assert.deepEqual(ready.tools, cfg.tools);
  assert.equal(ready.maxSteps, 3);
  assert.equal(ready.maxToolCalls, 5);
  assert.equal(ready.model, "deepseek-flash");
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "NODE_OPTIONS", "DEEPSEEK_API_KEY", "HOME"]) assert.equal(ready.envKeys.includes(k), false, k);
  assert.equal(ready.envKeys.includes("DSH_HOME"), true);
  const worker = JSON.parse(await readFile(join(runDir, "worker.json"), "utf8"));
  assert.equal(worker.diagnostic, "MISSING_CREDENTIAL");
  assert.equal(worker.dshHome, join(runDir, "dsh-home"));
  assert.equal(worker.agentConfigHash, agentConfigHash(cfg));
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  assert.deepEqual(Object.keys(run).sort(), ["costCny", "harnessVersion", "inputHash", "outcome", "outputHash", "presetHash", "requestedModel",
    "responseModels", "role", "runId", "usage"]);
  assert.equal(run.role, "AGENT");
  assert.equal(run.outcome, "ERROR");
  assert.equal(run.inputHash, sha256Hex(canonicalJson(snap)));
  assert.equal(run.presetHash, reviewerPresetHashOf(agentConfigHash(cfg)));
  assert.equal(run.harnessVersion, HARNESS_VERSION);
  assert.equal(run.requestedModel, "deepseek-flash");
  assert.equal(run.responseModels, null);
  assert.equal(run.costCny, null);
  assert.equal(run.outputHash, null);
  assert.deepEqual(run.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 });
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "reviews.json"), "utf8")), []);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "input.json"), "utf8")), snap);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "config.json"), "utf8")), cfg);
  const patch = await readFile(join(runDir, "dsh-home/profiles/lunhui-reviewer/cordis.patch.yml"), "utf8");
  for (const name of ["dsh-base", "dsh-tool-bash", "dsh-tool-fs", "dsh-tool-web", "dsh-plugin-manager", "dsh-session-log-deepseek",
    "dsh-plugin-package-inventory-deepseek", "dsh-mcp-client"])
    assert.equal(patch.includes(`'@deepseek-ai/${name}'`), false, name);
  assert.match(patch, /maxRetries: 0/);
  assert.equal(patch.includes(JSON.stringify(reviewerPersona(cfg))), true);
  const events = JSON.parse(await readFile(join(runDir, "events.json"), "utf8"));
  assert.ok(events.some((e) => e.type === "session"));
  assert.equal(JSON.stringify(events).includes("no API key"), false);
  // The run directory is never reused.
  const runText = await readFile(join(runDir, "run.json"), "utf8");
  const second = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv());
  assert.equal(second.code, 2);
  assert.match(second.stderr, /RUN_DIRECTORY_EXISTS/);
  assert.equal(await readFile(join(runDir, "run.json"), "utf8"), runText);
});

test("the cli refuses with exit 2 and creates nothing; it prints the preset hash of a config", async (t) => {
  const dir = await temporary(t);
  const snapshotPath = join(dir, "snapshot.json");
  await writeFile(snapshotPath, JSON.stringify(snapshot()));
  for (const [over, code] of [[{ requestedModel: "deepseek-chat" }, /INVALID_MODEL/], [{ tools: ["submit_reviews", "bash"] }, /INVALID_CONFIG/],
    [{ maxToolCalls: 17 }, /INVALID_CONFIG/]]) {
    const key = Object.keys(over)[0], configPath = join(dir, `${key}.json`), runDir = join(dir, `run-${key}`);
    await writeFile(configPath, JSON.stringify(config(over)));
    const r = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv());
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, code);
    await assert.rejects(stat(runDir), { code: "ENOENT" });
  }
  const noArgs = await runCli(["--snapshot", snapshotPath], hostileEnv());
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /INVALID_ARGS/);
  const configPath = join(dir, "ok.json");
  await writeFile(configPath, JSON.stringify(config()));
  const printed = await runCli(["--preset-hash", "--config", configPath], hostileEnv());
  assert.equal(printed.code, 0, printed.stderr);
  assert.equal(printed.stdout.trim(), reviewerPresetHashOf(agentConfigHash(config())));
  assert.equal(printed.stdout.trim(), await reviewerPresetHash(agentConfigHash(config())));
});

test("the plugin guards the config's tools, its budgets and anything after the submission", async (t) => {
  const dir = await temporary(t);
  const cfg = config({ tools: ["read_review_batch", "submit_reviews"], maxSteps: 2, maxToolCalls: 3 });
  await writeFile(join(dir, "input.json"), JSON.stringify(snapshot()));
  await writeFile(join(dir, "config.json"), JSON.stringify(cfg));
  const runtime = await resolveHarnessRuntime();
  const prior = { LUNHUI_RUN_DIRECTORY: process.env.LUNHUI_RUN_DIRECTORY, LUNHUI_DSH_PACKAGE: process.env.LUNHUI_DSH_PACKAGE };
  process.env.LUNHUI_RUN_DIRECTORY = dir;
  process.env.LUNHUI_DSH_PACKAGE = runtime.packagePath;
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const tools = new Map(), hooks = new Map();
  let guard, concluded = 0;
  await apply({ on: (name, fn) => hooks.set(name, fn), tools: { register: (d) => tools.set(d.name, d), guard: (g) => { guard = g; } } });
  assert.deepEqual([...tools.keys()], cfg.tools);
  const exec = { signal: new AbortController().signal, concludeTurn: () => { concluded += 1; } };
  const metrics = async () => JSON.parse(await readFile(join(dir, "metrics.json"), "utf8"));
  assert.match(guard({ name: "bash" }), /allowlist/);
  assert.match(guard({ name: "read_playbook_specs" }), /allowlist/);
  for (let i = 0; i < 3; i++) assert.equal(guard({ name: "read_review_batch" }), undefined);
  assert.match(guard({ name: "read_review_batch" }), /LUNHUI_TOOL_BUDGET: maximum 3/);
  await assert.rejects(tools.get("submit_reviews").execute({ reviews: "[]" }, exec), { code: "INVALID_REVIEWS" });
  for (let i = 0; i < 2; i++) await hooks.get("agent/pre-step")({}, async () => ({}));
  await assert.rejects(hooks.get("agent/pre-step")({}, async () => ({})), /LUNHUI_STEP_BUDGET: maximum 2/);
  let m = await metrics();
  assert.equal(m.steps, 3);
  assert.equal(m.submitted, false);
  assert.deepEqual(m.rejections, ["OUTSIDE_ALLOWLIST", "OUTSIDE_ALLOWLIST", "TOOL_BUDGET", "INVALID_REVIEWS"]);
  await tools.get("submit_reviews").execute({ reviews: JSON.stringify([{ signalId: "s1", action: "CONFIRM", reason: "a" },
    { signalId: "s2", action: "VETO", reason: "b" }]) }, exec);
  assert.equal(concluded, 1);
  assert.match(guard({ name: "read_review_batch" }), /already submitted/);
  m = await metrics();
  assert.equal(m.submitted, true);
  assert.equal(m.rejections.at(-1), "AFTER_SUBMIT");
});

test("the preset hash covers the patch, plugin, tools, run library, config contract and the agent config hash", async (t) => {
  const dir = await temporary(t);
  assert.deepEqual(REVIEWER_PRESET_FILE_PATHS.map(([name]) => name), ["cordis.patch.yml", "plugin.mjs", "tools.mjs", "lib/harness-run.mjs",
    "contracts/agent-config.schema.json"]);
  assert.deepEqual(REVIEWER_PRESET_FILES, reviewerPresetFiles());
  const cfgHash = agentConfigHash(config());
  const copies = [];
  for (const [i, [name, path]] of REVIEWER_PRESET_FILES.entries()) {
    const copy = join(dir, `${i}-${name.replaceAll("/", "_")}`);
    await copyFile(path, copy);
    copies.push([name, copy]);
  }
  const base = reviewerPresetHashOf(cfgHash, copies);
  assert.equal(base, reviewerPresetHashOf(cfgHash));
  assert.match(base, /^[0-9a-f]{64}$/);
  const seen = new Set([base]);
  for (const [, copy] of copies) {
    const original = await readFile(copy, "utf8");
    await appendFile(copy, " ");
    const changed = reviewerPresetHashOf(cfgHash, copies);
    assert.equal(seen.has(changed), false, copy);
    seen.add(changed);
    await writeFile(copy, original);
    assert.equal(reviewerPresetHashOf(cfgHash, copies), base);
  }
  const otherConfig = reviewerPresetHashOf(agentConfigHash(config({ sections: [] })), copies);
  assert.equal(seen.has(otherConfig), false);
  assert.throws(() => reviewerPresetHashOf("not-a-hash"), /config hash/);
});

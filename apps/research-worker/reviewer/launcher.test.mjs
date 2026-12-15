// Offline. CLI tests use a fresh HOME without a project login.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { HARNESS_VERSION } from "../lib/harness-run.mjs";
import { REVIEWER_PRESET_FILE_PATHS, reviewerPresetFiles, reviewerPresetHashOf } from "../lib/preset-hash.mjs";
import { REVIEWER_PRESET_FILES, reviewerPresetHash } from "./cli.mjs";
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

const hostileEnv = (home) => ({
  PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, ".codex"), LUNHUI_MODEL: "different-model",
  OPENAI_API_KEY: "must-not-send", CODEX_API_KEY: "must-not-send", DEEPSEEK_API_KEY: "must-not-send",
});

const agentConfigHash = (c) => sha256Hex(canonicalJson(c));

test("the reviewer records a missing project login before any provider request", async (t) => {
  const dir = await temporary(t);
  const cfg = config({ tools: ["read_review_batch", "submit_reviews"], maxSteps: 3, maxToolCalls: 5 });
  const snap = snapshot();
  const snapshotPath = join(dir, "snapshot.json"), configPath = join(dir, "agent-config.json"), runDir = join(dir, "run");
  await writeFile(snapshotPath, JSON.stringify(snap));
  await writeFile(configPath, JSON.stringify(cfg));
  const first = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv(dir));
  assert.equal(first.code, 1, first.stderr);
  assert.match(first.stderr, /ERROR \(MISSING_CREDENTIAL\)/);
  const worker = JSON.parse(await readFile(join(runDir, "worker.json"), "utf8"));
  assert.equal(worker.diagnostic, "MISSING_CREDENTIAL");
  assert.equal(worker.usageComplete, false);
  assert.equal(worker.reasoningEffort, "ultra");
  assert.equal(JSON.stringify(worker).includes("must-not-send"), false);
  assert.equal(worker.agentConfigHash, agentConfigHash(cfg));
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  assert.deepEqual(Object.keys(run).sort(), ["costCny", "harnessVersion", "inputHash", "outcome", "outputHash", "presetHash", "requestedModel",
    "responseModels", "role", "runId", "usage"]);
  assert.equal(run.role, "AGENT");
  assert.equal(run.outcome, "ERROR");
  assert.equal(run.inputHash, sha256Hex(canonicalJson(snap)));
  assert.equal(run.presetHash, reviewerPresetHashOf(agentConfigHash(cfg)));
  assert.equal(run.harnessVersion, HARNESS_VERSION);
  assert.equal(run.requestedModel, "gpt-6.3-astra");
  assert.equal(run.responseModels, null);
  assert.equal(run.costCny, null);
  assert.equal(run.outputHash, null);
  assert.deepEqual(run.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 });
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "reviews.json"), "utf8")), []);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "input.json"), "utf8")), snap);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "config.json"), "utf8")), cfg);
  // The run directory is never reused.
  const runText = await readFile(join(runDir, "run.json"), "utf8");
  const second = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv(dir));
  assert.equal(second.code, 2);
  assert.match(second.stderr, /RUN_DIRECTORY_EXISTS/);
  assert.equal(await readFile(join(runDir, "run.json"), "utf8"), runText);
});

test("the cli refuses with exit 2 and creates nothing; it prints the preset hash of a config", async (t) => {
  const dir = await temporary(t);
  const snapshotPath = join(dir, "snapshot.json");
  await writeFile(snapshotPath, JSON.stringify(snapshot()));
  for (const [over, code] of [[{ requestedModel: "different-model" }, /INVALID_MODEL/], [{ tools: ["submit_reviews", "bash"] }, /INVALID_CONFIG/],
    [{ maxToolCalls: 17 }, /INVALID_CONFIG/]]) {
    const key = Object.keys(over)[0], configPath = join(dir, `${key}.json`), runDir = join(dir, `run-${key}`);
    await writeFile(configPath, JSON.stringify(config(over)));
    const r = await runCli(["--snapshot", snapshotPath, "--config", configPath, "--run-dir", runDir], hostileEnv(dir));
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, code);
    await assert.rejects(stat(runDir), { code: "ENOENT" });
  }
  const noArgs = await runCli(["--snapshot", snapshotPath], hostileEnv(dir));
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /INVALID_ARGS/);
  const configPath = join(dir, "ok.json");
  await writeFile(configPath, JSON.stringify(config()));
  const printed = await runCli(["--preset-hash", "--config", configPath], hostileEnv(dir));
  assert.equal(printed.code, 0, printed.stderr);
  assert.equal(printed.stdout.trim(), reviewerPresetHashOf(agentConfigHash(config())));
  assert.equal(printed.stdout.trim(), await reviewerPresetHash(agentConfigHash(config())));
});

test("the preset hash covers CLI, tools, shared runtime, config contract and the agent config hash", async (t) => {
  const dir = await temporary(t);
  assert.deepEqual(REVIEWER_PRESET_FILE_PATHS.map(([name]) => name), ["cli.mjs", "tools.mjs", "lib/harness-run.mjs",
    "lib/codex-home.mjs", "lib/codex-runtime.mjs",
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

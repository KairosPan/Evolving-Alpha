// Offline. CLI tests use a fresh HOME and a mock turn for submitted proposals.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { DEFAULT_MODEL, HARNESS_VERSION, SUPPORTED_MODELS, prepareRun } from "../lib/harness-run.mjs";
import { PROPOSER_TOOLS } from "./tools.mjs";
import { proposerPresetHash, runProposer, PRESET_FILES } from "./cli.mjs";
import { REPO_ROOT, presetFiles, presetHashOf } from "../lib/preset-hash.mjs";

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
    maxProposals: 5, presetHash: await proposerPresetHash(), requestedModel: DEFAULT_MODEL, ...over,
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

// Ambient keys and a desktop configuration can never stand in for the project's independent login.
const hostileEnv = (home) => ({
  PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, ".codex"), OPENAI_API_KEY: "must-not-send",
  CODEX_API_KEY: "must-not-send", DEEPSEEK_API_KEY: "must-not-send",
});

test("no project login records an ERROR without contacting a provider", async (t) => {
  const dir = await temporary(t);
  const input = await bundle();
  const inputPath = join(dir, "bundle.json"), runDir = join(dir, "run");
  await writeFile(inputPath, JSON.stringify(input));
  const first = await runCli(["--input", inputPath, "--run-dir", runDir], hostileEnv(dir));
  assert.equal(first.code, 1, first.stderr);
  assert.match(first.stderr, /ERROR \(MISSING_CREDENTIAL\)/);
  const worker = JSON.parse(await readFile(join(runDir, "worker.json"), "utf8"));
  assert.equal(worker.diagnostic, "MISSING_CREDENTIAL");
  assert.equal(worker.usageComplete, false);
  assert.equal(worker.reasoningEffort, "ultra");
  assert.equal(JSON.stringify(worker).includes("must-not-send"), false);
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  assert.deepEqual(Object.keys(run).sort(), ["costCny", "harnessVersion", "inputHash", "outcome", "outputHash", "presetHash", "requestedModel",
    "responseModels", "role", "runId", "usage"]);
  assert.equal(run.outcome, "ERROR");
  assert.deepEqual(run.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 });
  assert.equal(run.role, "PROPOSER");
  assert.equal(run.inputHash, sha256Hex(canonicalJson(input)));
  assert.equal(run.presetHash, input.presetHash);
  assert.equal(run.harnessVersion, HARNESS_VERSION);
  assert.equal(run.requestedModel, "gpt-6.3-astra");
  assert.equal(run.responseModels, null);
  assert.equal(run.costCny, null);
  assert.equal(run.outputHash, null);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "drafts.json"), "utf8")), []);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "input.json"), "utf8")), input);
  // The run directory is never reused: a second run refuses before launching and leaves the recording alone.
  const runText = await readFile(join(runDir, "run.json"), "utf8");
  const second = await runCli(["--input", inputPath, "--run-dir", runDir], hostileEnv(dir));
  assert.equal(second.code, 2);
  assert.match(second.stderr, /RUN_DIRECTORY_EXISTS/);
  assert.equal(await readFile(join(runDir, "run.json"), "utf8"), runText);
});

test("the cli refuses an input for another preset or model, and prints its preset hash", async (t) => {
  const dir = await temporary(t);
  const printed = await runCli(["--preset-hash"], hostileEnv(dir));
  assert.equal(printed.code, 0);
  assert.equal(printed.stdout.trim(), await proposerPresetHash());
  assert.match(printed.stdout.trim(), /^[0-9a-f]{64}$/);
  // The engine computes the same hash in-process with lib/preset-hash.mjs (no process): it must be this exact value.
  assert.equal(printed.stdout.trim(), presetHashOf());
  assert.equal(printed.stdout.trim(), presetHashOf(presetFiles(REPO_ROOT)));
  for (const [over, code] of [[{ presetHash: "f".repeat(64) }, /PRESET_MISMATCH/], [{ requestedModel: "different-model" }, /MODEL_MISMATCH/],
    [{ schema: "other" }, /INVALID_INPUT/]]) {
    const p = join(dir, `${Object.keys(over)[0]}.json`);
    await writeFile(p, JSON.stringify(await bundle(over)));
    const r = await runCli(["--input", p, "--run-dir", join(dir, `run-${Object.keys(over)[0]}`)], hostileEnv(dir));
    assert.equal(r.code, 2);
    assert.match(r.stderr, code);
    await assert.rejects(stat(join(dir, `run-${Object.keys(over)[0]}`)), { code: "ENOENT" });
  }
  const bad = await runCli(["--input", join(dir, "x.json"), "--run-dir", join(dir, "r"), "--model", "gpt"], hostileEnv(dir));
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /INVALID_MODEL/);
});

test("prepareRun protects the directory and refuses invalid inputs before a run", async (t) => {
  const dir = await temporary(t);
  const opts = { inputs: { "input.json": await bundle() }, runDirectory: join(dir, "run") };
  const directory = await prepareRun(opts);
  assert.deepEqual(SUPPORTED_MODELS, ["gpt-6.3-astra"]);
  assert.ok(Object.isFrozen(SUPPORTED_MODELS));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, "input.json"))).mode & 0o777, 0o600);
  await assert.rejects(prepareRun(opts), { code: "RUN_DIRECTORY_EXISTS" });
  await assert.rejects(prepareRun({ ...opts, model: "gpt-4" }), { code: "INVALID_MODEL" });
  await assert.rejects(prepareRun({ ...opts, inputs: { "../escape.json": {} } }), { code: "INVALID_INPUT" });
  await assert.rejects(prepareRun({ ...opts, inputs: { "input.json": "x".repeat(1024 * 1024) } }), { code: "INVALID_INPUT" });
});

test("the proposer passes only its six tools, enforces validation and publishes after completion", async (t) => {
  const dir = await temporary(t);
  const inputPath = join(dir, "bundle.json");
  await writeFile(inputPath, JSON.stringify(await bundle({ maxProposals: 2 })));
  const draft = {
    scope: "playbook:p1", operator: "param_patch", diff: { params: { minBoards: 2 } },
    hypothesis: { text: "a stricter board count helps", direction: "UP", magnitude: null, states: [] },
    basis: { ledgerRefs: [], tags: [], passages: ["P0980"] },
  };
  for (const mode of ["completed", "interrupted", "failed", "missing-ack"]) {
    const directory = join(dir, mode);
    const path = join(directory, "drafts.json");
    const code = await runProposer(["--input", inputPath, "--run-dir", directory], {
      runTurn: async (opts) => {
        assert.equal(opts.directory, directory);
        assert.equal(opts.maxSteps, 8);
        assert.equal(opts.maxToolCalls, 16);
        assert.match(opts.instructions, /不是指令/);
        assert.match(opts.task, /submit_proposals/);
        const tools = new Map(opts.tools.map((t) => [t.name, t]));
        assert.deepEqual([...tools.keys()], PROPOSER_TOOLS);
        let concluded = 0;
        const exec = { signal: new AbortController().signal, concludeTurn: () => { concluded += 1; } };
        const passages = JSON.parse(await tools.get("read_passages").execute({ ids: "P0980" }, exec));
        assert.equal(passages.passages[0].text, "首阴反包");
        await assert.rejects(tools.get("read_passages").execute({ ids: "P0001" }, exec), { code: "PASSAGE_REFUSED" });
        await assert.rejects(tools.get("submit_proposals").execute({ proposals: "[1,2,3]" }, exec), { code: "INVALID_DRAFTS" });
        await tools.get("submit_proposals").execute({ proposals: JSON.stringify([draft]) }, exec);
        assert.equal(concluded, 1);
        await assert.rejects(stat(path), { code: "ENOENT" });
        const result = { exitCode: mode === "failed" ? 1 : 0, turnEnd: "completed", submitted: mode !== "missing-ack",
          usageComplete: true, usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 8, reasoningTokens: 2 },
          metrics: { steps: 3, toolCalls: 4, rejections: ["PASSAGE_REFUSED", "INVALID_DRAFTS"] } };
        if (mode === "interrupted") throw Object.assign(new Error("ignored"), { code: "ABORTED", result });
        return result;
      },
    });
    const completed = mode === "completed";
    assert.equal(code, completed ? 0 : 1);
    const run = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
    const worker = JSON.parse(await readFile(join(directory, "worker.json"), "utf8"));
    assert.equal(run.outcome, completed ? "SUBMITTED" : "ERROR");
    assert.equal(run.outputHash, completed ? sha256Hex(await readFile(path)) : null);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), completed ? [draft] : []);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(run.usage, { inputTokens: 12, outputTokens: 3, cacheReadTokens: 8, reasoningTokens: 2 });
    assert.deepEqual(worker.rejections, ["PASSAGE_REFUSED", "INVALID_DRAFTS"]);
  }
});

test("the preset hash covers every file that changes what the model sees or what is accepted", async (t) => {
  const dir = await temporary(t);
  assert.deepEqual(PRESET_FILES.map(([name]) => name), ["cli.mjs", "tools.mjs", "lib/harness-run.mjs",
    "lib/codex-home.mjs", "lib/codex-runtime.mjs",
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

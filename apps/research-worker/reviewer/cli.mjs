#!/usr/bin/env node
// One reviewer run: `cli.mjs --snapshot <agent-snapshot.json> --config <agent-config.json> --run-dir <new dir>` reads
// DEEPSEEK_API_KEY (absent: the official launcher refuses the provider request itself), runs the preset once and leaves the
// recording in the run directory: input.json (the snapshot), config.json, reviews.json ([] unless a validated submission was
// written) and run.json (LlmRunRecorded, role AGENT, without date and recording). The model comes only from
// config.requestedModel; there is no --model flag and the caller's LUNHUI_MODEL is never read. An empty batch never starts
// the harness. `cli.mjs --preset-hash --config <file>` prints the preset hash of that config.
// Exit codes (README.md): 0 run recorded (SUBMITTED or NO_SUBMISSION), 1 run recorded as ERROR, 2 refused before any run
// (nothing launched, nothing to store; a refused --run-dir is left untouched).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { HARNESS_VERSION, prepareRun as realPrepareRun, runHeadless as realRunHeadless } from "../lib/harness-run.mjs";
import { reviewerPresetFiles, reviewerPresetHashOf } from "../lib/preset-hash.mjs";
import { REVIEWER_TASK, REVIEWER_TOOLS, assertReviewerConfig, renderReviewerPatch } from "./tools.mjs";

export const PATCH_PATH = fileURLToPath(new URL("./cordis.patch.yml", import.meta.url));
export const PLUGIN_PATH = fileURLToPath(new URL("./plugin.mjs", import.meta.url));

/** The reviewer preset files ([name, absolute path]) in hash order: lib/preset-hash.mjs, shared with the engine. */
export const REVIEWER_PRESET_FILES = reviewerPresetFiles();

/** The presetHash of a run under the agent config with hash `agentConfigHash` (see lib/preset-hash.mjs). */
export async function reviewerPresetHash(agentConfigHash, files = REVIEWER_PRESET_FILES) {
  return reviewerPresetHashOf(agentConfigHash, files);
}

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const FLAGS = { "--snapshot": "snapshot", "--config": "config", "--run-dir": "runDir" };

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--preset-hash") out.presetHash = true;
    else if (Object.hasOwn(FLAGS, a)) {
      const v = argv[++i];
      if (v === undefined) throw new Refusal("INVALID_ARGS", `${a} needs a value.`);
      out[FLAGS[a]] = v;
    } else throw new Refusal("INVALID_ARGS", `unknown argument ${a}`);
  }
  return out;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The AgentSnapshot shape this worker relies on (the engine built and hashed it; this only refuses garbage). */
function checkSnapshot(s) {
  const ok = isObj(s) && s.schema === "agent-snapshot/1" && typeof s.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.date)
    && Array.isArray(s.items) && s.items.every((i) => isObj(i) && typeof i.signalId === "string" && i.signalId !== "")
    && new Set(s.items.map((i) => i.signalId)).size === s.items.length && Array.isArray(s.playbookSpecs);
  if (!ok) throw new Refusal("INVALID_SNAPSHOT", "the snapshot is not an agent-snapshot/1 with distinct signal ids.");
}

async function readJson(path, code, what) {
  try {
    return JSON.parse(await readFile(resolve(path), "utf8"));
  } catch {
    throw new Refusal(code, `the ${what} is unreadable.`);
  }
}

const refuseFrom = (e) => new Refusal(e.code ?? "INVALID_CONFIG", e.message);

/** rc.2 step_end usage → LlmUsage, exactly as the proposer (proposer/SPIKE.md §3). */
function toLlmUsage(u) {
  return { inputTokens: u.inputTokens + u.cacheWriteTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens,
    reasoningTokens: u.reasoningTokens };
}

const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
const privateWrite = (path, text) => writeFile(path, text, { mode: 0o600, flag: "wx" });

/**
 * The whole run with the harness calls injectable (tests stub them; the defaults are lib/harness-run.mjs). Returns the
 * exit code of a recorded run (0 or 1) or throws a Refusal (exit 2) before anything is stored.
 */
export async function runReviewer(argv, { prepareRun = realPrepareRun, runHeadless = realRunHeadless } = {}) {
  const args = parseArgs(argv);
  if (args.presetHash) {
    if (!args.config) throw new Refusal("INVALID_ARGS", "--preset-hash needs --config.");
    const config = await readJson(args.config, "INVALID_CONFIG", "agent config");
    try {
      assertReviewerConfig(config);
    } catch (e) {
      throw refuseFrom(e);
    }
    process.stdout.write(`${await reviewerPresetHash(sha256Hex(canonicalJson(config)))}\n`);
    return 0;
  }
  if (!args.snapshot || !args.config || !args.runDir) throw new Refusal("INVALID_ARGS", "--snapshot, --config and --run-dir are required.");
  const config = await readJson(args.config, "INVALID_CONFIG", "agent config");
  try {
    assertReviewerConfig(config);
  } catch (e) {
    throw refuseFrom(e);
  }
  const model = config.requestedModel; // the only source of the model (SUPPORTED_MODELS checked above)
  const snapshot = await readJson(args.snapshot, "INVALID_SNAPSHOT", "snapshot");
  checkSnapshot(snapshot);
  let patchTemplate;
  try {
    patchTemplate = await readFile(PATCH_PATH, "utf8");
    renderReviewerPatch(patchTemplate, config); // refuses a template without its slots before anything is created
  } catch (e) {
    throw new Refusal("INVALID_PRESET", e.message);
  }
  const agentConfigHash = sha256Hex(canonicalJson(config));
  const presetHash = await reviewerPresetHash(agentConfigHash);
  const inputHash = sha256Hex(canonicalJson(snapshot)); // = snapshotHash of packages/evolution/src/agent-snapshot.ts
  const runDirectory = resolve(args.runDir);
  const record = (fields) => ({
    runId: randomUUID(), role: "AGENT", inputHash, presetHash, harnessVersion: HARNESS_VERSION, requestedModel: model,
    // Prices live in the signed addendum, not in the worker: the engine fills the cost when it stores the recording, and
    // only when worker.json says usageComplete. Null here is unknown (fail closed).
    costCny: null, ...fields,
  });

  if (snapshot.items.length === 0) {
    // Nothing to review: the harness never starts. Same exclusive private run directory and the same recording files.
    await mkdir(dirname(runDirectory), { recursive: true, mode: 0o700 });
    try {
      await mkdir(runDirectory, { mode: 0o700 });
    } catch (e) {
      if (e.code === "EEXIST") throw new Refusal("RUN_DIRECTORY_EXISTS", "Each run must use a new run directory.");
      throw e;
    }
    await privateWrite(join(runDirectory, "input.json"), JSON.stringify(snapshot));
    await privateWrite(join(runDirectory, "config.json"), JSON.stringify(config));
    await privateWrite(join(runDirectory, "reviews.json"), "[]\n");
    const outputHash = sha256Hex(await readFile(join(runDirectory, "reviews.json")));
    await privateWrite(join(runDirectory, "worker.json"), JSON.stringify({
      harness: "NOT_STARTED", reason: "EMPTY_BATCH", agentConfigHash, usageComplete: true, steps: 0, toolCalls: 0, rejections: [],
    }, null, 2));
    await privateWrite(join(runDirectory, "run.json"), `${JSON.stringify(record({ responseModels: null, usage: toLlmUsage(ZERO_USAGE),
      outcome: "SUBMITTED", outputHash }), null, 2)}\n`);
    process.stderr.write("reviewer: SUBMITTED (empty batch, harness not started)\n");
    return 0;
  }

  const toolNames = REVIEWER_TOOLS.filter((t) => config.tools.includes(t));
  let prepared;
  try {
    prepared = await prepareRun({ role: "reviewer", inputs: { "input.json": snapshot, "config.json": config }, runDirectory, model,
      patchPath: PATCH_PATH, pluginPath: PLUGIN_PATH, task: REVIEWER_TASK, toolNames });
  } catch (e) {
    throw new Refusal(e.code ?? "PREPARE_FAILED", e.message);
  }
  // Fill the persona and reasoning-effort slots of the profile prepareRun wrote (inside the new private run directory).
  const profilePatch = join(prepared.profile, "cordis.patch.yml");
  await writeFile(profilePatch, renderReviewerPatch(await readFile(profilePatch, "utf8"), config), { mode: 0o600 });
  // Read once, handed to the launcher's environment only; never written to any file.
  const apiKey = process.env.DEEPSEEK_API_KEY ? process.env.DEEPSEEK_API_KEY : undefined;
  let result;
  try {
    result = await runHeadless({ prepared, apiKey });
  } catch (e) {
    result = { exitCode: null, turnEnd: null, sessionId: null, stepsEnded: 0, diagnostic: e.code ?? "HARNESS_FAILED", usageComplete: false,
      usage: { ...ZERO_USAGE }, responseModels: null, submitted: false, metrics: null };
  }
  const reviewsPath = join(prepared.directory, "reviews.json");
  let outcome, outputHash = null;
  try {
    outputHash = sha256Hex(await readFile(reviewsPath)); // written only by a validated submit_reviews
    outcome = "SUBMITTED";
  } catch {
    await privateWrite(reviewsPath, "[]\n");
    outcome = result.exitCode === 0 && result.turnEnd === "completed" ? "NO_SUBMISSION" : "ERROR";
  }
  await writeFile(join(prepared.directory, "worker.json"), JSON.stringify({
    sessionId: result.sessionId, exitCode: result.exitCode, turnEnd: result.turnEnd, diagnostic: result.diagnostic,
    stepsEnded: result.stepsEnded, usageComplete: result.usageComplete, steps: result.metrics?.steps ?? 0,
    toolCalls: result.metrics?.toolCalls ?? 0, rejections: result.metrics?.rejections ?? [], dshHome: prepared.dshHome, agentConfigHash,
  }, null, 2), { mode: 0o600 });
  await privateWrite(join(prepared.directory, "run.json"), `${JSON.stringify(record({ responseModels: result.responseModels,
    usage: toLlmUsage(result.usage), outcome, outputHash }), null, 2)}\n`);
  process.stderr.write(`reviewer: ${outcome}${result.diagnostic ? ` (${result.diagnostic})` : ""}\n`);
  return outcome === "ERROR" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runReviewer(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    const code = e instanceof Refusal ? e.code : "FAILED";
    process.stderr.write(`reviewer: refused (${code}): ${e instanceof Refusal ? e.message : "unexpected failure"}\n`);
    process.exitCode = 2;
  });
}

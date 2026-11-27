#!/usr/bin/env node
// One proposer run: `cli.mjs --input <bundle.json> --run-dir <new dir> [--model deepseek-flash]` reads DEEPSEEK_API_KEY
// (absent: the official launcher refuses the provider request itself), runs the preset once and leaves the recording in the
// run directory: input.json, drafts.json ([] unless a validated submission was written) and run.json (LlmRunRecorded
// without date and recording). `cli.mjs --preset-hash` prints the preset hash an input must carry.
// Exit codes: 0 run recorded (SUBMITTED or NO_SUBMISSION), 1 run recorded as ERROR, 2 refused before any run (nothing
// launched; a refused --run-dir is left untouched).
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { DEFAULT_MODEL, HARNESS_VERSION, SUPPORTED_MODELS, prepareRun, runHeadless } from "../lib/harness-run.mjs";
import { PROPOSER_TASK, PROPOSER_TOOLS } from "./tools.mjs";

export const PATCH_PATH = fileURLToPath(new URL("./cordis.patch.yml", import.meta.url));
export const PLUGIN_PATH = fileURLToPath(new URL("./plugin.mjs", import.meta.url));
const file = (rel) => fileURLToPath(new URL(rel, import.meta.url));

/**
 * Every file that changes what the model sees or what is accepted, in hash order (documented in SPIKE.md): the profile
 * patch, the plugin, the tools (which hold the task text), the run library (env, timeout, event projection), the rulebook
 * passages, and the two contracts the submission is validated against.
 */
export const PRESET_FILES = Object.freeze([
  ["cordis.patch.yml", PATCH_PATH],
  ["plugin.mjs", PLUGIN_PATH],
  ["tools.mjs", file("./tools.mjs")],
  ["lib/harness-run.mjs", file("../lib/harness-run.mjs")],
  ["references/lunhui/extracted.txt", file("../../../references/lunhui/extracted.txt")],
  ["contracts/proposal-draft.schema.json", file("../../../contracts/proposal-draft.schema.json")],
  ["contracts/proposal.schema.json", file("../../../contracts/proposal.schema.json")],
].map((entry) => Object.freeze(entry)));

/** SHA-256 of JSON.stringify([[name, text], …]) over PRESET_FILES (or `files`, same names, for tests), in that order. */
export async function proposerPresetHash(files = PRESET_FILES) {
  const parts = [];
  for (const [name, path] of files) parts.push([name, await readFile(path, "utf8")]);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const out = { model: DEFAULT_MODEL };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--preset-hash") out.presetHash = true;
    else if (a === "--input" || a === "--run-dir" || a === "--model") {
      const v = argv[++i];
      if (v === undefined) throw new Refusal("INVALID_ARGS", `${a} needs a value.`);
      out[a === "--input" ? "input" : a === "--run-dir" ? "runDir" : "model"] = v;
    } else throw new Refusal("INVALID_ARGS", `unknown argument ${a}`);
  }
  return out;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The ProposerInput shape this worker relies on (the engine built and hashed it; this only refuses garbage). */
function checkInput(input) {
  const ok = isObj(input) && input.schema === "proposer-input/1" && Array.isArray(input.triggers) && isObj(input.view)
    && Array.isArray(input.view.recentProposals) && isObj(input.catalog) && Array.isArray(input.archive) && input.archive.every(isObj)
    && Array.isArray(input.passageIds) && input.passageIds.every((p) => typeof p === "string" && /^P\d{4}$/.test(p))
    && Number.isSafeInteger(input.maxProposals) && input.maxProposals >= 0 && input.maxProposals <= 5
    && typeof input.presetHash === "string" && typeof input.requestedModel === "string";
  if (!ok) throw new Refusal("INVALID_INPUT", "the bundle is not a proposer-input/1.");
}

/**
 * rc.2 step_end usage → LlmUsage (SPIKE.md): inputTokens = uncached input (+ cache-write tokens, if a provider ever
 * reports them, at the input price); outputTokens include reasoning; cacheReadTokens as reported; reasoningTokens is not
 * reported by the rc.2 DeepSeek adapter (0) and is never charged on its own (costOf).
 */
function toLlmUsage(u) {
  return { inputTokens: u.inputTokens + u.cacheWriteTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens,
    reasoningTokens: u.reasoningTokens };
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.presetHash) {
    process.stdout.write(`${await proposerPresetHash()}\n`);
    return 0;
  }
  if (!SUPPORTED_MODELS.includes(args.model)) throw new Refusal("INVALID_MODEL", "unsupported DeepSeek model.");
  if (!args.input || !args.runDir) throw new Refusal("INVALID_ARGS", "--input and --run-dir are required.");
  let input;
  try {
    input = JSON.parse(await readFile(resolve(args.input), "utf8"));
  } catch {
    throw new Refusal("INVALID_INPUT", "the input bundle is unreadable.");
  }
  checkInput(input);
  const presetHash = await proposerPresetHash();
  if (input.presetHash !== presetHash) throw new Refusal("PRESET_MISMATCH", `the input was built for preset ${input.presetHash}, this is ${presetHash}.`);
  if (input.requestedModel !== args.model) throw new Refusal("MODEL_MISMATCH", `the input requests ${input.requestedModel}, not ${args.model}.`);
  const inputHash = sha256Hex(canonicalJson(input));
  let prepared;
  try {
    prepared = await prepareRun({ role: "proposer", inputs: { "input.json": input }, runDirectory: resolve(args.runDir), model: args.model,
      patchPath: PATCH_PATH, pluginPath: PLUGIN_PATH, task: PROPOSER_TASK, toolNames: PROPOSER_TOOLS });
  } catch (e) {
    throw new Refusal(e.code ?? "PREPARE_FAILED", e.message);
  }
  const apiKey = process.env.DEEPSEEK_API_KEY ? process.env.DEEPSEEK_API_KEY : undefined;
  let result;
  try {
    result = await runHeadless({ prepared, apiKey });
  } catch (e) {
    result = { exitCode: null, turnEnd: null, sessionId: null, stepsEnded: 0, diagnostic: e.code ?? "HARNESS_FAILED", usageComplete: false,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, responseModels: null,
      submitted: false, metrics: null };
  }
  const draftsPath = join(prepared.directory, "drafts.json");
  let outcome, outputHash = null;
  try {
    outputHash = sha256Hex(await readFile(draftsPath)); // written only by a validated submit_proposals
    outcome = "SUBMITTED";
  } catch {
    await writeFile(draftsPath, "[]\n", { mode: 0o600, flag: "wx" });
    outcome = result.exitCode === 0 && result.turnEnd === "completed" ? "NO_SUBMISSION" : "ERROR";
  }
  const run = {
    runId: randomUUID(), role: "PROPOSER", inputHash, presetHash, harnessVersion: HARNESS_VERSION, requestedModel: args.model,
    responseModels: result.responseModels, usage: toLlmUsage(result.usage),
    // Prices live in the signed E4 addendum, not in the worker: the engine fills costOf(usage, requestedModel, prices) when
    // it stores the recording, and only when worker.json says usageComplete. Null here is unknown (fail closed).
    costCny: null, outcome, outputHash,
  };
  await writeFile(join(prepared.directory, "worker.json"), JSON.stringify({
    sessionId: result.sessionId, exitCode: result.exitCode, turnEnd: result.turnEnd, diagnostic: result.diagnostic,
    stepsEnded: result.stepsEnded, usageComplete: result.usageComplete, steps: result.metrics?.steps ?? 0,
    toolCalls: result.metrics?.toolCalls ?? 0, rejections: result.metrics?.rejections ?? [], dshHome: prepared.dshHome,
  }, null, 2), { mode: 0o600 });
  await writeFile(join(prepared.directory, "run.json"), `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  process.stderr.write(`proposer: ${outcome}${result.diagnostic ? ` (${result.diagnostic})` : ""}\n`);
  return outcome === "ERROR" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    const code = e instanceof Refusal ? e.code : "FAILED";
    process.stderr.write(`proposer: refused (${code}): ${e instanceof Refusal ? e.message : "unexpected failure"}\n`);
    process.exitCode = 2;
  });
}

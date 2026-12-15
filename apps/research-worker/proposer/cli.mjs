#!/usr/bin/env node
// A single frozen proposal run through the project's isolated Codex CLI.
// Exit 0 records SUBMITTED or NO_SUBMISSION, 1 records ERROR, 2 refuses before launching Codex.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { DEFAULT_MODEL, SUPPORTED_MODELS, createSubmission, prepareRun, runWorker } from "../lib/harness-run.mjs";
import { PROPOSER_INSTRUCTIONS, PROPOSER_TASK, buildProposerTools, createDraftValidator } from "./tools.mjs";
import { presetFiles, presetHashOf } from "../lib/preset-hash.mjs";

const PASSAGES_URL = new URL("../../../references/lunhui/extracted.txt", import.meta.url);

/** The preset files ([name, absolute path]) in hash order: lib/preset-hash.mjs, shared with the engine. */
export const PRESET_FILES = presetFiles();

/** SHA-256 of JSON.stringify([[name, text], …]) over PRESET_FILES (or `files`, same names, for tests), in that order. */
export async function proposerPresetHash(files = PRESET_FILES) {
  return presetHashOf(files);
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

export async function runProposer(argv, { runTurn } = {}) {
  const args = parseArgs(argv);
  if (args.presetHash) {
    process.stdout.write(`${await proposerPresetHash()}\n`);
    return 0;
  }
  if (!SUPPORTED_MODELS.includes(args.model)) throw new Refusal("INVALID_MODEL", "unsupported Codex model.");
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
  const submission = createSubmission();
  const tools = buildProposerTools({
    input, submission, passagesText: await readFile(PASSAGES_URL, "utf8"),
    validateDrafts: createDraftValidator({ maxProposals: input.maxProposals, passageIds: input.passageIds }),
  });
  let directory;
  try {
    directory = await prepareRun({ inputs: { "input.json": input }, runDirectory: args.runDir, model: args.model });
  } catch (e) {
    throw new Refusal(e.code ?? "PREPARE_FAILED", e.message);
  }
  return runWorker({
    role: "PROPOSER", inputHash, presetHash, directory, task: PROPOSER_TASK, instructions: PROPOSER_INSTRUCTIONS,
    tools, maxSteps: 8, maxToolCalls: 16, submission, runTurn,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runProposer(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    const code = e instanceof Refusal ? e.code : "FAILED";
    process.stderr.write(`proposer: refused (${code}): ${e instanceof Refusal ? e.message : "unexpected failure"}\n`);
    process.exitCode = 2;
  });
}

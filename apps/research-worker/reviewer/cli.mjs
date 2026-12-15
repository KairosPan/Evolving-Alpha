#!/usr/bin/env node
// A single frozen signal-review batch. An empty batch never starts Codex.
// Exit 0 records SUBMITTED or NO_SUBMISSION, 1 records ERROR, 2 refuses before launching Codex.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../../../packages/data/src/hash.ts";
import { createSubmission, prepareRun, runWorker } from "../lib/harness-run.mjs";
import { reviewerPresetFiles, reviewerPresetHashOf } from "../lib/preset-hash.mjs";
import { REVIEWER_TASK, assertReviewerConfig, buildReviewerTools, reviewerPersona } from "./tools.mjs";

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

export async function runReviewer(argv, { runTurn } = {}) {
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
  const agentConfigHash = sha256Hex(canonicalJson(config));
  const presetHash = await reviewerPresetHash(agentConfigHash);
  const inputHash = sha256Hex(canonicalJson(snapshot));
  const submission = createSubmission();
  const tools = buildReviewerTools({ snapshot, config, submission });
  let directory;
  try {
    directory = await prepareRun({ inputs: { "input.json": snapshot, "config.json": config }, runDirectory: args.runDir, model });
  } catch (e) {
    throw new Refusal(e.code ?? "PREPARE_FAILED", e.message);
  }
  return runWorker({
    role: "AGENT", inputHash, presetHash, agentConfigHash, directory, task: REVIEWER_TASK, instructions: reviewerPersona(config),
    tools, maxSteps: config.maxSteps, maxToolCalls: config.maxToolCalls, submission, emptyBatch: snapshot.items.length === 0, runTurn,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runReviewer(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    const code = e instanceof Refusal ? e.code : "FAILED";
    process.stderr.write(`reviewer: refused (${code}): ${e instanceof Refusal ? e.message : "unexpected failure"}\n`);
    process.exitCode = 2;
  });
}

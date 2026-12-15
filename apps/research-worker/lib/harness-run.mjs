// Shared by the two research workers. Only the Codex runtime launches a process or accesses the project login.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "../../../packages/data/src/hash.ts";
import { DEFAULT_MODEL, HARNESS_VERSION, REASONING_EFFORT, SUPPORTED_MODELS, runCodexTurn } from "./codex-runtime.mjs";

export { DEFAULT_MODEL, HARNESS_VERSION, REASONING_EFFORT, SUPPORTED_MODELS };
const MAX_INPUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 300_000;
const privateWrite = (file, text) => writeFile(file, text, { mode: 0o600, flag: "wx" });

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Validate before creating the directory. Existing run directories and their recordings are never reused. */
export async function prepareRun({ inputs, runDirectory, model = DEFAULT_MODEL }) {
  if (!SUPPORTED_MODELS.includes(model)) throw fail("INVALID_MODEL", "Unsupported Codex model selection.");
  if (!runDirectory || typeof runDirectory !== "string") throw fail("INVALID_RUN_DIRECTORY", "A new private run directory is required.");
  if (!inputs || typeof inputs !== "object" || !Object.hasOwn(inputs, "input.json"))
    throw fail("INVALID_INPUT", "A frozen input.json is required.");
  const files = Object.entries(inputs).map(([name, value]) => {
    if (name !== "input.json" && name !== "config.json") throw fail("INVALID_INPUT", "Unexpected input file.");
    return [name, JSON.stringify(value)];
  });
  if (files.reduce((s, [, text]) => s + Buffer.byteLength(text), 0) > MAX_INPUT_BYTES)
    throw fail("INVALID_INPUT", "Inputs exceed the harness byte budget.");
  const directory = resolve(runDirectory);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw fail("RUN_DIRECTORY_EXISTS", "Each run must use a new run directory.");
    throw error;
  }
  await chmod(directory, 0o700);
  for (const [name, text] of files) await privateWrite(join(directory, name), text);
  return directory;
}

/** Hold a single validated answer in memory until Codex confirms turn completion. */
export function createSubmission() {
  let pending;
  return {
    stage(items) {
      if (pending !== undefined) throw fail("EEXIST", "The turn already has a submission.");
      pending = items;
    },
    get value() { return pending; },
  };
}

/** A completed turn and a validated submission must agree. An interrupted turn never publishes a staged answer. */
export async function runWorker({ role, inputHash, presetHash, agentConfigHash, directory, task, instructions, tools,
  maxSteps, maxToolCalls, submission, emptyBatch = false, runTurn = runCodexTurn }) {
  let result;
  if (emptyBatch) {
    submission.stage([]);
    result = { exitCode: 0, turnEnd: "completed", submitted: true, usageComplete: true };
  } else {
    try {
      result = await runTurn({ directory, task, instructions, tools, maxSteps, maxToolCalls, timeoutMs: TIMEOUT_MS });
    } catch (error) {
      // The runtime projects safe counters and diagnostics. Never persist provider text or error stacks.
      result = { ...error.result, turnEnd: "error", diagnostic: error.code ?? "HARNESS_FAILED" };
    }
  }
  const overBudget = result.metrics?.steps > maxSteps || result.metrics?.toolCalls > maxToolCalls;
  const completed = result.exitCode === 0 && result.turnEnd === "completed" && !result.diagnostic && !overBudget;
  const staged = submission.value !== undefined;
  const outcome = !completed || result.submitted !== staged ? "ERROR" : staged ? "SUBMITTED" : "NO_SUBMISSION";
  const accepted = outcome === "SUBMITTED";
  // Keep the exact bytes used when the engine copies this result into the recording archive.
  const output = `${JSON.stringify(accepted ? submission.value : [])}\n`;
  const { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, reasoningTokens = 0 } = result.usage ?? {};
  const run = {
    runId: randomUUID(), role, inputHash, presetHash, harnessVersion: HARNESS_VERSION, requestedModel: DEFAULT_MODEL,
    responseModels: result.responseModels ?? null, usage: { inputTokens, outputTokens, cacheReadTokens, reasoningTokens },
    costCny: null, outcome, outputHash: accepted ? sha256Hex(output) : null,
  };
  const diagnostic = result.diagnostic ?? (overBudget ? "HARNESS_BUDGET_EXCEEDED" : outcome === "ERROR" ? "HARNESS_INCOMPLETE" : null);
  const worker = {
    ...(emptyBatch ? { harness: "NOT_STARTED", reason: "EMPTY_BATCH" } : { harness: "Codex CLI", reasoningEffort: REASONING_EFFORT }),
    sessionId: result.sessionId ?? null, exitCode: result.exitCode ?? null, turnEnd: result.turnEnd ?? null, diagnostic,
    stepsEnded: result.stepsEnded ?? 0, usageComplete: result.usageComplete === true, steps: result.metrics?.steps ?? 0,
    toolCalls: result.metrics?.toolCalls ?? 0, rejections: result.metrics?.rejections ?? [], agentConfigHash,
  };
  await privateWrite(join(directory, role === "AGENT" ? "reviews.json" : "drafts.json"), output);
  await privateWrite(join(directory, "worker.json"), JSON.stringify(worker, null, 2));
  await privateWrite(join(directory, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  process.stderr.write(`${role === "AGENT" ? "reviewer" : "proposer"}: ${outcome}${diagnostic ? ` (${diagnostic})` : ""}\n`);
  return outcome === "ERROR" ? 1 : 0;
}

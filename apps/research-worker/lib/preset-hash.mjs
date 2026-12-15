// The proposer and reviewer preset hashes, shared by the worker (cli.mjs) and the engine (packages/evolution/src/cli.ts imports this file
// in-process), so the two can never drift. No CLI, credentials, external packages or network needed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root this file belongs to. */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const runtimeFiles = [
  ["lib/harness-run.mjs", "apps/research-worker/lib/harness-run.mjs"],
  ["lib/codex-home.mjs", "apps/research-worker/lib/codex-home.mjs"],
  ["lib/codex-runtime.mjs", "apps/research-worker/lib/codex-runtime.mjs"],
];

/** Files that affect the proposal task, the model's tools, or the recording, in hash order. */
export const PRESET_FILE_PATHS = Object.freeze([
  ["cli.mjs", "apps/research-worker/proposer/cli.mjs"],
  ["tools.mjs", "apps/research-worker/proposer/tools.mjs"],
  ...runtimeFiles,
  ["references/lunhui/extracted.txt", "references/lunhui/extracted.txt"],
  ["contracts/proposal-draft.schema.json", "contracts/proposal-draft.schema.json"],
  ["contracts/proposal.schema.json", "contracts/proposal.schema.json"],
].map((entry) => Object.freeze(entry)));

/** [name, absolute path] of the preset files under `root` (default: this repository). */
export function presetFiles(root = REPO_ROOT) {
  return Object.freeze(PRESET_FILE_PATHS.map(([name, rel]) => Object.freeze([name, join(root, rel)])));
}

/** SHA-256 of JSON.stringify([[name, text], …]) over `files` ([name, absolute path]), in that order. */
export function presetHashOf(files = presetFiles()) {
  const parts = files.map(([name, path]) => [name, readFileSync(path, "utf8")]);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Files that define the reviewer, in hash order, plus the agent configuration hash below. */
export const REVIEWER_PRESET_FILE_PATHS = Object.freeze([
  ["cli.mjs", "apps/research-worker/reviewer/cli.mjs"],
  ["tools.mjs", "apps/research-worker/reviewer/tools.mjs"],
  ...runtimeFiles,
  ["contracts/agent-config.schema.json", "contracts/agent-config.schema.json"],
].map((entry) => Object.freeze(entry)));

/** [name, absolute path] of the reviewer preset files under `root` (default: this repository). */
export function reviewerPresetFiles(root = REPO_ROOT) {
  return Object.freeze(REVIEWER_PRESET_FILE_PATHS.map(([name, rel]) => Object.freeze([name, join(root, rel)])));
}

/**
 * The reviewer's presetHash for one agent config: SHA-256 of JSON.stringify([["agentConfigHash", h], [name, text], …]) over
 * `files` in order. The config hash is in it because the config (persona, tools, budgets, model, effort) changes what the
 * model sees; the files cover the code around it.
 */
export function reviewerPresetHashOf(agentConfigHash, files = reviewerPresetFiles()) {
  if (typeof agentConfigHash !== "string" || !/^[0-9a-f]{64}$/.test(agentConfigHash))
    throw new Error(`not an agent config hash: ${String(agentConfigHash)}`);
  const parts = files.map(([name, path]) => [name, readFileSync(path, "utf8")]);
  return createHash("sha256").update(JSON.stringify([["agentConfigHash", agentConfigHash], ...parts])).digest("hex");
}

// The proposer and reviewer preset hashes, shared by the worker (cli.mjs) and the engine (packages/evolution/src/cli.ts imports this file
// in-process), so the two can never drift. Pure: node:fs and node:crypto only, no dsh, no ajv, no network.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root this file belongs to. */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Every file that changes what the model sees or what is accepted, in hash order (documented in SPIKE.md), as
 * [name, path relative to the repository root]: the profile patch, the plugin, the tools (which hold the task text), the run
 * library (env, timeout, event projection), the rulebook passages, and the two contracts the submission is validated against.
 */
export const PRESET_FILE_PATHS = Object.freeze([
  ["cordis.patch.yml", "apps/research-worker/proposer/cordis.patch.yml"],
  ["plugin.mjs", "apps/research-worker/proposer/plugin.mjs"],
  ["tools.mjs", "apps/research-worker/proposer/tools.mjs"],
  ["lib/harness-run.mjs", "apps/research-worker/lib/harness-run.mjs"],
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

/**
 * The reviewer preset's files, in hash order (documented in reviewer/README.md): the profile patch (with its persona and
 * reasoning-effort slots), the plugin (guard and budgets), the tools (preamble, task text, tool bodies, the reviews check,
 * the persona rendering), the run library, and the agent-config contract the config is checked against.
 */
export const REVIEWER_PRESET_FILE_PATHS = Object.freeze([
  ["cordis.patch.yml", "apps/research-worker/reviewer/cordis.patch.yml"],
  ["plugin.mjs", "apps/research-worker/reviewer/plugin.mjs"],
  ["tools.mjs", "apps/research-worker/reviewer/tools.mjs"],
  ["lib/harness-run.mjs", "apps/research-worker/lib/harness-run.mjs"],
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

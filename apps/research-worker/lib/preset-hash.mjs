// The proposer preset hash, shared by the worker (cli.mjs) and the engine (packages/evolution/src/cli.ts imports this file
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

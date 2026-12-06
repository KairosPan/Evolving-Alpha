// A stand-in for apps/research-worker/proposer/cli.mjs in CLI tests: same arguments, same files and exit codes, no dsh, no
// model, no network, no key. Every invocation is appended to `<dir>/calls.log` so tests can see what the runner started.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STUB_PRESET = "5".repeat(64);
export type StubMode = "ok" | "refuse" | "crash";

const HASH_TS = pathToFileURL(fileURLToPath(new URL("../../data/src/hash.ts", import.meta.url))).href;

/**
 * Writes the stub into `dir` and returns its path. `ok`: writes input.json, drafts.json (`drafts`), run.json (usage 1,000 /
 * 500 tokens, costCny null) and worker.json (usageComplete, an absolute dshHome) into a new --run-dir and exits 0.
 * `refuse`: exits 2 before creating anything, as the worker does on PRESET_MISMATCH and the like. `crash`: exits 1 and
 * leaves no file at all (a worker that died before writing its recording).
 */
export function writeProposerStub(dir: string, mode: StubMode, drafts: unknown[] = []): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `stub-${mode}.mjs`), log = join(dir, "calls.log");
  writeFileSync(join(dir, "drafts.json"), JSON.stringify(drafts));
  writeFileSync(path, `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from ${JSON.stringify(HASH_TS)};
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, key: process.env.DEEPSEEK_API_KEY ?? null, env: Object.keys(process.env).sort() }) + "\\n");
if (argv[0] === "--preset-hash") { process.stdout.write(${JSON.stringify(STUB_PRESET)} + "\\n"); process.exit(0); }
const arg = (k) => argv[argv.indexOf(k) + 1];
if (${JSON.stringify(mode)} === "refuse") { process.stderr.write("proposer: refused (PRESET_MISMATCH): stub\\n"); process.exit(2); }
if (${JSON.stringify(mode)} === "crash") process.exit(1);
const input = JSON.parse(readFileSync(arg("--input"), "utf8"));
const runDir = arg("--run-dir");
mkdirSync(runDir, { mode: 0o700 });
const drafts = readFileSync(${JSON.stringify(join(dir, "drafts.json"))}, "utf8");
writeFileSync(join(runDir, "input.json"), JSON.stringify(input));
writeFileSync(join(runDir, "drafts.json"), drafts);
const run = {
  runId: "stub-run", role: "PROPOSER", inputHash: sha256Hex(canonicalJson(input)), presetHash: input.presetHash, harnessVersion: "stub",
  requestedModel: arg("--model"), responseModels: null, usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, reasoningTokens: 0 },
  costCny: null, outcome: JSON.parse(drafts).length > 0 ? "SUBMITTED" : "NO_SUBMISSION", outputHash: createHash("sha256").update(drafts).digest("hex"),
};
writeFileSync(join(runDir, "run.json"), JSON.stringify(run));
writeFileSync(join(runDir, "worker.json"), JSON.stringify({ usageComplete: true, dshHome: join(runDir, "dsh-home") }));
process.exit(0);
`);
  return path;
}

/** The stub's invocations so far. */
export function stubCalls(dir: string): { argv: string[]; key: string | null; env: string[] }[] {
  try {
    return readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { argv: string[]; key: string | null; env: string[] });
  } catch {
    return [];
  }
}

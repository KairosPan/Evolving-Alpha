// Only the repository's pinned CLI may read this project's login. Never resolve a
// desktop/global binary, forward the parent environment or open a token file.
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HARNESS_VERSION = "0.177.4";
export const DEFAULT_MODEL = "gpt-6.3-astra";
export const SUPPORTED_MODELS = Object.freeze([DEFAULT_MODEL]);
export const REASONING_EFFORT = "ultra";

export const failure = (code) => Object.assign(new Error(code), { code });
const packageRoot = fileURLToPath(new URL("../../../node_modules/@openai/codex/", import.meta.url));

export function codexRuntime({ create = false } = {}) {
  const cliPath = join(packageRoot, "bin", "codex.js");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    if (!lstatSync(cliPath).isFile()) throw failure("HARNESS_NOT_INSTALLED");
  } catch {
    throw failure("HARNESS_NOT_INSTALLED");
  }
  if (manifest.name !== "@openai/codex" || manifest.version !== HARNESS_VERSION)
    throw failure("HARNESS_VERSION_MISMATCH");

  const base = realpathSync(homedir());
  const home = join(base, ".local", "share", "evolving-alpha", "codex");
  // Check every ancestor before creating anything. A link into ~/.codex must
  // never cause a login, config write or logout against the desktop account.
  try {
    let path = base;
    for (const part of [".local", "share", "evolving-alpha", "codex"]) {
      path = join(path, part);
      if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (path === home && (stat.mode & 0o077)))
        throw failure("CONFIG_INVALID");
    }
    for (const entry of ["config.toml", "AGENTS.md", "AGENTS.override.md", "hooks.json", ".codex"]) {
      if (lstatSync(join(home, entry), { throwIfNoEntry: false })) throw failure("CONFIG_INVALID");
    }
    const auth = lstatSync(join(home, "auth.json"), { throwIfNoEntry: false });
    if (auth && (!auth.isFile() || auth.nlink !== 1 || (auth.mode & 0o077))) throw failure("CONFIG_INVALID");
    if (!create && !auth) throw failure("MISSING_CREDENTIAL");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "MISSING_CREDENTIAL") throw failure("MISSING_CREDENTIAL");
    throw failure("CONFIG_INVALID");
  }
  return { cliPath, version: HARNESS_VERSION, home };
}

export function cliOptions({ home }) {
  return {
    cwd: home,
    env: {
      PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      LANG: "en_US.UTF-8", CODEX_HOME: home, HOME: home,
    },
    shell: false,
  };
}

const settings = {
  cli_auth_credentials_store: "file",
  forced_login_method: "chatgpt",
  model_provider: "openai",
  model: DEFAULT_MODEL,
  model_reasoning_effort: REASONING_EFFORT,
  approval_policy: "never",
  sandbox_mode: "read-only",
  web_search: "disabled",
  tool_output_token_limit: 131072,
  project_doc_max_bytes: 0,
  "history.persistence": "none",
  "analytics.enabled": false,
  "skills.bundled.enabled": false,
  "skills.include_instructions": false,
  ...Object.fromEntries([
    "shell_tool", "shell_snapshot", "apps", "plugins", "hooks", "memories", "browser_use",
    "computer_use", "image_generation", "view_image", "multi_agent", "multi_agent_v2",
    "request_permissions_tool", "goals", "tool_suggest", "unbounded_connection_retries",
  ].map((key) => ["features." + key, false])),
};
export const cliFlags = Object.freeze(Object.entries(settings).flatMap(([key, value]) => ["-c", key + "=" + JSON.stringify(value)]));

const statusArgs = ({ cliPath }) => [cliPath, "login", "status", ...cliFlags];
const statusOptions = (runtime) => ({ ...cliOptions(runtime), encoding: "utf8", timeout: 5000, maxBuffer: 32768 });
const loggedIn = ({ stderr, stdout }) => /Logged in (?:with|using) ChatGPT/i.test(stderr + stdout);

export function checkCodexLogin() {
  const runtime = codexRuntime();
  const status = spawnSync(process.execPath, statusArgs(runtime), statusOptions(runtime));
  if (status.error) throw failure("HARNESS_FAILED");
  if (status.status !== 0 || !loggedIn(status)) throw failure("MISSING_CREDENTIAL");
  return runtime;
}

// Avoid blocking the workbench event loop during a status request.
export async function checkCodexLoginAsync() {
  const runtime = codexRuntime();
  const status = await promisify(execFile)(process.execPath, statusArgs(runtime), statusOptions(runtime))
    .catch((err) => { throw failure(err.code === 1 ? "MISSING_CREDENTIAL" : "HARNESS_FAILED"); });
  if (!loggedIn(status)) throw failure("MISSING_CREDENTIAL");
  return runtime;
}

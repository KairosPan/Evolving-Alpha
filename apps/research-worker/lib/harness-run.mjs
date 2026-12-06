// One headless turn of the official DeepSeek Harness, for any research-worker preset. Rewritten after
// frontend/harness/runner.mjs (not imported): the pinned launcher from this package's node_modules only, a fresh private
// run directory with its own DSH_HOME and an empty bundle list, a complete profile tree from the preset's patch (no
// dsh-base, shell, fs, MCP, plugin manager, session-log or package-inventory upload), and a child environment built from a
// whitelist. No model request is made here; the official launcher makes it, and only when a credential is passed.
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HARNESS_VERSION = "0.2.0-rc.2";
export const DEFAULT_MODEL = "deepseek-flash";
export const SUPPORTED_MODELS = Object.freeze(["deepseek-flash", "deepseek-v4-pro"]);

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(HERE, "..");
const PINNED_CLI = join(PACKAGE_ROOT, "node_modules/@deepseek-ai/dsh/lib/bin.js");
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS = 400;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 600_000;
const ROLE = /^[a-z][a-z-]{0,30}$/;
const INPUT_FILE = /^[a-z][a-z0-9-]{0,40}\.json$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** dsh's launcher prints a failed turn as `dsh: <CODE>: <message>`; only the code is read, and only these codes. */
const LAUNCHER_CODES = Object.freeze({ MISSING_CREDENTIAL: "MISSING_CREDENTIAL", AUTH: "AUTH_FAILED", QUOTA: "BALANCE_REQUIRED",
  RATE_LIMIT: "RATE_LIMITED" });
const USAGE_KEYS = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The pinned official launcher of this package (or `dshCliPath`, version-checked the same way). Never installs anything. */
export async function resolveHarnessRuntime({ dshCliPath } = {}) {
  let cliPath;
  try {
    cliPath = await realpath(dshCliPath ? resolve(dshCliPath) : PINNED_CLI);
  } catch {
    throw fail("HARNESS_NOT_INSTALLED", `Run npm --prefix apps/research-worker ci to install @deepseek-ai/dsh@${HARNESS_VERSION}.`);
  }
  const packagePath = join(dirname(dirname(cliPath)), "package.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(packagePath, "utf8"));
  } catch {
    throw fail("HARNESS_NOT_INSTALLED", "The harness launcher has no readable package manifest.");
  }
  if (manifest.name !== "@deepseek-ai/dsh" || manifest.version !== HARNESS_VERSION)
    throw fail("HARNESS_VERSION_MISMATCH", `Expected official @deepseek-ai/dsh ${HARNESS_VERSION}.`);
  return { cliPath, packagePath, version: manifest.version };
}

/**
 * Whitelisted metadata of one `--json` line: never model prose, reasoning, tool inputs or results, paths or error text.
 * A tool call keeps its name only when it is one of the preset's `toolNames`; any other name becomes "OTHER".
 */
export function safeEvent(raw, toolNames = []) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "session" && typeof raw.sessionId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(raw.sessionId))
    return { type: "session", sessionId: raw.sessionId };
  if (raw.type === "status" && ["turn_start", "step_start", "step_end", "turn_end"].includes(raw.phase)) {
    const event = { type: "status", phase: raw.phase };
    for (const key of ["turn", "step"]) if (Number.isSafeInteger(raw[key]) && raw[key] >= 0 && raw[key] <= 1000) event[key] = raw[key];
    if (raw.phase === "step_end" && raw.usage && typeof raw.usage === "object") {
      const usage = {};
      for (const key of USAGE_KEYS) if (Number.isSafeInteger(raw.usage[key]) && raw.usage[key] >= 0) usage[key] = raw.usage[key];
      if (Object.keys(usage).length) event.usage = usage;
    }
    const reason = typeof raw.reason === "object" ? raw.reason?.kind : raw.reason;
    if (raw.phase === "turn_end" && typeof reason === "string" && /^[a-z_-]{1,40}$/.test(reason)) event.reason = reason;
    return event;
  }
  if (raw.type === "tool_call") return { type: "tool_call", tool: toolNames.includes(raw.tool) ? raw.tool : "OTHER" };
  if (raw.type === "tool_result" && ["error", "completed"].includes(raw.status)) return { type: "tool_result", status: raw.status };
  if (raw.type === "final") return { type: "final" };
  return null;
}

/**
 * Creates a new private run directory (exclusive: an existing one is refused), its own DSH_HOME with the `lunhui-<role>`
 * profile (empty bundles, the preset's complete patch with its plugin path filled in), and writes `inputs` (file name →
 * JSON value) into the run directory, 0600, exclusive. Returns the runtime, paths and the whitelisted child environment.
 */
export async function prepareRun({ role, inputs, runDirectory, model = DEFAULT_MODEL, patchPath, pluginPath, task, toolNames = [],
  dshCliPath }) {
  if (!Array.isArray(toolNames) || !toolNames.every((t) => typeof t === "string" && TOOL_NAME.test(t)))
    throw fail("INVALID_PRESET", "Tool names must be plain lowercase identifiers.");
  if (typeof role !== "string" || !ROLE.test(role)) throw fail("INVALID_ROLE", "A lowercase preset role is required.");
  if (!SUPPORTED_MODELS.includes(model)) throw fail("INVALID_MODEL", "Unsupported DeepSeek model selection.");
  if (!runDirectory || typeof runDirectory !== "string") throw fail("INVALID_RUN_DIRECTORY", "A new private run directory is required.");
  if (!inputs || typeof inputs !== "object") throw fail("INVALID_INPUT", "Inputs must be a map of file names to JSON values.");
  const files = Object.entries(inputs).map(([name, value]) => {
    if (!INPUT_FILE.test(name)) throw fail("INVALID_INPUT", "Input file names must be plain lowercase .json names.");
    return [name, JSON.stringify(value)];
  });
  if (files.reduce((s, [, text]) => s + Buffer.byteLength(text), 0) > MAX_INPUT_BYTES)
    throw fail("INVALID_INPUT", "Inputs exceed the harness byte budget.");
  const patchText = await readFile(patchPath, "utf8");
  if (!patchText.includes("__LUNHUI_PLUGIN_PATH__")) throw fail("INVALID_PRESET", "The preset patch names no plugin slot.");
  const runtime = await resolveHarnessRuntime({ dshCliPath });
  const directory = resolve(runDirectory);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw fail("RUN_DIRECTORY_EXISTS", "Each run must use a new run directory.");
    throw error;
  }
  await chmod(directory, 0o700);
  const profileName = `lunhui-${role}`;
  const dshHome = join(directory, "dsh-home");
  const profile = join(dshHome, "profiles", profileName);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const privateWrite = (file, content) => writeFile(file, content, { mode: 0o600, flag: "wx" });
  for (const [name, text] of files) await privateWrite(join(directory, name), text);
  await privateWrite(join(profile, "package.json"),
    JSON.stringify({ name: `${profileName}-profile`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }));
  await privateWrite(join(profile, "cordis.patch.yml"), patchText.replace("__LUNHUI_PLUGIN_PATH__", JSON.stringify(resolve(pluginPath))));
  const env = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: "1",
    LUNHUI_DSH_PACKAGE: runtime.packagePath,
    LUNHUI_RUN_DIRECTORY: directory,
    LUNHUI_MODEL: model,
  };
  return { runtime, directory, profile, profileName, dshHome, env, model, task: typeof task === "string" ? task : "",
    toolNames: Object.freeze([...toolNames]) };
}

/**
 * Fixed classification of one complete stderr line; raw provider text is never kept. Only the launcher's own failure line
 * (`dsh: <CODE>: …`, where the DeepSeek adapter maps HTTP 401/403 to AUTH, 402 to QUOTA and 429 to RATE_LIMIT) counts,
 * plus this preset's budget sentinels on such a line. Numbers elsewhere in a message never match.
 */
export function classifyStderrLine(line) {
  const m = /^dsh: ([A-Z][A-Z_]{1,40}): /.exec(line);
  if (!m) return null;
  if (Object.hasOwn(LAUNCHER_CODES, m[1])) return LAUNCHER_CODES[m[1]];
  if (/\bLUNHUI_(?:STEP|TOOL)_BUDGET: /.test(line)) return "BUDGET_EXCEEDED";
  return null;
}

/**
 * Runs the prepared profile once, headless, the task on stdin. `apiKey` absent: the launcher starts without a credential
 * and refuses the provider request itself (MISSING_CREDENTIAL), which the offline tests rely on. Usage is the sum of the
 * `step_end` usage the launcher reports; `usageComplete` is false when any ended step reported none (a cost then is
 * unknown). rc.2 does not surface the provider's model id (SPIKE.md), so `responseModels` is null.
 */
export async function runHeadless({ prepared, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, signal }) {
  if (apiKey !== undefined && (typeof apiKey !== "string" || !apiKey.trim() || /[\r\n\0]/.test(apiKey)))
    throw fail("INVALID_CREDENTIAL", "A DeepSeek API credential must be one non-empty line.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS)
    throw fail("INVALID_TIMEOUT", "Harness deadline must be between 1 and 600 seconds.");
  if (signal?.aborted) throw fail("ABORTED", "Run was cancelled.");
  const { runtime, directory, env, profileName } = prepared;
  const events = [];
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  let usageComplete = true, stepsEnded = 0, sessionId = null, turnEnd = null, failure = null, diagnostic = null;
  let outputBytes = 0, buffer = "", errBuffer = "";
  const childEnv = apiKey === undefined ? { ...env } : { ...env, DEEPSEEK_API_KEY: apiKey };
  const exitCode = await new Promise((resolveExit, reject) => {
    const child = spawn(process.execPath, [runtime.cliPath, "--profile", profileName, "--json", "-"],
      { cwd: directory, env: childEnv, stdio: ["pipe", "pipe", "pipe"], shell: false });
    let killTimer;
    const stop = (code, message) => {
      if (failure) return;
      failure = fail(code, message);
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref();
    };
    const timer = setTimeout(() => stop("HARNESS_TIMEOUT", "Harness exceeded its deadline."), timeoutMs);
    const abort = () => stop("ABORTED", "Run was cancelled.");
    signal?.addEventListener("abort", abort, { once: true });
    const consume = (line) => {
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        return;
      }
      const event = safeEvent(raw, prepared.toolNames ?? []);
      if (!event) return;
      if (event.type === "session") sessionId = event.sessionId;
      if (event.type === "status" && event.phase === "step_end") {
        stepsEnded += 1;
        if (!event.usage) usageComplete = false;
        else {
          if (!Number.isSafeInteger(event.usage.inputTokens) || !Number.isSafeInteger(event.usage.outputTokens)) usageComplete = false;
          for (const key of Object.keys(usage)) usage[key] += event.usage[key] ?? 0;
        }
      }
      if (event.type === "status" && event.phase === "turn_end") turnEnd = event.reason ?? null;
      if (events.length < MAX_EVENTS) events.push({ ...event, at: new Date().toISOString() });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_OUTPUT_BYTES) return stop("HARNESS_OUTPUT_LIMIT", "Harness output exceeded its byte budget.");
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) consume(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      outputBytes += Buffer.byteLength(chunk);
      errBuffer += chunk;
      const lines = errBuffer.split("\n");
      errBuffer = lines.pop().slice(-4096);
      for (const line of lines) diagnostic = classifyStderrLine(line) ?? diagnostic;
      if (outputBytes > MAX_OUTPUT_BYTES) stop("HARNESS_OUTPUT_LIMIT", "Harness output exceeded its byte budget.");
    });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
    };
    child.once("error", () => {
      cleanup();
      reject(fail("HARNESS_LAUNCH_FAILED", "The pinned official harness could not be launched."));
    });
    child.once("close", (code) => {
      cleanup();
      if (buffer) consume(buffer);
      if (errBuffer) diagnostic = classifyStderrLine(errBuffer) ?? diagnostic;
      resolveExit(code);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prepared.task);
  });
  await writeFile(join(directory, "events.json"), JSON.stringify(events, null, 2), { mode: 0o600 });
  let metrics = null;
  try {
    metrics = JSON.parse(await readFile(join(directory, "metrics.json"), "utf8"));
  } catch {
    /* the plugin never started: nothing was submitted */
  }
  return {
    exitCode, events, sessionId, turnEnd, stepsEnded, diagnostic: failure?.code ?? diagnostic, usage, usageComplete,
    responseModels: null, submitted: metrics?.submitted === true, metrics,
  };
}

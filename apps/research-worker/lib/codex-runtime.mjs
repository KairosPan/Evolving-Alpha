// One ephemeral Codex CLI app-server per research turn, over private stdio.
// The host owns the business tools and validation. The CLI receives no file paths,
// inherited keys or executable tools. Free-form messages never become a submission.
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  DEFAULT_MODEL, REASONING_EFFORT, HARNESS_VERSION, codexRuntime, cliFlags, cliOptions, failure,
} from "./codex-home.mjs";

export { DEFAULT_MODEL, REASONING_EFFORT, SUPPORTED_MODELS, HARNESS_VERSION, checkCodexLogin, checkCodexLoginAsync } from "./codex-home.mjs";

const MAX_BYTES = 4 * 1024 * 1024;
// The CLI reports output tokens at response completion. Reject oversize
// responses then, even if a submit tool has already staged an answer.
const MAX_STEP_OUTPUT_TOKENS = 8192;
// An uncapped turn: its responses may be as long as the model writes, and its time is what
// ends it. What is left here is far above any real turn (they take 3 to 8 responses, and the
// CLI echoes a few hundred KB): it stops one gone in circles, or a CLI gone wrong.
const UNCAPPED = { steps: 100, toolCalls: 200, stepOutputTokens: Infinity, bytes: 256 * 1024 * 1024 };
const MAX_TIMEOUT_MS = 600000, MAX_TIMER_MS = 2 ** 31 - 1;
const categories = new Set(["SCHEMA", "REFERENCE", "TEXT", "TIME_SCOPE", "UNSUPPORTED_SCOPE", "EXECUTION_CONTENT", "BYTE_LIMIT"]);
const feedbackCodes = new Set(["INVALID_ANALYSIS", "INVALID_REVIEWS", "INVALID_DRAFTS", "PASSAGE_REFUSED"]);
const allowedItems = new Set(["userMessage", "agentMessage", "reasoning", "plan", "dynamicToolCall"]);
const bounded = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max;
const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

function toolSpec({ name, description, parameters }) {
  const properties = {}, required = [];
  for (const [key, param] of Object.entries(parameters)) {
    if (param.type !== "string") throw failure("INVALID_PRESET");
    properties[key] = { type: "string", description: param.description };
    if (param.required) required.push(key);
  }
  return { type: "function", name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

function checkArgs(args, parameters) {
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some((key) => !Object.hasOwn(parameters, key) || typeof args[key] !== "string")
    || Object.keys(parameters).some((key) => parameters[key].required && !Object.hasOwn(args, key)))
    throw Object.assign(new Error("请按工具定义传入参数，所有字段均为字符串。"), { code: "INVALID_ANALYSIS", category: "SCHEMA" });
}

function serverError(error) {
  const info = error?.codexErrorInfo;
  if (info === "modelNotFound") return failure("INVALID_MODEL");
  if (info === "unauthorized") return failure("HARNESS_AUTH_FAILED");
  if (["usageLimitExceeded", "rateLimitExceeded", "sessionBudgetExceeded"].includes(info)) return failure("HARNESS_RATE_LIMITED");
  return failure("HARNESS_FAILED");
}

function checkThread(result) {
  const { thread, sandbox } = result;
  if (result.model !== DEFAULT_MODEL || result.reasoningEffort !== REASONING_EFFORT || result.modelProvider !== "openai")
    throw failure("INVALID_MODEL");
  if (thread?.cliVersion !== HARNESS_VERSION) throw failure("HARNESS_VERSION_MISMATCH");
  if (!validId(thread.id) || !thread.ephemeral || thread.environments?.length !== 0 || result.instructionSources?.length !== 0
    || sandbox?.type !== "readOnly" || sandbox.networkAccess !== false || result.approvalPolicy !== "never")
    throw failure("CONFIG_INVALID");
  return thread.id;
}

// Codex reports total input inclusive of cache hits. The ledger stores hits
// separately. Reasoning is a subset of output. Never sum cumulative snapshots.
function stepUsage(raw) {
  const { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens } = raw ?? {};
  if (![inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)
    || cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens) return null;
  return { inputTokens: inputTokens - cachedInputTokens, outputTokens, cacheReadTokens: cachedInputTokens,
    reasoningTokens: reasoningOutputTokens };
}

/** Process server requests serially, including parallel tool calls. All observable events are constructed here. */
async function converse({ child, lines, runtime, tools, task, instructions, caps }, state, signal, emit) {
  const registry = new Map(tools.map((t) => [t.name, t]));
  const { metrics } = state;
  const send = (msg) => {
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify(msg) + "\n");
  };
  const request = (id, method, params) => send({ id, method, params });
  let expected = 1, turnId, previousTotal;
  request(1, "initialize", { clientInfo: { name: "evolving_alpha", version: "1.0.0" }, capabilities: { experimentalApi: true } });
  for await (const line of lines) {
    signal.throwIfAborted();
    const { id, result, error, method, params } = JSON.parse(line);
    if (id !== undefined && !method) {
      if (id !== expected++ || error || !result) throw serverError(error);
      if (id === 1) {
        if (result.codexHome !== runtime.home) throw failure("CONFIG_INVALID");
        send({ method: "initialized" });
        request(2, "account/read", { refreshToken: false });
      } else if (id === 2) {
        if (result.account?.type !== "chatgpt") throw failure("HARNESS_AUTH_FAILED");
        request(3, "thread/start", {
          model: DEFAULT_MODEL, modelProvider: "openai", allowProviderModelFallback: false,
          approvalPolicy: "never", sandbox: "read-only", ephemeral: true, environments: [],
          baseInstructions: instructions + "\n只能使用本轮列出的业务工具。独立的读取可并行。提交成功后勿再调用工具，只答 OK。",
          dynamicTools: tools.map(toolSpec),
        });
      } else if (id === 3) {
        state.sessionId = checkThread(result);
        emit({ type: "session", sessionId: state.sessionId });
        request(4, "turn/start", { threadId: state.sessionId, model: DEFAULT_MODEL, effort: REASONING_EFFORT,
          environments: [], input: [{ type: "text", text: task }] });
      } else if (id === 4 && validId(result.turn?.id)) {
        turnId = result.turn.id;
        emit({ type: "status", phase: "turn_start", turn: 1 });
      } else throw failure("HARNESS_INCOMPLETE");
      continue;
    }
    if (method === "model/rerouted") throw failure("INVALID_MODEL");
    if (method === "account/updated" && params.authMode !== "chatgpt") throw failure("HARNESS_AUTH_FAILED");
    if (method === "error" && !params.willRetry) throw serverError(params.error);
    if (id !== undefined || method === "turn/completed" || method === "thread/tokenUsage/updated" || method === "item/started") {
      if (!turnId || params.threadId !== state.sessionId || (params.turnId ?? params.turn?.id) !== turnId)
        throw failure("HARNESS_INCOMPLETE");
    }
    if (id !== undefined) {
      // Reject approvals, elicitation, unregistered tools and any work after a valid submission.
      const tool = registry.get(params.tool);
      if (method !== "item/tool/call" || params.namespace != null || !tool || state.submitted)
        throw failure("HARNESS_INCOMPLETE");
      if (++metrics.toolCalls > caps.toolCalls || metrics.steps >= caps.steps) throw failure("HARNESS_BUDGET_EXCEEDED");
      emit({ type: "tool_call", tool: tool.name });
      let text, success = false, submitted = false;
      try {
        checkArgs(params.arguments, tool.parameters);
        text = await tool.execute(params.arguments, { signal, concludeTurn() { submitted = true; } });
        signal.throwIfAborted();
        if (typeof text !== "string") throw failure("HARNESS_FAILED");
        state.submitted = submitted;
        success = true;
      } catch (err) {
        if (!feedbackCodes.has(err?.code)) throw failure("HARNESS_FAILED");
        const category = err.code === "INVALID_ANALYSIS" ? (categories.has(err.category) ? err.category : "OTHER") : err.code;
        metrics.rejections.push(category);
        if (err.code === "INVALID_ANALYSIS") metrics.validationRejections.push(category);
        text = err.message.slice(0, 2048);
      }
      emit({ type: "tool_result", status: success ? "completed" : "error" });
      send({ id, result: { success, contentItems: [{ type: "inputText", text }] } });
    } else if (method === "item/started" && !allowedItems.has(params.item?.type)) {
      throw failure("HARNESS_INCOMPLETE");
    } else if (method === "thread/tokenUsage/updated") {
      const total = stepUsage(params.tokenUsage?.total);
      if (total && previousTotal && Object.keys(total).every((key) => total[key] === previousTotal[key])) continue;
      const usage = stepUsage(params.tokenUsage?.last);
      if (!usage || !total) state.usageComplete = false;
      if (total) state.usage = total;
      else if (usage) for (const key of Object.keys(usage)) state.usage[key] += usage[key];
      previousTotal = total;
      metrics.steps++;
      emit({ type: "status", phase: "step_end", step: metrics.steps, ...(usage && { usage }) });
      if (metrics.steps > caps.steps || usage?.outputTokens > caps.stepOutputTokens)
        throw failure("HARNESS_BUDGET_EXCEEDED");
    } else if (method === "turn/completed") {
      if (params.turn.status !== "completed" || params.turn.error) throw serverError(params.turn.error);
      if (!metrics.steps) throw failure("HARNESS_INCOMPLETE");
      return;
    }
  }
  throw failure("HARNESS_INCOMPLETE");
}

/** One turn. It has its own caps (maxSteps, maxToolCalls), or is `uncapped`: then only timeoutMs ends it. */
export async function runCodexTurn({ directory, task, instructions, tools, maxSteps, maxToolCalls, timeoutMs,
  uncapped = false, signal, onWorkerStarted, onEvent }) {
  if (signal?.aborted) throw failure("ABORTED");
  if (!bounded(timeoutMs, uncapped === true ? MAX_TIMER_MS : MAX_TIMEOUT_MS) || timeoutMs < 1000) throw failure("INVALID_TIMEOUT");
  if (typeof uncapped !== "boolean" || (!uncapped && (!bounded(maxSteps, 8) || !bounded(maxToolCalls, 16)))
    || typeof task !== "string" || typeof instructions !== "string"
    || !tools.length || new Set(tools.map((t) => t.name)).size !== tools.length
    || tools.some((t) => !/^[a-z][a-z_]{0,63}$/.test(t.name))) throw failure("INVALID_PRESET");

  const caps = uncapped ? UNCAPPED
    : { steps: maxSteps, toolCalls: maxToolCalls, stepOutputTokens: MAX_STEP_OUTPUT_TOKENS, bytes: MAX_BYTES };
  // account/read checks the actual process before it receives any task.
  const runtime = codexRuntime();
  const state = {
    sessionId: null, submitted: false, usageComplete: true, responseModels: null,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 },
    metrics: { steps: 0, toolCalls: 0, rejections: [], validationRejections: [], tools: tools.map((t) => t.name) },
    events: [],
  };
  const emit = (event) => {
    const safe = Object.freeze({ ...event, at: new Date().toISOString() });
    state.events.push(safe);
    try { onEvent?.(safe); } catch { /* Observers do not control inference. */ }
  };
  const child = spawn(process.execPath, [runtime.cliPath, "app-server", "--listen", "stdio://", "--strict-config", ...cliFlags],
    cliOptions(runtime));
  const control = new AbortController();
  const stop = (code) => control.abort(failure(code));
  const cancel = () => stop("ABORTED");
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => stop("HARNESS_TIMEOUT"), timeoutMs);
  let bytes = 0;
  const count = (chunk) => {
    bytes += chunk.length;
    if (bytes > caps.bytes) stop("HARNESS_OUTPUT_LIMIT");
  };
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.once("error", () => stop("HARNESS_FAILED"));
  child.stdin.on("error", () => stop("HARNESS_INCOMPLETE"));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("error", () => stop("HARNESS_FAILED"));
  child.stderr.on("error", () => stop("HARNESS_FAILED"));
  child.stdout.on("data", count);
  child.stderr.on("data", count);

  const ownership = Promise.resolve().then(() => onWorkerStarted?.({ pid: child.pid }));
  async function start() {
    try { await ownership; } catch { throw failure("STORAGE_FAILED"); }
    control.signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) throw failure("HARNESS_INCOMPLETE");
    await converse({ child, lines, runtime, tools, task, instructions, caps }, state, control.signal, emit);
    child.stdin.end();
    if (await closed !== 0) throw failure("HARNESS_INCOMPLETE");
  }

  let problem;
  try {
    await Promise.race([start(), new Promise((_, reject) => {
      control.signal.addEventListener("abort", () => reject(control.signal.reason), { once: true });
      control.signal.throwIfAborted();
    })]);
  } catch (err) {
    problem = err?.code && err.message === err.code ? err : failure("HARNESS_FAILED");
    control.abort(problem);
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
    await closed;
    clearTimeout(kill);
    // A pending PID write must settle before the caller releases its run lock.
    await ownership.catch(() => {});
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    lines.close();
  }
  state.exitCode = child.exitCode;
  state.stepsEnded = state.metrics.steps;
  state.turnEnd = problem ? "error" : "completed";
  state.diagnostic = problem?.code ?? null;
  if (problem) state.submitted = state.usageComplete = false;
  state.metrics.submitted = state.submitted;
  emit({ type: "status", phase: "turn_end", reason: state.turnEnd });
  if (!problem) emit({ type: "final" });
  try {
    for (const key of ["events", "metrics"])
      await writeFile(join(directory, key + ".json"), JSON.stringify(state[key], null, 2), { flag: "wx", mode: 0o600 });
  } catch { throw failure("STORAGE_FAILED"); }
  if (problem) throw Object.assign(problem, { result: state });
  return state;
}

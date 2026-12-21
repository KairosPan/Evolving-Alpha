import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { runCodexTurn } from "../../apps/research-worker/lib/codex-runtime.mjs";
import { CODEX_RUNTIME } from "../analysis-config.mjs";
import { validateAnalysis } from "../analysis-contract.mjs";
import { validateNaming } from "../line-naming.mjs";
import { analysisPreset } from "./plugin.mjs";
import { validateAnswer } from "../line-answer-contract.mjs";
import { linesPreset } from "./lines-plugin.mjs";
import { answerPreset } from "./answer-plugin.mjs";
import { ROUNDS, validatePlan } from "../plan-contract.mjs";
import { planPreset } from "./plan-plugin.mjs";

const MAX_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
// A turn is not three responses (read, submit, reply): the pinned model reaches
// the tools through the CLI's `exec`, whose output is cut at about 10,000
// tokens a response, so it pages through the evidence, and the closing reply
// after an accepted submission is a response too. A 38 KB line took five
// reads, the submission and the reply (seven, 2026-12-16; over the six this
// was then, so the accepted answer was thrown away). Eight is the most the
// runtime takes.
const MAX_STEPS = 8;
const MAX_TOOL_CALLS = 10;
// How to read in one response: the script's first line may raise the cut (the
// inputs are 256 KiB at most, so this covers them whole). With this line the
// same 38 KB line took four responses (2026-12-17).
const READ_WHOLE = '\n读取工具返回的内容很长，默认只显示前一万个 token，其余会被截掉。经 exec 读取时，在脚本第一行写 // @exec: {"max_output_tokens": 80000}，把两份内容一次完整输出，不要分几次翻页。';
// A plan turn writes conditional buys: one writing response took about 11,000
// output tokens (9,500 of them reasoning) and 330 s (2026-12-21), over the
// runtime's default 8,192 a response and the 180 s the other turns get. Only
// the plan turn gets the larger cap and up to 600 s; the round's deadline still
// bounds the time it is given (plan-model.mjs).
const TURN_TIMEOUT_MS = 180000, PLAN_TIMEOUT_MS = 600000, PLAN_STEP_OUTPUT_TOKENS = 32768;
const privateWrite = (path, text) => writeFile(path, text, { mode: 0o600, flag: "wx" });
const fail = (code, message) => Object.assign(new Error(message), { code });

async function createPrivateRun(runDirectory, inputs) {
  if (typeof runDirectory !== "string" || !runDirectory)
    throw fail("INVALID_RUN_DIRECTORY", "A new private run directory is required.");
  const bytes = Object.values(inputs).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  if (bytes > MAX_INPUT_BYTES) throw fail("INVALID_CONTEXT", "Research input exceeds the byte budget.");
  const directory = resolve(runDirectory);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw fail("RUN_DIRECTORY_EXISTS", "Each run requires a new directory.");
    throw error;
  }
  for (const [file, text] of Object.entries(inputs)) await privateWrite(join(directory, file), text);
  return directory;
}

// The client owns tool state. The CLI gets values only, never paths or write access.
// A validated submission stays in memory until the runtime confirms completion.
function prepareTools({ reads, submit }) {
  const seen = new Set();
  let submission;
  const guard = (exec) => {
    exec.signal.throwIfAborted();
    if (submission) throw new Error("Research turn already submitted.");
  };
  const tools = reads.map(([name, description, value]) => ({
    name,
    description,
    parameters: {},
    async execute(_args, exec) {
      guard(exec);
      seen.add(name);
      return value;
    },
  }));
  tools.push({
    name: submit.name,
    description: submit.description,
    parameters: {
      [submit.field]: { type: "string", required: true, description: submit.fieldDescription },
    },
    async execute(args, exec) {
      guard(exec);
      if (seen.size !== reads.length)
        throw fail("INVALID_ANALYSIS", `请先读取 ${reads.map(([name]) => name).join("、")}，再提交。`);
      try {
        const raw = args[submit.field];
        if (typeof raw !== "string") throw new Error("提交内容必须是 JSON 字符串。");
        const body = JSON.stringify(submit.validate(raw), null, 2) + "\n";
        if (Buffer.byteLength(body) > MAX_OUTPUT_BYTES) throw new Error("Output exceeds the byte budget.");
        submission = body;
      } catch (error) {
        const { category, message } = submit.feedback(error);
        throw Object.assign(fail("INVALID_ANALYSIS", message), { category });
      }
      exec.concludeTurn();
      return JSON.stringify({ accepted: true });
    },
  });
  return { tools, getSubmission: () => submission };
}

async function runTurn({ directory, preset, options, invoke, validate, maxStepOutputTokens }) {
  const { signal, onEvent, onWorkerStarted, timeoutMs = TURN_TIMEOUT_MS } = options;
  const { tools, getSubmission } = prepareTools(preset);
  const startedAt = new Date().toISOString();
  const result = await invoke({
    directory,
    instructions: preset.instructions + READ_WHOLE,
    task: preset.task,
    tools,
    maxSteps: MAX_STEPS,
    maxToolCalls: MAX_TOOL_CALLS,
    timeoutMs,
    ...(maxStepOutputTokens === undefined ? {} : { maxStepOutputTokens }),
    signal,
    onEvent,
    onWorkerStarted,
  });
  const { sessionId, turnEnd, exitCode, metrics, events } = result;
  const submission = getSubmission();
  if (signal?.aborted) throw fail("ABORTED", "Research run was cancelled.");
  if (!sessionId || exitCode !== 0 || turnEnd !== "completed" || !metrics?.submitted || !submission)
    throw fail("HARNESS_INCOMPLETE", "Codex did not complete a validated submission.");
  if (
    !Number.isSafeInteger(metrics.steps) || metrics.steps < 1 || metrics.steps > MAX_STEPS ||
    !Number.isSafeInteger(metrics.toolCalls) || metrics.toolCalls < tools.length || metrics.toolCalls > MAX_TOOL_CALLS
  ) throw fail("HARNESS_BUDGET_EXCEEDED", "Codex did not satisfy the research budget.");

  // Recheck with the caller's evidence, independently of the tool's private copy.
  let output;
  try {
    output = validate(submission);
  } catch {
    throw fail("INVALID_ANALYSIS", "Submitted output did not pass the host check.");
  }
  const harness = {
    ...CODEX_RUNTIME,
    sessionId,
    startedAt,
    completedAt: new Date().toISOString(),
    steps: metrics.steps,
    toolCalls: metrics.toolCalls,
  };
  await privateWrite(join(directory, "harness.json"), JSON.stringify(harness, null, 2));
  await privateWrite(join(directory, `${preset.submit.field}.json`), submission);
  return { output, harness, events };
}

function checkTurnInputs({ model = CODEX_RUNTIME.model, timeoutMs = TURN_TIMEOUT_MS, signal }, maxTimeoutMs = TURN_TIMEOUT_MS) {
  if (model !== CODEX_RUNTIME.model) throw fail("INVALID_MODEL", "Unsupported Codex model selection.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > maxTimeoutMs)
    throw fail("INVALID_TIMEOUT", `Research deadline must be between 1 and ${maxTimeoutMs / 1000} seconds.`);
  if (signal?.aborted) throw fail("ABORTED", "Research run was cancelled.");
}

export async function runHarnessAnalysis(options, invoke = runCodexTurn) {
  checkTurnInputs(options);
  const { snapshot, context, runDirectory } = options;
  if (!snapshot || !context || context.mode !== "READ_ONLY_RESEARCH")
    throw fail("INVALID_CONTEXT", "A frozen snapshot and validated research context are required.");

  // A historical read must never expose a later live quote.
  const snapshotText = JSON.stringify(
    context.researchDate
      ? {
          provider: context.source,
          mode: "HISTORICAL_DAILY_REVIEW",
          researchDate: context.researchDate,
          frozenAt: context.asOf,
          universe: context.universe,
          evidence: context.evidence,
          note: "研究日期指日线截止日；冻结时间为实际采集时间。仅使用所附历史日线，不含其他日期的公开报价。",
        }
      : snapshot,
  );
  const contextText = JSON.stringify(context);
  const directory = await createPrivateRun(runDirectory, {
    "snapshot.json": snapshotText,
    "context.json": contextText,
  });
  const { output: analysis, harness, events } = await runTurn({
    directory,
    preset: analysisPreset(snapshotText, contextText),
    options,
    invoke,
    validate: (raw) => validateAnalysis(raw, context),
  });
  return {
    analysis,
    harness,
    events,
    artifactPaths: {
      analysis: join(directory, "analysis.json"),
      context: join(directory, "context.json"),
      snapshot: join(directory, "snapshot.json"),
      events: join(directory, "events.json"),
      harness: join(directory, "harness.json"),
    },
  };
}

export async function runHarnessLines(options, invoke = runCodexTurn) {
  checkTurnInputs(options);
  const { evidence, runDirectory } = options;
  if (
    !evidence ||
    evidence.v !== 1 ||
    typeof evidence.date !== "string" ||
    !Array.isArray(evidence.candidates) ||
    !Array.isArray(evidence.lines) ||
    !Array.isArray(evidence.news) ||
    !Array.isArray(evidence.rules)
  ) throw fail("INVALID_CONTEXT", "Frozen naming evidence is required.");
  const evidenceText = JSON.stringify(evidence);
  const directory = await createPrivateRun(runDirectory, { "evidence.json": evidenceText });
  const result = await runTurn({
    directory,
    preset: linesPreset(evidenceText),
    options,
    invoke,
    validate: (raw) => validateNaming(raw, evidence),
  });
  return { ...result, artifacts: { directory } };
}

export async function runHarnessAnswer(options, invoke = runCodexTurn) {
  checkTurnInputs(options);
  const { evidence, runDirectory } = options;
  if (
    !evidence ||
    evidence.v !== 1 ||
    typeof evidence.date !== "string" ||
    typeof evidence.lineId !== "string" ||
    !Array.isArray(evidence.stocks) ||
    !Array.isArray(evidence.events) ||
    !Array.isArray(evidence.news)
  ) throw fail("INVALID_CONTEXT", "Frozen answer evidence is required.");
  // Only the enumerable JSON is written and shown; the hidden maps stay with the caller's object,
  // which both the tool and the host check use.
  const directory = await createPrivateRun(runDirectory, { "evidence.json": JSON.stringify(evidence) });
  const result = await runTurn({
    directory,
    preset: answerPreset(evidence),
    options,
    invoke,
    validate: (raw) => validateAnswer(raw, evidence),
  });
  return { ...result, artifacts: { directory } };
}

export async function runHarnessPlan(options, invoke = runCodexTurn) {
  checkTurnInputs(options, PLAN_TIMEOUT_MS);
  const { evidence, runDirectory, auctionOn = true, bookIds } = options;
  if (
    !evidence ||
    evidence.v !== 1 ||
    typeof evidence.date !== "string" ||
    !ROUNDS.includes(evidence.round) ||
    evidence.stocks === null ||
    typeof evidence.stocks !== "object" ||
    Array.isArray(evidence.stocks)
  ) throw fail("INVALID_CONTEXT", "Frozen plan evidence is required.");
  const round = evidence.round;
  // The whole evidence is kept with the run (rules too); the non-enumerable ids stay with the
  // caller's object, which both the tool and the host check use.
  const directory = await createPrivateRun(runDirectory, { "evidence.json": JSON.stringify(evidence) });
  const result = await runTurn({
    directory,
    preset: planPreset(evidence, { round, auctionOn, bookIds }),
    options,
    invoke,
    validate: (raw) => validatePlan(raw, evidence, { round, auctionOn, bookIds }),
    maxStepOutputTokens: PLAN_STEP_OUTPUT_TOKENS,
  });
  return { ...result, artifacts: { directory } };
}

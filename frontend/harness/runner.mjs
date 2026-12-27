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
import { MAX_EVIDENCE_BYTES } from "../plan-evidence.mjs";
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
const readWhole = (tokens) =>
  `\n读取工具返回的内容很长，默认只显示前一万个 token，其余会被截掉。经 exec 读取时，在脚本第一行写 // @exec: {"max_output_tokens": ${tokens}}，把两份内容一次完整输出，不要分几次翻页。`;
const READ_TOKENS = 80000;
// A plan's evidence may run to 500 KB (plan-evidence.mjs): the most the CLI hands over at once.
const PLAN_READ_TOKENS = 131072;
// How long an uncapped turn's accepted submission waits for the closing reply (2 s as a rule, 29 s
// at most in 46 runs), and what of the turn's time is kept to hand it in. Without the reply it is
// taken all the same, as it is however the turn then ends: the plan (or answer) was accepted, and
// losing it loses the round.
const CLOSING_MS = 30_000, HAND_IN_MS = 3_000;
const privateWrite = (path, text) => writeFile(path, text, { mode: 0o600, flag: "wx" });
const fail = (code, message) => Object.assign(new Error(message), { code });

async function createPrivateRun(runDirectory, inputs, maxBytes = MAX_INPUT_BYTES) {
  if (typeof runDirectory !== "string" || !runDirectory)
    throw fail("INVALID_RUN_DIRECTORY", "A new private run directory is required.");
  const bytes = Object.values(inputs).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  if (bytes > maxBytes) throw fail("INVALID_CONTEXT", "Research input exceeds the byte budget.");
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
function prepareTools({ reads, submit }, accepted = () => {}) {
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
        accepted();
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

// `uncapped`: no cap on how much the model writes, how many responses it takes or how often it
// calls a tool; only timeoutMs ends the turn (codex-runtime.mjs). The plan's turn and the answer's
// are (2026-12-24, the owner: no limits): with the caps, a plan of conditional buys (one response of 11,000 output
// tokens, 330 s) was thrown away whole (2026-12-21).
async function runTurn({ directory, preset, options, invoke, validate, uncapped = false }) {
  const { signal, onEvent, onWorkerStarted, timeoutMs = 180000 } = options;
  const closing = new AbortController();
  let wait = null;
  const startedMs = Date.now();
  const { tools, getSubmission } = prepareTools(preset, () => {
    if (uncapped) wait = setTimeout(() => closing.abort(), Math.max(0, Math.min(CLOSING_MS, startedMs + timeoutMs - HAND_IN_MS - Date.now())));
  });
  const startedAt = new Date(startedMs).toISOString();
  let result;
  try {
    result = await invoke({
      directory,
      instructions: preset.instructions + readWhole(uncapped ? PLAN_READ_TOKENS : READ_TOKENS),
      task: preset.task,
      tools,
      ...(uncapped ? { uncapped } : { maxSteps: MAX_STEPS, maxToolCalls: MAX_TOOL_CALLS }),
      timeoutMs,
      signal: uncapped ? AbortSignal.any([closing.signal, ...(signal ? [signal] : [])]) : signal,
      onEvent,
      onWorkerStarted,
    });
  } catch (error) {
    // After an accepted submission the turn's work is done, unless the caller stopped it or another model answered.
    if (!uncapped || !getSubmission() || signal?.aborted || error?.code === "INVALID_MODEL" || !error?.result?.sessionId) throw error;
    result = { ...error.result, exitCode: 0, turnEnd: "completed", metrics: { ...error.result.metrics, submitted: true }, closingReply: false };
  } finally {
    clearTimeout(wait);
  }
  const { sessionId, turnEnd, exitCode, metrics, events } = result;
  const submission = getSubmission();
  if (signal?.aborted) throw fail("ABORTED", "Research run was cancelled.");
  if (!sessionId || exitCode !== 0 || turnEnd !== "completed" || !metrics?.submitted || !submission)
    throw fail("HARNESS_INCOMPLETE", "Codex did not complete a validated submission.");
  if (
    !Number.isSafeInteger(metrics.steps) || metrics.steps < 1 || (!uncapped && metrics.steps > MAX_STEPS) ||
    !Number.isSafeInteger(metrics.toolCalls) || metrics.toolCalls < tools.length || (!uncapped && metrics.toolCalls > MAX_TOOL_CALLS)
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
    ...(result.closingReply === false ? { closingReply: false } : {}),
  };
  await privateWrite(join(directory, "harness.json"), JSON.stringify(harness, null, 2));
  await privateWrite(join(directory, `${preset.submit.field}.json`), submission);
  return { output, harness, events };
}

function checkTurnInputs({ model = CODEX_RUNTIME.model, timeoutMs = 180000, signal }, uncapped = false) {
  if (model !== CODEX_RUNTIME.model) throw fail("INVALID_MODEL", "Unsupported Codex model selection.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || (!uncapped && timeoutMs > 180000))
    throw fail("INVALID_TIMEOUT", "Research deadline must be between 1 and 180 seconds.");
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
  checkTurnInputs(options, true);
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
    uncapped: true,
  });
  return { ...result, artifacts: { directory } };
}

export async function runHarnessPlan(options, invoke = runCodexTurn) {
  checkTurnInputs(options, true);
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
  const directory = await createPrivateRun(runDirectory, { "evidence.json": JSON.stringify(evidence) }, MAX_EVIDENCE_BYTES);
  const result = await runTurn({
    directory,
    preset: planPreset(evidence, { round, auctionOn, bookIds }),
    options,
    invoke,
    validate: (raw) => validatePlan(raw, evidence, { round, auctionOn, bookIds }),
    uncapped: true,
  });
  return { ...result, artifacts: { directory } };
}

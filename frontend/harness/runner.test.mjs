import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  buildAnalysisContext,
  validateAnalysis,
} from "../analysis-contract.mjs";
import {
  HARNESS_VERSION,
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
  resolveHarnessRuntime,
  prepareHarnessRun,
  runHarnessAnalysis,
  safeHarnessEvent,
} from "./runner.mjs";
import {
  apply,
  buildFactChecks,
  buildSchemaExample,
  classifyValidationRejection,
} from "./plugin.mjs";

const fixtureSnapshot = () => ({
  provider: "tencent",
  servedAt: "2026-10-12T20:00:00Z",
  receivedAt: "2026-10-12T19:59:59Z",
  cache: { state: "fresh" },
  quotes: [
    {
      symbol: "sh600519",
      provider: "tencent",
      name: "测试证券",
      quotedAt: "2026-10-12T15:00:00+08:00",
      quality: "close",
      last: 100,
      previousClose: 99,
      open: 99,
      high: 102,
      low: 98,
      volumeShares: 10000,
      amountCny: 1000000,
    },
  ],
});
function validAnalysis(context) {
  const evidenceIds = [context.evidence[0].id];
  return {
    summary: "本样本历史报价可供观察，资料仍不足。",
    marketView: {
      scope: "PROVIDED_SAMPLE_ONLY",
      phase: "UNKNOWN",
      basis: "HISTORICAL",
      text: "单证券历史样本不能推断全市场。",
      evidenceIds,
    },
    observations: [
      {
        symbol: "sh600519",
        stance: "WAIT",
        basis: "HISTORICAL",
        thesis: "仅有历史报价，证据有限。",
        evidenceIds,
        counterEvidence: "未提供分钟走势。",
        invalidation: "若来源时间被更正，需重新核验。",
      },
    ],
    risks: ["样本覆盖有限。"],
    missingData: ["缺少分钟成交数据。"],
    nextChecks: ["核验下一完整交易日资料。"],
    conclusion: "WAIT",
  };
}
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-harness-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("only safe metadata crosses the UI event boundary", () => {
  assert.equal(
    safeHarnessEvent({ type: "thinking", text: "private reasoning" }),
    null,
  );
  assert.equal(
    safeHarnessEvent({ type: "text", text: "unvalidated model prose" }),
    null,
  );
  assert.deepEqual(
    safeHarnessEvent({
      type: "tool_call",
      tool: "submit_analysis",
      input: { analysis: "untrusted" },
    }),
    { type: "tool_call", tool: "submit_analysis" },
  );
  assert.equal(safeHarnessEvent({ type: "tool_call", tool: "bash" }), null);
  assert.deepEqual(
    safeHarnessEvent({
      type: "status",
      phase: "turn_end",
      reason: { kind: "completed", error: "secret" },
    }),
    { type: "status", phase: "turn_end", reason: "completed" },
  );
  assert.deepEqual(
    safeHarnessEvent({
      type: "status",
      phase: "step_end",
      usage: {
        inputTokens: 9,
        outputTokens: 4,
        reasoning: "hidden",
        totalTokens: -1,
      },
    }),
    {
      type: "status",
      phase: "step_end",
      usage: { inputTokens: 9, outputTokens: 4 },
    },
  );
});

test("runtime is pinned and prepared profile excludes broad tools and credentials", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const context = buildAnalysisContext(snapshot);
  const prepared = await prepareHarnessRun({
    snapshot,
    context,
    runDirectory: join(dir, "run"),
  });
  assert.equal(prepared.runtime.version, HARNESS_VERSION);
  assert.ok(Object.isFrozen(SUPPORTED_MODELS));
  assert.ok(SUPPORTED_MODELS.includes(DEFAULT_MODEL));
  assert.equal(prepared.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(prepared.env.NODE_OPTIONS, undefined);
  assert.equal(prepared.env.DEEPSEEK_BASE_URL, undefined);
  assert.equal(prepared.env.DSH_TELEMETRY_DISABLED, "1");
  assert.equal((await stat(prepared.directory)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(join(prepared.directory, "context.json"))).mode & 0o777,
    0o600,
  );
  const patch = await readFile(
    join(prepared.profile, "cordis.patch.yml"),
    "utf8",
  );
  for (const name of [
    "dsh-base",
    "dsh-tool-bash",
    "dsh-plugin-manager",
    "dsh-session-log-deepseek",
    "dsh-plugin-package-inventory-deepseek",
    "dsh-mcp-client",
  ])
    assert.equal(patch.includes(`'@deepseek-ai/${name}'`), false);
  assert.equal(
    JSON.parse(await readFile(join(prepared.profile, "package.json"), "utf8"))
      .dsh.profile.bundles.length,
    0,
  );
  await assert.rejects(
    prepareHarnessRun({ snapshot, context, runDirectory: prepared.directory }),
    { code: "RUN_DIRECTORY_EXISTS" },
  );
});

test("historical read tools exclude later quotes and retain dated daily calculations", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  snapshot.servedAt = "2026-11-09T01:12:00Z";
  snapshot.receivedAt = "2026-11-09T01:11:59Z";
  Object.assign(snapshot.quotes[0], {
    quotedAt: "2026-11-09T09:11:58+08:00",
    last: 876543.21,
  });
  const context = buildAnalysisContext(snapshot, {
    researchDate: "2026-11-06",
    histories: [
      {
        provider: "tencent",
        symbol: "sh600519",
        adjustment: "qfq",
        receivedAt: "2026-11-09T01:11:00Z",
        bars: [
          ["2026-11-05", 100],
          ["2026-11-06", 102],
          ["2026-11-09", 110],
        ].map(([date, close]) => ({
          date,
          open: close,
          close,
          high: close + 1,
          low: close - 1,
          volumeShares: 10000,
        })),
      },
    ],
  });
  const prepared = await prepareHarnessRun({
    snapshot,
    context,
    runDirectory: join(dir, "historical"),
  });
  const priorDirectory = process.env.LUNHUI_RUN_DIRECTORY;
  const priorPackage = process.env.LUNHUI_DSH_PACKAGE;
  process.env.LUNHUI_RUN_DIRECTORY = prepared.directory;
  process.env.LUNHUI_DSH_PACKAGE = prepared.runtime.packagePath;
  t.after(() => {
    if (priorDirectory === undefined) delete process.env.LUNHUI_RUN_DIRECTORY;
    else process.env.LUNHUI_RUN_DIRECTORY = priorDirectory;
    if (priorPackage === undefined) delete process.env.LUNHUI_DSH_PACKAGE;
    else process.env.LUNHUI_DSH_PACKAGE = priorPackage;
  });
  const registered = new Map();
  await apply({
    on() {},
    tools: {
      register: (tool) => registered.set(tool.name, tool),
      guard() {},
    },
  });
  const exec = { signal: new AbortController().signal };
  const snapshotText = await registered
    .get("read_market_snapshot")
    .execute({}, exec);
  const historical = JSON.parse(snapshotText);
  assert.equal(historical.researchDate, "2026-11-06");
  assert.equal(historical.frozenAt, new Date(snapshot.servedAt).toISOString());
  assert.equal(historical.quotes, undefined);
  assert.doesNotMatch(snapshotText, /876543\.21|09:11:58/);
  assert.ok(historical.evidence.every((item) => item.kind === "DAILY_HISTORY"));
  assert.equal(historical.evidence[0].data.bars.at(-1)[0], "2026-11-06");
  const strategy = JSON.parse(
    await registered.get("read_strategy_context").execute({}, exec),
  );
  assert.deepEqual(
    validateAnalysis(strategy.schemaExample, context),
    strategy.schemaExample,
  );
  assert.match(strategy.instructions, /context\.researchDate/);
  assert.match(strategy.instructions, /point-in-time/);
  assert.equal(strategy.derivedFactChecks.length, 1);
  assert.deepEqual(strategy.derivedFactChecks[0].closingComparisons, [
    {
      fromDate: "2026-11-05",
      toDate: "2026-11-06",
      fromClose: 100,
      toClose: 102,
      changePercent: 2,
    },
  ]);
  assert.equal(strategy.derivedFactChecks[0].calendarContinuityVerified, false);
});

test("official launcher mounts custom tools and refuses a request without credentials", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const prepared = await prepareHarnessRun({
    snapshot,
    context: buildAnalysisContext(snapshot),
    runDirectory: join(dir, "run"),
  });
  const { exit, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        prepared.runtime.cliPath,
        "--profile",
        "lunhui-analysis",
        "--json",
        "Local bootstrap test without credentials.",
      ],
      {
        cwd: prepared.directory,
        env: prepared.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Bootstrap timed out"));
    }, 10000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exit) => {
      clearTimeout(timer);
      resolve({ exit, stdout, stderr });
    });
  });
  assert.equal(exit, 1);
  assert.match(stderr, /MISSING_CREDENTIAL/);
  assert.doesNotMatch(stderr, /did not activate|disabling profile plugin/);
  assert.match(stdout, /"type":"session"/);
  const ready = JSON.parse(
    await readFile(join(prepared.directory, "plugin-ready.json"), "utf8"),
  );
  assert.deepEqual(ready.tools, [
    "read_market_snapshot",
    "read_strategy_context",
    "submit_analysis",
  ]);
});

test("registered tools enforce reads, evidence validation, step budget, and terminal submission", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const context = buildAnalysisContext(snapshot, {
    histories: [
      {
        provider: "tencent",
        symbol: "sh600519",
        adjustment: "qfq",
        receivedAt: "2026-10-12T19:59:00Z",
        bars: [
          ["2026-09-28", 100],
          ["2026-09-29", 101],
          ["2026-09-30", 99],
          ["2026-10-09", 103],
          ["2026-10-12", 102],
        ].map(([date, close]) => ({
          date,
          open: close,
          close,
          high: close + 1,
          low: close - 1,
          volumeShares: 10000,
        })),
      },
    ],
  });
  const frozenContextText = JSON.stringify(context);
  await writeFile(join(dir, "snapshot.json"), JSON.stringify(snapshot));
  await writeFile(join(dir, "context.json"), JSON.stringify(context));
  const runtime = await resolveHarnessRuntime();
  const priorDirectory = process.env.LUNHUI_RUN_DIRECTORY;
  const priorPackage = process.env.LUNHUI_DSH_PACKAGE;
  process.env.LUNHUI_RUN_DIRECTORY = dir;
  process.env.LUNHUI_DSH_PACKAGE = runtime.packagePath;
  t.after(() => {
    if (priorDirectory === undefined) delete process.env.LUNHUI_RUN_DIRECTORY;
    else process.env.LUNHUI_RUN_DIRECTORY = priorDirectory;
    if (priorPackage === undefined) delete process.env.LUNHUI_DSH_PACKAGE;
    else process.env.LUNHUI_DSH_PACKAGE = priorPackage;
  });
  const tools = new Map(),
    hooks = new Map();
  let guard,
    concluded = false;
  await apply({
    on: (name, listener) => hooks.set(name, listener),
    tools: {
      register: (definition) => tools.set(definition.name, definition),
      guard: (value) => {
        guard = value;
      },
    },
  });
  const exec = {
    signal: new AbortController().signal,
    concludeTurn: () => {
      concluded = true;
    },
  };
  assert.match(guard({ name: "bash" }), /allowlist/);
  await assert.rejects(
    tools
      .get("submit_analysis")
      .execute({ analysis: JSON.stringify(validAnalysis(context)) }, exec),
    /Read both/,
  );
  assert.equal(
    await tools.get("read_market_snapshot").execute({}, exec),
    JSON.stringify(snapshot),
  );
  const strategy = JSON.parse(
    await tools.get("read_strategy_context").execute({}, exec),
  );
  assert.equal(strategy.context.snapshotId, context.snapshotId);
  assert.deepEqual(
    validateAnalysis(strategy.schemaExample, context),
    strategy.schemaExample,
  );
  assert.match(strategy.schemaExampleUsage, /不可照抄/);
  assert.ok(strategy.ANALYSIS_JSON_SCHEMA.required.includes("marketView"));
  assert.match(strategy.instructions, /HISTORICAL/);
  assert.match(strategy.instructions, /前日上涨而后日下跌不能称跌幅收窄/);
  assert.match(strategy.instructions, /未来变化不会使历史事实不再发生/);
  assert.match(tools.get("submit_analysis").description, /完整区间的逐日方向/);
  const quoteFacts = strategy.derivedFactChecks.find(
    (item) => item.kind === "QUOTE_REFERENCE",
  );
  assert.equal(quoteFacts.quoteDate, "2026-10-12");
  assert.equal(quoteFacts.previousClose, 99);
  assert.equal(quoteFacts.previousCloseDate, null); // No date inferred by mixing qfq history with an unadjusted quote.
  assert.equal(quoteFacts.computedChangeVsPreviousClosePercent, 1.010101);
  const historyFacts = strategy.derivedFactChecks.find(
    (item) => item.kind === "AVAILABLE_CLOSE_COMPARISONS",
  );
  assert.equal(
    historyFacts.evidenceId,
    context.evidence.find((item) => item.kind === "DAILY_HISTORY").id,
  );
  assert.equal(historyFacts.calendarContinuityVerified, false);
  assert.equal(historyFacts.adjustment, "qfq");
  assert.deepEqual(
    historyFacts.closingComparisons.map((item) =>
      Math.sign(item.changePercent),
    ),
    [1, -1, 1, -1],
  );
  assert.deepEqual(historyFacts.closingComparisons.at(-1), {
    fromDate: "2026-10-09",
    toDate: "2026-10-12",
    fromClose: 103,
    toClose: 102,
    changePercent: -0.970874,
  });
  assert.deepEqual(
    buildFactChecks({
      evidence: [
        {
          id: "missing",
          kind: "QUOTE",
          asOf: null,
          data: { last: null, previousClose: null },
        },
      ],
    })[0].computedChangeVsPreviousClosePercent,
    null,
  );
  assert.equal(JSON.stringify(context), frozenContextText);
  assert.deepEqual(strategy.context, context); // Arithmetic aids must not rewrite hashed evidence.
  const bad = validAnalysis(context);
  bad.marketView.evidenceIds = ["ev_000000000000000000000000"];
  await assert.rejects(
    tools
      .get("submit_analysis")
      .execute({ analysis: JSON.stringify(bad) }, exec),
    (error) =>
      error.code === "INVALID_ANALYSIS" &&
      /\[REFERENCE\].*analysis\.marketView\.evidenceIds/.test(error.message) &&
      /修复：/.test(error.message),
  );
  assert.equal(concluded, false);
  await assert.rejects(
    tools
      .get("submit_analysis")
      .execute({ analysis: "globalThis.injected = true" }, exec),
    { code: "INVALID_ANALYSIS" },
  );
  const unsafe = validAnalysis(context);
  unsafe.summary = "buy MODEL_BODY_SENTINEL";
  await assert.rejects(
    tools
      .get("submit_analysis")
      .execute({ analysis: JSON.stringify(unsafe) }, exec),
    (error) =>
      error.code === "INVALID_ANALYSIS" &&
      /\[EXECUTION_CONTENT\].*analysis\.summary/.test(error.message),
  );
  let rejectionMetrics = JSON.parse(
    await readFile(join(dir, "metrics.json"), "utf8"),
  );
  assert.deepEqual(rejectionMetrics.validationRejections, [
    "REFERENCE",
    "SCHEMA",
    "EXECUTION_CONTENT",
  ]);
  assert.equal(
    JSON.stringify(rejectionMetrics).includes("MODEL_BODY_SENTINEL"),
    false,
  );
  for (let i = 0; i < 11; i++) {
    await assert.rejects(
      tools.get("submit_analysis").execute({ analysis: "invalid-json" }, exec),
      { code: "INVALID_ANALYSIS" },
    );
  }
  rejectionMetrics = JSON.parse(
    await readFile(join(dir, "metrics.json"), "utf8"),
  );
  assert.deepEqual(
    rejectionMetrics.validationRejections,
    Array(10).fill("SCHEMA"),
  );
  for (let i = 0; i < 6; i++)
    await hooks.get("agent/pre-step")({}, async () => ({ kind: "enter" }));
  await assert.rejects(
    hooks.get("agent/pre-step")({}, async () => ({})),
    /STEP_BUDGET/,
  );
  await tools
    .get("submit_analysis")
    .execute({ analysis: JSON.stringify(validAnalysis(context)) }, exec);
  assert.equal(concluded, true);
  assert.match(guard({ name: "read_market_snapshot" }), /already submitted/);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, "analysis.json"), "utf8")),
    validAnalysis(context),
  );
});

test("schema examples preserve immutable context and classification handles field-prefixed errors", () => {
  const fixtures = [fixtureSnapshot(), fixtureSnapshot(), fixtureSnapshot()];
  fixtures[1].quotes[0].last = null;
  fixtures[1].quotes[0].quality = "missing";
  fixtures[2].servedAt = "2026-10-12T02:00:10Z";
  fixtures[2].receivedAt = "2026-10-12T02:00:09Z";
  Object.assign(fixtures[2].quotes[0], {
    quotedAt: "2026-10-12T10:00:00+08:00",
    quality: "current",
    validity: { priceValid: true, timeValid: true, dateMatches: true },
  });
  for (const snapshot of fixtures) {
    const context = buildAnalysisContext(snapshot);
    const frozen = JSON.stringify(context);
    const example = buildSchemaExample(context);
    assert.deepEqual(validateAnalysis(example, context), example);
    assert.equal(example.conclusion, "WAIT");
    assert.equal(example.observations[0].stance, "WAIT");
    assert.equal(example.observations[0].basis, context.evidence[0].basis);
    assert.deepEqual(example.marketView.evidenceIds, [context.evidence[0].id]);
    assert.equal(JSON.stringify(context), frozen);
  }
  for (const [message, expected] of [
    ["analysis.summary: invalid string.", "SCHEMA"],
    [
      "analysis.observations[1].evidenceIds: Unknown evidence reference.",
      "REFERENCE",
    ],
    [
      "analysis.observations[1]: Non-current evidence was described as current.",
      "TIME_SCOPE",
    ],
    [
      "analysis.nextChecks[0]: Unsupported whole-market, theme, or leadership assertion.",
      "UNSUPPORTED_SCOPE",
    ],
    [
      "analysis.summary: Trading, target-price, or account content is outside the research contract.",
      "EXECUTION_CONTENT",
    ],
    ["Analysis exceeds its byte budget.", "BYTE_LIMIT"],
    ["Unknown issue containing MODEL_BODY_SENTINEL", "OTHER"],
  ])
    assert.equal(classifyValidationRejection(new Error(message)), expected);
});

test("reject absent key, invalid deadline, wrong version, or pre-aborted run before model work", async (t) => {
  await assert.rejects(runHarnessAnalysis({ apiKey: "" }), {
    code: "MISSING_CREDENTIAL",
  });
  await assert.rejects(
    runHarnessAnalysis({ apiKey: "test-only", timeoutMs: 180001 }),
    { code: "INVALID_TIMEOUT" },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runHarnessAnalysis({ apiKey: "test-only", signal: controller.signal }),
    { code: "ABORTED" },
  );
  const dir = await temporary(t);
  await mkdir(join(dir, "lib"));
  await writeFile(join(dir, "lib/bin.js"), 'throw new Error("must not run")');
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.0.0-untrusted" }),
  );
  await assert.rejects(
    resolveHarnessRuntime({ dshCliPath: join(dir, "lib/bin.js") }),
    { code: "HARNESS_VERSION_MISMATCH" },
  );
});

test("official worker ownership failure stops the child before releasing its model task", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const runDirectory = join(dir, "ownership-failure");
  const events = [];
  let workerPid;
  let hookCalls = 0;
  await assert.rejects(
    runHarnessAnalysis({
      snapshot,
      context: buildAnalysisContext(snapshot),
      apiKey: "test-only-never-sent",
      runDirectory,
      timeoutMs: 5000,
      onEvent: (event) => events.push(event),
      onWorkerStarted: async ({ pid }) => {
        hookCalls += 1;
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        workerPid = pid;
        throw new Error("Simulated ownership storage failure");
      },
    }),
    { code: "STORAGE_FAILED" },
  );
  assert.equal(hookCalls, 1);
  assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0);
  assert.throws(() => process.kill(workerPid, 0), { code: "ESRCH" });
  assert.deepEqual(
    events.map(({ type, phase }) => ({ type, phase })),
    [{ type: "status", phase: "starting" }],
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(runDirectory, "events.json"), "utf8")),
    events,
  );
  await assert.rejects(stat(join(runDirectory, "analysis.json")), {
    code: "ENOENT",
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAnalysisContext,
  validateAnalysis,
} from "../analysis-contract.mjs";
import { runHarnessAnalysis } from "./runner.mjs";
import {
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

function toolContext(turn) {
  assert.deepEqual(turn.tools.map((tool) => tool.name), [
    "read_market_snapshot", "read_strategy_context", "submit_analysis",
  ]);
  assert.equal(turn.maxSteps, 8);
  assert.equal(turn.maxToolCalls, 10);
  assert.match(turn.instructions, /只读行情研究员/);
  assert.match(turn.task, /submit_analysis/);
  return {
    tools: new Map(turn.tools.map((tool) => [tool.name, tool])),
    exec: {
      signal: new AbortController().signal,
      concludeTurn() { this.concluded = true; },
    },
  };
}

const completed = {
  exitCode: 0, sessionId: "test-session", turnEnd: "completed", events: [],
  metrics: { steps: 3, toolCalls: 3, submitted: true },
};

test("exclusive private run contains only the frozen inputs before the turn", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const runDirectory = join(dir, "run");
  const options = { snapshot, context: buildAnalysisContext(snapshot), runDirectory };
  await assert.rejects(runHarnessAnalysis(options, async (turn) => {
    toolContext(turn);
    assert.deepEqual((await readdir(runDirectory)).sort(), ["context.json", "snapshot.json"]);
    assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(runDirectory, "context.json"))).mode & 0o777, 0o600);
    throw Object.assign(new Error(), { code: "MISSING_CREDENTIAL" });
  }), { code: "MISSING_CREDENTIAL" });
  await assert.rejects(runHarnessAnalysis(options, assert.fail), { code: "RUN_DIRECTORY_EXISTS" });
  await assert.rejects(runHarnessAnalysis({
    ...options, snapshot: { text: "a".repeat(256 * 1024) },
  }, assert.fail), { code: "INVALID_CONTEXT" });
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
  const runDirectory = join(dir, "historical");
  const result = await runHarnessAnalysis({ snapshot, context, runDirectory }, async (turn) => {
    const { tools: registered, exec } = toolContext(turn);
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
    assert.equal(await readFile(join(runDirectory, "snapshot.json"), "utf8"), snapshotText);
    await registered.get("submit_analysis").execute({ analysis: JSON.stringify(validAnalysis(context)) }, exec);
    return completed;
  });
  assert.deepEqual(result.analysis, validAnalysis(context));
});

test("registered tools enforce reads, evidence validation, and terminal submission", async (t) => {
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
  const runDirectory = join(dir, "run");
  const result = await runHarnessAnalysis({ snapshot, context, runDirectory }, async (turn) => {
    const { tools, exec } = toolContext(turn);
    exec.concluded = false;
    await assert.rejects(
      tools
        .get("submit_analysis")
        .execute({ analysis: JSON.stringify(validAnalysis(context)) }, exec),
      /先读取/,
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
        error.category === "REFERENCE" &&
        /\[REFERENCE\].*analysis\.marketView\.evidenceIds/.test(error.message) &&
        /修复：/.test(error.message),
    );
    assert.equal(exec.concluded, false);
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
        error.category === "EXECUTION_CONTENT" &&
        /\[EXECUTION_CONTENT\].*analysis\.summary/.test(error.message),
    );
    await tools.get("submit_analysis").execute({ analysis: JSON.stringify(validAnalysis(context)) }, exec);
    assert.equal(exec.concluded, true);
    await assert.rejects(tools.get("read_market_snapshot").execute({}, exec), /already submitted/);
    await assert.rejects(stat(join(runDirectory, "analysis.json")), { code: "ENOENT" });
    return { ...completed, metrics: { ...completed.metrics, toolCalls: 7 } };
  });
  assert.deepEqual(result.analysis, validAnalysis(context));
  assert.deepEqual(JSON.parse(await readFile(result.artifactPaths.analysis, "utf8")), result.analysis);
  assert.equal((await stat(result.artifactPaths.analysis)).mode & 0o777, 0o600);
  assert.equal(result.harness.name, "Codex CLI");
  assert.equal(result.harness.model, "gpt-6.3-astra");
  assert.equal(result.harness.reasoningEffort, "ultra");
  assert.equal(result.harness.provider, "chatgpt-subscription");
  assert.equal(result.harness.toolCalls, 7);
  assert.deepEqual(JSON.parse(await readFile(result.artifactPaths.harness, "utf8")), result.harness);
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

test("reject invalid deadline, unexpected model and pre-abort before any model work", async () => {
  await assert.rejects(runHarnessAnalysis({ timeoutMs: 180001 }, assert.fail), { code: "INVALID_TIMEOUT" });
  await assert.rejects(runHarnessAnalysis({ model: "other" }, assert.fail), { code: "INVALID_MODEL" });
  await assert.rejects(runHarnessAnalysis({ signal: AbortSignal.abort() }, assert.fail), { code: "ABORTED" });
});

test("worker ownership and event callbacks reach the shared runner, failures block publication", async (t) => {
  const dir = await temporary(t);
  const snapshot = fixtureSnapshot();
  const runDirectory = join(dir, "ownership-failure");
  const events = [];
  let hookCalls = 0;
  const options = {
    snapshot,
    context: buildAnalysisContext(snapshot),
    runDirectory,
    timeoutMs: 5000,
    onEvent: (event) => events.push(event),
    onWorkerStarted: async ({ pid }) => {
      hookCalls += 1;
      assert.equal(pid, 42);
      throw Object.assign(new Error("Simulated ownership storage failure"), { code: "STORAGE_FAILED" });
    },
  };
  await assert.rejects(runHarnessAnalysis(options, async (turn) => {
    assert.equal(turn.timeoutMs, 5000);
    turn.onEvent({ type: "status", phase: "starting" });
    await turn.onWorkerStarted({ pid: 42 });
    assert.fail("task must not proceed");
  }), { code: "STORAGE_FAILED" });
  assert.equal(hookCalls, 1);
  assert.deepEqual(events, [{ type: "status", phase: "starting" }]);
  await assert.rejects(stat(join(runDirectory, "analysis.json")), { code: "ENOENT" });
});

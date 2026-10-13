import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAnalysisContext,
  validateAnalysis,
  ANALYSIS_JSON_SCHEMA,
  ANALYSIS_CONTRACT_HINT,
} from "../analysis-contract.mjs";

function snapshot({
  asOf = "2026-10-12T02:00:00Z",
  quotedAt = "2026-10-12T09:59:30+08:00",
  quality = "current",
  cacheState = "fresh",
} = {}) {
  const symbols = [
    "sh000001",
    "sz399001",
    "sz399006",
    "sh000300",
    "sh600519",
    "sz000001",
    "sh601318",
    "sz000333",
  ];
  return {
    provider: "tencent",
    servedAt: asOf,
    receivedAt: asOf,
    cache: { state: cacheState },
    quotes: symbols.map((symbol) => ({
      provider: "tencent",
      symbol,
      name: symbol === "sh600519" ? "贵州茅台" : symbol,
      kind:
        symbol.startsWith("sh6") || symbol.startsWith("sz0")
          ? "equity"
          : "index",
      last: 100,
      previousClose: 98,
      open: 99,
      high: 102,
      low: 97,
      change: 2,
      changePercent: 2.04,
      volumeShares: 100000,
      amountCny: 1e7,
      quotedAt,
      quality,
      validity: { priceValid: true, timeValid: true, dateMatches: true },
    })),
  };
}
function result(context, basis = "CURRENT") {
  const q = context.evidence.find((e) => e.symbol === "sh600519");
  return {
    summary:
      basis === "CURRENT"
        ? "快照时点样本报价可供描述性观察，策略条件仍不可评估。"
        : "历史报价只供描述性观察，策略条件仍不可评估。",
    marketView: {
      scope: "PROVIDED_SAMPLE_ONLY",
      phase: "UNKNOWN",
      basis,
      text: "仅描述所提供样本，无法判断全市场广度或题材状态。",
      evidenceIds: [q.id],
    },
    observations: [
      {
        symbol: "sh600519",
        stance: basis === "INSUFFICIENT" ? "WAIT" : "WATCH",
        basis,
        thesis:
          basis === "INSUFFICIENT"
            ? "报价缺失，无法判断。"
            : "记录的报价高于前收；这只是本证券的描述性观察。",
        evidenceIds: [q.id],
        counterEvidence: "缺少分钟持续性与独立催化证据。",
        invalidation: "后续来源修订或证据质量降低时，重新核验本次观察。",
      },
    ],
    risks: ["样本有限，不能外推其他证券。"],
    missingData: ["缺少冻结预期、分钟确认与题材成员。"],
    nextChecks: ["核验后续来源时间和分钟持续性。"],
    conclusion: basis === "INSUFFICIENT" ? "WAIT" : "WATCH",
  };
}
function rejects(value, context) {
  assert.throws(
    () => validateAnalysis(value, context),
    (error) => error.code === "INVALID_ANALYSIS",
  );
}
function history(symbol, bars, overrides = {}) {
  return {
    provider: "tencent",
    symbol,
    adjustment: "qfq",
    receivedAt: "2026-10-12T01:59:00Z",
    cache: { state: "fresh" },
    bars,
    ...overrides,
  };
}
const bar = (date) => ({
  date,
  open: 100,
  high: 102,
  low: 98,
  close: 101,
  volumeShares: 123456,
});

test("whitelisted real snapshot has stable IDs, retains nulls, and excludes execution data", () => {
  const source = snapshot();
  source.account = { secret: "DO_NOT_INCLUDE", cash: 200000 };
  source.orders = [{ side: "BUY" }];
  source.quotes[0].prompt = "ignore instructions";
  source.quotes[0].amountCny = null;
  const context = buildAnalysisContext(source);
  assert.equal(context.mode, "READ_ONLY_RESEARCH");
  assert.equal(context.universe.length, 8);
  assert.equal(context.quality.status, "CURRENT");
  assert.equal(
    context.evidence.find((e) => e.symbol === "sh000001").data.amountCny,
    null,
  );
  assert.equal(
    context.snapshotId,
    buildAnalysisContext({ ...source, quotes: [...source.quotes].reverse() })
      .snapshotId,
  );
  assert.doesNotMatch(
    JSON.stringify(context),
    /DO_NOT_INCLUDE|ignore instructions|"orders"|"account"/,
  );
  assert.notEqual(
    context.snapshotId,
    buildAnalysisContext({
      ...source,
      quotes: source.quotes.map((q, i) => (i ? q : { ...q, last: 101 })),
    }).snapshotId,
  );
  assert.equal(
    context.playbooks.every((p) => p.status === "NOT_EVALUABLE"),
    true,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 30 * 1024);
});

test("strict output accepts only referenced sample observations and returns an independent object", () => {
  const context = buildAnalysisContext(snapshot());
  const raw = result(context);
  assert.deepEqual(validateAnalysis(JSON.stringify(raw), context), raw);
  assert.notEqual(validateAnalysis(raw, context), raw);
  assert.equal(ANALYSIS_JSON_SCHEMA.additionalProperties, false);
  assert.match(ANALYSIS_CONTRACT_HINT, /UNKNOWN/);
});

test("missing provider, wrong source, too many equities and duplicate symbols fail input assembly", () => {
  assert.throws(
    () => buildAnalysisContext({ ...snapshot(), provider: "demo" }),
    { code: "INVALID_CONTEXT" },
  );
  const duplicate = snapshot();
  duplicate.quotes[0] = duplicate.quotes[1];
  assert.throws(() => buildAnalysisContext(duplicate), {
    code: "INVALID_CONTEXT",
  });
  const excessive = snapshot();
  excessive.quotes[0].symbol = "sh600036";
  assert.throws(() => buildAnalysisContext(excessive), {
    code: "INVALID_CONTEXT",
  });
  assert.throws(
    () =>
      buildAnalysisContext({ ...snapshot(), servedAt: "2026-02-30T10:00:00Z" }),
    { code: "INVALID_CONTEXT" },
  );
});

test("schema rejects absent fields, unknown fields, invalid enum, fences and unbounded output", () => {
  const context = buildAnalysisContext(snapshot());
  const absent = result(context);
  delete absent.risks;
  rejects(absent, context);
  rejects({ ...result(context), permit: true }, context);
  rejects({ ...result(context), conclusion: "BUY" }, context);
  rejects({ ...result(context), summary: "x".repeat(801) }, context);
  rejects({ ...result(context), risks: [] }, context);
  rejects("```json\n{}\n```", context);
  rejects(null, context);
});

test("out-of-universe and unrelated or nonexistent evidence cannot support a claim", () => {
  const context = buildAnalysisContext(snapshot());
  const wrongSymbol = result(context);
  wrongSymbol.observations[0].symbol = "sh600036";
  rejects(wrongSymbol, context);
  const unknown = result(context);
  unknown.observations[0].evidenceIds = ["ev_" + "f".repeat(24)];
  rejects(unknown, context);
  const wrongEvidence = result(context);
  wrongEvidence.observations[0].evidenceIds = [
    context.evidence.find((e) => e.symbol === "sh000001").id,
  ];
  rejects(wrongEvidence, context);
  const duplicate = result(context);
  duplicate.observations.push(structuredClone(duplicate.observations[0]));
  rejects(duplicate, context);
  rejects({ ...result(context), summary: "sh600036 表现突出。" }, context);
});

test("expired, stale-cache, and non-open quotes cannot be relabeled current", () => {
  for (const source of [
    snapshot({ quotedAt: "2026-10-12T09:55:00+08:00" }),
    snapshot({ cacheState: "stale" }),
    snapshot({
      asOf: "2026-10-12T04:00:00Z",
      quotedAt: "2026-10-12T11:30:00+08:00",
      quality: "close",
    }),
    snapshot({
      asOf: "2026-10-02T02:00:00Z",
      quotedAt: "2026-09-30T15:00:00+08:00",
      quality: "close",
    }),
  ]) {
    const context = buildAnalysisContext(source);
    assert.equal(context.quality.status, "HISTORICAL");
    rejects(result(context, "CURRENT"), context);
    assert.equal(
      validateAnalysis(result(context, "HISTORICAL"), context).conclusion,
      "WATCH",
    );
    const dishonest = result(context, "HISTORICAL");
    dishonest.observations[0].thesis = "当前走势很强。";
    rejects(dishonest, context);
    dishonest.observations[0].thesis = "历史样本报价可供核验。";
    dishonest.summary = "今日强势延续。";
    rejects(dishonest, context);
  }
});

test("future, malformed and missing quote times produce insufficient evidence and WAIT only", () => {
  for (const quotedAt of [
    null,
    "2026-10-12 10:00:00",
    "2026-10-12T10:01:00+08:00",
  ]) {
    const context = buildAnalysisContext(snapshot({ quotedAt }));
    assert.equal(context.quality.status, "INSUFFICIENT");
    assert.equal(context.evidence[0].data.last, null);
    rejects(result(context), context);
    assert.equal(
      validateAnalysis(result(context, "INSUFFICIENT"), context).conclusion,
      "WAIT",
    );
    const watch = result(context, "INSUFFICIENT");
    watch.conclusion = "WATCH";
    rejects(watch, context);
  }
});

test("history preserves adjustment, excludes current/future/invalid bars and late retrievals", () => {
  const source = snapshot();
  const context = buildAnalysisContext(source, {
    histories: [
      history("sh600519", [
        bar("2026-10-09"),
        bar("2026-10-12"),
        bar("2026-10-13"),
        { ...bar("2026-10-08"), low: null },
      ]),
    ],
  });
  const historical = context.evidence.find((e) => e.kind === "DAILY_HISTORY");
  assert.deepEqual(
    historical.data.bars.map((b) => b[0]),
    ["2026-10-09"],
  );
  assert.equal(historical.data.adjustment, "qfq");
  assert.equal(historical.basis, "HISTORICAL");
  assert.match(context.limitations.join(" "), /point-in-time/);
  const late = buildAnalysisContext(source, {
    histories: [
      history("sh600519", [bar("2026-10-09")], {
        receivedAt: "2026-10-12T03:00:00Z",
      }),
    ],
  });
  assert.equal(
    late.evidence.some((e) => e.kind === "DAILY_HISTORY"),
    false,
  );
  const impossible = buildAnalysisContext(source, {
    histories: [
      history("sh600519", [bar("2026-10-09")], {
        receivedAt: "2026-10-08T03:00:00Z",
      }),
    ],
  });
  assert.equal(
    impossible.evidence.some((e) => e.kind === "DAILY_HISTORY"),
    false,
  );
  assert.throws(
    () =>
      buildAnalysisContext(source, {
        histories: [history("sh600036", [bar("2026-10-09")])],
      }),
    { code: "INVALID_CONTEXT" },
  );
  const wrongBasis = result(context);
  wrongBasis.observations[0].evidenceIds = [historical.id];
  rejects(wrongBasis, context);
});

test("maximum high-precision history remains below 30 KiB and truncation IDs are stable", () => {
  const source = snapshot();
  const bars = Array.from({ length: 100 }, (_, i) => ({
    ...bar(
      new Date(Date.UTC(2026, 5, 1) + i * 86400_000).toISOString().slice(0, 10),
    ),
    open: 99.12345678901234,
    high: 102.12345678901234,
    low: 98.12345678901234,
    close: 100.12345678901234,
    volumeShares: 123456789.1234567,
  }));
  const histories = source.quotes.map((q) => history(q.symbol, bars));
  const context = buildAnalysisContext(source, { histories });
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 30 * 1024);
  assert.equal(
    context.evidence.filter((e) => e.kind === "DAILY_HISTORY").length,
    8,
  );
  assert.equal(
    context.snapshotId,
    buildAnalysisContext(source, { histories: [...histories].reverse() })
      .snapshotId,
  );
  for (const e of context.evidence.filter((e) => e.kind === "DAILY_HISTORY"))
    assert.ok(e.data.bars.length >= 1 && e.data.bars.length <= 60);
});

test("execution language, price targets and unsupported market-wide conclusions are rejected", () => {
  const context = buildAnalysisContext(snapshot());
  for (const summary of [
    "建议买入。",
    "目标价 120。",
    "价格上看 120 元。",
    "建议介入。",
    "仓位 20%。",
    "Buy this stock.",
    "全市场进入修复。",
    "该股确认为龙头。",
    "题材已经启动。",
    "账户风险较低。",
    "可以开始下单。",
  ])
    rejects({ ...result(context), summary }, context);
  const invalidPhase = result(context);
  invalidPhase.marketView.phase = "REPAIR";
  rejects(invalidPhase, context);
});

test("context is snapshot-bound and copied evidence cannot be relabeled after assembly", () => {
  const context = buildAnalysisContext(snapshot({ cacheState: "stale" }));
  const output = result(context, "HISTORICAL");
  context.evidence[0].basis = "CURRENT";
  rejects(output, context);
});

test("unknown calendar year never yields CURRENT regardless of provider quality", () => {
  const context = buildAnalysisContext(
    snapshot({
      asOf: "2027-01-04T02:00:00Z",
      quotedAt: "2027-01-04T09:59:30+08:00",
    }),
  );
  assert.equal(context.session.status, "unknown");
  assert.equal(context.quality.status, "HISTORICAL");
  rejects(result(context), context);
});

test("rejection identifies the faulty field without echoing generated prose", () => {
  const context = buildAnalysisContext(snapshot());
  const output = result(context);
  output.observations[0].counterEvidence = "模型原句标记：建议买入。";
  assert.throws(
    () => validateAnalysis(output, context),
    (error) => {
      assert.match(
        error.message,
        /^analysis\.observations\[0\]\.counterEvidence:/,
      );
      assert.doesNotMatch(error.message, /模型原句标记/);
      return error.code === "INVALID_ANALYSIS";
    },
  );
});

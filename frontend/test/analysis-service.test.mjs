import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnalysisService } from "../analysis-service.mjs";
import { loadAnalysisConfiguration } from "../analysis-config.mjs";
import { createWorkbenchServer } from "../server.mjs";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
const at = "2026-10-12T10:00:00.000Z";
const runtime = {
  name: "Codex CLI",
  version: "0.177.4",
  model: "gpt-6.3-astra",
  reasoningEffort: "ultra",
  provider: "chatgpt-subscription",
};
const config = {
  configured: true,
  privateData: "test-secret-never-serialize",
  runtime,
  setupMessage: "configured",
};
const quote = {
  symbol: "sh600519",
  name: "测试证券",
  provider: "tencent",
  kind: "equity",
  last: 100,
  previousClose: 99,
  open: 99,
  high: 101,
  low: 98,
  change: 1,
  changePercent: 1.01,
  volumeShares: 10000,
  amountCny: 1000000,
  quotedAt: "2026-10-12T15:00:00+08:00",
  quality: "close",
};
const market = {
  snapshot: async (symbols) => ({
    provider: "tencent",
    servedAt: at,
    receivedAt: at,
    cache: { state: "fresh", ageMs: 0 },
    quotes: symbols.map((symbol) => ({ ...quote, symbol })),
  }),
  history: async (symbol) => ({
    symbol,
    provider: "tencent",
    receivedAt: at,
    adjustment: "none",
    bars: [],
    cache: { state: "unavailable" },
  }),
};
function report(context) {
  const ev = context.evidence[0];
  return {
    summary: "依据指定日期的历史报价，保留样本研究观察。",
    marketView: {
      scope: "PROVIDED_SAMPLE_ONLY",
      phase: "UNKNOWN",
      basis: "HISTORICAL",
      text: "样本价格高于前收，不能据此判断全市场。",
      evidenceIds: [ev.id],
    },
    observations: [
      {
        symbol: ev.symbol,
        stance: "WATCH",
        basis: "HISTORICAL",
        thesis: "该历史报价高于前收。",
        evidenceIds: [ev.id],
        counterEvidence: "单一快照不能证明持续性。",
        invalidation: "若后续数据修订导致证据不一致，应重新研究。",
      },
    ],
    risks: ["样本覆盖有限。"],
    missingData: ["缺少分钟确认与催化证据。"],
    nextChecks: ["补充后续完整分钟观测。"],
    conclusion: "WATCH",
  };
}
async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "lunhui-analysis-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    service: createAnalysisService({
      directory,
      market,
      configure: async () => config,
      now: () => new Date(at),
      runHarness: async ({ context }) => ({
        analysis: report(context),
        harness: { sessionId: "test-session", steps: 2, toolCalls: 3 },
      }),
      ...overrides,
    }),
  };
}
async function finished(service, id) {
  for (let i = 0; i < 200; i++) {
    const r = await service.get(id);
    if (["completed", "failed", "cancelled"].includes(r.status)) return r;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("test deadline");
}
test("freezes evidence, validates output, persists and restores without exposing credentials", async (t) => {
  const { service, directory } = await fixture(t);
  const run = await service.start({ symbols: ["sh600519"] });
  const done = await finished(service, run.id);
  assert.equal(done.status, "completed");
  assert.equal(done.result.conclusion, "WATCH");
  assert.ok(done.snapshotId.startsWith("snap_"));
  assert.equal(done.runtime.sessionId, "test-session");
  assert.equal(done.runtime.provider, "chatgpt-subscription");
  assert.equal(done.runtime.reasoningEffort, "ultra");
  const status = await service.status();
  assert.equal(JSON.stringify(status).includes(config.privateData), false);
  assert.equal(JSON.stringify(status).includes("executionOwner"), false);
  assert.equal(
    (await readFile(join(directory, "latest.json"), "utf8")).includes(
      config.privateData,
    ),
    false,
  );
  const restored = createAnalysisService({
    directory,
    market,
    configure: async () => config,
  });
  assert.equal((await restored.status()).latestRun.id, run.id);
  assert.equal(
    (await restored.status()).latestRun.result.summary,
    done.result.summary,
  );
});
test("duplicate start is rejected and cancellation stays active until the worker exits", async (t) => {
  let release, entered;
  const begun = new Promise((r) => (entered = r));
  const gate = new Promise((r) => (release = r));
  const { service, directory } = await fixture(t, {
    runHarness: async ({ context }) => {
      entered();
      await gate;
      return { analysis: report(context) };
    },
  });
  const first = await service.start({ symbols: ["sh600519"] });
  await begun;
  try {
    await assert.rejects(
      () => service.start({ symbols: ["sh600519"] }),
      (e) => e.code === "ANALYSIS_BUSY",
    );
    const cancelled = await service.cancel(first.id);
    assert.equal(cancelled.status, "running");
    assert.ok(cancelled.cancelRequestedAt);
    const other = createAnalysisService({
      directory,
      market,
      configure: async () => config,
    });
    assert.equal((await other.status()).latestRun.status, "running");
    await assert.rejects(
      () => other.start({ symbols: ["sh600519"] }),
      (e) => e.code === "ANALYSIS_BUSY",
    );
  } finally {
    release();
  }
  const done = await finished(service, first.id);
  assert.equal(done.status, "cancelled");
  assert.ok(!done.result);
  assert.equal((await service.status()).activeRunId, null);
  assert.equal(
    JSON.parse(await readFile(join(directory, "latest.json"), "utf8")).status,
    "cancelled",
  );
});
test("no real market data never invokes Harness", async (t) => {
  let calls = 0;
  const { service } = await fixture(t, {
    market: {
      ...market,
      snapshot: async () => ({ cache: { state: "unavailable" }, quotes: [] }),
    },
    runHarness: async () => {
      calls++;
    },
  });
  const done = await finished(
    service,
    (await service.start({ symbols: ["sh600519"] })).id,
  );
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "NO_MARKET_DATA");
  assert.equal(calls, 0);
});

const monday = "2026-11-09T01:20:00.000Z";
const historicalBar = (date, close = 101) => ({
  date,
  open: 100,
  high: 102,
  low: 98,
  close,
  volumeShares: 10000,
});
function historicalMarket({ availableQuote = true, targetBar = true } = {}) {
  return {
    snapshot: async (symbols) => ({
      provider: "tencent",
      servedAt: monday,
      receivedAt: monday,
      cache: { state: availableQuote ? "fresh" : "unavailable" },
      quotes: symbols.map((symbol) => ({
        ...quote,
        symbol,
        last: availableQuote ? 999 : null,
        quotedAt: availableQuote ? "2026-11-09T09:19:00+08:00" : null,
        quality: availableQuote ? "current" : "missing",
      })),
    }),
    history: async (symbol) => ({
      symbol,
      provider: "tencent",
      receivedAt: monday,
      adjustment: "qfq",
      cache: { state: "fresh" },
      bars: [
        historicalBar("2026-11-05", 100),
        ...(targetBar ? [historicalBar("2026-11-06")] : []),
        historicalBar("2026-11-09", 102),
      ],
    }),
  };
}

test("historical runs freeze Friday bars without Monday quotes and restore the research date", async (t) => {
  let calls = 0;
  const { service, directory } = await fixture(t, {
    now: () => new Date(monday),
    market: historicalMarket(),
    runHarness: async ({ context }) => {
      calls++;
      assert.equal(context.researchDate, "2026-11-06");
      assert.equal(context.asOf, monday);
      assert.equal(context.evidence.some((e) => e.kind === "QUOTE"), false);
      assert.equal(context.evidence[0].data.bars.at(-1)[0], "2026-11-06");
      assert.equal(context.evidence[0].data.bars.length, 2);
      assert.equal(JSON.stringify(context.evidence).includes("999"), false);
      return { analysis: report(context) };
    },
  });
  const run = await service.start({ symbols: ["sh600519"], researchDate: "2026-11-06" });
  const done = await finished(service, run.id);
  assert.equal(done.status, "completed");
  assert.equal(done.researchDate, "2026-11-06");
  assert.equal(calls, 1);
  const restored = createAnalysisService({
    directory,
    market,
    configure: async () => config,
  });
  const recovered = (await restored.status()).latestRun;
  assert.equal(recovered.researchDate, "2026-11-06");
  assert.equal(recovered.context.researchDate, "2026-11-06");
  assert.equal(recovered.status, "completed");
});

test("historical daily research works without a usable current quote", async (t) => {
  const { service } = await fixture(t, {
    now: () => new Date(monday),
    market: historicalMarket({ availableQuote: false }),
  });
  const done = await finished(service, (await service.start({
    symbols: ["sh600519"],
    researchDate: "2026-11-06",
  })).id);
  assert.equal(done.status, "completed");
  assert.equal(done.context.evidence.every((e) => e.kind === "DAILY_HISTORY"), true);
});

test("missing requested-day bars fail before invoking Harness", async (t) => {
  let calls = 0;
  const { service } = await fixture(t, {
    now: () => new Date(monday),
    market: historicalMarket({ targetBar: false }),
    runHarness: async () => { calls++; },
  });
  const done = await finished(service, (await service.start({
    symbols: ["sh600519"],
    researchDate: "2026-11-06",
  })).id);
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "INVALID_CONTEXT");
  assert.match(done.error.message, /2026-11-06/);
  assert.equal(calls, 0);
});

test("historical dates must be real dates before Beijing today, validated before configuration", async (t) => {
  let configured = 0;
  const { service } = await fixture(t, {
    now: () => new Date("2026-11-08T16:01:00Z"),
    configure: async () => { configured++; return config; },
  });
  for (const researchDate of ["2026-11-09", "2026-11-10", "2026-02-30", "2026-2-03", "", null, 20261106, {}]) {
    await assert.rejects(
      () => service.start({ symbols: ["sh600519"], researchDate }),
      (error) => error.code === "INVALID_REQUEST",
    );
  }
  assert.equal(configured, 0);
});

test("unconfigured, excess symbols and unknown request fields fail before a run", async (t) => {
  const { service } = await fixture(t, {
    configure: async () => ({ configured: false, code: "MISSING_CREDENTIAL" }),
  });
  await assert.rejects(
    () => service.start({ symbols: ["sh600519"] }),
    (e) => e.code === "MISSING_CREDENTIAL",
  );
  await assert.rejects(
    () => service.start({ symbols: ["sh600519"], prompt: "override" }),
    (e) => e.code === "INVALID_REQUEST",
  );
  assert.equal((await service.status()).latestRun, null);
});
test("malformed model output fails closed and provider errors never expose secret text", async (t) => {
  const { service } = await fixture(t, {
    runHarness: async () => ({ analysis: { summary: "pretend success" } }),
  });
  const bad = await finished(
    service,
    (await service.start({ symbols: ["sh600519"] })).id,
  );
  assert.equal(bad.status, "failed");
  assert.equal(bad.error.code, "INVALID_ANALYSIS");
  const other = await fixture(t, {
    runHarness: async () => {
      throw new Error(config.privateData);
    },
  });
  const failure = await finished(
    other.service,
    (await other.service.start({ symbols: ["sh600519"] })).id,
  );
  assert.equal(failure.status, "failed");
  assert.equal(JSON.stringify(failure).includes(config.privateData), false);
});
test("expired execution aborts the worker and is reported as timeout", async (t) => {
  const { service } = await fixture(t, {
    timeoutMs: 30,
    runHarness: ({ signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped")), {
          once: true,
        }),
      ),
  });
  const done = await finished(
    service,
    (await service.start({ symbols: ["sh600519"] })).id,
  );
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "HARNESS_TIMEOUT");
});
test("configuration exposes only the pinned subscription runtime, with no key fallback", async () => {
  const config = await loadAnalysisConfiguration({
    checkLogin: () => ({ cliPath: "/not-public", home: "/not-public", version: runtime.version }),
  });
  assert.equal(config.configured, true);
  assert.deepEqual(config.runtime, runtime);
  assert.equal(config.credentialSource, runtime.provider);
  assert.doesNotMatch(JSON.stringify(config), /not-public|apiKey|auth.json/i);

  for (const code of ["MISSING_CREDENTIAL", "HARNESS_NOT_INSTALLED", "HARNESS_VERSION_MISMATCH", "CONFIG_INVALID", "UNEXPECTED"]) {
    const refused = await loadAnalysisConfiguration({
      checkLogin: async () => { throw Object.assign(new Error("sentinel"), { code }); },
    });
    assert.equal(refused.configured, false);
    assert.equal(refused.code, code === "UNEXPECTED" ? "CONFIG_INVALID" : code);
    assert.doesNotMatch(JSON.stringify(refused), /sentinel/);
    if (code === "MISSING_CREDENTIAL") assert.match(refused.setupMessage, /npm run codex:login/);
    if (code.startsWith("HARNESS_")) {
      assert.match(refused.setupMessage, /npm ci/);
      assert.equal(refused.runtime.version, null);
    }
  }
});

test("the real login check ignores inherited API keys and a parent Codex home", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "lunhui-codex-empty-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const moduleUrl = new URL("../analysis-config.mjs", import.meta.url);
  const status = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { loadAnalysisConfiguration } from ${JSON.stringify(moduleUrl.href)};
     console.log(JSON.stringify(await loadAnalysisConfiguration()));`,
  ], {
    env: {
      HOME: home, CODEX_HOME: join(home, "sentinel"),
      DEEPSEEK_API_KEY: "sentinel", OPENAI_API_KEY: "sentinel", CODEX_API_KEY: "sentinel",
    },
    encoding: "utf8",
  }));
  assert.equal(status.configured, false);
  assert.equal(status.code, "MISSING_CREDENTIAL");
  assert.match(status.setupMessage, /npm run codex:login/);
  assert.doesNotMatch(JSON.stringify(status), /sentinel/);
});

test("model input gets only frozen research, model, deadline and lifecycle hooks", async (t) => {
  let request;
  const { service } = await fixture(t, {
    runHarness: async (options) => {
      request = options;
      return { analysis: report(options.context) };
    },
  });
  const run = await service.start({ symbols: ["sh600519"] });
  assert.equal((await finished(service, run.id)).status, "completed");
  assert.deepEqual(Object.keys(request).sort(), [
    "context", "model", "onEvent", "onWorkerStarted", "runDirectory", "signal", "snapshot", "timeoutMs",
  ]);
  assert.equal(request.model, runtime.model);
});
test("HTTP boundary requires token and same origin before subscription run, keeps secrets and source files private", async (t) => {
  let starts = 0;
  const analysis = {
    status: async () => ({ configured: true, runtime }),
    start: async () => {
      starts++;
      return { id: "test", status: "queued" };
    },
    get: async () => ({}),
    cancel: async () => ({}),
  };
  const server = createWorkbenchServer({ market, analysis, listenPort: 49181 });
  await new Promise((res, rej) =>
    server.once("error", rej).listen(0, "127.0.0.1", res),
  );
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const headers = {};
  const s = await (
    await fetch(`${base}/api/analysis/status`, { headers })
  ).json();
  assert.equal(typeof s.requestToken, "string");
  const post = (extra) =>
    fetch(`${base}/api/analysis/runs`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", ...extra },
      body: "{}",
    });
  assert.equal((await post({})).status, 403);
  assert.equal(
    (
      await post({
        "X-Analysis-Token": s.requestToken,
        Origin: "https://evil.example",
      })
    ).status,
    403,
  );
  assert.equal(starts, 0);
  assert.equal(
    (await post({ "X-Analysis-Token": s.requestToken, Origin: base })).status,
    202,
  );
  assert.equal(starts, 1);
  assert.equal(
    (await fetch(`${base}/.runtime/analysis/latest.json`, { headers })).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/analysis-config.mjs`, { headers })).status,
    404,
  );
  const blocked = await new Promise((resolve, reject) => {
    const req = http.get(
      `${base}/api/analysis/status`,
      { headers: { Host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
  });
  assert.equal(blocked, 403);
});

function deferred() {
  let resolve;
  return {
    promise: new Promise((r) => {
      resolve = r;
    }),
    resolve: (...args) => resolve(...args),
  };
}

test("completed and failed states remain private until all terminal writes finish", async (t) => {
  for (const expected of ["completed", "failed"]) {
    const entered = deferred(),
      release = deferred();
    const { service, directory } = await fixture(t, {
      runHarness: async ({ context }) => {
        if (expected === "failed")
          throw new Error("private provider diagnostic");
        return { analysis: report(context) };
      },
      storage: {
        writeFile: async (file, value, options) => {
          if (
            String(file).includes("report.json.") &&
            JSON.parse(value).status === expected
          ) {
            entered.resolve();
            await release.promise;
          }
          return writeFile(file, value, options);
        },
      },
    });
    const run = await service.start({ symbols: ["sh600519"] });
    await entered.promise;
    try {
      assert.equal((await service.get(run.id)).status, "running");
      assert.equal((await service.get(run.id)).result, null);
      assert.equal(
        JSON.parse(await readFile(join(directory, "latest.json"), "utf8"))
          .status,
        "running",
      );
      const other = createAnalysisService({
        directory,
        market,
        configure: async () => config,
      });
      assert.equal((await other.status()).latestRun.status, "running");
      await assert.rejects(
        () => other.start({ symbols: ["sh600519"] }),
        (e) => e.code === "ANALYSIS_BUSY",
      );
    } finally {
      release.resolve();
    }
    const done = await finished(service, run.id);
    assert.equal(done.status, expected);
    assert.equal(
      JSON.parse(await readFile(join(directory, "latest.json"), "utf8")).status,
      expected,
    );
    await assert.rejects(
      () => readFile(join(directory, ".analysis.lock.json")),
      (e) => e.code === "ENOENT",
    );
    // No arbitrary delay before fixture cleanup: a visible terminal is quiescent.
  }
});

test("a terminal file remains unpublished in other instances until the owner releases its lock", async (t) => {
  const entered = deferred(),
    release = deferred();
  const { service, directory } = await fixture(t, {
    storage: {
      unlink: async (file) => {
        if (String(file).endsWith(".analysis.lock.json")) {
          entered.resolve();
          await release.promise;
        }
        const { unlink } = await import("node:fs/promises");
        return unlink(file);
      },
    },
  });
  const run = await service.start({ symbols: ["sh600519"] });
  await entered.promise;
  try {
    assert.equal(
      JSON.parse(await readFile(join(directory, "latest.json"), "utf8")).status,
      "completed",
    );
    assert.equal((await service.get(run.id)).status, "running");
    const other = createAnalysisService({
      directory,
      market,
      configure: async () => config,
    });
    assert.equal((await other.status()).latestRun.status, "running");
    await assert.rejects(
      () => other.start({ symbols: ["sh600519"] }),
      (e) => e.code === "ANALYSIS_BUSY",
    );
  } finally {
    release.resolve();
  }
  assert.equal((await finished(service, run.id)).status, "completed");
});

test("cancellation during a pending completion write supersedes the unpublished result", async (t) => {
  const entered = deferred(),
    release = deferred();
  const { service, directory } = await fixture(t, {
    storage: {
      writeFile: async (file, value, options) => {
        if (
          String(file).includes("report.json.") &&
          JSON.parse(value).status === "completed"
        ) {
          entered.resolve();
          await release.promise;
        }
        return writeFile(file, value, options);
      },
    },
  });
  const run = await service.start({ symbols: ["sh600519"] });
  await entered.promise;
  try {
    assert.equal((await service.cancel(run.id)).status, "running");
  } finally {
    release.resolve();
  }
  assert.equal((await finished(service, run.id)).status, "cancelled");
  const stored = JSON.parse(
    await readFile(join(directory, "latest.json"), "utf8"),
  );
  assert.equal(stored.status, "cancelled");
  assert.equal(stored.result, undefined);
});

test("terminal storage failure exposes only STORAGE_FAILED and never a successful result", async (t) => {
  for (const permanent of [false, true]) {
    let failures = 0;
    const { service, directory } = await fixture(t, {
      storage: {
        writeFile: async (file, value, options) => {
          const data = JSON.parse(value);
          if (
            String(file).includes("report.json.") &&
            (data.status === "completed" ||
              (permanent && data.status === "failed"))
          ) {
            failures++;
            throw new Error(config.privateData);
          }
          return writeFile(file, value, options);
        },
      },
    });
    const done = await finished(
      service,
      (await service.start({ symbols: ["sh600519"] })).id,
    );
    assert.equal(done.status, "failed");
    assert.equal(done.error.code, "STORAGE_FAILED");
    assert.equal(done.result, undefined);
    assert.ok(failures >= 1);
    assert.equal(JSON.stringify(done).includes(config.privateData), false);
    if (!permanent)
      assert.equal(
        JSON.parse(await readFile(join(directory, "latest.json"), "utf8")).error
          .code,
        "STORAGE_FAILED",
      );
  }
});

test("two service instances racing for one directory can launch only one worker", async (t) => {
  const entered = deferred(),
    release = deferred();
  let calls = 0;
  const runHarness = async ({ context }) => {
    calls++;
    entered.resolve();
    await release.promise;
    return { analysis: report(context) };
  };
  const { service, directory } = await fixture(t, { runHarness });
  const other = createAnalysisService({
    directory,
    market,
    configure: async () => config,
    runHarness,
  });
  const results = await Promise.allSettled([
    service.start({ symbols: ["sh600519"] }),
    other.start({ symbols: ["sh600519"] }),
  ]);
  const success = results.findIndex((r) => r.status === "fulfilled");
  try {
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(
      results.find((r) => r.status === "rejected").reason.code,
      "ANALYSIS_BUSY",
    );
    await entered.promise;
    assert.equal(calls, 1);
    const observer = success === 0 ? other : service;
    const status = await observer.status();
    assert.equal(status.latestRun.status, "running");
    assert.equal(status.latestRun.error, null);
    await assert.rejects(
      () => observer.cancel(status.latestRun.id),
      (e) => e.code === "ANALYSIS_BUSY",
    );
  } finally {
    release.resolve();
  }
  await finished(success === 0 ? service : other, results[success].value.id);
});

async function exitedPid() {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  return child.pid;
}
async function seedRunning(directory, owner) {
  const run = {
    id: owner.runId,
    status: "running",
    executionOwner: owner,
    runtime,
    createdAt: at,
    completedAt: null,
    symbols: ["sh600519"],
    progress: [],
    result: null,
    error: null,
  };
  await writeFile(
    join(directory, ".analysis.lock.json"),
    JSON.stringify(owner),
    { mode: 0o600 },
  );
  await writeFile(join(directory, "latest.json"), JSON.stringify(run), {
    mode: 0o600,
  });
}

test("only a confirmed dead owner is recovered as interrupted and then permits a new run", async (t) => {
  const { service, directory } = await fixture(t);
  const owner = {
    pid: await exitedPid(),
    token: randomUUID(),
    runId: randomUUID(),
    createdAt: at,
  };
  await seedRunning(directory, owner);
  const status = await service.status();
  assert.equal(status.latestRun.status, "failed");
  assert.equal(status.latestRun.error.code, "INTERRUPTED");
  assert.equal(status.activeRunId, null);
  assert.equal(
    JSON.parse(await readFile(join(directory, "latest.json"), "utf8")).error
      .code,
    "INTERRUPTED",
  );
  assert.equal(
    (
      await finished(
        service,
        (await service.start({ symbols: ["sh600519"] })).id,
      )
    ).status,
    "completed",
  );
});

test("a live worker keeps ownership even after its parent PID has exited", async (t) => {
  const { service, directory } = await fixture(t);
  const owner = {
    pid: await exitedPid(),
    workerPid: process.pid,
    token: randomUUID(),
    runId: randomUUID(),
    createdAt: at,
  };
  await seedRunning(directory, owner);
  const status = await service.status();
  assert.equal(status.latestRun.status, "running");
  assert.equal(status.activeRunId, owner.runId);
  await assert.rejects(
    () => service.start({ symbols: ["sh600519"] }),
    (e) => e.code === "ANALYSIS_BUSY",
  );
});

test("worker PID is durable before the Harness start hook resolves, and an unknown owner stays busy", async (t) => {
  const entered = deferred(),
    release = deferred();
  const { service, directory } = await fixture(t, {
    runHarness: async ({ context, onWorkerStarted }) => {
      await onWorkerStarted({ pid: process.pid });
      entered.resolve();
      await release.promise;
      return { analysis: report(context) };
    },
  });
  const run = await service.start({ symbols: ["sh600519"] });
  await entered.promise;
  try {
    const lock = JSON.parse(
      await readFile(join(directory, ".analysis.lock.json"), "utf8"),
    );
    assert.equal(lock.workerPid, process.pid);
    assert.equal(lock.runId, run.id);
  } finally {
    release.resolve();
  }
  await finished(service, run.id);
  await writeFile(join(directory, ".analysis.lock.json"), "incomplete owner", {
    mode: 0o600,
  });
  const other = createAnalysisService({
    directory,
    market,
    configure: async () => config,
  });
  await assert.rejects(
    () => other.start({ symbols: ["sh600519"] }),
    (e) => e.code === "ANALYSIS_BUSY",
  );
});

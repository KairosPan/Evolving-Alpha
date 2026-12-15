import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisUI } from "../analysis-ui.js";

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
const runtime = {
  name: "Codex CLI",
  version: "0.177.4",
  model: "gpt-6.3-astra",
  reasoningEffort: "ultra",
};
const queued = {
  id: "run-one",
  status: "queued",
  createdAt: "2026-10-12T02:00:00Z",
  runtime,
  progress: [],
};
const status = (latestRun = null) => ({
  configured: true,
  runtime,
  requestToken: "test-csrf-token",
  activeRunId: latestRun?.status === "queued" ? latestRun.id : null,
  latestRun,
});
const response = (data) => ({ ok: true, status: 200, json: async () => data });
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

// Only browser boundaries are stubbed. No server, credentials, network or model is used.
function fixture(t, handler) {
  const listeners = new Map();
  const timers = new Map();
  const calls = [];
  const scrolls = [];
  let nextTimer = 0;
  const globals = {
    document: {
      hidden: false,
      addEventListener: (name, fn) => listeners.set(name, fn),
      getElementById: (id) => ({ scrollIntoView: () => scrolls.push(id) }),
    },
    window: { addEventListener() {} },
    navigator: { onLine: true },
    fetch: async (path, options) => {
      calls.push({ path, ...options });
      return response(await handler(path, options));
    },
    setTimeout: (fn, delay) => {
      const id = ++nextTimer;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
    t.after(() =>
      original
        ? Object.defineProperty(globalThis, name, original)
        : delete globalThis[name],
    );
  }
  const ui = createAnalysisUI({
    onChange() {},
    toast() {},
    getSymbols: () => symbols,
  });
  return {
    ui,
    calls,
    scrolls,
    changeDate(value) {
      listeners.get("change")({ target: { dataset: { analysisDate: "" }, value } });
    },
    click(action, extra = {}) {
      listeners.get("click")({
        target: {
          closest: () => ({
            disabled: false,
            dataset: { analysis: action, ...extra },
          }),
        },
      });
    },
    polls: () =>
      [...timers.values()].filter((entry) => entry.delay === 2000).length,
    async tick() {
      const entry = [...timers.entries()].find(
        ([, item]) => item.delay === 2000,
      );
      assert.ok(entry, "expected an active-run poll");
      timers.delete(entry[0]);
      await entry[1].fn();
      await settle();
    },
  };
}

test("missing credentials and demo mode never submit model requests", async (t) => {
  let configured = false;
  const f = fixture(t, () => ({
    ...status(),
    configured,
    setupMessage: "<img src=x onerror=alert(1)>",
  }));
  f.ui.setActive(true);
  await settle();
  f.click("start");
  assert.match(f.ui.actions(), /disabled/);
  assert.match(f.ui.render(), /&lt;img/);
  assert.doesNotMatch(f.ui.render(), /<img/);
  configured = true;
  await f.ui.refreshStatus();
  f.ui.setActive(false);
  f.click("start");
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  assert.equal(f.polls(), 0);
});

test("the panels keep nothing of the old shell: no demo mode, no decorative glyphs, no arrow after a link", async (t) => {
  const done = {
    ...queued,
    status: "completed",
    context: { asOf: "2026-10-12T02:00:00Z", evidence: [{ id: "Q1", kind: "QUOTE" }] },
    result: { summary: "完成", conclusion: "WATCH", marketView: { basis: "CURRENT", text: "样本", evidenceIds: ["Q1"] } },
  };
  const f = fixture(t, () => status(done));
  const demo = /data-mode|模拟模式|合成研究示例/;
  const everything = () => [f.ui.render(), f.ui.actions(), f.ui.sourcePanel(), f.ui.runtimeMarkup()].join("");
  assert.doesNotMatch(f.ui.sourcePanel(), demo);
  assert.doesNotMatch(f.ui.runtimeMarkup(), demo);
  const before = everything();
  f.ui.setActive(true);
  await settle();
  assert.doesNotMatch(f.ui.sourcePanel(), demo);
  assert.doesNotMatch(f.ui.runtimeMarkup(), demo);
  assert.match(f.ui.sourcePanel(), /分析流程/);
  assert.doesNotMatch(f.ui.sourcePanel(), /RESEARCH PIPELINE|eyebrow/);
  // The evidence chip and the run button are on the page, so the check below covers them.
  assert.match(f.ui.render(), /class="analysis-evidence-chip" data-analysis="evidence"/);
  assert.match(f.ui.actions(), /data-analysis="start"/);
  assert.doesNotMatch(before + everything(), /↗|✧|真实模式|→\s*<\/(a|button)>/);
});

test("restoring a legacy report leaves the new Codex runtime visible", async (t) => {
  const f = fixture(t, () => status({
    ...queued,
    status: "completed",
    runtime: { name: "Legacy Harness", model: "historical-model" },
    result: { summary: "原报告" },
  }));
  f.ui.setActive(true);
  await settle();
  assert.match(f.ui.render(), /Legacy Harness · historical-model/);
  assert.match(f.ui.runtimeMarkup(), /gpt-6\.3-astra · ultra/);
  assert.doesNotMatch(f.ui.runtimeMarkup(), /historical-model/);
});

test("start is single-flight, sends CSRF and eight symbols, and stops polling on completion", async (t) => {
  let release;
  const submitted = new Promise((resolve) => {
    release = resolve;
  });
  const f = fixture(t, (path, options) => {
    if (path.endsWith("/status")) return status();
    if (options.method === "POST") return submitted;
    return { ...queued, status: "completed", result: { summary: "完成" } };
  });
  f.ui.setActive(true);
  await settle();
  f.click("start");
  f.click("start");
  const posts = f.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers["X-Analysis-Token"], "test-csrf-token");
  assert.equal(posts[0].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(posts[0].body).symbols, symbols);
  release(queued);
  await settle();
  assert.equal(f.polls(), 1);
  await f.tick();
  assert.equal(f.ui.statusLabel(), "分析已完成");
  assert.equal(f.polls(), 0);
});

test("restores a completed report, escapes upstream text, and expands evidence references", async (t) => {
  const unsafe = '<img src=x onerror="alert(1)">';
  const done = {
    ...queued,
    status: "completed",
    snapshotId: "snapshot-one",
    context: {
      asOf: "2026-10-12T02:00:00Z",
      universe: [{ symbol: "sh600519", name: unsafe, kind: "equity" }],
      quality: { status: unsafe },
      limitations: [unsafe],
      evidence: [
        {
          id: "Q1",
          symbol: "sh600519",
          kind: "QUOTE",
          text: unsafe,
          data: { last: 100 },
        },
      ],
    },
    result: {
      summary: unsafe,
      conclusion: "WATCH",
      marketView: {
        scope: "PROVIDED_SAMPLE_ONLY",
        phase: "UNKNOWN",
        basis: "HISTORICAL",
        text: unsafe,
        evidenceIds: ["Q1"],
      },
      observations: [
        {
          symbol: "sh600519",
          stance: "WATCH",
          basis: "HISTORICAL",
          thesis: unsafe,
          evidenceIds: ["Q1"],
          counterEvidence: unsafe,
          invalidation: unsafe,
        },
      ],
      risks: [unsafe],
      missingData: [unsafe],
      nextChecks: [unsafe],
    },
  };
  const f = fixture(t, () => status(done));
  f.ui.setActive(true);
  await settle();
  const html = f.ui.render();
  assert.match(html, /模型生成的研究判断，需核对证据/);
  assert.match(html, /结构与证据引用校验不代表事实验证/);
  assert.match(f.ui.runtimeMarkup(), /结构与证据引用校验后展示/);
  assert.match(f.ui.runtimeMarkup(), /ChatGPT 订阅额度/);
  assert.match(f.ui.runtimeMarkup(), /gpt-6\.3-astra · ultra/);
  assert.match(html, /Codex CLI 0\.177\.4 · gpt-6\.3-astra · ultra/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img|test-csrf-token/);
  assert.match(html, /snapshot-one/);
  assert.equal(f.polls(), 0);
  f.click("evidence", { evidence: "Q1" });
  assert.match(f.ui.render(), /data-analysis-detail="evidence:Q1" open/);
  assert.deepEqual(f.scrolls, ["analysis-evidence-Q1"]);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
});

test("cancel uses CSRF and stops polling when the server confirms cancellation", async (t) => {
  const f = fixture(t, (path) =>
    path.endsWith("/status")
      ? status(queued)
      : { ...queued, status: "cancelled" },
  );
  f.ui.setActive(true);
  await settle();
  assert.equal(f.polls(), 1);
  f.click("cancel");
  await settle();
  const cancel = f.calls.find((call) => call.path.endsWith("/cancel"));
  assert.equal(cancel.headers["X-Analysis-Token"], "test-csrf-token");
  assert.equal(f.ui.statusLabel(), "已取消");
  assert.equal(f.polls(), 0);
});

test("a lost start response reconciles status without resubmitting a paid request", async (t) => {
  let accepted = false;
  const f = fixture(t, (path, options) => {
    if (options.method === "POST") {
      accepted = true;
      throw new Error("response lost");
    }
    return status(accepted ? queued : null);
  });
  f.ui.setActive(true);
  await settle();
  f.click("start");
  await settle();
  f.click("start");
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(f.ui.statusLabel(), "等待执行");
  assert.equal(f.polls(), 1);
});

test("historical selection sends the date only on explicit start and is locked during a run", async (t) => {
  const f = fixture(t, (path) => path.endsWith("/status")
    ? status()
    : { ...queued, researchDate: "2026-11-06" });
  f.ui.setActive(true);
  await settle();
  f.changeDate("2026-11-06");
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  assert.match(f.ui.actions(), /分析 2026-11-06/);
  f.click("start");
  await settle();
  const request = f.calls.find((call) => call.method === "POST");
  assert.deepEqual(JSON.parse(request.body), { symbols, researchDate: "2026-11-06" });
  f.changeDate("2026-11-05");
  assert.match(f.ui.render(), /value="2026-11-06"[^>]*disabled/);
});

test("restored history identifies the research date separately and permits switching to latest", async (t) => {
  const done = {
    ...queued, status: "completed", researchDate: "2026-11-06",
    context: { researchDate: "2026-11-06", asOf: "2026-11-09T01:20:00Z", evidence: [] },
    result: { summary: "历史日线研究。", conclusion: "WAIT" },
  };
  const f = fixture(t, (path) => path.endsWith("/status") ? status(done) : queued);
  f.ui.setActive(true);
  await settle();
  assert.match(f.ui.render(), /历史研究日期/);
  assert.match(f.ui.render(), /证据采集冻结时间/);
  f.click("latest");
  assert.match(f.ui.actions(), /运行一轮分析/);
  f.click("start");
  await settle();
  assert.deepEqual(JSON.parse(f.calls.find((call) => call.method === "POST").body), { symbols });
});

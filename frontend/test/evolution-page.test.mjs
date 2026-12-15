import test from "node:test";
import assert from "node:assert/strict";
import { createEvolutionPage, EVOLUTION_SUBS } from "../evolution-page.js";

// Every pending promise chain finishes before the next macrotask.
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };

// The ledger pages' reader, recording which page it was told is on screen.
const ledgerStub = () => { const log = []; return { log, render: (sub) => `<section id="ledger-${sub}"></section>`, setActive: (sub) => log.push(sub) }; };
const stub = (name) => { const log = []; return { log, render: () => `<section id="${name}"></section>`, actions: () => "<i>actions</i>", sourcePanel: () => "<i>source</i>", runtimeMarkup: () => "<i>runtime</i>", setActive: (on) => log.push(on) }; };

// Puts browser globals in place for one test and takes them away after it.
function withGlobals(t, globals) {
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
}

// ---- the brief's two ----

test("four sub-pages; the first two are the ledger's, the other two the kept modules", () => {
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: stub("cycle"), analysisUI: stub("ai"), ledgerData: ledgerStub() });
  const html = page.render("today");
  assert.match(html, /href="#evolution\/today"[^>]*aria-current="page"[\s\S]*href="#evolution\/changes"[\s\S]*href="#evolution\/cycle"[\s\S]*href="#evolution\/ai"/);
  assert.match(html, /<section id="ledger-today"><\/section>$/);
  assert.match(page.render("changes"), /<section id="ledger-changes"><\/section>$/);
  assert.doesNotMatch(html, /还没接上/);
  assert.equal(page.render("nonsense"), html);
  assert.match(page.render("cycle"), /<section id="cycle">/);
  assert.match(page.render("ai"), /actions[\s\S]*<section id="ai">[\s\S]*source[\s\S]*运行环境[\s\S]*runtime/);
});

test("only the visible sub-page's module is active", () => {
  const cycle = stub("cycle"), ai = stub("ai");
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: cycle, analysisUI: ai, ledgerData: ledgerStub() });
  page.setActive(true, "ai"); page.setActive(true, "cycle"); page.setActive(false, "cycle");
  assert.deepEqual(ai.log, [true, false, false]);
  assert.deepEqual(cycle.log, [false, true, false]);
});

// ---- around them ----

test("the sub-pages in order, exactly one marked current; an unknown sub-page is 今天", () => {
  assert.deepEqual(EVOLUTION_SUBS, [["today", "今天"], ["changes", "改动"], ["cycle", "周期研判"], ["ai", "AI 分析"]]);
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: stub("cycle"), analysisUI: stub("ai"), ledgerData: ledgerStub() });
  for (const [id, label] of EVOLUTION_SUBS) {
    const html = page.render(id);
    assert.match(html, /^<nav class="wb-subnav" aria-label="进化的子页">/);
    assert.equal((html.match(/aria-current="page"/g) || []).length, 1, id);
    assert.match(html, new RegExp(`<a href="#evolution/${id}" aria-current="page">${label}</a>`));
  }
  const changes = page.render("changes");
  assert.doesNotMatch(changes, /<section id="(cycle|ai)"|actions|runtime/);
  assert.doesNotMatch(page.render("cycle"), /ledger-|<section id="ai">/);
  assert.equal(page.render(undefined), page.render("today"));
  assert.equal(page.render("__proto__"), page.render("today"));
});

test("telling the page what it already shows tells the modules nothing", () => {
  const cycle = stub("cycle"), ai = stub("ai");
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: cycle, analysisUI: ai, ledgerData: ledgerStub() });
  // Both modules start inactive, so showing 今天 or 改动 first wakes neither.
  page.setActive(true, "today"); page.setActive(true, "changes"); page.setActive(false, "ai");
  assert.deepEqual([ai.log, cycle.log], [[], []]);
  page.setActive(true, "ai"); page.setActive(true, "ai");
  assert.deepEqual([ai.log, cycle.log], [[true], [false]]);
  page.setActive(true, "nonsense"); page.setActive(true, "today"); page.setActive(false, "cycle");
  assert.deepEqual([ai.log, cycle.log], [[true, false], [false, false]]);
  page.setActive(true, "cycle"); page.setActive(true, "cycle");
  assert.deepEqual([ai.log, cycle.log], [[true, false, false], [false, false, true]]);
});

test("运行环境 stays open across re-renders once opened", (t) => {
  const toggles = [];
  withGlobals(t, { document: { addEventListener: (type, fn) => type === "toggle" && toggles.push(fn) } });
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: stub("cycle"), analysisUI: stub("ai") });
  const toggle = (open, selector = "[data-evolution-runtime]") =>
    toggles.forEach((fn) => fn({ target: { open, matches: (s) => s === selector } }));
  assert.match(page.render("ai"), /<details data-evolution-runtime><summary>运行环境<\/summary><i>runtime<\/i><\/details>$/);
  toggle(true, "[data-something-else]");
  assert.doesNotMatch(page.render("ai"), /data-evolution-runtime open/);
  toggle(true);
  assert.match(page.render("ai"), /<details data-evolution-runtime open><summary>运行环境/);
  toggle(false);
  assert.doesNotMatch(page.render("ai"), /data-evolution-runtime open/);
});

test("with its own modules the page reads nothing itself, and the analysis asks the caller's getSymbols as given", async (t) => {
  const listeners = new Map(), calls = [];
  const on = (type) => listeners.get(type) ?? [];
  const runtime = { name: "Codex CLI", version: "0.177.4", model: "gpt-6.3-astra", reasoningEffort: "ultra" };
  // After-hooks run first in, first out: the page is left before the globals go.
  let page;
  t.after(() => page?.setActive(false, "ai"));
  withGlobals(t, {
    document: {
      hidden: false,
      addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]),
      getElementById: () => null,
      querySelector: () => null,
    },
    window: { addEventListener() {} },
    navigator: { onLine: true },
    fetch: async (url, o = {}) => {
      calls.push({ url, o });
      const body = url === "/api/analysis/status"
        ? { configured: true, runtime, requestToken: "test-csrf-token", activeRunId: null, latestRun: null }
        : { id: "run-one", status: "queued", createdAt: "2026-12-05T02:00:00Z", runtime, progress: [] };
      return { ok: true, status: 200, json: async () => body };
    },
    // Timers are only recorded: nothing polls after the test.
    setTimeout: () => 0,
    clearTimeout() {},
  });
  const symbols = ["sh000001", "sz399001", "sz399006", "sh000300", "sh600519", "sz000001"];
  let asked = 0;
  const ledger = ledgerStub();
  page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => { asked++; return symbols; }, ledgerData: ledger });

  const shown = Object.fromEntries(EVOLUTION_SUBS.map(([id]) => [id, page.render(id)]));
  assert.match(shown.cycle, /id="cycle-review-panel"/);
  assert.match(shown.ai, /data-analysis="start"[\s\S]*id="analysis-report"[\s\S]*分析流程[\s\S]*运行环境[\s\S]*analysis-runtime-copy/);
  page.setActive(true, "today"); page.setActive(true, "changes");
  await settle();
  assert.deepEqual(calls, [], "constructing and rendering read nothing; 今天 and 改动 are read by their own reader");
  assert.deepEqual(ledger.log, ["today", "changes"]);

  page.setActive(true, "ai");
  await settle();
  for (const fn of on("click"))
    fn({ target: { closest: (selector) => (selector === "[data-analysis]" ? { disabled: false, dataset: { analysis: "start" } } : null) } });
  await settle();
  assert.deepEqual(calls.map(({ url, o }) => `${o.method ?? "GET"} ${url}`), ["GET /api/analysis/status", "POST /api/analysis/runs"]);
  assert.equal(asked, 1);
  assert.deepEqual(JSON.parse(calls[1].o.body), { symbols });
});

test("the ledger reader is told which of its pages is on screen, and nothing when another is", () => {
  const ledger = ledgerStub();
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: stub("cycle"), analysisUI: stub("ai"), ledgerData: ledger });
  page.setActive(true, "today"); page.setActive(true, "changes"); page.setActive(true, "cycle"); page.setActive(true, "today"); page.setActive(false, "today");
  assert.deepEqual(ledger.log, ["today", "changes", null, "today", null]);
});

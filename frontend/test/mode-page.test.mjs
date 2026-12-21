import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedgerBuilder } from "../evolution-drill.mjs";
import { createModeService } from "../mode-service.mjs";
import { chipHtml, createModeUI, drillBannerHtml, holdingsNoteHtml, modePageHtml, planBlockHtml, shownStage } from "../mode-page.js";
import { foldPlans } from "../plan-ledger.mjs";
import { planView } from "../plan-view.mjs";
import { cleanBuy, cleanPlan, versionRecord } from "./fixtures/plan-fixtures.mjs";
import { createStore } from "../workbench-store.mjs";
import { appendLook } from "../look-log.mjs";
import { STAGE_TO_MODE } from "../mode-words.js";
import { readPlaybookDefs } from "../playbook-defs.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-mode-page-"));
const S01 = "S01-D-core-repair", R06 = "R06-D-old-dragon-platform";
const PRE = "2026-12-07T00:30:00Z", MID = "2026-12-07T02:42:00Z", POST = "2026-12-07T08:00:00Z";
const TABLE = { [S01]: { REPAIR: 0.22, EXPANSION: 0.25 }, [R06]: { IGNITION: 0.11, REPAIR: 0.15 } };
const op = (input) => ({ opId: randomUUID(), ...input });
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const part = (html, re) => re.exec(html)?.[0] ?? "";
// The key times in the big card, each with its state: "is-done", "is-next" or "".
const steps = (html) => [...(/<ol class="mode-steps">([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "").matchAll(/<li(?: class="(is-done|is-next)")?[^>]*>([^<]*)<\/li>/g)].map((m) => [m[2], m[1] ?? ""]);
// The market judging the mode: a complete key look in the session (Monday 2026-12-07, Beijing),
// written to the look file (what a day without a plan is read from) and handed to the service.
const at = (clock) => new Date(`2026-12-07T${clock}:00+08:00`);
let looks = 0;
async function marketTo(made, stage, from = "10:42", next = "10:45") {
  made.setTime(at(next).toISOString());
  const look = {
    v: 1, id: `look-${++looks}`, date: "2026-12-07", at: at(next).toISOString(), kind: "board", trigger: "key", keyTime: "10:00", attempt: 1,
    complete: true, missing: [], notes: [], auction: null, snapshot: null, judged: { stage, mode: STAGE_TO_MODE[stage], because: "亏钱效应，高标回落。" }, members: null,
  };
  appendLook(made.store, look);
  await made.judge(look);
  return made.view();
}

// The views are the real service's, so the page is tested against what it will get.
function service({ at = MID, evolution = null } = {}) {
  let time = at;
  const store = createStore({ dir: join(fresh(), "data") });
  const made = createModeService({ store, evolution, now: () => new Date(time), market: { quotes: async () => ({ cache: { state: "unavailable" }, quotes: [] }) }, drillRoot: () => join(fresh(), "drill") });
  return Object.assign(made, { store, setTime: (next) => { time = next; } });
}
async function ledger(script = {}) {
  const dir = join(fresh(), "store");
  const builder = await createLedgerBuilder({ dir });
  builder.genesis("2026-12-03");
  builder.day("2026-12-04", "2026-12-07", { state: "REPAIR", activate: [S01, R06], table: TABLE, ...script });
  return { evolution: { store: dir, namespace: "main" }, builder };
}
async function drill() {
  const made = service();
  const view = await made.setDrill(true);
  return { made, view, quotes: (await made.signals()).signals };
}

test("the chip before any answer, without a plan, and with one", async () => {
  assert.equal(chipHtml(null, {}), '<span class="wb-chip is-off">模式读取中</span>');
  assert.equal(chipHtml(null, { failed: true }), '<span class="wb-chip is-off">模式读不到</span>');
  const none = service();
  assert.equal(chipHtml(await none.view(), {}), '<a class="wb-chip is-off" href="#mode">没有预案</a>');
  // Without a plan the chip still names the market's mode once there is one.
  assert.equal(chipHtml(await marketTo(none, "退潮"), {}), '<a class="wb-chip" href="#mode"><b>退潮</b><small>市场判定</small></a>');
  const { made, view } = await drill();
  assert.equal(chipHtml(view, {}), '<button type="button" class="wb-chip" data-plan="chip" aria-haspopup="dialog" aria-expanded="false"><b>修复</b><small>按预案</small></button>');
  assert.match(chipHtml(await marketTo(made, "发酵"), {}), /<b>发酵<\/b><small>市场判定<\/small>/);
  assert.match(chipHtml(await marketTo(made, "分歧", "11:20", "11:23"), {}), /<b>分歧<\/b><small>市场判定<\/small>/);
  const gone = (await made.correct(op({ action: "abandon" }))).view;
  assert.match(chipHtml(gone, {}), /class="wb-chip is-gone"[^>]*><b>空仓<\/b><small>已放弃<\/small>/);
  const { evolution } = await ledger();
  assert.match(chipHtml(await service({ at: PRE, evolution }).view(), {}), /<b>修复<\/b><small>盘前预案<\/small>/);
});

test("the open chip says the mode is the market's and offers only 放弃计划, which asks once more", async () => {
  const { view } = await drill();
  const open = chipHtml(view, { open: true });
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /<div class="wb-pop" role="dialog" aria-label="模式"><p class="wb-cap">模式由市场判定，盘前预案是修复。<\/p>/);
  assert.doesNotMatch(open, /data-plan="(pick|restore)"/);
  assert.match(open, /data-plan-at="chip" data-plan="abandon">放弃计划<\/button>/);
  const asking = chipHtml(view, { open: true, confirming: true });
  assert.match(asking, /data-plan="abandon-confirm">确认放弃？今天不能撤回<\/button>/);
  assert.match(asking, /data-plan="abandon-cancel">取消<\/button>/);
  // While a correction is on its way nothing else can be sent.
  assert.match(chipHtml(view, { open: true, sending: true, confirming: true }), /data-plan="abandon" disabled>放弃计划/);
});

test("a control in the open chip is told apart from its twin on the page, so the shell can put focus back on the right one", async () => {
  const { view } = await drill();
  const datasets = (html) => [...html.matchAll(/<button[^>]*>/g)].map((m) => [...m[0].matchAll(/ (data-[\w-]+)="([^"]*)"/g)].map((a) => `${a[1]}=${a[2]}`).sort().join(" ")).filter(Boolean);
  const inChip = datasets(chipHtml(view, { open: true })), onPage = datasets(modePageHtml(view, {}));
  assert.equal(new Set([...inChip, ...onPage]).size, inChip.length + onPage.length, "no two buttons carry the same data attributes");
});

test("outside the session the open chip says why the plan cannot be given up", async () => {
  const { evolution } = await ledger();
  const post = chipHtml(await service({ at: POST, evolution }).view(), { open: true });
  assert.match(post, /已经收盘，今天不能再放弃计划。/);
  assert.match(post, /data-plan="abandon" disabled/);
  const pre = chipHtml(await service({ at: PRE, evolution }).view(), { open: true });
  assert.match(pre, /9:15 开始才能放弃计划/);
  assert.doesNotMatch(pre, /预演/);
});

test("the mode page on the plan: the big name, one sentence, the rail, the playbooks, the signals, the changes", async () => {
  const { view, quotes } = await drill();
  const html = modePageHtml(view, { quotes });
  assert.match(html, /<h1 class="mode-name">修复<\/h1>/);
  assert.match(html, /<p class="mode-say">按盘前预案在跑。10:00、11:30、14:30 到点看一次市场，判出别的模式就切换。修复模式下做三个打法，预算 49%。<\/p>/);
  assert.deepEqual([...html.matchAll(/<div class="mode-opt[^"]*" role="listitem"[^>]*><b>([^<]+)<\/b><small>([^<]+)<\/small>/g)].map((m) => [m[1], m[2]]),
    [["混沌", "空仓"], ["启动", "25%"], ["发酵", "53%"], ["高潮", "空仓"], ["退潮", "空仓"], ["修复", "49%"], ["未知", "空仓"]]);
  assert.match(html, /<div class="mode-opt is-current" role="listitem" aria-current="true"><b>修复<\/b>/);
  // Shown, not offered: nothing on the rail can be clicked.
  assert.doesNotMatch(html.slice(html.indexOf('class="mode-rail"'), html.indexOf('class="mode-acts"')), /<button|data-plan=/);
  // Each playbook: its rules and its share, or why it is not done.
  assert.match(html, /<strong>核心分歧后的日线修复<\/strong><small>开盘买，不高于信号日收盘 \+5%；最多持有 2 天，收盘止损 −5%<\/small>/);
  assert.match(html, /<span style="width: 88\.0%"><\/span><\/div><div class="n">22%<\/div>/);
  assert.match(html, /<strong>人气股上影线次日反包<\/strong><small>证据不够，暂时停用<\/small><\/div><div><\/div><div class="mode-off">停用<\/div>/);
  // The signals, each against its own condition.
  assert.match(html, /<h2>今日信号<\/h2>/);
  assert.match(text(html), /演练甲 核心分歧后的日线修复 不高于 12\.60 12\.05 \+0\.4% 价格合适，低于上限 4\.4%/);
  assert.match(text(html), /演练乙 连板股首阴次日反包 不高于 8\.82 9\.05 \+2\.6% 高出上限 2\.6%，照现价买不到/);
  assert.match(text(html), /演练丁 人气股上影线次日反包 不高于 5\.47 5\.31 −0\.9% 这个模式不做/);
  assert.match(text(html), /演练丙 老龙回撤到 20 日线的平台低吸 挂 21\.36 21\.52 −1\.3% 离挂单价还差 0\.7%/);
  assert.match(html, /<span class="n up">\+0\.4%<\/span>/);
  assert.match(html, /<span class="n down">−1\.3%<\/span>/);
  // What the system changed lately, and where the rest is.
  assert.match(html, /<h2>系统最近的变化<\/h2>/);
  assert.match(html, /<time class="n">12-03<\/time><div><b>撤回一个改动。<\/b>连板股首阴次日反包采纳后变差，已经恢复原样。<\/div>/);
  assert.match(html, /<a class="mode-more" href="#evolution\/changes">/);
});

test("after the market switched, the page is the new mode's, the plan's own mode stays marked, and the trail says what happened", async () => {
  const { made, quotes } = await drill();
  const html = modePageHtml(await marketTo(made, "发酵"), { quotes });
  assert.match(html, /<h1 class="mode-name">发酵<\/h1>/);
  assert.match(html, /10:45 市场判定切到发酵：亏钱效应，高标回落。这个模式下做三个打法，预算 53%。/);
  assert.match(html, /<div class="mode-opt is-current" role="listitem" aria-current="true"><b>发酵<\/b>/);
  assert.match(html, /<div class="mode-opt is-base" role="listitem"><b>修复<\/b><small>盘前 49%<\/small>/);
  assert.match(html, /今天的变化：盘前预案 修复 → 10:45 市场判定 发酵/);
  assert.match(text(html), /演练丁 人气股上影线次日反包 不高于 5\.47 5\.31 −0\.9% 价格合适，低于上限 2\.9%/);
  assert.match(text(html), /演练丙 老龙回撤到 20 日线的平台低吸 挂 21\.36 21\.52 −1\.3% 这个模式不做/);
  // 分歧 has no mode of its own: the big name is the book's, the row the engine's 未知.
  const split = modePageHtml(await marketTo(made, "分歧", "11:20", "11:23"), { quotes });
  assert.match(split, /<h1 class="mode-name">分歧<\/h1>/);
  assert.match(split, /11:23 市场判定切到分歧：亏钱效应，高标回落。预算用引擎「未知」那一行。这个模式下系统空仓，今天不再新增。/);
  assert.match(split, /<div class="mode-opt is-current" role="listitem" aria-current="true"><b>未知<\/b><small>分歧时用这一行 空仓<\/small>/);
});

test("a plan given up shows 空仓, no budgets, and every funded signal as given up", async () => {
  const { made, quotes } = await drill();
  await marketTo(made, "发酵");
  made.setTime("2026-12-07T02:50:00Z");
  const gone = (await made.correct(op({ action: "abandon" }))).view;
  const html = modePageHtml(gone, { quotes });
  assert.match(html, /<h1 class="mode-name">空仓<\/h1>/);
  assert.match(html, /10:50 你放弃了今天的计划。今天不再新增，信号照常记账。/);
  assert.match(html, /计划已放弃，今天不给任何打法预算。/);
  assert.doesNotMatch(html, /class="mode-pb"/);
  assert.doesNotMatch(html, /mode-opt is-current/);
  assert.equal((text(html).match(/已放弃/g) ?? []).length, 5, "the line about budgets, and the four signals");
  assert.match(html, /data-plan="abandon" disabled>放弃计划/);
  assert.match(html, /今天的变化：盘前预案 修复 → 10:45 市场判定 发酵 → 10:50 你放弃了计划/);
  assert.doesNotMatch(html, /回到盘前预案/);
});

test("before the session the plan is shown as it is; nothing on the page can be picked", async () => {
  const { evolution } = await ledger();
  const view = await service({ at: PRE, evolution }).view();
  const plain = modePageHtml(view, {});
  assert.match(plain, /今天的盘前预案是修复。修复模式下做两个打法，预算 37%。/);
  assert.match(plain, /9:15 开始才能放弃计划。/);
  assert.doesNotMatch(plain, /data-plan="(pick|end-preview|restore)"/);
  assert.match(plain, /data-plan="abandon" disabled/);
});



test("after the close the rail is fixed, with the reason; a later day's plan is named by its date", async () => {
  const { evolution, builder } = await ledger({ signals: [{ playbookId: S01, code: "sh600010", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } }] });
  const made = service({ at: POST, evolution });
  const closed = modePageHtml(await made.view(), {});
  assert.match(closed, /已经收盘，今天不能再放弃计划。/);
  assert.doesNotMatch(closed, /data-plan="(pick|abandon|restore)"(?![^>]*disabled)[^>]*>/);
  assert.match(closed, /今天一直按盘前预案在跑。修复模式下做两个打法，预算 37%。/);
  assert.match(text(closed), /sh600010 核心分歧后的日线修复 不高于 12\.60 — — 还没有报价/);
  builder.day("2026-12-07", "2026-12-08", { state: "EXPANSION", table: TABLE });
  const next = modePageHtml(await made.view(), {});
  assert.match(next, /12-08 的盘前预案是发酵。发酵模式下做一个打法，预算 25%。/);
  assert.match(next, /<h2>12-08 的信号<\/h2><p class="wb-empty">这一天没有信号。<\/p>/);
  assert.match(next, /这是 12-08 的预案，到那天 9:15 之后才能放弃。/);
});

test("when every playbook is still in observation the page says so in words, not in a row of empty modes", async () => {
  const { evolution } = await ledger({ activate: [], table: {} });
  const html = modePageHtml(await service({ evolution }).view(), {});
  assert.match(html, /四个打法都还在观察，哪个模式下都没有预算，模式变了也不会改变什么。/);
  assert.equal((html.match(/还在观察，没有启用/g) ?? []).length, 4);
});

test("without a plan the page says what is missing and how to get it, and offers the drill", async () => {
  const none = modePageHtml(await service().view(), {});
  assert.match(none, /<div class="mode-none-row"><p>账本还没建：模式按看盘判定，没有预算。<\/p><button type="button" class="wb-btn" data-plan="drill-on">看合成演练<\/button><\/div>/);
  const how = /<details class="mode-build" data-fold="build"><summary>怎么建账本<\/summary>[\s\S]*?<\/details>/.exec(none)?.[0] ?? "";
  assert.match(how, /还没有指定进化账本的位置（环境变量 LUNHUI_EVOLUTION_STORE）。/, "why, folded");
  assert.match(how, /docs\/evolution-runbook\.md/, "how to build it, folded");
  const dir = join(fresh(), "store");
  (await createLedgerBuilder({ dir })).genesis("2026-12-04");
  const behind = modePageHtml(await service({ evolution: { store: dir, namespace: "main" } }).view(), {});
  assert.match(behind, /<div class="mode-none-row"><p>账本刚建立（12-04），还没有冻结过预算表。[^<]*<\/p><button/);
  assert.doesNotMatch(behind, /账本还没建|怎么建账本/);
  assert.match(behind, /data-plan="drill-on"/);
  assert.equal(modePageHtml(null, {}), '<p class="wb-empty">正在读取模式。</p>');
  assert.match(modePageHtml(null, { failed: true }), /模式暂时读不到/);
});

test("a drill is marked on every tab, and can be ended from there", async () => {
  const { view } = await drill();
  assert.equal(drillBannerHtml(view), '<p class="wb-drill"><span>合成演练，数字不是结果。模式跟着真实市场判定，放弃计划随时能试，不会留下记录。</span><button type="button" data-plan="drill-off">结束演练</button></p>');
  assert.equal(drillBannerHtml(await service().view()), "");
  assert.equal(drillBannerHtml(null), "");
});

test("the holdings tab is told when the row in force gives no budget", async () => {
  const NOTE = '<p class="wb-warn"><span>系统今天不新开仓。手里的几只照各自的卖出规则走。</span></p>';
  const { evolution, builder } = await ledger();
  const real = service({ evolution });
  assert.equal(holdingsNoteHtml(await real.view()), "");
  assert.equal(holdingsNoteHtml(await marketTo(real, "退潮")), NOTE);
  assert.equal(holdingsNoteHtml(await marketTo(real, "发酵", "11:20", "11:23")), "");
  assert.equal(holdingsNoteHtml((await real.correct(op({ action: "abandon" }))).view), NOTE);
  assert.equal(holdingsNoteHtml(await service().view()), "", "no plan, nothing to say");
  assert.equal(holdingsNoteHtml(null), "");
  // A later day's plan says nothing about today.
  real.setTime(POST);
  assert.equal(holdingsNoteHtml(await real.view()), NOTE, "the plan was given up today");
  builder.day("2026-12-07", "2026-12-08", { state: "REPAIR" });
  assert.equal(holdingsNoteHtml(await real.view()), "");
});

test("in a drill the holdings line says it is the drill speaking: the holdings under it are real", async () => {
  const { made, view } = await drill();
  assert.equal(holdingsNoteHtml(view), "");
  assert.equal(holdingsNoteHtml((await made.correct(op({ action: "abandon" }))).view),
    '<p class="wb-warn"><span>演练：系统今天不新开仓。手里的几只照各自的卖出规则走。</span></p>');
});

test("a redraw that throws is reported and does not stop the mode from being followed", async (t) => {
  const { view } = await drill();
  const reported = [];
  const original = console.error;
  console.error = (...args) => reported.push(args);
  t.after(() => { console.error = original; });
  const failure = new Error("render failed");
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }), { onChange: () => { throw failure; } });
  await f.ui.start();
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000], "the next read is still set");
  f.ui.setActive(true);
  await settle();
  // 今天的操作 is read again in 5 s in the session.
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms).sort((a, b) => a - b), [5000, 15000, 20000, 20000]);
  assert.ok(reported.length >= 2 && reported.every(([error]) => error === failure));
});

test("what the ledger names is text on the page, never markup", async () => {
  const { view } = await drill();
  const hostile = structuredClone(view);
  hostile.plan.playbooks[0].title = '<img src=x onerror="alert(1)">';
  hostile.plan.changes[0].text = "<script>alert(1)</script>";
  hostile.plan.whyNot = "<b>x</b>";
  const html = modePageHtml(hostile, { quotes: [{ signalId: hostile.plan.signals[0].signalId, code: "x", name: "<i>名</i>", last: 1, changePercent: 1, low: 1 }] });
  assert.doesNotMatch(html, /<img|<script|<i>/);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

// ---- the module with its state, in a fake shell ----

function fixture(t, handler, options = {}) {
  const listeners = new Map(), calls = [], toasts = [], corrected = [];
  const on = (type) => listeners.get(type) ?? [];
  const globals = {
    document: { hidden: false, addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]) },
    fetch: async (url, o) => {
      calls.push({ url, method: o?.method ?? "GET", body: o?.body ? JSON.parse(o.body) : undefined, token: o?.headers?.["X-Workbench-Token"] });
      const value = await handler(url, o);
      const status = value?.status ?? 200;
      return { ok: status < 400, status, json: async () => structuredClone(value?.body ?? value) };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]));
  }
  const pending = new Map();
  let key = 0, ops = 0, renders = 0;
  const timers = {
    setTimeout: (fn, ms) => { pending.set(++key, { fn, ms }); return key; },
    clearTimeout: (id) => pending.delete(id),
  };
  const ui = createModeUI({ onChange: () => { renders += 1; }, toast: (message) => toasts.push(message), getToken: () => "tok", onCorrected: () => corrected.push(1), newOpId: () => `op-${++ops}`, timers, ...options });
  const target = (dataset, inside = true) => ({ closest: (selector) => (selector === "[data-plan]" ? { dataset } : selector === ".wb-pop, [data-plan=\"chip\"]" && inside ? {} : null) });
  const click = async (dataset, detail = 1) => { for (const fn of on("click")) fn({ target: target(dataset), detail }); await settle(); };
  return {
    ui, calls, toasts, corrected, click, pending,
    clickOutside: async () => { for (const fn of on("click")) fn({ target: { closest: () => null }, detail: 1 }); await settle(); },
    key: async (name) => { for (const fn of on("keydown")) fn({ key: name }); await settle(); },
    renders: () => renders,
    // Any event to the module's listeners, e.g. a click on the block's own controls.
    fire: async (type, event) => { for (const fn of on(type)) fn(event); await settle(); },
    runTimers: async () => { const due = [...pending.values()]; pending.clear(); for (const { fn } of due) fn(); await settle(); },
    // A <details> opened or closed by the user; `inside`: one of the mode page's.
    toggle: (fold, open, inside = true) => { for (const fn of on("toggle")) fn({ target: { open, dataset: { fold }, matches: (selector) => selector === "[data-fold]", closest: (selector) => (inside && selector === ".mode-guide, .mode-none" ? {} : null) } }); },
  };
}

test("started, the module reads the mode and keeps reading; the chip and the page follow", async (t) => {
  const { view } = await drill();
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }));
  assert.match(f.ui.chip(), /模式读取中/);
  f.ui.start();
  await settle();
  assert.match(f.ui.chip(), /<b>修复<\/b><small>按预案<\/small>/);
  assert.match(f.ui.render(), /<h1 class="mode-name">修复<\/h1>/);
  assert.match(f.ui.banner(), /合成演练/);
  assert.deepEqual(f.calls.map((call) => call.url), ["/api/mode"]);
  assert.ok(f.renders() >= 1);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000]);
  const drawn = f.renders();
  await f.runTimers();
  assert.deepEqual(f.calls.map((call) => call.url), ["/api/mode", "/api/mode"]);
  assert.equal(f.renders(), drawn, "the same answer is not drawn again: the owner may be typing on another tab");
});

test("a read that fails keeps what was shown, and with nothing shown says the mode cannot be read", async (t) => {
  const { view } = await drill();
  let down = true;
  const f = fixture(t, () => (down ? { status: 503, body: { error: { message: "x" } } } : view));
  f.ui.start();
  await settle();
  assert.match(f.ui.chip(), /模式读不到/);
  assert.match(f.ui.render(), /模式暂时读不到/);
  down = false;
  await f.runTimers();
  assert.match(f.ui.chip(), /<b>修复<\/b>/);
  down = true;
  await f.runTimers();
  assert.match(f.ui.chip(), /<b>修复<\/b>/, "the last good answer stays");
});

test("放弃计划 from the chip: the first click asks, the second sends once, and everything follows its answer", async (t) => {
  const { made, view } = await drill();
  const f = fixture(t, async (url, o) => {
    if (url === "/api/mode") return view;
    if (url === "/api/mode/corrections") return { status: 201, body: await made.correct({ ...JSON.parse(o.body), opId: randomUUID() }) };
    return { signals: [] };
  });
  f.ui.start();
  await settle();
  await f.click({ plan: "chip" });
  assert.match(f.ui.chip(), /aria-expanded="true"/);
  await f.click({ plan: "abandon" });
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0, "the first click only asks");
  assert.match(f.ui.chip(), /确认放弃？今天不能撤回/);
  assert.match(f.ui.render(), /确认放弃？今天不能撤回/, "the page asks too");
  await f.click({ plan: "abandon-cancel" });
  assert.doesNotMatch(f.ui.chip(), /确认放弃/);
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  const sent = f.calls.filter((call) => call.method === "POST");
  assert.deepEqual(sent.map((call) => [call.url, call.body, call.token]), [["/api/mode/corrections", { opId: "op-1", action: "abandon" }, "tok"]]);
  assert.match(f.ui.chip(), /<b>空仓<\/b><small>已放弃<\/small>/);
  assert.match(f.ui.chip(), /aria-expanded="false"/, "the chip closes on a correction that took");
  assert.match(f.ui.render(), /<h1 class="mode-name">空仓<\/h1>/);
  assert.equal(f.corrected.length, 1, "the other tabs are told");
});

test("a refused correction is said aloud and the view is read again; one with no answer keeps its opId for the retry", async (t) => {
  const { view } = await drill();
  let answer = { status: 422, body: { error: { code: "CORRECTION_REFUSED", message: "已经收盘，今天不能再放弃计划。" } } };
  const f = fixture(t, (url) => {
    if (url === "/api/mode") return view;
    if (answer === "offline") throw new Error("offline");
    return answer;
  });
  f.ui.start();
  await settle();
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  assert.deepEqual(f.toasts, ["已经收盘，今天不能再放弃计划。"]);
  assert.deepEqual(f.calls.map((call) => call.url), ["/api/mode", "/api/mode/corrections", "/api/mode"]);
  assert.match(f.ui.chip(), /<b>修复<\/b><small>按预案<\/small>/);
  answer = "offline";
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  assert.deepEqual(f.calls.filter((call) => call.method === "POST").map((call) => call.body.opId), ["op-1", "op-2", "op-2"], "the same operation, sent again");
  assert.equal(f.toasts.at(-1), "没连上工作台，这次纠错没有记上，再点一次。");
});

test("a click on the rail, a double click, and a click while one is on its way send nothing", async (t) => {
  const { view } = await drill();
  let release;
  const f = fixture(t, (url) => (url === "/api/mode" ? view : new Promise((resolve) => { release = () => resolve({ status: 201, body: { correction: {}, duplicate: false, view } }); })));
  f.ui.start();
  await settle();
  await f.click({ plan: "pick", planMode: "RETREAT" });
  await f.click({ plan: "restore" });
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" }, 2);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  await f.click({ plan: "abandon-confirm" });
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
  assert.doesNotMatch(f.ui.render(), /data-plan="abandon(-confirm)?"(?![^>]*disabled)[^>]*>/, "everything waits for the answer");
  release();
  await settle();
});

test("before the session nothing can be sent, and Escape takes back a first click on 放弃计划", async (t) => {
  const { evolution } = await ledger();
  const view = await service({ at: PRE, evolution }).view();
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }));
  f.ui.start();
  await settle();
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  assert.equal(f.calls.filter((call) => call.method !== "GET").length, 0);
  assert.match(f.ui.render(), /今天的盘前预案是修复/);
  assert.doesNotMatch(f.ui.render(), /确认放弃/);

  const { view: running } = await drill();
  const g = fixture(t, (url) => (url === "/api/mode" ? running : { signals: [] }));
  g.ui.start();
  await settle();
  await g.click({ plan: "abandon" });
  assert.match(g.ui.render(), /确认放弃？今天不能撤回/);
  await g.key("Escape");
  assert.doesNotMatch(g.ui.render(), /确认放弃/);
});

test("the open chip closes on Escape and on a click anywhere else", async (t) => {
  const { view } = await drill();
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }));
  f.ui.start();
  await settle();
  await f.click({ plan: "chip" });
  await f.key("Escape");
  assert.match(f.ui.chip(), /aria-expanded="false"/);
  await f.click({ plan: "chip" });
  await f.clickOutside();
  assert.match(f.ui.chip(), /aria-expanded="false"/);
  await f.click({ plan: "chip" });
  await f.click({ plan: "chip" });
  assert.match(f.ui.chip(), /aria-expanded="false"/, "the chip itself toggles");
});

test("the drill is switched on from the empty page and off from the banner", async (t) => {
  const made = service();
  const f = fixture(t, async (url, o) => {
    if (url === "/api/mode") return made.view();
    if (url === "/api/mode/drill") return made.setDrill(JSON.parse(o.body).on);
    return made.signals();
  });
  f.ui.start();
  await settle();
  assert.match(f.ui.render(), /data-plan="drill-on"/);
  await f.click({ plan: "drill-on" });
  assert.deepEqual(f.calls.filter((call) => call.method === "PUT").map((call) => [call.url, call.body, call.token]), [["/api/mode/drill", { on: true }, "tok"]]);
  assert.match(f.ui.banner(), /合成演练/);
  assert.match(f.ui.render(), /<h1 class="mode-name">修复<\/h1>/);
  assert.equal(f.corrected.length, 1, "the other tabs follow a drill too");
  await f.click({ plan: "drill-off" });
  assert.equal(f.ui.banner(), "");
  assert.match(f.ui.render(), /账本还没建/);
});

test("a drill that cannot be made is said aloud", async (t) => {
  const made = service();
  const f = fixture(t, async (url) => (url === "/api/mode" ? made.view() : { status: 503, body: { error: { code: "DRILL_UNAVAILABLE", message: "合成演练没能生成。引擎代码读不进来。" } } }));
  f.ui.start();
  await settle();
  await f.click({ plan: "drill-on" });
  assert.deepEqual(f.toasts, ["合成演练没能生成。引擎代码读不进来。"]);
  assert.equal(f.ui.banner(), "");
});

test("on screen the page also reads the signals' prices, and stops when it leaves", async (t) => {
  const { made, view } = await drill();
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/mode/days" ? { days: ["2026-12-07"] } : url.startsWith("/api/mode/looks/") ? DAY : made.signals()));
  f.ui.start();
  await settle();
  assert.doesNotMatch(text(f.ui.render()), /演练甲/);
  f.ui.setActive(true);
  await settle();
  assert.deepEqual(f.calls.map((call) => call.url).sort(), ["/api/mode", "/api/mode/looks/2026-12-07", "/api/mode/signals", "/api/plan"], "today's looks only: the days are the 复盘 tab's");
  assert.match(text(f.ui.render()), /演练甲 核心分歧后的日线修复 不高于 12\.60 12\.05/);
  // Today's looks are read again in 20 s (今天的操作 in 5 s, in the session).
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms).sort((a, b) => a - b), [5000, 15000, 20000, 20000]);
  f.ui.setActive(false);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000], "the mode itself is still followed for the chip");
});

// ---- 观察到的市场 and 周期理解 ----

const lookAt = (clock, day = "2026-12-07") => new Date(`${day}T${clock}:00+08:00`).toISOString();
const DAY_BOARD = { id: "b1", kind: "board", date: "2026-12-07", at: lookAt("10:00") };
// A day's looks as GET /api/mode/looks/:date answers them.
const dayOf = (over = {}) => ({
  date: "2026-12-07", isToday: true, market: null, opening: null, items: [], board: null, auction: null, previous: null,
  refresh: { can: true, why: null, running: false, lastAt: null }, damaged: 0, ...over,
});
const CYCLE = {
  date: "2026-12-07", phase: "mid", servedAt: "2026-12-07T02:32:00.000Z",
  limitUp: { count: 51, maxHeight: 5, ladder: [], top: [] }, limitDown: { count: 42 }, broken: { count: 23, rate: 0.31 }, yesterday: null,
  indices: [], turnover: null, history: [], notes: [],
  reading: { stage: "退潮", effect: "亏钱", because: "亏钱效应，高标回落。", signals: [], notes: [], missing: [] },
};

test("a 放弃计划 that got no answer keeps its opId only for its own day", async (t) => {
  const { view } = await drill();
  let current = view, offline = true;
  const f = fixture(t, (url) => {
    if (url === "/api/mode") return current;
    if (offline) throw new Error("offline");
    return { status: 201, body: { correction: {}, duplicate: false, view: current } };
  });
  f.ui.start();
  await settle();
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  // The next trading day, in the same open page.
  current = structuredClone(view);
  current.plan.date = "2026-12-08";
  await f.runTimers();
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon-confirm" });
  assert.deepEqual(f.calls.filter((call) => call.method === "POST").map((call) => call.body.opId), ["op-1", "op-2"], "a new day, a new operation");
});

test("closing the chip takes back a first click on 放弃计划", async (t) => {
  const { view } = await drill();
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }));
  f.ui.start();
  await settle();
  await f.click({ plan: "chip" });
  await f.click({ plan: "abandon" });
  assert.match(f.ui.chip(), /确认放弃/);
  await f.clickOutside();
  await f.click({ plan: "chip" });
  assert.doesNotMatch(f.ui.chip(), /确认放弃/, "closed by a click elsewhere");
  await f.click({ plan: "abandon" });
  await f.click({ plan: "chip" });
  await f.click({ plan: "chip" });
  assert.doesNotMatch(f.ui.chip(), /确认放弃/, "closed by the chip itself");
});

const DAY = dayOf({
  board: { ...DAY_BOARD, snapshot: CYCLE },
  items: [{ id: "b1", keyTime: "10:00", trigger: "key", kind: "board", at: lookAt("10:00"), doneAt: lookAt("10:00"), attempts: 1, complete: true, missing: [], stage: "退潮", because: "亏钱效应，高标回落。", mode: "RETREAT", changed: false }],
  refresh: { can: true, why: null, running: false, lastAt: lookAt("10:00") },
});
const AUCTION = {
  id: "a1", kind: "auction", date: "2026-12-07", at: lookAt("09:25"),
  auction: { indices: [{ name: "上证指数", changePercent: 0.3, settled: true }], yesterday: { date: "2026-12-04", count: 51, quoted: 51, avg: 2.1, up: 30, down: 12, flat: 9, sealed: 5, settled: true } },
};
const PREVIOUS = { id: "p1", kind: "board", date: "2026-12-04", at: lookAt("15:05", "2026-12-04"), snapshot: { ...CYCLE, date: "2026-12-04", phase: "post", servedAt: lookAt("15:05", "2026-12-04"), reading: { ...CYCLE.reading, stage: "修复", because: "赚钱效应，高标回落。" } } };

test("the refresh button: enabled in the session with the last look's time, disabled with the reason outside it and while a look runs", async () => {
  const { view } = await drill();
  const on = modePageHtml(view, { day: DAY });
  assert.match(on, /<button type="button" class="wb-btn" data-plan="refresh">刷新<\/button><span class="wb-cap">上次看 10:00<\/span>/);
  const off = modePageHtml(view, { day: dayOf({ refresh: { can: false, why: "9:15 开始可以刷新。", running: false, lastAt: null } }) });
  assert.match(off, /data-plan="refresh" disabled>刷新<\/button><span class="wb-cap">9:15 开始可以刷新。<\/span>/);
  assert.match(modePageHtml(view, { day: dayOf({ refresh: { can: true, why: null, running: true, lastAt: null } }) }), /data-plan="refresh" disabled>刷新<\/button><span class="wb-cap">正在看…<\/span>/);
});

test("a refresh: saved draws at once, running reads the day every 5 s until it lands, refused says why", async (t) => {
  const { view } = await drill();
  let day = DAY, post = { status: 202, body: { status: "running", look: null, message: null } };
  const f = fixture(t, async (url, o) => (o?.method === "POST" ? post : url === "/api/mode" ? view : url === "/api/mode/days" ? { days: ["2026-12-07"] } : url.startsWith("/api/mode/looks/") ? day : { signals: [] }));
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
  day = dayOf({ ...DAY, refresh: { ...DAY.refresh, running: true } });
  await f.click({ plan: "refresh" });
  const sent = f.calls.find((call) => call.method === "POST");
  assert.deepEqual([sent.url, sent.body, sent.token], ["/api/mode/looks", {}, "tok"]);
  assert.equal([...f.pending.values()].filter((timer) => timer.ms === 5000).length, 2, "read again in 5 s while the look runs (as 今天的操作 is in the session)");
  day = DAY;
  post = { status: 422, body: { error: { code: "REFRESH_REFUSED", message: "已经收盘，收盘那次 15:05 自己会记。" } } };
  await f.click({ plan: "refresh" });
  assert.deepEqual(f.toasts, ["已经收盘，收盘那次 15:05 自己会记。"]);
});

test("without a ledger the big name is the looks' mode: judged today, carried from an earlier day, or none yet", async () => {
  const none = await service().view();
  const waiting = modePageHtml(none, { day: dayOf() });
  assert.match(waiting, /<h1 class="mode-name">还没判定<\/h1>/);
  assert.match(text(waiting), /还没有判定过的模式。9:25 看竞价，10:00 起到点判。/);
  const judged = modePageHtml(await marketTo(service(), "退潮", "10:00", "10:00"), { day: DAY });
  assert.match(judged, /<h1 class="mode-name">退潮<\/h1>/);
  assert.match(text(judged), /10:00 市场判定是退潮：亏钱效应，高标回落。/);
  assert.doesNotMatch(part(judged, /<section class="mode-hero"[\s\S]*?<\/section>/), /没有进化账本|没有预算/, "the big card says the market's mode, not the ledger's state");
  assert.match(judged, /aria-current="true"><b>退潮<\/b>/);
  const carried = { ...none, market: { mode: "REPAIR", stage: "修复", because: "赚钱效应，高标回落。", since: PREVIOUS.at, date: "2026-12-04", keyTime: "15:00", carried: true } };
  const html = modePageHtml(carried, { day: dayOf() });
  assert.match(html, /<h1 class="mode-name">修复<\/h1>/);
  assert.match(text(html), /沿用 12-04 15:00 收盘 的判定：修复。10:00、11:30、14:30 到点再看。/);
  assert.match(chipHtml(carried, {}), /<b>修复<\/b><small>沿用 12-04<\/small>/);
});

test("the page never reads /api/cycle", async (t) => {
  const { view } = await drill();
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/mode/days" ? { days: ["2026-12-07"] } : url.startsWith("/api/mode/looks/") ? DAY : { signals: [] }));
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
  await f.runTimers();
  await f.runTimers();
  assert.ok(!f.calls.some((call) => call.url === "/api/cycle"));
});

// A reading with the signals the watch list is drawn from (cycle-reading.mjs).
const signal = (id, words, met) => ({ id, text: words, met, ref: "P0", borrowed: false });
const watched = (stage, servedAt, date = "2026-12-07") => ({
  ...CYCLE, date, servedAt, phase: date === "2026-12-07" ? "mid" : "post",
  reading: { ...CYCLE.reading, stage, because: "赚钱效应，高标回落。", notes: stage === "退潮" ? ["板高降到 4 板以下才算退潮结束 [P0034]。"] : [],
    signals: [signal("down", "跌停 6 家，满 20 家算亏钱效应", false), signal("broken", "炸板率 17%，满 40% 算批量炸板", false),
      signal("yesterday", "昨日涨停今天平均 +0.7%，不红算亏钱效应", false), signal("height", "今天最高 3 板，前 4 天最高 5 板，低于前几天算高标回落", true)] },
});

test("the mode tab looks forward: the day it guides, what to watch from the latest look, the key times still to come; nothing that looks back", async () => {
  const { view } = await drill();
  const html = modePageHtml(view, { day: dayOf({ board: { ...DAY_BOARD, snapshot: watched("修复", lookAt("10:00")) } }) });
  const words = text(html);
  assert.match(words, /今天 12-07 盘中/);
  assert.match(words, /盘中盯这几条/);
  assert.match(words, /10:00 的数/);
  assert.match(words, /跌停 6 家，满 20 家算亏钱效应 没够/);
  assert.match(words, /今天最高 3 板，前 4 天最高 5 板，低于前几天算高标回落 够线/);
  assert.deepEqual(steps(html), [["9:25 竞价", "is-done"], ["10:00", "is-done"], ["11:30", "is-next"], ["14:30", ""], ["15:05 收盘", ""]]);
  assert.match(part(html, /<section class="mode-hero"[\s\S]*?<\/section>/), /<div class="mode-times"><span>今天到点看<\/span><ol class="mode-steps">/, "the key times in the big card");
  assert.match(html, /<header><h2>盘中盯这几条<\/h2><span class="wb-cap">10:00 的数，看像修复<\/span><\/header>/);
  assert.match(html, /<details class="mode-how" data-fold="how"><summary>到点怎么判<\/summary><p class="wb-cap">到点时按这几条判/);
  assert.match(html, /href="#review"/);
  assert.doesNotMatch(html, /data-plan="day"|data-review=|看了 \d+ 次|观察到的市场|周期理解/);
  assert.ok(html.indexOf("盘中盯这几条") < html.indexOf("这个模式下做什么"), "the plan's own parts stay, under the guidance");
});

test("after the close it guides the next trading day; before 10:00 it reads the close the day opened from", async () => {
  const closed = await service({ at: POST }).view();
  const after = text(modePageHtml(closed, { day: dayOf({ board: { ...DAY_BOARD, snapshot: watched("修复", lookAt("15:05")) } }) }));
  assert.match(after, /下一个交易日 12-08 盘前/);
  assert.match(after, /开盘以后盯这几条/);
  assert.match(after, /下一个交易日到点看 9:25 竞价 10:00 11:30 14:30 15:05 收盘/);
  const early = await service({ at: PRE }).view();
  const before = text(modePageHtml(early, { day: dayOf({ previous: { ...PREVIOUS, snapshot: watched("退潮", lookAt("15:05", "2026-12-04"), "2026-12-04") } }) }));
  assert.match(before, /今天 12-07 盘前/);
  assert.match(before, /12-04 15:05 的数/);
  assert.match(before, /今天到点看 9:25 竞价 10:00 11:30 14:30 15:05 收盘/);
  assert.match(before, /板高降到 4 板以下才算退潮结束/);
  assert.match(text(modePageHtml(early, { day: dayOf() })), /还没有看盘记录，9:25 以后才有可盯的数/);
});

test("without a ledger after the close the big name is the close's judgment, said as tomorrow's start", async () => {
  const made = service();
  await marketTo(made, "修复", "15:05", "15:05");
  made.setTime(POST);
  const words = text(modePageHtml(await made.view(), { day: dayOf() }));
  assert.match(words, /15:05 判定是修复：亏钱效应，高标回落。下一个交易日开盘按它看/);
});

test("without a ledger the guidance writes out each playbook the mode allows, from its definition, or says none are", async () => {
  // The repo's own definitions, as the server reads them.
  const real = readPlaybookDefs().playbooks;
  const byId = (id) => real.find((playbook) => playbook.id === id);
  const plain = { ...byId("R05-D-first-yin"), id: "PLAIN", title: "没有说明的打法", notes: "", book: null };
  const defs = { playbooks: [byId("S01-D-core-repair"), { ...byId("R06-D-old-dragon-platform"), modes: ["IGNITION"] }, plain], problem: null };
  const base = await service().view();
  const market = (mode, stage) => ({ mode, stage, because: "理由。", since: lookAt("10:00"), date: "2026-12-07", keyTime: "10:00", carried: false });
  const repairHtml = modePageHtml({ ...base, market: market("REPAIR", "修复"), defs }, { day: dayOf() });
  const repair = text(repairHtml);
  assert.match(repairHtml, /<details class="mode-rule" data-fold="rule:S01-D-core-repair"><summary><strong>核心分歧后的日线修复<\/strong><small>允许：修复、发酵<\/small><\/summary>/);
  const notes = part(repairHtml, /<details class="mode-rule-notes" data-fold="notes"><summary>定义怎么读<\/summary>[\s\S]*?<\/details>/);
  assert.match(notes, /信号日是收盘后算出信号的那天/);
  assert.match(notes, /开盘涨停买不进就不买/);
  assert.match(repairHtml, /<\/details><p class="wb-cap">这是打法定义，不是买卖建议/, "the caveat stays in view, after the folds");
  assert.match(repair, /修复时允许的打法（2 个） 不是买卖建议/);
  assert.match(repair, /信号日是收盘后算出信号的那天，买在它的下一个交易日：指导哪天，信号日就是那天的前一个交易日。/);
  assert.match(repair, /信号只从沪深主板、不是 ST 的股票里出；条件里的跌停、涨停家数也只数这些（刚上市 5 天内的不算）。/);
  assert.match(repair, /核心分歧后的日线修复 允许：修复、发酵/);
  assert.match(repair, /看什么 信号日之前 10 个交易日里，最高连板 3 板及以上 信号日前一天跌 5% 及以上，或者前一天炸板 信号日涨 2% 及以上/);
  assert.match(repair, /怎么买 开盘买；开盘价加上滑点后高于信号日收盘 \+5% 就不买。同一天信号多时，按信号日之前 10 个交易日里的最高连板从高到低排/);
  assert.match(repair, /怎么卖 最晚买入后第 2 个交易日开盘卖；哪天收盘跌到买入价 −5% 及以下（买入当天也算），下一个交易日开盘卖/);
  assert.match(repair, /和书里不一样的地方 定义自带：无题材成员数据/);
  assert.match(repair, /对照原书：书里这是主升期大分歧时的做法/);
  assert.match(repair, /开盘涨停买不进就不买；开盘跌停卖不掉，就顺延到下一个交易日。均线和离高点按复权收盘价算，含信号日/);
  assert.match(repair, /这是打法定义，不是买卖建议：定义还没检验过；账本建起来以后，新打法先观察、不给预算。/);
  assert.doesNotMatch(repair, /老龙回撤/);
  const plainPart = repair.slice(repair.indexOf("没有说明的打法"), repair.indexOf("开盘涨停买不进"));
  assert.match(plainPart, /怎么卖 买入后的下一个交易日开盘卖/);
  assert.doesNotMatch(plainPart, /和书里不一样的地方/, "a playbook with no note and no book note says none");
  const retreat = text(modePageHtml({ ...base, market: market("RETREAT", "退潮"), defs }, { day: dayOf() }));
  assert.match(retreat, /打法定义里没有一个打法允许在退潮做。/);
  assert.doesNotMatch(retreat, /信号日是收盘后/, "no playbook, nothing to explain");
  assert.doesNotMatch(retreat, /不新开仓/);
  assert.match(text(modePageHtml({ ...base, market: market("UNKNOWN", "分歧"), defs }, { day: dayOf() })), /没有一个打法允许在分歧（用「未知」那一行）做/);
  assert.doesNotMatch(text(modePageHtml({ ...base, market: null, defs }, { day: dayOf() })), /打法定义里/);
});

test("the playbooks' words from the definitions are escaped, and a partly read file still lists what it read", async () => {
  const s01 = readPlaybookDefs().playbooks[0];
  const base = await service().view();
  const market = { mode: "REPAIR", stage: "修复", because: "理由。", since: lookAt("10:00"), date: "2026-12-07", keyTime: "10:00", carried: false };
  const odd = { ...s01, title: "<b>坏</b>", notes: "a<i>b", book: "c&d" };
  const html = modePageHtml({ ...base, market, defs: { playbooks: [odd], problem: null } }, { day: dayOf() });
  assert.match(html, /&lt;b&gt;坏&lt;\/b&gt;/);
  assert.match(html, /定义自带：a&lt;i&gt;b/);
  assert.match(html, /对照原书：c&amp;d/);
  assert.doesNotMatch(html, /<b>坏<\/b>|<i>/);
  const problem = "有 1 条打法定义读不出来，下面只列读得出来的。";
  const partly = text(modePageHtml({ ...base, market, defs: { playbooks: [s01], problem } }, { day: dayOf() }));
  assert.match(partly, /读得出来的定义里，修复时允许的打法（1 个）/);
  assert.match(partly, /看什么 信号日之前 10 个交易日里/);
  assert.match(partly, new RegExp(problem));
});

test("between 15:00 and the close look the next day's start is not settled yet", async () => {
  const base = await service({ at: POST }).view();
  const market = { mode: "REPAIR", stage: "修复", because: "赚钱效应，高标回落。", since: lookAt("14:30"), date: "2026-12-07", keyTime: "14:30", carried: false };
  const waiting = text(modePageHtml({ ...base, market }, { day: dayOf({ close: "waiting" }) }));
  assert.match(waiting, /14:30 判定是修复：赚钱效应，高标回落。收盘那次 15:05 看完，才定下一个交易日从哪个模式开始。/);
  assert.match(waiting, /今天到点看 9:25 竞价 10:00 11:30 14:30 15:05 收盘/);
  assert.deepEqual(steps(modePageHtml({ ...base, market }, { day: dayOf({ close: "waiting" }) })).map(([, state]) => state), ["is-done", "is-done", "is-done", "is-done", "is-next"]);
  assert.doesNotMatch(waiting, /下一个交易日开盘按它看/);
  const done = text(modePageHtml({ ...base, market: { ...market, since: lookAt("15:05"), keyTime: "15:00" } }, { day: dayOf({ close: "done" }) }));
  assert.match(done, /15:00 收盘 判定是修复：赚钱效应，高标回落。下一个交易日开盘按它看。/);
  assert.match(done, /下一个交易日到点看 9:25 竞价/);
  assert.deepEqual(steps(modePageHtml({ ...base, market: { ...market, since: lookAt("15:05"), keyTime: "15:00" } }, { day: dayOf({ close: "done" }) })).map(([, state]) => state), ["", "", "", "", ""], "tomorrow: none passed, none next");
});

test("without a calendar the tab says so instead of naming a day or the key times", async () => {
  const base = await service().view();
  const words = text(modePageHtml({ ...base, phase: "unknown", next: null }, { day: dayOf() }));
  assert.match(words, /交易日历缺失，不知道该指导哪一天/);
  assert.match(words, /交易日历缺失，工作台不会到点看盘。/);
  assert.doesNotMatch(words, /下一个交易日/);
});

test("the guidance says it is not advice, says when the looks could not be read, and shows the 9:25 auction before 10:00", async () => {
  const { view } = await drill();
  const auction = { id: "a", kind: "auction", date: "2026-12-07", at: lookAt("09:25"),
    auction: { indices: [], yesterday: { date: "2026-12-04", count: 51, quoted: 51, avg: 2.1, up: 30, down: 12, flat: 9, sealed: 5, settled: true } } };
  const early = text(modePageHtml(view, { day: dayOf({ auction, previous: { ...PREVIOUS, snapshot: watched("退潮", lookAt("15:05", "2026-12-04"), "2026-12-04") } }) }));
  assert.match(early, /9:25 竞价：昨天涨停 51 只，平均高开 \+2\.1%，一字 5 只，高开 30 只，低开 12 只/);
  assert.match(early, /只描述市场和你的打法定义，不是买卖建议。/);
  const later = text(modePageHtml(view, { day: dayOf({ auction, board: { ...DAY_BOARD, snapshot: watched("修复", lookAt("10:00")) } }) }));
  assert.doesNotMatch(later, /9:25 竞价：/, "once the market has been looked at, the auction is the 复盘 tab's");
  assert.match(text(modePageHtml(view, { day: DAY, looksFailed: true })), /看盘记录这次没读到，下面是上一次读到的。/);
});

// 回踩 (design 2026-12-09): the book's 主升期, on the 发酵 row.
test("回踩: the big name, the book's place under it, the 发酵 row lit with a note, and the playbooks' heading", async () => {
  const made = service();
  const html = modePageHtml(await marketTo(made, "回踩", "10:00", "10:00"), { day: dayOf() });
  assert.match(html, /<h1 class="mode-name">回踩<\/h1>/);
  assert.match(text(html), /书里：主升期里，最高板断了、没有亏钱效应，是情绪正常换挡 \[P0429\]。/);
  assert.match(html, /aria-current="true"><b>发酵<\/b><small>回踩时用这一行<\/small>/);
  const base = await service().view();
  const defs = { playbooks: readPlaybookDefs().playbooks, problem: null };
  const market = { mode: "EXPANSION", stage: "回踩", because: "理由。", since: lookAt("10:00"), date: "2026-12-07", keyTime: "10:00", carried: false };
  assert.match(text(modePageHtml({ ...base, market, defs }, { day: dayOf() })), /回踩（用「发酵」那一行）时允许的打法（4 个）/);
});

test("with a plan the market's 回踩 says the 发酵 row; an old 修复 judgment still reads as 修复 with its own place", async () => {
  const { made } = await drill();
  const switched = modePageHtml(await marketTo(made, "回踩", "11:20", "11:23"), {});
  assert.match(switched, /11:23 市场判定切到回踩：亏钱效应，高标回落。预算用引擎「发酵」那一行。/);
  assert.match(switched, /<b>发酵<\/b><small>回踩时用这一行/);
  const old = modePageHtml(await marketTo(service(), "修复", "10:00", "10:00"), { day: dayOf() });
  assert.match(old, /<h1 class="mode-name">修复<\/h1>/);
  assert.match(text(old), /书里：退潮之后的修复 \[P0165\]，也可能只是退潮中间的反弹 \[P0373\]。/);
  assert.match(old, /aria-current="true"><b>修复<\/b>/);
});

test("what to watch says the judged name, falls back to the reading, and says 震荡期 cannot be told", async () => {
  const { view } = await drill();
  const judgedBoard = { ...DAY_BOARD, snapshot: watched("修复", lookAt("10:00")), judged: { stage: "回踩", mode: "EXPANSION", because: "x。" } };
  const words = text(modePageHtml(view, { day: dayOf({ board: judgedBoard }) }));
  assert.match(words, /10:00 的数，看像回踩/);
  assert.match(words, /书里的震荡期 \[P0280\] 这里分不出来/);
  assert.match(text(modePageHtml(view, { day: dayOf({ board: { ...DAY_BOARD, snapshot: watched("修复", lookAt("10:00")) } }) })), /10:00 的数，看像修复/);
});

test("the day it guides and 刷新 share the top line, above the big card", async () => {
  const { view } = await drill();
  const html = modePageHtml(view, { day: DAY });
  assert.match(html, /^<div class="mode-top"><p class="mode-for">今天 12-07 盘中<\/p><div class="mode-refresh"><button type="button" class="wb-btn" data-plan="refresh">刷新<\/button>/);
  assert.ok(html.indexOf('class="mode-top"') < html.indexOf('class="mode-hero"'));
  assert.equal(html.match(/data-plan="refresh"/g).length, 1, "刷新 once");
  assert.match(modePageHtml(await service().view(), {}), /^<div class="mode-top"><p class="mode-for">今天 12-07 盘中<\/p><\/div><section class="mode-hero"/, "no looks read yet, no 刷新");
});

test("before the session no key time has passed and 9:25 is next; at 10:00 sharp the 10:00 look counts as passed", async () => {
  const early = await service({ at: PRE }).view();
  assert.deepEqual(steps(modePageHtml(early, { day: dayOf() })), [["9:25 竞价", "is-next"], ["10:00", ""], ["11:30", ""], ["14:30", ""], ["15:05 收盘", ""]]);
  const sharp = await service({ at: lookAt("10:00") }).view();
  assert.deepEqual(steps(modePageHtml(sharp, { day: dayOf() })).map(([, state]) => state), ["is-done", "is-done", "is-next", "", ""]);
  assert.match(modePageHtml(sharp, { day: dayOf() }), /<li class="is-next" aria-current="step">11:30<\/li>/);
});

test("a fold opened on the mode tab stays open through redraws, until it is closed", async (t) => {
  const base = await service().view();
  const view = { ...base, market: { mode: "REPAIR", stage: "修复", because: "理由。", since: lookAt("10:00"), date: "2026-12-07", keyTime: "10:00", carried: false },
    defs: { playbooks: readPlaybookDefs().playbooks, problem: null } };
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/mode/days" ? { days: ["2026-12-07"] } : url.startsWith("/api/mode/looks/") ? DAY : { signals: [] }));
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
  assert.match(f.ui.render(), /data-fold="rule:S01-D-core-repair"><summary>/, "closed at first");
  f.toggle("rule:S01-D-core-repair", true);
  f.toggle("how", true);
  await f.runTimers();
  const again = f.ui.render();
  assert.match(again, /data-fold="rule:S01-D-core-repair" open><summary>/);
  assert.match(again, /data-fold="how" open><summary>/);
  f.toggle("how", false);
  f.toggle("build", true, false); // not the mode page's
  assert.match(f.ui.render(), /data-fold="how"><summary>/);
  assert.match(f.ui.render(), /data-fold="build"><summary>/);
});


test("shownStage: the big name, or null when there is none to give", async () => {
  const none = await service().view();
  assert.equal(shownStage(null), null);
  assert.equal(shownStage(none), null, "unplanned without a market");
  const unplanned = { ...none, plan: null, market: { mode: "REPAIR", stage: "回踩", because: "理由。", since: PREVIOUS.at, date: "2026-12-07", keyTime: "10:00", carried: false } };
  assert.equal(shownStage(unplanned), "回踩");
  const noStage = { ...unplanned, market: { ...unplanned.market, stage: null, mode: "RETREAT" } };
  assert.equal(shownStage(noStage), "退潮");
  const planned = await marketTo(service(), "退潮");
  assert.equal(shownStage(planned), "退潮");
  const { made } = await drill();
  const gone = (await made.correct(op({ action: "abandon" }))).view;
  assert.equal(shownStage(gone), "空仓", "a plan given up still gives the name the hero shows");
});

test("the book line links to the stage in 记忆, planned or not, only for the ten", async () => {
  const link = /href="#memory\/stage\/%E9%80%80%E6%BD%AE"[^>]*>记忆里的退潮</;
  assert.match(modePageHtml(await marketTo(service(), "退潮"), { day: dayOf() }), link);
  const none = await service().view();
  const unplanned = { ...none, plan: null, market: { mode: "RETREAT", stage: "退潮", because: "理由。", since: PREVIOUS.at, date: "2026-12-07", keyTime: "10:00", carried: false } };
  assert.match(modePageHtml(unplanned, { day: dayOf() }), link);
  assert.doesNotMatch(modePageHtml(none, { day: dayOf() }), /mode-memory/, "no name, no link");
});

test("createModeUI gives today's stage out", () => {
  const ui = createModeUI({ onChange() {}, toast() {}, getToken: () => "tok", timers: { setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {} } });
  assert.equal(typeof ui.stage, "function");
  assert.equal(ui.stage(), null);
});

// ---- 今天的操作 (GET /api/plan) ----

const PLAN_DAY = "2026-12-21"; // a Monday, the plan fixtures' target day
// The design's §7.3 example as the server's planView builds it: 凯撒旅业 打板, 中青旅 竞价排板,
// 众信旅游 低吸 (paused), 首开股份 held, 地产 not done.
function examplePlan() {
  return cleanPlan({
    buys: [
      cleanBuy({ modes: ["修复", "发酵"], params: { windowEnd: "10:30" }, why: [{ text: "新线里身位最高", refs: ["L1-1"] }, { text: "修复第二天先做新线的龙头", refs: ["P0612"] }] }),
      cleanBuy({ id: "b2", symbol: "sh600138", name: "中青旅", method: "排板", fraction: 2, modes: ["修复", "发酵"], params: { until: "14:50" }, identity: "补涨", line: "L1",
        require: [{ kind: "auctionAmount", symbol: "sh600138", minWan: 5000 }], voidIf: [{ kind: "openChange", symbol: "sh600138", max: 5 }],
        why: [{ text: "隔夜有新消息", refs: ["N1"] }] }),
      cleanBuy({ id: "b3", symbol: "sz002707", name: "众信旅游", method: "低吸", fraction: 1, modes: ["发酵"], params: { prevPct: -3, windowStart: "13:00", windowEnd: "14:30" },
        identity: "跟风", ownerDiffers: "所有者看成龙头，但昨天没封住" }),
    ],
    holds: [{ symbol: "sh600376", name: "首开股份", exits: [{ kind: "auction", when: [{ kind: "openChange", max: -3 }] }, { kind: "at", time: "09:35", onlyUnsealed: true }] }],
    skips: [{ target: "L2", why: "还在震荡，等总龙表态" }],
  });
}
function opsView(fields = {}) {
  const plan = examplePlan();
  const entries = [
    ...plan.buys.map((buy) => ({ entryId: `v2-${buy.id}`, kind: "buy", symbol: buy.symbol })),
    { entryId: "v2-h1", kind: "hold", symbol: "sh600376" }, { entryId: "v2-s1", kind: "skip", symbol: null },
  ].map((entry) => ({ state: "waiting", why: null, orderIds: [], ...entry }));
  entries[0] = { ...entries[0], state: "placed", orderIds: ["o1"] };
  entries[1] = { ...entries[1], state: "placed", orderIds: ["o2"] };
  entries[2] = { ...entries[2], state: "paused", why: "这条暂停（现在是修复，这条只在发酵做）" };
  const order = (o) => ({ at: `${PLAN_DAY}T09:47:12+08:00`, side: "buy", qty: 4_500, priceCents: 675, by: "plan", why: null, aheadShares: null, auctionAheadShares: null,
    releaseAt: null, cancelRequested: false, fills: [], ...o });
  return planView({
    today: PLAN_DAY, clock: "10:42:00", phase: "continuous", date: PLAN_DAY,
    plans: foldPlans([versionRecord(plan), versionRecord(plan, { version: 2, at: "2026-12-21T08:56:00+08:00", round: "pre" })]).get(PLAN_DAY),
    state: { version: 2, entries, reviews: [], reviewed: false },
    paper: { simulated: true, today: PLAN_DAY, stopped: false, positions: [{ symbol: "sh600376", name: "首开股份", qty: 1_000, board: "封着", rules: [] }], orders: [
      order({ id: "o1", symbol: "sz000796", name: "凯撒旅业", origin: "buy.p-20261221.v2-b1", how: "打板", status: "已成交", fills: [{ at: `${PLAN_DAY}T09:51:03+08:00`, priceCents: 675, qty: 4_500 }] }),
      order({ id: "o2", symbol: "sh600138", name: "中青旅", origin: "buy.p-20261221.v2-b2", how: "排板", status: "排队中", aheadShares: 28_000_000 }),
    ] },
    rounds: { date: PLAN_DAY, note: null, running: [], none: null }, model: { enabled: true, date: PLAN_DAY, runs: 2, max: 7 },
    trial: "2026-12-18", lineNames: { L1: "旅游", L2: "地产" }, owners: { b2: "补涨", b3: "龙头" },
    ...fields,
  });
}
const rowsOf = (html) => [...html.matchAll(/<div class="ops-row[^"]*" role="listitem">([\s\S]*?)(?=<div class="ops-row|<\/div><\/section>)/g)].map((m) => text(m[1]));

test("the block shows today's operations with each status", () => {
  const html = planBlockHtml(opsView());
  const words = text(html);
  assert.match(words, /^今天的操作 模拟账户 · 预案 20:42 定，08:56 改过 试运行 第 2 天 整份作废 停手 做。 修复期只做最强的一只。/);
  assert.match(html, /<p class="ops-stance"><b>做。<\/b>修复期只做最强的一只。<\/p>/);
  assert.deepEqual(rowsOf(html), [
    "买 凯撒旅业 打板 3 成 10:30 前首封才买 已成交 09:51 4,500 股 @6.75", // bought, nothing left to void
    "买 中青旅 竞价排板 2 成 09:15 挂涨停价排队；09:19:45 竞价不在涨停就撤；开盘一字没排到的，在板上排到 14:50 开盘一字没排到，还在板上排，前面 28 万手 作废",
    "买 众信旅游 低吸 1 成 13:00–14:30 挂昨收 −3% 等回落 暂停 （现在是修复，这条只在发酵做） 作废",
    "持 首开股份 竞价卖：竞价涨幅不到 −3%；09:35 没封板就卖 拿着 1,000 股（封着）",
    "不做 地产这条线 还在震荡，等总龙表态 — 作废",
  ]);
  // The status's first word in bold, the parts a wide space apart.
  assert.match(html, /<div class="ops-status"><b>已成交<\/b>　09:51　4,500 股 @6\.75<\/div>/);
  assert.match(html, /<div class="ops-status"><b>暂停<\/b>（现在是修复，这条只在发酵做）<\/div>/);
  assert.match(html, /<span class="ops-tag is-buy">买<\/span>/);
  assert.match(html, /<span class="ops-tag is-hold">持<\/span>/);
  // A row is opened by its head; a skip has nothing more to show.
  assert.match(html, /<button type="button" class="ops-open" data-op="open" data-entry="v2-b1" aria-expanded="false"><b>凯撒旅业<\/b>　打板 3 成<\/button>/);
  assert.match(html, /<span class="ops-head"><b>地产这条线<\/b><\/span>/);
  assert.doesNotMatch(html, /data-plan=/, "the block's controls are its own, apart from the page's data-plan (preflight S19)");
  // Everything the server says is text.
  const hostile = opsView();
  hostile.made = "<img src=x>";
  hostile.stance.why = "<script>x</script>";
  hostile.rows[0].head = "<b>坏</b>  打板  3 成";
  hostile.rows[0].status = "已成交 <i>x</i>";
  hostile.rows[0].entryId = '"><svg>';
  const bad = planBlockHtml(hostile, { open: '"><svg>' });
  assert.doesNotMatch(bad, /<img|<script|<b>坏|<i>x|"><svg/);
  assert.match(bad, /&lt;script&gt;/);
});

test("after the close it says 下一个交易日的操作", () => {
  const view = opsView({ today: "2026-12-18", clock: "20:50:00", phase: "after", date: undefined });
  assert.equal(view.forDay, "下一个交易日");
  const words = text(planBlockHtml(view));
  assert.match(words, /^下一个交易日的操作 模拟账户 · 预案 20:42 定/);
  assert.doesNotMatch(words, /今天的操作/);
});

test("no plan: 今天没有预案 and why", () => {
  const none = planView({ today: PLAN_DAY, clock: "09:10:00", phase: "pre", rounds: { date: PLAN_DAY, note: null, running: [], none: "今天没有预案：模型这一轮没成（超时）" }, model: null, trial: null });
  const html = planBlockHtml(none);
  assert.match(text(html), /^今天的操作 模拟账户 试运行 今天没有预案：模型这一轮没成（超时）/, "no account read: neither 停手 nor 恢复");
  assert.doesNotMatch(html, /整份作废|ops-row/, "nothing to void without a plan");
  const after = planView({ today: "2026-12-18", clock: "21:40:00", phase: "after", rounds: { date: "2026-12-18", note: null, running: [], none: null }, model: null, trial: null });
  assert.match(text(planBlockHtml(after)), /^下一个交易日的操作 .*下一个交易日还没有预案/);
  // Before the first answer, and when the reads fail.
  assert.match(text(planBlockHtml(null)), /^正在读取今天的操作。/);
  assert.match(text(planBlockHtml(null, { failed: true })), /^今天的操作暂时读不出来，稍后再试。/);
  assert.match(text(planBlockHtml(opsView(), { failed: true })), /今天的操作这次没读到，下面是上一次读到的。/);
});

test("试运行 is said for the first three days", () => {
  assert.match(planBlockHtml(opsView({ trial: PLAN_DAY })), /<span class="ops-trial"[^>]*>试运行 第 1 天<\/span>/);
  assert.match(planBlockHtml(opsView({ trial: "2026-12-17" })), />试运行 第 3 天</); // Thu, Fri, Mon
  assert.match(planBlockHtml(planView({ today: PLAN_DAY, clock: "08:00:00", phase: "pre", trial: null })), />试运行</, "before the first plan: no day yet");
  assert.doesNotMatch(planBlockHtml(opsView({ trial: "2026-12-16" })), /试运行/); // Wed, Thu, Fri were the three
});

test("opening a row shows modes, conditions, exits, reasons and the identity note", () => {
  const closed = planBlockHtml(opsView());
  assert.doesNotMatch(closed, /ops-detail/, "every row starts closed");
  const b2 = planBlockHtml(opsView(), { open: "v2-b2" });
  assert.match(b2, /<div class="ops-row is-open" role="listitem">/);
  assert.match(b2, /data-entry="v2-b2" aria-expanded="true"/);
  const detail = text(part(b2, /<dl class="ops-detail">[\s\S]*?<\/dl>/));
  assert.equal(detail, "只在这些模式做 修复、发酵 还要满足 中青旅 竞价金额不少于 5,000 万 作废条件 中青旅 竞价涨幅不到 +5% " +
    "买到以后怎么卖 收盘没板明天卖；跌到成本 −5% 就卖；最多拿 3 天 为什么 隔夜有新消息 N1 身份 中青旅在\"旅游\"里看成 补涨 ，和你定的一样");
  assert.match(b2, /隔夜有新消息<span class="ops-ref">N1<\/span>/);
  // The owner's identity differs: the sentence that says why.
  const b3 = text(part(planBlockHtml(opsView(), { open: "v2-b3" }), /<dl class="ops-detail">[\s\S]*?<\/dl>/));
  assert.match(b3, /身份 众信旅游在"旅游"里看成 跟风 ；和你定的不一样：所有者看成龙头，但昨天没封住$/);
  // The owner set none: nothing is said about it.
  const b1 = text(part(planBlockHtml(opsView(), { open: "v2-b1" }), /<dl class="ops-detail">[\s\S]*?<\/dl>/));
  assert.match(b1, /身份 凯撒旅业在"旅游"里看成 总龙$/);
  // A hold says how it is sold; a skip cannot be opened.
  const h1 = text(part(planBlockHtml(opsView(), { open: "v2-h1" }), /<dl class="ops-detail">[\s\S]*?<\/dl>/));
  assert.equal(h1, "怎么卖 竞价卖：竞价涨幅不到 −3%；09:35 没封板就卖 为什么 拿着看它自己走。");
  assert.doesNotMatch(planBlockHtml(opsView(), { open: "v2-s1" }), /ops-detail/);
});

// The module with the block on screen: /api/plan answers `plan()`, a write answers `write(url, body)`.
function opsFixture(t, { plan = () => opsView(), write = () => ({ status: 201, body: { record: {}, duplicate: false } }), phase = "mid" } = {}) {
  const f = fixture(t, async (url, o) => {
    if (o?.method === "POST") return write(url, JSON.parse(o.body));
    if (url === "/api/plan") return plan();
    if (url === "/api/mode") return { phase, date: PLAN_DAY, plan: null, market: null, servedAt: lookAt("10:42") };
    if (url.startsWith("/api/mode/looks/")) return dayOf();
    return { signals: [] };
  });
  // A click on one of the block's controls (data-op), or on nothing of the block's.
  const op = (dataset, detail = 1) => f.fire("click", { target: { closest: (selector) => (selector === "[data-op]" ? { dataset, disabled: false } : null) }, detail });
  const posts = () => f.calls.filter((call) => call.method === "POST").map((call) => [call.url, call.body, call.token]);
  return { ...f, op, posts };
}
async function onScreen(f) {
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
}

test("void asks twice and goes out with the token and one opId; a hold has no void", async (t) => {
  let answer = { status: 201, body: { record: {}, duplicate: false } };
  const f = opsFixture(t, { write: () => answer });
  await onScreen(f);
  const page = f.ui.render();
  assert.doesNotMatch(part(page, /<div class="ops-row[^"]*" role="listitem"><span class="ops-tag is-hold">[\s\S]*?<\/div><\/div>/), /作废/, "a hold has no 作废");
  await f.op({ op: "void", entry: "v2-b2" });
  assert.deepEqual(f.posts(), [], "the first click only asks");
  assert.match(f.ui.render(), /class="pa-act ops-void is-armed" data-op="void" data-entry="v2-b2">确定作废？再点一次</);
  await f.op({ op: "void", entry: "v2-b2" }, 2);
  assert.deepEqual(f.posts(), [], "a double-click's second click is not the confirmation");
  await f.op({ op: "void", entry: "v2-b2" });
  assert.deepEqual(f.posts(), [["/api/plan/entries/void", { opId: "op-1", date: PLAN_DAY, entryId: "v2-b2" }, "tok"]]);
  assert.deepEqual(f.toasts, ["作废了这一条。"]);
  assert.equal(f.calls.at(-1).url, "/api/plan", "the block is read again");
  // A click elsewhere puts a waiting 作废 back.
  await f.op({ op: "void", entry: "v2-b3" });
  await f.fire("click", { target: { closest: () => null }, detail: 1 });
  assert.doesNotMatch(f.ui.render(), /确定作废/);
  // 整份作废 asks twice too.
  await f.op({ op: "void-all" });
  assert.match(f.ui.render(), /data-op="void-all">确定整份作废？再点一次</);
  await f.op({ op: "void-all" });
  assert.deepEqual(f.posts().at(-1), ["/api/plan/void", { opId: "op-2", date: PLAN_DAY }, "tok"]);
  // No answer: the same opId goes again on the retry; the server's "already done" is said so.
  answer = Promise.reject(new Error("offline"));
  answer.catch(() => {});
  await f.op({ op: "void", entry: "v2-s1" });
  await f.op({ op: "void", entry: "v2-s1" });
  assert.equal(f.toasts.at(-1), "没收到回音（网络不通或服务太慢）。看看办没办成，没办成就再点一次。");
  answer = { status: 201, body: { record: {}, duplicate: true } };
  await f.op({ op: "void", entry: "v2-s1" });
  await f.op({ op: "void", entry: "v2-s1" });
  assert.deepEqual(f.posts().slice(-2).map(([, body]) => body.opId), ["op-3", "op-3"], "one operation, sent again under its opId");
  assert.equal(f.toasts.at(-1), "这一下之前已经办过了。");
  // A later good read forgets an unanswered opId: a click after that is a new decision.
  answer = Promise.reject(new Error("offline"));
  answer.catch(() => {});
  await f.op({ op: "void", entry: "v2-s1" });
  await f.op({ op: "void", entry: "v2-s1" });
  await f.runTimers();
  answer = { status: 201, body: { record: {}, duplicate: false } };
  await f.op({ op: "void", entry: "v2-s1" });
  await f.op({ op: "void", entry: "v2-s1" });
  assert.deepEqual(f.posts().slice(-2).map(([, body]) => body.opId), ["op-4", "op-5"]);
  // A refusal is said aloud; a hold's entry is never sent.
  answer = { status: 422, body: { error: { code: "PLAN_REFUSED", message: "持的卖法不能作废：要卖就点'卖掉'" } } };
  await f.op({ op: "void", entry: "v2-b3" });
  await f.op({ op: "void", entry: "v2-b3" });
  assert.equal(f.toasts.at(-1), "持的卖法不能作废：要卖就点'卖掉'");
  // A hold's entry and a buy bought with nothing left are never sent.
  const before = f.posts().length;
  for (const entry of ["v2-h1", "v2-b1"]) {
    await f.op({ op: "void", entry });
    await f.op({ op: "void", entry });
  }
  assert.equal(f.posts().length, before);
});

test("停手 goes to /api/paper/stop", async (t) => {
  let answer = { status: 201, body: { record: {}, duplicate: false } };
  const f = opsFixture(t, { write: () => answer });
  await onScreen(f);
  assert.match(f.ui.render(), /<button type="button" class="pa-act" data-op="stop">停手<\/button>/);
  await f.op({ op: "stop" }, 2);
  assert.deepEqual(f.posts(), [], "a double-click's second click is not a second operation");
  await f.op({ op: "stop" }, 0); // Enter or Space on the button
  assert.deepEqual(f.posts(), [["/api/paper/stop", { opId: "op-1" }, "tok"]]);
  assert.deepEqual(f.toasts, ["停手了：不开新仓，手里的照卖法走。"]);
  answer = { status: 201, body: { record: {}, duplicate: true } };
  await f.op({ op: "stop" });
  assert.equal(f.toasts.at(-1), "这一下之前已经办过了。");
  // While a write is out, everything on the block waits for it.
  let release;
  answer = new Promise((resolve) => { release = () => resolve({ status: 201, body: { duplicate: false } }); });
  const out = f.op({ op: "stop" });
  await settle();
  assert.match(f.ui.render(), /data-op="stop" disabled>停手/);
  await f.op({ op: "stop" });
  assert.equal(f.posts().length, 3);
  release();
  await out;
});

test("while stopped the block offers 恢复, which goes to /api/paper/resume", async (t) => {
  const stopped = () => { const view = opsView(); view.stopped = true; return view; };
  assert.match(planBlockHtml(stopped()), /<button type="button" class="pa-act" data-op="resume">恢复<\/button>/);
  assert.doesNotMatch(planBlockHtml(stopped()), /停手/);
  const f = opsFixture(t, { plan: stopped });
  await onScreen(f);
  await f.op({ op: "resume" });
  assert.deepEqual(f.posts(), [["/api/paper/resume", { opId: "op-1" }, "tok"]]);
  assert.deepEqual(f.toasts, ["恢复了。"]);
});

test("a read of the block replaces the one still out, and leaving the tab aborts it", async (t) => {
  const signals = [];
  let hold = true;
  const f = opsFixture(t, {});
  // Re-route /api/plan: a read that waits until it is aborted, while `hold`.
  const original = globalThis.fetch;
  globalThis.fetch = (url, o) => {
    if (url !== "/api/plan" || !hold) return original(url, o);
    signals.push(o.signal);
    return new Promise((resolve, reject) => o.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  };
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
  await f.fire("visibilitychange", {}); // shown again while the first read is out
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true, "the first read is aborted");
  assert.equal(signals[1].aborted, false);
  f.ui.setActive(false);
  assert.equal(signals[1].aborted, true, "leaving the tab aborts the read still out");
  hold = false;
});

test("opening a row on the page: one at a time, closed again by its head", async (t) => {
  const f = opsFixture(t);
  await onScreen(f);
  await f.op({ op: "open", entry: "v2-b1" });
  assert.match(f.ui.render(), /data-entry="v2-b1" aria-expanded="true"/);
  await f.op({ op: "open", entry: "v2-b2" });
  assert.match(f.ui.render(), /data-entry="v2-b1" aria-expanded="false"/);
  assert.match(f.ui.render(), /data-entry="v2-b2" aria-expanded="true"/);
  await f.op({ op: "open", entry: "v2-b2" });
  assert.doesNotMatch(f.ui.render(), /ops-detail/);
});

test("the block reads /api/plan every 5 s in the session, 20 s otherwise, and stops when hidden or left", async (t) => {
  const f = opsFixture(t);
  f.ui.start();
  await settle();
  assert.ok(!f.calls.some((call) => call.url === "/api/plan"), "not read while the tab is not on screen");
  f.ui.setActive(true);
  await settle();
  assert.equal(f.calls.filter((call) => call.url === "/api/plan").length, 1);
  assert.match(text(f.ui.render()), /今天的操作 模拟账户 · 预案 20:42 定/);
  assert.equal([...f.pending.values()].filter((timer) => timer.ms === 5000).length, 1, "in the session: again in 5 s");
  globalThis.document.hidden = true;
  await f.fire("visibilitychange", {});
  await f.runTimers();
  assert.equal(f.calls.filter((call) => call.url === "/api/plan").length, 1, "hidden: not read");
  globalThis.document.hidden = false;
  await f.fire("visibilitychange", {});
  assert.equal(f.calls.filter((call) => call.url === "/api/plan").length, 2, "shown again: read at once");
  f.ui.setActive(false);
  await f.runTimers();
  assert.equal(f.calls.filter((call) => call.url === "/api/plan").length, 2, "another tab: not read");

  const idle = opsFixture(t, { phase: "post" });
  idle.ui.start();
  await settle();
  const before = [...idle.pending.values()].filter((timer) => timer.ms === 20000).length;
  idle.ui.setActive(true);
  await settle();
  // The mode's and the looks' 20 s were there or come with the tab; the plan's is one more.
  assert.deepEqual([...idle.pending.values()].filter((timer) => timer.ms === 5000), [], "outside the session: not every 5 s");
  assert.equal([...idle.pending.values()].filter((timer) => timer.ms === 20000).length, before + 2, "the looks' 20 s and the plan's 20 s");
  idle.ui.setActive(false);
  assert.equal([...idle.pending.values()].filter((timer) => timer.ms === 20000).length, before, "leaving the tab drops both");
});

test("the note line is always under the block", async () => {
  const note = /<\/section><p class="wb-cap ops-note">这是系统给自己的模拟账户定的操作，成交是模拟的。/;
  assert.match(planBlockHtml(opsView()), note);
  assert.match(planBlockHtml(opsView()), /成交是模拟的。点一条看详细；&quot;作废&quot;要点两次。<\/p><\/div>$/);
  assert.match(planBlockHtml(planView({ today: PLAN_DAY, clock: "08:00:00", phase: "pre", trial: null })), note);
  assert.match(planBlockHtml(null), note);
  assert.match(planBlockHtml(null, { failed: true }), note);
});

test("the allowed playbooks and their 不是买卖建议 are still there, after the block", async () => {
  const defs = { playbooks: readPlaybookDefs().playbooks, problem: null };
  const base = await service().view();
  const market = { mode: "REPAIR", stage: "修复", because: "理由。", since: lookAt("10:00"), date: "2026-12-07", keyTime: "10:00", carried: false };
  const html = modePageHtml({ ...base, market, defs }, { day: dayOf(), ops: { view: opsView() } });
  const block = html.indexOf('<div class="mode-ops">'), hero = html.indexOf('<section class="mode-hero"');
  const allowed = html.indexOf("时允许的打法（");
  assert.ok(hero >= 0 && block > hero, "under the big card");
  assert.ok(allowed > block, "the allowed playbooks after the block");
  assert.match(html.slice(allowed), /不是买卖建议/);
  // With the plan of the evolution ledger: the playbooks of the mode come after it too.
  const { view } = await drill();
  const planned = modePageHtml(view, { day: dayOf(), ops: { view: opsView() } });
  assert.ok(planned.indexOf("这个模式下做什么") > planned.indexOf('<div class="mode-ops">'));
  assert.ok(planned.indexOf('<div class="mode-ops">') > planned.indexOf('<section class="mode-hero"'));
  // No block when none is given (the pure page as before).
  assert.doesNotMatch(modePageHtml(view, { day: dayOf() }), /mode-ops/);
});

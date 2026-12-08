import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedgerBuilder } from "../evolution-drill.mjs";
import { createModeService } from "../mode-service.mjs";
import { chipHtml, createModeUI, drillBannerHtml, holdingsNoteHtml, modePageHtml } from "../mode-page.js";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-mode-page-"));
const S01 = "S01-D-core-repair", R06 = "R06-D-old-dragon-platform";
const PRE = "2026-12-07T00:30:00Z", MID = "2026-12-07T02:42:00Z", POST = "2026-12-07T08:00:00Z";
const TABLE = { [S01]: { REPAIR: 0.22, EXPANSION: 0.25 }, [R06]: { IGNITION: 0.11, REPAIR: 0.15 } };
const op = (input) => ({ opId: randomUUID(), ...input });
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

// The views are the real service's, so the page is tested against what it will get.
function service({ at = MID, evolution = null } = {}) {
  let time = at;
  const made = createModeService({ store: createStore({ dir: join(fresh(), "data") }), evolution, now: () => new Date(time), market: { quotes: async () => ({ cache: { state: "unavailable" }, quotes: [] }) }, drillRoot: () => join(fresh(), "drill") });
  return Object.assign(made, { setTime: (next) => { time = next; } });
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
  assert.equal(chipHtml(await service().view(), {}), '<a class="wb-chip is-off" href="#mode">没有预案</a>');
  const { made, view } = await drill();
  assert.equal(chipHtml(view, {}), '<button type="button" class="wb-chip" data-plan="chip" aria-haspopup="dialog" aria-expanded="false"><b>修复</b><small>按预案</small></button>');
  const switched = (await made.correct(op({ action: "switch", to: "EXPANSION" }))).view;
  assert.match(chipHtml(switched, {}), /<b>发酵<\/b><small>已纠错<\/small>/);
  const gone = (await made.correct(op({ action: "abandon" }))).view;
  assert.match(chipHtml(gone, {}), /class="wb-chip is-gone"[^>]*><b>空仓<\/b><small>已纠错<\/small>/);
  const { evolution } = await ledger();
  assert.match(chipHtml(await service({ at: PRE, evolution }).view(), {}), /<b>修复<\/b><small>盘前预案<\/small>/);
});

test("the open chip offers the seven modes and the two other corrections, two steps from any tab", async () => {
  const { made, view } = await drill();
  const open = chipHtml(view, { open: true });
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /<div class="wb-pop" role="dialog" aria-label="切换模式">/);
  assert.deepEqual([...open.matchAll(/data-plan="pick" data-plan-mode="(\w+)"/g)].map((m) => m[1]), ["CHAOS", "IGNITION", "EXPANSION", "CLIMAX", "RETREAT", "REPAIR", "UNKNOWN"]);
  // The mode in force cannot be picked again; the others can.
  assert.match(open, /data-plan-mode="REPAIR" aria-pressed="true" disabled/);
  assert.match(open, /data-plan-mode="EXPANSION" aria-pressed="false">/);
  assert.match(open, /data-plan="abandon">放弃计划<\/button>/);
  assert.match(open, /data-plan="restore" disabled>回到盘前预案<\/button>/);
  const switched = (await made.correct(op({ action: "switch", to: "EXPANSION" }))).view;
  assert.match(chipHtml(switched, { open: true }), /data-plan="restore">回到盘前预案<\/button>/);
  // While one correction is on its way nothing else can be sent.
  assert.doesNotMatch(chipHtml(switched, { open: true, sending: true }), /data-plan="(pick|abandon|restore)"(?![^>]*disabled)[^>]*>/);
});

test("a control in the open chip is told apart from its twin on the page, so the shell can put focus back on the right one", async () => {
  const { view } = await drill();
  const datasets = (html) => [...html.matchAll(/<button[^>]*>/g)].map((m) => [...m[0].matchAll(/ (data-[\w-]+)="([^"]*)"/g)].map((a) => `${a[1]}=${a[2]}`).sort().join(" ")).filter(Boolean);
  const inChip = datasets(chipHtml(view, { open: true })), onPage = datasets(modePageHtml(view, {}));
  assert.equal(new Set([...inChip, ...onPage]).size, inChip.length + onPage.length, "no two buttons carry the same data attributes");
});

test("outside the session the open chip says why nothing can be corrected", async () => {
  const { evolution } = await ledger();
  const post = chipHtml(await service({ at: POST, evolution }).view(), { open: true });
  assert.match(post, /已经收盘，今天不能再纠错。/);
  assert.doesNotMatch(post, /data-plan="(pick|abandon|restore)"(?![^>]*disabled)[^>]*>/);
  const pre = chipHtml(await service({ at: PRE, evolution }).view(), { open: true });
  assert.match(pre, /9:15 开始才能纠错/);
  assert.match(pre, /<a href="#mode">去模式页预演<\/a>/);
});

test("the mode page on the plan: the big name, one sentence, the rail, the playbooks, the signals, the changes", async () => {
  const { view, quotes } = await drill();
  const html = modePageHtml(view, { quotes });
  assert.match(html, /<h1 class="mode-name">修复<\/h1>/);
  assert.match(html, /<p class="mode-say">按盘前预案在跑。修复模式下做三个打法，预算 49%。<\/p>/);
  assert.deepEqual([...html.matchAll(/class="mode-opt[^"]*" data-plan="pick" data-plan-mode="\w+"[^>]*><b>([^<]+)<\/b><small>([^<]+)<\/small>/g)].map((m) => [m[1], m[2]]),
    [["混沌", "空仓"], ["启动", "25%"], ["发酵", "53%"], ["高潮", "空仓"], ["退潮", "空仓"], ["修复", "49%"], ["未知", "空仓"]]);
  assert.match(html, /class="mode-opt is-current" data-plan="pick" data-plan-mode="REPAIR"/);
  assert.match(html, /点上面任意模式立即切换/);
  // Each playbook: its rules and its share, or why it is not done.
  assert.match(html, /<strong>核心分歧后的日线修复<\/strong><small>开盘买，不高于信号日收盘 \+5%；最多持有 2 天，止损 −5%<\/small>/);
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

test("after a switch the page is the new mode's, the plan's own mode stays marked, and the trail says what was done", async () => {
  const { made, quotes } = await drill();
  const switched = (await made.correct(op({ action: "switch", to: "EXPANSION" }))).view;
  const html = modePageHtml(switched, { quotes });
  assert.match(html, /<h1 class="mode-name">发酵<\/h1>/);
  assert.match(html, /10:42 你把模式切到了发酵。这个模式下做三个打法，预算 53%。/);
  assert.match(html, /class="mode-opt is-current" data-plan="pick" data-plan-mode="EXPANSION"/);
  assert.match(html, /class="mode-opt is-base" data-plan="pick" data-plan-mode="REPAIR"[^>]*><b>修复<\/b><small>盘前 49%<\/small>/);
  assert.match(html, /今天的纠错：10:42 修复改成发酵/);
  assert.match(text(html), /演练丁 人气股上影线次日反包 不高于 5\.47 5\.31 −0\.9% 价格合适，低于上限 2\.9%/);
  assert.match(text(html), /演练丙 老龙回撤到 20 日线的平台低吸 挂 21\.36 21\.52 −1\.3% 这个模式不做/);
});

test("a plan given up shows 空仓, no budgets, and every funded signal as given up; coming back says so", async () => {
  const { made, quotes } = await drill();
  await made.correct(op({ action: "switch", to: "EXPANSION" }));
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
  assert.match(html, /今天的纠错：10:42 修复改成发酵，10:50 放弃计划/);
  made.setTime("2026-12-07T05:10:00Z");
  const back = (await made.correct(op({ action: "restore" }))).view;
  const again = modePageHtml(back, { quotes });
  assert.match(again, /13:10 你回到了盘前预案。修复模式下做三个打法，预算 49%。/);
  assert.match(again, /今天的纠错：10:42 修复改成发酵，10:50 放弃计划，13:10 回到盘前预案/);
});

test("before the session a click is a rehearsal: the page shows that mode and says nothing is kept", async () => {
  const { evolution } = await ledger();
  const view = await service({ at: PRE, evolution }).view();
  const plain = modePageHtml(view, {});
  assert.match(plain, /今天的盘前预案是修复。修复模式下做两个打法，预算 37%。/);
  assert.match(plain, /9:15 开始才能纠错。现在点模式是预演，不留记录。/);
  assert.match(plain, /data-plan="pick" data-plan-mode="EXPANSION">/, "the rail can be clicked");
  assert.match(plain, /data-plan="abandon" disabled/);
  const rehearsed = modePageHtml(view, { preview: "EXPANSION" });
  assert.match(rehearsed, /<h1 class="mode-name">发酵<\/h1>/);
  assert.match(rehearsed, /预演：如果是发酵，做一个打法，预算 25%。不留记录。/);
  assert.match(rehearsed, /class="mode-opt is-current" data-plan="pick" data-plan-mode="EXPANSION"/);
  assert.match(rehearsed, /class="mode-opt is-base" data-plan="pick" data-plan-mode="REPAIR"/);
  assert.match(rehearsed, /data-plan="end-preview">结束预演<\/button>/);
  assert.match(modePageHtml(view, { preview: "RETREAT" }), /预演：如果是退潮，系统空仓。不留记录。/);
});

test("a rehearsal is only for a plan not yet in force: on a plan that can be corrected it is ignored", async () => {
  const { view } = await drill();
  const html = modePageHtml(view, { preview: "EXPANSION" });
  assert.match(html, /<h1 class="mode-name">修复<\/h1>/);
  assert.doesNotMatch(html, /预演|end-preview/);
});

test("after the close the rail is fixed, with the reason; a later day's plan is named by its date", async () => {
  const { evolution, builder } = await ledger({ signals: [{ playbookId: S01, code: "sh600010", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } }] });
  const made = service({ at: POST, evolution });
  const closed = modePageHtml(await made.view(), {});
  assert.match(closed, /已经收盘，今天不能再纠错。/);
  assert.doesNotMatch(closed, /data-plan="(pick|abandon|restore)"(?![^>]*disabled)[^>]*>/);
  assert.match(closed, /今天一直按盘前预案在跑。修复模式下做两个打法，预算 37%。/);
  assert.match(text(closed), /sh600010 核心分歧后的日线修复 不高于 12\.60 — — 还没有报价/);
  builder.day("2026-12-07", "2026-12-08", { state: "EXPANSION", table: TABLE });
  const next = modePageHtml(await made.view(), {});
  assert.match(next, /12-08 的盘前预案是发酵。发酵模式下做一个打法，预算 25%。/);
  assert.match(next, /<h2>12-08 的信号<\/h2><p class="wb-empty">这一天没有信号。<\/p>/);
  assert.match(next, /这是 12-08 的预案，到那天 9:15 之后才能纠错。/);
});

test("when every playbook is still in observation the page says so in words, not in a row of empty modes", async () => {
  const { evolution } = await ledger({ activate: [], table: {} });
  const html = modePageHtml(await service({ evolution }).view(), {});
  assert.match(html, /四个打法都还在观察，哪个模式下都没有预算，切换模式不会改变什么。/);
  assert.equal((html.match(/还在观察，没有启用/g) ?? []).length, 4);
});

test("without a plan the page says what is missing and how to get it, and offers the drill", async () => {
  const none = modePageHtml(await service().view(), {});
  assert.match(none, /进化账本还没有建立，所以这里没有真实的模式和预算。/);
  assert.match(none, /还没有指定进化账本的位置（环境变量 LUNHUI_EVOLUTION_STORE）。/);
  assert.match(none, /docs\/evolution-runbook\.md/);
  assert.match(none, /<button type="button" class="wb-btn" data-plan="drill-on">看合成演练<\/button>/);
  const dir = join(fresh(), "store");
  (await createLedgerBuilder({ dir })).genesis("2026-12-04");
  const behind = modePageHtml(await service({ evolution: { store: dir, namespace: "main" } }).view(), {});
  assert.match(behind, /账本刚建立（12-04），还没有冻结过预算表。/);
  assert.doesNotMatch(behind, /进化账本还没有建立/);
  assert.match(behind, /data-plan="drill-on"/);
  assert.equal(modePageHtml(null, {}), '<p class="wb-empty">正在读取模式。</p>');
  assert.match(modePageHtml(null, { failed: true }), /模式暂时读不到/);
});

test("a drill is marked on every tab, and can be ended from there", async () => {
  const { view } = await drill();
  assert.equal(drillBannerHtml(view), '<p class="wb-drill"><span>合成演练，数字不是结果。这里的纠错随时能试，不会留下记录。</span><button type="button" data-plan="drill-off">结束演练</button></p>');
  assert.equal(drillBannerHtml(await service().view()), "");
  assert.equal(drillBannerHtml(null), "");
});

test("the holdings tab is told when the row in force gives no budget", async () => {
  const NOTE = '<p class="wb-warn"><span>系统今天不新开仓。手里的几只照各自的卖出规则走。</span></p>';
  const { evolution, builder } = await ledger();
  const real = service({ evolution });
  assert.equal(holdingsNoteHtml(await real.view()), "");
  assert.equal(holdingsNoteHtml((await real.correct(op({ action: "switch", to: "RETREAT" }))).view), NOTE);
  assert.equal(holdingsNoteHtml((await real.correct(op({ action: "switch", to: "EXPANSION" }))).view), "");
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
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms).sort((a, b) => a - b), [15000, 20000, 300000]);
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
    runTimers: async () => { const due = [...pending.values()]; pending.clear(); for (const { fn } of due) fn(); await settle(); },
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

test("two steps: open the chip, pick a mode; the correction is sent once and everything follows its answer", async (t) => {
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
  await f.click({ plan: "pick", planMode:"EXPANSION" });
  const sent = f.calls.filter((call) => call.method === "POST");
  assert.deepEqual(sent.map((call) => [call.url, call.body, call.token]), [["/api/mode/corrections", { opId: "op-1", action: "switch", to: "EXPANSION" }, "tok"]]);
  assert.match(f.ui.chip(), /<b>发酵<\/b><small>已纠错<\/small>/);
  assert.match(f.ui.chip(), /aria-expanded="false"/, "the chip closes on a correction that took");
  assert.match(f.ui.render(), /<h1 class="mode-name">发酵<\/h1>/);
  assert.equal(f.corrected.length, 1, "the other tabs are told");
  await f.click({ plan: "abandon" });
  await f.click({ plan: "restore" });
  assert.deepEqual(f.calls.filter((call) => call.method === "POST").map((call) => call.body), [
    { opId: "op-1", action: "switch", to: "EXPANSION" }, { opId: "op-2", action: "abandon" }, { opId: "op-3", action: "restore" },
  ]);
  assert.match(f.ui.chip(), /<b>修复<\/b><small>按预案<\/small>/);
});

test("a refused correction is said aloud and the view is read again; one with no answer keeps its opId for the retry", async (t) => {
  const { view } = await drill();
  let answer = { status: 422, body: { error: { code: "CORRECTION_REFUSED", message: "已经收盘，今天不能再纠错。" } } };
  const f = fixture(t, (url) => {
    if (url === "/api/mode") return view;
    if (answer === "offline") throw new Error("offline");
    return answer;
  });
  f.ui.start();
  await settle();
  await f.click({ plan: "pick", planMode:"EXPANSION" });
  assert.deepEqual(f.toasts, ["已经收盘，今天不能再纠错。"]);
  assert.deepEqual(f.calls.map((call) => call.url), ["/api/mode", "/api/mode/corrections", "/api/mode"]);
  assert.match(f.ui.chip(), /<b>修复<\/b><small>按预案<\/small>/);
  answer = "offline";
  await f.click({ plan: "abandon" });
  await f.click({ plan: "abandon" });
  assert.deepEqual(f.calls.filter((call) => call.method === "POST").map((call) => call.body.opId), ["op-1", "op-2", "op-2"], "the same operation, sent again");
  assert.equal(f.toasts.at(-1), "没连上工作台，这次纠错没有记上，再点一次。");
});

test("a click on the mode in force, a double click, and a click while one is on its way send nothing", async (t) => {
  const { view } = await drill();
  let release;
  const f = fixture(t, (url) => (url === "/api/mode" ? view : new Promise((resolve) => { release = () => resolve({ status: 201, body: { correction: {}, duplicate: false, view } }); })));
  f.ui.start();
  await settle();
  await f.click({ plan: "pick", planMode:"REPAIR" });
  await f.click({ plan: "restore" });
  await f.click({ plan: "pick", planMode:"RETREAT" }, 2);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  await f.click({ plan: "pick", planMode:"RETREAT" });
  await f.click({ plan: "pick", planMode:"EXPANSION" });
  await f.click({ plan: "abandon" });
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
  assert.doesNotMatch(f.ui.render(), /data-plan="(pick|abandon|restore)"(?![^>]*disabled)[^>]*>/, "everything waits for the answer");
  release();
  await settle();
});

test("before the session a click rehearses on the page and sends nothing; the chip and the other tabs do not move", async (t) => {
  const { evolution } = await ledger();
  const view = await service({ at: PRE, evolution }).view();
  const f = fixture(t, (url) => (url === "/api/mode" ? view : { signals: [] }));
  f.ui.start();
  await settle();
  await f.click({ plan: "pick", planMode:"EXPANSION" });
  assert.match(f.ui.render(), /预演：如果是发酵/);
  assert.match(f.ui.chip(), /<b>修复<\/b><small>盘前预案<\/small>/);
  assert.equal(f.calls.filter((call) => call.method !== "GET").length, 0);
  assert.equal(f.corrected.length, 0);
  await f.click({ plan: "end-preview" });
  assert.match(f.ui.render(), /今天的盘前预案是修复/);
  // Leaving the tab ends a rehearsal too.
  await f.click({ plan: "pick", planMode:"RETREAT" });
  f.ui.setActive(true);
  f.ui.setActive(false);
  assert.match(f.ui.render(), /今天的盘前预案是修复/);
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
  assert.match(f.ui.render(), /进化账本还没有建立/);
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
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/cycle" ? CYCLE : made.signals()));
  f.ui.start();
  await settle();
  assert.doesNotMatch(text(f.ui.render()), /演练甲/);
  f.ui.setActive(true);
  await settle();
  assert.deepEqual(f.calls.map((call) => call.url).sort(), ["/api/cycle", "/api/mode", "/api/mode/signals"]);
  assert.match(text(f.ui.render()), /演练甲 核心分歧后的日线修复 不高于 12\.60 12\.05/);
  // The cycle is read again in 30 s in the session, in 5 minutes otherwise.
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms).sort((a, b) => a - b), [15000, 20000, 30000]);
  f.ui.setActive(false);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000], "the mode itself is still followed for the chip");
});

// ---- 观察到的市场 and 周期理解 ----

const CYCLE = {
  date: "2026-12-07", phase: "mid", servedAt: "2026-12-07T02:32:00.000Z",
  limitUp: { count: 51, maxHeight: 5, ladder: [], top: [] }, limitDown: { count: 42 }, broken: { count: 23, rate: 0.31 }, yesterday: null,
  indices: [], turnover: null, history: [], notes: [],
  reading: { stage: "退潮", effect: "亏钱", because: "亏钱效应，高标回落。", signals: [], notes: [], missing: [] },
};

test("the two blocks sit under the big mode name, or on top when there is no plan", async () => {
  const { view } = await drill();
  const html = modePageHtml(view, { cycle: CYCLE });
  const at = (pattern) => html.search(pattern);
  assert.ok(at(/class="mode-hero"/) < at(/观察到的市场/));
  assert.ok(at(/观察到的市场/) < at(/周期理解/));
  assert.ok(at(/周期理解/) < at(/这个模式下做什么/));
  assert.match(text(html), /上面的模式是合成演练造的，不拿来比/);
  const none = modePageHtml(await service().view(), { cycle: CYCLE });
  assert.ok(none.search(/观察到的市场/) < none.search(/class="mode-none"/));
  assert.match(text(none), /没有进化账本，没有引擎的判断可比/);
  assert.match(text(modePageHtml(view, {})), /正在读取市场情况/);
  assert.match(text(modePageHtml(view, { cycleFailed: true })), /市场情况这次没读到，15 秒后再试/);
});

test("a failed cycle read keeps the last answer; off screen the cycle is not read", async (t) => {
  const { view } = await drill();
  let down = false;
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/cycle" ? (down ? { status: 503, body: {} } : CYCLE) : { signals: [] }));
  f.ui.start();
  await settle();
  assert.ok(!f.calls.some((call) => call.url === "/api/cycle"));
  f.ui.setActive(true);
  await settle();
  assert.match(text(f.ui.render()), /像「 ?退潮 ?」/);
  down = true;
  await f.runTimers();
  assert.match(text(f.ui.render()), /像「 ?退潮 ?」/);
  assert.match(text(f.ui.render()), /市场情况这次没读到，下面是上一次读到的/);
  f.ui.setActive(false);
  assert.ok(![...f.pending.values()].some((timer) => timer.ms === 30000));
});

test("with no answer yet a failed cycle read is tried again in 15 s, and does not blame the service", async (t) => {
  const { view } = await drill();
  let down = true;
  const f = fixture(t, async (url) => (url === "/api/mode" ? view : url === "/api/cycle" ? (down ? { status: 503, body: {} } : CYCLE) : { signals: [] }));
  f.ui.start();
  await settle();
  f.ui.setActive(true);
  await settle();
  assert.match(text(f.ui.render()), /市场情况这次没读到，15 秒后再试/);
  assert.doesNotMatch(text(f.ui.render()), /服务可能没在运行/);
  assert.ok([...f.pending.values()].some((timer) => timer.ms === 15000 && timer.fn.name === "readCycle"));
  down = false;
  await f.runTimers();
  assert.match(text(f.ui.render()), /像「 ?退潮 ?」/);
});

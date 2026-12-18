import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvolutionLedger } from "../evolution-ledger.mjs";
import { createEvolutionService } from "../evolution-service.mjs";
import { changesHtml, createEvolutionData, todayHtml } from "../evolution-views.js";
import { createModeService } from "../mode-service.mjs";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-evo-views-"));
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
const POST = "2026-12-07T08:30:00Z";

// The pages are drawn from what the real service answers, in a drill.
async function drill() {
  const now = () => new Date(POST);
  const ledger = createEvolutionLedger();
  const store = createStore({ dir: join(fresh(), "data") });
  const market = { quotes: async () => ({ cache: { state: "unavailable" }, quotes: [] }) };
  const mode = createModeService({ store, evolution: null, ledger, now, market, drillRoot: () => join(fresh(), "drill") });
  const service = createEvolutionService({ mode, ledger, market, store, now });
  await mode.setDrill(true);
  return { today: await service.today(), changes: await service.changes(), none: null, service, mode };
}
async function none() {
  const now = () => new Date(POST);
  const ledger = createEvolutionLedger();
  const store = createStore({ dir: join(fresh(), "data") });
  const mode = createModeService({ store, evolution: null, ledger, now, market: {} });
  const service = createEvolutionService({ mode, ledger, market: {}, store, now });
  return { today: await service.today(), changes: await service.changes() };
}

test("今天: the ledger's state and the headline lead; then what was settled, what is held, and the corrected days", async () => {
  const { today } = await drill();
  const html = todayHtml(today);
  assert.match(html, /^<section class="evo-head"><p>账本停在 12-04，今天（12-07）的还没跑。跑完当天的 daily，这一页才会更新。<\/p><p>12-04 的 daily 结算了 1 个信号/);
  assert.match(html, /<h2>刚结算的<small>12-04 那一次，买没买都算<\/small><\/h2>/);
  assert.match(text(html), /sh609913 连板股首阴次日反包 \+2\.1% 12-03 开盘买在 12\.50，12-04 开盘卖在 12\.76（到期），赚 2\.1%。/);
  assert.match(html, /<div class="n up">\+2\.1%<\/div>/);
  assert.match(html, /<h2>还在等结算的<small>只是现价，不汇总<\/small><\/h2>/);
  assert.match(text(html), /演练己 老龙回撤到 20 日线的平台低吸 −0\.8% 未结算 12-03 买入，按挂单价 20\.00 算；现价 19\.85/);
  assert.match(text(html), /演练戊 核心分歧后的日线修复 — 未结算 12-03 买入，买入价要等结算才知道；现价 15\.30/);
  assert.match(text(html), /演练乙 连板股首阴次日反包 — 未结算 今天开盘 9\.10 高于上限 8\.82，照规则买不到；现价 9\.05/);
  assert.match(html, /<h2>纠错对不对<\/h2><div class="evo-day"><time class="n">12-03<\/time><strong class="is-quiet">等结算<\/strong><div>10:30 你放弃了计划。那天的信号还没结算完。<\/div><\/div>/);
  assert.match(html, /<time class="n">12-01<\/time><strong>多赚 0\.20%<\/strong><div>09:20 你切到修复。照预案 0\.00%，照纠错 \+0\.20%。<\/div>/);
  assert.match(html, /近 30 天纠错、已经对完账的 1 天里，1 天比原预案好，0 天一样，0 天差；还有 1 天等结算。这只是给你看的对照，不计入系统的评分。/);
  assert.match(html, /<aside><h2>系统为 12-07 调了什么<\/h2><p class="wb-empty">预算没有变。<\/p>/);
  assert.doesNotMatch(html, /你买了其中/, "a drill says nothing of the owner's trades");
});

test("今天 on the owner's ledger also counts the signals bought, and lists the budget changes", () => {
  const data = {
    source: "ledger", problem: null, ledgerDay: "2026-12-04", behind: null, headline: "h",
    settled: { date: "2026-12-04", rows: [] }, waiting: [],
    reconcile: { k: 2, days: [], latest: null, waiting: [], incomplete: [], summary: { corrected: 0, better: 0, same: 0, worse: 0, waiting: 0, incomplete: 0 }, note: "n" },
    tomorrow: { date: "2026-12-07", shares: [{ title: "连板股首阴次日反包", mode: "发酵", from: 0, to: 0.15 }], changes: [{ date: "2026-12-07", head: "停用一个打法。", text: "人气股上影线次日反包在所有模式下都暂时没有预算。" }] },
    bought: { days: 30, signals: 41, bought: 9 },
  };
  const html = todayHtml(data);
  assert.match(html, /<p class="wb-empty">这一次没有结算到信号。<\/p>/);
  assert.match(html, /<p class="wb-empty">没有还在持有的信号。<\/p>/);
  assert.match(html, /<p class="wb-empty">近 30 天没有纠错。<\/p>/);
  assert.match(html, /<div class="evo-note"><strong>连板股首阴次日反包<\/strong><small>发酵：预算 0% → 15%<\/small><\/div>/);
  assert.match(html, /<div class="evo-note"><strong>停用一个打法。<\/strong><small>人气股上影线次日反包在所有模式下都暂时没有预算。<\/small><\/div>/);
  assert.match(html, /<p class="evo-box">近 30 天系统给了 <b class="n">41<\/b> 个信号，你买了其中 <b class="n">9<\/b> 个。<a href="#holdings\/mine">看持仓<\/a><\/p>/);
});

test("改动: whether evolving helped, from the weekly report; then the changes in the gates, the versions and the library", async () => {
  const { changes } = await drill();
  const html = changesHtml(changes);
  assert.match(html, /<h2>进化到底有没有用<small>截至 2026-W49 的周报<\/small><\/h2>/);
  assert.match(text(html), /比照本宣科 前向 7 日 \+0\.12% 误差范围 \[−0\.21, \+0\.45\]。还不足以下结论/);
  assert.match(text(html), /比拿着现金 \+0\.08%\/日 误差范围 \[−0\.10, \+0\.26\]。还不足以下结论/);
  assert.match(text(html), /自适应预算比固定预算 12-04 为止 6 天 \+0\.04%\/日 只有均值，没有误差范围/);
  assert.match(html, /<h2>正在检验的改动<\/h2><div class="evo-row"><div><strong>核心分歧后的日线修复<\/strong><small>改了参数<\/small><\/div><div><\/div><div>用每天的新数据观察，12-03 开始，最多 60 天<\/div><\/div>/);
  assert.match(html, /<li><span class="n">v\d+<\/span><time class="n">\d\d-\d\d<\/time>撤回：连板股首阴次日反包<\/li>/);
  assert.match(html, /<details class="evo-pb"><summary><strong>核心分歧后的日线修复<\/strong><small>在做<\/small><\/summary><p>开盘买，不高于信号日收盘 \+5%；最多持有 2 天，收盘止损 −5%。能做的模式：修复、发酵。<\/p><ol class="evo-passages"><li><span class="n">P0243<\/span>分化弱分歧<\/li>/);
  assert.match(html, /<h2>等你签字<\/h2><p class="wb-cap">尺子和修订的签字状态工作台读不到/);
  assert.match(text(html), /账本 11 段，11-20 到 12-04。 周报 2026-W49（12-04）/);
});

test("a weekly report that was changed shows its note instead of numbers; no report says when one comes", () => {
  const base = { source: "ledger", problem: null, adaptive: null, inFlight: [], versions: [], library: [], ledger: { days: [], reports: [] }, signoff: "s" };
  const changed = changesHtml({ ...base, comparison: { week: "2026-W49", verified: false, literal: null, cash: null, note: "周报文件在写进账本之后被改动过，这里不显示它的数。" } });
  assert.match(changed, /周报文件在写进账本之后被改动过/);
  assert.doesNotMatch(changed, /误差范围/);
  const nothing = changesHtml({ ...base, comparison: { week: null, verified: false, literal: null, cash: null, note: "引擎还没写过周报：每周最后一个交易日的 daily 才写。" } });
  assert.match(nothing, /<h2>进化到底有没有用<\/h2><p class="wb-empty">引擎还没写过周报/);
  assert.match(nothing, /<p class="wb-empty">没有正在检验的改动。<\/p>/);
});

test("without a ledger both pages say why and point to the drill", async () => {
  const { today, changes } = await none();
  for (const html of [todayHtml(today), changesHtml(changes)]) {
    assert.match(html, /进化账本还没有建立，所以这里没有真实的结果和改动。/);
    assert.match(html, /还没有指定进化账本的位置（环境变量 LUNHUI_EVOLUTION_STORE）。/);
    assert.match(html, /<a href="#mode">去模式栏看合成演练<\/a>/);
  }
  assert.equal(todayHtml(null), '<p class="wb-empty">正在读取账本。</p>');
  assert.match(todayHtml(null, { failed: true }), /账本暂时读不到/);
});

test("what the ledger and the quotes name is text on the page, never markup", async () => {
  const { today, changes } = await drill();
  const evil = '<img src=x onerror="alert(1)">';
  const t = structuredClone(today);
  t.headline = evil;
  t.settled.rows[0].title = evil;
  t.waiting[0].name = evil;
  t.reconcile.days[0].text = evil;
  const c = structuredClone(changes);
  c.library[0].title = evil;
  c.library[0].passages[0].text = evil;
  c.versions[0].text = evil;
  c.inFlight[0].title = evil;
  for (const html of [todayHtml(t), changesHtml(c)]) assert.doesNotMatch(html, /<img/);
});

// ---- the loader ----

function fixture(t, handler) {
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url) => {
    calls.push(url);
    const value = await handler(url);
    const status = value?.status ?? 200;
    return { ok: status < 400, status, json: async () => structuredClone(value?.body ?? value) };
  } });
  t.after(() => (original ? Object.defineProperty(globalThis, "fetch", original) : delete globalThis.fetch));
  const pending = new Map();
  let key = 0, renders = 0;
  const timers = { setTimeout: (fn, ms) => { pending.set(++key, { fn, ms }); return key; }, clearTimeout: (id) => pending.delete(id) };
  const data = createEvolutionData({ onChange: () => { renders += 1; }, timers });
  return { data, calls, pending, renders: () => renders, runTimers: async () => { const due = [...pending.values()]; pending.clear(); for (const { fn } of due) fn(); await settle(); } };
}

test("the page on screen is read, and read again while it stays; leaving stops it", async (t) => {
  const { today, changes } = await drill();
  const f = fixture(t, (url) => (url.endsWith("today") ? today : changes));
  assert.equal(f.data.render("today"), '<p class="wb-empty">正在读取账本。</p>');
  f.data.setActive("today");
  await settle();
  assert.deepEqual(f.calls, ["/api/evolution/today"]);
  assert.match(f.data.render("today"), /刚结算的/);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [60000]);
  await f.runTimers();
  assert.equal(f.calls.length, 2);
  f.data.setActive("changes");
  await settle();
  assert.deepEqual(f.calls.slice(2), ["/api/evolution/changes"]);
  assert.match(f.data.render("changes"), /进化到底有没有用/);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [300000]);
  f.data.setActive(null);
  assert.deepEqual([...f.pending.values()], []);
});

test("a read that fails keeps what was shown, and says so", async (t) => {
  const { today } = await drill();
  let down = false;
  const f = fixture(t, () => (down ? { status: 503, body: { error: { message: "x" } } } : today));
  f.data.setActive("today");
  await settle();
  down = true;
  await f.runTimers();
  const html = f.data.render("today");
  assert.match(html, /账本这次没读到，下面是上一次读到的。/);
  assert.match(html, /刚结算的/);
});

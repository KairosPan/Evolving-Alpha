import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngine } from "../evolution-engine.mjs";
import { createLedgerBuilder } from "../evolution-drill.mjs";
import { createEvolutionLedger } from "../evolution-ledger.mjs";
import { createEvolutionService } from "../evolution-service.mjs";
import { createModeService } from "../mode-service.mjs";
import { createStore } from "../workbench-store.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "wb-evo-"));
const S01 = "S01-D-core-repair", YIN = "R05-D-first-yin", SHADOW = "R05-D-upper-shadow", R06 = "R06-D-old-dragon-platform";
// Monday 2026-12-07 in Beijing.
const MID = "2026-12-07T02:42:00Z", POST = "2026-12-07T08:30:00Z";
const R1 = new URL("../../packages/evaluation/rulers/r1.json", import.meta.url);

function quotes() {
  const asked = [];
  return {
    asked,
    quotes: async (symbols) => {
      asked.push(symbols);
      return { cache: { state: "fresh" }, quotes: symbols.map((symbol) => ({ symbol, name: `名${symbol.slice(-2)}`, last: 10.5, changePercent: 1, open: 10.2, low: 10, quality: "current", qualityLabel: "实时" })) };
    },
  };
}
function make({ at = MID, evolution = null, dataDir = join(fresh(), "data"), market = quotes() } = {}) {
  let time = at;
  const now = () => new Date(time);
  const ledger = createEvolutionLedger();
  const store = createStore({ dir: dataDir });
  const mode = createModeService({ store, evolution, ledger, now, market, drillRoot: () => join(fresh(), "drill") });
  const service = createEvolutionService({ mode, ledger, market, store, now });
  return { service, mode, store, dataDir, market, setTime: (next) => { time = next; } };
}
async function r1Hash() {
  const engine = await loadEngine();
  return engine.sha256Hex(engine.canonicalJson(JSON.parse(readFileSync(R1, "utf8"))));
}

test("without a ledger both pages say why, and reading them writes nothing", async () => {
  const { service, dataDir } = make();
  const today = await service.today();
  assert.deepEqual([today.source, today.problem.code], ["none", "NO_STORE"]);
  const changes = await service.changes();
  assert.deepEqual([changes.source, changes.problem.code], ["none", "NO_STORE"]);
  assert.equal(existsSync(dataDir), false);
});

test("今天 in a drill: the last run's results, what is still held, the system's changes for the plan day", async () => {
  const { service, mode, market } = make({ at: POST });
  await mode.setDrill(true);
  const today = await service.today();
  assert.deepEqual([today.source, today.problem, today.ledgerDay], ["drill", null, "2026-12-04"]);
  assert.match(today.behind.message, /账本停在 12-04，今天（12-07）的还没跑/);
  // The last run settled one signal, bought, +2.1%.
  assert.equal(today.settled.date, "2026-12-04");
  assert.deepEqual(today.settled.rows.map(({ code, name, title, status, r }) => [code, name, title, status, r]), [["sh609913", "sh609913", "连板股首阴次日反包", "FILLED", 0.021]]);
  assert.equal(today.settled.rows[0].text, "12-03 开盘买在 12.50，12-04 开盘卖在 12.76（到期），赚 2.1%。");
  assert.match(today.headline, /^12-04 的 daily 结算了 1 个信号，买到 1 个，平均每笔 \+2\.1%；/);
  // Held, or bought today: priced against what is known of the buy, and not added up.
  const waiting = new Map(today.waiting.map((row) => [row.code, row]));
  assert.deepEqual([...waiting.keys()].sort(), ["sh609901", "sh609902", "sh609903", "sh609904", "sh609911", "sh609912"]);
  assert.deepEqual([waiting.get("sh609912").buy, waiting.get("sh609912").last], [{ price: 20, how: "挂单价" }, 19.85]);
  assert.equal(Math.round(waiting.get("sh609912").vsBuy * 1e4) / 1e4, -0.0075);
  assert.deepEqual(waiting.get("sh609911").buy, { price: null, how: "买入价要等结算才知道" });
  assert.deepEqual(waiting.get("sh609901").buy, { price: 12.1, how: "今天开盘价" });
  assert.deepEqual(waiting.get("sh609902").buy, { price: null, how: "今天开盘 9.10 高于上限 8.82，照规则买不到" });
  assert.equal(market.asked.length, 0, "a drill's codes are never asked of the quote source");
  // The table for 12-07 against the one before it, in plain words.
  assert.equal(today.tomorrow.date, "2026-12-07");
  assert.deepEqual(today.tomorrow.shares, []);
  assert.deepEqual(today.tomorrow.changes, []);
});

test("纠错对不对 in a drill: the day that is settled is reconciled, the one still held waits", async () => {
  const { service, mode } = make({ at: POST });
  await mode.setDrill(true);
  const { reconcile } = await service.today();
  assert.equal(reconcile.k, 2);
  assert.equal(reconcile.latest.date, "2026-12-01");
  assert.deepEqual([reconcile.latest.plan, Math.round(reconcile.latest.corrected * 1e6) / 1e6, reconcile.latest.uncertain], [0, 0.00204, 0]);
  assert.equal(reconcile.latest.verdict, "better");
  assert.match(reconcile.latest.text, /照盘前预案（退潮）是 0\.00%，照盘中纠错（09:20 你切到修复）是 \+0\.20%，这次纠错多赚了 0\.20%。/);
  assert.deepEqual(reconcile.waiting.map((day) => day.date), ["2026-12-03"]);
  assert.deepEqual(reconcile.summary, { corrected: 1, better: 1, same: 0, worse: 0, waiting: 1, incomplete: 0 });
  assert.match(reconcile.note, /不计入系统的评分/);
  // Every corrected day, newest first, as the page lists them.
  assert.deepEqual(reconcile.days.map(({ date, head, text }) => [date, head, text]), [
    ["2026-12-03", "等结算", "10:30 你放弃了计划。那天的信号还没结算完。"],
    ["2026-12-01", "多赚 0.20%", "09:20 你切到修复。照预案 0.00%，照纠错 +0.20%。"],
  ]);
});

test("改动 in a drill: the weekly report's comparisons in plain words, the monitor's mean, the gates, the versions, the library", async () => {
  const { service, mode } = make({ at: POST });
  await mode.setDrill(true);
  const changes = await service.changes();
  assert.equal(changes.source, "drill");
  const { comparison } = changes;
  assert.equal(comparison.week, "2026-W49");
  assert.equal(comparison.verified, true);
  assert.deepEqual(comparison.literal, { label: "比照本宣科", days: 7, mean: "+0.12%", interval: "[−0.21, +0.45]", verdict: "还不足以下结论" });
  assert.deepEqual(comparison.cash, { label: "比拿着现金", days: null, mean: "+0.08%/日", interval: "[−0.10, +0.26]", verdict: "还不足以下结论" });
  assert.deepEqual(changes.adaptive, { date: "2026-12-04", days: 6, mean: 0.0004, note: "只有均值，没有误差范围" });
  assert.deepEqual(changes.inFlight.map(({ title, what, stage }) => [title, what, stage]), [["核心分歧后的日线修复", "改了参数", "用每天的新数据观察"]]);
  assert.deepEqual(changes.versions.slice(0, 2).map((version) => version.text), ["撤回：连板股首阴次日反包", "采纳：连板股首阴次日反包"]);
  assert.equal(changes.versions.at(-1).text, "账本建立");
  const s01 = changes.library.find((playbook) => playbook.id === S01);
  assert.deepEqual([s01.title, s01.statusText, s01.entryText, s01.exitText, s01.modes], ["核心分歧后的日线修复", "在做", "开盘买，不高于信号日收盘 +5%", "最多持有 2 天，收盘止损 −5%", ["修复", "发酵"]]);
  assert.deepEqual(s01.passages[0], { id: "P0243", text: "分化弱分歧" });
  assert.deepEqual(changes.ledger.days.slice(-2), ["2026-12-03", "2026-12-04"]);
  assert.deepEqual(changes.ledger.reports, [{ isoWeek: "2026-W49", date: "2026-12-04", verified: true }]);
  assert.match(changes.signoff, /命令行/);
});

test("a weekly report changed after it was written is said to be, and its numbers are not shown", async () => {
  const { service, mode } = make({ at: POST });
  await mode.setDrill(true);
  const source = await mode.ledgerSource();
  const file = join(source.store, "evolution", "main", "reports", "2026-W49.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("+0.12%", "+9.99%"));
  const { comparison } = await service.changes();
  assert.deepEqual([comparison.week, comparison.verified, comparison.literal, comparison.cash], ["2026-W49", false, null, null]);
  assert.match(comparison.note, /改动过/);
});

// ---- the owner's ledger ----

async function ownLedger() {
  const dir = join(fresh(), "store");
  const builder = await createLedgerBuilder({ dir, rulerHash: await r1Hash() });
  builder.genesis("2026-12-02");
  builder.day("2026-12-03", "2026-12-04", {
    state: "REPAIR", activate: [YIN, R06], table: { [YIN]: { REPAIR: 0.12 }, [R06]: { REPAIR: 0.15 } },
    signals: [{ playbookId: YIN, code: "sh600010", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1100 } }, { playbookId: R06, code: "sz000158", entry: { mode: "PASSIVE_LIMIT", limitCents: 980 } }],
  });
  builder.day("2026-12-04", "2026-12-07", {
    state: "EXPANSION", table: { [YIN]: { REPAIR: 0.1, EXPANSION: 0.15 }, [R06]: { REPAIR: 0.15 } },
    signals: [{ playbookId: YIN, code: "sh600011", entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1200 } }],
    settle: [{ signalId: `${YIN}:2026-12-03:sh600010`, status: "FILLED", r: -0.02, buy: { date: "2026-12-04", cents: 1050 }, sell: { date: "2026-12-04", cents: 1029, reason: "STOP" } }],
    score: [{ playbookId: YIN, decisionDate: "2026-12-04" }],
  });
  return { evolution: { store: dir, namespace: "main" }, builder };
}

test("今天 on the owner's ledger: prices from one quote request, the table's changes for the next day", async () => {
  const { evolution } = await ownLedger();
  const { service, market } = make({ evolution });
  const today = await service.today();
  assert.deepEqual(market.asked, [["sz000158", "sh600011"]]);
  assert.equal(today.settled.rows[0].text, "12-04 开盘买在 10.50，12-04 开盘卖在 10.29（止损），亏 2.0%。");
  assert.deepEqual(today.waiting.map(({ code, name, buy, last }) => [code, name, buy, last]),
    [["sz000158", "名58", { price: 9.8, how: "挂单价" }, 10.5], ["sh600011", "名11", { price: 10.2, how: "今天开盘价" }, 10.5]]);
  assert.equal(today.behind, null, "in the session the ledger is on time: today's run comes after the close");
  assert.deepEqual(today.tomorrow.shares, [{ title: "连板股首阴次日反包", mode: "发酵", from: 0, to: 0.15 }, { title: "连板股首阴次日反包", mode: "修复", from: 0.12, to: 0.1 }]);
});

test("a correction of the owner's is reconciled once its day is scored; until then it waits", async () => {
  const { evolution, builder } = await ownLedger();
  // 09:20 on 12-07, written before 2026-12-08 when the owner could still switch:
  // before the open, so the opening buy goes by the corrected row.
  const { service, setTime, dataDir } = make({ evolution, at: "2026-12-07T01:20:00Z" });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "corrections.jsonl"), `${JSON.stringify({ id: randomUUID(), opId: randomUUID(), at: "2026-12-07T01:20:00.000Z", date: "2026-12-07", action: "switch", from: "EXPANSION", to: "REPAIR", base: "EXPANSION", frozenOn: "2026-12-04" })}\n`);
  let { reconcile } = await service.today();
  assert.deepEqual([reconcile.latest, reconcile.waiting.map((day) => day.date)], [null, ["2026-12-07"]]);
  builder.day("2026-12-07", "2026-12-08", {
    state: "REPAIR", table: { [YIN]: { REPAIR: 0.1 } },
    settle: [{ signalId: `${YIN}:2026-12-04:sh600011`, status: "FILLED", r: 0.03, buy: { date: "2026-12-07", cents: 1150 }, sell: { date: "2026-12-08", cents: 1185, reason: "TIME" } }],
    score: [{ playbookId: YIN, decisionDate: "2026-12-07" }],
  });
  setTime("2026-12-08T02:00:00Z");
  ({ reconcile } = await service.today());
  assert.deepEqual([reconcile.latest.date, reconcile.latest.verdict, reconcile.waiting], ["2026-12-07", "worse", []]);
  assert.ok(Math.abs(reconcile.latest.plan - 0.15 * 0.03 / 2) < 1e-12 && Math.abs(reconcile.latest.corrected - 0.1 * 0.03 / 2) < 1e-12);
  assert.match(reconcile.latest.text, /这次纠错少赚了 0\.08%。/);
});

test("a corrected day with no signals is settled at once: nothing was bought either way", async () => {
  const { evolution, builder } = await ownLedger();
  builder.day("2026-12-07", "2026-12-08", { state: "REPAIR", table: { [YIN]: { REPAIR: 0.1 } } });
  const { service, mode } = make({ evolution, at: "2026-12-08T02:00:00Z" });
  await mode.correct({ opId: randomUUID(), action: "abandon" });
  const { reconcile } = await service.today();
  assert.deepEqual([reconcile.latest.date, reconcile.latest.verdict, reconcile.latest.plan, reconcile.latest.corrected], ["2026-12-08", "same", 0, 0]);
});

test("how many of the system's signals the owner bought: a buy of the same code on the signal's decision day", async () => {
  const { evolution } = await ownLedger();
  const { service, dataDir } = make({ evolution, at: POST });
  mkdirSync(dataDir, { recursive: true });
  const trade = (id, symbol, tradeDate, extra = {}) => JSON.stringify({ id, kind: "trade", side: "buy", symbol, qty: 100, price: 10.5, tradeDate, ...extra });
  writeFileSync(join(dataDir, "trades.jsonl"), [
    trade("t1", "sh600010", "2026-12-04"), trade("t2", "sh600010", "2026-12-05"), trade("t3", "sz000158", "2026-12-04"),
    JSON.stringify({ id: "v1", kind: "void", targetId: "t3" }),
  ].join("\n") + "\n");
  const { bought } = await service.today();
  assert.deepEqual(bought, { days: 30, signals: 3, bought: 1 });
});

test("before the open, today's signals are not held yet; and an open price is only taken from a quote of today", async () => {
  const { service, mode } = make({ at: "2026-12-07T00:30:00Z" });
  await mode.setDrill(true);
  const early = await service.today();
  assert.deepEqual(early.waiting.map((row) => row.code).sort(), ["sh609911", "sh609912"], "the plan day's four are still to be bought");
  const { evolution } = await ownLedger();
  const stale = { quotes: async (symbols) => ({ cache: { state: "fresh" }, quotes: symbols.map((symbol) => ({ symbol, last: 10.5, open: 10.2, quality: "stale", qualityLabel: "行情日期不匹配" })) }) };
  const own = make({ evolution, market: stale });
  const row = (await own.service.today()).waiting.find((item) => item.code === "sh600011");
  assert.deepEqual(row.buy, { price: null, how: "今天的开盘价还没拿到" });
});

test("a switch by the market is named as the market's in 纠错对不对", async () => {
  const { evolution } = await ownLedger();
  const { service, mode, setTime } = make({ evolution, at: "2026-12-07T02:42:00Z" });
  setTime("2026-12-07T10:45:00+08:00");
  await mode.judge({
    v: 1, id: "look-1", date: "2026-12-07", at: new Date("2026-12-07T10:45:00+08:00").toISOString(), kind: "board", trigger: "key", keyTime: "10:00", attempt: 1,
    complete: true, missing: [], notes: [], auction: null, snapshot: null, judged: { stage: "退潮", mode: "RETREAT", because: "亏钱效应，高标回落。" }, members: null,
  });
  setTime("2026-12-07T02:50:00Z");
  await mode.correct({ opId: randomUUID(), action: "abandon" });
  const { reconcile } = await service.today();
  assert.deepEqual(reconcile.waiting, [{ date: "2026-12-07", corrections: ["10:45 市场判定退潮", "10:50 你放弃了计划"] }]);
});

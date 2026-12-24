// The market's limit-up stocks in the plan's evidence, on a theme's list or not (2026-12-24: of the
// 30 on the main board that sealed on 12-23 the lists held 6, and not the highest board).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlanEvidenceReader } from "../plan-evidence-input.mjs";
import { buildPlanEvidence, evidenceIds } from "../plan-evidence.mjs";
import { validatePlan } from "../plan-contract.mjs";
import { appendLook } from "../look-log.mjs";
import { createStore } from "../workbench-store.mjs";
import { book } from "./fixtures/paper-books.mjs";
import { bookIds, goodPlan, planEvidenceInput } from "./fixtures/plan-fixtures.mjs";

const TARGET = "2026-12-21";
const FRIDAY = "2026-12-18";
const AT = {
  close: "2026-12-18T21:00:00+08:00", pre: "2026-12-21T08:55:00+08:00",
  auction: "2026-12-21T09:25:35+08:00", midday: "2026-12-21T11:35:00+08:00",
};

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A limit-up as a day record keeps it (role-days.mjs dayRecordOf).
const up = (n, s, over = {}) => ({ s, b: 0, f: 93500, l: 93500, t: "换手板", n, r: "机器人+减速器", o: 12.3456, a: 60_000_000, c: 5_190_480_100, ...over });
const record = (ups) => ({ up: ups, broken: [], down: [], totals: { up: Object.keys(ups).length, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true });
// Three days: 粤宏远Ａ sealed on each and was off a day before, so the source counts it as 1 ("5天4板").
const RECORDS = () => new Map([
  ["2026-12-16", record({ sz000573: up("粤宏远Ａ", 1) })],
  ["2026-12-17", record({ sz000573: up("粤宏远Ａ", 1), sh600138: up("中青旅", 1, { f: 100000 }) })],
  [FRIDAY, record({
    sh600001: up("名单里的", 1, { f: 94500, r: "旅游+免税" }),
    sz000573: up("粤宏远Ａ", 1, { f: 92500, l: 92500, t: "一字板", a: 320_000_000, r: "地产+参股智谱" }),
    sz300718: up("长盛轴承", 1, { f: 93000 }),
    sh600138: up("中青旅", 2, { f: 101500, b: 3, l: 145500 }),
  })],
]);

const factOf = (name, members, symbols) => ({
  themeId: `t-${name}`, themeName: name, line: { id: `l-${name}`, name, tags: [] }, catalysts: [],
  members: members.map(([symbol, stock]) => ({ symbol, name: stock, short: null, days: [] })),
  counts: [{ date: FRIDAY, read: true, lineUp: symbols.length, firstBoards: 0, symbols }], lead: null,
});
const FACTS = () => [
  factOf("地产", [["sh600376", "首开股份"]], ["sz000573", "sh600138"]),
  factOf("旅游", [["sh600001", "名单里的"]], ["sh600001"]),
];

function readerWith(t, { records = RECORDS(), pools = null, books = {}, facts = FACTS(), closeLook = null } = {}) {
  const asked = [];
  const sought = [];
  const store = createStore({ dir: tempDir(t, "plan-ups-") });
  // Friday's 15:00 look, with the members it kept.
  if (closeLook) appendLook(store, { v: 1, id: "fri", date: FRIDAY, at: "2026-12-18T07:05:10.000Z", kind: "board", trigger: "key", keyTime: "15:00", attempt: 1, complete: true, missing: [], notes: [], auction: null, snapshot: null, judged: { stage: "修复", mode: "REPAIR", because: "x" }, members: closeLook });
  const reader = createPlanEvidenceReader({
    store: () => store,
    board: () => ({ factsOf: async () => facts }),
    themes: () => ({ list: async () => [] }),
    answers: () => ({ latest: () => null }),
    account: () => ({ view: () => ({ readable: true, cashCents: 10_000_000, positions: [], orders: [] }) }),
    flashes: () => ({ find: ({ words }) => { sought.push(...words); return []; } }),
    memory: () => ({ rules: () => [] }),
    executor: () => ({ triggers: { symbols: () => [] } }),
    plans: () => ({ day: () => ({ voidedSymbols: new Set(), versions: [] }) }),
    market: () => ({
      quotes: async (symbols) => {
        asked.push(...symbols);
        return { quotes: symbols.map((symbol) => ({ symbol, name: symbol, last: 10, previousClose: 9.5, quotedAt: "2026-12-18T15:00:03+08:00", quality: "live" })) };
      },
    }),
    // Friday's close for a code not said, as before Monday's open.
    books: async (symbols) => {
      asked.push(...symbols);
      return symbols.map((symbol) => books[symbol] ?? book({ symbol, name: symbol, at: "2026-12-18 15:00:03", prev: 950, last: 1000, open: 960, high: 1010, low: 940, bids: [], asks: [] }));
    },
    dayRecords: () => records,
    lookPools: () => pools,
    whoLeads: () => null,
    judgmentOf: () => null,
    lunhuiDir: tempDir(t, "plan-ups-lunhui-"),
  });
  return { asked, sought, input: (round) => reader.input(round, TARGET, AT[round]) };
}

test("the last closed day's limit-ups are read whole, on a list or not, the highest board first", async (t) => {
  for (const round of ["close", "pre"]) {
    const { input, asked, sought } = readerWith(t);
    const gathered = await input(round);
    assert.equal(gathered.limitUps.date, FRIDAY);
    assert.deepEqual(gathered.limitUps.stocks.map((s) => s.name), ["粤宏远Ａ", "中青旅", "长盛轴承", "名单里的"], round);
    const [top, second] = gathered.limitUps.stocks;
    // Three boards running, counted from the kept days: the source's own count says 1. The days before
    // 12-16 are not kept, so it may be more: said.
    assert.deepEqual(top.atClose, { date: FRIDAY, change: 5.26, open: 1.05, high: 6.32, low: -1.05, amountWan: top.atClose.amountWan });
    delete top.atClose;
    assert.deepEqual(top, {
      symbol: "sz000573", name: "粤宏远Ａ", lines: [0], reason: "地产+参股智谱", floatYi: 51.9,
      days: [
        { date: "2026-12-16", sealed: true, first: 93500, last: 93500, broken: 0, boardType: "换手板", turnover: 12.35, seal: 60_000_000, streak: 1, streakAtLeast: true },
        { date: "2026-12-17", sealed: true, first: 93500, last: 93500, broken: 0, boardType: "换手板", turnover: 12.35, seal: 60_000_000, streak: 2, streakAtLeast: true },
        { date: FRIDAY, sealed: true, one: true, first: 92500, last: 92500, broken: 0, boardType: "一字板", turnover: 12.35, seal: 320_000_000, streak: 3, streakAtLeast: true },
      ],
    });
    assert.deepEqual([second.lines, second.days.at(-1).streak, second.days.at(-1).broken], [[0], 2, 3]);
    // No line counted it: no `lines`.
    assert.equal("lines" in gathered.limitUps.stocks[2], false);
    // Each is priced, so it can be bought, and the news that names it is looked for.
    for (const symbol of ["sz000573", "sh600138", "sz300718", "sh600001"]) assert.ok(gathered.stocks.get(symbol).prevCloseCents > 0, symbol);
    assert.equal(asked.length, new Set(asked).size, "each code asked once");
    assert.ok(sought.includes("粤宏远Ａ"));
    // The two days of the five not kept are said, once.
    assert.deepEqual(gathered.missing.filter((what) => what.includes("涨停池")), ["涨停池（2026-12-14、2026-12-15 没存全，那几天封没封不一定）"]);
  }
});

test("at the close a limit-up's board is its days', not the day before's pool plus one", async (t) => {
  // Friday's closing quotes: both at the limit up (10% over 10.00).
  const closed = (symbol) => book({ symbol, name: symbol, at: "2026-12-18 15:00:03", prev: 1000, last: 1100, open: 1000, high: 1100, low: 1000, bids: [], asks: [] });
  // Thursday's pool was cut off at one page: 中青旅 (2 boards by Friday's own count) is not in it.
  const records = RECORDS();
  records.set("2026-12-17", { ...record({}), truncated: true });
  const { input } = readerWith(t, { records, books: { sh600138: closed("sh600138"), sz000573: closed("sz000573") } });
  const by = new Map((await input("close")).limitUps.stocks.map((s) => [s.symbol, s]));
  assert.deepEqual([by.get("sh600138").atClose.sealed, by.get("sh600138").atClose.streak, by.get("sh600138").days.at(-1).streak], [true, 2, 2]);
  // The source counts 粤宏远Ａ as 1 and the day before is cut off: at least 1, and not said as sure.
  assert.deepEqual([by.get("sz000573").atClose.streak, by.get("sz000573").days.at(-1).streakAtLeast], [1, true]);
});

test("a pool the source cut off is said, and filled from the 15:00 look's members, which are cut from the other end", async (t) => {
  const records = RECORDS();
  records.set(FRIDAY, { ...records.get(FRIDAY), truncated: true });
  const closeLook = [{ symbol: "sh601999", name: "最强的", streak: 7, industry: "x" }, { symbol: "sh600138", name: "中青旅", streak: 2, industry: "旅游" }];
  const filled = await readerWith(t, { records, closeLook }).input("pre");
  assert.deepEqual(filled.limitUps.stocks.slice(0, 2).map((s) => [s.name, s.days.at(-1).streak]), [["最强的", 7], ["粤宏远Ａ", 3]]);
  assert.deepEqual(filled.limitUps.stocks[0].days, [{ date: FRIDAY, sealed: true, streak: 7 }]);
  assert.ok(filled.missing.includes("2026-12-18 的涨停池（来源只给了 4 只，用收盘看盘那份补了 1 只，可能仍不全）"), filled.missing.join("、"));
  const bare = await readerWith(t, { records }).input("pre");
  assert.ok(bare.missing.includes("2026-12-18 的涨停池（来源只给了 4 只，封得最早、最强的可能不在里面）"), bare.missing.join("、"));
  // Not kept at all: the look's members stand in for it.
  records.delete(FRIDAY);
  const looked = await readerWith(t, { records, closeLook }).input("pre");
  assert.deepEqual(looked.limitUps.stocks.map((s) => s.name), ["最强的", "中青旅"]);
  assert.ok(looked.missing.includes("2026-12-18 的涨停池（没存下，用的是收盘看盘那份，没有封板时刻和原因）"), looked.missing.join("、"));
});

test("the members in scope are asked before the limit-ups, and those out of scope last", async (t) => {
  const { input, asked } = readerWith(t);
  await input("pre");
  assert.deepEqual(asked, ["sh600376", "sh600001", "sz000573", "sh600138", "sz300718"]);
});

test("midday adds today's: what sealed or broke by the look, with its numbers from its book and its board of today", async (t) => {
  const sealedNow = (symbol, name, prev, limit) => book({ symbol, name, at: "11:30:00", prev, last: limit, open: prev, high: limit, low: prev,
    volume: 10_000_000, amountYuan: 100_000_000, bids: [[limit, 1_000_000]], asks: [] });
  const books = {
    sz000573: sealedNow("sz000573", "粤宏远Ａ", 1000, 1100),
    sh601111: sealedNow("sh601111", "今天首板", 500, 550),
    sh600138: book({ symbol: "sh600138", name: "中青旅", at: "11:30:00", prev: 1000, last: 1020, open: 1050, high: 1100, low: 1000, bids: [[1020, 100]], asks: [[1021, 100]] }),
    sh601222: book({ symbol: "sh601222", name: "炸了的", at: "11:30:00", prev: 1000, last: 1040, open: 1010, high: 1100, low: 1000, bids: [[1040, 100]], asks: [[1041, 100]] }),
  };
  const pools = {
    date: TARGET, at: "2026-12-21T03:30:38.000Z",
    members: [{ symbol: "sz000573", name: "粤宏远Ａ", streak: 6, industry: "房地产" }, { symbol: "sh601111", name: "今天首板", streak: 1, industry: "航空" }],
    brokenMembers: ["sh601222"],
  };
  const { input } = readerWith(t, { pools, books });
  const gathered = await input("midday");
  const by = new Map(gathered.limitUps.stocks.map((s) => [s.symbol, s]));
  // Today's sealed first, the highest first; then Friday's that are not sealed now, and today's broken ones.
  assert.deepEqual(gathered.limitUps.stocks.slice(0, 2).map((s) => s.name), ["粤宏远Ａ", "今天首板"]);
  assert.deepEqual([...by.keys()].sort(), ["sh600001", "sh600138", "sh601111", "sh601222", "sz000573", "sz300718"]);
  // The look's own count of today, not the kept days' plus one (they say 3 on Friday).
  assert.deepEqual([by.get("sz000573").today.sealed, by.get("sz000573").today.streak], [true, 6]);
  assert.deepEqual([by.get("sh601111").today.sealed, by.get("sh601111").today.streak], [true, 1], "not sealed on Friday: its first board");
  assert.deepEqual(by.get("sh601111").days, []);
  assert.deepEqual([by.get("sh600138").today.touched, by.get("sh600138").today.change], [true, 2]);
  // The broken one's name comes from its book.
  assert.equal(by.get("sh601222").name, "炸了的");
  assert.equal(by.get("sh601222").today.touched, true);
  assert.equal(gathered.limitUps.now, "11:30:38");
  assert.equal(gathered.missing.some((what) => what.includes("今天上午")), false, gathered.missing.join("、"));
  // An older reason says its day.
  assert.deepEqual([by.get("sz000573").reason, by.get("sz000573").reasonOn], ["地产+参股智谱", undefined]);
});

test("a stock sealed now that the look had broken: one more than Friday's board, or its first", async (t) => {
  const sealed = (symbol) => book({ symbol, name: symbol, at: "11:30:00", prev: 1000, last: 1100, open: 1000, high: 1100, low: 1000, bids: [[1100, 1_000_000]], asks: [] });
  const pools = { date: TARGET, at: "2026-12-21T03:30:38.000Z", members: [], brokenMembers: ["sh600138", "sh601222"] };
  const by = new Map((await readerWith(t, { pools, books: { sh600138: sealed("sh600138"), sh601222: sealed("sh601222") } }).input("midday")).limitUps.stocks.map((s) => [s.symbol, s]));
  assert.deepEqual([by.get("sh600138").today.streak, by.get("sh601222").today.streak], [3, 1]);
  // Friday's pool cut off: whether it sealed then cannot be told, so neither can its board.
  const records = RECORDS();
  records.set(FRIDAY, { ...records.get(FRIDAY), truncated: true });
  const cut = new Map((await readerWith(t, { records, pools, books: { sh601222: sealed("sh601222") } }).input("midday")).limitUps.stocks.map((s) => [s.symbol, s]));
  assert.deepEqual([cut.get("sh601222").today.sealed, cut.get("sh601222").today.streak], [true, undefined]);
});

test("midday with an older look, or without its 炸板 pool, says so", async (t) => {
  const members = [{ symbol: "sh601111", name: "今天首板", streak: 1 }];
  const ten = await readerWith(t, { pools: { date: TARGET, at: "2026-12-21T02:00:15.000Z", members, brokenMembers: null } }).input("midday");
  assert.equal(ten.limitUps.now, "10:00:15");
  assert.ok(ten.missing.includes("今天上午的涨停池（只有 10:00:15 那一眼的）"), ten.missing.join("、"));
  assert.ok(ten.missing.includes("今天上午的炸板池"), ten.missing.join("、"));
});

test("a pool that is not there is said: Friday's not kept, no look of today at midday", async (t) => {
  const gathered = await readerWith(t, { records: new Map() }).input("pre");
  assert.deepEqual(gathered.limitUps, { date: FRIDAY, stocks: [] });
  assert.ok(gathered.missing.includes("2026-12-18 的涨停池（没存下）"), gathered.missing.join("、"));
  const sealed = (symbol) => book({ symbol, name: symbol, at: "11:30:00", prev: 1000, last: 1100, open: 1000, high: 1100, low: 1000, bids: [[1100, 1_000_000]], asks: [] });
  for (const pools of [null, { date: FRIDAY, at: "2026-12-18T03:30:38.000Z", members: [], brokenMembers: [] }]) {
    const midday = await readerWith(t, { pools, books: { sz000573: sealed("sz000573"), sh600138: sealed("sh600138") } }).input("midday");
    assert.ok(midday.missing.includes("今天上午的涨停池"), midday.missing.join("、"));
    assert.equal(midday.limitUps.stocks.length, 4, "Friday's are still there");
    assert.equal("now" in midday.limitUps, false);
    // Sealed today by their books: one more than Friday's boards (3 and 2), not Friday's own.
    const by = new Map(midday.limitUps.stocks.map((s) => [s.symbol, s]));
    assert.deepEqual([by.get("sz000573").today.streak, by.get("sh600138").today.streak], [4, 3]);
  }
});

test("a day of the five that was cut off is said too, and an older reason says its day", async (t) => {
  const records = RECORDS();
  records.set("2026-12-17", { ...records.get("2026-12-17"), truncated: true });
  records.get("2026-12-17").up.sh601111 = up("隔天的", 1, { r: "航空" });
  const pools = { date: TARGET, at: "2026-12-21T03:30:38.000Z", members: [{ symbol: "sh601111", name: "隔天的", streak: 1 }], brokenMembers: [] };
  const gathered = await readerWith(t, { records, pools }).input("midday");
  assert.ok(gathered.missing.includes("涨停池（2026-12-14、2026-12-15、2026-12-17 没存全，那几天封没封不一定）"), gathered.missing.join("、"));
  const older = gathered.limitUps.stocks.find((s) => s.symbol === "sh601111");
  assert.deepEqual([older.reason, older.reasonOn], ["航空", "2026-12-17"]);
});

test("a stock that is a member too says the same board in both places: the pool's", async (t) => {
  const sealed = book({ symbol: "sh600001", name: "名单里的", at: "11:30:00", prev: 1000, last: 1100, open: 1000, high: 1100, low: 1000, bids: [[1100, 1_000_000]], asks: [] });
  const pools = { date: TARGET, at: "2026-12-21T03:30:38.000Z", members: [{ symbol: "sh600001", name: "名单里的", streak: 5 }], brokenMembers: [] };
  const gathered = await readerWith(t, { pools, books: { sh600001: sealed } }).input("midday");
  assert.equal(gathered.limitUps.stocks.find((s) => s.symbol === "sh600001").today.streak, 5);
  assert.equal(gathered.lines.flatMap((line) => line.members).find((m) => m.symbol === "sh600001").today.streak, 5);
});

// ---------- the evidence built ----------

const UPS = () => ({
  date: FRIDAY,
  stocks: [
    { symbol: "sz000573", name: "粤宏远Ａ", lines: [1], reason: "地产+参股智谱", floatYi: 51.9, days: [{ date: FRIDAY, sealed: true, streak: 5, first: 92500 }] },
    { symbol: "sz300718", name: "长盛轴承", reason: "机器人", days: [{ date: FRIDAY, sealed: true, streak: 1, first: 93000 }], today: { at: "11:30:00", change: 3 } },
  ],
});
const withUps = (over = {}) => {
  const input = planEvidenceInput(over);
  return { ...input, limitUps: UPS(), stocks: new Map([...input.stocks, ["sz000573", { name: "粤宏远Ａ", prevCloseCents: 1000 }], ["sz300718", { name: "长盛轴承", prevCloseCents: 2000 }]]) };
};

test("each limit-up has its own id, names its lines by theirs, and is priced", () => {
  const e = buildPlanEvidence(withUps({ round: "midday" }));
  assert.deepEqual(e.limitUps.stocks.map((s) => [s.id, s.name, s.lines]), [["U1", "粤宏远Ａ", ["L2"]], ["U2", "长盛轴承", undefined]]);
  assert.deepEqual(e.limitUps.stocks[1].today, { at: "11:30:00", change: 3 });
  assert.ok(e.ids.has("U1") && evidenceIds(JSON.parse(JSON.stringify(e))).has("U2"));
  assert.deepEqual(e.stocks.sz000573, { name: "粤宏远Ａ", prevCloseCents: 1000, limitUpCents: 1100, limitDownCents: 900, inScope: true });
  assert.equal(e.stocks.sz300718.inScope, false);
  // The close and pre rounds have no numbers of today.
  assert.equal("today" in buildPlanEvidence(withUps({ round: "pre" })).limitUps.stocks[1], false);
  // Handed none: null, as evidence before it had none.
  assert.equal(buildPlanEvidence(planEvidenceInput()).limitUps, null);
});

test("a plan may buy a stock no list has: a limit-up of the market, of no line", () => {
  const e = buildPlanEvidence(withUps());
  const plan = goodPlan();
  plan.buys[0] = { ...plan.buys[0], symbol: "sz000573", line: null, identity: "总龙", why: [{ text: "全市场最高的五板，换手充分。", refs: ["U1"] }] };
  delete plan.buys[0].ownerDiffers;
  assert.equal(validatePlan(JSON.stringify(plan), e, { round: "close", bookIds }).buys[0].symbol, "sz000573");
  // Out of the account's scope it still cannot be bought.
  plan.buys[0].symbol = "sz300718";
  assert.throws(() => validatePlan(JSON.stringify(plan), e, { round: "close", bookIds }), { category: "RULE" });
});

test("past the budget the limit-ups go after the book and before any member, the lowest first, with their stocks entries", () => {
  const padded = Array.from({ length: 10 }, (_, i) => ({ symbol: `sh6011${String(i).padStart(2, "0")}`, name: `板${i}`, days: [], note: "长".repeat(4000) }));
  const input = withUps({ news: [] });
  const e = buildPlanEvidence({
    ...input, limitUps: { date: FRIDAY, stocks: padded }, stocks: new Map([...input.stocks, ...padded.map((s) => [s.symbol, { name: s.name, prevCloseCents: 1000 }])]),
  }, { budget: 60 * 1024 });
  assert.equal(e.rules.book.length, 0);
  assert.ok(e.trimmed.limitUps > 0 && e.limitUps.stocks.length > 0, JSON.stringify(e.trimmed));
  assert.equal(e.trimmed.limitUps + e.limitUps.stocks.length, 10);
  assert.equal(e.trimmed.members, undefined);
  assert.deepEqual(e.limitUps.stocks.map((s) => s.name), padded.slice(0, e.limitUps.stocks.length).map((s) => s.name));
  assert.equal("sh601109" in e.stocks, false);
  assert.ok("sh601100" in e.stocks);
  assert.equal(e.size.bytes, Buffer.byteLength(JSON.stringify(e)));
});

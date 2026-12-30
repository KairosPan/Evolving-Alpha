import test from "node:test";
import assert from "node:assert/strict";
import { createMarketBoardService } from "../market-board-service.mjs";
import { createAnswerer } from "../line-answerer.mjs";
import { createAnswerBook } from "../line-answers.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createCoreSectorService } from "../core-sector-service.mjs";
import { INDICES, INDEX_NAMES } from "../market-defaults.js";
import { getMarketSession, previousTradingDates } from "../market-calendar.mjs";

const themes = { list: () => [{ id: "robotics", name: "机器人", index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
  cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }], followers: [{ symbol: "sz002896", name: "中大力德" }, { symbol: "sz002050", name: "三花智控" }] }] };
const obs = (symbol, changePercent, closes = []) => ({ symbol, name: symbol, changePercent, status: "ok", asOfDate: "2026-12-04", bars: closes.map((close, i) => ({ date: `2026-11-${20 + i}`, close })) });
const coreSectors = { snapshot: async () => ({ date: "2026-12-04", cache: { state: "fresh" }, groups: [{ id: "robotics",
  index: { ...obs("BK1090", -0.8), name: "机器人概念" }, breadth: { up: 1, down: 2, flat: 0, valid: 3, total: 3 },
  cores: [{ ...obs("sh603278", 3.1, [10, 11, 12.1, 13.31, 14.64, 15.09]), relativePercent: 3.9 }],
  followers: [{ ...obs("sz002896", -1.9), relativePercent: -1.1 }, { ...obs("sz002050", 0.6), relativePercent: 1.4 }] }] }) };
const quoteCalls = [];
const q = (symbol, last, changePercent) => ({ symbol, name: symbol, last, changePercent, quality: "current", qualityLabel: "实时" });
const market = { quotes: async (symbols) => { quoteCalls.push(symbols); return { cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
const holdings = { view: async () => ({ positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: 0.062 }, { symbol: "sz000001", name: "平安银行", qty: 500, floatingPct: -0.043 }] }) };
const watchlist = { list: () => ({ symbols: ["sz002050", "sh600000", "sz002896"], isDefault: false }) };

test("themes list the leader first, then your own stocks in that theme; the rest go to others", async () => {
  const board = await createMarketBoardService({ themes, coreSectors, market, holdings, watchlist }).snapshot();
  const t = board.themes[0];
  // The index is the sector service's; the count is of the leader's and the followers' quotes (all +1 here).
  assert.deepEqual([t.index.changePercent, t.breadth.up, t.breadth.down], [-0.8, 3, 0]);
  assert.deepEqual(t.leaders.map((l) => [l.symbol, l.streakText, l.relativePercent, l.held]), [["sh603278", "4 连板后开板", 3.9, false]]);
  assert.deepEqual(t.yours.map((y) => [y.symbol, y.kind, y.note]), [["sz002896", "holding", "持有 1200 股，浮盈 6.2%"], ["sz002050", "watch", "自选"]]);
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind, o.note]), [["sz000001", "holding", "持有 500 股，浮亏 4.3%"], ["sh600000", "watch", "自选"]]);
  assert.equal(board.indices.length, 4);
  assert.ok(quoteCalls.every((c) => c.length <= 100));
});

test("sector data down: leaders and followers keep their quotes; the index and the streak wording go blank", async () => {
  const board = await createMarketBoardService({ themes, coreSectors: { snapshot: async () => { throw new Error("x"); } }, market, holdings, watchlist }).snapshot();
  assert.deepEqual([board.sectorState, board.themes[0].index, board.themes[0].leaders[0].last, board.themes[0].leaders[0].streakText], ["unavailable", null, 10, ""]);
  assert.deepEqual(board.themes[0].followers, [
    { symbol: "sz002896", name: "中大力德", changePercent: 1, status: "ok" },
    { symbol: "sz002050", name: "三花智控", changePercent: 1, status: "ok" },
  ]);
  assert.deepEqual(board.themes[0].breadth, { up: 3, down: 0, flat: 0, total: 3 });
});

test("quotes down: the board still comes back", async () => {
  const blank = { view: async () => ({ positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: null }] }) };
  const board = await createMarketBoardService({ themes, coreSectors, market: { quotes: async () => { throw new Error("x"); } }, holdings: blank, watchlist }).snapshot();
  assert.deepEqual([board.quoteState, board.themes[0].leaders[0].last, board.themes[0].yours[0].note], ["unavailable", null, "持有 1200 股"]);
  // Without quotes the followers show their daily bars' changes, and the count is of those and the leader's bar (+3.1).
  assert.deepEqual(board.themes[0].followers.map((f) => [f.symbol, f.changePercent, f.status]), [["sz002896", -1.9, "ok"], ["sz002050", 0.6, "ok"]]);
  assert.deepEqual(board.themes[0].breadth, { up: 2, down: 1, flat: 0, total: 3 });
});

test("followers and the up/down count follow the quotes; a follower without a usable quote keeps its daily bar's change", async () => {
  const live = { sz002896: 2.5, sz002050: -0.4, sz300718: 0 };
  const wide = { list: () => [{ ...themes.list()[0], followers: [...themes.list()[0].followers, { symbol: "sz300718", name: "长盛轴承" }] }] };
  const calls = [];
  const quoted = { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, live[s] ?? 1)) }; } };
  const board = await build({ themes: wide, market: quoted });
  assert.ok(calls.flat().includes("sz300718"), "a follower no one owns is quoted too");
  assert.deepEqual(board.themes[0].followers, [
    { symbol: "sz002896", name: "sz002896", changePercent: 2.5, status: "ok" },
    { symbol: "sz002050", name: "sz002050", changePercent: -0.4, status: "ok" },
    // The sector service has no bar for this one: its quote is all there is.
    { symbol: "sz300718", name: "长盛轴承", changePercent: 0, status: "ok" },
  ]);
  // The leader's +1 is counted with them.
  assert.deepEqual(board.themes[0].breadth, { up: 2, down: 1, flat: 1, total: 4 });

  // One quote is unusable, one is a held-over price: the first falls back to
  // Friday's bar (0.6), the second is shown and marked stale.
  const patchy = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) =>
    s === "sz002050" ? { ...q(s, null, null), quality: "missing", qualityLabel: "未返回行情" }
    : s === "sz002896" ? { ...q(s, 9.9, -3), quality: "stale", qualityLabel: "上次成功行情" }
    : q(s, 10, live[s] ?? 1)) }) };
  const mixed = await build({ themes: wide, market: patchy });
  assert.deepEqual(mixed.themes[0].followers.map((f) => [f.symbol, f.changePercent, f.status]), [["sz002896", -3, "stale"], ["sz002050", 0.6, "ok"], ["sz300718", 0, "ok"]]);
  assert.deepEqual(mixed.themes[0].breadth, { up: 2, down: 1, flat: 1, total: 4 });

  // Neither a quote nor a bar: the follower stays, with no number, and is not counted as up or down.
  const none = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.filter((s) => s !== "sz300718").map((s) => q(s, 10, live[s] ?? 1)) }) };
  const partly = await build({ themes: wide, market: none });
  assert.deepEqual(partly.themes[0].followers[2], { symbol: "sz300718", name: "长盛轴承", changePercent: null, status: "missing" });
  assert.deepEqual(partly.themes[0].breadth, { up: 2, down: 1, flat: 0, total: 4 });
});

test("the up/down count is of every stock on the list, its leaders too (the owner, 2026-12-21)", async () => {
  // The leader is down, both followers up: two up, one down, of three.
  const leaderDown = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, s === "sh603278" ? -2.1 : 1)) }) };
  assert.deepEqual((await build({ market: leaderDown })).themes[0].breadth, { up: 2, down: 1, flat: 0, total: 3 });

  // A leader with no usable quote counts its daily bar's change, as a follower does (+3.1 here).
  const leaderUnquoted = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) =>
    s === "sh603278" ? { ...q(s, null, null), quality: "missing", qualityLabel: "未返回行情" } : q(s, 10, -1)) }) };
  assert.deepEqual((await build({ market: leaderUnquoted })).themes[0].breadth, { up: 1, down: 2, flat: 0, total: 3 });

  // Neither a quote nor a bar: the leader is on the list, with no number, and is not counted as up or down.
  const noBar = { snapshot: async () => { const snap = await coreSectors.snapshot(); return { ...snap, groups: snap.groups.map((group) => ({ ...group, cores: [{ ...missingObs("sh603278"), relativePercent: null }] })) }; } };
  assert.deepEqual((await build({ market: leaderUnquoted, coreSectors: noBar })).themes[0].breadth, { up: 0, down: 2, flat: 0, total: 3 });

  // A leader listed twice, or listed again as a follower, is one stock.
  const repeated = { list: () => [{ ...themes.list()[0], cores: [...themes.list()[0].cores, { symbol: "sh603278", name: "大业股份", role: "龙头" }],
    followers: [...themes.list()[0].followers, { symbol: "sh603278", name: "大业股份" }] }] };
  assert.deepEqual((await build({ themes: repeated, market: leaderDown })).themes[0].breadth, { up: 2, down: 1, flat: 0, total: 3 });
});

// ---- beyond the brief's three: the controller's rulings and the edges ----

// No calendar day by default, so the tracks (tested on their own below) do not follow the wall clock.
const noSession = () => ({ expectedQuoteDate: null });
const build = (overrides = {}) =>
  createMarketBoardService({ themes, coreSectors, market, holdings, watchlist, getSession: noSession, ...overrides }).snapshot();
const rowsOf = (board) => [...board.indices, ...board.themes.flatMap((t) => [...t.leaders, ...t.yours]), ...board.others];

test("the whole board: every field the page reads; the index as the sector service gives it, followers by their quotes", async () => {
  const before = Date.now();
  const board = await build();
  assert.ok(Date.parse(board.servedAt) >= before && Date.parse(board.servedAt) <= Date.now());
  assert.deepEqual(Object.keys(board), ["servedAt", "session", "calendarMissing", "quoteState", "sectorState", "sectorDate", "holdingsNote", "signalsNote", "driftAlert", "indices", "themes", "others"]);
  assert.deepEqual([board.session, board.calendarMissing, board.quoteState, board.sectorState, board.sectorDate, board.holdingsNote], [{ isOpen: true }, false, "fresh", "fresh", "2026-12-04", null]);
  assert.deepEqual([board.signalsNote, board.driftAlert], [null, null], "no mode service, nothing of the plan");
  assert.deepEqual(board.indices, INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol], last: 10, changePercent: 1, quality: "current", qualityLabel: "实时" })));
  assert.deepEqual(board.themes, [{
    id: "robotics",
    name: "机器人",
    index: { name: "机器人概念", changePercent: -0.8, asOfDate: "2026-12-04" },
    breadth: { up: 3, down: 0, flat: 0, total: 3 },
    // No day, so no pool to count limit-ups in; every quote here is +1%.
    strength: { limitUps: null, topStreak: null, averageChange: 1 },
    // No identities: the leaders alone, labelled 龙头; no day, so no track.
    identities: false,
    track: null,
    ignition: null,
    catalysts: [],
    compare: null,
    members: [{ symbol: "sh603278", name: "大业股份", role: "龙头", short: "龙头", tone: "solid", leader: true, last: 10, changePercent: 1,
      quality: "current", qualityLabel: "实时", held: false, cells: [], evidence: "", gain: null, events: [] }],
    alert: null,
    // No day, so no table, no candidates, no lead and no alerts.
    line: null,
    leadBy: null,
    lead: null,
    table: null,
    candidates: [],
    candidatesNote: null,
    alerts: [],
    answer: null,
    leaders: [{ symbol: "sh603278", name: "大业股份", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", streakText: "4 连板后开板", relativePercent: 3.9, held: false }],
    yours: [
      { symbol: "sz002896", name: "中大力德", kind: "holding", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "持有 1200 股，浮盈 6.2%" },
      { symbol: "sz002050", name: "三花智控", kind: "watch", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "自选" },
    ],
    followers: [
      { symbol: "sz002896", name: "sz002896", changePercent: 1, status: "ok" },
      { symbol: "sz002050", name: "sz002050", changePercent: 1, status: "ok" },
    ],
  }]);
  assert.deepEqual(board.others, [
    { symbol: "sz000001", name: "平安银行", kind: "holding", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "持有 500 股，浮亏 4.3%" },
    // No theme names it and its quote's name is only the code, so the code stands in.
    { symbol: "sh600000", name: "sh600000", kind: "watch", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "自选" },
  ]);
});

test("only codes reach market.quotes: nothing about quantities or costs", async () => {
  const calls = [];
  const spy = { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, session: null, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
  const detailed = { view: async () => ({ ledgerError: null, cash: 81234.56, positions: [
    { symbol: "sz002896", name: "中大力德", qty: 1300, sellableQty: 1300, avgCost: 23.17, last: 24.6, floatingPct: 0.0617 },
    { symbol: "sz000001", name: "平安银行", qty: 1100, sellableQty: 400, avgCost: 11.93, last: 11.4, floatingPct: -0.0444 },
  ] }) };
  await build({ market: spy, holdings: detailed });
  // (The numbers are chosen so none is part of a code that is rightly sent.)
  assert.ok(calls.length > 0);
  for (const arg of calls) {
    assert.ok(Array.isArray(arg), "each call takes an array");
    for (const code of arg) {
      assert.equal(typeof code, "string");
      assert.match(code, /^(sh|sz)\d{6}$/);
    }
  }
  const sent = JSON.stringify(calls);
  for (const value of [1300, 1100, 400, 23.17, 24.6, 0.0617, 11.93, 11.4, -0.0444, 81234.56])
    assert.ok(!sent.includes(String(value)), `${value} must not be sent`);
  // Each code once: indices, leaders, followers, holdings, watchlist.
  assert.deepEqual(calls.flat().sort(), [...INDICES, "sh603278", "sz002896", "sz000001", "sz002050", "sh600000"].sort());
});

// 16 watched codes outside every theme: 4 indices + 1 leader + 16 watched + 2
// followers = 23 codes known at once. In groups of 20 that is two calls; then
// the held code no one else lists, in a third.
const many = { list: () => ({ symbols: Array.from({ length: 16 }, (_, i) => `sh6011${String(i).padStart(2, "0")}`), isDefault: false }) };

test("codes are asked in groups of at most the group size, each code once; by default one request holds a hundred", async () => {
  const calls = [];
  const spy = { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, session: null, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
  const board = await build({ market: spy, watchlist: many, quoteGroupSize: 20 });
  assert.deepEqual(calls.map((c) => c.length), [20, 3, 1]);
  assert.deepEqual(calls[1], ["sh601115", "sz002896", "sz002050"]);
  assert.deepEqual(calls[2], ["sz000001"]);
  assert.equal(new Set(calls.flat()).size, 24);
  assert.equal(board.others.length, 17);
  assert.ok(board.others.every((row) => row.last === 10));
  calls.length = 0;
  await build({ market: spy, watchlist: many });
  assert.deepEqual(calls.map((c) => c.length), [23, 1], "everything known up front goes out in one request");
});

// One quote response per step, in the order the groups are asked: a cache
// state, or "throw". Each response's session names its call.
const scripted = (steps) => {
  let n = 0;
  return { quotes: async (symbols) => {
    const call = n++;
    if (steps[call] === "throw") throw new Error("down");
    return { cache: { state: steps[call] }, session: { call }, quotes: symbols.map((s) => q(s, 10, 1)) };
  } };
};

test("quote state is the worst group's; the session is the first readable response's", async () => {
  // Calls 0 and 1 are the codes known up front; call 2 the held codes no one else lists.
  for (const [steps, state, session] of [
    [["fresh", "fresh", "fresh"], "fresh", { call: 0 }],
    [["fresh", "cached", "fresh"], "cached", { call: 0 }],
    [["stale", "cached", "fresh"], "stale", { call: 0 }],
    [["fresh", "fresh", "stale"], "stale", { call: 0 }],
    [["unavailable", "fresh", "fresh"], "unavailable", { call: 0 }],
    [["throw", "fresh", "fresh"], "unavailable", { call: 1 }],
    [["throw", "throw", "fresh"], "unavailable", { call: 2 }],
    [["throw", "throw", "throw"], "unavailable", null],
  ]) {
    const board = await build({ market: scripted(steps), watchlist: many, quoteGroupSize: 20 });
    assert.deepEqual([board.quoteState, board.session], [state, session], steps.join());
  }
});

test("final fix M3: calendarMissing says the quotes' session knows no quote day", async () => {
  const withSession = (session) => ({ quotes: async (symbols) => ({ cache: { state: "fresh" }, session, quotes: symbols.map((s) => q(s, 10, 1)) }) });
  for (const [session, missing] of [
    [{ status: "unknown", label: "交易日历未知", expectedQuoteDate: null, isOpen: false }, true],
    [{ status: "morning", expectedQuoteDate: "2026-12-04", isOpen: true }, false],
    [null, false],
  ]) {
    const board = await build({ market: withSession(session) });
    assert.equal(board.calendarMissing, missing, JSON.stringify(session));
  }
  // No readable quote response: no session, so nothing to say about the calendar.
  assert.equal((await build({ market: { quotes: async () => { throw new Error("down"); } } })).calendarMissing, false);
});

test("a quote group that fails or answers unavailable blanks only its own codes", async () => {
  // In groups of 20, the 23 codes known up front go out as indices, leader, the
  // watchlist, then the followers: the second group holds the last watched
  // code and the two followers (one of them held, so it has a row); the held
  // code no one else lists makes the third.
  const secondGroup = ["sh601115", "sz002896"];
  const heldGroup = ["sz000001"];
  for (const [steps, blank] of [
    [["fresh", "throw", "fresh"], secondGroup],
    [["fresh", "unavailable", "fresh"], secondGroup],
    [["fresh", "fresh", "throw"], heldGroup],
    [["fresh", "fresh", "unavailable"], heldGroup],
  ]) {
    const board = await build({ market: scripted(steps), watchlist: many, quoteGroupSize: 20 });
    assert.equal(board.quoteState, "unavailable", steps.join());
    const rows = rowsOf(board);
    assert.equal(rows.length, 4 + 1 + 1 + 17);
    for (const row of rows)
      assert.deepEqual([row.last, row.changePercent, row.quality, row.qualityLabel],
        blank.includes(row.symbol) ? [null, null, null, null] : [10, 1, "current", "实时"], `${steps} ${row.symbol}`);
  }
  // The first group failing blanks its rows (indices and leaders among them); the others keep their prices.
  const board = await build({ market: scripted(["throw", "fresh", "fresh"]), watchlist: many, quoteGroupSize: 20 });
  assert.ok([...board.indices, ...board.themes[0].leaders].every((row) => row.last === null && row.quality === null));
  assert.deepEqual(rowsOf(board).filter((row) => row.last !== null).map((row) => row.symbol).sort(), [...secondGroup, ...heldGroup].sort());
});

test("a response the board cannot read counts as a failed one", async () => {
  for (const response of [null, {}, { cache: { state: "warm" }, quotes: [] }, { cache: { state: "fresh" }, quotes: "none" }]) {
    const board = await build({ market: { quotes: async () => response } });
    assert.deepEqual([board.quoteState, board.session, board.themes[0].leaders[0].last], ["unavailable", null, null], JSON.stringify(response));
  }
  // A quotes function that throws before returning a promise is a failure too.
  const board = await build({ market: { quotes: () => { throw new RangeError("bad code"); } } });
  assert.equal(board.quoteState, "unavailable");
});

test("stale quotes keep their prices, with the quality and its label beside them", async () => {
  const stale = { quotes: async (symbols) => ({ cache: { state: "stale" }, session: null,
    quotes: symbols.map((s) => ({ ...q(s, 9.9, -1), quality: "stale", qualityLabel: "上次成功行情" })) }) };
  const board = await build({ market: stale });
  assert.equal(board.quoteState, "stale");
  const rows = rowsOf(board);
  assert.equal(rows.length, 4 + 1 + 2 + 2, "indices, leaders, yours and others all checked");
  for (const row of rows)
    assert.deepEqual([row.last, row.changePercent, row.quality, row.qualityLabel], [9.9, -1, "stale", "上次成功行情"], row.symbol);
  // Holdings notes still come from the holdings view.
  assert.equal(board.themes[0].yours[0].note, "持有 1200 股，浮盈 6.2%");
});

test("a missing or invalid quote shows no price; a code without a quote has no quality", async () => {
  const mixed = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: null, quotes: symbols.filter((s) => s !== "sh600000").map((s) =>
    s === "sh603278" ? { ...q(s, 9.9, -1), quality: "missing", qualityLabel: "未返回行情" }
    : s === "sz002896" ? { ...q(s, 9.9, -1), quality: "invalid", qualityLabel: "行情字段无效" }
    : s === "sz002050" ? { ...q(s, 9.9, null), quality: "close", qualityLabel: "收盘/休市行情" }
    : q(s, 10, 1)) }) };
  const board = await build({ market: mixed });
  const fields = (row) => [row.symbol, row.last, row.changePercent, row.quality, row.qualityLabel];
  assert.deepEqual(board.themes[0].leaders.map(fields), [["sh603278", null, null, "missing", "未返回行情"]]);
  assert.deepEqual(board.themes[0].yours.map(fields), [["sz002896", null, null, "invalid", "行情字段无效"], ["sz002050", 9.9, null, "close", "收盘/休市行情"]]);
  assert.deepEqual(board.others.map(fields), [["sz000001", 10, 1, "current", "实时"], ["sh600000", null, null, null, null]]);
});

test("index names are fixed, right even when quotes are down", async () => {
  const board = await build({ market: { quotes: async () => { throw new Error("x"); } } });
  assert.deepEqual(board.indices.map((i) => i.name), ["上证指数", "深证成指", "创业板指", "沪深300"]);
  assert.deepEqual(board.indices.map((i) => i.symbol), INDICES);
  assert.ok(board.indices.every((i) => i.last === null && i.changePercent === null && i.quality === null && i.qualityLabel === null));
});

test("holdings that cannot be read: no holdings on the board, and a short note says why", async () => {
  const broken = { view: async () => ({ ledgerError: { code: "SELL_EXCEEDS_HOLDING", message: "卖出数量超过了持有数量。" },
    positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: 0.062 }] }) };
  for (const [source, note] of [
    [{ view: async () => { throw new Error("disk"); } }, "持仓暂时读不出来。"],
    [{ view: () => { throw new Error("disk"); } }, "持仓暂时读不出来。"],
    [broken, "卖出数量超过了持有数量。"],
  ]) {
    const board = await build({ holdings: source });
    assert.equal(board.holdingsNote, note);
    assert.equal(board.themes[0].leaders[0].held, false);
    assert.deepEqual(board.themes[0].yours.map((y) => [y.symbol, y.kind]), [["sz002050", "watch"], ["sz002896", "watch"]]);
    assert.deepEqual(board.others.map((o) => [o.symbol, o.kind]), [["sh600000", "watch"]]);
  }
});

test("a damaged themes or watchlist file fails the board instead of being read around", async () => {
  const damagedThemes = { list: () => { throw new Error("themes.json 的内容不是有效的题材名单，没有改动它。"); } };
  const damagedWatch = { list: () => { throw new Error("watchlist.json 的内容不是有效的自选清单，没有改动它。"); } };
  let asked = 0;
  const counted = { quotes: async (symbols) => { asked++; return market.quotes(symbols); } };
  await assert.rejects(build({ themes: damagedThemes, market: counted }), /themes\.json/);
  await assert.rejects(build({ watchlist: damagedWatch, market: counted }), /watchlist\.json/);
  assert.equal(asked, 0, "nothing is quoted for a board that cannot be built");
});

test("holding notes: one decimal, no sign after 浮盈 / 浮亏, exactly zero is 浮盈 0.0%", async () => {
  const positions = [
    { symbol: "sz000001", name: "甲", qty: 100, floatingPct: 0 },
    { symbol: "sz000002", name: "乙", qty: 200, floatingPct: 0.1235 },
    { symbol: "sz000004", name: "丙", qty: 300, floatingPct: -0.0015 },
    { symbol: "sz000005", name: "丁", qty: 400, floatingPct: null },
    { symbol: "sz000006", name: "戊", qty: 500, floatingPct: -0.00049 },
  ];
  const board = await build({ holdings: { view: async () => ({ ledgerError: null, positions }) }, watchlist: { list: () => ({ symbols: [], isDefault: false }) } });
  assert.deepEqual(board.others.map((o) => o.note), [
    "持有 100 股，浮盈 0.0%",
    "持有 200 股，浮盈 12.4%",
    "持有 300 股，浮亏 0.2%",
    "持有 400 股",
    "持有 500 股，浮亏 0.0%",
  ]);
});

test("a code that leads one theme and follows another shows in each; yours and others never repeat a code", async () => {
  const two = { list: () => [
    { id: "a", name: "甲", index: null, cores: [{ symbol: "sz002896", name: "中大力德", role: "龙头" }], followers: [{ symbol: "sz002050", name: "三花智控", role: "跟" }] },
    { id: "b", name: "乙", index: null, cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }],
      followers: [{ symbol: "sz002050", name: "三花智控", role: "跟" }, { symbol: "sz002896", name: "中大力德", role: "跟" }] },
  ] };
  const board = await build({ themes: two, coreSectors: { snapshot: async () => ({ date: "2026-12-04", cache: { state: "fresh" }, groups: [] }) } });
  const [a, b] = board.themes;
  assert.deepEqual(a.leaders.map((l) => [l.symbol, l.held]), [["sz002896", true]]);
  assert.deepEqual(a.yours.map((y) => [y.symbol, y.kind]), [["sz002050", "watch"]]);
  assert.deepEqual(b.leaders.map((l) => [l.symbol, l.held]), [["sh603278", false]]);
  // Held and watched counts as held, once; holdings come before the watchlist.
  assert.deepEqual(b.yours.map((y) => [y.symbol, y.kind]), [["sz002896", "holding"], ["sz002050", "watch"]]);
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind]), [["sz000001", "holding"], ["sh600000", "watch"]]);
  for (const list of [a.yours, b.yours, board.others])
    assert.equal(new Set(list.map((row) => row.symbol)).size, list.length);
});

test("no themes: every owned code goes to others", async () => {
  const board = await build({ themes: { list: () => [] }, coreSectors: { snapshot: async () => ({ date: "2026-12-04", cache: { state: "fresh" }, groups: [] }) } });
  assert.deepEqual(board.themes, []);
  // Holdings in the holdings view's order, then the watchlist in its order.
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind]), [["sz002896", "holding"], ["sz000001", "holding"], ["sz002050", "watch"], ["sh600000", "watch"]]);
});

test("the sector service's own state and date pass through; a theme it does not list has its sector parts blank", async () => {
  const stale = { snapshot: async () => ({ ...(await coreSectors.snapshot()), date: "2026-12-03", cache: { state: "stale" } }) };
  const extra = { list: () => [...themes.list(), { id: "fresh-one", name: "新题材", index: null, cores: [{ symbol: "sz002242", name: "九阳股份", role: "龙头" }], followers: [] }] };
  const board = await build({ themes: extra, coreSectors: stale });
  assert.deepEqual([board.sectorState, board.sectorDate], ["stale", "2026-12-03"]);
  assert.equal(board.themes[0].leaders[0].streakText, "4 连板后开板");
  const [unknown] = board.themes.slice(1);
  assert.deepEqual([unknown.index, unknown.followers], [null, []]);
  // The count is not the sector service's: its one leader is quoted (+1).
  assert.deepEqual(unknown.breadth, { up: 1, down: 0, flat: 0, total: 1 });
  assert.deepEqual(unknown.leaders.map((l) => [l.symbol, l.last, l.streakText, l.relativePercent]), [["sz002242", 10, "", null]]);
  // A snapshot the board cannot read is the same as one that failed.
  for (const odd of [null, { date: "2026-12-04", groups: [] }, { date: "2026-12-04", cache: { state: "fresh" }, groups: "none" }]) {
    const blank = await build({ coreSectors: { snapshot: async () => odd } });
    assert.deepEqual([blank.sectorState, blank.sectorDate, blank.themes[0].index, blank.themes[0].followers.map((f) => f.changePercent)], ["unavailable", null, null, [1, 1]], JSON.stringify(odd));
  }
});

// An observation with no bar for the sector's day, as the sector service gives it.
const missingObs = (symbol, name = symbol) => ({ symbol, name, changePercent: null, status: "missing", asOfDate: null, bars: [] });

// With the sector data down the index and the streak wording are blank. The
// followers of the one theme these boards have are still listed, by their
// quotes (every quote here is +1).
const assertSectorDown = (board) => {
  assert.deepEqual([board.sectorState, board.sectorDate], ["unavailable", null]);
  assert.equal(board.themes.length, 1);
  const [theme] = board.themes;
  assert.equal(theme.index, null);
  assert.deepEqual(theme.followers.map((f) => [f.symbol, f.changePercent, f.status]), [["sz002896", 1, "ok"], ["sz002050", 1, "ok"]]);
  assert.deepEqual(theme.breadth, { up: 3, down: 0, flat: 0, total: 3 });
  for (const leader of theme.leaders) assert.deepEqual([leader.streakText, leader.relativePercent], ["", null], leader.symbol);
};

test("a sector snapshot that answers unavailable gives the sector-down shape, just like a throw", async () => {
  // What the sector service answers on an outage: no throw, every observation missing.
  const outage = { snapshot: async () => ({ date: "2026-12-04", cache: { state: "unavailable" }, groups: [{ id: "robotics",
    index: missingObs("BK1090", "机器人概念"), breadth: { up: 0, down: 0, flat: 0, valid: 0, total: 2, averageChangePercent: null },
    cores: [{ ...missingObs("sh603278"), relativePercent: null }],
    followers: [{ ...missingObs("sz002896"), relativePercent: null }, { ...missingObs("sz002050"), relativePercent: null }] }] }) };
  const board = await build({ coreSectors: outage });
  assertSectorDown(board);
  assert.equal(board.themes[0].leaders[0].last, 10, "leaders keep their quotes");

  // The real sector service on a cold cache with every daily-bar fetch failing (no network).
  const real = createCoreSectorService({
    fetchDailyBarsImpl: async () => { throw new Error("down"); },
    fetchSectorDailyBarsImpl: async () => { throw new Error("down"); },
    now: () => new Date("2026-12-04T20:00:00+08:00"),
    groups: () => themes.list(),
  });
  assert.equal((await real.snapshot({})).cache.state, "unavailable", "the real service answers, it does not throw");
  assertSectorDown(await build({ coreSectors: real }));
});

test("followers without a usable quote fall back to their daily bars: a theme whose bars are missing has no numbers, the other keeps its own", async () => {
  const two = { list: () => [...themes.list(), { id: "yang", name: "羊字辈", index: { symbol: "BK1001", name: "某板块", source: "eastmoney" },
    cores: [{ symbol: "sz002242", name: "九阳股份", role: "龙头" }], followers: [{ symbol: "sz002696", name: "百洋股份", role: "跟" }] }] };
  const partial = (yangBreadth) => ({ snapshot: async () => ({ date: "2026-12-04", cache: { state: "stale" }, groups: [
    { id: "robotics", index: missingObs("BK1090", "机器人概念"), breadth: { up: 0, down: 0, flat: 0, valid: 0, total: 2 },
      cores: [{ ...obs("sh603278", 3.1, [10, 11, 12.1, 13.31, 14.64, 15.09]), relativePercent: null }],
      // A missing follower's change is null even if a number came with it.
      followers: [{ ...missingObs("sz002896", "中大力德"), changePercent: -1.9, relativePercent: null }, { ...missingObs("sz002050", "三花智控"), relativePercent: null }] },
    { id: "yang", index: { ...obs("BK1001", 1.2), name: "某板块" }, breadth: yangBreadth,
      cores: [{ ...obs("sz002242", 2.5), relativePercent: 1.3 }], followers: [{ ...obs("sz002696", 0.7), name: "百洋股份", relativePercent: -0.5 }] },
  ] }) });
  // No follower has a usable quote here, so the daily bars are what is left.
  const noFollowerQuotes = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) =>
    ["sz002896", "sz002050", "sz002696"].includes(s) ? { ...q(s, null, null), quality: "missing", qualityLabel: "未返回行情" } : q(s, 10, 1)) }) };
  const board = await build({ themes: two, coreSectors: partial({ up: 1, down: 0, flat: 0, valid: 1, total: 1 }), market: noFollowerQuotes });
  assert.deepEqual([board.sectorState, board.sectorDate], ["stale", "2026-12-04"]);
  const [robotics, yang] = board.themes;
  // Its followers have no number; its leader's quote (+1) is all the count has.
  assert.deepEqual([robotics.index, robotics.breadth], [null, { up: 1, down: 0, flat: 0, total: 3 }]);
  assert.deepEqual(robotics.followers, [
    { symbol: "sz002896", name: "中大力德", changePercent: null, status: "missing" },
    { symbol: "sz002050", name: "三花智控", changePercent: null, status: "missing" },
  ]);
  assert.equal(robotics.leaders[0].streakText, "4 连板后开板");
  assert.deepEqual([yang.index, yang.breadth], [{ name: "某板块", changePercent: 1.2, asOfDate: "2026-12-04" }, { up: 2, down: 0, flat: 0, total: 2 }]);
  assert.deepEqual(yang.followers, [{ symbol: "sz002696", name: "百洋股份", changePercent: 0.7, status: "ok" }]);
  assert.deepEqual(yang.leaders.map((l) => [l.symbol, l.relativePercent]), [["sz002242", 1.3]]);
  // The count is of what the leader and the followers show; the sector service's own tally is not read.
  for (const valid of [undefined, "1", -1, NaN, Infinity]) {
    const odd = await build({ themes: two, coreSectors: partial({ up: 9, down: 9, flat: 9, valid, total: 9 }), market: noFollowerQuotes });
    assert.deepEqual(odd.themes[1].breadth, { up: 2, down: 0, flat: 0, total: 2 }, String(valid));
  }
});

test("a leader whose bars miss the sector's day gets no streak wording", async () => {
  const missing = { snapshot: async () => {
    const snapshot = await coreSectors.snapshot();
    snapshot.groups[0].cores[0] = { ...snapshot.groups[0].cores[0], status: "missing", asOfDate: "2026-11-25", changePercent: null, relativePercent: null };
    return snapshot;
  } };
  const board = await build({ coreSectors: missing });
  assert.deepEqual([board.themes[0].leaders[0].streakText, board.themes[0].leaders[0].relativePercent], ["", null]);
});

// ---- final fix S1: nothing waits on the holdings that need not, and the sector read is capped ----

test("final fix S1: the holdings, the sector read and the quotes of every code known up front start together", async () => {
  const started = [];
  let releaseHoldings;
  const gate = new Promise((resolve) => { releaseHoldings = resolve; });
  const slowHoldings = { view: async () => { started.push("holdings"); await gate; return holdings.view(); } };
  const sectors = { snapshot: async () => { started.push("sectors"); return coreSectors.snapshot(); } };
  const calls = [];
  const spy = { quotes: async (symbols) => { calls.push(symbols); started.push("quotes"); return market.quotes(symbols); } };
  const pending = build({ holdings: slowHoldings, coreSectors: sectors, market: spy });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...started].sort(), ["holdings", "quotes", "sectors"], "all three are out while the holdings are not in yet");
  // Indices, leaders, the watchlist and the followers (both watched here) go out at once; held codes no one else lists wait for the holdings.
  assert.deepEqual(calls, [[...INDICES, "sh603278", "sz002050", "sh600000", "sz002896"]]);
  releaseHoldings();
  const board = await pending;
  assert.deepEqual(calls.slice(1), [["sz000001"]]);
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind, o.last]), [["sz000001", "holding", 10], ["sh600000", "watch", 10]]);
  assert.equal(board.themes[0].yours[0].kind, "holding");
});

test("final fix S1: a sector read that never answers is cut off and counts as unavailable", async () => {
  const never = { snapshot: () => new Promise(() => {}) };
  let guard;
  const board = await Promise.race([
    build({ coreSectors: never, sectorTimeoutMs: 20 }),
    new Promise((resolve) => { guard = setTimeout(resolve, 2000, "still waiting"); }),
  ]);
  clearTimeout(guard);
  assert.notEqual(board, "still waiting");
  assertSectorDown(board);
  assert.equal(board.themes[0].leaders[0].last, 10, "the quotes are kept");
});

test("final fix S1: by default the sector read gets 8 seconds", async (t) => {
  // A hand clock for setTimeout / clearTimeout; setImmediate stays real.
  let now = 0, nextId = 1;
  const timers = new Map();
  for (const [name, value] of Object.entries({
    setTimeout: (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
    clearTimeout: (id) => { timers.delete(id); },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => Object.defineProperty(globalThis, name, original));
  }
  const tick = (ms) => { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now && timers.delete(id)) timer.fn(); };
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
  let board = null;
  build({ coreSectors: { snapshot: () => new Promise(() => {}) } }).then((value) => { board = value; });
  await settle();
  tick(7999); await settle();
  assert.equal(board, null);
  tick(1); await settle();
  assert.equal(board?.sectorState, "unavailable");
  // A sector read that answers in time leaves no timer behind.
  const quick = await build();
  assert.equal(quick.sectorState, "fresh");
  assert.equal(timers.size, 0);
});

test("names are passed through as data, and the quote's name fills in where no theme names a code", async () => {
  const odd = { list: () => [{ id: "x", name: "<b>机器人</b>", index: null, cores: [{ symbol: "sh603278", name: "<img src=x onerror=alert(1)>", role: "龙头" }], followers: [] }] };
  const named = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: null, quotes: symbols.map((s) => ({ ...q(s, 10, 1), name: s === "sh600000" ? "浦发银行 & <i>" : s === "sh000001" ? "SSE Composite" : s })) }) };
  const board = await build({ themes: odd, market: named });
  assert.equal(board.themes[0].name, "<b>机器人</b>");
  assert.equal(board.themes[0].leaders[0].name, "<img src=x onerror=alert(1)>");
  // Index names are the fixed ones, whatever the quote calls them.
  assert.equal(board.indices[0].name, "上证指数");
  assert.equal(board.others.find((o) => o.symbol === "sh600000").name, "浦发银行 & <i>");
});

// ---- route ----

async function start(t, options) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("GET /api/market/board answers with the board; a query or another method is refused", async (t) => {
  const fake = { servedAt: "2026-12-04T02:00:00.000Z", session: null, quoteState: "fresh", sectorState: "fresh", sectorDate: "2026-12-04", holdingsNote: null, indices: [], themes: [], others: [] };
  let calls = 0;
  const base = await start(t, { board: { snapshot: async () => { calls++; return fake; } } });
  const res = await fetch(`${base}/api/market/board`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), fake);
  const query = await fetch(`${base}/api/market/board?date=2026-12-04`);
  assert.equal(query.status, 400);
  assert.equal((await query.json()).error.code, "INVALID_REQUEST");
  for (const method of ["POST", "HEAD"]) {
    const other = await fetch(`${base}/api/market/board`, { method });
    assert.equal(other.status, 405, method);
    assert.equal(other.headers.get("allow"), "GET", method);
  }
  assert.equal(calls, 1);
});

// ---- the plan's signals and the drift alert, from the mode service ----

// The mode service as the board sees it: codes to quote, and rows built from the board's own quotes.
function planned({ symbols = ["sz002050", "sh600010"], alert = null } = {}) {
  const asked = [];
  return {
    asked,
    boardSignals: async () => ({
      symbols,
      rows: (quoteOf) => symbols.map((symbol, i) => {
        const quote = quoteOf(symbol);
        return { symbol, name: quote?.name ?? symbol, kind: "signal", last: quote?.last ?? null, changePercent: quote?.changePercent ?? null, quality: quote?.quality ?? null, qualityLabel: quote?.qualityLabel ?? null,
          playbook: "核心分歧后的日线修复", condition: "不高于 12.60", note: i ? "这个模式不做" : "价格合适，低于上限 4.4%" };
      }),
    }),
    driftAlert: async (changePercent) => { asked.push(changePercent); return alert; },
  };
}

test("the plan's signals are quoted in the board's one request, and listed first: under their theme, or with the rest", async () => {
  const calls = [];
  const quoted = { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
  const board = await build({ market: quoted, mode: planned() });
  assert.equal(calls.length, 2, "the board's request, and the one for held codes nothing else lists");
  assert.ok(calls[0].includes("sh600010") && calls[0].includes("sz002050"));
  assert.deepEqual(board.themes[0].yours.map((y) => [y.symbol, y.kind]), [["sz002050", "signal"], ["sz002896", "holding"], ["sz002050", "watch"]]);
  assert.deepEqual(board.themes[0].yours[0], {
    symbol: "sz002050", name: "三花智控", kind: "signal", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时",
    playbook: "核心分歧后的日线修复", condition: "不高于 12.60", note: "价格合适，低于上限 4.4%",
  });
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind, o.note]), [["sh600010", "signal", "这个模式不做"], ["sz000001", "holding", "持有 500 股，浮亏 4.3%"], ["sh600000", "watch", "自选"]]);
  assert.equal(board.signalsNote, null);
});

test("a signal on a theme's leader is listed under that theme too", async () => {
  const board = await build({ mode: planned({ symbols: ["sh603278"] }) });
  assert.deepEqual(board.themes[0].yours.map((y) => [y.symbol, y.kind]), [["sh603278", "signal"], ["sz002896", "holding"], ["sz002050", "watch"]]);
  assert.equal(board.themes[0].yours[0].name, "大业股份");
  assert.deepEqual(board.others.map((o) => o.kind), ["holding", "watch"]);
});

test("the drift alert is asked with the Shanghai index's change, and passed on as answered", async () => {
  const alert = { changePercent: -1.8, threshold: -1.5, mode: "REPAIR", modeName: "修复" };
  const falling = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, s === "sh000001" ? -1.8 : 1)) }) };
  const mode = planned({ alert });
  const board = await build({ market: falling, mode });
  assert.deepEqual(mode.asked, [-1.8]);
  assert.deepEqual(board.driftAlert, alert);
  // Without the index's change there is nothing to ask about.
  const blind = planned({ alert });
  const down = await build({ market: { quotes: async () => { throw new Error("x"); } }, mode: blind });
  assert.deepEqual([blind.asked, down.driftAlert], [[null], alert], "the mode service decides; it answers null for no number");
});

test("only a timely quote of the index is asked about: a stale or missing one is no number", async () => {
  for (const quality of ["stale", "missing", "invalid"]) {
    const old = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => ({ ...q(s, 10, -2.4), quality, qualityLabel: "x" })) }) };
    const mode = planned();
    await build({ market: old, mode });
    assert.deepEqual(mode.asked, [null], quality);
  }
  // The lunch break's and the close's own quote is today's: it counts.
  const closed = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: false }, quotes: symbols.map((s) => ({ ...q(s, 10, -2.4), quality: "close", qualityLabel: "收盘/休市行情" })) }) };
  const mode = planned();
  await build({ market: closed, mode });
  assert.deepEqual(mode.asked, [-2.4]);
});

test("the board does not wait for the plan's signals before it starts its own reads", async () => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const started = [];
  const slow = { boardSignals: async () => { await waiting; return { symbols: [], rows: () => [] }; }, driftAlert: async () => null };
  const sectors = { snapshot: async (...args) => { started.push("sectors"); return coreSectors.snapshot(...args); } };
  const held = { view: async () => { started.push("holdings"); return holdings.view(); } };
  const board = build({ coreSectors: sectors, holdings: held, mode: slow });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), ["holdings", "sectors"]);
  release();
  assert.equal((await board).themes.length, 1);
});

test("a mode service that fails leaves the board whole and says the signals could not be read", async () => {
  const broken = { boardSignals: async () => { throw new Error("corrections.jsonl unreadable"); }, driftAlert: async () => { throw new Error("x"); } };
  const board = await build({ mode: broken });
  assert.equal(board.signalsNote, "今天的信号暂时读不出来。");
  assert.equal(board.driftAlert, null);
  assert.deepEqual(board.themes[0].yours.map((y) => y.kind), ["holding", "watch"]);
  assert.deepEqual(board.others.map((o) => o.kind), ["holding", "watch"]);
  // Rows that cannot be built are the same failure.
  const halfway = { boardSignals: async () => ({ symbols: [], rows: () => { throw new Error("x"); } }), driftAlert: async () => null };
  assert.equal((await build({ mode: halfway })).signalsNote, "今天的信号暂时读不出来。");
});

test("a board that cannot be built answers with the server's 5xx shape", async (t) => {
  const base = await start(t, { board: { snapshot: async () => { throw new Error("themes.json 的内容不是有效的题材名单，没有改动它。"); } } });
  const res = await fetch(`${base}/api/market/board`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
});

test("without an injected board the route builds one from the server's own services", async (t) => {
  // Today's pool and the closed days' pools are the server's own too: stand-ins here, so nothing is asked of the sources.
  const filled = [];
  const strongest = { snapshot: async () => ({ date: null, state: "unavailable", groups: [] }) };
  const roleDays = { fill: (dates) => { filled.push(dates); }, days: () => new Map() };
  const base = await start(t, { market, coreSectors, holdings, watchlist, themes, strongest, roleDays });
  const res = await fetch(`${base}/api/market/board`);
  assert.equal(res.status, 200);
  const board = await res.json();
  assert.deepEqual(board.themes[0].yours.map((y) => [y.symbol, y.kind]), [["sz002896", "holding"], ["sz002050", "watch"]]);
  assert.deepEqual(board.others.map((o) => o.symbol), ["sz000001", "sh600000"]);
  assert.equal(filled.length, 1, "the board asks the day book for the closed days of its window");
});

test("the route's board takes each theme's line from the lines ledger, merges followed, with its tags", async (t) => {
  const roleDays = { fill: () => {}, days: () => new Map() };
  const state = {
    lines: new Map([["L1", { id: "L1", name: "旧线", mergedInto: "L2" }], ["L2", { id: "L2", name: "机器人", mergedInto: null }]]),
    tags: new Map([["人形机器人", { tag: "人形机器人", lineId: "L1" }], ["减速器", { tag: "减速器", lineId: "L2" }], ["别的", { tag: "别的", lineId: "L3" }]]),
    themes: new Map([["robotics", { lineId: "L1", owner: true }]]),
  };
  const strongest = { snapshot: async () => ({ date: null, state: "unavailable", groups: [] }) };
  const base = await start(t, { market, coreSectors, holdings, watchlist, themes, strongest, roleDays, lines: { state: () => state },
    now: () => new Date("2026-12-14T07:30:00Z") });
  const board = await (await fetch(`${base}/api/market/board`)).json();
  assert.deepEqual(board.themes[0].line, { id: "L2", name: "机器人" });
  const unreadable = await start(t, { market, coreSectors, holdings, watchlist, themes, strongest, roleDays, lines: { state: () => { throw new Error("x"); } },
    now: () => new Date("2026-12-14T07:30:00Z") });
  assert.equal((await (await fetch(`${unreadable}/api/market/board`)).json()).themes[0].line, null);
});

// ---- identities and tracks ----

test("a theme with identities lists every member with its track; today from the pool and the quote; a broken 龙 is asked about", async () => {
  const roleThemes = { list: () => [{ id: "quantum", name: "量子科技", index: null, reasonWords: ["量子"],
    ignition: { date: "2026-12-09", driver: "当天题材自己的消息" }, catalysts: [{ date: "2026-12-10", text: "后面的消息" }],
    cores: [{ symbol: "sz002268", name: "电科网安", role: "总龙" }],
    followers: [{ symbol: "sz002017", name: "东信和平", role: "补涨龙，12-09 分歧日首板" }, { symbol: "sh603232", name: "格尔软件", role: "前龙头，被卡位" }, { symbol: "sh600198", name: "大唐电信", role: "同题材观察" }] },
    // A theme the daily review added: its leader is 领涨, not 龙头.
    { id: "auto-20261211-01", name: "通用设备", index: null, cores: [{ symbol: "sh600000", name: "甲", role: "领涨" }], followers: [] }] };
  // 12-11 is kept with the source's reasons: 东信和平's third board, and one of the theme's off the list on its second, sealed later.
  const kept = new Map([["2026-12-11", { up: {
    sz002017: { s: 3, b: 0, f: 100000, l: 100000, t: "换手板", n: "东信和平", r: "量子密码迁移+eSIM" },
    sz000003: { s: 2, b: 0, f: 110000, l: 110000, t: "换手板", n: "丙", r: "量子科技+AI应用" },
    sz000004: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "丁", r: "机器人" },
  }, broken: [], down: [], totals: { up: 57, broken: 20, down: 5 }, truncated: false, reasons: true }]]);
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  // Closes: 东信和平 seals 12-09 to 12-11; the others drift.
  const closes = (symbol) => {
    let close = 10;
    return dates.map((date) => {
      close = symbol === "sz002017" && date >= "2026-12-09" ? Math.round(close * 110) / 100 : Math.round(close * 101) / 100;
      return { date, close, volumeShares: 1000 };
    });
  };
  const sectors = { snapshot: async () => ({ date: "2026-12-11", cache: { state: "fresh" }, groups: [{ id: "quantum", index: null,
    cores: [{ ...obs("sz002268", 1), bars: closes("sz002268") }],
    followers: [{ ...obs("sz002017", 1), bars: closes("sz002017") }, { ...obs("sh603232", 1), bars: closes("sh603232") }] }] }) };
  const last = (symbol) => closes(symbol).at(-1).close;
  const quoted = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: false }, quotes: symbols.map((symbol) => {
    const previousClose = symbol === "sz002268" ? last(symbol) : symbol === "sz002017" ? last(symbol) : 10;
    const limit = Math.round(previousClose * 110) / 100;
    // 电科网安 seals today; 东信和平 does not.
    const price = symbol === "sz002268" ? limit : previousClose;
    return { ...q(symbol, price, 0), previousClose, open: previousClose, high: price, low: previousClose, quality: "close" };
  }) }) };
  const pool = { date: "2026-12-14", state: "ok", groups: [{ members: [{ symbol: "sz002268", streak: 1, brokenCount: 1, firstSealTime: 93000, lastSealTime: 101500, turnoverPercent: 8.5, sealAmount: 2.5e8, floatCap: 4e9 }] }] };
  const filled = [];
  const board = await build({
    themes: roleThemes, coreSectors: sectors, market: quoted,
    holdings: { view: async () => ({ positions: [{ symbol: "sz002017", name: "东信和平", qty: 100, floatingPct: 0.01 }] }) },
    strongest: { snapshot: async () => pool },
    dayBook: { fill: (days) => { filled.push(days); }, days: () => kept },
    stageOf: (date) => (date === "2026-12-14" ? "退潮" : date === "2026-12-10" ? " " : null),
    now: () => new Date("2026-12-14T15:30:00+08:00"), getSession: () => ({ date: "2026-12-14", expectedQuoteDate: "2026-12-14", status: "postmarket", isOpen: false }),
  });
  const theme = board.themes[0];
  assert.equal(theme.identities, true);
  assert.deepEqual(theme.track, { dates: [...dates, "2026-12-14"], live: false });
  // A follower left at the default role has no label.
  assert.deepEqual(theme.members.map((m) => [m.name, m.short, m.tone, m.leader]), [["电科网安", "总龙", "solid", true], ["东信和平", "补涨龙", "line", false], ["格尔软件", "前龙头", "plain", false], ["大唐电信", "", "plain", false]]);
  assert.deepEqual(theme.members[1].cells.slice(-4), [{ k: "up", n: 1 }, { k: "up", n: 2 }, { k: "up", n: 3 }, { k: "none" }]);
  assert.equal(theme.members[0].evidence, "首板，09:30 首封，炸 1 次");
  // Today's turnover and seal amount come off the pool entry into the table's last row.
  const column = theme.table.columns.findIndex((c) => c.symbol === "sz002268");
  const todayCell = theme.table.rows.at(-1).cells[column];
  assert.deepEqual([todayCell.k, todayCell.turnover, todayCell.seal], ["up", 8.5, 2.5e8]);
  assert.equal(theme.members[1].evidence, "3 连板后今天断板");
  // The theme's ignition day and what came after pass through; every gain is counted from the close before that day:
  // three boards and a flat day; three days of +1% and a board today.
  assert.deepEqual([theme.ignition, theme.catalysts], [{ date: "2026-12-09", driver: "当天题材自己的消息" }, [{ date: "2026-12-10", text: "后面的消息" }]]);
  assert.deepEqual([theme.members[1].gain.since, Math.round(theme.members[1].gain.percent * 10) / 10], ["2026-12-09", 33.1]);
  assert.deepEqual([theme.members[0].gain.since, Math.round(theme.members[0].gain.percent * 10) / 10], ["2026-12-09", 13.4]);
  assert.equal(theme.members[3].gain, null, "no daily closes: no gain");
  assert.equal(theme.members[1].events.find((e) => e.name === "涨幅第一")?.fact, "12-09 起爆以来 +10.0%，名单里最大");
  // The broken run is read by the stage the mode tab closed the day with.
  assert.deepEqual(theme.members[1].events.find((e) => e.name === "断板" && e.date === "2026-12-14"),
    { name: "断板", kind: "broke", id: "2026-12-14|sz002017|broke", date: "2026-12-14", fact: "3 连板后断板，全天没碰板，收 0.0%；模式栏那天判退潮", para: "P0403" });
  // 12-11 has the day's reasons: it is compared among the theme's limit-ups, on and off the list; the other days within the list.
  assert.deepEqual(theme.compare, { words: ["量子"], listOnly: [...dates.slice(0, -1), "2026-12-14"] });
  // Height first: its third board is the highest of the theme's two limit-ups that day.
  assert.equal(theme.members[1].events.find((e) => e.name === "身位最高")?.fact, "3 板 10:00 封板；同题材 2 只涨停里身位最高（名单里 1 只）");
  const added = board.themes[1];
  assert.deepEqual([added.identities, added.compare, added.members.map((m) => [m.name, m.short, m.tone])], [false, null, [["甲", "领涨", "plain"]]]);
  // A theme without an ignition day has none to show, and no gains.
  assert.deepEqual([added.ignition, added.catalysts, added.members[0].gain], [null, [], null]);
  // A held member says so on its row and is not listed again as the owner's.
  assert.equal(theme.members[1].held, true);
  assert.deepEqual(theme.yours, []);
  assert.deepEqual(theme.alert, { symbol: "sz002017", name: "东信和平", short: "补涨龙", date: "2026-12-14", live: false });
  // After 15:10 the day is over: all forty days of the table are asked for.
  assert.deepEqual(filled, [[...previousTradingDates("2026-12-14", 39).reverse(), "2026-12-14"]]);
  assert.deepEqual(filled[0].slice(-11), [...dates, "2026-12-14"]);
});

// Characterization of the missing gain (stage 2B task 0): this pins what the code does today, it is not a statement of what it should do.
// A member's gain needs today's close. Today's close is the quote's last price only for a timely quote (current, close);
// otherwise it is today's daily bar, and after the close that bar is not in the cache yet. With neither, the gain is blank
// for that member alone (role-tracks.mjs daysOf: `close = live ? quote.last : daily?.bar.close ?? null`, then `day.gain` needs a finite close).
test("gain is null when the close is neither quoted nor in the bars", async () => {
  const roleThemes = { list: () => [{ id: "quantum", name: "量子科技", index: null, reasonWords: ["量子"],
    ignition: { date: "2026-12-09", driver: "当天题材自己的消息" },
    cores: [{ symbol: "sz002268", name: "电科网安", role: "总龙" }],
    followers: [{ symbol: "sz002017", name: "东信和平", role: "补涨龙" }] }] };
  // Daily bars stop at 12-11: the close of 12-14 has not been read into the cache.
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  const bars = dates.map((date, i) => ({ date, close: 10 + i, volumeShares: 1000 }));
  const sectors = { snapshot: async () => ({ date: "2026-12-11", cache: { state: "fresh" }, groups: [{ id: "quantum", index: null,
    cores: [{ ...obs("sz002268", 1), bars }], followers: [{ ...obs("sz002017", 1), bars }] }] }) };
  const boardWith = (quality) => build({
    themes: roleThemes, coreSectors: sectors,
    market: { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: false }, quotes: symbols.map((symbol) => (
      { ...q(symbol, 25, 0), previousClose: 20, open: 20, high: 25, low: 20, quality, qualityLabel: quality })) }) },
    strongest: { snapshot: async () => ({ date: "2026-12-14", state: "ok", groups: [] }) },
    dayBook: { fill: () => {}, days: () => new Map() },
    now: () => new Date("2026-12-14T15:30:00+08:00"), getSession: () => ({ date: "2026-12-14", expectedQuoteDate: "2026-12-14", status: "postmarket", isOpen: false }),
  });
  // Control: a timely quote gives today's close, so the gain is counted from the close before the ignition day (12-08: 16).
  const timely = (await boardWith("close")).themes[0].members;
  assert.deepEqual(timely.map((m) => [m.gain.since, m.gain.percent]), [["2026-12-09", 56.25], ["2026-12-09", 56.25]]);
  // A quote whose quality is not timely, and no bar for today: the member has a price but no gain.
  const late = (await boardWith("stale")).themes[0].members;
  assert.deepEqual(late.map((m) => m.gain), [null, null]);
});

test("during the session today is not asked for, and a pool of another day is no pool", async () => {
  const filled = [];
  const board = await build({
    strongest: { snapshot: async () => ({ date: "2026-12-11", state: "ok", groups: [] }) },
    dayBook: { fill: (days) => { filled.push(days); }, days: () => new Map() },
    now: () => new Date("2026-12-14T10:00:00+08:00"), getSession: () => ({ date: "2026-12-14", expectedQuoteDate: "2026-12-14", status: "morning", isOpen: true }),
  });
  assert.equal(filled[0].length, 39);
  assert.equal(filled[0].at(-1), "2026-12-11");
  assert.deepEqual(board.themes[0].track.live, true);
  assert.equal(board.themes[0].identities, false);
  assert.deepEqual(board.themes[0].members.map((m) => m.symbol), ["sh603278"]);
});

// ---- the board table, candidate ignition days, the rule's lead and the session's alerts ----

const QUANTUM_NO_IGNITION = { id: "quantum", name: "量子科技", index: null, reasonWords: ["量子"],
  cores: [{ symbol: "sz002268", name: "电科网安", role: "总龙" }],
  followers: [{ symbol: "sh603232", name: "格尔软件", role: "前龙头" }, { symbol: "sz003029", name: "吉大正元", role: "跟风" }] };
// How many of the theme's limit-ups each day: five quiet days, then 11-27 one (on a day of 413), 11-30 four, … 12-03 fourteen.
const QUANTUM_COUNTS = { "2026-11-20": 0, "2026-11-23": 0, "2026-11-24": 0, "2026-11-25": 0, "2026-11-26": 0, "2026-11-27": 1, "2026-11-30": 4,
  "2026-12-01": 1, "2026-12-02": 2, "2026-12-03": 14, "2026-12-04": 10, "2026-12-07": 8, "2026-12-08": 6, "2026-12-09": 5, "2026-12-10": 4, "2026-12-11": 3, "2026-12-14": 3 };
const dayRecord = (up, totals = { up: 60, broken: 10, down: 5 }) => ({ up, broken: [], down: [], totals, truncated: false, reasons: true });
const QUANTUM_RECORDS = new Map(Object.entries(QUANTUM_COUNTS).map(([date, count]) => {
  const up = { sz000004: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "丁", r: "机器人" } };
  for (let i = 0; i < count; i += 1)
    up[`sz30${String(i).padStart(4, "0")}`] = { s: 1, b: 0, f: 93100 + i, l: 93100 + i, t: "换手板", n: `量子股${i}`, r: "抗量子密码+信创" };
  return [date, dayRecord(up, date === "2026-11-27" ? { up: 413, broken: 30, down: 2 } : undefined)];
}));
// A theme the agent made: no identity of the book, so its leaders are 领涨.
const AUTO_THEME = { id: "line-L2", name: "通用设备", index: null, reasonWords: ["通用设备"],
  cores: [{ symbol: "sh600001", name: "甲", role: "领涨" }, { symbol: "sh600002", name: "乙", role: "领涨" }], followers: [] };
const AUTO_RECORDS = new Map([
  ["2026-12-11", dayRecord({ sh600001: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "甲", r: "通用设备" } })],
  ["2026-12-14", dayRecord({ sh600001: { s: 2, b: 0, f: 100000, l: 100000, t: "换手板", n: "甲", r: "通用设备" },
    sh600002: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "乙", r: "通用设备" } })],
]);
const noGroups = { snapshot: async () => ({ date: "2026-12-14", cache: { state: "fresh" }, groups: [] }) };
// A board on the real trading calendar, its clock fixed at `now`, the day records given.
function setup({ themes: list, records = new Map(), now, headlines = null, lineOf = null, onFill = () => {}, ...rest }) {
  const service = createMarketBoardService({
    themes: { list: () => list }, coreSectors: noGroups, market, holdings, watchlist,
    dayBook: { days: () => records, fill: (dates) => onFill(dates) },
    now: () => new Date(now), getSession: getMarketSession, headlines, lineOf, ...rest,
  });
  return { service };
}
// 电科网安 (总龙) sealed on 12-14; today (12-15) it has not.
async function snapshotOf({ poolDate, quotesStale = false, now }) {
  const records = new Map([["2026-12-14", dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })]]);
  const quoted = { quotes: async (symbols) => ({ cache: { state: quotesStale ? "stale" : "fresh" }, session: { isOpen: true }, quotes: symbols.map((symbol) => ({
    ...q(symbol, 10, 0), previousClose: 10, open: 10, high: 10, low: 10, quality: quotesStale ? "stale" : "current" })) }) };
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records, now, market: quoted,
    strongest: { snapshot: async () => ({ date: poolDate, state: "ok", groups: [{ members: [] }] }) } });
  return service.snapshot();
}

test("a theme without an ignition day is given candidate days with the day's headlines, and a table from its round's first day", async () => {
  const asked = [];
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    headlines: (query) => { asked.push(query); return [{ id: "x", time: "2026-11-29 20:00", title: "抗量子密码研究组成立", url: "https://example.test/1" }]; } });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates.map((c) => [c.date, c.lineUp, c.why]), [["2026-11-30", 4, "first"], ["2026-12-03", 14, "jump"]]);
  assert.deepEqual(theme.candidates[0].headlines, [{ time: "2026-11-29 20:00", title: "抗量子密码研究组成立", url: "https://example.test/1" }]);
  assert.deepEqual(asked[0].dates, ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.equal(asked[0].max, 5);
  assert.equal(asked[0].newest, true, "the nearest headlines to the day, not the oldest");
  assert.ok(asked[0].words.includes("量子"));
  assert.ok(asked[0].words.includes("量子股0"), "the names of the line's limit-ups that day");
  assert.equal(new Set(asked[0].words).size, asked[0].words.length);
  assert.equal(theme.candidatesNote, null);
  assert.equal(theme.table.from, "2026-11-27", "the round's first day: the first limit-up after five quiet days");
  assert.equal(theme.table.rows[0].date, "2026-11-27");
  assert.equal(theme.line, null);
});

test("a theme with an ignition day has no candidates, and its table starts on that day", async () => {
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, ignition: { date: "2026-11-30", driver: "抗量子密码" } }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates, []);
  assert.equal(theme.candidatesNote, null);
  assert.equal(theme.table.from, "2026-11-30");
  assert.equal(theme.table.rows.at(-1).date, "2026-12-14");
  assert.deepEqual(theme.table.columns, [
    { symbol: "sz002268", name: "电科网安", short: "总龙" }, { symbol: "sh603232", name: "格尔软件", short: "前龙头" }, { symbol: "sz003029", name: "吉大正元", short: "跟风" }]);
  assert.equal(theme.table.rows[0].cells.length, 3);
  assert.deepEqual([theme.leadBy, theme.lead], ["owner", { symbol: "sz002268", name: "电科网安" }]);
});

test("a theme with no words and no line tags cannot count its own limit-ups, and says so", async () => {
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, reasonWords: undefined }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates, []);
  assert.equal(theme.candidatesNote, "这个题材还没有关键词和标签，数不出它自己的涨停。");
});

test("a round with no day of three limit-ups has no candidates, and says so", async () => {
  const thin = new Map([...QUANTUM_RECORDS].map(([date, record]) => [date, { ...record,
    up: Object.fromEntries(Object.entries(record.up).filter(([symbol]) => symbol === "sz000004" || symbol === "sz300000")) }]));
  // Every day of the forty kept: nothing is still being filled.
  const full = new Map([...previousTradingDates("2026-12-14", 39), "2026-12-14"].map((date) => [date, thin.get(date) ?? dayRecord({})]));
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: full, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates, []);
  assert.equal(theme.candidatesNote, "这一轮还没有哪天涨停满 3 家。");
});

test("days still to be filled are said, with the day the records reach back to", async () => {
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: new Map([...QUANTUM_RECORDS].filter(([date]) => date >= "2026-12-09")), now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  // 12-09 on: five, four, three, three — the first is a candidate. Drop the counts below three to see the note.
  assert.equal(theme.candidates[0].date, "2026-12-09");
  const sparse = new Map([["2026-12-11", dayRecord({})], ["2026-12-14", dayRecord({})]]);
  const empty = (await setup({ themes: [QUANTUM_NO_IGNITION], records: sparse, now: "2026-12-14T07:30:00Z" }).service.snapshot()).themes[0];
  assert.equal(empty.candidatesNote, "逐日记录还在回补，已补到 2026-12-11。");
});

test("the line's tags count as the theme's words; the days are filled forty back", async () => {
  const filled = [];
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, reasonWords: undefined }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    lineOf: () => ({ id: "L1", name: "量子科技", tagKeys: new Set(["抗量子密码"]), tags: ["抗量子密码"] }), onFill: (dates) => filled.push(dates) });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.line, { id: "L1", name: "量子科技" });
  assert.equal(theme.candidates[0].date, "2026-11-30");
  assert.equal(filled[0].length, 40);
  assert.equal(filled[0].at(-1), "2026-12-14");
  // The tracks still draw eleven days.
  assert.equal(theme.track.dates.length, 11);
  assert.deepEqual(theme.compare.words, ["抗量子密码"]);
});

test("a line that cannot be read is no line", async () => {
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    lineOf: () => { throw new Error("x"); }, headlines: () => { throw new Error("y"); } });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.line, null);
  assert.deepEqual(theme.candidates[0].headlines, []);
});

test("with no identity set the lead is the rule's: the highest board, and it is said to be the rule's", async () => {
  const { service } = setup({ themes: [AUTO_THEME], records: AUTO_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.leadBy, "rule");
  assert.deepEqual(theme.lead, { symbol: "sh600001", name: "甲" });
});

test("an adopted 活口 shows on the board", async () => {
  // The owner's theme: its leader left at 龙头 (the default), a follower adopted as 活口, another left at the default.
  const theme = { id: "quantum", name: "量子科技", index: null, reasonWords: ["量子"],
    cores: [{ symbol: "sz002268", name: "电科网安", role: "龙头" }],
    followers: [{ symbol: "sh603232", name: "格尔软件", role: "活口" }, { symbol: "sz003029", name: "吉大正元", role: "同题材观察" }] };
  const { service } = setup({ themes: [theme], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" });
  const shown = (await service.snapshot()).themes[0];
  assert.equal(shown.identities, true);
  assert.deepEqual(shown.members.map((m) => [m.name, m.short]), [["电科网安", "龙头"], ["格尔软件", "活口"], ["吉大正元", ""]]);
  // So does one adopted as 淘汰, and a 龙头 adopted on a follower.
  for (const role of ["淘汰", "龙头"]) {
    const adopted = { ...theme, followers: [{ ...theme.followers[0], role }, theme.followers[1]] };
    const board = (await setup({ themes: [adopted], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" }).service.snapshot()).themes[0];
    assert.deepEqual([board.identities, board.members.map((m) => m.short)], [true, ["龙头", role, ""]], role);
  }
});

test("an adopted 龙头 on an agent theme shows", async () => {
  // The agent's theme: its leaders are 领涨 by default; the owner adopted 龙头 for 甲.
  const adopted = { ...AUTO_THEME, cores: [{ ...AUTO_THEME.cores[0], role: "龙头" }, AUTO_THEME.cores[1]] };
  const { service } = setup({ themes: [adopted], records: AUTO_RECORDS, now: "2026-12-14T07:30:00Z" });
  const shown = (await service.snapshot()).themes[0];
  assert.equal(shown.identities, true);
  assert.deepEqual(shown.members.map((m) => [m.name, m.short]), [["甲", "龙头"], ["乙", "领涨"]]);
  // Nobody adopted anything: as before, both 领涨 and no identities.
  const plain = (await setup({ themes: [AUTO_THEME], records: AUTO_RECORDS, now: "2026-12-14T07:30:00Z" }).service.snapshot()).themes[0];
  assert.deepEqual([plain.identities, plain.members.map((m) => m.short)], [false, ["领涨", "领涨"]]);
});

test("no limit-up on the last day and no 总龙: no lead", async () => {
  const { service } = setup({ themes: [AUTO_THEME], records: new Map([["2026-12-11", AUTO_RECORDS.get("2026-12-11")]]), now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual([theme.leadBy, theme.lead], [null, null]);
});

// A theme nobody gave identities whose list went stale: its stored leader 甲 broke its run, and a
// follower (乙, its role a dated note, no identity) kept sealing. 丙 follows and leads nothing.
const DRIFTED_THEME = { id: "auto-20261215-02", name: "人形机器人", index: null, reasonWords: ["机器人"],
  cores: [{ symbol: "sh600001", name: "甲", role: "领涨" }],
  followers: [{ symbol: "sh600002", name: "乙", role: "12-11 首板，09:30 封" }, { symbol: "sh600003", name: "丙", role: "同题材观察" }] };
const sealedOn = (s, name) => ({ s, b: 0, f: 93000, l: 93000, t: "换手板", n: name, r: "机器人" });
const DRIFTED_RECORDS = new Map([
  ["2026-12-10", dayRecord({ sh600001: sealedOn(1, "甲") })],
  ["2026-12-11", dayRecord({ sh600001: sealedOn(2, "甲"), sh600002: sealedOn(1, "乙") })],
  ["2026-12-14", dayRecord({ sh600002: sealedOn(2, "乙") })],
]);

test("without identities a follower that leads on the last day is listed after the leaders, as the rule's lead", async () => {
  const { service } = setup({ themes: [DRIFTED_THEME], records: DRIFTED_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.identities, false);
  assert.deepEqual([theme.leadBy, theme.lead], ["rule", { symbol: "sh600002", name: "乙" }]);
  // 丙 leads nothing: it stays off the rows, counted among the followers as before.
  assert.deepEqual(theme.members.map((m) => [m.name, m.leader]), [["甲", true], ["乙", false]]);
  assert.deepEqual(theme.members[1].cells.slice(-2), [{ k: "up", n: 1 }, { k: "up", n: 2 }]);
  assert.deepEqual(theme.followers.map((f) => f.symbol), ["sh600002", "sh600003"]);
  // It is a column of the day-by-day table too.
  assert.deepEqual(theme.table.columns.map((c) => c.name), ["甲", "乙"]);
});

test("during the session the lead is taken from today's pool among every member, followers too", async () => {
  // 12-15, 11:00: 乙 is in today's pool on its third board; 甲, the stored leader, is not.
  const pool = { date: "2026-12-15", state: "ok", groups: [{ members: [
    { symbol: "sh600002", streak: 3, brokenCount: 0, firstSealTime: 93000, lastSealTime: 93000, turnoverPercent: 2.1, sealAmount: 9e7, floatCap: 2e10 }] }] };
  const { service } = setup({ themes: [DRIFTED_THEME], records: DRIFTED_RECORDS, now: "2026-12-15T03:00:00Z", strongest: { snapshot: async () => pool } });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.track.live, true);
  assert.deepEqual([theme.leadBy, theme.lead], ["rule", { symbol: "sh600002", name: "乙" }]);
  assert.deepEqual(theme.members.map((m) => m.name), ["甲", "乙"]);
  assert.deepEqual(theme.members[1].cells.at(-1), { k: "up", n: 3 });
});

test("without identities a follower that seals below a leader's board is not listed", async () => {
  // 12-11: 甲 on its second board, 乙 on its first. The lead is 甲, a leader; 乙 stays among the followers.
  const { service } = setup({ themes: [DRIFTED_THEME], records: new Map([...DRIFTED_RECORDS].filter(([date]) => date <= "2026-12-11")), now: "2026-12-11T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual([theme.leadBy, theme.lead], ["rule", { symbol: "sh600001", name: "甲" }]);
  assert.deepEqual(theme.members.map((m) => m.name), ["甲"]);
});

test("alerts are given only when today's facts are today's", async () => {
  const fresh = await snapshotOf({ poolDate: "2026-12-15", now: "2026-12-15T03:00:00Z" });   // 盘中，总龙今天没封板
  assert.equal(fresh.themes[0].alerts[0].kind, "dragonBroke");
  const stale = await snapshotOf({ poolDate: "2026-12-14", quotesStale: true, now: "2026-12-15T01:20:00Z" });
  assert.deepEqual(stale.themes[0].alerts, []);
});

test("a core the owner calls 淘汰 is still told of at the limit-down", async () => {
  // The owner's robot theme of 2026-12-23: a 前龙头 among the followers, so the cores are no longer the default 龙头.
  const theme = { id: "robotics", name: "机器人", index: null, reasonWords: ["机器人"],
    cores: [{ symbol: "sh603278", name: "大业股份", role: "淘汰" }],
    followers: [{ symbol: "sh603370", name: "华新精科", role: "前龙头，12-16 断板" }] };
  const quoted = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((symbol) => ({
    ...q(symbol, 9, -10), previousClose: 10, open: 10, high: 10, low: 9 })) }) };
  const { service } = setup({ themes: [theme], now: "2026-12-15T03:00:00Z", market: quoted,
    strongest: { snapshot: async () => ({ date: "2026-12-15", state: "ok", groups: [{ members: [] }] }) } });
  assert.deepEqual((await service.snapshot()).themes[0].alerts, [{ kind: "dragonDown", text: "大业股份（淘汰）今天跌停。" }]);
});

// ---- the closed day's facts of each theme (stage 2B task 1) ----

// Fails the test if called: the facts read no quotes, no holdings, no watchlist and no today's pool.
const refuse = (what) => () => { throw new Error(`factsOf must not read ${what}`); };
const factsService = ({ themes: list, records = new Map(), ...rest }) => createMarketBoardService({
  themes: { list: () => list }, coreSectors: noGroups,
  market: { quotes: refuse("quotes") }, holdings: { view: refuse("holdings") }, watchlist: { list: refuse("the watchlist") },
  strongest: { snapshot: refuse("today's pool") },
  dayBook: { days: () => records, fill: () => {} },
  now: () => new Date("2026-12-14T07:30:00Z"), getSession: getMarketSession, ...rest,
});

test("factsOf counts the days of the table, not the tracks", async () => {
  // A table of fifteen days ending 12-14; the theme ignited on its third day, out of the tracks' eleven.
  const tableDates = [...previousTradingDates("2026-12-14", 14).reverse(), "2026-12-14"];
  const third = tableDates[2];
  const records = new Map([[third, dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })]]);
  const theme = { ...QUANTUM_NO_IGNITION, ignition: { date: third, driver: "抗量子密码" } };
  const service = factsService({ themes: [theme], records, tableDays: 15 });
  const [facts] = await service.factsOf({ date: "2026-12-14" });
  assert.deepEqual([facts.dates, facts.from], [tableDates, third]);
  assert.ok(facts.members.every((member) => member.days.length === 15), "every member's days cover the table");
  assert.deepEqual(facts.events.get("sz002268").map((e) => [e.date, e.name]), [[third, "首板"]]);
  // The board's tracks are eleven days: the third day is not in them.
  const tracked = (await setup({ themes: [theme], records, now: "2026-12-14T07:30:00Z", tableDays: 15 }).service.snapshot()).themes[0];
  assert.deepEqual(tracked.members[0].events, []);
});

test("factsOf with stripRoles leaves every short empty and computes the lead by the rules", async () => {
  const day = "2026-12-14";
  const before = previousTradingDates(day, 1)[0];
  // 电科网安 (总龙) is broken open 09:30–10:15; 东信和平 seals at 09:40, in between: an assist, with the 总龙 known.
  const records = new Map([
    [before, dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
    [day, dayRecord({ sz002268: { s: 2, b: 1, f: 93000, l: 101500, t: "换手板", n: "电科网安", r: "量子" },
      sh603232: { s: 1, b: 0, f: 94000, l: 94000, t: "换手板", n: "格尔软件", r: "量子" } })],
  ]);
  const theme = { ...QUANTUM_NO_IGNITION, ignition: { date: before, driver: "抗量子密码" } };
  const names = (facts) => [...facts.events.values()].flat().map((e) => e.name);
  const [kept] = await factsService({ themes: [theme], records }).factsOf({ date: day });
  assert.deepEqual(kept.members.map((m) => m.short), ["总龙", "前龙头", "跟风"]);
  assert.ok(names(kept).includes("助攻") && names(kept).includes("有助攻"), "with the owner's 总龙 the assist is an event");
  assert.deepEqual([kept.leadBy, kept.lead], ["owner", { symbol: "sz002268", name: "电科网安" }]);
  const [stripped] = await factsService({ themes: [theme], records }).factsOf({ date: day, stripRoles: true });
  assert.ok(stripped.members.every((m) => m.short === ""));
  // No event leans on the owner's 总龙: the dragon is the rules' (the day's highest board), here the same stock.
  assert.deepEqual(stripped.events.get("sh603232").filter((e) => e.name === "助攻").map((e) => e.date), [day]);
  assert.deepEqual(stripped.events.get("sz002268").filter((e) => e.name === "有助攻").map((e) => e.date), [day]);
  assert.deepEqual([stripped.leadBy, stripped.lead], ["rule", { symbol: "sz002268", name: "电科网安" }]);
  assert.deepEqual(stripped.columns.map((c) => c.symbol), stripped.table.columns.map((c) => c.symbol));
  assert.ok(stripped.table.columns.every((c) => c.short === ""));
});

// 12-09: 电科网安 2 板, broken open 09:30–10:15; 吉大正元 first board at 09:50; 格尔软件 first board at 09:25, broken till 10:30.
const DRAGON_DAY = "2026-12-09";
const DRAGON_RECORDS = (() => {
  const before = previousTradingDates(DRAGON_DAY, 1)[0];
  return new Map([
    [before, dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
    [DRAGON_DAY, dayRecord({ sz002268: { s: 2, b: 1, f: 93000, l: 101500, t: "换手板", n: "电科网安", r: "量子" },
      sz003029: { s: 1, b: 0, f: 95000, l: 95000, t: "换手板", n: "吉大正元", r: "量子" },
      sh603232: { s: 1, b: 1, f: 92500, l: 103000, t: "换手板", n: "格尔软件", r: "量子" } })],
  ]);
})();
const DRAGON_THEME = (roles) => ({ ...QUANTUM_NO_IGNITION, ignition: { date: previousTradingDates(DRAGON_DAY, 1)[0], driver: "抗量子密码" },
  cores: [{ symbol: "sz002268", name: "电科网安", role: roles[0] }],
  followers: [{ symbol: "sh603232", name: "格尔软件", role: roles[1] }, { symbol: "sz003029", name: "吉大正元", role: roles[2] }] });
const assistsOf = (facts) => [...facts.events].flatMap(([symbol, list]) => list.filter((e) => e.date === DRAGON_DAY && ["助攻", "有助攻"].includes(e.name))
  .map((e) => [symbol, e.name])).sort((a, b) => a.join().localeCompare(b.join()));

test("events take the day's highest board as the dragon when nobody named one", async () => {
  const [facts] = await factsService({ themes: [DRAGON_THEME(["", "", ""])], records: DRAGON_RECORDS }).factsOf({ date: DRAGON_DAY });
  // Nobody named a 总龙 (a theme without identities: its leader is only the default 龙头).
  assert.deepEqual(facts.members.map((m) => m.short), ["龙头", "", ""]);
  // 电科网安 is the day's highest board: 吉大正元 sealed while it was open; 格尔软件 sealed before it broke, so no assist.
  assert.deepEqual(assistsOf(facts), [["sz002268", "有助攻"], ["sz003029", "助攻"]]);
  assert.match(facts.events.get("sz003029").find((e) => e.name === "助攻").fact, /在电科网安封回（10:15）之前/);
  // The same under stripRoles with the owner's identities on the theme.
  const [stripped] = await factsService({ themes: [DRAGON_THEME(["总龙", "前龙头", "跟风"])], records: DRAGON_RECORDS }).factsOf({ date: DRAGON_DAY, stripRoles: true });
  assert.deepEqual(assistsOf(stripped), [["sz002268", "有助攻"], ["sz003029", "助攻"]]);
});

test("the day's highest board: a tie goes to the larger gain, a full tie or no seal to nobody", async () => {
  const before = previousTradingDates(DRAGON_DAY, 1)[0];
  // Two first boards, both broken open while the other sealed: a tie in height, told apart by the gain alone.
  const records = new Map([[DRAGON_DAY, dayRecord({
    sz002268: { s: 1, b: 1, f: 93000, l: 101500, t: "换手板", n: "电科网安", r: "量子" },
    sz003029: { s: 1, b: 0, f: 95000, l: 95000, t: "换手板", n: "吉大正元", r: "量子" } })]]);
  const theme = { ...DRAGON_THEME(["", "", ""]), ignition: { date: before, driver: "抗量子密码" } };
  const earlier = previousTradingDates(DRAGON_DAY, 2)[1];
  const bars = (symbol, close) => ({ symbol, bars: [{ date: earlier, close: 10 }, { date: before, close: 10 }, { date: DRAGON_DAY, close }] });
  const groups = (a, b) => ({ snapshot: async () => ({ date: DRAGON_DAY, cache: { state: "fresh" }, groups: [{ id: "quantum", cores: [bars("sz002268", a)], followers: [bars("sz003029", b)] }] }) });
  const [byGain] = await factsService({ themes: [theme], records, coreSectors: groups(11, 10.5) }).factsOf({ date: DRAGON_DAY });
  assert.deepEqual(byGain.members.map((m) => m.days.at(-1).gain).map((g) => (g === null ? null : Math.round(g))), [10, null, 5]);
  assert.deepEqual(assistsOf(byGain), [["sz002268", "有助攻"], ["sz003029", "助攻"]]);
  const [tied] = await factsService({ themes: [theme], records, coreSectors: groups(11, 11) }).factsOf({ date: DRAGON_DAY });
  assert.deepEqual(assistsOf(tied), []);
  // No gains at all: a full tie, so no dragon and no assist.
  const [none] = await factsService({ themes: [theme], records }).factsOf({ date: DRAGON_DAY });
  assert.deepEqual(assistsOf(none), []);
});

test("the owner's dragon still comes first", async () => {
  // 格尔软件 is the owner's 总龙: 电科网安 sealed while it was open, so the assist is 电科网安's, even with a model's dragon given.
  const [facts] = await factsService({ themes: [DRAGON_THEME(["龙头", "总龙", "跟风"])], records: DRAGON_RECORDS })
    .factsOf({ date: DRAGON_DAY, proposedDragonOf: () => "sz003029" });
  assert.deepEqual(assistsOf(facts), [["sh603232", "有助攻"], ["sz002268", "助攻"], ["sz003029", "助攻"]]);
});

test("the model's last dragon comes before the rules", async () => {
  const asked = [];
  const [facts] = await factsService({ themes: [DRAGON_THEME(["总龙", "前龙头", "跟风"])], records: DRAGON_RECORDS })
    .factsOf({ date: DRAGON_DAY, stripRoles: true, proposedDragonOf: (themeId) => { asked.push(themeId); return "sh603232"; } });
  assert.deepEqual(asked, ["quantum"]);
  assert.deepEqual(assistsOf(facts), [["sh603232", "有助攻"], ["sz002268", "助攻"], ["sz003029", "助攻"]]);
  // A model's dragon off the list, or a proposer that throws, leaves the rules' dragon.
  for (const proposedDragonOf of [() => "sz999999", () => { throw new Error("坏了"); }]) {
    const [ruled] = await factsService({ themes: [DRAGON_THEME(["总龙", "前龙头", "跟风"])], records: DRAGON_RECORDS })
      .factsOf({ date: DRAGON_DAY, stripRoles: true, proposedDragonOf });
    assert.deepEqual(assistsOf(ruled), [["sz002268", "有助攻"], ["sz003029", "助攻"]]);
  }
});

test("factsOf never asks for quotes or holdings", async () => {
  const service = factsService({ themes: [QUANTUM_NO_IGNITION], records: QUANTUM_RECORDS,
    stageOf: (date) => (date === "2026-12-11" ? "退潮" : null),
    lineOf: (id) => (id === "quantum" ? { id: "L1", name: "量子科技", tagKeys: new Set(["抗量子密码"]), tags: ["抗量子密码"], owner: "agent" } : null) });
  const [facts] = await service.factsOf({ date: "2026-12-14" });
  assert.deepEqual(Object.keys(facts), ["themeId", "themeName", "owner", "line", "ignition", "catalysts", "dates", "from", "members",
    "columns", "reasons", "caps", "gainsSince", "peers", "anchor", "events", "counts", "candidates", "stages", "table", "lead", "leadBy"]);
  assert.deepEqual([facts.themeId, facts.themeName, facts.owner, facts.line], ["quantum", "量子科技", "agent", { id: "L1", name: "量子科技", tags: ["抗量子密码"] }]);
  assert.equal(facts.dates.length, 40);
  assert.equal(facts.dates.at(-1), "2026-12-14");
  assert.deepEqual([...facts.stages], [["2026-12-11", "退潮"]]);
  assert.deepEqual(facts.members.map((m) => Object.keys(m)), [["symbol", "name", "short", "days"], ["symbol", "name", "short", "days"], ["symbol", "name", "short", "days"]]);
  assert.ok(facts.events instanceof Map);
  assert.equal(facts.counts.length, 40);
  // A day that is not a trading day, or no date at all, is refused.
  await assert.rejects(service.factsOf({ date: "2026-12-13" }));
  await assert.rejects(service.factsOf({}));
});

test("factsOf says why each member was at its limit-up, as Tonghuashun wrote it; the same words on the next limit-up once", async () => {
  const [d1, d2, d3] = [...previousTradingDates("2026-12-14", 2).reverse(), "2026-12-14"];
  const up = (s, r) => ({ s, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", ...(r ? { r } : {}) });
  const records = new Map([
    [previousTradingDates(d1, 1)[0], dayRecord({ sz002268: up(1, "量子，起爆日之前") })],
    [d1, dayRecord({ sz002268: up(1, "房地产开发+间接持股量子公司") })],
    [d2, dayRecord({ sz002268: up(2, "房地产开发+间接持股量子公司"), sz003029: { ...up(1, null), n: "吉大正元" } })],
    [d3, dayRecord({ sz002268: up(3, "量子科技+间接持股量子公司") })],
  ]);
  const [facts] = await factsService({ themes: [{ ...QUANTUM_NO_IGNITION, ignition: { date: d1, driver: "抗量子密码" } }], records }).factsOf({ date: d3 });
  assert.deepEqual([...facts.reasons], [["sz002268", [{ date: d1, text: "房地产开发+间接持股量子公司" }, { date: d3, text: "量子科技+间接持股量子公司" }]]]);
});

test("factsOf gives candidates only when the theme has no ignition", async () => {
  const [open] = await factsService({ themes: [QUANTUM_NO_IGNITION], records: QUANTUM_RECORDS }).factsOf({ date: "2026-12-14" });
  assert.deepEqual(open.candidates.map((c) => Object.keys(c)), [["date", "lineUp", "firstBoards", "marketUp", "broad", "why"], ["date", "lineUp", "firstBoards", "marketUp", "broad", "why"]]);
  assert.deepEqual(open.candidates.map((c) => [c.date, c.lineUp, c.why]), [["2026-11-30", 4, "first"], ["2026-12-03", 14, "jump"]]);
  assert.deepEqual([open.ignition, open.from, open.owner, open.line], [null, "2026-11-27", null, null]);
  const [lit] = await factsService({ themes: [{ ...QUANTUM_NO_IGNITION, ignition: { date: "2026-11-30", driver: "抗量子密码" } }], records: QUANTUM_RECORDS }).factsOf({ date: "2026-12-14" });
  assert.deepEqual([lit.candidates, lit.from, lit.ignition], [[], "2026-11-30", { date: "2026-11-30", driver: "抗量子密码" }]);
  // Events start at the ignition day.
  assert.ok([...lit.events.values()].flat().every((e) => e.date >= "2026-11-30"));
});

// ---- the answers on the board (stage 2B task 11) ----

// The line's last answer, as the answer book keeps it: 格尔软件 is the model's 总龙.
const MODEL_ANSWER = { id: "ans1", kind: "answer", lineId: "L1", lineName: "量子科技", day: previousTradingDates(DRAGON_DAY, 1)[0], run: "run1", themeIds: ["quantum"],
  answer: {
    ignition: { kind: "kept", date: "2026-11-30", driver: "抗量子密码", notFound: false, news: [] },
    catalysts: [],
    stocks: [
      { symbol: "sh603232", name: "格尔软件", identity: "总龙", suffix: null, since: "2026-12-05",
        basis: [{ id: "2026-12-05|sh603232|highest", date: "2026-12-05", kind: "highest", name: "身位最高", fact: "3 板", para: "P1616", text: "身位最高" }], watch: "看它能不能封住" },
      { symbol: "sz002268", name: "电科网安", identity: "跟风", suffix: null, since: "2026-12-05", basis: [], watch: null },
    ],
    stage: { pick: "还在走", events: [] },
    conclusion: "格尔软件是总龙。",
    unclear: [],
  } };

test("the model's 总龙 leads when the owner gave none", async () => {
  const asked = [];
  const answerOf = (themeId, date) => { asked.push([themeId, date]); return { latest: MODEL_ANSWER, failed: null }; };
  const board = (roles, extra = {}) => setup({ themes: [DRAGON_THEME(roles)], records: DRAGON_RECORDS, now: "2026-12-09T08:00:00Z", answerOf, ...extra }).service.snapshot();
  const theme = (await board(["龙头", "", "跟风"])).themes[0];
  assert.deepEqual(asked, [["quantum", DRAGON_DAY]]);
  assert.deepEqual([theme.leadBy, theme.lead], ["model", { symbol: "sh603232", name: "格尔软件" }]);
  // The model's 总龙 is a column, though the owner gave it no identity.
  assert.ok(theme.table.columns.some((c) => c.symbol === "sh603232"));
  // The events count the assists against it: 电科网安 and 吉大正元 sealed while it was open.
  const assists = theme.members.flatMap((m) => m.events.filter((e) => e.date === DRAGON_DAY && ["助攻", "有助攻"].includes(e.name)).map((e) => [m.symbol, e.name]))
    .sort((a, b) => a.join().localeCompare(b.join()));
  assert.deepEqual(assists, [["sh603232", "有助攻"], ["sz002268", "助攻"], ["sz003029", "助攻"]]);
  // The answer rides along: the line's last one, and no failure today.
  assert.equal(theme.answer.latest.id, "ans1");
  assert.equal(theme.answer.latest.day, MODEL_ANSWER.day);
  assert.equal(theme.answer.latest.conclusion, "格尔软件是总龙。");
  assert.deepEqual(theme.answer.latest.stocks.map((s) => [s.symbol, s.identity, s.suffix]), [["sh603232", "总龙", null], ["sz002268", "跟风", null]]);
  assert.equal(theme.answer.latest.stocks[0].basis[0].para, "P1616");
  assert.deepEqual([theme.answer.failedToday, theme.answer.alerts], [null, []]);

  // The owner's 总龙 still comes first.
  const owned = (await board(["总龙", "", "跟风"])).themes[0];
  assert.deepEqual([owned.leadBy, owned.lead], ["owner", { symbol: "sz002268", name: "电科网安" }]);
  // A model's 总龙 off the theme's list is not taken: the rules' lead.
  const off = { ...MODEL_ANSWER, answer: { ...MODEL_ANSWER.answer, stocks: [{ ...MODEL_ANSWER.answer.stocks[0], symbol: "sz999999" }] } };
  const ruled = (await board(["龙头", "", "跟风"], { answerOf: () => ({ latest: off, failed: null }) })).themes[0];
  assert.equal(ruled.leadBy, "rule");
  // Only a failure today: no answer to show but the reason; no answerOf (or one that throws): no answer at all.
  const failedOnly = (await board(["龙头", "", "跟风"], { answerOf: () => ({ latest: null, failed: "模型这一轮超时了。" }) })).themes[0];
  assert.deepEqual(failedOnly.answer, { latest: null, failedToday: "模型这一轮超时了。", alerts: [], taught: [] });
  assert.equal(failedOnly.leadBy, "rule");
  assert.equal((await board(["龙头", "", "跟风"], { answerOf: null })).themes[0].answer, null);
  assert.equal((await board(["龙头", "", "跟风"], { answerOf: () => { throw new Error("坏了"); } })).themes[0].answer, null);
});

test("what the owner taught rides along, with no answer yet too", async () => {
  const taught = [{ id: "x1", symbol: "sz002268", state: "waiting", cold: false, skipped: false,
    judging: { state: "running", reason: null }, proposal: { text: "只靠参股的判跟风。", against: [] }, closed: null, changed: [{ name: "千里科技", from: "前龙头", to: "龙头" }] }];
  const passes = [];
  const board = (got, themes = [DRAGON_THEME(["龙头", "", "跟风"])]) => setup({ themes, records: DRAGON_RECORDS, now: "2026-12-09T08:00:00Z",
    answerOf: (themeId, date, pass) => { passes.push(pass); return got; } }).service;
  const only = (await board({ latest: null, failed: null, taught }).snapshot()).themes[0];
  assert.deepEqual(only.answer, { latest: null, failedToday: null, alerts: [], taught });
  assert.equal(only.leadBy, "rule");
  const both = (await board({ latest: MODEL_ANSWER, failed: null, taught }).snapshot()).themes[0];
  assert.deepEqual([both.answer.latest.id, both.answer.taught], ["ans1", taught]);
  assert.equal((await board({ latest: null, failed: null, taught: [] }).snapshot()).themes[0].answer, null);
  assert.deepEqual((await board({ latest: MODEL_ANSWER, failed: null }).snapshot()).themes[0].answer.taught, []);
  // One pass a snapshot, the same for every theme in it.
  passes.length = 0;
  const two = board(null, [DRAGON_THEME(["", "", ""]), { ...DRAGON_THEME(["", "", ""]), id: "again" }]);
  await two.snapshot();
  await two.snapshot();
  assert.equal(passes.length, 4);
  assert.ok(passes[0] && passes[0] === passes[1] && passes[2] === passes[3] && passes[1] !== passes[2]);
});

// ---- a line no theme is linked to (stage 2B task 14) ----

// 商业航天: an old 3-board run, five quiet days, then 12-11 three first boards
// and 12-14 a 2-board with eight first boards. Every day has one 机器人 stock.
const SPACE_DAY = "2026-12-14";
const SPACE_RECORDS = (() => {
  const dates = [...previousTradingDates(SPACE_DAY, 7).reverse(), SPACE_DAY];
  const robot = { sz000004: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "丁", r: "机器人" } };
  const space = (s, f, n) => ({ s, b: 0, f, l: f, t: "换手板", n, r: "商业航天+卫星" });
  const map = new Map(dates.slice(1, 6).map((date) => [date, dayRecord({ ...robot })]));
  map.set(dates[0], dayRecord({ ...robot, sz009999: space(3, 93000, "旧航天") }));
  map.set(dates[6], dayRecord({ ...robot, sz000001: space(1, 93000, "航天甲"), sz000002: space(1, 94000, "航天乙"), sz000003: space(1, 92000, "航天丙") }));
  const last = { ...robot, sz000001: space(2, 93500, "航天甲"), sz000004: { s: 1, b: 0, f: 90000, l: 90000, t: "换手板", n: "丁", r: "机器人" } };
  last.sz000005 = space(1, 91000, "航天丁");
  for (let i = 0; i < 7; i += 1) last[`sz10000${i}`] = space(1, 100000 + i, `航天${i}号`);
  map.set(SPACE_DAY, dayRecord(last));
  return { dates, map };
})();
const SPACE_LINE = { id: "L9", name: "商业航天", tagKeys: new Set(["商业航天"]), tags: ["商业航天"] };

test("lineFactsOf: a line without a theme, its round's limit-ups from the pools alone, with no gains", async () => {
  const service = factsService({ themes: [], records: SPACE_RECORDS.map, tableDays: 8 });
  const facts = await service.lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE });
  assert.deepEqual([facts.themeId, facts.themeName, facts.owner, facts.ignition, facts.catalysts], [null, "商业航天", null, null, []]);
  assert.deepEqual(facts.line, { id: "L9", name: "商业航天", tags: ["商业航天"] });
  assert.deepEqual(facts.dates, SPACE_RECORDS.dates);
  // The round starts after the five quiet days: the old 3-board is not in it.
  assert.equal(facts.from, SPACE_RECORDS.dates[6]);
  // The highest board first, then the earliest first seal (the day, then the time); eight at most.
  const order = ["sz000001", "sz000003", "sz000002", "sz000005", "sz100000", "sz100001", "sz100002", "sz100003"];
  assert.deepEqual(facts.members.map((m) => m.symbol), order);
  assert.deepEqual(facts.columns.map((c) => c.symbol), order, "every member is a column");
  assert.ok(facts.members.every((m) => m.short === ""), "no identity: nobody gave one");
  assert.deepEqual(facts.members.map((m) => m.name).slice(0, 2), ["航天甲", "航天丙"]);
  // No daily bars: no gain anywhere, and no volume.
  assert.ok(facts.members.every((m) => m.days.every((d) => d.gain === null || d.gain === undefined)));
  assert.ok(facts.table.gains.every((gain) => gain === null));
  const last = facts.table.rows.at(-1);
  assert.deepEqual(last.cells[0], { k: "up", streak: 2, first: 93500, last: 93500, broken: 0, type: "换手", turnover: null, seal: null });
  // The rule's lead, the candidates and the events, as a theme's.
  assert.deepEqual([facts.leadBy, facts.lead], ["rule", { symbol: "sz000001", name: "航天甲" }]);
  assert.deepEqual(facts.candidates.map((c) => [c.date, c.lineUp, c.why]), [[SPACE_RECORDS.dates[6], 3, "first"], [SPACE_DAY, 9, "jump"]]);
  assert.ok(facts.events.get("sz000001").some((e) => e.date === SPACE_DAY && e.kind === "highest"));
  assert.ok(![...facts.events.values()].flat().some((e) => /名单外/.test(e.fact ?? "")), "nothing is off the list: everything is the line's");
  // The model's last 总龙 leads when it is one of them.
  const proposed = await service.lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE, proposedDragon: "sz000003" });
  assert.deepEqual([proposed.leadBy, proposed.lead.symbol], ["model", "sz000003"]);
  // Not a closed trading day, or no line: refused.
  assert.throws(() => service.lineFactsOf({ date: "2026-12-13", line: SPACE_LINE }));
  assert.throws(() => service.lineFactsOf({ date: SPACE_DAY }));
});

test("a line without a theme gets an answer from the pools alone, with no gains", async () => {
  const service = factsService({ themes: [], records: SPACE_RECORDS.map, tableDays: 8 });
  const book = createAnswerBook({ store: { readLines: () => ({ records: [], damaged: 0 }), appendLine: () => {} }, now: () => new Date("2026-12-14T21:00:00+08:00"), newId: () => "a1" });
  const asked = [];
  const applied = [];
  const answerer = createAnswerer({
    model: {
      ready: async () => ({ ok: true }),
      async request({ evidence }) {
        asked.push(evidence);
        return { status: "done", run: "run-1", output: {
          ignition: { pick: evidence.ignition.candidates[0].id, notFound: true }, catalysts: [],
          stocks: evidence.stocks.map((stock) => ({ stock: stock.id, identity: "还看不出", since: evidence.date, basis: [], watch: null })),
          stage: { pick: "还看不出", events: [] }, conclusion: "还看不出谁领。", unclear: [] } };
      },
    },
    board: { factsOf: (input) => service.factsOf(input), lineFactsOf: (input) => service.lineFactsOf(input) },
    lines: { async applyAnswer(input) { applied.push(input); return { applied: [], proposals: [] }; } },
    book,
    judgment: () => ({ groups: [{ title: "总龙", items: [{ id: "j1", tag: "总龙", text: "总龙是身位最高、带着题材走的那只。" }] }], gaps: [] }),
    liveLines: () => [{ lineId: "L9", lineName: "商业航天", themeIds: [], lineUp: 9, words: [], stocks: new Map(), tagKeys: ["商业航天"], tags: ["商业航天"] }],
  });
  const results = await answerer.answer({ date: SPACE_DAY, at: "2026-12-14T20:30:00+08:00" });
  assert.deepEqual(results, [{ lineId: "L9", status: "done", run: "run-1" }]);
  const [evidence] = asked;
  assert.equal(evidence.lineName, "商业航天");
  assert.equal(evidence.stocks.length, 8);
  assert.ok(evidence.stocks.every((stock) => stock.gain === null), "no gains");
  assert.ok(evidence.table.gains.every((gain) => gain === null));
  assert.deepEqual(evidence.ignition.candidates.map((c) => c.date), [SPACE_RECORDS.dates[6], SPACE_DAY]);
  // Kept under no theme; handed to the line's service with no theme to write.
  const [record] = book.ofDay(SPACE_DAY);
  assert.deepEqual([record.kind, record.lineId, record.themeIds], ["answer", "L9", []]);
  assert.deepEqual(applied.map((input) => [input.lineId, input.themes]), [["L9", []]]);
});

// ---- the day's closes handed to the closed day's facts ----

// 12-14, the day asked about; the bars stop at 12-11 (the close 10, 1000 shares) unless `withDay`.
const CLOSES_DAY = "2026-12-14";
const CLOSES_BEFORE = previousTradingDates(CLOSES_DAY, 2).reverse(); // 12-10, 12-11
const closesBars = (symbol, withDay = null) => ({ symbol, bars: [
  { date: CLOSES_BEFORE[0], close: 9, volumeShares: 900 }, { date: CLOSES_BEFORE[1], close: 10, volumeShares: 1000 },
  ...(withDay ? [{ date: CLOSES_DAY, ...withDay }] : [])] });
const closesGroups = (cores, followers = []) => ({ snapshot: async () => ({ date: CLOSES_DAY, cache: { state: "fresh" }, groups: [{ id: "quantum", cores, followers }] }) });
const lastDayOf = (facts, symbol) => facts.members.find((member) => member.symbol === symbol).days.at(-1);

test("a day the bars have not reached is told by the close handed in; without one it stays empty", async () => {
  const service = factsService({ themes: [QUANTUM_NO_IGNITION], coreSectors: closesGroups([closesBars("sz002268")], [closesBars("sh603232")]) });
  const closes = new Map([["sz002268", { last: 9.48, previousClose: 10, volumeShares: 1500 }]]);
  const [facts] = await service.factsOf({ date: CLOSES_DAY, closes });
  const day = lastDayOf(facts, "sz002268");
  assert.deepEqual([day.date, day.close, day.volume, day.previousVolume], [CLOSES_DAY, 9.48, 1500, 1000]);
  assert.ok(Math.abs(day.change + 5.2) < 1e-9, `${day.change}`);
  // The day before still stands on the bars, and a stock with no close handed in has none.
  assert.equal(facts.members[0].days.at(-2).close, 10);
  assert.deepEqual([lastDayOf(facts, "sh603232").close, lastDayOf(facts, "sh603232").change], [null, null]);
  // No closes at all: as before.
  const [without] = await service.factsOf({ date: CLOSES_DAY });
  assert.deepEqual([lastDayOf(without, "sz002268").close, lastDayOf(without, "sz002268").change], [null, null]);
  assert.deepEqual((await service.factsOf({ date: CLOSES_DAY, closes: null }))[0], without);
});

test("a stock whose bars have the day keeps them, whatever close is handed in", async () => {
  // 电科网安: second board, opened once and sealed again on 2.5 times the volume of the day before.
  const records = new Map([
    [CLOSES_BEFORE[1], dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
    [CLOSES_DAY, dayRecord({ sz002268: { s: 2, b: 1, f: 93000, l: 101500, t: "换手板", n: "电科网安", r: "量子" } })],
  ]);
  const service = factsService({ themes: [QUANTUM_NO_IGNITION], records, coreSectors: closesGroups([closesBars("sz002268", { close: 11, volumeShares: 2500 })]) });
  const [without] = await service.factsOf({ date: CLOSES_DAY });
  const [given] = await service.factsOf({ date: CLOSES_DAY, closes: new Map([["sz002268", { last: 9.48, previousClose: 10.5, volumeShares: 7 }]]) });
  assert.deepEqual(given, without);
  assert.ok(given.events.get("sz002268").some((event) => event.date === CLOSES_DAY && event.name === "换手回封"));
  assert.deepEqual([lastDayOf(given, "sz002268").close, lastDayOf(given, "sz002268").volume], [11, 2500]);
  // A bar of the day with no price is no bar: the close handed in is taken.
  const [unpriced] = await factsService({ themes: [QUANTUM_NO_IGNITION], records, coreSectors: closesGroups([closesBars("sz002268", { close: null })]) })
    .factsOf({ date: CLOSES_DAY, closes: new Map([["sz002268", { last: 11, previousClose: 10, volumeShares: 2500 }]]) });
  assert.equal(lastDayOf(unpriced, "sz002268").close, 11);
});

test("a limit-up with a close handed in keeps the pool's seal, and gets its gain since the ignition day", async () => {
  const records = new Map([[CLOSES_DAY, dayRecord({ sz002268: { s: 3, b: 0, f: 94500, l: 94500, t: "换手板", n: "电科网安", r: "量子" } })],
    [CLOSES_BEFORE[1], dayRecord({ sz002268: { s: 2, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
    [CLOSES_BEFORE[0], dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })]]);
  const theme = { ...QUANTUM_NO_IGNITION, ignition: { date: CLOSES_BEFORE[1], driver: "抗量子密码" } };
  const service = factsService({ themes: [theme], records, coreSectors: closesGroups([closesBars("sz002268")]) });
  const [without] = await service.factsOf({ date: CLOSES_DAY });
  const [given] = await service.factsOf({ date: CLOSES_DAY, closes: new Map([["sz002268", { last: 11, previousClose: 10, volumeShares: 1500 }]]) });
  const sealOf = (facts) => { const { sealed, streak, first, last, broken, one } = lastDayOf(facts, "sz002268"); return { sealed, streak, first, last, broken, one }; };
  assert.deepEqual(sealOf(given), { sealed: true, streak: 3, first: 94500, last: 94500, broken: 0, one: false });
  assert.deepEqual(sealOf(given), sealOf(without));
  // From the close before the ignition day (12-10: 9) to 11.
  assert.equal(lastDayOf(without, "sz002268").gain, null);
  assert.equal(Math.round(lastDayOf(given, "sz002268").gain * 100) / 100, 22.22);
});

test("lineFactsOf takes the day's closes too; the days before it stay empty", () => {
  const service = factsService({ themes: [], records: SPACE_RECORDS.map, tableDays: 8 });
  // 航天乙 sealed the day before and not on this one.
  const facts = service.lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE, closes: new Map([["sz000002", { last: 9.48, previousClose: 10, volumeShares: 1500 }]]) });
  const { days } = facts.members.find((member) => member.symbol === "sz000002");
  assert.ok(Math.abs(days.at(-1).change + 5.2) < 1e-9);
  assert.ok(days.slice(0, -1).every((day) => day.change === null));
  const without = service.lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE });
  assert.equal(lastDayOf(without, "sz000002").change, null);
});

test("the closed day's facts carry no alert, even with the 总龙 at its limit-down by the close handed in", async () => {
  const service = factsService({ themes: [QUANTUM_NO_IGNITION], coreSectors: closesGroups([closesBars("sz002268")]) });
  const [facts] = await service.factsOf({ date: CLOSES_DAY, closes: new Map([["sz002268", { last: 9, previousClose: 10, volumeShares: 1500 }]]) });
  assert.deepEqual([facts.members[0].short, lastDayOf(facts, "sz002268").down], ["总龙", true]);
  assert.equal("alerts" in facts, false);
  assert.equal("conclusionAlerts" in facts, false);
});

test("the live board still takes today's quote over a bar of today", async () => {
  const theme = { ...QUANTUM_NO_IGNITION, ignition: { date: CLOSES_BEFORE[1], driver: "抗量子密码" } };
  const { service } = setup({ themes: [theme], now: "2026-12-14T03:00:00Z", coreSectors: closesGroups([closesBars("sz002268", { close: 9.5, volumeShares: 500 })]),
    market: { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((symbol) => ({ ...q(symbol, 10.8, 8), previousClose: 10, open: 10, high: 10.8, low: 10 })) }) } });
  const [member] = (await service.snapshot()).themes[0].members;
  assert.equal(Math.round(member.gain.percent * 100) / 100, 20);
});

test("each theme says how strong it is: its stocks in today's pool, their highest streak, the average change it shows", async () => {
  const list = [
    { id: "robotics", name: "机器人", index: null, cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }],
      // A leader listed again as a follower counts once.
      followers: [{ symbol: "sz002896", name: "中大力德" }, { symbol: "sz002050", name: "三花智控" }, { symbol: "sh603278", name: "大业股份" }] },
    { id: "quiet", name: "安静", index: null, cores: [{ symbol: "sh600010", name: "包钢股份", role: "龙头" }], followers: [] },
  ];
  const changes = { sh603278: 10, sz002896: 4, sz002050: -2, sh600010: 0.5 };
  const quoted = { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, changes[s] ?? 0)) }) };
  // sz300001 is in the pool but on no list.
  const pool = { date: "2026-12-15", state: "ok", groups: [{ members: [{ symbol: "sh603278", streak: 3 }, { symbol: "sz002896", streak: 1 }, { symbol: "sz300001", streak: 5 }] }] };
  const at = (poolDate) => setup({ themes: list, now: "2026-12-15T02:30:00Z", market: quoted,
    strongest: { snapshot: async () => ({ ...pool, date: poolDate }) } }).service.snapshot();
  const board = await at("2026-12-15");
  assert.deepEqual(board.themes.map((theme) => theme.strength), [
    { limitUps: 2, topStreak: 3, averageChange: 4 },
    { limitUps: 0, topStreak: 0, averageChange: 0.5 },
  ]);
  // No pool for today: the counts say nothing, the average change stays.
  const early = await at("2026-12-14");
  assert.deepEqual(early.themes.map((theme) => theme.strength), [
    { limitUps: null, topStreak: null, averageChange: 4 },
    { limitUps: null, topStreak: null, averageChange: 0.5 },
  ]);
});

test("a line's words bound by the word find its limit-ups, for a theme's facts and a themeless line's", async () => {
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, reasonWords: undefined }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    lineOf: () => ({ id: "L1", name: "某线", tagKeys: new Set(), tags: [], lineWords: ["抗量子"] }) });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.candidates[0].date, "2026-11-30");
  const facts = await factsService({ themes: [], records: SPACE_RECORDS.map, tableDays: 8 })
    .lineFactsOf({ date: SPACE_DAY, line: { id: "L9", name: "某线", tagKeys: new Set(), tags: [], lineWords: ["卫星"] } });
  assert.equal(facts.members.length, 8);
});
// 电科网安 on its second board on 12-11 (close 11: 12.10 is the limit-up of 12-14, 9.90 the limit-down); 格尔软件 a first board on 12-14.
const EXACT_BARS = { symbol: "sz002268", bars: [{ date: CLOSES_BEFORE[0], close: 10, volumeShares: 1000 }, { date: CLOSES_BEFORE[1], close: 11, volumeShares: 1000 }] };
const exactRecords = (more = {}) => new Map([
  [CLOSES_BEFORE[0], dayRecord({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
  [CLOSES_BEFORE[1], dayRecord({ sz002268: { s: 2, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } })],
  [CLOSES_DAY, { ...dayRecord({ sh603232: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: "格尔软件", r: "量子" } }), ...more }],
]);
const exactDay = async (last, more) => {
  const service = factsService({ themes: [QUANTUM_NO_IGNITION], records: exactRecords(more), coreSectors: closesGroups([EXACT_BARS]) });
  const [facts] = await service.factsOf({ date: CLOSES_DAY, closes: new Map([["sz002268", { last, previousClose: 11, volumeShares: 1500 }]]) });
  return { day: lastDayOf(facts, "sz002268"), cell: facts.table.rows.at(-1).cells[0], events: facts.events.get("sz002268").filter((event) => event.date === CLOSES_DAY) };
};

test("a close handed in seals only at the limit-up itself: one cent under it is a board that did not hold", async () => {
  const broken = { broken: ["sz002268"] };
  const under = await exactDay(12.09, broken);
  assert.deepEqual([under.cell.k, under.day.sealed, under.day.streak], ["touch", false, 0]);
  assert.ok(under.events.some((event) => event.name === "断板"));
  assert.ok(!under.events.some((event) => event.name === "身位最高"));
  const at = await exactDay(12.1, broken);
  assert.deepEqual([at.cell.k, at.day.sealed, at.day.streak], ["up", true, 3]);
  assert.ok(at.events.some((event) => event.name === "身位最高"));
  // The pool's own record still counts, whatever the close.
  const pooled = await exactDay(12.09, { up: { sz002268: { s: 3, b: 0, f: 93000, l: 93000, t: "换手板", n: "电科网安", r: "量子" } } });
  assert.deepEqual([pooled.day.sealed, pooled.day.streak], [true, 3]);
});

test("a close handed in is a limit-down only at the limit-down itself, or by the day's own record", async () => {
  const over = await exactDay(9.91);
  assert.deepEqual([over.cell.k, over.day.down], ["none", false]);
  assert.ok(!over.events.some((event) => event.name === "跌停"));
  for (const down of [await exactDay(9.9), await exactDay(9.91, { down: ["sz002268"] })]) {
    assert.deepEqual([down.cell.k, down.day.down], ["down", true]);
    assert.ok(down.events.some((event) => event.name === "跌停"));
  }
});

test("the live board keeps its cent of slack at both limits", async () => {
  const lastCell = async (last) => {
    const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: exactRecords(), now: "2026-12-14T03:00:00Z", coreSectors: closesGroups([EXACT_BARS]),
      market: { quotes: async (symbols) => ({ cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((symbol) => ({ ...q(symbol, last, 0), previousClose: 11, open: 11, high: Math.max(11, last), low: Math.min(11, last) })) }) } });
    return (await service.snapshot()).themes[0].members[0].cells.at(-1);
  };
  assert.deepEqual(await lastCell(12.09), { k: "up", n: 3 });
  assert.deepEqual(await lastCell(9.91), { k: "down" });
});


// ---- what the closed day's facts say of caps, gains by candidate day, rivals and the 中军 ----

const sealed = (s, t, n, more = {}) => ({ s, b: 0, f: 93000, l: 93000, t, n, r: "量子", ...more });

test("a member's cap is that of its last limit-up that has one, on the day asked about or before", async () => {
  const theme = QUANTUM_NO_IGNITION;
  const recordsWith = (c) => new Map([
    ["2026-11-20", dayRecord({ sz002268: sealed(1, "换手板", "电科网安", { c: 4532313600 }) })],
    ["2026-12-10", dayRecord({ sz002268: sealed(1, "换手板", "电科网安", { c }) })],
  ]);
  const capOf = async (c, date) => (await factsService({ themes: [theme], records: recordsWith(c) }).factsOf({ date }))[0].caps;
  assert.deepEqual([...await capOf(5012000000, "2026-12-14")], [["sz002268", { date: "2026-12-10", yi: 50.1 }]]);
  assert.deepEqual((await capOf(5012000000, "2026-12-10")).get("sz002268"), { date: "2026-12-10", yi: 50.1 });
  assert.deepEqual((await capOf(null, "2026-12-14")).get("sz002268"), { date: "2026-11-20", yi: 45.3 });
  // The book may hold later days than the one asked about: they are not read.
  assert.deepEqual((await capOf(5012000000, "2026-12-04")).get("sz002268"), { date: "2026-11-20", yi: 45.3 });
});

test("without an ignition day each column's gain is counted from every candidate day to the day's close", async () => {
  // The candidates are 11-30 and 12-03. 电科网安 has closes up to 12-11 and the day's handed in; 格尔软件's begin on 12-01; 吉大正元 has none.
  const bars = (list) => list.map(([date, close]) => ({ date, close, volumeShares: 1000 }));
  const coreSectors = closesGroups([{ symbol: "sz002268", bars: bars([["2026-11-27", 10], ["2026-11-30", 11], ["2026-12-02", 12.5], ["2026-12-03", 13], ["2026-12-11", 14]]) }],
    [{ symbol: "sh603232", bars: bars([["2026-12-01", 20], ["2026-12-02", 20], ["2026-12-14", 25]]) }]);
  const closes = new Map([["sz002268", { last: 15, previousClose: 14, volumeShares: 1500 }]]);
  const theme = { ...QUANTUM_NO_IGNITION };
  const service = factsService({ themes: [theme], records: QUANTUM_RECORDS, coreSectors });
  const [facts] = await service.factsOf({ date: CLOSES_DAY, closes });
  assert.deepEqual(facts.candidates.map((c) => c.date), ["2026-11-30", "2026-12-03"]);
  const rounded = (gains) => [...gains].map(([symbol, byDay]) => [symbol, [...byDay].map(([date, gain]) => [date, Math.round(gain * 10) / 10])]);
  assert.deepEqual(rounded(facts.gainsSince), [["sz002268", [["2026-11-30", 50], ["2026-12-03", 20]]], ["sh603232", [["2026-12-03", 25]]]]);
  // Without the day's close it cannot be told.
  assert.equal((await service.factsOf({ date: CLOSES_DAY }))[0].gainsSince.has("sz002268"), false);
  // With an ignition day there is the one gain, as before.
  const [lit] = await factsService({ themes: [{ ...theme, ignition: { date: "2026-11-30", driver: "抗量子密码" } }], records: QUANTUM_RECORDS, coreSectors }).factsOf({ date: CLOSES_DAY, closes });
  assert.equal(lit.gainsSince.size, 0);
  assert.equal(Math.round(lit.table.gains[0].percent), 50);
});

// The trading day before the runs below begin: read, with no limit-up.
const RUN_EVE = previousTradingDates(CLOSES_BEFORE[0], 1)[0];
// 电科网安 a 一字 third board on 12-14, 格尔软件 (listed) a third by turnover, and `others` off the list.
const rivalRecords = (others = {}, { reasons = true, listed = 3 } = {}) => {
  const [d1, d2] = CLOSES_BEFORE;
  const day = (date, s) => {
    const up = { sz002268: sealed(s, s === 3 ? "一字板" : "换手板", "电科网安") };
    if (s > 3 - listed) up.sh603232 = sealed(s - 3 + listed, "换手板", "格尔软件");
    for (const [symbol, [streak, type]] of Object.entries(others)) if (s > 3 - streak) up[symbol] = sealed(s - 3 + streak, type, symbol);
    return [date, { ...dayRecord(up), ...(s === 3 && !reasons ? { reasons: undefined } : {}) }];
  };
  return new Map([[RUN_EVE, dayRecord({})], day(d1, 1), day(d2, 2), day(CLOSES_DAY, 3)]);
};
const peersOn = async (records, theme = QUANTUM_NO_IGNITION) => (await factsService({ themes: [theme], records }).factsOf({ date: CLOSES_DAY }))[0].peers;

test("a 一字 board counts the theme's others at its height, on the list and off it, and those by turnover", async () => {
  const peers = await peersOn(rivalRecords({ sz300001: [3, "T字板"], sz300002: [2, "换手板"] }));
  // Only the 一字 day of the 一字 stock: none for the boards by turnover.
  assert.deepEqual([...peers].map(([symbol, days]) => [symbol, [...days]]), [["sz002268", [[CLOSES_DAY, { same: 2, turnover: 1 }]]]]);
  // Alone at its height: nobody, and that is said.
  assert.deepEqual((await peersOn(rivalRecords({ sz300002: [2, "换手板"] }, { listed: 1 }))).get("sz002268").get(CLOSES_DAY), { same: 0, turnover: 0 });
});

test("a day whose reasons were not read, or a theme with no words, says nothing of rivals", async () => {
  assert.equal((await peersOn(rivalRecords({}, { reasons: false }))).size, 0);
  assert.equal((await peersOn(rivalRecords(), { ...QUANTUM_NO_IGNITION, reasonWords: [] })).size, 0);
});

test("a run that reaches back to a day not read says nothing of rivals; one that began after it does", async () => {
  const without = (records, ...dates) => new Map([...records].filter(([date]) => !dates.includes(date)));
  const records = rivalRecords({ sz300001: [3, "T字板"] });
  assert.equal((await peersOn(records)).size, 1);
  // The day before was not read, or any day of the run, or the one before it.
  for (const hole of [CLOSES_BEFORE[1], CLOSES_BEFORE[0], RUN_EVE]) assert.equal((await peersOn(without(records, hole))).size, 0, hole);
  // A first board on 12-14: the day before was read, the hole is the day before that.
  const fresh = new Map([[RUN_EVE, dayRecord({})], [CLOSES_BEFORE[0], dayRecord({})], [CLOSES_BEFORE[1], dayRecord({})],
    [CLOSES_DAY, dayRecord({ sz002268: sealed(1, "一字板", "电科网安"), sh603232: sealed(1, "换手板", "格尔软件") })]]);
  assert.deepEqual((await peersOn(without(fresh, CLOSES_BEFORE[0]))).get("sz002268").get(CLOSES_DAY), { same: 1, turnover: 1 });
  assert.equal((await peersOn(without(fresh, CLOSES_BEFORE[1]))).size, 0);
  // The table's first day has no day before it to miss.
  const first = (await factsService({ themes: [QUANTUM_NO_IGNITION], records: fresh, tableDays: 1 }).factsOf({ date: CLOSES_DAY }))[0].peers;
  assert.deepEqual(first.get("sz002268").get(CLOSES_DAY), { same: 1, turnover: 1 });
});

test("a line without a theme counts its rivals among all of the day's limit-ups, not its eight members", async () => {
  // The last day: 航天甲 on its second board; nine first boards, 航天丁 一字; 航天4号..6号 are past the eight. 丁 is another line's.
  const map = new Map(SPACE_RECORDS.map);
  const last = map.get(SPACE_DAY);
  const withType = (types) => new Map(map).set(SPACE_DAY, { ...last, up: { ...last.up, ...Object.fromEntries(Object.entries(types).map(([symbol, t]) => [symbol, { ...last.up[symbol], t }])) } });
  const factsWith = (records) => factsService({ themes: [], records, tableDays: 8 }).lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE });
  const facts = factsWith(withType({ sz000005: "一字板", sz100005: "T字板" }));
  assert.ok(!facts.members.some((member) => member.symbol === "sz100005"));
  assert.deepEqual([...facts.peers].map(([symbol, days]) => [symbol, [...days]]), [["sz000005", [[SPACE_DAY, { same: 7, turnover: 6 }]]]]);
  const unread = withType({ sz000005: "一字板" });
  unread.set(SPACE_DAY, { ...unread.get(SPACE_DAY), reasons: undefined });
  assert.equal(factsWith(unread).peers.size, 0);
});

test("the facts say whether the theme has a 中军, by the role as the owner wrote it, stripped or not", async () => {
  const anchorOf = async (role, options = {}) => {
    const theme = { ...QUANTUM_NO_IGNITION, followers: [{ symbol: "sh603232", name: "格尔软件", role }] };
    return (await factsService({ themes: [theme] }).factsOf({ date: CLOSES_DAY, ...options }))[0].anchor;
  };
  assert.equal(await anchorOf("中军：容量最大"), true);
  assert.equal(await anchorOf("中军：容量最大", { stripRoles: true }), true);
  assert.equal(await anchorOf("容量参照"), false);
  // Only its first piece is the identity.
  assert.equal(await anchorOf("跟风，跟着中军走"), false);
  assert.equal(factsService({ themes: [], records: SPACE_RECORDS.map, tableDays: 8 }).lineFactsOf({ date: SPACE_DAY, line: SPACE_LINE }).anchor, false);
});

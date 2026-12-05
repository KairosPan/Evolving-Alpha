import test from "node:test";
import assert from "node:assert/strict";
import { createMarketBoardService } from "../market-board-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createCoreSectorService } from "../core-sector-service.mjs";
import { INDICES, INDEX_NAMES } from "../market-defaults.js";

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
  assert.deepEqual([t.index.changePercent, t.breadth.up, t.breadth.down], [-0.8, 1, 2]);
  assert.deepEqual(t.leaders.map((l) => [l.symbol, l.streakText, l.relativePercent, l.held]), [["sh603278", "4 连板后开板", 3.9, false]]);
  assert.deepEqual(t.yours.map((y) => [y.symbol, y.kind, y.note]), [["sz002896", "holding", "持有 1200 股，浮盈 6.2%"], ["sz002050", "watch", "自选"]]);
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind, o.note]), [["sz000001", "holding", "持有 500 股，浮亏 4.3%"], ["sh600000", "watch", "自选"]]);
  assert.equal(board.indices.length, 4);
  assert.ok(quoteCalls.every((c) => c.length <= 20));
});

test("sector data down: leaders keep their quotes, sector parts go blank", async () => {
  const board = await createMarketBoardService({ themes, coreSectors: { snapshot: async () => { throw new Error("x"); } }, market, holdings, watchlist }).snapshot();
  assert.deepEqual([board.sectorState, board.themes[0].index, board.themes[0].breadth, board.themes[0].leaders[0].last, board.themes[0].leaders[0].streakText], ["unavailable", null, null, 10, ""]);
});

test("quotes down: the board still comes back", async () => {
  const blank = { view: async () => ({ positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: null }] }) };
  const board = await createMarketBoardService({ themes, coreSectors, market: { quotes: async () => { throw new Error("x"); } }, holdings: blank, watchlist }).snapshot();
  assert.deepEqual([board.quoteState, board.themes[0].leaders[0].last, board.themes[0].yours[0].note], ["unavailable", null, "持有 1200 股"]);
});

// ---- beyond the brief's three: the controller's rulings and the edges ----

const build = (overrides = {}) =>
  createMarketBoardService({ themes, coreSectors, market, holdings, watchlist, ...overrides }).snapshot();
const rowsOf = (board) => [...board.indices, ...board.themes.flatMap((t) => [...t.leaders, ...t.yours]), ...board.others];

test("the whole board: every field the page reads, sector parts taken as the sector service gives them", async () => {
  const before = Date.now();
  const board = await build();
  assert.ok(Date.parse(board.servedAt) >= before && Date.parse(board.servedAt) <= Date.now());
  assert.deepEqual(Object.keys(board), ["servedAt", "session", "calendarMissing", "quoteState", "sectorState", "sectorDate", "holdingsNote", "indices", "themes", "others"]);
  assert.deepEqual([board.session, board.calendarMissing, board.quoteState, board.sectorState, board.sectorDate, board.holdingsNote], [{ isOpen: true }, false, "fresh", "fresh", "2026-12-04", null]);
  assert.deepEqual(board.indices, INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol], last: 10, changePercent: 1, quality: "current", qualityLabel: "实时" })));
  assert.deepEqual(board.themes, [{
    id: "robotics",
    name: "机器人",
    index: { name: "机器人概念", changePercent: -0.8, asOfDate: "2026-12-04" },
    breadth: { up: 1, down: 2, flat: 0, total: 3 },
    leaders: [{ symbol: "sh603278", name: "大业股份", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", streakText: "4 连板后开板", relativePercent: 3.9, held: false }],
    yours: [
      { symbol: "sz002896", name: "中大力德", kind: "holding", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "持有 1200 股，浮盈 6.2%" },
      { symbol: "sz002050", name: "三花智控", kind: "watch", last: 10, changePercent: 1, quality: "current", qualityLabel: "实时", note: "自选" },
    ],
    followers: [
      { symbol: "sz002896", name: "sz002896", changePercent: -1.9, status: "ok" },
      { symbol: "sz002050", name: "sz002050", changePercent: 0.6, status: "ok" },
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
  // Each code once: indices, leaders, holdings, watchlist. Followers no one owns are not quoted.
  assert.deepEqual(calls.flat().sort(), [...INDICES, "sh603278", "sz002896", "sz000001", "sz002050", "sh600000"].sort());
});

// 16 watched codes outside every theme: 4 indices + 1 leader + 16 = 21 codes known
// at once, asked in two calls; then the 2 held codes no one else lists, in a third.
const many = { list: () => ({ symbols: Array.from({ length: 16 }, (_, i) => `sh6011${String(i).padStart(2, "0")}`), isDefault: false }) };

test("more than 20 codes are asked in groups of at most 20, each code once", async () => {
  const calls = [];
  const spy = { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, session: null, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
  const board = await build({ market: spy, watchlist: many });
  assert.deepEqual(calls.map((c) => c.length), [20, 1, 2]);
  assert.deepEqual(calls[2], ["sz002896", "sz000001"]);
  assert.equal(new Set(calls.flat()).size, 23);
  assert.equal(board.others.length, 17);
  assert.ok(board.others.every((row) => row.last === 10));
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
    const board = await build({ market: scripted(steps), watchlist: many });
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
  // The 21 codes known up front go out as indices, leader, then the watchlist,
  // so the second group holds the last watched code; the held codes no one
  // else lists make the third.
  const secondGroup = ["sh601115"];
  const heldGroup = ["sz002896", "sz000001"];
  for (const [steps, blank] of [
    [["fresh", "throw", "fresh"], secondGroup],
    [["fresh", "unavailable", "fresh"], secondGroup],
    [["fresh", "fresh", "throw"], heldGroup],
    [["fresh", "fresh", "unavailable"], heldGroup],
  ]) {
    const board = await build({ market: scripted(steps), watchlist: many });
    assert.equal(board.quoteState, "unavailable", steps.join());
    const rows = rowsOf(board);
    assert.equal(rows.length, 4 + 1 + 1 + 17);
    for (const row of rows)
      assert.deepEqual([row.last, row.changePercent, row.quality, row.qualityLabel],
        blank.includes(row.symbol) ? [null, null, null, null] : [10, 1, "current", "实时"], `${steps} ${row.symbol}`);
  }
  // The first group failing blanks its rows (indices and leaders among them); the others keep their prices.
  const board = await build({ market: scripted(["throw", "fresh", "fresh"]), watchlist: many });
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
  assert.deepEqual([unknown.index, unknown.breadth, unknown.followers], [null, null, []]);
  assert.deepEqual(unknown.leaders.map((l) => [l.symbol, l.last, l.streakText, l.relativePercent]), [["sz002242", 10, "", null]]);
  // A snapshot the board cannot read is the same as one that failed.
  for (const odd of [null, { date: "2026-12-04", groups: [] }, { date: "2026-12-04", cache: { state: "fresh" }, groups: "none" }]) {
    const blank = await build({ coreSectors: { snapshot: async () => odd } });
    assert.deepEqual([blank.sectorState, blank.sectorDate, blank.themes[0].index, blank.themes[0].followers], ["unavailable", null, null, []], JSON.stringify(odd));
  }
});

// An observation with no bar for the sector's day, as the sector service gives it.
const missingObs = (symbol, name = symbol) => ({ symbol, name, changePercent: null, status: "missing", asOfDate: null, bars: [] });

const assertSectorDown = (board) => {
  assert.deepEqual([board.sectorState, board.sectorDate], ["unavailable", null]);
  assert.ok(board.themes.length > 0);
  for (const theme of board.themes) {
    assert.deepEqual([theme.index, theme.breadth, theme.followers], [null, null, []], theme.id);
    for (const leader of theme.leaders) assert.deepEqual([leader.streakText, leader.relativePercent], ["", null], leader.symbol);
  }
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

test("a usable snapshot with one theme partly missing: that theme's index and breadth are null, the other theme keeps its numbers", async () => {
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
  const board = await build({ themes: two, coreSectors: partial({ up: 1, down: 0, flat: 0, valid: 1, total: 1 }) });
  assert.deepEqual([board.sectorState, board.sectorDate], ["stale", "2026-12-04"]);
  const [robotics, yang] = board.themes;
  assert.deepEqual([robotics.index, robotics.breadth], [null, null]);
  assert.deepEqual(robotics.followers, [
    { symbol: "sz002896", name: "中大力德", changePercent: null, status: "missing" },
    { symbol: "sz002050", name: "三花智控", changePercent: null, status: "missing" },
  ]);
  assert.equal(robotics.leaders[0].streakText, "4 连板后开板");
  assert.deepEqual([yang.index, yang.breadth], [{ name: "某板块", changePercent: 1.2, asOfDate: "2026-12-04" }, { up: 1, down: 0, flat: 0, total: 1 }]);
  assert.deepEqual(yang.followers, [{ symbol: "sz002696", name: "百洋股份", changePercent: 0.7, status: "ok" }]);
  assert.deepEqual(yang.leaders.map((l) => [l.symbol, l.relativePercent]), [["sz002242", 1.3]]);
  // A breadth whose valid count is not a positive number is null too.
  for (const valid of [undefined, "1", -1, NaN, Infinity]) {
    const odd = await build({ themes: two, coreSectors: partial({ up: 1, down: 0, flat: 0, valid, total: 1 }) });
    assert.equal(odd.themes[1].breadth, null, String(valid));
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
  // Indices, leaders and the watchlist go out at once; held codes no one else lists wait for the holdings.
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

test("a board that cannot be built answers with the server's 5xx shape", async (t) => {
  const base = await start(t, { board: { snapshot: async () => { throw new Error("themes.json 的内容不是有效的题材名单，没有改动它。"); } } });
  const res = await fetch(`${base}/api/market/board`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
});

test("without an injected board the route builds one from the server's own services", async (t) => {
  const base = await start(t, { market, coreSectors, holdings, watchlist, themes });
  const res = await fetch(`${base}/api/market/board`);
  assert.equal(res.status, 200);
  const board = await res.json();
  assert.deepEqual(board.themes[0].yours.map((y) => [y.symbol, y.kind]), [["sz002896", "holding"], ["sz002050", "watch"]]);
  assert.deepEqual(board.others.map((o) => o.symbol), ["sz000001", "sh600000"]);
});

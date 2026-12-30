import test from "node:test";
import assert from "node:assert/strict";
import { IDENTITIES } from "../line-answer-contract.mjs";
import { createMarketPage } from "../market-page.js";
import { createRedraw } from "../shell-ui.js";

// Every pending promise chain finishes before the next macrotask.
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
const HTTP = Symbol("http");
const httpError = (status, body) => ({ [HTTP]: { ok: false, status, json: async () => body } });

const row = (symbol, name, last, changePercent, extra = {}) =>
  ({ symbol, name, last, changePercent, quality: "current", qualityLabel: "时点有效", ...extra });
// The shape of the board in the task 10 test, with Chinese names and plausible prices.
const BOARD = {
  servedAt: "2026-12-04T02:42:05.000Z",
  session: { isOpen: true },
  quoteState: "fresh",
  sectorState: "fresh",
  sectorDate: "2026-12-04",
  holdingsNote: null,
  indices: [
    row("sh000001", "上证指数", 3598.12, -1.82), row("sz399001", "深证成指", 10655.4, -2.31),
    row("sz399006", "创业板指", 2341.77, -2.94), row("sh000300", "沪深300", 3989.03, -1.57),
  ],
  themes: [{
    id: "robotics",
    name: "机器人",
    index: { name: "机器人概念", changePercent: -0.8, asOfDate: "2026-12-04" },
    breadth: { up: 1, down: 2, flat: 0, total: 3 },
    leaders: [{ ...row("sh603278", "大业股份", 23.45, 3.1), streakText: "4 连板后开板", relativePercent: 3.9, held: false }],
    yours: [
      { ...row("sz002896", "中大力德", 16.48, 1.1), kind: "holding", note: "持有 1200 股，浮盈 6.2%" },
      { ...row("sz002050", "三花智控", 25.1, 0.6), kind: "watch", note: "自选" },
    ],
    followers: [
      { symbol: "sz002896", name: "中大力德", changePercent: -1.9, status: "ok" },
      { symbol: "sz002050", name: "三花智控", changePercent: 0.6, status: "ok" },
      { symbol: "sh603667", name: "五洲新春", changePercent: -4.4, status: "ok" },
    ],
  }],
  others: [
    { ...row("sz000001", "平安银行", 11.4, -0.9), kind: "holding", note: "持有 500 股，浮亏 4.3%" },
    { ...row("sh600000", "浦发银行", 7.14, 1.2), kind: "watch", note: "自选" },
  ],
};
// The task 9 ranking of its sample pool.
const leaderOf = (symbol, name, streak, brokenCount, firstSealTime, industry) =>
  ({ symbol, name, changePercent: 10.02, streak, brokenCount, firstSealTime, industry });
const STRONGEST = {
  date: "2026-12-04", state: "ok", receivedAt: "2026-12-04T02:30:00.000Z", total: 4, truncated: false, message: null,
  groups: [
    { industry: "IT服务", limitUpCount: 2, leader: leaderOf("sz002268", "卫士通", 3, 1, 93000, "IT服务"),
      members: [leaderOf("sz002268", "卫士通", 3, 1, 93000, "IT服务"), leaderOf("sz000555", "神州信息", 2, 0, 92500, "IT服务")] },
    { industry: "装修建材", limitUpCount: 1, leader: leaderOf("sh603038", "华立股份", 1, 1, 100000, "装修建材"),
      members: [leaderOf("sh603038", "华立股份", 1, 1, 100000, "装修建材")] },
  ],
};
const HISTORY = { symbol: "sh603278", adjustment: "qfq", warnings: [], bars: [
  { date: "2026-12-02", open: 20, high: 21.5, low: 19.8, close: 21.2, volumeShares: 1000 },
  { date: "2026-12-03", open: 21.2, high: 23.3, low: 21, close: 23.32, volumeShares: 1200 },
  { date: "2026-12-04", open: 24, high: 24.5, low: 22.9, close: 23.45, volumeShares: 900 },
] };
const THEMES = { themes: [{ id: "robotics", name: "机器人", description: "", index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
  cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }], followers: [{ symbol: "sz002896", name: "中大力德", role: "同题材观察" }], universeNote: "" }] };

// Answers by address; a PUT echoes what a good server would keep.
const routes = (map) => (url, o = {}) => {
  const put = o.method === "PUT";
  if (url === "/api/market/board") return map.board;
  if (url === "/api/market/strongest") return map.strongest;
  if (url.startsWith("/api/market/history?")) return map.history ?? HISTORY;
  if (url === "/api/watchlist")
    return put ? { symbols: JSON.parse(o.body).symbols, isDefault: false } : map.watchlist ?? { symbols: ["sz002050", "sh600000"], isDefault: false };
  if (url === "/api/themes") return map.themes ?? THEMES;
  if (url === "/api/review" && map.review) return map.review;
  if (url.startsWith("/api/themes/") && put) return map.saveTheme ?? { theme: { id: url.slice("/api/themes/".length), ...JSON.parse(o.body) } };
  if (o.method === "POST" && map.post) return map.post(url, o);
  throw new Error(`unexpected ${o.method ?? "GET"} ${url}`);
};
const copy = (value) => structuredClone(value);
// Only replace decorative icons, so assertions still catch a missing aria-hidden.
const markIcons = (html) => html.replace(/<svg class="icon"[^>]*aria-hidden="true"><path d="[Mm][^"]+"\/><\/svg>/g, "[icon]");

function fixture(t, handler, storage = { getItem: () => null, removeItem() {} }, options = {}) {
  const listeners = new Map(), calls = [], toasts = [], modals = [], edits = [], fields = {}, controls = new Map();
  let closed = 0;
  const on = (type) => listeners.get(type) ?? [];
  const globals = {
    document: {
      hidden: false,
      addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]),
      querySelector: (selector) => fields[selector] ?? null,
      querySelectorAll: (selector) => fields[selector] ?? [],
    },
    fetch: async (url, o) => {
      calls.push({ url, o });
      const value = await handler(url, o);
      return value?.[HTTP] ?? { ok: true, status: 200, json: async () => copy(value) };
    },
    navigator: { onLine: true },
  };
  // After-hooks run first in, first out: the page is left before the globals go,
  // so a read still out lands on an inactive page.
  let page;
  t.after(() => page?.setActive(false));
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  page = createMarketPage({
    onChange() {}, toast: (text) => toasts.push(text), openModal: (...args) => modals.push(args), closeModal: () => closed++,
    getToken: () => "tok", storage, editTheme: (theme) => edits.push(theme), ...options,
  });
  return {
    page, calls, toasts, modals, edits, fields,
    get closed() { return closed; },
    // A click on an element carrying data-<hook>="<action>"; the hook defaults to the page's own.
    click(action, data = {}, hook = "market-page") {
      const key = hook.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      const el = { dataset: { [key]: action, ...data } };
      for (const fn of on("click")) fn({ target: { closest: (selector) => (selector === `[data-${hook}]` ? el : null) } });
    },
    // Typing into a field that carries the given data attributes.
    // `button` stands in for the one the field's form holds.
    type(data, value, type = "input", { button = null, checked, ...extra } = {}) {
      const key = JSON.stringify(data);
      const target = Object.assign(controls.get(key) ?? {}, { dataset: data, value, checked, closest: () => button && { querySelector: () => button },
        matches: (selector) => selector === 'select[data-teach="identity"]' ? data.teach === "identity" : selector.split(", ").some((part) => ["driver", "teach", "settle"].some((name) => part === `[data-${name}]` && name in data)) });
      controls.set(key, target);
      for (const fn of on(type)) fn({ type, target, ...extra });
    },
    toggle(open, hook = "[data-market-page-review]") {
      for (const fn of on("toggle")) fn({ target: { open, matches: (selector) => selector === hook } });
    },
    visible() {
      for (const fn of on("visibilitychange")) fn({});
    },
  };
}

// ---- the brief's six ----

test("the board renders themes, leaders first, then your stocks, then the rest", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /上证指数[\s\S]*深证成指[\s\S]*创业板指[\s\S]*沪深300/);
  // A board without identities (and here without members) shows its leaders labelled 龙头, as before.
  assert.match(html, /机器人[\s\S]*样本 3 只：1 涨 2 跌[\s\S]*<span class="role-pill is-solid">龙头<\/span><strong>大业股份<\/strong>[\s\S]*4 连板后开板/);
  assert.doesNotMatch(html, /比板块/, "the strength against the sector gave its column to the track");
  // A theme the daily review added, on such a board: its leader is 领涨, not 龙头.
  const auto = copy(BOARD);
  auto.themes[0].id = "auto-20261207-03";
  const g = fixture(t, routes({ board: auto }));
  g.page.setActive(true); await settle();
  assert.match(g.page.render(), /<span class="role-pill is-plain">领涨<\/span><strong>大业股份<\/strong>/);
  assert.match(html, /中大力德[\s\S]*持有 1200 股，浮盈 6\.2%/);
  assert.match(html, /不在这些题材里的[\s\S]*平安银行[\s\S]*浦发银行/);
  assert.doesNotMatch(html, /data-mode|模拟研究|合成/);
});

test("我关注的 lists the themes strongest first: limit-ups, then the highest streak, then the average change", async (t) => {
  const theme = (id, name, strength) => ({ ...copy(BOARD.themes[0]), id, name, ...(strength === undefined ? {} : { strength }) });
  const board = { ...copy(BOARD), themes: [
    theme("calm", "甲题材", { limitUps: 0, topStreak: 0, averageChange: 1.5 }),
    theme("blank", "乙题材", { limitUps: 0, topStreak: 0, averageChange: null }),
    theme("tall", "丙题材", { limitUps: 1, topStreak: 4, averageChange: -2 }),
    theme("wide", "丁题材", { limitUps: 3, topStreak: 1, averageChange: 0.4 }),
    theme("short", "戊题材", { limitUps: 1, topStreak: 2, averageChange: 6 }),
    theme("down", "己题材", { limitUps: 0, topStreak: 0, averageChange: -0.7 }),
  ] };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  const order = [...html.matchAll(/<span class="theme-label">([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(order, ["丁题材", "丙题材", "戊题材", "甲题材", "己题材", "乙题材"]);
  // The count that puts a theme first is on its head; a theme with none says nothing.
  assert.match(html, /丁题材<\/span><span class="n up">涨停 3 只<\/span>/);
  assert.doesNotMatch(html, /甲题材<\/span><span class="n up">/);
  assert.match(html, /题材按强度排：先比今天名单里涨停几只/);
  // The strongest is picked by default, and stays picked when the order changes.
  assert.match(html, /class="theme-toggle is-picked"[^>]*data-theme-id="wide"/);
  board.themes.find((item) => item.id === "calm").strength.limitUps = 5;
  f.click("refresh"); await settle();
  const after = f.page.render();
  assert.equal([...after.matchAll(/<span class="theme-label">([^<]+)<\/span>/g)][0][1], "甲题材");
  assert.match(after, /class="theme-toggle is-picked"[^>]*data-theme-id="wide"/);

  // A board that gives no strength keeps its own order.
  const plain = { ...copy(BOARD), themes: [theme("b", "乙题材"), theme("a", "甲题材")] };
  const g = fixture(t, routes({ board: plain }));
  g.page.setActive(true); await settle();
  assert.deepEqual([...g.page.render().matchAll(/<span class="theme-label">([^<]+)<\/span>/g)].map((m) => m[1]), ["乙题材", "甲题材"]);
});

test("switching to the strongest view fetches the pool and explains whose grouping it is", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.ok(f.calls.some((c) => c.url === "/api/market/strongest"));
  assert.match(f.page.render(), /IT服务[\s\S]*涨停 2 家[\s\S]*3 连板，炸过 1 次[\s\S]*分组和领涨都是行情源给的/);
});

test("pool unavailable: plain message, and the first view is untouched", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: { state: "unavailable", message: "涨停池暂时拿不到。", groups: [] } }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.match(f.page.render(), /涨停池暂时拿不到。/);
  f.click("view", { view: "mine" }); await settle();
  assert.match(f.page.render(), /大业股份/);
});

test("board request fails after a good one: banner plus the previous data", async (t) => {
  let fail = false;
  const f = fixture(t, (url) => { if (url === "/api/market/board" && fail) throw new Error("503"); return routes({ board: BOARD })(url); });
  f.page.setActive(true); await settle();
  fail = true; f.click("refresh"); await settle();
  assert.match(f.page.render(), /行情暂时拿不到，下面是上一次的数据。[\s\S]*大业股份/);
});

test("following an industry saves it as a theme with the write token", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  f.click("follow", { industry: "IT服务" }); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT" && c.url.startsWith("/api/themes/t-"));
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(put.o.body).cores.map((s) => s.symbol), ["sz002268"]);
});

test("an old browser watchlist moves to the server once", async (t) => {
  const storage = new Map([["lunhui.watch.v1", JSON.stringify(["sz002242", "sh600261"])]]);
  const f = fixture(t, routes({ board: BOARD, watchlist: { symbols: ["sz002685"], isDefault: true } }), { getItem: (k) => storage.get(k) ?? null, removeItem: (k) => storage.delete(k) });
  f.page.setActive(true); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT" && c.url === "/api/watchlist");
  assert.deepEqual(JSON.parse(put.o.body), { symbols: ["sz002242", "sh600261"] });
  assert.equal(storage.has("lunhui.watch.v1"), false);
  assert.deepEqual(f.page.getWatch(), ["sz002242", "sh600261"]);
});

// ---- the addendum's rulings and the carried-over behaviours ----

test("everything placed into the page is escaped", async (t) => {
  const evil = '<img src=x onerror=1>"';
  const board = copy(BOARD);
  board.holdingsNote = evil;
  board.themes[0].name = evil;
  board.themes[0].index.name = evil;
  board.themes[0].leaders[0] = { ...board.themes[0].leaders[0], name: evil, streakText: evil, quality: "stale", qualityLabel: evil };
  board.themes[0].yours[0].note = evil;
  board.themes[0].followers[0].name = evil;
  board.others[1].name = evil;
  const strongest = copy(STRONGEST);
  strongest.message = evil;
  strongest.groups[0].industry = evil;
  strongest.groups[0].leader.name = evil;
  const f = fixture(t, routes({ board, strongest }));
  f.page.setActive(true); await settle();
  let html = f.page.render();
  assert.doesNotMatch(html, /<img|onerror=1>"/);
  assert.match(html, /&lt;img src=x onerror=1&gt;&quot;/);
  f.click("view", { view: "top" }); await settle();
  html = f.page.render();
  assert.doesNotMatch(html, /<img|onerror=1>"/);
  assert.match(html, /data-industry="&lt;img src=x onerror=1&gt;&quot;"/);
  // The page finds the group by the attribute's decoded value; a theme name keeps at most 12 characters.
  f.click("follow", { industry: evil }); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT");
  assert.equal(JSON.parse(put.o.body).name, "<img src=x o");
});

test("the follow request: leader as the core, the rest of the group as followers, blank names left out", async (t) => {
  const strongest = copy(STRONGEST);
  const members = Array.from({ length: 25 }, (_, i) => leaderOf(`sz0020${String(10 + i)}`, i === 1 ? "  " : i === 2 ? null : `股${i}`, 1, 0, 93000 + i, "IT服务"));
  strongest.groups[0] = { industry: "一个名字超过十二个字的行业分组示例", limitUpCount: 25, leader: members[0], members };
  const f = fixture(t, routes({ board: BOARD, strongest }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  f.click("follow", { industry: "一个名字超过十二个字的行业分组示例" }); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT");
  assert.match(put.url, /^\/api\/themes\/t-[0-9a-z]+$/);
  assert.equal(put.o.headers["Content-Type"], "application/json");
  const body = JSON.parse(put.o.body);
  assert.deepEqual(Object.keys(body), ["name", "index", "cores", "followers"]);
  assert.equal(body.name, "一个名字超过十二个字的行");
  assert.equal(body.index, null);
  assert.deepEqual(body.cores, [{ symbol: "sz002010", name: "股0" }]);
  assert.equal(body.followers.length, 20);
  assert.deepEqual(body.followers.slice(0, 3), [{ symbol: "sz002011" }, { symbol: "sz002012" }, { symbol: "sz002013", name: "股3" }]);
  // Saved: back to the first view, the board asked again.
  const boards = f.calls.filter((c) => c.url === "/api/market/board").length;
  assert.equal(boards, 2);
  assert.match(f.page.render(), /data-view="mine" aria-pressed="true"/);
});

test("a refused follow shows the server's reason and stays on the strongest view", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST, saveTheme: httpError(400, { error: { code: "INVALID_REQUEST", message: "题材最多 16 个，先删掉一个再加。" } }) }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  f.click("follow", { industry: "IT服务" }); await settle();
  assert.deepEqual(f.toasts, ["题材最多 16 个，先删掉一个再加。"]);
  assert.match(f.page.render(), /data-view="top" aria-pressed="true"/);
  assert.equal(f.calls.filter((c) => c.url === "/api/market/board").length, 1);
});

test("an industry already in the list reads 已关注 instead of a follow button", async (t) => {
  const strongest = copy(STRONGEST);
  strongest.groups[1].industry = "机器人";
  const f = fixture(t, routes({ board: BOARD, strongest }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  const html = f.page.render();
  assert.match(html, /data-industry="IT服务"/);
  assert.doesNotMatch(html, /data-industry="机器人"/);
  assert.match(html, /华立股份<\/strong><small>首板，炸过 1 次<\/small>[\s\S]*已关注/);
});

test("pool notes: stale, empty and a cut-off pool each say so", async (t) => {
  const pool = { strongest: { ...copy(STRONGEST), state: "stale" } };
  const f = fixture(t, (url, o) => routes({ board: BOARD, ...pool })(url, o));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.match(f.page.render(), /涨停池这次没拿到，下面是 10:30 的。[\s\S]*IT服务/);
  pool.strongest = { ...copy(STRONGEST), state: "empty", groups: [] };
  f.click("refresh"); await settle();
  assert.match(f.page.render(), /今天还没有涨停的。/);
  pool.strongest = { ...copy(STRONGEST), truncated: true, message: "涨停的太多，这里只有前 200 只（共 350 只）。" };
  f.click("refresh"); await settle();
  assert.match(f.page.render(), /涨停的太多，这里只有前 200 只（共 350 只）。[\s\S]*IT服务/);
  // A request that fails keeps the last pool, marked as such.
  pool.strongest = undefined;
  f.click("refresh"); await settle();
  assert.match(f.page.render(), /涨停池这次没拿到，下面是 10:30 的。[\s\S]*IT服务/);
});

test("a pool that is unavailable without a message still says so", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: { date: null, state: "unavailable", receivedAt: null, total: 0, truncated: false, groups: [], message: null } }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.match(f.page.render(), /<p class="wb-warn"><span>涨停池暂时拿不到。<\/span><\/p>/);
});

test("no board yet and the request fails: the short line, no stale rows", async (t) => {
  const f = fixture(t, routes({ board: httpError(503, { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } }) }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /行情暂时拿不到。/);
  assert.doesNotMatch(html, /下面是上一次的数据/);
  // The index names are fixed, so the strip still reads.
  assert.match(html, /上证指数[\s\S]*—/);
});

test("quotes and sectors down on a board that came back: their lines, blanks and no breadth", async (t) => {
  const board = copy(BOARD);
  Object.assign(board, { quoteState: "unavailable", sectorState: "unavailable", sectorDate: null });
  board.themes[0].breadth = null;
  board.themes[0].index = null;
  board.themes[0].followers = [];
  board.themes[0].leaders[0] = { ...board.themes[0].leaders[0], last: null, changePercent: null, quality: null, qualityLabel: null, streakText: "", relativePercent: null };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /行情暂时拿不到。/);
  assert.match(html, /板块日线暂时拿不到，板块指数的涨跌、龙头的连板和强弱先不显示。/);
  assert.doesNotMatch(html, /涨跌分布先不显示/, "the up/down count comes from the quotes now, not from the daily bars");
  assert.doesNotMatch(html, /样本 \d+ 只/);
  assert.match(html, /大业股份<\/strong><\/span><\/button><div>—<\/div><div>—<\/div>/);
  assert.doesNotMatch(html, /板块 null|板块 \S+ 日线/);
  // A server-side stale quote cache is the previous data too.
  board.quoteState = "stale";
  f.click("refresh"); await settle();
  assert.match(f.page.render(), /行情暂时拿不到，下面是上一次的数据。/);
});

test("final fix M1: sector data from an earlier read says so; fresh or cached sector data says nothing", async (t) => {
  const STALE_SECTORS = "板块日线有一部分不是最新的，板块指数的涨跌、龙头的连板和强弱可能还是上一个交易日的。";
  for (const [sectorState, said] of [["stale", STALE_SECTORS], ["warm", STALE_SECTORS], [undefined, STALE_SECTORS], ["fresh", null], ["cached", null]]) {
    const board = { ...copy(BOARD), sectorState };
    const f = fixture(t, routes({ board }));
    f.page.setActive(true); await settle();
    const html = f.page.render();
    const warnings = [...html.matchAll(/<p class="wb-warn"><span>([^<]*)<\/span><\/p>/g)].map((m) => m[1]);
    assert.deepEqual(warnings, said ? [said] : [], String(sectorState));
    assert.doesNotMatch(html, /板块日线暂时拿不到/, String(sectorState));
    f.page.setActive(false);
  }
});

test("final fix M3: past the trading calendar the page says once that price dates cannot be checked", async (t) => {
  const CALENDAR = "交易日历还没补到这一天，价格日期没法核对。";
  const board = { ...copy(BOARD), calendarMissing: true, session: { isOpen: false, label: "交易日历未知", expectedQuoteDate: null } };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /^<p class="wb-warn"><span>交易日历还没补到这一天，价格日期没法核对。<\/span><\/p><div class="index-strip">/);
  assert.equal(html.split(CALENDAR).length, 2, "said once");
  board.calendarMissing = false;
  f.click("refresh"); await settle();
  assert.doesNotMatch(f.page.render(), /交易日历还没补到/);
});

test("breadth counts what has no data; a stale or missing quote shows its label, a live or closing one does not", async (t) => {
  const board = copy(BOARD);
  board.themes[0].breadth = { up: 3, down: 4, flat: 0, total: 8 };
  board.indices[0] = { ...board.indices[0], quality: "close", qualityLabel: "收盘/休市行情" };
  board.indices[1] = { ...board.indices[1], quality: "stale", qualityLabel: "行情延迟" };
  board.themes[0].yours[0] = { ...board.themes[0].yours[0], quality: "close", qualityLabel: "收盘/休市行情" };
  board.themes[0].yours[1] = { ...board.themes[0].yours[1], quality: "missing", qualityLabel: "未返回行情", last: null, changePercent: null };
  board.others[0] = { ...board.others[0], quality: "stale", qualityLabel: "上次成功行情", changePercent: -2.04 };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /样本 8 只：3 涨 4 跌，1 只没数据/);
  assert.match(html, /中大力德[\s\S]*?持有 1200 股，浮盈 6\.2%<\/div><\/div>/);
  assert.match(html, /三花智控[\s\S]*?<div>—<\/div><div>—<\/div><div><span class="wb-flag">未返回行情<\/span><\/div>/);
  assert.match(html, /平安银行[\s\S]*?<div class="down">−2\.0%<\/div><div>持有 500 股，浮亏 4\.3%<span class="wb-flag">上次成功行情<\/span>/);
  assert.match(html, /深证成指[\s\S]*?−2\.31%<\/span> <span class="wb-flag">行情延迟<\/span>/);
  assert.doesNotMatch(html, /收盘\/休市行情|时点有效/);
});

test("the holdings note shows once, above the list", async (t) => {
  const board = { ...copy(BOARD), holdingsNote: "卖出数量超过了持有数量。" };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.equal(html.split("卖出数量超过了持有数量。").length, 2);
  assert.ok(html.indexOf("卖出数量超过了持有数量。") < html.indexOf("theme-head"));
});

test("no themes: the plain line, the others group and a way to add one", async (t) => {
  const board = { ...copy(BOARD), themes: [] };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /还没有题材。加一个题材，或者去&quot;最强行业&quot;里点关注。/);
  assert.match(markIcons(html), /<h1>\[icon\]题材和龙头<\/h1>.*?data-market-page="add-theme">\[icon\]添加题材<\/button><\/header>.*?不在这些题材里的.*?data-market-page="edit-watch".*?平安银行/s);
  assert.ok(!f.calls.some((c) => c.url.startsWith("/api/market/history")));
});

test("the right column: the selected stock's daily candles, then news; no follower list", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sh603278"));
  const html = f.page.render();
  assert.match(html, /<h2>大业股份 日 K<\/h2>[\s\S]*机器人的龙头，4 连板后开板/);
  assert.match(html, /<svg class="wb-candles"[\s\S]*<g class="up">[\s\S]*<g class="down">[\s\S]*<\/svg>[\s\S]*近 3 个交易日，前复权/);
  // The up/down count stays in the theme's heading; the list of followers is gone.
  assert.doesNotMatch(html, /跟着走的|breadth-bar|五洲新春/);
  assert.match(html, /<h2>机器人的消息<\/h2><p class="wb-cap">消息还没接上。<\/p>/);
  // The daily bars are kept for 300 seconds.
  f.click("refresh"); await settle();
  assert.equal(f.calls.filter((c) => c.url.startsWith("/api/market/history")).length, 1);
});

test("daily K ranges slice the same history without another request", async (t) => {
  const dates = [...[16, 17, 18, 19, 20, 23, 24, 25, 26, 27].map((d) => "2026-11-" + d), ...DATES];
  const history = { ...HISTORY, bars: dates.map((date) => ({ ...HISTORY.bars[0], date })) };
  const f = fixture(t, routes({ board: BOARD, history }));
  f.page.setActive(true); await settle();
  const reads = f.calls.length;
  assert.match(f.page.render(), /aria-label="日 K 范围">.*?10 日.*?20 日.*?data-range="0" aria-pressed="true">全部/);
  for (const range of ["10", "20", "0"]) {
    f.click("range", { range }); await settle();
    const html = f.page.render();
    const days = dates.slice(-Number(range));
    assert.deepEqual([...html.matchAll(/data-range="(\d+)" aria-pressed="true"/g)].map((m) => m[1]), [range]);
    assert.deepEqual([...html.matchAll(/<g class="(?:up|down)"><title>([\d-]+) /g)].map((m) => m[1]), days);
    assert.equal(f.calls.length, reads);
  }
});

test("selecting a watched stock in a theme switches its daily K and keeps the theme news", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /data-market-page="select" data-theme-id="robotics" data-symbol="sz002050" aria-pressed="false"><strong>三花智控<\/strong><small>自选<\/small>/);
  f.click("select", { themeId: "robotics", symbol: "sz002050" }); await settle();
  const html = f.page.render();
  assert.match(html, /data-symbol="sz002050" aria-pressed="true"/);
  assert.match(html, /data-scroll-key="detail-robotics-sz002050".*?<h2>三花智控 日 K<\/h2><p class="wb-cap">机器人的自选<\/p>/s);
  assert.match(html, /SZ002050.*?25\.10.*?\+0\.60%.*?wb-candles.*?<h2>机器人的消息<\/h2>/s);
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sz002050"));
});

test("a leader on ChiNext or STAR gets its daily K like any other; select picks theme and leader", async (t) => {
  const board = copy(BOARD);
  board.themes[0].leaders.push({ ...row("sh688836", "宇树科技", 80.1, -1.2), streakText: "", relativePercent: -0.4, held: true });
  board.themes[0].yours.push({ ...row("sz300718", "长盛轴承", 60.2, 2.1), kind: "holding", note: "持有 100 股" });
  board.themes.push({ ...copy(BOARD.themes[0]), id: "media", name: "传媒", yours: [], leaders: [{ ...row("sh600825", "新华传媒", 8.76, 0.9), streakText: "首板", relativePercent: 2, held: false }] });
  board.themes.push({ ...copy(BOARD.themes[0]), id: "hardtech-optical", name: "硬科技·光模块", yours: [], leaders: [{ ...row("sz300308", "中际旭创", 416.75, 0.8), streakText: "", relativePercent: 0.3, held: false }] });
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  let html = f.page.render();
  assert.match(html, /宇树科技<\/strong><\/span><small>持仓<\/small>/);
  assert.match(html, /data-market-page="select" data-theme-id="robotics" aria-pressed="true" aria-label="查看机器人的日 K 和消息"/);
  // A holding of the theme on ChiNext can be picked like one on the main board.
  assert.match(html, /data-market-page="select" data-theme-id="robotics" data-symbol="sz300718" aria-pressed="false"><strong>长盛轴承<\/strong>/);
  f.click("select", { themeId: "robotics", symbol: "sh688836" }); await settle();
  html = f.page.render();
  assert.match(html, /<h2>宇树科技 日 K<\/h2>[\s\S]*<svg class="wb-candles"/);
  assert.doesNotMatch(html, /只支持沪深主板/);
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sh688836"));
  f.click("select", { themeId: "hardtech-optical" }); await settle();
  html = f.page.render();
  assert.match(html, /<h2>中际旭创 日 K<\/h2>[\s\S]*<svg class="wb-candles"/);
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sz300308"));
  f.click("select", { themeId: "media" }); await settle();
  html = f.page.render();
  assert.match(html, /data-market-page="select" data-theme-id="media" aria-pressed="true" aria-label="查看传媒的日 K 和消息"/);
  assert.match(html, /<h2>新华传媒 日 K<\/h2>[\s\S]*传媒的龙头，首板/);
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sh600825"));
});

test("the freshness line, refresh and pause", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true);
  assert.match(f.page.render(), /data-market-page="refresh" aria-busy="true"/);
  await settle();
  const html = markIcons(f.page.render());
  assert.match(html, /class="market-status"><p class="freshness"><span>行情 10:42:05，腾讯；板块 2026-12-04 日线<\/span><button type="button" data-market-page="refresh" aria-busy="false">\[icon\]刷新<\/button><button type="button" data-market-page="pause">\[icon\]暂停<\/button>/);
  f.click("pause");
  assert.match(markIcons(f.page.render()), /已暂停<\/span>.*?data-market-page="pause">\[icon\]继续<\/button>/);
});

test("the freshness line says the session once", async (t) => {
  const board = { ...copy(BOARD), servedAt: "2026-12-04T07:00:03.000Z", session: { isOpen: false, label: "常规竞价已结束" } };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /class="freshness"><span>行情 15:00:03，腾讯（常规竞价已结束）；板块 2026-12-04 日线<\/span><button/);
  assert.equal(html.split("常规竞价已结束").length, 2);
});

test("refresh() reads the board again now while active, the pool too in that view, and nothing while inactive", async (t) => {
  const board = copy(BOARD), strongest = copy(STRONGEST);
  // The pool answers a macrotask later than the board, so only a promise that waits for it sees it.
  const f = fixture(t, async (url, o) => {
    if (url === "/api/market/strongest") await new Promise((resolve) => setImmediate(resolve));
    return routes({ board, strongest })(url, o);
  });
  const count = (url) => f.calls.filter((c) => c.url === url).length;
  await f.page.refresh();
  assert.equal(f.calls.length, 0);
  f.page.setActive(true); await settle();
  assert.equal(count("/api/market/board"), 1);
  board.indices[0].last = 3612.5;
  await f.page.refresh(); // settles once the read is done, without waiting further
  assert.equal(count("/api/market/board"), 2);
  assert.match(f.page.render(), /上证指数<\/span> <b>3,612\.50<\/b>/);
  f.click("view", { view: "top" }); await settle();
  const pools = count("/api/market/strongest");
  strongest.groups[1].industry = "通信设备";
  await f.page.refresh();
  assert.deepEqual([count("/api/market/board"), count("/api/market/strongest")], [3, pools + 1]);
  assert.match(f.page.render(), /通信设备/);
  f.page.setActive(false);
  const before = f.calls.length;
  await f.page.refresh();
  assert.equal(f.calls.length, before);
});

test("a board read already out is not doubled when the page becomes visible again", async (t) => {
  const pending = [];
  const f = fixture(t, (url, o) => (url === "/api/market/board" ? new Promise((resolve) => pending.push(resolve)) : routes({})(url, o)));
  f.page.setActive(true); await settle();
  f.visible(); await settle();
  assert.equal(pending.length, 1);
  pending[0](copy(BOARD)); await settle();
  f.visible(); await settle();
  assert.equal(pending.length, 2);
  pending[1](copy(BOARD)); await settle();
});

test("leaving the page aborts the reads still out", async (t) => {
  const f = fixture(t, (url, o) => (url === "/api/market/board" ? new Promise(() => {}) : routes({})(url, o)));
  f.page.setActive(true); await settle();
  const [board] = f.calls.filter((c) => c.url === "/api/market/board");
  assert.equal(board.o.signal.aborted, false);
  f.page.setActive(false);
  assert.equal(board.o.signal.aborted, true);
});

test("刷新 does not stack reads; a read that replaces another aborts it", async (t) => {
  const pending = [];
  const f = fixture(t, (url, o) => (url === "/api/market/board" ? new Promise((resolve) => pending.push(resolve)) : routes({})(url, o)));
  const boards = () => f.calls.filter((c) => c.url === "/api/market/board");
  f.page.setActive(true); await settle();
  pending[0](copy(BOARD)); await settle();
  f.click("refresh"); f.click("refresh"); f.click("refresh"); await settle();
  assert.equal(boards().length, 2, "three quick clicks, one board request in flight");
  // refresh() (the shell's, and the page's own after a save) replaces the read that is out.
  const replaced = f.page.refresh(); await settle();
  assert.equal(boards().length, 3);
  assert.deepEqual(boards().map((c) => c.o.signal.aborted), [false, true, false]);
  const board = copy(BOARD);
  board.indices[0].last = 3612.5;
  pending[2](board); await replaced;
  // A late answer to the aborted read changes nothing.
  pending[1](copy(BOARD)); await settle();
  assert.match(f.page.render(), /上证指数<\/span> <b>3,612\.50<\/b>/);
});

// A hand clock for setTimeout / clearTimeout (setImmediate stays real, so settle() works).
// Installed after the fixture, so its after-hook runs once the page has been left.
function fakeClock(t) {
  let now = 0, nextId = 1;
  const timers = new Map();
  const fakes = {
    setTimeout: (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => Object.defineProperty(globalThis, name, original));
  }
  return {
    tick(ms) {
      now += ms;
      const due = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) if (timers.delete(id)) timer.fn();
    },
  };
}

test("polls every 15 s while the session is open, 60 s otherwise, and not while paused", async (t) => {
  const board = copy(BOARD);
  const f = fixture(t, (url, o) => routes({ board })(url, o));
  const clock = fakeClock(t);
  const boards = () => f.calls.filter((c) => c.url === "/api/market/board").length;
  f.page.setActive(true); await settle();
  assert.equal(boards(), 1);
  clock.tick(14999); await settle();
  assert.equal(boards(), 1);
  board.session = { isOpen: false };
  clock.tick(1); await settle();
  assert.equal(boards(), 2);
  clock.tick(59999); await settle();
  assert.equal(boards(), 2);
  clock.tick(1); await settle();
  assert.equal(boards(), 3);
  f.click("pause");
  clock.tick(600000); await settle();
  assert.equal(boards(), 3);
  f.click("pause"); await settle();
  assert.equal(boards(), 4);
  f.page.setActive(false);
  clock.tick(600000); await settle();
  assert.equal(boards(), 4);
});

test("final fix S1: the board read waits up to 20 s, the other reads 12 s", async (t) => {
  // No answer ever comes; like a real fetch, the read fails once it is aborted.
  const hang = (o) => new Promise((resolve, reject) => o.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const f = fixture(t, (url, o) => (url === "/api/market/board" ? hang(o) : routes({})(url, o)));
  const clock = fakeClock(t);
  f.page.setActive(true); await settle();
  const [board] = f.calls.filter((c) => c.url === "/api/market/board");
  clock.tick(19999); await settle();
  assert.equal(board.o.signal.aborted, false, "still waiting after 12 s");
  clock.tick(1); await settle();
  assert.equal(board.o.signal.aborted, true);
  assert.match(f.page.render(), /行情暂时拿不到。/);
  // The strongest list keeps the shared 12 s limit.
  const g = fixture(t, (url, o) => (url === "/api/market/strongest" ? hang(o) : routes({ board: BOARD })(url, o)));
  g.page.setActive(true); await settle();
  g.click("view", { view: "top" }); await settle();
  const [read] = g.calls.filter((c) => c.url === "/api/market/strongest");
  clock.tick(12000); await settle();
  assert.equal(read.o.signal.aborted, true);
});

// The watchlist editor's own rules are in watch-editor.test.mjs; these check the page's wiring.
test("编辑自选 opens the watchlist dialog with the board's names; a save reads the board again", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  f.click("edit-watch");
  const [title, body] = f.modals.at(-1);
  assert.equal(title, "编辑自选");
  assert.match(body, /value="sz002050" checked>\s*三花智控 002050[\s\S]*value="sh600000" checked>\s*浦发银行 600000/);
  Object.assign(f.fields, {
    "[data-watch-editor-keep]": [{ value: "sz002050", checked: true }, { value: "sh600000", checked: false }],
    "#watch-add": { value: "600519" },
    "#watch-error": { textContent: "", hidden: true },
  });
  f.click("save", {}, "watch-editor"); await settle();
  assert.deepEqual(f.page.getWatch(), ["sz002050", "sh600519"]);
  assert.equal(f.closed, 1);
  assert.equal(f.calls.filter((c) => c.url === "/api/market/board").length, 2);
});

test("getWatch gives the watchlist codes only, read once across visits", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  assert.deepEqual(f.page.getWatch(), []);
  f.page.setActive(true); await settle();
  assert.deepEqual(f.page.getWatch(), ["sz002050", "sh600000"]);
  f.page.setActive(false); f.page.setActive(true); await settle();
  assert.equal(f.calls.filter((c) => c.url === "/api/watchlist").length, 1);
});

test("loadWatch reads the watchlist once on an inactive page, with no board read; a second call reads nothing", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  await f.page.loadWatch();
  await settle();
  assert.deepEqual(f.calls.map((c) => c.url), ["/api/watchlist"]);
  assert.deepEqual(f.page.getWatch(), ["sz002050", "sh600000"]);
  assert.equal(await f.page.loadWatch(), undefined);
  await settle();
  assert.deepEqual(f.calls.map((c) => c.url), ["/api/watchlist"], "already loaded: nothing fetched");
  // Opening 行情 afterwards reads the board, not the watchlist again.
  f.page.setActive(true); await settle();
  assert.equal(f.calls.filter((c) => c.url === "/api/watchlist").length, 1);
  assert.ok(f.calls.some((c) => c.url === "/api/market/board"));
});

test("loadWatch shares a read in flight, never rejects, and moves an old browser list without reading the board", async (t) => {
  const storage = new Map([["lunhui.watch.v1", JSON.stringify(["sz002242", "sh600261"])]]);
  const f = fixture(t, routes({ board: BOARD, watchlist: { symbols: ["sz002685"], isDefault: true } }), { getItem: (k) => storage.get(k) ?? null, removeItem: (k) => storage.delete(k) });
  await Promise.all([f.page.loadWatch(), f.page.loadWatch()]);
  await settle();
  assert.equal(f.calls.filter((c) => c.url === "/api/watchlist" && !c.o?.method).length, 1, "one read for two calls");
  const put = f.calls.find((c) => c.o?.method === "PUT" && c.url === "/api/watchlist");
  assert.deepEqual(JSON.parse(put.o.body), { symbols: ["sz002242", "sh600261"] });
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(f.page.getWatch(), ["sz002242", "sh600261"]);
  assert.ok(!f.calls.some((c) => c.url.startsWith("/api/market/")), "the page stays inactive: no board, no pool");
});

test("loadWatch resolves when the read fails, and the next call tries again", async (t) => {
  const f = fixture(t, () => httpError(503, { error: { message: "down" } }));
  await assert.doesNotReject(f.page.loadWatch());
  assert.deepEqual(f.page.getWatch(), []);
  await assert.doesNotReject(f.page.loadWatch());
  assert.equal(f.calls.filter((c) => c.url === "/api/watchlist").length, 2);
});

test("编辑题材 opens the editor with the saved theme; 添加题材 opens it empty", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(markIcons(html), /class="wb-pill" data-market-page="edit-theme" data-theme-id="robotics" aria-label="改机器人" title="编辑题材">\[icon\]<\/button>/);
  f.click("edit-theme", { themeId: "robotics" }); await settle();
  assert.deepEqual(f.edits, [THEMES.themes[0]]);
  f.click("add-theme");
  assert.deepEqual(f.edits.at(-1), null);
});

test("two quick 改 clicks: the replaced themes read is dropped silently and the editor opens once", async (t) => {
  // The themes read answers on the next turn unless it is aborted first, as a real fetch is.
  const themesRead = (url, o) => new Promise((resolve, reject) => {
    o.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    setImmediate(() => resolve(copy(THEMES)));
  });
  const f = fixture(t, (url, o) => (url === "/api/themes" ? themesRead(url, o) : routes({ board: BOARD })(url, o)));
  f.page.setActive(true); await settle();
  f.click("edit-theme", { themeId: "robotics" });
  f.click("edit-theme", { themeId: "robotics" });
  await settle();
  const reads = f.calls.filter((c) => c.url === "/api/themes");
  assert.deepEqual(reads.map((c) => c.o.signal.aborted), [true, false]);
  assert.deepEqual(f.toasts, []);
  assert.deepEqual(f.edits, [THEMES.themes[0]]);
});

test("final fix S11: 加一个题材 after 改 drops the 改 read still out, so it cannot replace the empty dialog", async (t) => {
  // The themes read answers on the next turn, as a real one would, unless aborted.
  const themesRead = (url, o) => new Promise((resolve, reject) => {
    o.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    setImmediate(() => resolve(copy(THEMES)));
  });
  const f = fixture(t, (url, o) => (url === "/api/themes" ? themesRead(url, o) : routes({ board: BOARD })(url, o)));
  f.page.setActive(true); await settle();
  f.click("edit-theme", { themeId: "robotics" });
  f.click("add-theme");
  assert.deepEqual(f.edits, [null]);
  await settle();
  assert.deepEqual(f.edits, [null], "the late 改 read opened nothing");
  assert.deepEqual(f.toasts, []);
  // 改 still works afterwards.
  f.click("edit-theme", { themeId: "robotics" }); await settle();
  assert.deepEqual(f.edits, [null, THEMES.themes[0]]);
});

test("the review by date sits in a closed disclosure and is active only while open on this page", async (t) => {
  const log = [];
  const coreSectorUI = { render: () => "<section>回看面板</section>", setActive: (active) => log.push(active) };
  const f = fixture(t, routes({ board: BOARD }), undefined, { coreSectorUI });
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<details data-market-page-review><summary>按日期回看题材<\/summary><section>回看面板<\/section><\/details>/);
  assert.ok(!log.includes(true));
  f.toggle(true);
  assert.equal(log.at(-1), true);
  assert.match(f.page.render(), /<details data-market-page-review open>/);
  f.page.setActive(false);
  assert.equal(log.at(-1), false);
  f.page.setActive(true);
  assert.equal(log.at(-1), true);
  f.toggle(false);
  assert.equal(log.at(-1), false);
});

test("reads only while active; reads carry no method and no token", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST }));
  f.click("refresh"); f.click("view", { view: "top" }); await settle();
  assert.equal(f.calls.length, 0);
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.ok(f.calls.length > 0);
  assert.ok(f.calls.every((c) => !c.o?.method && !c.o?.headers));
});

// ---- the daily review under the index strip ----

const REVIEW = {
  review: { v: 1, date: "2026-12-07", headline: "加了 1 个题材：IT服务Ⅱ", text: '2026-12-07 收盘复盘\n\n1. IT服务Ⅱ：已加成题材"IT服务Ⅱ"。\n   相关个股：<甲>、乙。' },
  pending: null,
  schedule: { time: "07:30", timeZone: "America/New_York" },
};

test("the latest daily review sits folded under the index strip, and stays unfolded across redraws once opened", async (t) => {
  const f = fixture(t, routes({ board: BOARD, review: REVIEW }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /index-strip[\s\S]*<details class="day-review" data-market-page-daily><summary>12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ<\/summary>[\s\S]*题材和龙头/);
  assert.ok(html.includes('<div class="day-review-text">2026-12-07 收盘复盘\n\n1. IT服务Ⅱ：已加成题材&quot;IT服务Ⅱ&quot;。\n   相关个股：&lt;甲&gt;、乙。</div>'), "the text is escaped and keeps its lines");
  f.toggle(true, "[data-market-page-daily]");
  assert.match(f.page.render(), /<details class="day-review" data-market-page-daily open>/);
  assert.doesNotMatch(f.page.render(), /data-market-page-review open/, "the other disclosure is not opened with it");
  f.toggle(false, "[data-market-page-daily]");
  assert.doesNotMatch(f.page.render(), /data-market-page-daily open/);
});

const rounds = (day, over = {}) => ({ day, today: true, tried: 5, ok: 2, failed: 3, naming: { tried: 4, ok: 1 }, answers: { tried: 1, ok: 1 }, reasons: ["步数用完了", "超时了"], lastOk: false, ...over });

test("the line says how many of the day's model runs did not come through, and why, while the last one did not either", async (t) => {
  const shown = async (model) => {
    const f = fixture(t, routes({ board: BOARD, review: { ...REVIEW, model } }));
    f.page.setActive(true); await settle();
    return /<summary>([^<]*)<\/summary>/.exec(f.page.render())?.[1];
  };
  assert.equal(await shown({ enabled: true, rounds: { "2026-12-07": rounds("2026-12-07") } }),
    "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ；模型今天 3 轮没成：步数用完了、超时了");
  assert.equal(await shown({ enabled: true, rounds: { "2026-12-07": rounds("2026-12-07", { today: false }) } }),
    "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ；模型当天 3 轮没成：步数用完了、超时了", "not today: 当天");
  for (const model of [
    { enabled: true, rounds: { "2026-12-07": rounds("2026-12-07", { lastOk: true }) } },
    { enabled: true, rounds: { "2026-12-07": rounds("2026-12-07", { failed: 0, ok: 5, reasons: [], lastOk: true }) } },
    { enabled: true, rounds: { "2026-12-06": rounds("2026-12-06") } },
    { enabled: true, rounds: {} },
    null,
    undefined,
  ]) assert.equal(await shown(model), "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ", JSON.stringify(model));
  // The session's look shows the day of the look.
  const look = { v: 1, live: true, date: "2026-12-08", at: "2026-12-08T02:00:00.000Z", headline: "没有新主线", text: "2026-12-08 盘中\n\n没有新主线" };
  const f = fixture(t, routes({ board: BOARD, review: { ...REVIEW, live: look, model: { enabled: true, rounds: { "2026-12-08": rounds("2026-12-08", { failed: 2, reasons: ["步数用完了"] }) } } } }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<summary>12-08 盘中 10:00：没有新主线；模型今天 2 轮没成：步数用完了<\/summary>/);
});

test("a day whose review could not be made is said plainly; before the first review nothing is shown", async (t) => {
  const failed = { review: null, pending: { date: "2026-12-07", dueAt: "2026-12-07T12:30:00.000Z", message: "涨停池暂时拿不到。", retrying: true }, schedule: REVIEW.schedule };
  const f = fixture(t, routes({ board: BOARD, review: failed }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<p class="wb-warn"><span>2026-12-07 的收盘复盘还没做成：涨停池暂时拿不到。稍后会再试。<\/span><\/p>/);
  assert.doesNotMatch(f.page.render(), /day-review/);

  const givenUp = fixture(t, routes({ board: BOARD, review: { ...REVIEW, pending: { ...failed.pending, retrying: false } } }));
  givenUp.page.setActive(true); await settle();
  assert.match(givenUp.page.render(), /还没做成：涨停池暂时拿不到。<\/span>[\s\S]*12-07 收盘复盘：/);

  for (const quiet of [
    { review: null, pending: { date: "2026-12-07", dueAt: "2026-12-07T12:30:00.000Z", message: null, retrying: false }, schedule: REVIEW.schedule },
    { review: null, pending: { date: null, dueAt: null, message: "交易日历缺失，不知道该复盘哪一天。", retrying: false }, schedule: REVIEW.schedule },
    { review: { date: "2026-12-07", headline: "", text: "x" }, pending: null, schedule: null },
    {},
  ]) {
    const g = fixture(t, routes({ board: BOARD, review: quiet }));
    g.page.setActive(true); await settle();
    assert.doesNotMatch(g.page.render(), /收盘复盘|day-review/, JSON.stringify(quiet));
  }
});

// The board with the market shut: the session is over for the day.
const SHUT = { ...BOARD, session: { isOpen: false } };

test("with the market shut the daily review is read with the board once in five minutes; a failed read leaves the page as it was", async (t) => {
  const f = fixture(t, routes({ board: SHUT, review: REVIEW }));
  const count = (url) => f.calls.filter((c) => c.url === url).length;
  f.page.setActive(true); await settle();
  await f.page.refresh(); await f.page.refresh();
  assert.deepEqual([count("/api/market/board"), count("/api/review")], [3, 1]);

  // A day still waiting for its review: asked with every board read, so the review shows soon after it is made.
  const waiting = { review: null, pending: { date: "2026-12-07", dueAt: "2026-12-07T12:30:00.000Z", message: null, retrying: false }, schedule: REVIEW.schedule };
  const answers = { board: SHUT, review: waiting };
  const w = fixture(t, (url, o) => routes(answers)(url, o));
  const asked = () => w.calls.filter((c) => c.url === "/api/review").length;
  w.page.setActive(true); await settle();
  await w.page.refresh();
  assert.equal(asked(), 2);
  answers.review = REVIEW; // the review has been made meanwhile
  await w.page.refresh(); await settle();
  assert.equal(asked(), 3);
  assert.match(w.page.render(), /12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ/);
  await w.page.refresh();
  assert.equal(asked(), 3, "reviewed: kept for five minutes again");

  // No answer for the review at all (the stub throws): the board is shown as ever, and it is asked again next time.
  const down = fixture(t, routes({ board: SHUT }));
  const tries = () => down.calls.filter((c) => c.url === "/api/review").length;
  down.page.setActive(true); await settle();
  assert.match(down.page.render(), /机器人[\s\S]*大业股份/);
  assert.doesNotMatch(down.page.render(), /day-review/);
  await down.page.refresh();
  assert.equal(tries(), 2);
});

test("during the session the line shows the server's latest look at the pool, with its time, and follows it at every refresh", async (t) => {
  const look = (at, headline) => ({ v: 1, live: true, date: "2026-12-08", at, headline, text: `2026-12-08 盘中\n\n${headline}` });
  const answers = { board: BOARD, review: { ...REVIEW, live: look("2026-12-08T02:00:00.000Z", "没有新主线") } };
  const f = fixture(t, (url, o) => routes(answers)(url, o));
  const asked = () => f.calls.filter((c) => c.url === "/api/review").length;
  f.page.setActive(true); await settle();
  // The look comes before yesterday's review: it is the newer of the two.
  assert.match(f.page.render(), /<summary>12-08 盘中 10:00：没有新主线<\/summary><div class="day-review-text">2026-12-08 盘中\n\n没有新主线<\/div>/);
  assert.doesNotMatch(f.page.render(), /收盘复盘：/);

  answers.review = { ...REVIEW, live: look("2026-12-08T02:03:00.000Z", "有新主线：IT服务Ⅱ，下一次检查还够线就加") };
  await f.page.refresh(); await settle();
  assert.equal(asked(), 2, "the market is open: asked with every board read");
  assert.match(f.page.render(), /12-08 盘中 10:03：有新主线：IT服务Ⅱ，下一次检查还够线就加/);

  // The session is over and the look still shows (the day has no review yet): it keeps being read,
  // and a look at the closed market is labelled so.
  answers.board = SHUT;
  answers.review = { ...REVIEW, live: { ...look("2026-12-08T07:01:00.000Z", "没有新主线"), closed: true } };
  await f.page.refresh(); await f.page.refresh(); await settle();
  assert.equal(asked(), 4);
  assert.match(f.page.render(), /<summary>12-08 收盘 15:01：没有新主线<\/summary>/);
  // The day's review is made: the look is gone, the review shows, and reads go back to once in five minutes.
  answers.review = { ...REVIEW, review: { ...REVIEW.review, date: "2026-12-08", headline: "没有新主线" } };
  await f.page.refresh(); await settle();
  assert.equal(asked(), 5);
  assert.match(f.page.render(), /12-08 收盘复盘：没有新主线/);
  await f.page.refresh();
  assert.equal(asked(), 5);

  // With the market open and no look yet, it is still asked every time; a look that is not whole is not shown.
  const open = fixture(t, routes({ board: BOARD, review: { ...REVIEW, live: { date: "2026-12-08", at: "2026-12-08T02:00:00.000Z", headline: "", text: "x" } } }));
  open.page.setActive(true); await settle();
  await open.page.refresh();
  assert.equal(open.calls.filter((c) => c.url === "/api/review").length, 2);
  assert.match(open.page.render(), /12-07 收盘复盘：/);
});

// ---- the plan's signals and the drift alert (the mode service, through the board) ----

const signalRow = (symbol, name, extra = {}) =>
  ({ ...row(symbol, name, 12.05, 0.4), kind: "signal", playbook: "核心分歧后的日线修复", condition: "不高于 12.60", note: "价格合适，低于上限 4.4%", ...extra });

test("a signal is a row of its own: whose signal and on what condition under the name, where it stands at the end", async (t) => {
  const board = copy(BOARD);
  board.themes[0].yours.unshift(signalRow("sz002050", "三花智控"));
  board.others.unshift(signalRow("sh600010", "包钢股份", { note: "这个模式不做", last: null, changePercent: null, quality: null, qualityLabel: null }));
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /<div class="theme-row"><div><strong>三花智控<\/strong><small>信号，核心分歧后的日线修复，不高于 12\.60<\/small><\/div><div>12\.05<\/div><div class="up">\+0\.4%<\/div><div>价格合适，低于上限 4\.4%<\/div><\/div>/);
  assert.match(html, /<strong>包钢股份<\/strong><small>信号，核心分歧后的日线修复，不高于 12\.60<\/small><\/div><div>—<\/div><div>—<\/div><div>这个模式不做<\/div>/);
  // The owner's own rows read as before.
  assert.match(html, /<strong>中大力德<\/strong><small>持仓<\/small>/);
  assert.match(html, /<strong>三花智控<\/strong><small>自选<\/small>/);
});

test("a drill's signal row is marked as that", async (t) => {
  const board = copy(BOARD);
  board.others.unshift(signalRow("sh609901", "演练甲", { drill: true }));
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /<strong>演练甲<\/strong><small>演练信号，核心分歧后的日线修复，不高于 12\.60<\/small>/);
});

test("what a signal row carries is text", async (t) => {
  const evil = '<img src=x onerror=1>"';
  const board = copy(BOARD);
  board.themes[0].yours.unshift(signalRow("sz002050", evil, { playbook: evil, condition: evil, note: evil }));
  board.signalsNote = evil;
  board.driftAlert = { changePercent: -1.8, threshold: -1.5, mode: "REPAIR", modeName: evil };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  assert.doesNotMatch(f.page.render(), /<img/);
});

test("signals that could not be read are said, above the list", async (t) => {
  const board = { ...copy(BOARD), signalsNote: "今天的信号暂时读不出来。" };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.equal(html.split("今天的信号暂时读不出来。").length, 2);
  assert.ok(html.indexOf("今天的信号暂时读不出来。") < html.indexOf("theme-head"));
});

test("the drift alert leads the page, names the mode in force and offers 放弃计划; without one there is no such line", async (t) => {
  const board = { ...copy(BOARD), driftAlert: { changePercent: -1.82, threshold: -1.5, mode: "REPAIR", modeName: "修复", byMarket: false } };
  const f = fixture(t, routes({ board }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  const alert = '<p class="wb-warn"><span>上证今天跌了 1.8%，过了提醒线（1.5%）。模式由市场判定，现在还是盘前预案的修复。</span><button type="button" data-plan="chip">放弃计划</button></p>';
  assert.ok(html.startsWith(alert), html.slice(0, 300));
  const switched = fixture(t, routes({ board: { ...copy(BOARD), driftAlert: { changePercent: -2, threshold: -1.5, mode: "RETREAT", modeName: "退潮", byMarket: true } } }));
  switched.page.setActive(true); await settle();
  assert.match(switched.page.render(), /上证今天跌了 2%，过了提醒线（1\.5%）。模式由市场判定，现在是退潮。/);
  for (const none of [null, undefined, {}, { changePercent: "x", threshold: -1.5, modeName: "修复" }]) {
    const quiet = fixture(t, routes({ board: { ...copy(BOARD), driftAlert: none } }));
    quiet.page.setActive(true); await settle();
    assert.doesNotMatch(quiet.page.render(), /放弃计划|提醒线/);
  }
});

// ---- identities, tracks and histories (稿一) ----

const DATES = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"];
const none = { k: "none" };
const member = (symbol, name, short, tone, cells, extra = {}) =>
  ({ ...row(symbol, name, 10, 1), role: short, short, tone, leader: false, held: false, cells, evidence: "", events: [], ...extra });
function rolesBoard() {
  const board = copy(BOARD);
  board.session = { isOpen: false, date: "2026-12-14" };
  Object.assign(board.themes[0], {
    id: "quantum", name: "量子科技", identities: true, track: { dates: DATES, live: false },
    ignition: { date: "2026-11-30", driver: "传闻和审查小组" }, catalysts: [{ date: "2026-12-01", text: "论文发布" }, { date: "2026-12-02", text: "联合声明" }],
    yours: [],
    members: [
      member("sz002268", "电科网安", "总龙", "solid",
        [{ k: "up", n: 1 }, none, none, { k: "up", n: 1 }, { k: "one", n: 2 }, { k: "up", n: 3 }, { k: "up", n: 4 }, { k: "up", n: 5 }, none, none, none],
        { leader: true, evidence: "5 连板后第 3 天", gain: { since: "2026-11-30", percent: 110.4 }, events: [{ name: "大跌还能板", date: "2026-12-04", fact: "全场 37 家涨停、57 家跌停，它一字；只算活下来", para: "" }] }),
      member("sz002017", "东信和平", "补涨龙", "line",
        [none, none, none, { k: "up", n: 1 }, { k: "touch" }, none, none, { k: "up", n: 1 }, { k: "up", n: 2 }, { k: "up", n: 3 }, none], { evidence: "3 连板后今天断板" }),
      member("sh603232", "格尔软件", "前龙头", "plain", [...Array(10).fill(none), { k: "down" }], { evidence: "12-08 断板，今天跌停" }),
    ],
    alert: { symbol: "sz002017", name: "东信和平", short: "补涨龙", date: "2026-12-14", live: false },
  });
  return board;
}

test("a theme with identities lists every member with its label, track and today's facts", async (t) => {
  const f = fixture(t, routes({ board: rolesBoard() }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /<span class="role-pill is-solid">总龙<\/span><strong>电科网安<\/strong><svg class="role-more"[\s\S]*<small>5 连板后第 3 天，11-30 起爆以来 \+110%<\/small>/);
  assert.match(html, /<span class="role-pill is-line">补涨龙<\/span><strong>东信和平<\/strong><\/span><small>3 连板后今天断板<\/small>/);
  assert.match(html, /<span class="role-pill is-plain">前龙头<\/span><strong>格尔软件/);
  // Above the tracks: the first day and 今天; under the list: the legend.
  assert.match(html, /<div class="track-head"><div><span class="n">11-30<\/span><span>今天<\/span><\/div><\/div>/);
  assert.match(html, /aria-label="近 11 个交易日：11-30 首板，12-03 首板，12-04 2 板（一字），12-07 3 板，12-08 4 板，12-09 5 板。"><span class="cell is-up">1<\/span><span class="cell is-none"><\/span>/);
  assert.match(html, /<span class="cell is-one">2<\/span>/);
  assert.match(html, /12-04 碰过板没封住[\s\S]*<span class="cell is-touch"><\/span>/);
  assert.match(html, /<span class="cell is-down is-today">跌<\/span>/);
  assert.match(html, /class="track-legend"[\s\S]*第几板，连着算[\s\S]*一字板[\s\S]*碰过板没封住[\s\S]*跌停[\s\S]*没板/);
  assert.match(html, /没分身份的题材，你定的标龙头，自动复盘加的标领涨。/);
  assert.match(html, /名字下面的“起爆以来”，从题材起爆日的前一天收盘算到现在，全题材一个起点/);
  // Under the theme's name: when it took off and what drove it, then what came after.
  assert.match(html, /<p class="wb-cap"><strong>11-30 起爆<\/strong>：传闻和审查小组<\/p><p class="wb-cap">之后：12-01 论文发布；12-02 联合声明<\/p>/);
  // The right column follows the first member until another is picked.
  assert.match(html, /<h2>电科网安 日 K<\/h2><p class="wb-cap">量子科技的总龙，5 连板后第 3 天<\/p>/);
});

test("under a stock's history: among whom the theme's events were compared", async (t) => {
  // As the board says: nothing said, no words, no day with reasons, some days without, every day with.
  const noted = async (compare) => {
    const board = rolesBoard();
    board.themes[0].compare = compare;
    const g = fixture(t, routes({ board }));
    g.page.setActive(true); await settle();
    g.click("select", { themeId: "quantum", symbol: "sz002268" }); await settle();
    return /<p class="wb-cap">([^<]*) <a href="#memory\/judge\/who-leads">/.exec(g.page.render())[1];
  };
  const NOTE = "事件是行情算出来的，身份是你定的。P 号是《轮回》原文的段落。";
  assert.equal(await noted(undefined), NOTE);
  assert.equal(await noted({ words: [], listOnly: DATES }), `${NOTE}这个题材没设涨停原因的关键词，先后只在名单里比。`);
  assert.equal(await noted({ words: ["量子"], listOnly: DATES }), `${NOTE}这几天还没有涨停原因，先后只在名单里比。`);
  assert.equal(await noted({ words: ["量子"], listOnly: ["2026-11-30", "2026-12-14"] }), `${NOTE}11-30、12-14 没有当天的涨停原因，只在名单里比；其余各天比的是同题材的全部涨停。`);
  assert.equal(await noted({ words: ["量子"], listOnly: [] }), `${NOTE}先后比的是当天同题材的全部涨停，按同花顺的涨停原因找。`);
});

test("a click unfolds why a stock is what it is, and picks it for the daily K; a second click folds it", async (t) => {
  const f = fixture(t, routes({ board: rolesBoard() }));
  f.page.setActive(true); await settle();
  assert.doesNotMatch(f.page.render(), /role-why/);
  f.click("select", { themeId: "quantum", symbol: "sz002268" }); await settle();
  let html = f.page.render();
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<div class="role-why"><p class="role-why-title">电科网安为什么是总龙<\/p><div class="role-events"><strong>大跌还能板<\/strong><span class="n">12-04<\/span><span>全场 37 家涨停、57 家跌停，它一字；只算活下来<\/span><span class="n"><\/span><\/div><p class="wb-cap">事件是行情算出来的，身份是你定的。P 号是《轮回》原文的段落。 <a href="#memory\/judge\/who-leads">怎么认的<\/a><\/p><\/div>/);
  f.click("select", { themeId: "quantum", symbol: "sz002268" }); await settle();
  assert.doesNotMatch(f.page.render(), /role-why/);
  // A stock without events is picked, not unfolded.
  f.click("select", { themeId: "quantum", symbol: "sz002017" }); await settle();
  html = f.page.render();
  assert.match(html, /<h2>东信和平 日 K<\/h2><p class="wb-cap">量子科技的补涨龙，3 连板后今天断板<\/p>/);
  assert.match(html, /data-symbol="sz002017" aria-pressed="true"/);
  assert.ok(f.calls.some((c) => c.url === "/api/market/history?symbol=sz002017"));
});

test("a 龙 that broke today asks whether it still is one: 改身份 opens the theme, 先不动 keeps quiet for the day", async (t) => {
  const saved = new Map();
  const storage = { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem() {} };
  const themesList = { themes: [{ ...THEMES.themes[0], id: "quantum", name: "量子科技" }] };
  const f = fixture(t, routes({ board: rolesBoard(), themes: themesList }), storage);
  f.page.setActive(true); await settle();
  let html = f.page.render();
  assert.match(html, /<p class="wb-warn"><span>东信和平今天断板了。身份还按补涨龙算吗？<\/span><button type="button" data-market-page="role-edit" data-theme-id="quantum">改身份<\/button><button type="button" data-market-page="role-keep" data-theme-id="quantum" data-symbol="sz002017">先不动<\/button><\/p>/);
  f.click("role-edit", { themeId: "quantum" }); await settle();
  assert.equal(f.edits.at(-1)?.id, "quantum");
  f.click("role-keep", { themeId: "quantum", symbol: "sz002017" }); await settle();
  assert.doesNotMatch(f.page.render(), /身份还按补涨龙算吗/);
  assert.deepEqual(JSON.parse(saved.get("lunhui.market.roleAsked")), ["2026-12-14:quantum:sz002017"]);
  // Another day asks again; during the session it is "not sealed yet".
  const next = rolesBoard();
  next.themes[0].alert = { ...next.themes[0].alert, date: "2026-12-15", live: true };
  const g = fixture(t, routes({ board: next }), storage);
  g.page.setActive(true); await settle();
  html = g.page.render();
  assert.match(html, /东信和平今天到现在还没封板。身份还按补涨龙算吗？/);
});

// ---- the board table, candidate ignition days and the session's alerts (Task 10) ----

// The roles board's one theme with `extra` laid over it.
const themeWith = (extra) => ({ ...rolesBoard().themes[0], ...extra });
// A page showing these themes, its first read done.
async function pageWith(t, { themes, saveTheme, themesList, options, post, review } = {}) {
  const board = rolesBoard();
  board.themes = themes;
  const answers = { board, ...(saveTheme ? { saveTheme } : {}), ...(themesList ? { themes: themesList } : {}), ...(post ? { post } : {}), ...(review ? { review } : {}) };
  const f = fixture(t, routes(answers), undefined, options);
  f.page.setActive(true); await settle();
  return f;
}
const CANDIDATE = { date: "2026-11-30", lineUp: 4, firstBoards: 3, marketUp: 221, broad: false, why: "first",
  headlines: [{ time: "2026-11-29 20:00", title: "抗量子密码研究组成立", url: "https://example.test/1" }] };

test("a theme without an ignition day lists its candidate days; one opens to its headlines and a driver box", async (t) => {
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, candidates: [CANDIDATE, { ...CANDIDATE, date: "2026-12-02", lineUp: 9, firstBoards: 7, marketUp: 83, broad: true, why: "jump", headlines: [] }] })] });
  const html = g.page.render();
  assert.match(html, /<strong>起爆日还没定。<\/strong><span>下面是这条线自己涨停家数冒头的日子，只数家数，不看 K 线涨了多少。<\/span>/);
  assert.match(html, /11-30<\/strong><span>这条线涨停 4 家（首板 3 家），全场 221 家<\/span><span class="cand-why">第一次满 3 家<\/span>/);
  assert.match(html, /12-02<\/strong><span>这条线涨停 9 家（首板 7 家），全场 83 家<\/span><span class="cand-why">比前一天翻倍还多，这天全场普涨<\/span>/);
  assert.doesNotMatch(html, /抗量子密码研究组成立|data-driver/, "folded until a day is opened");
  g.click("candidate", { themeId: "quantum", date: "2026-11-30" });
  const open = g.page.render();
  assert.match(open, /这一天和前三天提到这条线的快讯/);
  assert.match(open, /<span class="n">11-29 20:00<\/span><a href="https:\/\/example\.test\/1" target="_blank" rel="noopener noreferrer">抗量子密码研究组成立<\/a>/);
  assert.match(open, /当天的驱动（一句话）<input[^>]+data-driver[^>]+placeholder="这一天是什么消息带起来的？"/);
  assert.match(open, /<button[^>]+disabled[^>]*>定为起爆日<\/button><span>填了驱动才能定。定下后，这个题材的涨幅都从这天的前一天收盘算起。<\/span>/);
  assert.match(open, /aria-expanded="true"[^>]*><strong class="n">11-30/);
  // One open at a time; a day without headlines says so.
  g.click("candidate", { themeId: "quantum", date: "2026-12-02" });
  const other = g.page.render();
  assert.doesNotMatch(other, /抗量子密码研究组成立/);
  assert.match(other, /这几天没有留下提到这条线的快讯。/);
  g.click("candidate", { themeId: "quantum", date: "2026-12-02" });
  assert.doesNotMatch(g.page.render(), /data-driver/, "a second click folds it");
});

test("定为起爆日 saves the theme as saved with the day and its driver, then reads the board again", async (t) => {
  const themesList = { themes: [{ ...THEMES.themes[0], id: "quantum", name: "量子科技", description: "说明" }] };
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, candidates: [CANDIDATE] })], themesList });
  g.click("candidate", { themeId: "quantum", date: "2026-11-30" });
  // A blank driver cannot be sent.
  g.type({ driver: "quantum:2026-11-30" }, "   ");
  g.click("ignite", { themeId: "quantum", date: "2026-11-30" }); await settle();
  assert.ok(!g.calls.some((c) => c.o?.method === "PUT"));
  g.type({ driver: "quantum:2026-11-30" }, " 抗量子密码研究组成立 ");
  assert.match(g.page.render(), /value="抗量子密码研究组成立 "|value=" 抗量子密码研究组成立 "/, "what was typed survives a redraw");
  assert.doesNotMatch(g.page.render(), /<button[^>]+disabled[^>]*>定为起爆日/);
  const boards = () => g.calls.filter((c) => c.url === "/api/market/board").length;
  const before = boards();
  g.click("ignite", { themeId: "quantum", date: "2026-11-30" }); await settle();
  const put = g.calls.find((c) => c.o?.method === "PUT");
  assert.equal(put.url, "/api/themes/quantum");
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  const sent = JSON.parse(put.o.body);
  assert.deepEqual(sent.ignition, { date: "2026-11-30", driver: "抗量子密码研究组成立" });
  assert.equal(sent.name, "量子科技");
  assert.deepEqual(sent.cores, themesList.themes[0].cores);
  assert.ok(!("description" in sent), "what is not sent is kept by the server");
  assert.ok(boards() > before, "the board is read again");
  assert.match(g.toasts.at(-1), /起爆日定在 11-30/);
});

test("a refused save says the server's reason and keeps the box", async (t) => {
  const themesList = { themes: [{ ...THEMES.themes[0], id: "quantum", name: "量子科技" }] };
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, candidates: [CANDIDATE] })], themesList,
    saveTheme: httpError(400, { error: { message: "起爆日要有日期（例如 2026-11-30）和当天的驱动（一句话，最多 160 个字）。" } }) });
  g.click("candidate", { themeId: "quantum", date: "2026-11-30" });
  g.type({ driver: "quantum:2026-11-30" }, "驱动");
  g.click("ignite", { themeId: "quantum", date: "2026-11-30" }); await settle();
  assert.match(g.toasts.at(-1), /起爆日要有日期/);
  assert.match(g.page.render(), /data-driver/);
});

test("without candidates the board's note is shown; with an ignition day the two lines show as before", async (t) => {
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, candidates: [], candidatesNote: "这一轮还没有哪天涨停满 3 家。" })] });
  const html = g.page.render();
  assert.match(html, /起爆日还没定。[\s\S]*这一轮还没有哪天涨停满 3 家。/);
  assert.doesNotMatch(html, /data-market-page="candidate"/);
  const h = await pageWith(t, { themes: [themeWith({ candidates: [CANDIDATE] })] });
  assert.doesNotMatch(h.page.render(), /起爆日还没定|data-market-page="candidate"/);
});

test("collapsing a theme keeps its summary, other groups, selected stock and nested table intact", async (t) => {
  const table = { columns: [{ symbol: "sz002268", name: "电科网安" }], rows: [{ date: "2026-12-14", cells: [{ k: "gap" }] }] };
  const f = await pageWith(t, { themes: [themeWith({ table }), BOARD.themes[0]] });
  const first = () => f.page.render().match(/<article class="theme-group">(.*?)<\/article>/s)[1];
  f.click("select", { themeId: "quantum", symbol: "sz002017" }); await settle();
  f.click("disclose", { themeId: "quantum", part: "table" });
  const before = first();
  assert.match(before, /data-market-page="toggle-theme" data-theme-id="quantum" aria-expanded="true"/);
  const reads = f.calls.length;
  f.click("toggle-theme", { themeId: "quantum" });
  assert.match(first(), /aria-expanded="false".*量子科技.*class="breadth".*有提醒/s);
  assert.doesNotMatch(first(), /role-row|stock-head|逐日上板|起爆|东信和平/);
  assert.match(f.page.render(), /<strong>大业股份<\/strong>.*<h2>东信和平 日 K<\/h2>/s);
  f.click("toggle-theme", { themeId: "robotics" });
  assert.doesNotMatch(f.page.render(), /class="stock-head"/);
  assert.equal(f.calls.length, reads);
  await f.page.refresh();
  assert.doesNotMatch(f.page.render(), /class="stock-head"/);
  f.click("toggle-theme", { themeId: "quantum" });
  assert.equal(first(), before);
  assert.doesNotMatch(f.page.render(), /<strong>大业股份<\/strong>/);
});

test("theme layout follows IDs across reloads and still works without browser storage", async (t) => {
  const saved = new Map();
  const storage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const f = await pageWith(t, { themes: [themeWith({})], options: { storage } });
  f.click("toggle-theme", { themeId: "quantum" });
  const g = await pageWith(t, { themes: [BOARD.themes[0], themeWith({})], options: { storage } });
  assert.match(g.page.render(), /data-theme-id="robotics" aria-expanded="true".*data-theme-id="quantum" aria-expanded="false"/s);
  const blocked = () => { throw new Error("storage unavailable"); };
  const h = await pageWith(t, { themes: [themeWith({})], options: { storage: { getItem: blocked, setItem: blocked } } });
  h.click("toggle-theme", { themeId: "quantum" });
  assert.doesNotMatch(h.page.render(), /class="stock-head"/);
  h.click("toggle-theme", { themeId: "quantum" });
  assert.match(h.page.render(), /class="stock-head"/);
});

test("逐日上板 opens independently for each theme and keeps its state through a refresh", async (t) => {
  const table = { columns: [{ symbol: "sz002268", name: "电科网安" }], rows: [{ date: "2026-12-14", cells: [{ k: "gap" }] }] };
  const f = await pageWith(t, { themes: [themeWith({ table }), themeWith({ id: "media", name: "传媒", table })] });
  const check = (quantum, media) => {
    const groups = [...markIcons(f.page.render()).matchAll(/<article class="theme-group">(.*?)<\/article>/gs)];
    assert.equal(groups.length, 2);
    for (const [i, [id, open]] of [["quantum", quantum], ["media", media]].entries()) {
      const group = groups[i][1];
      assert.ok(group.includes('data-market-page="disclose" data-theme-id="' + id + '" data-part="table" aria-expanded="' + open + '">[icon]逐日上板</button>'));
      assert.ok(group.includes('<div class="group-fold"' + (open ? "" : " hidden") + '><div class="lad-head"><h2>逐日上板</h2>'));
    }
  };
  check(false, false);
  f.click("disclose", { themeId: "media", part: "table" });
  check(false, true);
  f.click("disclose", { themeId: "quantum", part: "table" });
  check(true, true);
  f.click("disclose", { themeId: "media", part: "table" });
  await f.page.refresh();
  check(true, false);
});

test("the board table words each cell", async (t) => {
  const columns = [{ symbol: "sz002268", name: "电科网安", short: "总龙" }, { symbol: "sz002017", name: "东信和平", short: "补涨龙" }, { symbol: "sh603232", name: "格尔软件", short: "" }];
  const g = await pageWith(t, { themes: [themeWith({ compare: { words: ["量子"], listOnly: [] }, table: { from: "2026-11-30", columns,
    rows: [
      { date: "2026-12-09", marketUp: 62, marketDown: 4, cells: [{ k: "up", streak: 5, first: 93400, last: 134300, broken: 6, type: "换手", turnover: 19.2, seal: 1e8 },
        { k: "up", streak: 1, first: 93200, last: 93200, broken: 0, type: null, turnover: null, seal: null }, { k: "up", streak: 2, first: 92500, last: 92500, broken: 0, type: "一字", turnover: null, seal: null }] },
      { date: "2026-12-10", marketUp: 40, marketDown: null, cells: [{ k: "none", change: 1.2, volumeTimes: 2.5 }, { k: "touch", change: 3.1 }, { k: "down", change: -10 }] },
      { date: "2026-12-14", marketUp: null, marketDown: null, cells: [{ k: "none", change: -1.3, volumeTimes: 1.2 }, { k: "gap" }, { k: "none", change: null, volumeTimes: null }] },
    ],
    gains: [{ symbol: "sz002268", percent: 110 }, null, { symbol: "sh603232", percent: -4.25 }] } })] });
  const html = g.page.render();
  assert.match(html, /<h2>逐日上板<\/h2><span>从起爆日到今天；先后在同题材当天全部涨停里比<\/span>/);
  assert.match(html, /<th scope="col">日期<\/th><th scope="col">全场涨停 \/ 跌停<\/th><th scope="col"><strong>电科网安<\/strong><small>总龙<\/small><\/th>/);
  assert.match(html, /<span class="up lad-sealed">5板 09:34 炸6 13:43<\/span><small>换手 19\.2%<\/small>/);
  assert.match(html, />首板 09:32 一次封死</);
  assert.match(html, />2板 一字</);
  assert.match(html, /<span class="up">62<\/span> \/ <span class="down">4<\/span>/);
  assert.match(html, /<span class="up">40<\/span> \/ <span>—<\/span>/);
  assert.match(html, /<span class="up">\+1\.2%<\/span><small> 量 2\.5 倍<\/small>/);
  assert.match(html, /炸板 <span class="up">\+3\.1%<\/span>/);
  assert.match(html, /<span class="down lad-sealed">跌停<\/span>/);
  assert.match(html, /<span class="down">−1\.3%<\/span><\/td>/, "a volume under twice the day before is not said");
  // Today's row is marked; the last row is the gains since the ignition day.
  assert.match(html, /<tr class="is-today"><th scope="row" class="n">12-14 <span>今天<\/span><\/th>/);
  assert.match(html, /<tfoot><tr><th scope="row">起爆以来<\/th><td><\/td><td class="n up">\+110\.0%<\/td><td><\/td><td class="n down">−4\.3%<\/td><\/tr><\/tfoot>/);
  assert.match(html, /<div class="lad-wrap" data-scroll-key="history-quantum"><table class="lad">/);
  assert.match(html, /今天那一行盘中跟着涨停池更新，前面的日子收盘后定下来。/);
  assert.doesNotMatch(html, /null|undefined|NaN/);
});

test("the table's line says among whom the order was compared, as the board did", async (t) => {
  const scope = async (extra) => {
    const g = await pageWith(t, { themes: [themeWith({ table: { from: "2026-12-01", columns: [{ symbol: "sz002268", name: "电科网安", short: "总龙" }], rows: [{ date: "2026-12-11", marketUp: 1, marketDown: 0, cells: [{ k: "gap" }] }, { date: "2026-12-14", marketUp: 1, marketDown: 0, cells: [{ k: "gap" }] }], gains: [null] }, ...extra })] });
    return /<h2>逐日上板<\/h2><span>([^<]*)<\/span>/.exec(g.page.render())[1];
  };
  assert.equal(await scope({ ignition: null, compare: { words: [], listOnly: DATES } }), "从 12-01 到今天；先后只在名单里比");
  assert.equal(await scope({ ignition: { date: "2026-12-01", driver: "x" }, compare: { words: ["量子"], listOnly: DATES } }), "从起爆日到今天；先后只在名单里比");
  assert.equal(await scope({ ignition: { date: "2026-12-01", driver: "x" }, compare: { words: ["量子"], listOnly: ["2026-12-14"] } }), "从起爆日到今天；先后在同题材当天全部涨停里比，12-14 没有涨停原因，只在名单里比");
  assert.equal(await scope({ ignition: { date: "2026-12-01", driver: "x" }, compare: null }), "从起爆日到今天");
});

test("alerts sit above the ignition lines; the rule's lead is marked as the rule's", async (t) => {
  const base = themeWith({});
  const members = [...base.members, member("sz000555", "神州信息", "", "plain", base.members[0].cells)];
  const g = await pageWith(t, { themes: [themeWith({ members, alerts: [{ kind: "dragonDown", text: "电科网安（总龙）今天跌停。" }], leadBy: "rule", lead: { symbol: "sz000555", name: "神州信息" },
    table: { from: "2026-11-30", columns: [{ symbol: "sz000555", name: "神州信息", short: "" }], rows: [], gains: [null] } })] });
  const html = g.page.render();
  assert.match(html, /<p class="theme-alert">电科网安（总龙）今天跌停。<\/p>/);
  assert.ok(html.indexOf("电科网安（总龙）今天跌停。") < html.indexOf("起爆"));
  assert.match(html, /<span class="role-pill is-plain">领涨<\/span><strong>神州信息<\/strong><span class="role-by">规则认的<\/span>/);
  assert.match(html, /<strong>神州信息<\/strong><small>领涨 规则认的<\/small><\/th>/);
  // The owner's own labels are left as they are.
  const own = await pageWith(t, { themes: [themeWith({ leadBy: "owner", lead: { symbol: "sz002268", name: "电科网安" } })] });
  assert.doesNotMatch(own.page.render(), /规则认的/);
});

test("what the table, the candidates and the alerts carry is text", async (t) => {
  const evil = '<img src=x onerror=1>"';
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, alerts: [{ kind: "x", text: evil }], candidatesNote: evil,
    candidates: [{ ...CANDIDATE, date: evil, headlines: [{ time: evil, title: evil, url: "javascript:alert(1)" }] }],
    table: { from: evil, columns: [{ symbol: evil, name: evil, short: evil }], rows: [{ date: evil, marketUp: 1, marketDown: 2, cells: [{ k: evil }] }], gains: [{ symbol: evil, percent: "x" }] } })] });
  g.click("candidate", { themeId: "quantum", date: evil });
  const html = g.page.render();
  assert.doesNotMatch(html, /<img|javascript:/);
});

// Has the page's redraws go through the shell's hold, as app.js does: its listeners come after the page's.
// The timers are those of the moment it is built: a page left running must not meet a later test's fakeClock.
const heldBy = (draw) => {
  const { setTimeout, clearTimeout } = globalThis;
  let redraw = null;
  return { options: { onChange: (how) => (redraw ? redraw.request(how) : draw()) },
    attach: () => { redraw = createRedraw({ draw, doc: globalThis.document, view: globalThis.document,
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout } }); } };
};

test("a poll while an input method composes in the driver box waits; the composition's end stores the text and redraws", async (t) => {
  let draws = 0;
  const hold = heldBy(() => draws++);
  const g = await pageWith(t, { themes: [themeWith({ ignition: null, candidates: [CANDIDATE] })], options: hold.options });
  hold.attach();
  g.click("candidate", { themeId: "quantum", date: "2026-11-30" });
  const driver = { driver: "quantum:2026-11-30" };
  g.type(driver, "", "compositionstart");
  g.type(driver, "kang", "input", { isComposing: true });
  const before = draws;
  await g.page.refresh(); await settle();
  assert.equal(draws, before, "no redraw while composing");
  assert.doesNotMatch(g.page.render(), /value="kang"/, "the pinyin is not stored");
  g.type(driver, "抗", "compositionend");
  assert.equal(draws, before + 1, "the waiting redraw happens");
  assert.match(g.page.render(), /value="抗"/);
  await g.page.refresh(); await settle();
  assert.ok(draws > before + 1, "redraws go on as usual");
});

test("the foot row of gains is left out when no column has one; a reason the page does not know says nothing; headline times show no seconds", async (t) => {
  const g = await pageWith(t, { themes: [themeWith({ ignition: null,
    candidates: [{ ...CANDIDATE, why: "toString", headlines: [{ time: "2026-11-29 20:00:59", title: "标题", url: "" }] }],
    table: { from: "2026-12-01", columns: [{ symbol: "sz002268", name: "电科网安", short: "总龙" }], rows: [{ date: "2026-12-14", marketUp: 1, marketDown: 0, cells: [{ k: "gap" }] }], gains: [null] } })] });
  g.click("candidate", { themeId: "quantum", date: "2026-11-30" });
  const html = g.page.render();
  assert.doesNotMatch(html, /起爆以来<\/th>|<tfoot>/);
  assert.doesNotMatch(html, /cand-why|function/);
  assert.match(html, /<span class="n">11-29 20:00<\/span>标题/);
});

// ---- the model's answer on the theme (stage 2B, Task 13) ----

const basisOf = (symbol, date, kind, name, text, para) => ({ id: `${date}|${symbol}|${kind}`, date, kind, name, fact: `${name}的事实`, para, text });
// The latest answer of the line as the board passes it, with the alerts written against it.
function answerOf(extra = {}) {
  return {
    latest: {
      id: "ans-1", day: "2026-12-14", run: "run-1", lineId: "line-q", lineName: "量子科技",
      conclusion: "电科网安仍是总龙，东信和平是龙头。",
      stage: { pick: "震荡", events: ["2026-12-14|sh603232|limitDown", "2026-12-10|sz002268|broke"] },
      ignition: { kind: "kept", date: "2026-11-30", driver: "传闻和审查小组", notFound: false, news: [] },
      catalysts: [{ date: "2026-12-01", text: "论文发布", news: [] }],
      stocks: [
        { symbol: "sz002268", name: "电科网安", identity: "总龙", suffix: "已断板", since: "2026-12-09",
          basis: [basisOf("sz002268", "2026-12-08", "cutIn", "卡位", "封住4板，格尔软件同日断板。", "P0803"),
            basisOf("sz002268", "2026-12-09", "weakToStrong", "弱转强", "5板首封提前到09:34。", "")],
          watch: "断板后仍在高位走强，先看是否破位。" },
        { symbol: "sz002017", name: "东信和平", identity: "龙头", suffix: null, since: "2026-12-10",
          basis: [basisOf("sz002017", "2026-12-10", "firstBoard", "首板", "首板一次封住。", "P1616")], watch: null },
      ],
      unclear: [],
    },
    failedToday: null,
    alerts: [{ kind: "conclusionDragon", symbol: "sz002268", text: "12-14 的结论里电科网安是总龙；今天它跌停。结论收盘后重出。" }],
    ...extra,
  };
}
const withAnswer = (answer = answerOf(), extra = {}) => themeWith({ answer, ...extra });

test("the conclusion shows the day it was made", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  const html = g.page.render();
  assert.match(html, /<div class="ans-box"><div class="ans-top"><span class="ans-title">模型的答案<\/span><span class="n">12-14 收盘后出<\/span><span>· 身份是提议，你点采纳才算<\/span><\/div>/);
  assert.match(html, /<p class="ans-conclusion">电科网安仍是总龙，东信和平是龙头。<\/p>/);
  assert.match(html, /<p class="ans-stage-line">这条线走到哪一步：<span class="ans-stage">震荡<\/span><\/p>/, "no event of the board matches: no reason made up");
  // The theme has its own ignition: its own two lines as ever, then the model's catalysts on a small line of their own.
  assert.match(html, /<p class="wb-cap"><strong>11-30 起爆<\/strong>：传闻和审查小组<\/p><p class="wb-cap">之后：12-01 论文发布；12-02 联合声明<\/p><p class="wb-cap">模型提的催化：12-01 论文发布<\/p>/);
  assert.doesNotMatch(html, /class="ans-after"|class="ans-ign"/);
  // The theme's own two lines are not said twice.
  assert.equal(html.match(/<strong>11-30 起爆<\/strong>/g).length, 1);
  // The day-by-day table stays between the answer and the identities.
  const box = html.indexOf("模型的答案"), ids = html.indexOf("每只的身份");
  assert.ok(box > -1 && ids > box);
});

test("the stage names its events from the board's histories", async (t) => {
  const base = themeWith({});
  const members = base.members.map((m) => (m.symbol === "sh603232" ? { ...m, events: [{ id: "2026-12-14|sh603232|limitDown", name: "跌停", date: "2026-12-14", fact: "收在跌停", para: "" }] } : m));
  const g = await pageWith(t, { themes: [withAnswer(answerOf(), { members })] });
  const html = g.page.render();
  // One it can find is named; one it cannot is left out, not made up.
  assert.match(html, /<span class="ans-why">12-14 格尔软件跌停<\/span>/);
});

test("a proposed identity reads 模型提 and looks unlike the owner's", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  const html = g.page.render();
  assert.match(html, /<div class="lad-head ans-head"><h2>每只的身份<\/h2><span>实线是你定的，虚线是模型提的；依据是规则算出的事件，段落号跟着事件走<\/span><\/div>/);
  // 电科网安: the owner's solid chip, the model's dashed one with the host's suffix, the day since, the same.
  assert.match(html, /<strong>电科网安<\/strong><\/button><span class="ans-by">你定的<\/span><span class="role-pill is-solid">总龙<\/span><span class="ans-by">模型提<\/span><span class="ans-prop">总龙，已断板<\/span><span class="n ans-since">12-09 起<\/span>[\s\S]*?<span class="ans-right"><span class="ans-same">和你定的一样<\/span><button type="button" class="ans-text" data-market-page="teach-open" data-theme-id="quantum" data-symbol="sz002268" data-answer-id="ans-1" aria-expanded="false">不对，我来定<\/button><\/span>/);
  // 东信和平: the owner said 补涨龙, the model 龙头: a button to adopt it.
  assert.match(html, /<span class="role-pill is-line">补涨龙<\/span><span class="ans-by">模型提<\/span><span class="ans-prop">龙头<\/span><span class="n ans-since">12-10 起<\/span>[^]*?<span class="ans-right"><button type="button" class="ans-adopt" data-market-page="adopt" data-theme-id="quantum" data-symbol="sz002017" data-answer-id="ans-1">采纳<\/button><button type="button" class="ans-text" data-market-page="teach-open" data-theme-id="quantum" data-symbol="sz002017" data-answer-id="ans-1" aria-expanded="false">不对，我来定<\/button><\/span>/);
  assert.match(html, /采纳只换这一只的身份，名单里别的不动；可以在复盘栏撤回。/);
  // The proposal never wears the owner's chip.
  assert.doesNotMatch(html, /role-pill[^"]*">龙头</);
  // Basis rows: the day, the event, the model's sentence; then what to watch.
  assert.match(html, /<div class="ans-ev"><span class="n">12-08<\/span><span>卡位<\/span><span>封住4板，格尔软件同日断板。<span class="ans-para">P0803<\/span><\/span><\/div>/);
  assert.match(html, /<p class="ans-watch">还要看：断板后仍在高位走强，先看是否破位。<\/p>/);
  // The answered stocks leave the old list; the one the model did not name stays there.
  assert.doesNotMatch(html, /class="role-name"[^>]*data-symbol="sz002268"/);
  assert.match(html, /class="role-name"[^>]*data-symbol="sh603232"/);
  assert.match(html, /另外 1 只照旧列在下面，模型没给它提身份。/);
});

test("adopt posts the answer id and the stock only", async (t) => {
  const posts = [];
  const g = await pageWith(t, { themes: [withAnswer()], post: (url, o) => { posts.push({ url, o }); return { theme: { id: "quantum" } }; } });
  const boards = () => g.calls.filter((c) => c.url === "/api/market/board").length;
  const before = boards();
  g.click("adopt", { themeId: "quantum", symbol: "sz002017", answerId: "ans-1" }); await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/lines/answers/ans-1/adopt");
  assert.equal(posts[0].o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(posts[0].o.body), { themeId: "quantum", symbol: "sz002017" });
  assert.ok(boards() > before, "the board is read again");
  assert.match(g.toasts.at(-1), /东信和平采纳为龙头/);
  // A refusal says the server's words.
  const h = await pageWith(t, { themes: [withAnswer()], post: () => httpError(400, { error: { message: "这份答案里没有这只股票的这个身份。" } }) });
  h.click("adopt", { themeId: "quantum", symbol: "sz002017", answerId: "ans-1" }); await settle();
  assert.equal(h.toasts.at(-1), "这份答案里没有这只股票的这个身份。");
  // An id the page did not show is not sent.
  h.click("adopt", { themeId: "quantum", symbol: "sz002017", answerId: "../x" }); await settle();
  assert.equal(h.calls.filter((c) => c.o?.method === "POST").length, 1);
});

test("an ignition the model picked on an owner's theme waits for 采纳起爆日", async (t) => {
  const posts = [];
  const picked = answerOf();
  picked.latest.ignition = { kind: "picked", date: "2026-12-02", driver: "DeepSeek 公布在华为昇腾上跑生产", notFound: false, news: [] };
  const g = await pageWith(t, { themes: [withAnswer(picked, { ignition: null, candidates: [] })], post: (url, o) => { posts.push({ url, o }); return { theme: { id: "quantum" } }; } });
  const html = g.page.render();
  assert.match(html, /<strong>起爆日：模型提 12-02<\/strong>：DeepSeek 公布在华为昇腾上跑生产<span class="ans-by">这个题材归你管，点一下才写进去<\/span><button type="button" class="wb-pill" data-market-page="adopt-ignition" data-theme-id="quantum" data-answer-id="ans-1">采纳起爆日<\/button>/);
  g.click("adopt-ignition", { themeId: "quantum", answerId: "ans-1" }); await settle();
  assert.equal(posts[0].url, "/api/lines/answers/ans-1/ignition");
  assert.deepEqual(JSON.parse(posts[0].o.body), { themeId: "quantum" });
  assert.match(g.toasts.at(-1), /起爆日定在 12-02/);
  // Once the theme has that day, it reads like any ignition, without the button.
  const h = await pageWith(t, { themes: [withAnswer(picked, { ignition: { date: "2026-12-02", driver: "DeepSeek 公布在华为昇腾上跑生产" } })] });
  assert.doesNotMatch(h.page.render(), /采纳起爆日/);
  assert.match(h.page.render(), /<strong>12-02 起爆<\/strong>：DeepSeek/);
  // No driver found: said so, and nothing to adopt.
  const lost = answerOf();
  lost.latest.ignition = { kind: "picked", date: "2026-12-02", driver: null, notFound: true, news: [] };
  const k = await pageWith(t, { themes: [withAnswer(lost, { ignition: null, candidates: [] })] });
  assert.match(k.page.render(), /<strong>起爆日：模型提 12-02<\/strong>：没找到驱动/);
  assert.doesNotMatch(k.page.render(), /采纳起爆日/);
});

test("a theme with its own ignition: the model's catalysts only on their small line, none when it wrote none", async (t) => {
  const quiet = answerOf();
  quiet.latest.catalysts = [];
  // The model picked another day: the theme's own day stands, with no 采纳起爆日.
  quiet.latest.ignition = { kind: "picked", date: "2026-12-02", driver: "别的消息", notFound: false, news: [] };
  const g = await pageWith(t, { themes: [withAnswer(quiet)] });
  const html = g.page.render();
  assert.match(html, /<p class="wb-cap"><strong>11-30 起爆<\/strong>：传闻和审查小组<\/p><p class="wb-cap">之后：12-01 论文发布；12-02 联合声明<\/p>/);
  assert.doesNotMatch(html, /模型提的催化|模型没写催化|采纳起爆日|归你管|别的消息/);
});

test("a model-picked ignition on the agent's theme without one: its day and driver, no 采纳起爆日 and no 归你管", async (t) => {
  const picked = answerOf();
  picked.latest.ignition = { kind: "picked", date: "2026-12-02", driver: "DeepSeek 公布在华为昇腾上跑生产", notFound: false, news: [] };
  const g = await pageWith(t, { themes: [withAnswer(picked, { id: "line-abc", ignition: null, catalysts: [], candidates: [] })] });
  const html = g.page.render();
  assert.match(html, /<p class="ans-ign"><strong>起爆日：模型提 12-02<\/strong>：DeepSeek 公布在华为昇腾上跑生产<\/p>/);
  assert.match(html, /<p class="ans-after">之后：12-01 论文发布<\/p>/);
  assert.doesNotMatch(html, /采纳起爆日|这个题材归你管/);
});

test("no 采纳 for 还看不出", async (t) => {
  const unsure = answerOf();
  unsure.latest.stocks[1] = { ...unsure.latest.stocks[1], identity: "还看不出", watch: "明天还板不板" };
  const posts = [];
  const g = await pageWith(t, { themes: [withAnswer(unsure)], post: (url) => { posts.push(url); return { theme: { id: "quantum" } }; } });
  const html = g.page.render();
  assert.match(html, /<span class="ans-prop">还看不出<\/span><span class="n ans-since">12-10 起<\/span>[^]*?<span class="ans-right"><button type="button" class="ans-text" data-market-page="teach-open" data-theme-id="quantum" data-symbol="sz002017" data-answer-id="ans-1" aria-expanded="false">不对，我来定<\/button><\/span>/);
  assert.doesNotMatch(html, /data-market-page="adopt"[^>]*data-symbol="sz002017"/);
  assert.doesNotMatch(html, /采纳只换这一只的身份/);
  // Nor is one sent by hand.
  g.click("adopt", { themeId: "quantum", symbol: "sz002017", answerId: "ans-1" }); await settle();
  assert.deepEqual(posts, []);
});

test("a rule-set 领涨 under 每只的身份 says 规则认的, not 你定的", async (t) => {
  const named = answerOf();
  const base = themeWith({});
  const members = base.members.map((m) => (m.symbol === "sz002017" ? { ...m, short: "领涨", tone: "plain" } : m.symbol === "sz002268" ? { ...m, short: "", tone: "plain" } : m));
  const g = await pageWith(t, { themes: [withAnswer(named, { members, leadBy: "rule", lead: { symbol: "sz002268", name: "电科网安" } })] });
  const html = g.page.render();
  // The rules' lead without a label, and a member the rules marked 领涨.
  assert.match(html, /<strong>电科网安<\/strong><\/button><span class="ans-by">规则认的<\/span><span class="role-pill is-plain">领涨<\/span><span class="ans-by">模型提<\/span>/);
  assert.match(html, /<strong>东信和平<\/strong><\/button><span class="ans-by">规则认的<\/span><span class="role-pill is-plain">领涨<\/span><span class="ans-by">模型提<\/span>/);
  assert.doesNotMatch(html, /你定的<\/span><span class="role-pill is-plain">领涨/);
});

test("a failed round says 今天这一轮没出来 and why", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer(answerOf({ failedToday: "结论里说东信和平是龙头，下面它的身份写的是跟风，对不上，整份作废。", alerts: [] }))] });
  const html = g.page.render();
  assert.match(html, /<p class="ans-failed">今天这一轮没出来：结论里说东信和平是龙头，下面它的身份写的是跟风，对不上，整份作废。下面是 12-14 收盘那一份。<\/p>/);
  assert.ok(html.indexOf("ans-failed") < html.indexOf("模型的答案"));
  // With no earlier answer, the bar alone; the theme shows as it did.
  const h = await pageWith(t, { themes: [withAnswer({ latest: null, failedToday: "模型这轮没回话", alerts: [] })] });
  const alone = h.page.render();
  assert.match(alone, /<p class="ans-failed">今天这一轮没出来：模型这轮没回话。<\/p>/);
  assert.doesNotMatch(alone, /模型的答案|每只的身份/);
  assert.match(alone, /<p class="wb-cap"><strong>11-30 起爆<\/strong>/);
});

test("the alerts sit above the conclusion", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer(answerOf(), { alerts: [{ kind: "dragonDown", text: "电科网安（总龙）今天跌停。" }] })] });
  const html = g.page.render();
  const conclusion = html.indexOf("模型的答案");
  assert.match(html, /<p class="theme-alert">12-14 的结论里电科网安是总龙；今天它跌停。结论收盘后重出。<\/p>/);
  assert.ok(html.indexOf("12-14 的结论里电科网安是总龙") < conclusion);
  assert.ok(html.indexOf("电科网安（总龙）今天跌停。") < conclusion);
});

test("every event stays under 全部事件", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  let html = g.page.render();
  // 电科网安's history (one event in the roles board) is folded under its identity.
  assert.match(html, /<button type="button" class="ans-all" data-market-page="all-events" data-theme-id="quantum" data-symbol="sz002268" aria-expanded="false">全部事件（1 条）▸<\/button>/);
  assert.doesNotMatch(html, /全场 37 家涨停、57 家跌停/);
  g.click("all-events", { themeId: "quantum", symbol: "sz002268" });
  html = g.page.render();
  assert.match(html, /aria-expanded="true">全部事件（1 条）▾<\/button><div class="role-events"><strong>大跌还能板<\/strong><span class="n">12-04<\/span><span>全场 37 家涨停、57 家跌停，它一字；只算活下来<\/span>/);
  g.click("all-events", { themeId: "quantum", symbol: "sz002268" });
  assert.doesNotMatch(g.page.render(), /全场 37 家涨停、57 家跌停/);
  // A stock without events has no such button.
  assert.doesNotMatch(html, /data-market-page="all-events" data-theme-id="quantum" data-symbol="sz002017"/);
  // Its name still picks it for the daily K.
  g.click("select", { themeId: "quantum", symbol: "sz002017" }); await settle();
  assert.match(g.page.render(), /<h2>东信和平 日 K<\/h2>/);
});

test("paragraph numbers come from the answer, never typed by the page", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  const html = g.page.render();
  const shown = [...html.matchAll(/<span class="ans-para">([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(shown, ["P0803", "P1616"], "one per basis that carries one, in order; none for a basis without");
  assert.doesNotMatch(html, /P0282|P0378/);
});

test("what the answer carries is text", async (t) => {
  const evil = '<img src=x onerror=1>"';
  const bad = answerOf({ failedToday: evil, alerts: [{ text: evil }] });
  Object.assign(bad.latest, { id: evil, day: evil, conclusion: evil, stage: { pick: evil, events: [evil] }, catalysts: [{ date: evil, text: evil }], unclear: [{ text: evil, events: [] }] });
  bad.latest.ignition = { kind: "picked", date: evil, driver: evil, notFound: false, news: [] };
  bad.latest.stocks = [{ symbol: evil, name: evil, identity: evil, suffix: evil, since: evil, basis: [{ id: evil, date: evil, kind: evil, name: evil, fact: evil, para: evil, text: evil }], watch: evil }];
  const g = await pageWith(t, { themes: [withAnswer(bad, { ignition: null })] });
  assert.doesNotMatch(g.page.render(), /<img/);
});

test("a table led by the model's 总龙 says it is the model's", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer(answerOf(), { leadBy: "model", lead: { symbol: "sh603232", name: "格尔软件" },
    table: { from: "2026-11-30", columns: [{ symbol: "sh603232", name: "格尔软件", short: "" }, { symbol: "sz002017", name: "东信和平", short: "补涨龙" }], rows: [], gains: [null, null] } })] });
  const html = g.page.render();
  assert.match(html, /<strong>格尔软件<\/strong><small>总龙 模型提的<\/small><\/th>/);
  assert.match(html, /<strong>东信和平<\/strong><small>补涨龙<\/small><\/th>/);
});

test("an answered stock still shows its price, today's change and its track", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  let html = g.page.render();
  // On the identity line, after the day since and before the right side: the price and today's change.
  assert.match(html, /<span class="n ans-since">12-09 起<\/span><span class="n ans-price">10\.00<\/span><span class="n ans-change up">\+1\.0%<\/span><span class="ans-right">/);
  // Under it: the evidence, the gain since the ignition, and the 11-day track.
  assert.match(html, /<div class="ans-track"><small>5 连板后第 3 天，11-30 起爆以来 \+110%<\/small><div class="track" role="img" aria-label="近 11 个交易日：11-30 首板/);
  assert.match(html, /<div class="ans-track"><small>3 连板后今天断板<\/small><div class="track"/);
  // The change moves with the session: the next read shows the new one.
  const board = rolesBoard();
  board.themes = [withAnswer()];
  board.themes[0].members[0] = { ...board.themes[0].members[0], last: 9, changePercent: -9.4 };
  const h = fixture(t, routes({ board }));
  h.page.setActive(true); await settle();
  html = h.page.render();
  assert.match(html, /<span class="n ans-price">9\.00<\/span><span class="n ans-change down">−9\.4%<\/span>/);
});

test("采纳 only for a stock on the theme's list; another says it is not on it", async (t) => {
  const off = answerOf();
  off.latest.stocks.push({ symbol: "sz000555", name: "神州信息", identity: "跟风", suffix: null, since: "2026-12-11", basis: [], watch: null });
  const g = await pageWith(t, { themes: [withAnswer(off)] });
  const html = g.page.render();
  assert.match(html, /<strong>神州信息<\/strong><\/button><span class="ans-by">模型提<\/span><span class="ans-prop">跟风<\/span><span class="n ans-since">12-11 起<\/span><span class="ans-right"><span class="ans-same">不在这个题材的名单里<\/span><\/span>/);
  assert.doesNotMatch(html, /data-market-page="(?:adopt|teach-open)"[^>]*data-symbol="sz000555"/);
  assert.match(html, /data-market-page="adopt"[^>]*data-symbol="sz002017"/);
});

test("the stock the daily K shows looks picked among the answered stocks too", async (t) => {
  const g = await pageWith(t, { themes: [withAnswer()] });
  // The default pick is the theme's first member.
  let html = g.page.render();
  assert.match(html, /class="ans-pick is-picked" data-market-page="select" data-theme-id="quantum" data-symbol="sz002268" aria-pressed="true"/);
  assert.match(html, /class="ans-pick" data-market-page="select" data-theme-id="quantum" data-symbol="sz002017" aria-pressed="false"/);
  g.click("select", { themeId: "quantum", symbol: "sz002017" }); await settle();
  html = g.page.render();
  assert.match(html, /class="ans-pick is-picked" data-market-page="select" data-theme-id="quantum" data-symbol="sz002017" aria-pressed="true"/);
  assert.match(html, /class="ans-pick" data-market-page="select" data-theme-id="quantum" data-symbol="sz002268" aria-pressed="false"/);
});

test("a follower of a theme without identities can be adopted", async (t) => {
  const named = answerOf();
  named.latest.stocks.push({ symbol: "sz000555", name: "神州信息", identity: "跟风", suffix: null, since: "2026-12-11", basis: [], watch: null });
  // The board lists the cores of such a theme; its followers come apart, with their codes.
  const g = await pageWith(t, { themes: [withAnswer(named, { identities: false, followers: [{ symbol: "sz000555", name: "神州信息" }] })] });
  const html = g.page.render();
  assert.match(html, /<strong>神州信息<\/strong><\/button><span class="ans-by">模型提<\/span><span class="ans-prop">跟风<\/span><span class="n ans-since">12-11 起<\/span><span class="ans-right"><button type="button" class="ans-adopt" data-market-page="adopt" data-theme-id="quantum" data-symbol="sz000555" data-answer-id="ans-1">采纳<\/button><button type="button" class="ans-text" data-market-page="teach-open" data-theme-id="quantum" data-symbol="sz000555" data-answer-id="ans-1" aria-expanded="false">不对，我来定<\/button><\/span>/);
  assert.doesNotMatch(html, /不在这个题材的名单里/);
});

// ---- the owner settles an identity on the card (2026-12-24, the owner's sketch MainTeach) ----

const STOCK = { themeId: "quantum", symbol: "sz002017" };
const WHY = { teach: "why", ...STOCK }, WORD = { teach: "identity", ...STOCK };
const REASON = "只靠间接持股宇树，主营是地产";
const uuid = (n) => `0b8f6a52-6c1d-4e7a-9f30-${String(n).padStart(12, "0")}`;
const opIds = () => { let n = 0; return () => uuid(++n); };
// An example as the board sends it; `state` and the rest laid over it.
const taughtOf = (extra = {}) => ({ id: uuid(9), symbol: "sz002017", name: "东信和平", day: "2026-12-14", at: "2026-12-14T16:30:00.000Z", by: "owner",
  identity: "跟风", why: REASON, before: { identity: "前龙头", suffix: null }, after: null, answerId: null, state: "waiting", reason: null, cold: false, skipped: false, ...extra });
// The page with a stand-in server: `post(url, body)` answers, and is kept in `posts`.
async function teachPage(t, { answer = answerOf(), extra = {}, post = () => ({ theme: { id: "quantum" } }), options = {}, review } = {}) {
  const posts = [];
  const g = await pageWith(t, { themes: [withAnswer(answer, extra)], options: { newOpId: opIds(), ...options }, review,
    post: (url, o) => { posts.push({ url, body: o.body === undefined ? undefined : JSON.parse(o.body) }); return post(url, o); } });
  const open = (answerId = "ans-1") => g.click("teach-open", { ...STOCK, answerId });
  const send = async () => { g.click("teach", { ...STOCK }); await settle(); };
  const boards = () => g.calls.filter((c) => c.url === "/api/market/board").length;
  return { ...g, posts, open, send, boards, html: () => g.page.render() };
}

test("不对，我来定 opens a form at the owner's identity: eleven words, a reason, and 定下 only with one", async (t) => {
  const g = await teachPage(t);
  assert.doesNotMatch(g.html(), /class="ans-form"/);
  g.open();
  const html = g.html();
  const form = /<div class="ans-form">[^]*?<\/div>/.exec(html)[0];
  assert.deepEqual([...form.matchAll(/<option value="([^"]+)"( selected)?>/g)].map((m) => m[1]), IDENTITIES.filter((word) => word !== "还看不出"));
  assert.match(form, /<option value="补涨龙" selected>补涨龙<\/option>/, "where the owner has it now, not the model's 龙头");
  assert.equal(form.match(/ selected/g).length, 1);
  assert.match(form, /^<div class="ans-form"><label>身份<select id="teach-identity-quantum-sz002017" data-teach="identity"/);
  assert.match(form, /<label class="ans-because">因为<input type="text" id="teach-why-quantum-sz002017" data-teach="why"[^>]* value="" placeholder="一句话：为什么是它"><\/label>/);
  assert.match(form, /data-market-page="teach"[^>]* disabled>定下<\/button><button type="button" class="ans-text" data-market-page="teach-close"[^>]*>算了<\/button>/);
  assert.match(html, /data-symbol="sz002017" data-answer-id="ans-1" aria-expanded="true">不对，我来定/);
  // Spaces are no reason; a reason lets go of the button at once, without a redraw.
  const button = { disabled: true };
  g.type(WHY, " 　", "input", { button });
  assert.equal(button.disabled, true);
  await g.send();
  assert.deepEqual(g.posts, []);
  g.type(WHY, REASON, "input", { button });
  assert.equal(button.disabled, false);
  assert.match(g.html(), /data-market-page="teach"[^>]*[^d]>定下/);
  assert.doesNotMatch(g.html(), /disabled>定下/);
  // Open already: another click keeps what was typed. 算了 lets go of it.
  g.open();
  assert.ok(g.html().includes(`value="${REASON}"`));
  g.click("teach-close", STOCK);
  assert.doesNotMatch(g.html(), /class="ans-form"/);
  g.open();
  assert.doesNotMatch(g.html(), new RegExp(REASON));
});

test("a stock without an identity of the owner's opens with none picked, and none is sent for it", async (t) => {
  const members = themeWith({}).members.map((m) => (m.symbol === "sz002017" ? { ...m, short: "领涨", tone: "plain" } : m));
  const g = await teachPage(t, { extra: { members } });
  g.open();
  assert.match(g.html(), /<option value="" selected disabled>选一个<\/option><option value="总龙">/);
  g.type(WHY, REASON);
  assert.match(g.html(), /disabled>定下/);
  await g.send();
  assert.deepEqual(g.posts, []);
  g.type(WORD, "跟风");
  await g.send();
  assert.equal(g.posts[0].body.identity, "跟风");
});

test("on a theme without identities the form opens with none picked: its 龙头 is a default nobody said", async (t) => {
  const members = themeWith({}).members.map((m) => (m.symbol === "sz002017" ? { ...m, short: "龙头", tone: "solid" } : m));
  const g = await teachPage(t, { extra: { identities: false, members } });
  g.open();
  assert.match(g.html(), /<option value="" selected disabled>选一个<\/option><option value="总龙">/);
  assert.doesNotMatch(g.html(), /<option value="龙头" selected>/);
  g.type(WHY, REASON);
  assert.match(g.html(), /disabled>定下/);
  await g.send();
  assert.deepEqual(g.posts, []);
  // The same word on a theme with identities is where the owner has it.
  const own = await teachPage(t, { extra: { members } });
  own.open();
  assert.match(own.html(), /<option value="龙头" selected>/);
});

test("a form opens only for a stock and an answer the page shows", async (t) => {
  const off = answerOf();
  off.latest.stocks.push({ symbol: "sz000555", name: "神州信息", identity: "跟风", suffix: null, since: "2026-12-11", basis: [], watch: null });
  const g = await teachPage(t, { answer: off });
  g.open("ans-0");
  g.click("teach-open", { themeId: "quantum", symbol: "sz000555", answerId: "ans-1" });
  g.click("teach-open", { themeId: "nope", symbol: "sz002017", answerId: "ans-1" });
  assert.doesNotMatch(g.html(), /class="ans-form"/);
});

test("定下 posts the identity and the reason once, then the form goes and the board is read again", async (t) => {
  let answerIt;
  const g = await teachPage(t, { post: () => new Promise((resolve) => { answerIt = resolve; }) });
  g.open();
  g.type(WORD, "跟风");
  g.type(WHY, `  ${REASON} `);
  const before = g.boards();
  await g.send();
  assert.deepEqual(g.posts, [{ url: "/api/lines/teach", body: { opId: uuid(1), answerId: "ans-1", ...STOCK, identity: "跟风", why: REASON } }]);
  assert.equal(g.calls.find((c) => c.o?.method === "POST").o.headers["X-Workbench-Token"], "tok");
  // While it is out nothing else is sent, typed or thrown away.
  assert.match(g.html(), /disabled>定下/);
  await g.send();
  g.type(WHY, "别的");
  g.click("teach-close", STOCK);
  assert.equal(g.posts.length, 1);
  assert.ok(g.html().includes(REASON));
  answerIt({ theme: { id: "quantum" }, duplicate: true }); await settle();
  assert.doesNotMatch(g.html(), /class="ans-form"/);
  assert.equal(g.boards(), before + 1);
  assert.equal(g.toasts.at(-1), "已经定下。");
});

test("a try that did not make it keeps the words and its opId; other words are another operation", async (t) => {
  let reply = () => { throw new Error("offline"); };
  const g = await teachPage(t, { post: () => reply() });
  g.open();
  g.type(WHY, REASON);
  await g.send();
  assert.match(g.html(), /<p class="ans-form-note">没保存上，稍后再试。<\/p>/);
  assert.ok(g.html().includes(`value="${REASON}"`));
  // Half done: the list changed, so the board is read again; the server's words are said.
  reply = () => httpError(503, { error: { code: "TEACH_HALF", message: "名单改了，原因没存上，再点一次。" } });
  const before = g.boards();
  await g.send();
  assert.equal(g.boards(), before + 1);
  assert.match(g.html(), /<p class="ans-form-note">名单改了，原因没存上，再点一次。<\/p>/);
  // The same words again are no change.
  g.type(WHY, REASON);
  g.type(WORD, "补涨龙");
  await g.send();
  g.type(WHY, `${REASON}。`);
  await g.send();
  g.type(WORD, "跟风");
  await g.send();
  assert.deepEqual(g.posts.map((p) => p.body.opId), [1, 1, 1, 2, 3].map(uuid));
  // A refusal is the server's words too.
  reply = () => httpError(409, { error: { code: "OPERATION_CONFLICT", message: "这只票的身份之后又变过，刷新页面后再试。" } });
  await g.send();
  assert.match(g.html(), /这只票的身份之后又变过，刷新页面后再试。/);
  assert.equal(g.posts.at(-1).body.opId, uuid(3));
});

test("a refresh or a newer answer under an open form: the words stay, and the answer sent is the one it was opened on", async (t) => {
  const g = await teachPage(t);
  g.open();
  g.type(WORD, "跟风");
  g.type(WHY, REASON);
  const board = rolesBoard();
  const newer = answerOf();
  newer.latest.id = "ans-2";
  board.themes = [withAnswer(newer)];
  const fetching = globalThis.fetch;
  globalThis.fetch = (url, o) => (url === "/api/market/board" ? Promise.resolve({ ok: true, status: 200, json: async () => copy(board) }) : fetching(url, o));
  await g.page.refresh(); await settle();
  assert.match(g.html(), /data-answer-id="ans-2"/);
  assert.ok(g.html().includes(`value="${REASON}"`) && g.html().includes('<option value="跟风" selected>'));
  // Nor is it lost when the newer answer leaves the stock out, or there is none.
  newer.latest.stocks.pop();
  await g.page.refresh(); await settle();
  assert.equal(g.html().match(/class="ans-form"/g).length, 1);
  board.themes = [withAnswer({ latest: null, failedToday: null, alerts: [], taught: [] })];
  await g.page.refresh(); await settle();
  assert.equal(g.html().match(/class="ans-form"/g).length, 1);
  await g.send();
  assert.equal(g.posts[0].body.answerId, "ans-1");
});

test("a poll while an input method composes in the reason waits for its end", async (t) => {
  let draws = 0;
  const hold = heldBy(() => draws++);
  const g = await teachPage(t, { options: hold.options });
  hold.attach();
  g.open();
  g.type(WHY, "", "compositionstart");
  g.type(WHY, "zhi", "input", { isComposing: true });
  const before = draws;
  await g.page.refresh(); await settle();
  assert.equal(draws, before);
  assert.doesNotMatch(g.html(), /value="zhi"/);
  const button = { disabled: true };
  g.type(WHY, "只", "compositionend", { button });
  assert.deepEqual([draws, button.disabled], [before + 1, false]);
  assert.match(g.html(), /value="只"/);
  // A composition whose end never came (its box was replaced) does not stop later words from being kept.
  g.type(WHY, "", "compositionstart");
  g.type(WHY, "只靠持股", "input");
  assert.match(g.html(), /value="只靠持股"/);
});

test("a poll while the identity list is open waits for the pick; the pick, its focus and a caret come through redraws", async (t) => {
  let draws = 0;
  const hold = heldBy(() => draws++);
  const g = await teachPage(t, { options: hold.options });
  hold.attach();
  g.open();
  g.type(WORD, "补涨龙", "pointerdown");
  const before = draws;
  await g.page.refresh(); await settle();
  assert.equal(draws, before, "the list is not replaced under the pointer");
  g.type(WORD, "跟风", "input");
  g.type(WORD, "跟风", "change");
  assert.equal(draws, before + 1);
  assert.match(g.html(), /<option value="跟风" selected>/);
  await g.page.refresh(); await settle();
  assert.ok(draws > before + 1);
  // Both fields go by an id that stays the same, which renderInto puts focus and caret back by (shell-ui.test.mjs).
  for (const name of ["identity", "why"]) assert.equal(g.html().split(`id="teach-${name}-quantum-sz002017"`).length, 2);
});

test("the answer to 定下, 采纳 or 撤, and the board read after it, are drawn though a list pressed meanwhile is held", async (t) => {
  const other = { teach: "identity", themeId: "quantum", symbol: "sz002268" };
  const refused = () => httpError(409, { error: { code: "OPERATION_CONFLICT", message: "别的冲突。" } });
  for (const act of ["teach", "adopt", "teach-void", "settle-rule"]) {
    for (const reply of [() => ({ theme: { id: "quantum" }, voided: true }), refused]) {
      let draws = 0, answerIt;
      const hold = heldBy(() => draws++);
      const g = await teachPage(t, { answer: answerOf({ taught: [draftedOf()] }), options: hold.options, post: () => new Promise((resolve) => { answerIt = resolve; }) });
      hold.attach();
      g.open();
      g.type(WHY, REASON);
      g.click(act, ["teach-void", "settle-rule"].includes(act) ? { id: uuid(9) } : { ...STOCK, answerId: "ans-1" });
      await settle();
      assert.equal(g.posts.length, 1, act);
      // The board's answer is kept back, to be told apart from the write's.
      const fetching = globalThis.fetch;
      let boardIt = null;
      globalThis.fetch = (url, o) => (url === "/api/market/board" ? new Promise((resolve) => { boardIt = () => resolve(fetching(url, o)); }) : fetching(url, o));
      g.type(other, "总龙", "pointerdown");
      let before = draws;
      answerIt(reply()); await settle();
      assert.ok(draws > before, `${act}: its answer`);
      if (boardIt) {
        g.type(other, "总龙", "pointerdown");
        before = draws;
        boardIt(); await settle();
        assert.ok(draws > before, `${act}: the board after it`);
      }
      // A poll still waits.
      globalThis.fetch = fetching;
      g.type(other, "总龙", "pointerdown");
      before = draws;
      await g.page.refresh(); await settle();
      assert.equal(draws, before, `${act}: a poll`);
    }
  }
});

test("an adoption the server asks about: its question on the card, then 还是要改 or 不改了", async (t) => {
  // Longer than the 200 characters other messages are cut at.
  const question = `你 12-15 教过：跟风，因为${"<b>\"长\"</b>".repeat(20)}。改成龙头的话，这条例子一起撤。还要改吗？`;
  let reply = () => httpError(409, { error: { code: "CONFIRM_NEEDED", message: question } });
  const g = await teachPage(t, { post: () => reply() });
  const adopt = async (action) => { g.click(action, { ...STOCK, answerId: "ans-1" }); await settle(); };
  await adopt("adopt");
  const html = g.html();
  assert.match(html, /<div class="ans-ask"><p>你 12-15 教过：跟风，因为&lt;b&gt;&quot;长&quot;&lt;\/b&gt;[^<]*还要改吗？<\/p>/);
  assert.match(html, />还是要改<\/button><button type="button" class="ans-text" [^>]*>不改了<\/button>/);
  assert.deepEqual(g.toasts, []);
  await adopt("adopt-drop");
  assert.doesNotMatch(g.html(), /class="ans-ask"/);
  assert.equal(g.posts.length, 1);
  await adopt("adopt");
  reply = () => ({ theme: { id: "quantum" } });
  await adopt("adopt-confirm");
  assert.deepEqual(g.posts.map((p) => p.body), [STOCK, STOCK, { ...STOCK, confirm: true }]);
  assert.doesNotMatch(g.html(), /class="ans-ask"/);
  assert.match(g.toasts.at(-1), /东信和平采纳为龙头/);
  // Nothing was asked: nothing to confirm. Any other 409 is only said.
  await adopt("adopt-confirm");
  assert.equal(g.posts.length, 3);
  reply = () => httpError(409, { error: { code: "OPERATION_CONFLICT", message: "别的冲突。" } });
  await adopt("adopt");
  assert.doesNotMatch(g.html(), /class="ans-ask"/);
  assert.equal(g.toasts.at(-1), "别的冲突。");
});

test("under a taught stock: what was taught, and one line on where it stands", async (t) => {
  const line = async (extra) => {
    const g = await teachPage(t, { answer: answerOf({ taught: [taughtOf(extra)] }) });
    return /<p class="ans-taught">([^]*?)<\/p>(?:<p class="ans-res">([^]*?)<\/p>)?/.exec(g.html()).slice(1);
  };
  const [said, waiting] = await line();
  // 16:30 UTC on 12-14 is 12-15 in Beijing.
  assert.equal(said, `你教过（<span class="n">12-15</span>）：${REASON}<button type="button" class="ans-text" data-market-page="teach-void" data-id="${uuid(9)}">撤</button>`);
  assert.equal(waiting, "已经定下。下一次收盘后那一轮一起判。");
  assert.match((await line({ by: "claude" }))[0], new RegExp(`${REASON}<span class="ans-by">（Claude 代记）</span><button`));
  const chip = (word) => `<span class="ans-prop">${word}</span>`;
  const judged = { state: "judged", answerId: "ans-1" };
  for (const [extra, expected] of [
    [{ cold: true }, "这条线这几天没动静，还没重判。"],
    [{ skipped: true }, "上一轮没轮到，下一轮一起判。"],
    [{ state: "failed", reason: "模型没答完。" }, "上一轮没判成：模型没答完。下一轮再试。"],
    [{ state: "failed", reason: null }, "上一轮没判成。下一轮再试。"],
    [{ state: "gaveUp", reason: "模型没答完。" }, "3 个交易日都没判成，不再自动试。例子照样每晚给它看。"],
    [{ ...judged, after: { identity: "跟风", suffix: null } }, `教之前 ${chip("前龙头")} → 教之后 ${chip("跟风")}`],
    [{ ...judged, after: { identity: "跟风", suffix: null }, before: null }, `教之后 ${chip("跟风")}`],
    [{ ...judged, after: { identity: "前龙头", suffix: "已断板" } }, "教了以后模型还是提前龙头。名单按你定的，不受影响。"],
    // Judged in an answer no longer the one shown: only that it was taught.
    [{ ...judged, answerId: "ans-0", after: { identity: "跟风", suffix: null } }, undefined],
    [{ ...judged, answerId: "ans-0", after: { identity: "龙头", suffix: null } }, undefined],
    // The answer shown does name the stock now.
    [{ ...judged, answerId: "ans-0", after: null }, undefined],
  ]) assert.equal((await line(extra))[1], expected, JSON.stringify(extra));
});

test("a taught stock the answer leaves out, or with no answer at all, still says it, once", async (t) => {
  const missing = taughtOf({ symbol: "sh603232", name: "格尔软件", state: "judged", answerId: "ans-1", after: null });
  const g = await teachPage(t, { answer: answerOf({ taught: [missing] }) });
  assert.match(g.html(), /data-symbol="sh603232"[^]*<p class="ans-taught">你教过[^]*<p class="ans-res">这一轮前排里没有这只，模型没答它。<\/p>/);
  const bare = await teachPage(t, { answer: { latest: null, failedToday: null, alerts: [], taught: [taughtOf(), taughtOf({ id: uuid(8), symbol: "sz000999", name: "不在名单" })] } });
  const html = bare.html();
  assert.equal(html.match(/class="ans-taught"/g).length, 2);
  // One no longer on the list goes by its name, so it can still be taken back.
  assert.match(html, /<strong>不在名单<\/strong><\/div><p class="ans-taught">/);
  assert.doesNotMatch(html, /模型的答案|每只的身份|不对，我来定/);
});

test("撤 takes the example back once and says the list did not move", async (t) => {
  let answerIt;
  const g = await teachPage(t, { answer: answerOf({ taught: [taughtOf()] }), post: () => new Promise((resolve) => { answerIt = resolve; }) });
  const drop = async (id = uuid(9)) => { g.click("teach-void", { id }); await settle(); };
  const before = g.boards();
  await drop();
  await drop();
  assert.deepEqual(g.posts, [{ url: `/api/lines/teach/${uuid(9)}/void`, body: undefined }]);
  assert.match(g.html(), /disabled>撤/);
  answerIt({ voided: true }); await settle();
  assert.equal(g.toasts.at(-1), "例子撤了，名单没动。");
  assert.equal(g.boards(), before + 1);
  await drop();
  answerIt(httpError(503, { error: { code: "TEACHINGS_UNREADABLE", message: "存原因的文件读不出来，什么都没改，稍后再试。" } })); await settle();
  assert.equal(g.toasts.at(-1), "存原因的文件读不出来，什么都没改，稍后再试。");
});

test("what a teaching carries is text", async (t) => {
  const evil = '<b>"x"</b>';
  const g = await teachPage(t, { answer: answerOf({ taught: [taughtOf({ id: evil, why: evil, state: "failed", reason: evil }), taughtOf({ symbol: evil, name: evil, why: evil })] }),
    post: () => httpError(400, { error: { message: evil } }) });
  g.open();
  g.type(WHY, evil);
  await g.send();
  const html = g.html();
  assert.doesNotMatch(html, /<b>"/);
  assert.match(html, /：&lt;b&gt;&quot;x&quot;&lt;\/b&gt;<button/);
  assert.match(html, /value="&lt;b&gt;&quot;x&quot;&lt;\/b&gt;"/);
});

// ---- the re-judge and the drafted rule (2026-12-29, the owner's sketches MainTeachMore and MainTeachLater) ----

const RULE = "主营与题材无关、只靠间接持股沾上题材的，判为跟风。";
const OLD = { id: "rule-1", text: "同题材里比谁是龙头：先比身位。", day: "2026-12-15", settles: true };
const OLD2 = { id: "rule-2", text: "带出跟风涨停或有新闻刺激，才算板块龙头。", day: "2026-12-23", settles: true };
const chipOf = (word) => `<span class="ans-prop">${word}</span>`;
const LEARNT = `教之前 ${chipOf("前龙头")} → 教之后 ${chipOf("跟风")}`;
// An example judged in the answer shown, its rule waiting for the owner.
const draftedOf = (extra = {}) => taughtOf({ state: "judged", answerId: "ans-1", after: { identity: "跟风", suffix: null },
  judging: null, proposal: { text: RULE, against: [] }, closed: null, changed: [], ...extra });
const BOTH = { proposal: { text: RULE, against: [OLD, OLD2] } };
const results = (html) => [...html.matchAll(/<p class="ans-res">([^]*?)<\/p>/g)].map((m) => m[1]);
const boxOf = (html) => /<div class="ans-rule">[^]*?<\/div><\/div>/.exec(html)?.[0] ?? null;
const settledReply = (choice, extra = {}) => ({ settled: { choice, ruleId: choice === "only" ? null : "rule-9", voided: [] }, rule: choice === "only" ? null : { id: "rule-9", text: RULE }, duplicate: false, ...extra });
const words = (id = uuid(9)) => ({ settle: "words", id });
const tickOf = (rule, id = uuid(9)) => ({ settle: "void", id, rule });
// teachPage with what it is to show, changed in place by `show` and read again.
async function rulePage(t, taught, { answer = answerOf(), ...rest } = {}) {
  answer.taught = taught;
  const g = await teachPage(t, { answer, post: () => settledReply("rule"), ...rest });
  const act = async (action, id = uuid(9)) => { g.click(action, { id }); await settle(); };
  const show = async (next) => { answer.taught = next; await g.page.refresh(); await settle(); };
  const tick = (rule, checked = true, id) => g.type(tickOf(rule, id), "on", "input", { checked });
  return { ...g, answer, act, show, tick };
}

test("while a taught line is judged again the card says how far it got, and why not when it was left", async (t) => {
  const line = async (extra) => results((await rulePage(t, [taughtOf({ judging: null, proposal: null, closed: null, changed: [], ...extra })])).html());
  const RUNNING = "名单改好了 · 原因存下了 · 正在重判这条线，约两三分钟";
  const QUEUED = "名单改好了 · 原因存下了 · 排着队，轮到了就重判这条线";
  const left = (reason) => ({ judging: { state: "left", reason } });
  for (const [extra, expected] of [
    [{ judging: { state: "queued", reason: null } }, QUEUED],
    [{ judging: { state: "running", reason: null } }, RUNNING],
    [{ judging: { state: "plan", reason: "排在预案后面。" } }, "名单改好了 · 原因存下了 · 排在预案后面，等它跑完再判。"],
    [left("今天重判已经 4 次。"), "今天重判的次数用完了，已经定下。下一次收盘后那一轮一起判。"],
    [left("今天答案已经跑满 12 次。"), "今天的次数用完了，已经定下。等有次数了再判。"],
    // Nothing is promised that may not come.
    [left("那天的行情记录已经不在了。"), "这次没当场判：那天的行情记录已经不在了。"],
    [left("本项目的 Codex CLI 尚未登录。"), "这次没当场判：本项目的 Codex CLI 尚未登录。"],
    [left("未找到本项目的 Codex CLI，请在仓库根目录运行 npm ci。"), "这次没当场判：未找到本项目的 Codex CLI，请在仓库根目录运行 npm ci。"],
    [left("模型关着。"), "已经定下。模型关着，这次没判。"],
    [left("模型一直被占着。"), "这次没当场判：模型一直被占着。下一次收盘后那一轮一起判。"],
    [left("排在预案后面。"), "这次没当场判：排在预案后面。下一次收盘后那一轮一起判。"],
    [left(null), "这次没当场判。下一次收盘后那一轮一起判。"],
    // An evening's round went by since: that is the later word.
    [{ ...left("今天重判已经 4 次。"), skipped: true }, "上一轮没轮到，下一轮一起判。"],
    [{ ...left("模型关着。"), cold: true }, "这条线这几天没动静，还没重判。"],
    [{ ...left("模型一直被占着。"), state: "failed", reason: "模型没答完。" }, "上一轮没判成：模型没答完。下一轮再试。"],
    // One going now is later still.
    [{ judging: { state: "running", reason: null }, skipped: true }, RUNNING],
    // Begun by no one since the server started.
    [{}, "已经定下。下一次收盘后那一轮一起判。"],
  ]) assert.deepEqual(await line(extra), [expected], JSON.stringify(extra));
});

test("one waiting that no one has begun says the model is off, when it is known to be", async (t) => {
  const line = async (enabled) => results((await rulePage(t, [taughtOf()], { review: { ...REVIEW, model: { enabled, rounds: {} } } })).html());
  assert.deepEqual(await line(false), ["已经定下。模型关着，这次没判。"]);
  assert.deepEqual(await line(true), ["已经定下。下一次收盘后那一轮一起判。"]);
});

test("judged: the result, what else changed, and the drafted rule with three buttons", async (t) => {
  const g = await rulePage(t, [draftedOf({ changed: [{ name: "千里科技", from: "前龙头", to: "龙头" }, { name: "格尔软件", from: "龙头", to: "跟风" }] })]);
  assert.deepEqual(results(g.html()), [LEARNT, `另外变了：千里科技 ${chipOf("前龙头")} → ${chipOf("龙头")}；格尔软件 ${chipOf("龙头")} → ${chipOf("跟风")}`]);
  const box = boxOf(g.html());
  assert.match(box, /^<div class="ans-rule"><p class="ans-rule-lead">我理解成这样一条规矩：<\/p><p class="ans-rule-text">主营与题材无关、只靠间接持股沾上题材的，判为跟风。<\/p><div class="ans-rule-acts">/);
  assert.deepEqual([...box.matchAll(/<button type="button" class="([^"]+)"(?: id="[^"]+")? data-market-page="([^"]+)" data-theme-id="quantum" data-id="[^"]+">([^<]+)</g)].map((m) => m.slice(1)),
    [["ans-adopt", "settle-rule", "对，记下"], ["ans-line", "settle-edit", "改几个字再记"], ["ans-text", "settle-only", "只管这一只"]]);
  assert.doesNotMatch(box, /对不上|不勾就都留着|checkbox/);
});

test("the result stays under a newer answer until the owner has chosen, learnt or not", async (t) => {
  for (const [after, said] of [["跟风", LEARNT], ["前龙头", "教了以后模型还是提前龙头。名单按你定的，不受影响。"]]) {
    const item = draftedOf({ answerId: "ans-0", after: { identity: after, suffix: null }, changed: [{ name: "千里科技", from: "前龙头", to: "龙头" }] });
    const g = await rulePage(t, [item]);
    assert.deepEqual(results(g.html()), [said, `另外变了：千里科技 ${chipOf("前龙头")} → ${chipOf("龙头")}`]);
    assert.ok(boxOf(g.html()));
    await g.show([{ ...item, proposal: null, closed: { choice: "rule", sameDay: null } }]);
    assert.deepEqual(results(g.html()), []);
    assert.equal(boxOf(g.html()), null);
  }
});

test("a lesson with nothing to ask is one sentence; an example without the new fields looks as it did", async (t) => {
  const line = async (extra) => (await rulePage(t, [draftedOf({ proposal: null, ...extra })])).html();
  for (const [closed, said] of [
    [{ choice: "same", sameDay: "2026-12-23" }, "这层意思你 12-23 定过，这次没用上。"],
    [{ choice: "same", sameDay: null }, "这层意思你以前定过，这次没用上。"],
    [{ choice: "only", sameDay: null }, "这句只管这一只，没有写成规矩。"],
  ]) {
    const html = await line({ closed });
    assert.deepEqual(results(html), [LEARNT, said]);
    assert.equal(boxOf(html), null);
    // As the result: only under the answer it was judged in.
    assert.deepEqual(results(await line({ closed, answerId: "ans-0" })), []);
  }
  assert.deepEqual(results(await line({ closed: { choice: "edited", sameDay: null } })), [LEARNT]);
  const old = taughtOf({ state: "judged", answerId: "ans-1", after: { identity: "跟风", suffix: null } });
  const html = (await rulePage(t, [old])).html();
  assert.deepEqual(results(html), [LEARNT]);
  assert.equal(boxOf(html), null);
  assert.doesNotMatch(html, /undefined|null/);
});

test("the old rules it goes against: none ticked, the hint, and a word when two that settle a place both go", async (t) => {
  const g = await rulePage(t, [draftedOf(BOTH)]);
  const WARN = '<p class="ans-ask">两条都作废的话，“怎么判”那页会多出一处“等你定”。</p>';
  let box = boxOf(g.html());
  assert.match(box, /跟你 <span class="n">12-15<\/span> 定的这条对不上：“同题材里比谁是龙头：先比身位。”<\/p><label class="ans-void"><input type="checkbox" [^>]*data-rule="rule-1"[^>]*>作废旧的那条<\/label>/);
  assert.match(box, /跟你 <span class="n">12-23<\/span> 定的这条对不上：“带出跟风涨停或有新闻刺激，才算板块龙头。”/);
  assert.equal(box.match(/不勾就都留着，新的这条算例外。/g).length, 1);
  assert.doesNotMatch(box, / checked/);
  g.tick("rule-1");
  assert.equal(boxOf(g.html()).match(/ checked/g).length, 1);
  assert.ok(!g.html().includes(WARN));
  g.tick("rule-2");
  box = boxOf(g.html());
  assert.equal(box.match(/ checked/g).length, 2);
  assert.ok(box.includes(WARN));
  // Ticks come through a refresh; one taken off is off.
  await g.page.refresh(); await settle();
  assert.equal(boxOf(g.html()).match(/ checked/g).length, 2);
  g.tick("rule-2", false);
  assert.ok(!g.html().includes(WARN));
  await g.act("settle-rule");
  assert.deepEqual(g.posts, [{ url: `/api/lines/teach/${uuid(9)}/settle`, body: { choice: "rule", voids: ["rule-1"] } }]);
  // One that settles nothing leaves no place open; three that do leave two.
  const plain = await rulePage(t, [draftedOf({ proposal: { text: RULE, against: [OLD, { ...OLD2, settles: false }] } })]);
  plain.tick("rule-1"); plain.tick("rule-2");
  assert.doesNotMatch(plain.html(), /等你定/);
  const three = await rulePage(t, [draftedOf({ proposal: { text: RULE, against: [OLD, OLD2, { ...OLD, id: "rule-3" }] } })]);
  for (const id of ["rule-1", "rule-2", "rule-3"]) three.tick(id);
  assert.match(three.html(), /3 条都作废的话，“怎么判”那页会多出 2 处“等你定”。/);
});

test("对，记下 is sent once, what is on the box holds still meanwhile, and the box goes with the answer", async (t) => {
  let answerIt;
  const g = await rulePage(t, [draftedOf(BOTH)], { post: () => new Promise((resolve) => { answerIt = resolve; }) });
  const before = g.boards();
  await g.act("settle-rule");
  for (const action of ["settle-rule", "settle-only", "settle-edit"]) await g.act(action);
  g.tick("rule-1");
  assert.deepEqual(g.posts.map((p) => p.body), [{ choice: "rule", voids: [] }]);
  assert.equal(g.calls.find((c) => c.o?.method === "POST").o.headers["X-Workbench-Token"], "tok");
  const box = boxOf(g.html());
  assert.equal(box.match(/<(?:button|input)[^>]* disabled>/g).length, 5);
  assert.doesNotMatch(box, / checked/);
  // The board read after it may still have the proposal: it is not asked again.
  answerIt(settledReply("rule")); await settle();
  assert.equal(g.boards(), before + 1);
  assert.equal(boxOf(g.html()), null);
  assert.equal(g.toasts.at(-1), "规矩记下了。");
  await g.act("settle-rule");
  assert.equal(g.posts.length, 1);
});

test("只管这一只 sends neither ticks nor words; the page says what came back, not what was pressed", async (t) => {
  for (const [choice, reply, said] of [
    ["settle-only", settledReply("only"), "只管这一只，没有写成规矩。"],
    ["settle-only", settledReply("only", { settled: { choice: "only", ruleId: null, voided: ["rule-1"] } }), "只管这一只，没有写成规矩。旧的规矩作废了 1 条。"],
    ["settle-only", settledReply("rule", { duplicate: true }), `规矩记下了：“${RULE}”`],
    ["settle-rule", settledReply("rule", { settled: { choice: "rule", ruleId: "rule-9", voided: ["rule-1", "rule-2"] } }), "规矩记下了。旧的规矩作废了 2 条。"],
    ["settle-rule", settledReply("edited", { duplicate: true, rule: { id: "rule-9", text: "别的话。" } }), "规矩记下了：“别的话。”"],
    ["settle-rule", settledReply("only", { duplicate: true }), "只管这一只，没有写成规矩。"],
    ["settle-rule", settledReply("rule", { duplicate: true, rule: null }), "规矩记下了。"],
  ]) {
    const g = await rulePage(t, [draftedOf(BOTH)], { post: () => reply });
    g.tick("rule-1");
    await g.act(choice);
    assert.deepEqual(g.posts[0].body, choice === "settle-only" ? { choice: "only" } : { choice: "rule", voids: ["rule-1"] });
    assert.equal(g.toasts.at(-1), said);
  }
});

test("改几个字再记 opens on the draft's words; they and the ticks come through a refresh, 算了 leaves the ticks", async (t) => {
  const g = await rulePage(t, [draftedOf(BOTH)], { post: () => settledReply("edited", { rule: { id: "rule-9", text: "只靠持股的，跟风。" } }) });
  g.tick("rule-2");
  await g.act("settle-edit");
  let box = boxOf(g.html());
  assert.match(box, /^<div class="ans-rule"><label class="ans-rule-words">改好了再记<textarea id="settle-words-quantum-[^"]+" rows="2" data-settle="words" data-theme-id="quantum" data-id="[^"]+">主营与题材无关、只靠间接持股沾上题材的，判为跟风。<\/textarea><\/label>/);
  assert.match(box, /data-market-page="settle-edited"[^>]*>记下<\/button><button type="button" class="ans-text" data-market-page="settle-close"[^>]*>算了<\/button>/);
  assert.doesNotMatch(box, /我理解成|对，记下|只管这一只/);
  // What a tick will void is still in sight.
  assert.equal(box.match(/ checked/g).length, 1);
  const button = { disabled: false };
  g.type(words(), " 　", "input", { button });
  assert.equal(button.disabled, true);
  await g.act("settle-edited");
  assert.equal(g.posts.length, 0);
  g.type(words(), " 只靠持股的，跟风。", "input", { button });
  assert.equal(button.disabled, false);
  await g.page.refresh(); await settle();
  assert.match(g.html(), /> 只靠持股的，跟风。<\/textarea>/);
  // Open already: the words stay.
  await g.act("settle-edit");
  assert.match(g.html(), /> 只靠持股的，跟风。<\/textarea>/);
  await g.act("settle-close");
  box = boxOf(g.html());
  assert.match(box, /我理解成这样一条规矩：/);
  assert.equal(box.match(/ checked/g).length, 1);
  await g.act("settle-edit");
  assert.match(g.html(), new RegExp(`>${RULE}</textarea>`));
  g.type(words(), " 只靠持股的，跟风。");
  await g.act("settle-edited");
  assert.deepEqual(g.posts[0].body, { choice: "edited", text: "只靠持股的，跟风。", voids: ["rule-2"] });
  assert.equal(g.toasts.at(-1), "规矩记下了。");
});

test("a poll while an input method composes in the rule waits for its end", async (t) => {
  let draws = 0;
  const hold = heldBy(() => draws++);
  const g = await rulePage(t, [draftedOf()], { options: hold.options });
  hold.attach();
  await g.act("settle-edit");
  g.type(words(), RULE, "compositionstart");
  g.type(words(), `${RULE}zhi`, "input", { isComposing: true });
  const before = draws;
  await g.page.refresh(); await settle();
  assert.equal(draws, before);
  assert.doesNotMatch(g.html(), /zhi/);
  g.type(words(), `${RULE}只`, "compositionend");
  assert.equal(draws, before + 1);
  assert.ok(g.html().includes(`${RULE}只</textarea>`));
});

test("a settling that did not make it says so on the box, with the words and the ticks kept", async (t) => {
  let reply = () => { throw new Error("offline"); };
  const g = await rulePage(t, [draftedOf(BOTH)], { post: () => reply() });
  g.tick("rule-1");
  await g.act("settle-edit");
  g.type(words(), "只靠持股的，跟风。");
  const before = g.boards();
  await g.act("settle-edited");
  assert.equal(g.boards(), before + 1);
  assert.match(boxOf(g.html()), /<p class="ans-form-note">没保存上，稍后再试。<\/p>/);
  assert.ok(g.html().includes(">只靠持股的，跟风。</textarea>"));
  assert.equal(boxOf(g.html()).match(/ checked/g).length, 1);
  assert.doesNotMatch(boxOf(g.html()), / disabled/);
  reply = () => httpError(503, { error: { code: "RULE_NOT_ACCEPTED", message: "这条规矩现在记不进记忆栏，这次什么都没改，过一会儿再点一次。" } });
  await g.act("settle-edited");
  assert.match(g.html(), /<p class="ans-form-note">这条规矩现在记不进记忆栏，这次什么都没改，过一会儿再点一次。<\/p>/);
  // The same again, and this time it is done: nothing of the draft is left.
  reply = () => settledReply("edited");
  await g.act("settle-edited");
  assert.deepEqual(g.posts.map((p) => p.body), Array(3).fill({ choice: "edited", text: "只靠持股的，跟风。", voids: ["rule-1"] }));
  assert.equal(boxOf(g.html()), null);
});

test("refused because it was settled or taken back elsewhere: the box goes, so the word is a toast", async (t) => {
  let g, next;
  const post = () => { g.answer.taught = next; return httpError(400, { error: { message: "这条例子已经撤了，刷新页面后再试。" } }); };
  g = await rulePage(t, [draftedOf()], { post });
  next = [];
  await g.act("settle-rule");
  assert.equal(boxOf(g.html()), null);
  assert.equal(g.toasts.at(-1), "这条例子已经撤了，刷新页面后再试。");
  // A try given up on that was written after all.
  g = await rulePage(t, [draftedOf()], { post });
  next = [draftedOf({ proposal: null, closed: { choice: "rule", sameDay: null } })];
  await g.act("settle-rule");
  assert.equal(g.toasts.at(-1), "这条已经定过了。");
});

test("several drafts on one card keep apart, and each goes with its own example or proposal", async (t) => {
  const other = draftedOf({ id: uuid(8), symbol: "sz002268", name: "电科网安", proposal: { text: "另一条规矩。", against: [OLD] }, changed: [{ name: "千里科技", from: "前龙头", to: "龙头" }] });
  const first = draftedOf({ ...BOTH, changed: other.changed });
  const answers = new Map();
  const g = await rulePage(t, [first, other], { post: (url) => new Promise((resolve) => answers.set(url.split("/")[4], resolve)) });
  const boxes = () => [...g.html().matchAll(/<div class="ans-rule">[^]*?<\/div><\/div>/g)].map((m) => m[0]);
  const mine = (id) => boxes().find((box) => box.includes(`data-id="${id}"`));
  // One re-judge changed the others once.
  assert.equal(g.html().match(/另外变了/g).length, 1);
  g.tick("rule-1");
  await g.act("settle-edit", uuid(8));
  g.type(words(uuid(8)), "另一条，改过。");
  assert.match(mine(uuid(9)), / checked/);
  assert.doesNotMatch(mine(uuid(8)), / checked/);
  assert.doesNotMatch(mine(uuid(9)), /textarea/);
  // Both out at once; the one refused does not touch the other.
  await g.act("settle-rule", uuid(9));
  await g.act("settle-edited", uuid(8));
  assert.deepEqual(g.posts.map((p) => p.body), [{ choice: "rule", voids: ["rule-1"] }, { choice: "edited", text: "另一条，改过。", voids: [] }]);
  answers.get(uuid(8))(httpError(503, { error: { message: "记不进。" } })); await settle();
  assert.match(mine(uuid(8)), /记不进。/);
  assert.match(mine(uuid(9)), / disabled/);
  answers.get(uuid(9))(settledReply("rule")); await settle();
  assert.equal(boxes().length, 1);
  assert.match(mine(uuid(8)), />另一条，改过。<\/textarea>/);
  // Another proposal under the same example starts afresh.
  await g.show([{ ...other, proposal: { text: "第三条规矩。", against: [OLD] } }]);
  assert.match(boxes()[0], /<p class="ans-rule-text">第三条规矩。<\/p>/);
  await g.show([other]);
  assert.doesNotMatch(boxes()[0], /改过|记不进/);
});

test("an old rule no longer listed is not voided by a tick left on it; a list missing for one read keeps the draft", async (t) => {
  const g = await rulePage(t, [draftedOf(BOTH)]);
  g.tick("rule-1"); g.tick("rule-2");
  await g.show([]);
  assert.equal(boxOf(g.html()), null);
  await g.show([draftedOf({ proposal: { text: RULE, against: [OLD2] } })]);
  assert.equal(boxOf(g.html()).match(/ checked/g).length, 1);
  await g.act("settle-rule");
  assert.deepEqual(g.posts[0].body.voids, ["rule-2"]);
});

test("撤 says the rule written from the example stays, only when it is known to; its draft goes", async (t) => {
  for (const [ruleKept, said] of [[true, "例子撤了，名单没动。由它写成的规矩还在。"], [false, "例子撤了，名单没动。"], [null, "例子撤了，名单没动。"]]) {
    const g = await rulePage(t, [draftedOf(BOTH)], { post: () => ({ voided: true, ruleKept }) });
    g.tick("rule-1");
    await g.act("teach-void");
    assert.equal(g.toasts.at(-1), said);
    await g.page.refresh(); await settle();
    assert.doesNotMatch(boxOf(g.html()), / checked/);
  }
});

test("a re-judge going on is read every 15 seconds, then the pace is as before; a failing board does not keep it up", async (t) => {
  const waits = [];
  const real = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  globalThis.setTimeout = (fn, ms, ...rest) => { waits.push(ms); return real(fn, ms, ...rest); };
  const pace = () => waits.filter((ms) => ms === 15000 || ms === 60000).at(-1);
  const waiting = (state) => taughtOf({ judging: state && { state, reason: null }, proposal: null, closed: null, changed: [] });
  const g = await rulePage(t, [waiting(null)]);
  assert.equal(pace(), 60000);
  for (const [item, expected] of [[waiting("queued"), 15000], [waiting("running"), 15000], [waiting("plan"), 60000], [waiting("left"), 60000], [waiting("running"), 15000], [draftedOf(), 60000], [waiting("queued"), 15000]]) {
    await g.show([item]);
    assert.equal(pace(), expected, JSON.stringify(item.judging));
  }
  const fetching = globalThis.fetch;
  globalThis.fetch = (url, o) => (url === "/api/market/board" ? Promise.reject(new Error("offline")) : fetching(url, o));
  await g.page.refresh(); await settle();
  assert.equal(pace(), 60000);
  globalThis.fetch = fetching;
});

test("改几个字再记 puts the caret in the box, 算了 puts the focus back on it", async (t) => {
  const g = await rulePage(t, [draftedOf()]);
  const log = [];
  // What the page as last drawn has under an id.
  globalThis.document.getElementById = (id) => (g.html().includes(`id="${id}"`)
    ? { value: RULE, focus: () => log.push(id), setSelectionRange: (from, to) => log.push([from, to]) } : null);
  const press = (action) => g.click(action, { themeId: "quantum", id: uuid(9) });
  press("settle-edit");
  assert.deepEqual(log, [`settle-words-quantum-${uuid(9)}`, [RULE.length, RULE.length]]);
  press("settle-close");
  assert.equal(log.at(-1), `settle-edit-quantum-${uuid(9)}`);
});

test("one example on two themes of a line: one draft, one post, and ids of its own on each card", async (t) => {
  const answer = answerOf({ taught: [draftedOf(BOTH)] });
  const posts = [];
  const g = await pageWith(t, { themes: [withAnswer(answer), withAnswer(answer, { id: "chips", name: "芯片" })],
    post: (url, o) => { posts.push(JSON.parse(o.body)); return settledReply("edited"); } });
  const boxes = () => [...g.page.render().matchAll(/<div class="ans-rule">[^]*?<\/div><\/div>/g)].map((m) => m[0]);
  g.type(tickOf("rule-1"), "on", "input", { checked: true });
  g.click("settle-edit", { themeId: "chips", id: uuid(9) });
  g.type(words(), "改过的。");
  assert.equal(boxes().length, 2);
  for (const box of boxes()) {
    assert.match(box, />改过的。<\/textarea>/);
    assert.equal(box.match(/ checked/g).length, 1);
  }
  const ids = boxes().flatMap((box) => [...box.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  assert.equal(new Set(ids).size, ids.length);
  g.click("settle-edited", { themeId: "chips", id: uuid(9) });
  g.click("settle-edited", { themeId: "quantum", id: uuid(9) });
  await settle();
  assert.deepEqual(posts, [{ choice: "edited", text: "改过的。", voids: ["rule-1"] }]);
  assert.deepEqual(boxes(), []);
});

test("settled while the board cannot be read: the box does not come back, now or with the old board", async (t) => {
  const g = await rulePage(t, [draftedOf(BOTH)]);
  const fetching = globalThis.fetch;
  globalThis.fetch = (url, o) => (url === "/api/market/board" ? Promise.reject(new Error("offline")) : fetching(url, o));
  await g.act("settle-rule");
  assert.match(g.html(), /行情暂时拿不到，下面是上一次的数据。/);
  assert.equal(boxOf(g.html()), null);
  assert.deepEqual(g.toasts, ["规矩记下了。"]);
  globalThis.fetch = fetching;
  await g.page.refresh(); await settle();
  assert.equal(boxOf(g.html()), null);
  await g.act("settle-rule");
  assert.equal(g.posts.length, 1);
});

test("outside the session a daily K that failed is asked for once a minute, however often the timer reads the board; by hand, at once", async (t) => {
  let at = Date.parse("2026-12-14T12:00:00.000Z"), down = true;
  t.mock.method(Date, "now", () => at);
  const board = rolesBoard();
  const answer = answerOf({ taught: [taughtOf({ judging: { state: "running", reason: null } })] });
  board.themes = [withAnswer(answer)];
  const f = fixture(t, (url, o) => {
    if (url.startsWith("/api/market/history?") && down) return httpError(503, {});
    return routes({ board })(url, o);
  });
  const asked = () => f.calls.filter((c) => c.url.startsWith("/api/market/history?")).length;
  const clock = fakeClock(t);
  const read = async (ms) => { at += ms; clock.tick(ms); await settle(); };
  f.page.setActive(true); await settle();
  assert.equal(asked(), 1);
  for (let i = 0; i < 3; i += 1) await read(15_000);
  assert.equal(asked(), 1);
  assert.match(f.page.render(), /日 K 暂时拿不到/, "still said");
  await read(15_000);
  assert.equal(asked(), 2);
  // Nor does the read that brings the judged answer ask sooner.
  answer.taught = [draftedOf()];
  const boards = f.calls.filter((c) => c.url === "/api/market/board").length;
  await read(15_000);
  assert.equal(f.calls.filter((c) => c.url === "/api/market/board").length, boards + 1);
  assert.equal(asked(), 2);
  f.click("select", { themeId: "quantum", symbol: "sz002268" }); await settle();
  assert.equal(asked(), 3);
  at += 1000;
  f.click("refresh"); await settle();
  assert.equal(asked(), 4);
  // In the session it is as before.
  board.session = { ...board.session, isOpen: true };
  await f.page.refresh(); await settle();
  assert.equal(asked(), 5);
  await read(15_000);
  assert.equal(asked(), 6);
  down = false;
  await read(15_000);
  assert.doesNotMatch(f.page.render(), /日 K 暂时拿不到/);
});

test("a button of the rule box that cannot be pressed looks as in the form beside it", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../workbench.css", import.meta.url), "utf8");
  assert.match(css, /\.ans-form > \.ans-adopt:disabled,\s*\.ans-rule-acts > \.ans-adopt:disabled \{/);
});

test("what a drafted rule, its old rules and a refusal carry is text", async (t) => {
  const evil = '<b>"x"</b>';
  const item = draftedOf({ id: evil, why: evil, proposal: { text: evil, against: [{ id: evil, text: evil, day: evil, settles: true }] }, changed: [{ name: evil, from: evil, to: evil }] });
  const g = await rulePage(t, [item, draftedOf({ id: uuid(8), symbol: "sz002268", proposal: null, closed: { choice: "same", sameDay: `2026-${evil}` } }), taughtOf({ id: uuid(7), symbol: "sz000999", judging: { state: "left", reason: evil } })],
    { post: () => httpError(400, { error: { message: evil } }) });
  await g.act("settle-rule", evil);
  assert.match(g.html(), /<p class="ans-rule-text">&lt;b&gt;&quot;x&quot;&lt;\/b&gt;<\/p>/);
  assert.match(g.html(), /<p class="ans-form-note">&lt;b&gt;/);
  await g.act("settle-edit", evil);
  assert.match(g.html(), />&lt;b&gt;&quot;x&quot;&lt;\/b&gt;<\/textarea>/);
  assert.doesNotMatch(g.html(), /<b>"/);
});

test("the line ends with the new words after the close, for the day it shows", async (t) => {
  const shown = async (extra) => {
    const f = fixture(t, routes({ board: BOARD, review: { ...REVIEW, ...extra } }));
    f.page.setActive(true); await settle();
    return /<summary>([^<]*)<\/summary>/.exec(f.page.render())?.[1];
  };
  assert.equal(await shown({ newWords: { date: "2026-12-07", line: "盘后新词：JEPA（3 家，等 20:30 模型认）" } }),
    "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ；盘后新词：JEPA（3 家，等 20:30 模型认）");
  assert.equal(await shown({ newWords: { date: "2026-12-06", line: "盘后新词：JEPA" } }), "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ");
  assert.equal(await shown({ newWords: null }), "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ");
  assert.equal(await shown({ model: { enabled: true, rounds: { "2026-12-07": rounds("2026-12-07") } }, newWords: { date: "2026-12-07", line: "盘后新词：JEPA → 新线 世界模型" } }),
    "12-07 收盘复盘：加了 1 个题材：IT服务Ⅱ；模型今天 3 轮没成：步数用完了、超时了；盘后新词：JEPA → 新线 世界模型");
});

test("during the session the line ends with Tonghuashun's new words, only a hint", async (t) => {
  const look = (extra) => ({ v: 1, live: true, date: "2026-12-08", at: "2026-12-08T02:00:00.000Z", headline: "没有新主线", text: "2026-12-08 盘中", ...extra });
  const shown = async (live) => {
    const f = fixture(t, routes({ board: BOARD, review: { ...REVIEW, live } }));
    f.page.setActive(true); await settle();
    return /<summary>([^<]*)<\/summary>/.exec(f.page.render())?.[1];
  };
  assert.equal(await shown(look({ newWords: [{ word: "JEPA", count: 2 }] })), "12-08 盘中 10:00：没有新主线；同花顺口径的新词：JEPA（2 家，只是提示，收盘后再认）");
  assert.equal(await shown(look({ newWords: [{ word: "JEPA", count: 2 }, { word: "香精", count: 3 }] })), "12-08 盘中 10:00：没有新主线；同花顺口径的新词：JEPA（2 家）、香精（3 家），只是提示，收盘后再认");
  assert.equal(await shown(look({ closed: true, newWords: [{ word: "JEPA", count: 2 }] })), "12-08 收盘 10:00：没有新主线");
  assert.equal(await shown(look({ newWords: [] })), "12-08 盘中 10:00：没有新主线");
});

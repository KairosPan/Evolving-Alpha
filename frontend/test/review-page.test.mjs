import test from "node:test";
import assert from "node:assert/strict";
import { createReviewPage, reviewPageHtml } from "../review-page.js";

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
const at = (clock, day = "2026-12-07") => new Date(`${day}T${clock}:00+08:00`).toISOString();
const SNAPSHOT = {
  date: "2026-12-07", phase: "mid", servedAt: at("14:30"),
  limitUp: { count: 51, maxHeight: 3, ladder: [], top: [] }, limitDown: { count: 6 }, broken: { count: 6, rate: 0.17 }, yesterday: null,
  indices: [], turnover: null, history: [], notes: [],
  reading: { stage: "修复", effect: "赚钱", because: "赚钱效应，高标回落。", signals: [], notes: [], missing: [] },
};
const item = (keyTime, clock, stage, mode, changed = false) => ({ id: keyTime, keyTime, trigger: "key", kind: "board", at: at(clock), doneAt: at(clock), attempts: 1, complete: true, missing: [], stage, because: `${stage}的理由。`, mode, changed });
const DAY = {
  date: "2026-12-07", isToday: false, market: { mode: "REPAIR", stage: "修复", because: "赚钱效应，高标回落。", since: at("15:05"), date: "2026-12-07", keyTime: "15:00", carried: false },
  opening: { mode: "RETREAT", stage: "退潮", date: "2026-12-04", keyTime: "15:00", at: at("15:05", "2026-12-04") },
  items: [item("10:00", "10:00", "退潮", "RETREAT"), item("14:30", "14:30", "修复", "REPAIR", true), item("15:00", "15:05", "修复", "REPAIR")],
  board: { id: "b", kind: "board", date: "2026-12-07", at: at("15:05"), snapshot: { ...SNAPSHOT, phase: "post", servedAt: at("15:05") } },
  auction: null, previous: null, refresh: { can: false, why: null, running: false, lastAt: null }, damaged: 0,
};
const REVIEW = { date: "2026-12-07", review: { date: "2026-12-07", headline: "主线：通用设备", text: "涨停 108 家，最高 4 连板。" }, live: null };
const stock = (symbol, name, streak = 1) => ({ symbol, name, streak });
// A closing review as the service stores it (daily-review-service.mjs), cut down.
const FULL = {
  v: 1, date: "2026-12-07", reviewedAt: "2026-12-07T12:30:05.000Z", total: 108, received: 108, truncated: false, topStreak: 4,
  headline: "加了 1 个题材：通用设备；房地产开、半导体 没放下",
  lines: [
    { industry: "通用设备", limitUpCount: 11, leader: stock("sz001306", "夏厦精密", 2), members: [stock("sz001306", "夏厦精密", 2), stock("sz002843", "泰嘉股份"), stock("sz002131", "利欧股份")], outcome: "added", themeId: "auto-20261207-01", themeName: "通用设备" },
    { industry: "汽车零部", limitUpCount: 8, leader: stock("sh603040", "新坐标", 2), members: [stock("sh603040", "新坐标", 2), stock("sz000678", "襄阳轴承")], outcome: "listed", themeId: "yang", themeName: "羊字辈", shared: ["襄阳轴承"] },
    { industry: "房地产开", limitUpCount: 7, leader: stock("sz000668", "荣丰控股"), members: [stock("sz000668", "荣丰控股")], outcome: "refused", reason: "所有题材合起来最多 64 只股票和板块指数（几个题材共用的只算一次），这样保存会有 68 个。" },
    { industry: "半导体", limitUpCount: 6, leader: stock("sh603316", "诚邦股份"), members: [stock("sh603316", "诚邦股份")], outcome: "held" },
  ],
  strongest: [],
  themes: [
    { id: "yang", name: "羊字辈", size: 10, limitUps: [stock("sz002696", "百洋股份"), stock("sz000678", "襄阳轴承")] },
    { id: "robotics", name: "机器人", size: 8, limitUps: [] },
  ],
  ladder: [stock("sz002268", "电科网安", 4), stock("sz002855", "捷荣技术", 3), stock("sh603038", "华立股份", 3), stock("sz001306", "夏厦精密", 2)],
  text: "2026-12-07 收盘复盘\n\n原文第一行。",
};
const REVIEW_FULL = { date: "2026-12-07", review: FULL, live: null };
const page = (over = {}) => reviewPageHtml({ days: ["2026-12-08", "2026-12-07"], today: "2026-12-08", selected: "2026-12-07", day: DAY, review: REVIEW_FULL, ...over });
const part = (html, re) => re.exec(html)?.[0] ?? "";
const TODAY = { ...DAY, date: "2026-12-08", isToday: true, items: [], board: null, market: null, opening: null };

test("a day's review reads top to bottom: the summary, the lines beside the ladder and the list, the cycle, then what is folded", () => {
  const html = page();
  assert.deepEqual([...html.matchAll(/data-review="day" data-day="([^"]+)" aria-pressed="(true|false)">([^<]+)</g)].map((m) => [m[1], m[2], m[3]]),
    [["2026-12-08", "false", "今天 12-08"], ["2026-12-07", "true", "12-07"]]);
  const order = ["12-07 复盘", "题材线", "连板梯队", "名单里的题材", "周期理解", "盘面细节", "竞价和看盘记录（3 次）", "复盘原文"].map((word) => html.indexOf(word));
  assert.ok(order.every((index) => index >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
  const hero = text(part(html, /<section class="rv-hero">[\s\S]*?<\/section>/));
  assert.match(hero, /^12-07 复盘 收盘 修复 收盘复盘 20:30 定稿/);
  assert.match(hero, /涨停 51 家 跌停 6 家 炸板率 17% 最高 3 板 12-07 收盘的数/);
  assert.match(hero, /加了 1 个题材：通用设备；房地产开、半导体 没放下/);
  assert.match(hero, /模式：开盘沿用 12-04 收盘 退潮 → 10:00 退潮 → 14:30 修复 → 15:00 收盘 修复/);
  assert.match(html, /<div class="wb-two rv-two"><section class="rv-lines">/);
  assert.match(html, /<div class="rv-rest"><section class="cyc">[\s\S]*<\/details><\/div>$/, "the cycle and the folds sit in one column under the two");
  for (const [key, summary] of [["figures", "盘面细节"], ["looks", "竞价和看盘记录（3 次）"], ["text", "复盘原文"]])
    assert.match(html, new RegExp(`<details class="rv-fold" data-fold="${key}"><summary>${summary}</summary>`), "closed until opened");
  const figures = part(html, /<details class="rv-fold" data-fold="figures"><summary>盘面细节<\/summary>[\s\S]*?<\/details>/);
  assert.match(text(figures), /观察到的市场 12-07 收盘/);
  assert.doesNotMatch(figures, /wb-tiles/, "the summary has the four figures");
  assert.match(text(part(html, /<details class="rv-fold" data-fold="looks"><summary>竞价和看盘记录[\s\S]*?<\/details>/)), /12-07 看了 3 次/);
  assert.match(text(part(html, /<details class="rv-fold" data-fold="text"><summary>复盘原文<\/summary>[\s\S]*?<\/details>/)), /原文第一行。/);
  assert.match(html, /<details class="cyc-why" data-fold="why"><summary>看依据<\/summary>/);
  assert.doesNotMatch(html, /data-plan=/, "nothing here is the mode tab's");
});

test("each line is a block: its tag, its leader once, the rest as names, and why it was left out", () => {
  const lines = [...page().matchAll(/<article class="rv-line">([\s\S]*?)<\/article>/g)].map((m) => m[1]);
  assert.equal(lines.length, 4);
  assert.equal(text(lines[0]), "通用设备 涨停 11 家 已加进名单 领涨 夏厦精密 2 板 泰嘉股份 利欧股份");
  assert.match(lines[0], /class="rv-tag is-added"/);
  assert.equal(text(lines[1]), "汽车零部 涨停 8 家 已在名单：羊字辈 领涨 新坐标 2 板 襄阳轴承 题材里已有 襄阳轴承。");
  assert.match(lines[1], /class="rv-tag is-listed"/);
  assert.equal(text(lines[2]), "房地产开 涨停 7 家 没放下 领涨 荣丰控股 首板 所有题材合起来最多 64 只股票和板块指数（几个题材共用的只算一次），这样保存会有 68 个。");
  assert.match(lines[2], /class="rv-tag is-left"/);
  assert.equal(text(lines[3]), "半导体 涨停 6 家 没放下 领涨 诚邦股份 首板 前面已经放不下，这个没有再试。");
});

test("a staged line says its stage where the count was, and its dragon on the line's own boards", () => {
  const staged = (over) => ({ ...FULL.lines[0], ...over });
  const lines = [
    staged({ name: "机器人", industry: "机器人", outcome: "listed", themeName: "物理AI·机器人", leader: stock("sh600376", "首开股份", 4),
      members: [stock("sh600376", "首开股份", 4), stock("sz002803", "鸣志电器", 2)],
      stage: { tier: "主线", rising: false, leader: { symbol: "sh600376", name: "首开股份", boards: 4 }, label: "主线 · 涨停 13 家" } }),
    staged({ name: "海南自贸港", industry: "海南自贸港", outcome: "none", themeId: null, leader: stock("sz000572", "海马汽车"), members: [stock("sz000572", "海马汽车")],
      stage: { tier: "启动", leader: { symbol: "sz000572", name: "海马汽车", boards: 1 }, label: "启动 · 涨停 8 家" } }),
    staged({ name: "JEPA", industry: "JEPA", outcome: "listed", themeName: "JEPA", leader: null, members: [],
      stage: { tier: null, waveEnd: "启动没接上", leader: null, label: "启动第 2 天，启动没接上 · 涨停 0 家，晋级 0 只" } }),
    staged({ name: "量子科技", industry: "量子科技", outcome: "listed", themeName: "量子科技", leader: stock("sz002268", "电科网安", 6), members: [stock("sz002268", "电科网安", 6)],
      stage: { tier: null, fell: { tier: "主线" }, leader: { symbol: "sz002268", name: "电科网安", boards: 6 },
        label: "昨天是主线，今天不够了 · 昨天的龙头 电科网安 今天涨停，6 板，这条线今天涨停 1 家" } }),
  ];
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, lines } } });
  const blocks = [...html.matchAll(/<article class="rv-line">([\s\S]*?)<\/article>/g)].map((m) => text(m[1]));
  assert.deepEqual(blocks, [
    "机器人 主线 · 涨停 13 家 已在名单：物理AI·机器人 龙头 首开股份 4 板 鸣志电器 2 板",
    "海南自贸港 启动 · 涨停 8 家 龙头 海马汽车 首板",
    "JEPA 启动第 2 天，启动没接上 · 涨停 0 家，晋级 0 只 已在名单：JEPA",
    "量子科技 昨天是主线，今天不够了 · 昨天的龙头 电科网安 今天涨停，6 板，这条线今天涨停 1 家 已在名单：量子科技 龙头 电科网安 6 板",
  ]);
  assert.match(html, /<section class="rv-lines"><h2>题材线<\/h2>/);
});

test("in the session a line waits for the next look, or for the review once closed; a full day says so", () => {
  const lines = [{ ...FULL.lines[0], outcome: "waiting" }, { ...FULL.lines[1], outcome: "capped" }];
  const live = (closed) => ({ date: "2026-12-08", review: null, live: { ...FULL, date: "2026-12-08", lines, live: true, at: at("10:31", "2026-12-08"), closed } });
  const open = text(page({ selected: "2026-12-08", day: TODAY, review: live(false) }));
  assert.match(open, /通用设备 涨停 11 家 等下一次检查/);
  assert.match(open, /汽车零部 涨停 8 家 今天加满了/);
  assert.match(text(page({ selected: "2026-12-08", day: TODAY, review: live(true) })), /通用设备 涨停 11 家 等收盘复盘时加/);
});

test("the ladder goes by height, and the list's themes say which of theirs boarded", () => {
  const html = page();
  assert.equal(text(part(html, /<section class="rv-ladder">[\s\S]*?<\/section>/)), "连板梯队 4 板 电科网安 3 板 捷荣技术 华立股份 2 板 夏厦精密");
  const themes = part(html, /<section class="rv-themes">[\s\S]*?<\/section>/);
  assert.match(text(themes), /^名单里的题材 羊字辈 10 只里涨停 2 只 百洋股份 襄阳轴承 机器人 8 只里没有涨停$/);
  assert.match(themes, /<div class="rv-theme is-quiet"><b>机器人<\/b>/);
  const flat = page({ review: { ...REVIEW_FULL, review: { ...FULL, ladder: [] } } });
  assert.equal(text(part(flat, /<section class="rv-ladder">[\s\S]*?<\/section>/)), "连板梯队 没有连板");
});

test("a day without a staged line says so and names the industries with the most limit-ups", () => {
  const quiet = { ...FULL, headline: "没有新主线", lines: [],
    strongest: [{ industry: "IT服务Ⅱ", limitUpCount: 3, leader: stock("sz000555", "神州信息", 2) }, { industry: "计算机设", limitUpCount: 3, leader: stock("sz002268", "电科网安", 1) }] };
  const lines = text(part(page({ review: { ...REVIEW_FULL, review: quiet } }), /<section class="rv-lines">[\s\S]*?<\/section>/));
  assert.equal(lines, "题材线 没有主线，也没有在确认、启动的线。 涨停最多的：IT服务Ⅱ 3 家（领涨 神州信息 2 板）、计算机设 3 家（领涨 电科网安 首板）");
});

test("a record without the structure falls back to its text, shown open", () => {
  const html = page({ review: REVIEW });
  assert.match(text(part(html, /<section class="rv-hero">[\s\S]*?<\/section>/)), /主线：通用设备/);
  assert.doesNotMatch(html, /rv-line|rv-ladder|rv-themes|<summary>复盘原文/);
  assert.match(html, /<p class="day-review-text">涨停 108 家，最高 4 连板。<\/p>/);
});

test("the summary's figures come from the review when the day has no look", () => {
  const hero = text(part(page({ day: { ...DAY, board: null, items: [], opening: null } }), /<section class="rv-hero">[\s\S]*?<\/section>/));
  assert.match(hero, /涨停 108 家 最高 4 板 复盘时的数/);
  assert.doesNotMatch(hero, /跌停|炸板/);
  assert.doesNotMatch(hero, /收盘 修复/, "no look, no mode");
});

test("names from the source are escaped", () => {
  const evil = { ...FULL, headline: "<script>x</script>",
    lines: [{ ...FULL.lines[0], industry: "<img src=x>", leader: stock("sz001306", "<b>龙</b>", 2), members: [stock("sz001306", "<b>龙</b>", 2), stock("sz002843", "<i>跟</i>")] }],
    themes: [{ id: "x", name: "<u>题</u>", size: 2, limitUps: [stock("sz002696", "<s>股</s>")] }], ladder: [stock("sz002268", "<q>高</q>", 4)] };
  const html = page({ review: { ...REVIEW_FULL, review: evil } });
  for (const raw of ["<img src=x>", "<b>龙</b>", "<i>跟</i>", "<u>题</u>", "<s>股</s>", "<q>高</q>", "<script>"]) assert.ok(!html.includes(raw), raw);
  assert.match(html, /&lt;img src=x&gt;/);
});

test("today in the session: the live look stands in for the review, and a day without looks says so", () => {
  const live = { date: "2026-12-08", review: null, live: { date: "2026-12-08", at: at("13:12", "2026-12-08"), headline: "盘中主线：半导体", text: "…" } };
  const words = text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", selected: "2026-12-08", day: TODAY, review: live }));
  assert.match(words, /今天 12-08 复盘/);
  assert.match(words, /盘中 13:12 盘中主线：半导体/);
  assert.match(words, /今天还没看过市场/);
  assert.match(text(reviewPageHtml({ days: [], day: { ...TODAY, isToday: false, date: "2026-12-05" }, review: { date: "2026-12-05", review: null, live: null } })), /这一天没有收盘复盘/);
  assert.match(text(reviewPageHtml({ days: [] })), /正在读取复盘/);
});

function fixture(t, handler) {
  const listeners = new Map(), calls = [], pending = new Map();
  let key = 0, renders = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, "document"), fetchOriginal = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) } });
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url) => {
    calls.push(url);
    const body = await handler(url);
    const status = body?.status ?? 200;
    return { ok: status < 400, status, json: async () => structuredClone(body?.body ?? body) };
  } });
  t.after(() => {
    original ? Object.defineProperty(globalThis, "document", original) : delete globalThis.document;
    fetchOriginal ? Object.defineProperty(globalThis, "fetch", fetchOriginal) : delete globalThis.fetch;
  });
  const timers = { setTimeout: (fn, ms) => { pending.set(++key, { fn, ms }); return key; }, clearTimeout: (id) => pending.delete(id) };
  const page = createReviewPage({ onChange: () => { renders += 1; }, timers });
  const click = async (dataset) => { for (const fn of listeners.get("click") ?? []) fn({ target: { closest: (selector) => (selector === "[data-review]" ? { dataset } : null) }, detail: 1 }); await settle(); };
  // A <details> opened or closed by the user; `inside`: it is one of this page's.
  const toggle = (fold, open, inside = true) => { for (const fn of listeners.get("toggle") ?? []) fn({ target: { open, dataset: { fold }, matches: (selector) => selector === "[data-fold]", closest: (selector) => (inside && selector === ".rv-rest" ? {} : null) } }); };
  return { page, calls, pending, click, toggle, renders: () => renders };
}

test("on screen it reads the days, then the shown day's looks and review; a click reads another day; off screen it stops", async (t) => {
  const f = fixture(t, (url) => (url === "/api/mode/days" ? { today: "2026-12-08", days: ["2026-12-08", "2026-12-07"] }
    : url.startsWith("/api/mode/looks/") ? { ...DAY, date: url.slice(-10), isToday: url.endsWith("2026-12-08") }
    : { date: url.slice(-10), review: null, live: null }));
  f.page.setActive(true);
  await settle();
  assert.deepEqual(f.calls, ["/api/mode/days", "/api/mode/looks/2026-12-08", "/api/review/2026-12-08", "/api/themes", "/api/lines/answers?date=2026-12-08"]);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000], "today is read again in 20 s");
  await f.click({ review: "day", day: "2026-12-07" });
  assert.deepEqual(f.calls.slice(5), ["/api/mode/looks/2026-12-07", "/api/review/2026-12-07", "/api/themes", "/api/lines/answers?date=2026-12-07"]);
  assert.match(text(f.page.render()), /12-07 复盘/);
  assert.equal(f.pending.size, 0, "a past day is read once");
  f.page.setActive(false);
  await f.click({ review: "day", day: "2026-12-08" });
  assert.equal(f.calls.length, 9, "nothing is read off screen");
});

test("on a day off the strip starts from the last trading day, and 今天 marks only today", () => {
  const html = reviewPageHtml({ days: ["2026-12-04"], today: "2026-12-05", day: { ...DAY, date: "2026-12-04" }, review: null });
  const strip = /<div class="wb-seg mode-days"[\s\S]*?<\/div>/.exec(html)[0];
  assert.match(strip, /data-day="2026-12-04" aria-pressed="true">12-04</);
  assert.doesNotMatch(strip, /今天/);
});

test("the close's wording: a live look after the close says 收盘, today's review waits for the evening, the auction comes before 10:00", () => {
  const today = { ...DAY, date: "2026-12-08", isToday: true, items: [], board: null, market: null, opening: null };
  const closed = { date: "2026-12-08", review: null, live: { date: "2026-12-08", at: at("15:14", "2026-12-08"), closed: true, headline: "收盘主线：通用设备", text: "…" } };
  assert.match(text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", day: today, review: closed })), /收盘 15:14 收盘主线：通用设备/);
  assert.match(text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", day: today, review: { date: "2026-12-08", review: null, live: null } })), /今天的收盘复盘要等晚上定稿。/);
  const auction = { kind: "auction", date: "2026-12-08", at: at("09:25", "2026-12-08"), auction: { indices: [], yesterday: null } };
  const early = text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", day: { ...today, auction }, review: null }));
  assert.match(early, /10:00 起到点看盘面。/);
  assert.doesNotMatch(early, /9:25 看竞价/);
  assert.match(text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", day: today, review: null, reviewFailed: true })), /收盘复盘这次没读到/);
});

test("a failed read is tried again in 15 s; a review that cannot be read is said as that", async (t) => {
  let down = true;
  const f = fixture(t, (url) => (down ? { status: 503, body: {} }
    : url === "/api/mode/days" ? { today: "2026-12-07", days: ["2026-12-07"] }
    : url.startsWith("/api/review/") ? { status: 500, body: {} }
    : { ...DAY, isToday: true }));
  f.page.setActive(true);
  await settle();
  assert.match(text(f.page.render()), /复盘这次没读到，稍后再试/);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [15000]);
  down = false;
  for (const { fn } of [...f.pending.values()]) fn();
  f.pending.clear();
  await settle();
  const words = text(f.page.render());
  assert.match(words, /今天 12-07 复盘/);
  assert.match(words, /收盘复盘这次没读到/);
});

test("on a day off the tab opens on the last trading day and does not call it 今天", async (t) => {
  const f = fixture(t, (url) => (url === "/api/mode/days" ? { today: "2026-12-05", days: ["2026-12-04"] }
    : url.startsWith("/api/mode/looks/") ? { ...DAY, date: "2026-12-04" } : { date: "2026-12-04", review: null, live: null }));
  f.page.setActive(true);
  await settle();
  assert.deepEqual(f.calls.slice(1), ["/api/mode/looks/2026-12-04", "/api/review/2026-12-04", "/api/themes", "/api/lines/answers?date=2026-12-04"]);
  const strip = /<div class="wb-seg mode-days"[\s\S]*?<\/div>/.exec(f.page.render())[0];
  assert.doesNotMatch(strip, /今天/);
});

test("the review's 周期理解 says the look's judgment (回踩), not the bare reading (修复)", () => {
  const board = { ...DAY.board, judged: { stage: "回踩", mode: "EXPANSION", because: "赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。" } };
  const words = text(reviewPageHtml({ days: ["2026-12-07"], today: "2026-12-08", selected: "2026-12-07", day: { ...DAY, board }, review: REVIEW }));
  assert.match(words, /像「 ?回踩 ?」/);
  assert.match(words, /书里：主升期/);
});

test("a fold drawn open is said open; the others stay closed", () => {
  const html = page({ open: ["figures", "why"] });
  assert.match(html, /<details class="rv-fold" data-fold="figures" open><summary>盘面细节<\/summary>/);
  assert.match(html, /<details class="cyc-why" data-fold="why" open><summary>看依据<\/summary>/);
  assert.match(html, /<details class="rv-fold" data-fold="looks"><summary>/);
  assert.match(html, /<details class="rv-fold" data-fold="text"><summary>/);
});

test("on screen a fold the user opens stays open through today's rereads, until they close it", async (t) => {
  const f = fixture(t, (url) => (url === "/api/mode/days" ? { today: "2026-12-07", days: ["2026-12-07"] }
    : url.startsWith("/api/mode/looks/") ? { ...DAY, isToday: true } : REVIEW_FULL));
  f.page.setActive(true);
  await settle();
  assert.match(f.page.render(), /data-fold="figures"><summary>/, "closed at first");
  f.toggle("figures", true);
  f.toggle("why", true);
  for (const { fn } of [...f.pending.values()]) fn(); // the 20 s reread
  f.pending.clear();
  await settle();
  const again = f.page.render();
  assert.match(again, /data-fold="figures" open>/);
  assert.match(again, /data-fold="why" open>/);
  f.toggle("figures", false);
  f.toggle("looks", true, false); // not this page's
  assert.match(f.page.render(), /data-fold="figures"><summary>/);
  assert.match(f.page.render(), /data-fold="looks"><summary>/);
});


test("a pool too long to read whole is said before the lines; what the lines are and are not stays in view", () => {
  const cut = page({ review: { ...REVIEW_FULL, review: { ...FULL, truncated: true, received: 100, total: 130 } } });
  const said = cut.indexOf("涨停的太多，这里只看了前 100 只。");
  assert.ok(said > 0 && said < cut.indexOf('<div class="wb-two rv-two">'), "said before the lines");
  assert.doesNotMatch(page(), /涨停的太多/, "not when the pool was read whole");
  const html = page();
  const caveat = part(html, /<p class="wb-cap rv-caveat">[\s\S]*?<\/p>/);
  assert.equal(text(caveat), "这段复盘只看了涨停池：分组是行情源给的行业，不是概念题材；消息面没有查，催化要另外核对。只描述行情，不是买卖建议。");
  const at = html.indexOf(caveat);
  assert.ok(at > html.indexOf('<div class="wb-two rv-two">') && at < html.indexOf('<div class="rv-rest">'), "right under the lines");
  assert.doesNotMatch(page({ review: REVIEW }), /rv-caveat/, "a text shown open says it itself");
});

// 复盘 can take a theme off the list: each one in 名单里的题材, and a main line's theme the review added.
const themesOf = (html) => part(html, /<section class="rv-themes">[\s\S]*?<\/section>/);
const linesOf = (html) => [...html.matchAll(/<article class="rv-line">([\s\S]*?)<\/article>/g)].map((m) => m[1]);

test("名单里的题材: a theme still on the list has 删, one gone says 已不在名单, an armed one asks once more", () => {
  const themes = themesOf(page({ themeIds: ["yang"] }));
  assert.match(themes, /<button type="button" class="wb-pill rv-del" data-review="delete-theme" data-theme-id="yang" aria-label="从名单删掉羊字辈">删<\/button>/);
  assert.match(text(themes), /^名单里的题材 羊字辈 10 只里涨停 2 只 删 百洋股份 襄阳轴承 机器人 8 只里没有涨停 已不在名单$/);
  assert.doesNotMatch(themes, /data-theme-id="robotics"/);
  const armed = themesOf(page({ themeIds: ["yang", "robotics"], armed: "yang" }));
  assert.match(armed, /data-theme-id="yang" aria-label="确定从名单删掉羊字辈？再点一次">确定删掉？再点一次<\/button>/);
  assert.match(armed, /data-theme-id="robotics" aria-label="从名单删掉机器人">删<\/button>/, "only the armed one asks");
  assert.match(themesOf(page({ themeIds: ["yang"], deleting: "yang" })), /data-theme-id="yang" aria-label="从名单删掉羊字辈" disabled>正在删…<\/button>/);
  assert.doesNotMatch(themesOf(page()), /<button|已不在名单/, "nothing to delete while the list is not known");
});

test("a main line the review added to the list can be deleted from there; the other lines cannot", () => {
  const on = linesOf(page({ themeIds: ["auto-20261207-01", "yang"] }));
  assert.match(on[0], /<span class="rv-tag is-added">已加进名单<\/span><button type="button" class="wb-pill rv-del" data-review="delete-theme" data-theme-id="auto-20261207-01" aria-label="从名单删掉通用设备">删<\/button><\/div>/);
  assert.ok(on.slice(1).every((line) => !/<button|已不在名单/.test(line)), "已在名单 and the lines left out have none");
  const gone = linesOf(page({ themeIds: ["yang"] }));
  assert.equal(text(gone[0]), "通用设备 涨停 11 家 已加进名单 已不在名单 领涨 夏厦精密 2 板 泰嘉股份 利欧股份");
});

test("a theme's id and name are escaped in its 删", () => {
  const review = { ...FULL, themes: [{ id: "a\"b", name: "<u>题</u>", size: 2, limitUps: [] }] };
  const themes = themesOf(page({ review: { ...REVIEW_FULL, review }, themeIds: ["a\"b"] }));
  assert.match(themes, /data-theme-id="a&quot;b" aria-label="从名单删掉&lt;u&gt;题&lt;\/u&gt;">删</);
});

// The page on screen with the list read and a delete answered by `answer` ({ status, body }, or a promise of one; a throw is no answer).
function deleteFixture(t, { ids = ["yang", "robotics"], answer = () => ({ status: 204 }) } = {}) {
  const listeners = new Map(), calls = [], toasts = [];
  let changed = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, "document"), fetchOriginal = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) } });
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url, options = {}) => {
    const method = options.method ?? "GET";
    calls.push([method, url, options.headers?.["X-Workbench-Token"] ?? null, options.body ?? null]);
    const reply = method === "DELETE" ? await answer(url)
      : { body: url === "/api/mode/days" ? { today: "2026-12-08", days: ["2026-12-08", "2026-12-07"] }
        : url === "/api/themes" ? { themes: ids.map((id) => ({ id, name: id })) }
        : url.startsWith("/api/mode/looks/") ? { ...DAY, date: url.slice(-10) } : { ...REVIEW_FULL, date: url.slice(-10) } };
    const status = reply?.status ?? 200;
    return { ok: status < 400, status, json: async () => { if (reply?.body === undefined) throw new SyntaxError("no body"); return structuredClone(reply.body); } };
  } });
  t.after(() => {
    original ? Object.defineProperty(globalThis, "document", original) : delete globalThis.document;
    fetchOriginal ? Object.defineProperty(globalThis, "fetch", fetchOriginal) : delete globalThis.fetch;
  });
  const timers = { setTimeout: () => 0, clearTimeout: () => {} };
  const page = createReviewPage({ onChange: () => {}, timers, getToken: () => "tok", toast: (words) => toasts.push(words), onThemesChanged: () => { changed += 1; } });
  // A click on an element with these data-review attributes (null: somewhere else); `detail` 2 is a double-click's second.
  const click = async (dataset, detail = 1) => {
    for (const fn of listeners.get("click") ?? []) fn({ target: { closest: (selector) => (selector === "[data-review]" && dataset ? { dataset } : null) }, detail });
    await settle();
  };
  const open = async () => {
    page.setActive(true);
    await settle();
    await click({ review: "day", day: "2026-12-07" });
  };
  return { page, calls, toasts, click, open, changed: () => changed };
}
const del = (themeId) => ({ review: "delete-theme", themeId });

test("删 asks once more, then sends DELETE with the token and no body; the theme then reads 已不在名单 and the market is told", async (t) => {
  const f = deleteFixture(t);
  await f.open();
  assert.match(themesOf(f.page.render()), /data-theme-id="yang"[^>]*>删</);
  await f.click(del("yang"));
  assert.match(themesOf(f.page.render()), /data-theme-id="yang"[^>]*>确定删掉？再点一次</);
  assert.ok(!f.calls.some(([method]) => method === "DELETE"), "the first click only asks");
  await f.click(del("yang"));
  assert.deepEqual(f.calls.filter(([method]) => method === "DELETE"), [["DELETE", "/api/themes/yang", "tok", null]]);
  assert.deepEqual(f.toasts, ["题材已删掉。"]);
  assert.equal(f.changed(), 1);
  const themes = themesOf(f.page.render());
  assert.match(text(themes), /羊字辈 10 只里涨停 2 只 已不在名单/);
  assert.doesNotMatch(themes, /data-theme-id="yang"/);
  assert.match(themes, /data-theme-id="robotics"[^>]*>删</, "the others stay");
});

test("a double-click's second click does not confirm; a click elsewhere, or on another day, disarms", async (t) => {
  const f = deleteFixture(t);
  await f.open();
  await f.click(del("yang"));
  await f.click(del("yang"), 2);
  assert.ok(!f.calls.some(([method]) => method === "DELETE"));
  assert.match(themesOf(f.page.render()), />确定删掉？再点一次</, "still asking");
  await f.click(null);
  assert.doesNotMatch(f.page.render(), /确定删掉/);
  await f.click(del("yang"));
  await f.click(del("robotics"));
  assert.ok(!f.calls.some(([method]) => method === "DELETE"), "another theme's 删 asks for that one");
  assert.match(themesOf(f.page.render()), /data-theme-id="robotics"[^>]*>确定删掉？再点一次</);
  assert.doesNotMatch(themesOf(f.page.render()), /data-theme-id="yang"[^>]*>确定删掉/);
  await f.click({ review: "day", day: "2026-12-08" });
  assert.doesNotMatch(f.page.render(), /确定删掉/);
});

test("a theme already gone counts as deleted; a refusal or no answer is said and the theme stays", async (t) => {
  let reply = { status: 404, body: { error: { code: "NOT_FOUND", message: "没有这个题材，刷新页面后再试。" } } };
  const f = deleteFixture(t, { answer: () => { if (reply === "offline") throw new TypeError("Failed to fetch"); return reply; } });
  await f.open();
  await f.click(del("yang"));
  await f.click(del("yang"));
  assert.deepEqual(f.toasts, ["题材已删掉。"]);
  assert.match(text(themesOf(f.page.render())), /羊字辈 10 只里涨停 2 只 已不在名单/);
  reply = { status: 403, body: { error: { code: "REQUEST_REJECTED", message: "请求校验失败，请刷新本机工作台后重试。" } } };
  await f.click(del("robotics"));
  await f.click(del("robotics"));
  assert.equal(f.toasts.at(-1), "请求校验失败，请刷新本机工作台后重试。");
  assert.match(themesOf(f.page.render()), /data-theme-id="robotics"[^>]*>删</);
  reply = "offline";
  await f.click(del("robotics"));
  await f.click(del("robotics"));
  assert.equal(f.toasts.at(-1), "没删掉，网络不通。稍后再试。");
  assert.match(themesOf(f.page.render()), /data-theme-id="robotics"[^>]*>删</);
  assert.equal(f.changed(), 1, "only the real delete tells the market");
});

test("while a delete is out its 删 reads 正在删… and further clicks send nothing", async (t) => {
  let release;
  const f = deleteFixture(t, { answer: () => new Promise((resolve) => { release = () => resolve({ status: 204 }); }) });
  await f.open();
  await f.click(del("yang"));
  await f.click(del("yang"));
  assert.match(themesOf(f.page.render()), /data-theme-id="yang"[^>]*disabled>正在删…</);
  await f.click(del("robotics"));
  await f.click(del("robotics"));
  assert.equal(f.calls.filter(([method]) => method === "DELETE").length, 1);
  release();
  await settle();
  assert.match(text(themesOf(f.page.render())), /羊字辈 10 只里涨停 2 只 已不在名单/);
});

// Task 13: lines by name, candidates, and what the agent changed.
const NAMED = { ...FULL, basis: "reason", lines: [
  { name: "国产算力", industry: "国产算力", limitUpCount: 4, leader: stock("sz1", "浙大网新", 3), members: [], outcome: "added", themeId: "line-l1", themeName: "国产算力" },
  { name: "DeepSeek概念", limitUpCount: 5, leader: stock("sz2", "浙数文化"), members: [], outcome: "candidate", candidate: true },
  { name: "机器人", limitUpCount: 3, leader: stock("sz3", "某某"), members: [], outcome: "noRoom", reason: "名单满了。" },
] };
const CHANGES = [
  { id: "r1", at: "2026-12-14T01:48:00.000Z", by: "model", run: "run1", text: "标签“DeepSeek概念”归到“国产算力”", undone: false, canUndo: true },
  { id: "r2", at: "2026-12-14T01:49:00.000Z", by: "rule", run: null, text: "新建题材“国产算力”", undone: true, canUndo: false },
];
const changesOf = (html) => part(html, /<section class="rv-changes">[\s\S]*?<\/section>/);

test("a line is shown under its name, a candidate says it waits for the model, no room says so", () => {
  const html = page({ review: { ...REVIEW_FULL, review: NAMED } });
  assert.match(html, /<b>国产算力<\/b>/);
  assert.match(html, /<b>DeepSeek概念<\/b>/);
  const lines = linesOf(html);
  assert.match(text(lines[1]), /候选，等模型认/);
  assert.match(text(lines[2]), /没放下 .*名单满了。/);
  assert.doesNotMatch(html, /涨停原因暂时拿不到/, "by reason: no industry note above");
});

const ROUNDS = { day: "2026-12-14", today: true, tried: 5, ok: 2, failed: 3, naming: { tried: 4, ok: 1 }, answers: { tried: 1, ok: 1 }, reasons: ["步数用完了", "超时了"], lastOk: true };
const MODEL = { enabled: true, runs: 4, max: 8, answers: 1, maxAnswers: 12, rounds: ROUNDS };

test("what the agent changed is listed with an undo for each; Beijing time whatever the browser's zone", () => {
  const html = page({ changes: CHANGES, model: MODEL });
  const section = changesOf(html);
  assert.ok(html.indexOf("名单里的题材") < html.indexOf("agent 改了什么"), "under the list's themes");
  assert.match(section, /09:48/);
  assert.match(section, /<button type="button" class="wb-pill rv-del" data-review="undo-change" data-change-id="r1">撤回<\/button>/);
  assert.match(section, /<small title="第 run1 轮，底稿在 \.runtime\/lines\/run1\/">模型<\/small>/);
  assert.match(section, /<small>规则<\/small>/);
  assert.doesNotMatch(section, /data-change-id="r2"/);
  assert.match(section, /已撤回/);
  // Above the changes: how the model's runs went that day.
  assert.match(text(section), /^agent 改了什么 模型今天跑了 5 轮，成了 2 轮：起名 4 轮成了 1 轮，答案 1 次成了 1 次。没成的原因：步数用完了、超时了。今天起名最多 8 轮，答案最多 12 次。 /);
  assert.match(changesOf(page({ changes: [{ ...CHANGES[0], by: "owner", run: null }] })), /<small>你<\/small>/);
  assert.doesNotMatch(changesOf(page({ changes: [{ ...CHANGES[0], canUndo: false }] })), /<button/);
});

test("text the model wrote is escaped", () => {
  const html = page({ changes: [{ ...CHANGES[0], text: "新建一条线：<img src=x onerror=1>" }], review: { ...REVIEW_FULL, review: { ...NAMED, lines: [{ ...NAMED.lines[0], name: "<b>x</b>", themeName: "<i>t</i>" }, { ...NAMED.lines[2], reason: "<script>1</script>" }] } } });
  assert.match(html, /新建一条线：&lt;img src=x onerror=1&gt;/);
  assert.match(html, /<b>&lt;b&gt;x&lt;\/b&gt;<\/b>/);
  assert.match(html, /&lt;script&gt;1&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img|<script|<i>t/);
  assert.doesNotMatch(changesOf(page({ changes: [{ ...CHANGES[0], id: 'a"b' }] })), /a"b/);
});

test("an armed undo asks for the second click; one being undone is disabled", () => {
  assert.match(changesOf(page({ changes: CHANGES, undoArmed: "r1" })), /data-change-id="r1">确定撤回？再点一次</);
  assert.match(changesOf(page({ changes: CHANGES, undoing: "r1" })), /data-change-id="r1" disabled>正在撤回…</);
});

test("no changes says so; a model switched off says so", () => {
  const idle = { ...ROUNDS, tried: 0, ok: 0, failed: 0, naming: { tried: 0, ok: 0 }, answers: { tried: 0, ok: 0 }, reasons: [], lastOk: null };
  assert.match(text(changesOf(page({ changes: [], model: { ...MODEL, rounds: idle } }))), /模型今天还没跑。今天起名最多 8 轮，答案最多 12 次。 这一天 agent 没有改动。/);
  assert.match(text(changesOf(page({ model: { ...MODEL, enabled: false } }))), /模型关着：只按涨停原因分，不起名。/);
  assert.doesNotMatch(changesOf(page({ model: { ...MODEL, enabled: false } })), /跑了/);
  assert.doesNotMatch(text(changesOf(page())), /模型/, "no model answer, no word about it");
  // A past day with no run on record, or a server that could not say: no word about it.
  assert.doesNotMatch(text(changesOf(page({ changes: [], model: { ...MODEL, rounds: { ...idle, today: false } } }))), /模型/);
  assert.doesNotMatch(text(changesOf(page({ changes: [], model: { ...MODEL, rounds: null } }))), /模型/);
  // A past day: 这一天, and the day's caps are not said; all through: no reasons.
  const past = text(changesOf(page({ changes: [], model: { ...MODEL, rounds: { ...ROUNDS, today: false, tried: 2, ok: 2, failed: 0, naming: { tried: 0, ok: 0 }, answers: { tried: 2, ok: 2 }, reasons: [] } } })));
  assert.match(past, /模型这一天跑了 2 轮，成了 2 轮：答案 2 次成了 2 次。 这一天 agent 没有改动。/);
});

test("a review grouped by industry says the list was left alone; the closing words follow the basis", () => {
  const industry = page({ review: { ...REVIEW_FULL, review: { ...FULL, basis: "industry" } } });
  assert.match(part(industry, /<section class="rv-lines">[\s\S]*?<h2>题材线<\/h2><p class="wb-cap rv-basis">[^<]*/), /涨停原因暂时拿不到，这次是按行业分的，没有动名单。$/);
  assert.match(text(part(industry, /<p class="wb-cap rv-caveat">[\s\S]*?<\/p>/)), /^涨停原因暂时拿不到，这次是按行业分的，没有动名单。只描述行情，不是买卖建议。$/);
  const reason = page({ review: { ...REVIEW_FULL, review: NAMED } });
  assert.match(text(part(reason, /<p class="wb-cap rv-caveat">[\s\S]*?<\/p>/)), /^这段复盘按同花顺的涨停原因把股票归到线上；.*“agent 改了什么”里。只描述行情，不是买卖建议。$/);
  assert.doesNotMatch(page(), /rv-basis/, "an old record without a basis shows nothing new");
  assert.match(page(), /这段复盘只看了涨停池/, "and keeps its old closing words");
});

const undo = (id) => ({ review: "undo-change", changeId: id });
function undoFixture(t, answer) {
  const listeners = new Map(), posts = [], toasts = [], reads = [];
  let changed = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, "document"), fetchOriginal = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) } });
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url, options = {}) => {
    const method = options.method ?? "GET";
    if (method === "POST") posts.push([url, options.headers?.["X-Workbench-Token"], options.headers?.["Content-Type"], options.body]);
    else if (url.startsWith("/api/review/")) reads.push(url);
    const reply = method === "POST" ? await answer()
      : { body: url === "/api/mode/days" ? { today: "2026-12-08", days: ["2026-12-08", "2026-12-07"] }
        : url === "/api/themes" ? { themes: [] }
        : url.startsWith("/api/mode/looks/") ? { ...DAY, date: url.slice(-10) } : { ...REVIEW_FULL, date: url.slice(-10), changes: CHANGES, model: { enabled: true, runs: 1, max: 8 } } };
    const status = reply?.status ?? 200;
    return { ok: status < 400, status, json: async () => { if (reply?.body === undefined) throw new SyntaxError("no body"); return structuredClone(reply.body); } };
  } });
  t.after(() => {
    original ? Object.defineProperty(globalThis, "document", original) : delete globalThis.document;
    fetchOriginal ? Object.defineProperty(globalThis, "fetch", fetchOriginal) : delete globalThis.fetch;
  });
  const page = createReviewPage({ onChange: () => {}, timers: { setTimeout: () => 0, clearTimeout: () => {} }, getToken: () => "tok", toast: (words) => toasts.push(words), onThemesChanged: () => { changed += 1; } });
  const click = async (dataset, detail = 1) => {
    for (const fn of listeners.get("click") ?? []) fn({ target: { closest: (selector) => (selector === "[data-review]" && dataset ? { dataset } : null) }, detail });
    await settle();
  };
  return { page, posts, toasts, reads, click, changed: () => changed, open: async () => { page.setActive(true); await settle(); await click({ review: "day", day: "2026-12-07" }); } };
}

test("撤回 asks once more, then POSTs the id with the token; the day is read again and the market told", async (t) => {
  const f = undoFixture(t, () => ({ status: 200, body: { undone: true } }));
  await f.open();
  const before = f.reads.length;
  assert.match(f.page.render(), /data-change-id="r1">撤回</);
  await f.click(undo("r1"));
  assert.match(f.page.render(), /data-change-id="r1">确定撤回？再点一次</);
  assert.equal(f.posts.length, 0, "the first click only asks");
  await f.click(undo("r1"), 2);
  assert.equal(f.posts.length, 0, "a double-click's second click does not confirm");
  await f.click(undo("r1"));
  assert.deepEqual(f.posts, [["/api/lines/undo", "tok", "application/json", '{"id":"r1"}']]);
  assert.deepEqual(f.toasts, ["已撤回。"]);
  assert.equal(f.changed(), 1);
  assert.ok(f.reads.length > before, "the day was read again");
});

test("a click elsewhere puts an armed 撤回 back; a refusal is said in the server's words and nothing is told", async (t) => {
  const f = undoFixture(t, () => ({ status: 400, body: { error: { message: "这一条之后又被改过，不能撤回。" } } }));
  await f.open();
  await f.click(undo("r1"));
  await f.click(null);
  assert.doesNotMatch(f.page.render(), /确定撤回/);
  await f.click(undo("r1"));
  await f.click(undo("r1"));
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.toasts, ["这一条之后又被改过，不能撤回。"]);
  assert.equal(f.changed(), 0);
  assert.match(f.page.render(), /data-change-id="r1">撤回</);
});

test("while an undo is out its button is disabled and further clicks send nothing", async (t) => {
  let release;
  const f = undoFixture(t, () => new Promise((resolve) => { release = () => resolve({ status: 200, body: { undone: true } }); }));
  await f.open();
  await f.click(undo("r1"));
  await f.click(undo("r1"));
  assert.match(f.page.render(), /data-change-id="r1" disabled>正在撤回…</);
  await f.click(undo("r1"));
  await f.click(undo("r1"));
  assert.equal(f.posts.length, 1);
  release();
  await settle();
  assert.doesNotMatch(f.page.render(), /正在撤回/);
});

test("what the agent changed is shown on a day without a structured review too", () => {
  const empty = { date: "2026-12-07", review: null, live: null };
  const shown = reviewPageHtml({ days: ["2026-12-07"], day: { ...DAY, date: "2026-12-07" }, review: empty, changes: CHANGES });
  assert.match(text(changesOf(shown)), /标签“DeepSeek概念”归到“国产算力”/);
  const old = { date: "2026-12-07", review: { date: "2026-12-07", headline: "收盘主线：半导体", reviewedAt: "2026-12-07T07:30:00.000Z", text: "旧的复盘原文" }, live: null };
  const withText = reviewPageHtml({ days: ["2026-12-07"], day: { ...DAY, date: "2026-12-07" }, review: old, changes: CHANGES });
  assert.match(withText, /旧的复盘原文/);
  assert.match(withText, /<section class="rv-changes">/);
  assert.doesNotMatch(reviewPageHtml({ days: ["2026-12-07"], day: { ...DAY, date: "2026-12-07" }, review: empty, changes: [] }), /rv-changes/, "no changes, no section");
});

// ---- the answer of a line no theme is linked to (stage 2B task 14) ----

const THEMELESS_ANSWER = {
  v: 1, id: "a9", kind: "answer", lineId: "L9", lineName: "商业航天", day: "2026-12-07", run: "run-9", themeIds: [],
  answer: {
    ignition: { kind: "picked", date: "2026-12-04", driver: "<b>卫星</b>发射成功", notFound: false, news: [] },
    catalysts: [{ date: "2026-12-07", text: "星座组网加速", news: [] }],
    stocks: [
      { symbol: "sz000001", name: "航天<甲>", identity: "总龙", suffix: null, since: "2026-12-04",
        basis: [{ id: "2026-12-07|sz000001|highest", date: "2026-12-07", kind: "highest", name: "身位最高", fact: "2 板", para: "P0431", text: "两天两板，身位最高" }], watch: "明天能不能 3 板" },
      { symbol: "sz000002", name: "航天乙", identity: "跟风", suffix: "已断板", since: "2026-12-07", basis: [], watch: null },
    ],
    stage: { pick: "还在走", events: ["2026-12-07|sz000001|highest"] },
    conclusion: "航天甲领着走。",
    unclear: [{ text: "只有涨停池的事实" }],
  },
};
const THEMELESS_LINES = [
  { key: "k9", lineId: "L9", name: "商业航天", industry: "商业航天", limitUpCount: 9, leader: stock("sz000001", "航天甲", 2), members: [stock("sz000001", "航天甲", 2)], outcome: "candidate" },
  { key: "k8", lineId: "L8", name: "固态电池", industry: "固态电池", limitUpCount: 5, leader: stock("sz000008", "电池甲"), members: [stock("sz000008", "电池甲")], outcome: "candidate" },
  { key: "k7", lineId: "L7", name: "羊字辈", industry: "羊字辈", limitUpCount: 4, leader: stock("sz000007", "羊甲"), members: [stock("sz000007", "羊甲")], outcome: "listed", themeId: "yang", themeName: "羊字辈" },
];

test("under a line without a theme: the answer's conclusion, stage, ignition and each stock's identity with its basis, and no 采纳", () => {
  const answers = [
    THEMELESS_ANSWER,
    // A theme's answer is the market page's, not shown here.
    { ...THEMELESS_ANSWER, id: "a7", lineId: "L7", lineName: "羊字辈", themeIds: ["yang"] },
    { v: 1, id: "f8", kind: "answer.failed", lineId: "L8", lineName: null, day: "2026-12-07", run: null, themeIds: [], reason: "模型这次超时了。" },
    { v: 1, id: "f7", kind: "answer.failed", lineId: "L7", lineName: null, day: "2026-12-07", run: null, themeIds: [], reason: "模型这次超时了。" },
  ];
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, lines: THEMELESS_LINES } }, answers });
  const lines = [...html.matchAll(/<article class="rv-line">[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(lines.length, 3);
  const space = text(lines[0]);
  assert.match(space, /模型的答案 12-07 收盘后出 · 这条线还没有题材，身份只记在答案里/);
  assert.match(space, /航天甲领着走。 这条线走到哪一步： 还在走 12-07 航天&lt;甲&gt;身位最高/);
  assert.match(space, /起爆日：模型提 12-04 ：&lt;b&gt;卫星&lt;\/b&gt;发射成功/);
  assert.match(space, /之后：12-07 星座组网加速/);
  assert.match(space, /判法没说到的：只有涨停池的事实/);
  assert.match(space, /每只的身份 航天&lt;甲&gt; 模型提 总龙 12-04 起 12-07 身位最高 两天两板，身位最高 P0431 还要看：明天能不能 3 板/);
  assert.match(space, /航天乙 模型提 跟风，已断板 12-07 起/);
  assert.doesNotMatch(lines[0], /采纳|data-market-page/);
  // Everything from the answer is escaped.
  assert.ok(lines[0].includes("航天&lt;甲&gt;") && lines[0].includes("&lt;b&gt;卫星&lt;/b&gt;"));
  assert.ok(!lines[0].includes("<b>卫星"));
  // A line with no theme whose round failed says so; a line with a theme shows neither its answer nor its failure here.
  assert.match(text(lines[1]), /今天这一轮没出来：模型这次超时了。/);
  assert.doesNotMatch(lines[2], /模型的答案|这一轮没出来/);
});

test("an answered line without a theme that the review does not list comes after the lines, under its own name", () => {
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, lines: THEMELESS_LINES.slice(1) } }, answers: [THEMELESS_ANSWER] });
  const lines = [...html.matchAll(/<article class="rv-line">[\s\S]*?<\/article>/g)].map((m) => text(m[0]));
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^商业航天 模型的答案 12-07 收盘后出/);
  // No answers: the lines are as before.
  assert.doesNotMatch(page(), /模型的答案/);
});

test("on screen the shown day's answers are read and drawn under their line", async (t) => {
  const f = fixture(t, (url) => (url === "/api/mode/days" ? { today: "2026-12-08", days: ["2026-12-08", "2026-12-07"] }
    : url.startsWith("/api/mode/looks/") ? { ...DAY, date: url.slice(-10), isToday: url.endsWith("2026-12-08") }
    : url.startsWith("/api/lines/answers") ? { date: url.slice(-10), answers: url.endsWith("2026-12-07") ? [THEMELESS_ANSWER] : [], model: null }
    : url.startsWith("/api/review/") ? { date: url.slice(-10), review: { ...FULL, date: url.slice(-10), lines: THEMELESS_LINES }, live: null }
    : { themes: [] }));
  f.page.setActive(true);
  await settle();
  assert.doesNotMatch(f.page.render(), /模型的答案/);
  await f.click({ review: "day", day: "2026-12-07" });
  assert.match(text(f.page.render()), /商业航天[\s\S]*模型的答案 12-07 收盘后出/);
  f.page.setActive(false);
});

test("a candidate the model has named says which line; a tag found too wide says so", () => {
  const html = page({ review: { ...REVIEW_FULL, review: { ...NAMED, lines: [
    { name: "人形机器人", limitUpCount: 8, leader: stock("sz1", "浙江荣泰"), members: [], outcome: "named", candidate: true, lineId: "l9", lineName: "人形机器人·物理AI" },
    { name: "国企改革", limitUpCount: 5, leader: stock("sz2", "某某"), members: [], outcome: "generic", candidate: true },
    { name: "机器人", limitUpCount: 3, leader: stock("sz3", "某某"), members: [], outcome: "fixed", candidate: true },
  ] } } });
  const lines = linesOf(html);
  assert.match(text(lines[0]), /模型认成：人形机器人·物理AI .*名单里没有它的题材。/);
  assert.match(text(lines[1]), /标签太泛，不成线/);
  assert.match(text(lines[2]), /你撤回过，模型不再认 .*这个标签的归属你撤回过，agent 不能再改。/);
  assert.doesNotMatch(html, /等模型认/);
});

test("the model's reason is shown under its change; a change without one has no such line", () => {
  const section = changesOf(page({ changes: [{ ...CHANGES[0], why: "八只里六只已在这条线上" }, { ...CHANGES[1], why: "" }] }));
  assert.match(section, /<small class="rv-change-why">理由：八只里六只已在这条线上<\/small>/);
  assert.equal(section.match(/rv-change-why/g).length, 1);
  assert.doesNotMatch(changesOf(page({ changes: CHANGES })), /理由/, "rows from an older server carry no reason");
  assert.match(changesOf(page({ changes: [{ ...CHANGES[0], why: "<b>x</b>" }] })), /理由：&lt;b&gt;x&lt;\/b&gt;/);
});

test("a change an agent session made says so, with its reason under it", () => {
  const section = changesOf(page({ changes: [{ ...CHANGES[0], by: "session", run: null, why: "两只涨停写着 JEPA 世界模型" }] }));
  assert.match(section, /<small>会话<\/small>/);
  assert.match(section, /<small class="rv-change-why">理由：两只涨停写着 JEPA 世界模型<\/small>/);
  assert.match(section, /data-change-id="r1">撤回<\/button>/);
});

const NEW_WORDS = {
  date: "2026-12-07", header: "盘后新词（前 20 个交易日两个口径的涨停原因里都没出现过、今天至少 2 家带着）：",
  notes: ["开盘啦口径今天没取到（zzshare 20:10 没回应），下面只按同花顺口径认的。"],
  items: [{ title: "JEPA（也写作 LeCun）：3 家——千里科技、思特奇、天奇股份", lines: ["开盘啦口径 3 家、同花顺口径 0 家（20:10 取的）", "原因摘一句：思特奇“<b>物理AI</b>”（别人写的，没核实）", "去向：还没交模型认"] }],
  more: "另有 2 个", empty: null, earlier: ["前几天报过：香精 今天开盘啦口径 1 家、同花顺口径 2 家，已在名单（题材 香精）"],
};

test("the new words come after the main lines, in the lines' section, escaped", () => {
  const html = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, review: FULL, newWords: NEW_WORDS } });
  const lines = html.slice(html.indexOf('<section class="rv-lines">'), html.indexOf("</section>", html.indexOf('<section class="rv-lines">')));
  const shown = text(lines);
  assert.ok(shown.indexOf("通用设备") < shown.indexOf("盘后新词"), "after the main lines");
  for (const part of [NEW_WORDS.header, NEW_WORDS.notes[0], NEW_WORDS.items[0].title, "开盘啦口径 3 家、同花顺口径 0 家（20:10 取的）", "去向：还没交模型认", "另有 2 个", NEW_WORDS.earlier[0]])
    assert.ok(shown.includes(part), part);
  assert.ok(!lines.includes("<b>物理AI</b>"), "the quote is escaped");
});

test("without new words the lines' section is as before; a day with only new words still shows them", () => {
  const plain = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, review: FULL } });
  assert.ok(!text(plain).includes("盘后新词"));
  const empty = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, review: FULL, newWords: { ...NEW_WORDS, notes: [], items: [], more: null, earlier: [], empty: "今天没有新词。" } } });
  assert.ok(text(empty).includes("今天没有新词。"));
  const old = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, newWords: NEW_WORDS } });
  assert.ok(text(old).includes("JEPA（也写作 LeCun）"));
});

test("a change that came of a new word after the close says so", () => {
  const section = changesOf(page({ changes: [{ ...CHANGES[0], origin: { kind: "newWord", word: "<JEPA>" } }, CHANGES[1]] }));
  assert.match(section, /（因为盘后新词 &lt;JEPA&gt;）/);
  assert.equal(section.match(/因为盘后新词/g).length, 1);
});

test("a word whose theme found no room shows 删 for the two agent themes longest without a limit-up", () => {
  const spare = [{ themeId: "auto-c", name: "租", last: null }, { themeId: "auto-a", name: "光", last: "2026-12-10" }];
  const words = { ...NEW_WORDS, items: [{ title: "JEPA：3 家", lines: ["去向：模型认成新线 JEPA；名单放不下"], spare }] };
  const html = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, review: FULL, newWords: words }, themeIds: ["auto-a", "auto-c"] });
  const ids = [...html.matchAll(/data-review="delete-theme" data-theme-id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.includes("auto-c") && ids.includes("auto-a"), ids.join(","));
  // Deleted meanwhile: said so, no button.
  const gone = reviewPageHtml({ days: ["2026-12-07"], day: DAY, review: { ...REVIEW, review: FULL, newWords: words }, themeIds: ["auto-a"] });
  assert.ok(!gone.includes('data-theme-id="auto-c"'));
  assert.ok(text(gone).includes("已不在名单"));
});

test("a family of tags shows the tags gathered into it in small type after its name", () => {
  const family = { key: "fam:海南自贸", name: "海南自贸港", industry: "海南自贸港", tag: "海南自贸港", tags: ["海南自贸港", "海南自贸区"], candidate: true, limitUpCount: 7,
    leader: stock("sz000955", "欣龙控股"), members: [stock("sz000955", "欣龙控股"), stock("sz002693", "双成药业")], outcome: "candidate" };
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, lines: [family, FULL.lines[0]] } } });
  const lines = [...html.matchAll(/<article class="rv-line">([\s\S]*?)<\/article>/g)].map((m) => m[1]);
  assert.match(lines[0], /<b>海南自贸港<\/b><small class="rv-also">· 海南自贸区<\/small>/);
  assert.equal(lines[1].includes("rv-also"), false);
});

// 2026-12-18: the owner's themes sharing a line, said in the line's note (no new block).
test("a listed line with the owner's themes sharing it says they can be folded into one, in its note", () => {
  const line = { industry: "国产算力", name: "国产算力", limitUpCount: 6, leader: stock("sz000066", "中国长城", 2), members: [stock("sz000066", "中国长城", 2)],
    outcome: "listed", themeId: "domestic-compute", themeName: "国产算力", together: ["国产算力", "算力租赁·华为算力"] };
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, lines: [line] } } });
  const [article] = [...html.matchAll(/<article class="rv-line">([\s\S]*?)<\/article>/g)].map((m) => m[1]);
  assert.match(article, /<p class="wb-cap">“国产算力”和“算力租赁·华为算力”挂在同一条线上，可以并成一份。<\/p>/);
});

test("a theme of the list sharing its line with others says so after its count", () => {
  const themes = [{ id: "compute-lease", name: "算力租赁·华为算力", size: 10, limitUps: [], sameLine: ["国产算力"] }];
  const html = page({ review: { ...REVIEW_FULL, review: { ...FULL, themes } } });
  assert.match(html, /<div class="rv-theme is-quiet"><b>算力租赁·华为算力<\/b><span>10 只里没有涨停；和“国产算力”挂在同一条线上，可以并成一份<\/span>/);
});

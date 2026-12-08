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

test("a day's review: how the mode went, the closing review, the market's figures, and every look", () => {
  const html = reviewPageHtml({ days: ["2026-12-08", "2026-12-07"], today: "2026-12-08", selected: "2026-12-07", day: DAY, review: REVIEW });
  assert.deepEqual([...html.matchAll(/data-review="day" data-day="([^"]+)" aria-pressed="(true|false)">([^<]+)</g)].map((m) => [m[1], m[2], m[3]]),
    [["2026-12-08", "false", "今天 12-08"], ["2026-12-07", "true", "12-07"]]);
  const words = text(html);
  assert.match(words, /12-07 复盘/);
  assert.match(words, /模式：开盘沿用 12-04 收盘 退潮 → 10:00 退潮 → 14:30 修复 → 15:00 收盘 修复/);
  assert.match(words, /收盘复盘 主线：通用设备 涨停 108 家，最高 4 连板。/);
  const order = ["收盘复盘", "观察到的市场", "周期理解", "12-07 看了 3 次"].map((word) => html.indexOf(word));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
  assert.ok(order.every((index) => index >= 0));
  assert.doesNotMatch(html, /data-plan=/, "nothing here is the mode tab's");
});

test("today in the session: the live look stands in for the review, and a day without looks says so", () => {
  const today = { ...DAY, date: "2026-12-08", isToday: true, items: [], board: null, market: null, opening: null };
  const live = { date: "2026-12-08", review: null, live: { date: "2026-12-08", at: at("13:12", "2026-12-08"), headline: "盘中主线：半导体", text: "…" } };
  const words = text(reviewPageHtml({ days: ["2026-12-08"], today: "2026-12-08", selected: "2026-12-08", day: today, review: live }));
  assert.match(words, /今天 12-08 复盘/);
  assert.match(words, /盘中 13:12 盘中主线：半导体/);
  assert.match(words, /今天还没看过市场/);
  assert.match(text(reviewPageHtml({ days: [], day: { ...today, isToday: false, date: "2026-12-05" }, review: { date: "2026-12-05", review: null, live: null } })), /这一天没有收盘复盘/);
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
  return { page, calls, pending, click, renders: () => renders };
}

test("on screen it reads the days, then the shown day's looks and review; a click reads another day; off screen it stops", async (t) => {
  const f = fixture(t, (url) => (url === "/api/mode/days" ? { today: "2026-12-08", days: ["2026-12-08", "2026-12-07"] }
    : url.startsWith("/api/mode/looks/") ? { ...DAY, date: url.slice(-10), isToday: url.endsWith("2026-12-08") }
    : { date: url.slice(-10), review: null, live: null }));
  f.page.setActive(true);
  await settle();
  assert.deepEqual(f.calls, ["/api/mode/days", "/api/mode/looks/2026-12-08", "/api/review/2026-12-08"]);
  assert.deepEqual([...f.pending.values()].map((timer) => timer.ms), [20000], "today is read again in 20 s");
  await f.click({ review: "day", day: "2026-12-07" });
  assert.deepEqual(f.calls.slice(3), ["/api/mode/looks/2026-12-07", "/api/review/2026-12-07"]);
  assert.match(text(f.page.render()), /12-07 复盘/);
  assert.equal(f.pending.size, 0, "a past day is read once");
  f.page.setActive(false);
  await f.click({ review: "day", day: "2026-12-08" });
  assert.equal(f.calls.length, 5, "nothing is read off screen");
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
  assert.deepEqual(f.calls.slice(1), ["/api/mode/looks/2026-12-04", "/api/review/2026-12-04"]);
  const strip = /<div class="wb-seg mode-days"[\s\S]*?<\/div>/.exec(f.page.render())[0];
  assert.doesNotMatch(strip, /今天/);
});

test("the review's 周期理解 says the look's judgment (回踩), not the bare reading (修复)", () => {
  const board = { ...DAY.board, judged: { stage: "回踩", mode: "EXPANSION", because: "赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。" } };
  const words = text(reviewPageHtml({ days: ["2026-12-07"], today: "2026-12-08", selected: "2026-12-07", day: { ...DAY, board }, review: REVIEW }));
  assert.match(words, /像「 ?回踩 ?」/);
  assert.match(words, /书里：主升期/);
});

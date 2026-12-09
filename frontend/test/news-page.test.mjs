import test from "node:test";
import assert from "node:assert/strict";
import { agoText, asideHtml, createNewsPage, extensionHtml, itemHtml, sourceText, themeNewsHtml, timeText, timelineHtml, unseenCount } from "../news-page.js";

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };

const VIEW = {
  servedAt: "2026-12-08T02:00:00.000Z",
  items: [
    { id: "ann:1", kind: "announcement", source: "东方财富公告", time: "2026-12-08 09:40", title: "华映科技:关于股票交易异常波动的公告", summary: "交易提示",
      url: "https://data.eastmoney.com/notices/detail/000536/AN1.html", about: [{ symbol: "sz000536", name: "华映科技" }], attention: ["异常波动"] },
    { id: "flash:1", kind: "flash", source: "新浪7×24", time: "2026-12-08 09:30", title: "量子科技走强", summary: "格尔软件涨停", url: null, about: [], words: ["量子科技"], attention: [] },
    { id: "kol:tgb:a", kind: "kol", source: "淘股吧·行者9966", time: "2026-10-18", title: "回首天涯<b>", summary: "", url: "javascript:alert(1)", about: [], attention: [] },
  ],
  sources: [
    { id: "announcements", label: "公告·东方财富", kind: "announcement", status: "ok", lastOk: "2026-12-08T01:58:00.000Z", note: "查 2 只追踪的票" },
    { id: "flash", label: "快讯·新浪7×24", kind: "flash", status: "failed", reason: "快讯请求超时。", lastOk: "2026-12-08T01:00:00.000Z" },
    { id: "kol:tgb-2814133", label: "淘股吧·行者9966", kind: "kol", status: "waiting", homeUrl: "https://www.tgb.cn/blog/2814133" },
    { id: "kol:xq-duanyongping", label: "雪球·段永平", kind: "kol", status: "off", reason: "雪球有反爬验证，工作台不直接抓。" },
  ],
  tracked: { symbols: [{ symbol: "sz000536", name: "华映科技", why: ["持仓", "自选"] }, { symbol: "sh600000", name: null, why: ["自选"] }], themes: ["量子科技"], failed: false },
  attentionWords: ["异常波动"],
  problem: null,
};
const NOW = new Date("2026-12-08T02:00:00.000Z");

test("times: the clock today, the date otherwise", () => {
  assert.equal(timeText("2026-12-08 09:40", "2026-12-08"), "09:40");
  assert.equal(timeText("2026-12-07 15:00", "2026-12-08"), "12-07");
  assert.equal(timeText("2026-10-18", "2026-12-08"), "10-18");
  assert.match(itemHtml({ ...VIEW.items[2], time: "2025-01-30" }, "2026-12-08"), /<time class="n">01-30<small>2025<\/small><\/time>/);
  assert.equal(agoText("2026-12-08T01:58:00.000Z", NOW), "2 分钟前");
  assert.equal(agoText("2026-12-08T01:59:40.000Z", NOW), "刚才");
  assert.equal(agoText("2026-12-07T22:00:00.000Z", NOW), "4 小时前");
});

test("an entry: source, who it is about, 注意, a safe link, escaped text", () => {
  const ann = itemHtml(VIEW.items[0], "2026-12-08");
  assert.match(ann, /^<li class="is-flag"><time class="n">09:40<\/time>/);
  assert.match(ann, /<b>东方财富公告<\/b>华映科技 <span class="flag">注意：异常波动<\/span>/);
  assert.match(ann, /<a href="https:\/\/data\.eastmoney\.com\/notices\/detail\/000536\/AN1\.html" target="_blank" rel="noopener noreferrer">/);
  const kol = itemHtml(VIEW.items[2], "2026-12-08");
  assert.doesNotMatch(kol, /javascript:/);
  assert.match(kol, /<strong>回首天涯&lt;b&gt;<\/strong>/);
});

test("the timeline by kind, with a plain word when a kind is empty", () => {
  assert.equal((timelineHtml(VIEW, "all", "2026-12-08").match(/<li/g) ?? []).length, 3);
  assert.equal((timelineHtml(VIEW, "flash", "2026-12-08").match(/<li/g) ?? []).length, 1);
  assert.match(timelineHtml({ items: [] }, "flash", "2026-12-08"), /最近的快讯里没有提到追踪的票或题材的。/);
});

test("the side: who is tracked, and each source as it is", () => {
  const html = asideHtml(VIEW, NOW);
  assert.match(html, /<div>今天的信号股<\/div><span>没有<\/span>/);
  assert.match(html, /<div>持仓<\/div><span title="华映科技">1 只<\/span>/);
  assert.match(html, /<div>自选<\/div><span title="华映科技、sh600000">2 只<\/span>/);
  assert.match(html, /题材关键词<\/div><span>量子科技<\/span>/);
  assert.match(html, /KOL 账号<\/div><span>淘股吧 1，雪球 1<\/span>/);
  assert.match(html, /公告·东方财富<\/div><span>正常，2 分钟前（查 2 只追踪的票）<\/span>/);
  assert.match(html, /快讯·新浪7×24<\/div><span class="bad">拉不到：快讯请求超时。上次拿到是1 小时前。<\/span>/);
  assert.match(html, /<a href="https:\/\/www\.tgb\.cn\/blog\/2814133"[^>]*>淘股吧·行者9966<\/a><\/div><span>还没拉过，马上拉。<\/span>/);
  assert.match(html, /雪球·段永平<\/div><span class="bad">雪球有反爬验证/);
  assert.equal(sourceText({ status: "idle", reason: "还没有追踪的票。" }, NOW), "还没有追踪的票。");
});

test("the number on the tab: 注意 entries newer than the last look", () => {
  assert.equal(unseenCount(VIEW, ""), 1);
  assert.equal(unseenCount(VIEW, "2026-12-08 09:40"), 0);
});

test("a theme's entries for the market tab", () => {
  const theme = { name: "量子科技", leaders: [{ symbol: "sz000536", name: "华映科技" }], followers: [] };
  const html = themeNewsHtml(VIEW, theme, "2026-12-08");
  assert.equal((html.match(/<li/g) ?? []).length, 2, "the announcement and the flash, never a KOL post");
  assert.match(themeNewsHtml(VIEW, { name: "白酒", leaders: [], followers: [] }, "2026-12-08"), /最近没有提到这个题材的公告和快讯。/);
  assert.match(themeNewsHtml(null, theme, "2026-12-08"), /消息还没读到。/);
});

function fixture(t, answer = () => VIEW, seen = null) {
  const listeners = new Map(), calls = [], storage = new Map(seen ? [["lunhui.news.seen.v1", seen]] : []);
  const originals = { document: Object.getOwnPropertyDescriptor(globalThis, "document"), fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch") };
  globalThis.document = { hidden: false, addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) };
  globalThis.fetch = async (url) => {
    calls.push(url);
    const value = answer();
    return value instanceof Error ? Promise.reject(value) : { ok: true, status: 200, json: async () => structuredClone(value) };
  };
  const pending = new Set();
  const timers = { setTimeout: (fn) => { const key = Symbol("t"); pending.add(key); return key; }, clearTimeout: (key) => pending.delete(key) };
  t.after(() => {
    for (const [name, original] of Object.entries(originals)) original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name];
  });
  let changes = 0;
  const page = createNewsPage({ onChange: () => changes++, getToken: () => "tok", timers, storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) } });
  const click = (dataset) => {
    const button = { dataset };
    for (const fn of listeners.get("click") ?? []) fn({ target: { closest: () => button } });
  };
  return { page, calls, storage, click, changes: () => changes };
}

test("the page: the first read ever counts what is there as seen", async (t) => {
  const f = fixture(t);
  f.page.start(); await settle();
  assert.equal(f.page.badge(), 0);
  assert.equal(f.storage.get("lunhui.news.seen.v1"), "2026-12-08 09:40");
});

test("the page: reads on start, counts new 注意 until opened, filters by kind", async (t) => {
  const f = fixture(t, () => VIEW, "2026-12-08 09:00");
  f.page.start(); await settle();
  assert.deepEqual(f.calls, ["/api/news"]);
  assert.equal(f.page.badge(), 1);
  f.page.setActive(true); await settle();
  assert.equal(f.page.badge(), 0);
  assert.equal(f.storage.get("lunhui.news.seen.v1"), "2026-12-08 09:40");
  assert.match(f.page.render(), /<h1>有没有该知道的事<\/h1>/);
  assert.match(f.page.render(), /data-filter="kol" aria-pressed="false">KOL <small class="n">1<\/small>/);
  f.click({ news: "filter", filter: "kol" });
  const html = f.page.render();
  assert.match(html, /data-filter="kol" aria-pressed="true"/);
  assert.equal((html.match(/<li/g) ?? []).length, 1);
  f.page.setActive(false);
  assert.equal(f.page.badge(), 0, "nothing new since the look");
});

test("the page: a failed read keeps what was shown and says so", async (t) => {
  let fail = false;
  const f = fixture(t, () => (fail ? new Error("offline") : VIEW));
  f.page.setActive(true); await settle();
  fail = true;
  f.click({ news: "refresh" }); await settle();
  const html = f.page.render();
  assert.match(html, /这次没读到，显示的是上一次的/);
  assert.match(html, /华映科技:关于股票交易异常波动的公告/);
});

test("a KOL entry names what it mentions; the side offers the extension's key", () => {
  const kol = itemHtml({ id: "kol:tgbf:1", kind: "kol", source: "淘股吧·行者9966", time: "2026-12-08 10:59", title: "华映科技要看量子科技",
    summary: "回复在《回首天涯》", url: "https://www.tgb.cn/a/2vZr67fd2Pj/1#1", about: [{ symbol: "sz000536", name: "华映科技" }], attention: ["华映科技", "量子科技"] }, "2026-12-08");
  assert.match(kol, /<span class="flag">提到：华映科技、量子科技<\/span>/);
  assert.match(extensionHtml(), /<button type="button" class="wb-btn plain" data-news="key">显示口令<\/button>/);
  assert.match(extensionHtml({ key: "a".repeat(64) }), new RegExp(`<span class="n">${"a".repeat(64)}</span>`));
  assert.match(extensionHtml({ keyState: "failed" }), /没拿到，再点一次。/);
  // The extension's row is a way of reading, not an account.
  const view = { ...VIEW, sources: [...VIEW.sources, { id: "push:tgb-follow", label: "淘股吧·我的关注", kind: "kol", status: "idle", reason: "还没收到。" }] };
  assert.match(asideHtml(view, NOW), /KOL 账号<\/div><span>淘股吧 1，雪球 1<\/span>/);
});

test("the page: 显示口令 asks the server once and shows the key", async (t) => {
  const key = "b".repeat(64);
  const f = fixture(t, () => VIEW);
  const writes = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url === "/api/news/inbox-key") {
      writes.push(options);
      return { ok: true, status: 200, json: async () => ({ key }) };
    }
    return original(url, options);
  };
  f.page.setActive(true); await settle();
  f.click({ news: "key" }); await settle();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "POST");
  assert.equal(writes[0].headers["X-Workbench-Token"], "tok");
  assert.match(f.page.render(), new RegExp(`<span class="n">${key}</span>`));
});

test("the side column says which pages the extension reads: Taoguba's 我的关注 and a Xueqiu author's own", () => {
  assert.match(extensionHtml(), /淘股吧"我的关注"页；雪球的作者，开着他的主页。/);
});

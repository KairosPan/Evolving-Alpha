import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseAnnouncements, parseFeed, parseFlash, parseTgbBlog, parseTgbSummary, fetchTgbAuthor, kolWay, minuteOf, plainText,
} from "../news-sources.mjs";
import { createNewsService, matchFlash, readSettings } from "../news-service.mjs";

// ---- the parsers ----

const ANN = {
  data: {
    list: [
      { art_code: "AN202612081234567890", title: "华映科技:关于股票交易异常波动的公告", display_time: "2026-12-08 18:34:06:782",
        notice_date: "2026-12-08 00:00:00", codes: [{ stock_code: "000536", short_name: "华映科技" }], columns: [{ column_name: "交易提示" }] },
      { art_code: "AN202612071111111111", title: "无关公司:年报", display_time: "2026-12-07 17:00:00:000", codes: [{ stock_code: "999999", short_name: "无关" }] },
      { art_code: "bad code!", title: "x", display_time: "2026-12-07 17:00:00:000" },
    ],
    total_hits: 3,
  },
};

test("announcements: entries with the tracked symbol they are about and a link", () => {
  const entries = parseAnnouncements(ANN, new Map([["000536", "sz000536"]]));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    id: "ann:AN202612081234567890", kind: "announcement", source: "东方财富公告", time: "2026-12-08 18:34",
    title: "华映科技:关于股票交易异常波动的公告", summary: "交易提示",
    url: "https://data.eastmoney.com/notices/detail/000536/AN202612081234567890.html",
    about: [{ symbol: "sz000536", name: "华映科技" }],
  });
  assert.deepEqual(entries[1].about, []);
  assert.throws(() => parseAnnouncements({}), { code: "PROVIDER_FORMAT" });
});

test("flash: the headline in 【】 is the title, the rest the summary", () => {
  const entries = parseFlash({ result: { data: { feed: { list: [
    { id: 5264655, rich_text: "【黄金概念震荡反弹 深中华A涨停】早盘黄金概念震荡反弹，深中华A涨停。", create_time: "2026-12-08 09:54:45", docurl: "https://finance.sina.cn/7x24/x.html" },
    { id: 5264656, rich_text: "央行今日开展逆回购操作。", create_time: "2026-12-08 09:55:00", docurl: "javascript:alert(1)" },
  ] } } } });
  assert.equal(entries[0].title, "黄金概念震荡反弹 深中华A涨停");
  assert.equal(entries[0].summary, "早盘黄金概念震荡反弹，深中华A涨停。");
  assert.equal(entries[0].time, "2026-12-08 09:54");
  assert.equal(entries[1].title, "央行今日开展逆回购操作。");
  assert.equal(entries[1].summary, "", "a flash without a headline is said once");
  assert.equal(entries[1].url, null, "only http(s) links are kept");
});

const BLOG = `<div class="article_tittle"><div class="tittle_data left"><span>[原]&nbsp;</span>
<a href="/a/2tHmmqyQLDp" title="谁说补涨不香？" target="_blank">谁说补涨不香？</a></div>
<div class="tittle_llhf left">1/2</div><div class="tittle_fbshijian left">2026-07-24</div></div>
<div class="article_tittle"><div class="tittle_data left"><a href="/a/2vZr67fd2Pj" title="回首天涯，一抹斜阳&amp;寒鸦" target="_blank">x</a></div>
<div class="tittle_fbshijian left">2026-10-18</div></div>`;

test("taoguba blog: main posts newest first, entities decoded", () => {
  assert.deepEqual(parseTgbBlog(BLOG), [
    { postId: "2vZr67fd2Pj", title: "回首天涯，一抹斜阳&寒鸦", date: "2026-10-18" },
    { postId: "2tHmmqyQLDp", title: "谁说补涨不香？", date: "2026-07-24" },
  ]);
  assert.throws(() => parseTgbBlog("<html>login</html>"), { code: "PROVIDER_FORMAT" });
  assert.equal(parseTgbSummary('<div class="article-text p_coten" id="first" style="h">  2026年10月18日，<br>重阳节。<img src="x"></div>\n</div>'), "2026年10月18日， 重阳节。");
});

test("taoguba author: only new posts fetch a summary, and at most two", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    return new Response(url.endsWith("/blog/2814133") ? BLOG : '<div id="first">开头几句</div></div>');
  };
  const entries = await fetchTgbAuthor({ id: "tgb-2814133", platform: "淘股吧", name: "行者9966", tgbUserId: "2814133" },
    { fetchImpl, known: (id) => id === "kol:tgb:2tHmmqyQLDp" });
  assert.deepEqual(asked, ["https://www.tgb.cn/blog/2814133", "https://www.tgb.cn/a/2vZr67fd2Pj"]);
  assert.equal(entries[0].summary, "开头几句");
  assert.equal(entries[0].source, "淘股吧·行者9966");
  assert.equal(entries[1].summary, "");
});

test("feeds: RSS and Atom items with Beijing times", () => {
  const rss = parseFeed(`<rss><channel><item><title><![CDATA[买入苹果]]></title><link>https://xueqiu.com/1/2</link>
    <pubDate>Mon, 07 Dec 2026 12:00:00 GMT</pubDate><description>&lt;p&gt;长期持有&lt;/p&gt;</description><guid>g1</guid></item></channel></rss>`);
  assert.deepEqual(rss, [{ key: "g1", title: "买入苹果", summary: "长期持有", url: "https://xueqiu.com/1/2", time: "2026-12-07 20:00" }]);
  const atom = parseFeed(`<feed><entry><title>t</title><link href="https://a.b/c"/><updated>2026-12-07T01:00:00Z</updated><id>e1</id></entry></feed>`);
  assert.equal(atom[0].url, "https://a.b/c");
  assert.throws(() => parseFeed("<html></html>"), { code: "PROVIDER_FORMAT" });
});

test("small helpers", () => {
  assert.equal(minuteOf("2026-11-27 17:35:56:428"), "2026-11-27 17:35");
  assert.equal(minuteOf("nope"), null);
  assert.equal(plainText("a&#x4e2d;&#25991;<b>b</b>"), "a中文b");
  assert.equal(kolWay({ platform: "雪球", name: "段永平" }), null);
  assert.equal(kolWay({ platform: "雪球", name: "段永平", feedUrl: "https://rss.example/x" }), "feed");
  assert.equal(kolWay({ platform: "淘股吧", tgbUserId: "822301" }), "tgb");
});

// ---- settings ----

const storeOf = (files = {}) => ({
  files,
  readJson(name, fallback) {
    if (!(name in this.files)) return fallback;
    if (this.files[name] instanceof Error) throw this.files[name];
    return structuredClone(this.files[name]);
  },
  writeJson(name, value) { this.files[name] = structuredClone(value); },
});

test("settings: defaults, a valid file, and a broken one reported", () => {
  const defaults = readSettings(storeOf());
  assert.deepEqual(defaults.kols.map((kol) => kol.name), ["行者9966", "红姑", "段永平", "但斌"]);
  assert.equal(defaults.problem, null);
  const own = readSettings(storeOf({ "news-sources.json": { v: 1, kols: [{ id: "xq-duan", platform: "雪球", name: "段永平", feedUrl: "https://rss.example/duan" }], attentionWords: ["减持"] } }));
  assert.equal(own.kols[0].feedUrl, "https://rss.example/duan");
  assert.deepEqual(own.attentionWords, ["减持"]);
  const broken = readSettings(storeOf({ "news-sources.json": { v: 2 } }));
  assert.match(broken.problem, /内容不对/);
  assert.equal(broken.kols.length, 4);
});

test("flash matching: tracked names and theme words", () => {
  const tracked = { symbols: [{ symbol: "sz000536", name: "华映科技" }, { symbol: "sh600000", name: null }], words: ["量子科技", "x"] };
  assert.deepEqual(matchFlash("华映科技涨停，量子科技走强", tracked), { about: [{ symbol: "sz000536", name: "华映科技" }], words: ["华映科技", "量子科技"] });
  assert.deepEqual(matchFlash("央行逆回购", tracked), { about: [], words: [] });
});

// ---- the service ----

function serviceWith({ fetchers = {}, at = "2026-12-08T02:00:00Z", phase = "mid", files = {} } = {}) {
  const clock = { time: new Date(at) };
  const cache = storeOf();
  const store = storeOf(files);
  const calls = { announcements: 0, flash: 0, tgb: 0 };
  const service = createNewsService({
    cache, store, now: () => clock.time, getPhase: () => ({ phase }),
    tracked: async () => ({ symbols: [{ symbol: "sz000536", name: "华映科技", why: ["持仓"] }], words: ["量子科技"] }),
    fetchers: {
      announcements: async (codes) => { calls.announcements++; assert.deepEqual(codes, ["sz000536"]); return parseAnnouncements(ANN, new Map([["000536", "sz000536"]])); },
      flash: async () => { calls.flash++; return [
        { id: "flash:1", kind: "flash", source: "新浪7×24", time: "2026-12-08 09:50", title: "量子科技走强", summary: "", text: "量子科技走强", url: null, about: [] },
        { id: "flash:2", kind: "flash", source: "新浪7×24", time: "2026-12-08 09:51", title: "央行逆回购", summary: "", text: "央行逆回购", url: null, about: [] },
      ]; },
      tgb: async (kol) => { calls.tgb++; return [{ id: `kol:tgb:${kol.id}`, kind: "kol", source: `淘股吧·${kol.name}`, time: "2026-10-18", title: "帖子", summary: "", url: null, about: [], author: kol.name, platform: "淘股吧" }]; },
      ...fetchers,
    },
  });
  return { service, clock, cache, calls };
}

test("view: one timeline, flashes filtered, 注意 marked, Xueqiu shown as unreachable", async () => {
  const { service, cache, calls } = serviceWith();
  const view = await service.view();
  assert.deepEqual(view.items.map((item) => item.id), ["ann:AN202612081234567890", "flash:1", "ann:AN202612071111111111", "kol:tgb:tgb-822301", "kol:tgb:tgb-2814133"]);
  assert.deepEqual(view.items[0].attention, ["异常波动"]);
  assert.equal("text" in view.items[1], false, "the flash's full text is not kept");
  assert.deepEqual(view.items[1].words, ["量子科技"]);
  const status = Object.fromEntries(view.sources.map((row) => [row.label, row.status]));
  assert.deepEqual(status, { "公告·东方财富": "ok", "快讯·新浪7×24": "ok", "淘股吧·行者9966": "ok", "淘股吧·红姑": "ok", "雪球·段永平": "off", "雪球·但斌": "off" });
  assert.match(view.sources.find((row) => row.label === "雪球·段永平").reason, /反爬/);
  assert.equal(cache.files["news.json"].items.length, 5);
  assert.deepEqual(calls, { announcements: 1, flash: 1, tgb: 2 });
});

test("view: each source waits its own interval, and one failing leaves the rest", async () => {
  let failFlash = false;
  const { service, clock, calls } = serviceWith({ fetchers: { flash: async () => { calls.flash++; if (failFlash) throw new Error("快讯数据源暂不可用。"); return []; } } });
  await service.view();
  clock.time = new Date(clock.time.getTime() + 30 * 1000);
  await service.view();
  assert.deepEqual(calls, { announcements: 1, flash: 1, tgb: 2 }, "nothing is due after 30 s");
  failFlash = true;
  clock.time = new Date(clock.time.getTime() + 61 * 1000);
  const view = await service.view();
  assert.equal(calls.flash, 2);
  assert.equal(calls.announcements, 1, "announcements wait three minutes in the session");
  const flash = view.sources.find((row) => row.id === "flash");
  assert.equal(flash.status, "failed");
  assert.equal(flash.reason, "快讯数据源暂不可用。");
  assert.ok(flash.lastOk, "the last success is still shown");
  assert.equal(view.sources.find((row) => row.id === "announcements").status, "ok");
});

test("view: a slow source does not hold the answer, and is kept when it lands", async () => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const { service } = serviceWith({ fetchers: { tgb: async () => { await slow; return []; } } });
  const started = Date.now();
  const first = await service.view();
  assert.ok(Date.now() - started < 6000);
  assert.equal(first.sources.find((row) => row.label === "淘股吧·红姑").status, "waiting");
  release();
});

test("attentionFor: a holding's 注意 announcements from what was already read", async () => {
  const { service } = serviceWith();
  assert.equal(service.attentionFor(["sz000536"]).size, 0, "nothing read yet");
  await service.view();
  const notes = service.attentionFor(["sz000536", "sh600000"]);
  assert.deepEqual([...notes.keys()], ["sz000536"]);
  assert.match(notes.get("sz000536")[0].text, /^公告注意（异常波动）：华映科技/);
});

// ---- the route ----

import { createWorkbenchServer } from "../server.mjs";

async function startServer(t, overrides) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, getPhase: () => ({ phase: "post", label: "盘后", date: "2026-12-08", session: { label: "收盘", nextTradingDate: "2026-12-09" } }), ...overrides });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("GET /api/news answers the view; other methods are 405", async (t) => {
  const base = await startServer(t, { news: { view: async () => ({ items: [], sources: [] }), attentionFor: () => new Map() } });
  const res = await fetch(`${base}/api/news`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { items: [], sources: [] });
  assert.equal((await fetch(`${base}/api/news`, { method: "POST" })).status, 405);
});

test("holdings carry the 注意 announcements as reminders", async (t) => {
  const holdings = { view: async () => ({ positions: [{ symbol: "sz000536", name: "华映科技", reminders: [{ kind: "t1", text: "今天买的，明天才能卖。" }] }, { symbol: "sh600000", name: "浦发银行", reminders: [] }] }) };
  const news = { view: async () => ({}), attentionFor: () => new Map([["sz000536", [{ kind: "news", text: "公告注意（异常波动）：x", url: null }]]]) };
  const base = await startServer(t, { holdings, news });
  const { positions } = await (await fetch(`${base}/api/holdings`)).json();
  assert.deepEqual(positions[0].reminders.map((item) => item.kind), ["t1", "news"]);
  assert.deepEqual(positions[1].reminders, []);
});

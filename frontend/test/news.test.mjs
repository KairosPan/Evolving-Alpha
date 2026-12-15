import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseAnnouncements, parseFeed, parseFlash, parseTgbBlog, parseTgbSummary, fetchTgbAuthor, kolWay, minuteOf, plainText,
} from "../news-sources.mjs";
import { buildMatcher, cleanPush, createNewsService, matchFlash, readSettings, shortNames, xueqiuUid } from "../news-service.mjs";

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
  // Some blogs show the time too (万战寻道's).
  assert.deepEqual(parseTgbBlog('<div class="article_tittle"><a href="/a/2xmD4EqOESs" title="回归日大修复！" target="_blank">x</a><div class="tittle_fbshijian left">2026-12-08 19:30</div></div>'),
    [{ postId: "2xmD4EqOESs", title: "回归日大修复！", date: "2026-12-08 19:30" }]);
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
  assert.deepEqual(defaults.kols.map((kol) => kol.name), ["行者9966", "红姑", "万战寻道", "段永平", "但斌"]);
  assert.equal(defaults.problem, null);
  const own = readSettings(storeOf({ "news-sources.json": { v: 1, kols: [{ id: "xq-duan", platform: "雪球", name: "段永平", feedUrl: "https://rss.example/duan" }], attentionWords: ["减持"] } }));
  assert.equal(own.kols[0].feedUrl, "https://rss.example/duan");
  assert.deepEqual(own.attentionWords, ["减持"]);
  const broken = readSettings(storeOf({ "news-sources.json": { v: 2 } }));
  assert.match(broken.problem, /内容不对/);
  assert.equal(broken.kols.length, 5);
});

test("flash matching: tracked names and theme words", () => {
  const tracked = { symbols: [{ symbol: "sz000536", name: "华映科技" }, { symbol: "sh600000", name: null }], words: ["量子科技", "x"] };
  assert.deepEqual(matchFlash("华映科技涨停，量子科技走强", tracked), { about: [{ symbol: "sz000536", name: "华映科技" }], words: ["华映科技", "量子科技"] });
  assert.deepEqual(matchFlash("央行逆回购", tracked), { about: [], words: [] });
});

// ---- the service ----

function serviceWith({ fetchers = {}, at = "2026-12-08T02:00:00Z", phase = "mid", files = {}, xueqiuChrome } = {}) {
  const clock = { time: new Date(at) };
  const cache = storeOf();
  const store = storeOf(files);
  const calls = { announcements: 0, flash: 0, tgb: 0 };
  const service = createNewsService({
    cache, store, now: () => clock.time, getPhase: () => ({ phase }), xueqiuChrome,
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
  return { service, clock, cache, store, calls };
}

test("view: one timeline, flashes filtered, 注意 marked, Xueqiu shown as unreachable", async () => {
  const { service, cache, calls } = serviceWith();
  const view = await service.view();
  assert.deepEqual(view.items.map((item) => item.id), ["ann:AN202612081234567890", "flash:1", "ann:AN202612071111111111", "kol:tgb:tgb-822301", "kol:tgb:tgb-7435219", "kol:tgb:tgb-2814133"]);
  assert.deepEqual(view.items[0].attention, ["异常波动"]);
  assert.equal("text" in view.items[1], false, "the flash's full text is not kept");
  assert.deepEqual(view.items[1].words, ["量子科技"]);
  const status = Object.fromEntries(view.sources.map((row) => [row.label, row.status]));
  assert.deepEqual(status, { "公告·东方财富": "ok", "快讯·新浪7×24": "ok", "淘股吧·行者9966": "ok", "淘股吧·红姑": "ok", "淘股吧·万战寻道": "ok", "雪球·段永平": "off", "雪球·但斌": "off", "淘股吧·我的关注": "idle" });
  assert.match(view.sources.find((row) => row.label === "雪球·段永平").reason, /反爬/);
  assert.equal(cache.files["news.json"].items.length, 6);
  assert.deepEqual(calls, { announcements: 1, flash: 1, tgb: 3 });
});

test("view: each source waits its own interval, and one failing leaves the rest", async () => {
  let failFlash = false;
  const { service, clock, calls } = serviceWith({ fetchers: { flash: async () => { calls.flash++; if (failFlash) throw new Error("快讯数据源暂不可用。"); return []; } } });
  await service.view();
  clock.time = new Date(clock.time.getTime() + 30 * 1000);
  await service.view();
  assert.deepEqual(calls, { announcements: 1, flash: 1, tgb: 3 }, "nothing is due after 30 s");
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

// ---- hostile pages ----

test("hostile markup is read in linear time: unclosed tags, CDATA, items, floors", () => {
  const MB = 1024 * 1024;
  const cases = {
    "unclosed script": () => plainText("<script ".repeat(MB / 8)),
    "unclosed tags": () => plainText("<a".repeat(MB / 2)),
    "unclosed CDATA": () => plainText("<![CDATA[".repeat(MB / 9)),
    "feed of unclosed items": () => parseFeed("<rss>" + "<item><title>".repeat(MB / 13)),
    "feed with unclosed fields": () => parseFeed("<rss><item>" + "<title ".repeat(MB / 7) + "</item>"),
    "floors without end": () => parseTgbSummary('id="first"'.repeat(MB / 10)),
    "blog of open links": () => { try { parseTgbBlog('class="article_tittle"' + '<a href="/a/x" title="'.repeat(MB / 23)); } catch {} },
  };
  for (const [name, run] of Object.entries(cases)) {
    const started = performance.now();
    run();
    assert.ok(performance.now() - started < 1000, `${name} took ${Math.round(performance.now() - started)} ms`);
  }
});

test("plainText still drops script and style, keeps CDATA and a lone <", () => {
  assert.equal(plainText("a<script>x<y</script>b<style>.c{}</style>c"), "a b c");
  assert.equal(plainText("<![CDATA[<b>x</b>]]>"), "<b>x</b>");
  assert.equal(plainText("涨幅<5%"), "涨幅<5%");
  assert.equal(plainText("a<br/>b</p>c"), "a b c");
  assert.equal(plainText("<SCRIPT>bad</SCRIPT>ok"), " ok");
});


// ---- what the extension sends in ----

const PUSH = {
  v: 1,
  source: "tgb-follow",
  items: [
    { id: "105873687", uid: "2814133", author: "行者9966", time: "2026-12-08 10:59:12", action: "reply",
      text: "华映科技今天要看量子科技的强度", thread: "回首天涯，一抹斜阳，数点寒鸦。", path: "/a/2vZr67fd2Pj/105873687#105873687" },
    { id: "2xnuqifDvvC", uid: "7951190", author: "我叫小石头", time: "2026-12-08 07:56:47", action: "post",
      text: "日内完成分歧修复！", summary: "昨天华为算力方向日内完成分歧", path: "/a/2xnuqifDvvC" },
    { id: "bad id!", author: "x", time: "2026-12-08 10:00:00", text: "dropped" },
    { id: "1234567", author: "x", time: "2026-12-08 10:00:00", text: "evil link", path: "https://evil.example/a/x" },
  ],
};

test("cleanPush: keeps what the extension makes, drops the rest, never follows a foreign link", () => {
  const entries = cleanPush(PUSH, { now: new Date("2026-12-08T03:00:00Z") });
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], {
    id: "kol:tgbf:105873687", kind: "kol", source: "淘股吧·行者9966", time: "2026-12-08 10:59",
    title: "华映科技今天要看量子科技的强度", summary: "回复在《回首天涯，一抹斜阳，数点寒鸦。》",
    url: "https://www.tgb.cn/a/2vZr67fd2Pj/105873687#105873687", about: [], author: "行者9966", platform: "淘股吧", pushed: true,
  });
  assert.equal(entries[1].summary, "昨天华为算力方向日内完成分歧");
  assert.equal(entries[2].url, null);
  assert.throws(() => cleanPush({ v: 1, source: "other", items: [] }), RangeError);
  assert.throws(() => cleanPush({ v: 1, source: "tgb-follow", items: Array(61).fill({}) }), RangeError);
});

test("ingest: entries matched against the tracked, marked 注意, and the source row follows deliveries", async () => {
  const { service, clock } = serviceWith({ at: "2026-12-08T03:30:00Z", fetchers: { flash: async () => [], tgb: async () => [] } });
  assert.deepEqual(await service.ingest(PUSH), { received: 4, kept: 3 });
  const view = await service.view();
  const mine = view.items.find((item) => item.id === "kol:tgbf:105873687");
  assert.deepEqual(mine.about, [{ symbol: "sz000536", name: "华映科技" }]);
  assert.deepEqual(mine.attention, ["华映科技", "量子科技"]);
  assert.deepEqual(view.items.find((item) => item.id === "kol:tgbf:2xnuqifDvvC").attention, []);
  const row = () => view.sources.find((source) => source.label === "淘股吧·我的关注");
  assert.equal(row().status, "ok");
  // A holding named by a KOL shows in its reminders.
  assert.ok(service.attentionFor(["sz000536"]).get("sz000536").some((note) => /^行者9966 提到：华映科技/.test(note.text)));
  // Thirteen quiet minutes in the session: the row says so.
  clock.time = new Date(clock.time.getTime() + 13 * 60 * 1000);
  const later = (await service.view()).sources.find((source) => source.label === "淘股吧·我的关注");
  assert.equal(later.status, "failed");
  assert.match(later.reason, /^13 分钟没收到/);
});

test("the inbox key: made once, kept, matched exactly", () => {
  const { service, store } = serviceWith();
  assert.equal(service.keyMatches("anything"), false, "no key yet");
  const key = service.inboxKey();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(service.inboxKey(), key);
  assert.deepEqual(store.files["news-inbox.json"], { v: 1, key });
  assert.equal(service.keyMatches(key), true);
  assert.equal(service.keyMatches(key.slice(1)), false);
  assert.equal(service.keyMatches(undefined), false);
});

test("POST /api/news/inbox: its own key, an extension or no origin, and nothing but the inbox", async (t) => {
  const seen = [];
  const news = {
    view: async () => ({}), attentionFor: () => new Map(),
    keyMatches: (given) => given === "k".repeat(64),
    ingest: async (input) => { seen.push(input); return { received: 1, kept: 1 }; },
    inboxKey: () => "k".repeat(64),
  };
  const base = await startServer(t, { news, newsExtensionIds: ["a".repeat(32)] });
  const send = (headers, body = JSON.stringify(PUSH)) =>
    fetch(`${base}/api/news/inbox`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  assert.equal((await send({ "X-News-Key": "k".repeat(64) })).status, 200);
  assert.equal((await send({ "X-News-Key": "k".repeat(64), Origin: `chrome-extension://${"a".repeat(32)}` })).status, 200);
  assert.equal((await send({ "X-News-Key": "wrong" })).status, 403);
  assert.equal((await send({ "X-News-Key": "k".repeat(64), Origin: "https://evil.example" })).status, 403);
  assert.equal((await send({ "X-News-Key": "k".repeat(64) }, "x".repeat(70 * 1024))).status, 413);
  assert.equal((await fetch(`${base}/api/news/inbox`)).status, 405);
  assert.equal(seen.length, 2);
  // The page's own write routes still refuse the extension's key.
  const asPage = await fetch(`${base}/api/news/inbox-key`, { method: "POST", headers: { "X-News-Key": "k".repeat(64) } });
  assert.equal(asPage.status, 403);
});

test("POST /api/news/inbox-key gives the key to the page", async (t) => {
  const news = { view: async () => ({}), attentionFor: () => new Map(), inboxKey: () => "k".repeat(64), keyMatches: () => false };
  const base = await startServer(t, { news });
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const res = await fetch(`${base}/api/news/inbox-key`, { method: "POST", headers: { "X-Workbench-Token": requestToken } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { key: "k".repeat(64) });
});

test("POST /api/news/inbox/pair hands the key to an extension and to nothing else", async (t) => {
  const news = { view: async () => ({}), attentionFor: () => new Map(), inboxKey: () => "k".repeat(64), keyMatches: () => false };
  const base = await startServer(t, { news, newsExtensionIds: ["b".repeat(32)] });
  const pair = (headers = {}) => fetch(`${base}/api/news/inbox/pair`, { method: "POST", headers });
  const ok = await pair({ Origin: `chrome-extension://${"b".repeat(32)}` });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { key: "k".repeat(64) });
  assert.equal((await pair()).status, 403, "no origin: not an extension");
  assert.equal((await pair({ Origin: "https://evil.example" })).status, 403);
  assert.equal((await fetch(`${base}/api/news/inbox/pair`)).status, 405);
});

test("the 我的关注 row tells an extension that never came from one that was refused", async () => {
  const { service } = serviceWith({ fetchers: { flash: async () => [], tgb: async () => [] } });
  const row = async () => (await service.view()).sources.find((source) => source.label === "淘股吧·我的关注");
  assert.match((await row()).reason, /没有扩展来过/);
  service.knock("send", "被拒：口令不对。");
  const refused = await row();
  assert.equal(refused.status, "failed");
  assert.match(refused.reason, /^还没收到。10:00 有扩展来过（送条目），被拒：口令不对。$/);
});

test("Chrome's pre-flight check: yes to an extension, no to anything else", async (t) => {
  const knocks = [];
  const news = { view: async () => ({}), attentionFor: () => new Map(), inboxKey: () => "k".repeat(64), keyMatches: () => false, knock: (...args) => knocks.push(args) };
  const base = await startServer(t, { news, newsExtensionIds: ["c".repeat(32)] });
  const extension = `chrome-extension://${"c".repeat(32)}`;
  const yes = await fetch(`${base}/api/news/inbox`, { method: "OPTIONS", headers: { Origin: extension, "Access-Control-Request-Method": "POST" } });
  assert.equal(yes.status, 204);
  assert.equal(yes.headers.get("access-control-allow-origin"), extension);
  assert.match(yes.headers.get("access-control-allow-headers"), /X-News-Key/);
  assert.equal(yes.headers.get("access-control-allow-private-network"), "true");
  const no = await fetch(`${base}/api/news/inbox/pair`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
  assert.equal(no.status, 403);
  assert.equal(no.headers.get("access-control-allow-origin"), null);
  const paired = await fetch(`${base}/api/news/inbox/pair`, { method: "POST", headers: { Origin: extension } });
  assert.equal(paired.headers.get("access-control-allow-origin"), extension);
  assert.deepEqual(knocks.map(([what]) => what), ["send", "pair", "pair"]);
});

// ---- short names ----

test("short names: generic endings and places dropped, everyday words never", () => {
  assert.deepEqual(shortNames("九阳股份"), ["九阳"]);
  assert.deepEqual(shortNames("证通电子"), ["证通"]);
  assert.deepEqual(shortNames("深圳华强"), ["华强"]);
  assert.deepEqual(shortNames("四川长虹"), ["长虹"]);
  assert.deepEqual(shortNames("襄阳轴承"), ["襄阳"]);
  assert.deepEqual(shortNames("粤宏远Ａ"), ["粤宏远"]);
  assert.deepEqual(shortNames("商业航天·大飞机"), ["商业航天", "大飞机"]);
  assert.deepEqual(shortNames("IT服务Ⅱ"), ["IT服务"]);
  assert.deepEqual(shortNames("量子科技"), ["量子"]);
  // What a rule would leave is an everyday word: no short name.
  assert.deepEqual(shortNames("上海电影"), []);
  assert.deepEqual(shortNames("创意信息"), []);
  assert.deepEqual(shortNames("阳光照明"), []);
  assert.deepEqual(shortNames("新华传媒"), []);
  assert.deepEqual(shortNames("寒武纪"), []);
});

test("the matcher: short names count, a short name two names share does not, the table adds its own", () => {
  const tracked = {
    symbols: [{ symbol: "sz002242", name: "九阳股份" }],
    words: ["神州数码", "神州信息", "常山北明", "证通电子", "国产算力"],
  };
  const match = buildMatcher(tracked);
  assert.deepEqual(match("九阳盘中直线跳水跌停"), { about: [{ symbol: "sz002242", name: "九阳股份" }], words: ["九阳股份"] });
  assert.deepEqual(match("证通这家伙老想占便宜").words, ["证通电子"]);
  assert.deepEqual(match("常山最有可能走强").words, ["常山北明"], "from the table");
  assert.deepEqual(match("神州今天也动了").words, [], "神州 is two stocks");
  assert.deepEqual(match("神州信息涨停").words, ["神州信息"], "the full name still counts");
  assert.deepEqual(matchFlash("央行逆回购", tracked), { about: [], words: [] });
  // The owner's own table.
  assert.deepEqual(buildMatcher(tracked, { "九阳股份": ["豆浆机"] })("豆浆机大涨").words, ["九阳股份"]);
});

test("settings: the owner's short names are added to the defaults; a bad table is reported", () => {
  const own = readSettings(storeOf({ "news-sources.json": { v: 1, aliases: { "神州数码": ["神码"], "常山北明": ["北明"] } } }));
  assert.deepEqual(own.aliases["神州数码"], ["神码"]);
  assert.deepEqual(own.aliases["常山北明"], ["常山", "北明"]);
  assert.equal(own.problem, null);
  assert.match(readSettings(storeOf({ "news-sources.json": { v: 1, aliases: { "神州数码": ["x"] } } })).problem, /内容不对/);
});

test("entries already kept are matched again with today's names and short names", async () => {
  const { service } = serviceWith({ at: "2026-12-09T03:30:00Z", fetchers: { flash: async () => [], tgb: async () => [] } });
  // Sent in before: names nothing tracked in full.
  await service.ingest({ v: 1, source: "tgb-follow", items: [
    { id: "105850001", author: "万战寻道", time: "2026-12-09 11:06:00", action: "reply", text: "上次华映盘中直线跳水跌停", thread: "回归日大修复", path: "/a/2xmD4EqOESs/105850001#105850001" },
    { id: "105850002", author: "万战寻道", time: "2026-12-09 11:07:00", action: "reply", text: "上午就这样了", thread: "华映科技的帖子", path: "/a/2xmD4EqOESs/105850002#105850002" },
  ] });
  const view = await service.view();
  const hit = view.items.find((item) => item.id === "kol:tgbf:105850001");
  assert.deepEqual(hit.about, [{ symbol: "sz000536", name: "华映科技" }], "华映 is 华映科技 (科技 dropped)");
  assert.deepEqual(hit.attention, ["华映科技"]);
  // A reply is matched on what it says, not on the thread it is in.
  assert.deepEqual(view.items.find((item) => item.id === "kol:tgbf:105850002").attention, []);
});

test("short names: not for news flashes, and not inside another company's name", () => {
  const tracked = { symbols: [], words: ["四川长虹", "常山北明", "证通电子"] };
  const post = buildMatcher(tracked);
  const flash = buildMatcher(tracked, undefined, { short: false });
  assert.deepEqual(post("量子科技概念反复走强 长虹美菱4连板").words, [], "长虹美菱 is another company");
  assert.deepEqual(post("长虹美菱涨停，长虹也跟了").words, ["四川长虹"], "a second 长虹 on its own still counts");
  assert.deepEqual(post("常山药业跌停").words, []);
  assert.deepEqual(flash("证通这家伙老想占便宜").words, [], "flashes match full names only");
  assert.deepEqual(flash("常山最有可能走强").words, ["常山北明"], "the table still counts in flashes");
  assert.deepEqual(flash("证通电子涨停").words, ["证通电子"]);
});

test("a flash kept under an older, looser match goes when it is fetched again and no longer matches", async () => {
  let round = 0;
  const { service, clock } = serviceWith({ fetchers: { tgb: async () => [], flash: async () => {
    round++;
    return [{ id: "flash:9", kind: "flash", source: "新浪7×24", time: "2026-12-08 09:35", title: round === 1 ? "量子科技走强" : "长虹美菱4连板", summary: "", text: round === 1 ? "量子科技走强" : "长虹美菱4连板", url: null, about: [] }];
  } } });
  assert.ok((await service.view()).items.some((item) => item.id === "flash:9"));
  clock.time = new Date(clock.time.getTime() + 2 * 60 * 1000);
  assert.ok(!(await service.view()).items.some((item) => item.id === "flash:9"));
});

// ---- what the security review asked for (2026-12-09) ----

test("only this repo's extension is answered: another extension gets no key, no pre-flight yes, no inbox", async (t) => {
  const knocks = [];
  const news = { view: async () => ({}), attentionFor: () => new Map(), inboxKey: () => "k".repeat(64),
    keyMatches: (given) => given === "k".repeat(64), ingest: async () => ({ received: 0, kept: 0 }), knock: (...args) => knocks.push(args) };
  const base = await startServer(t, { news, newsExtensionIds: ["d".repeat(32)] });
  const other = `chrome-extension://${"e".repeat(32)}`;
  const pair = await fetch(`${base}/api/news/inbox/pair`, { method: "POST", headers: { Origin: other } });
  assert.equal(pair.status, 403);
  assert.equal(pair.headers.get("access-control-allow-origin"), null);
  const pre = await fetch(`${base}/api/news/inbox`, { method: "OPTIONS", headers: { Origin: other } });
  assert.equal(pre.status, 403);
  const send = await fetch(`${base}/api/news/inbox`, { method: "POST", headers: { Origin: other, "Content-Type": "application/json", "X-News-Key": "k".repeat(64) }, body: "{}" });
  assert.equal(send.status, 403, "even with the right key");
  assert.deepEqual(knocks.map(([, said]) => said), [`被拒：来源是 ${other}`, "预检被拒：不是本仓库的扩展。", "被拒：不是本仓库的扩展。"]);
  const ours = await fetch(`${base}/api/news/inbox/pair`, { method: "POST", headers: { Origin: `chrome-extension://${"d".repeat(32)}` } });
  assert.equal(ours.status, 200);
});

test("the repo's extension id is the one Chrome gives the folder", async () => {
  const { unpackedExtensionId } = await import("../server.mjs");
  assert.equal(unpackedExtensionId("/Users/pan/Desktop/self-evolve/evolving-alpha/frontend/extension/tgb-follow"), "knddlmfapgpgfejckhjgfahlenicjjkd");
});

test("a pushed post timed in the future or more than a week back is not taken", () => {
  const now = new Date("2026-12-09T03:00:00Z"); // 11:00 Beijing
  const item = (id, time) => ({ id, author: "行者9966", time, action: "reply", text: "说了一句", path: `/a/2vZr67fd2Pj/${id}` });
  const kept = cleanPush({ v: 1, source: "tgb-follow", items: [
    item("1000001", "2026-12-09 11:05:00"), // five minutes ahead: a clock a little off
    item("1000002", "2026-12-09 11:30:00"), // half an hour ahead
    item("1000003", "2099-01-01 09:30:00"),
    item("1000004", "2026-12-01 10:00:00"), // eight days back
    item("1000005", "2026-12-03 10:00:00"),
  ] }, { now });
  assert.deepEqual(kept.map((entry) => entry.id), ["kol:tgbf:1000001", "kol:tgbf:1000005"]);
});

test("pushed posts are kept apart: they never crowd announcements out of the store", async () => {
  const { service, cache } = serviceWith({ at: "2026-12-09T03:00:00Z", fetchers: { flash: async () => [], tgb: async () => [] } });
  await service.view(); // the announcements are read and kept
  let n = 0;
  for (let round = 0; round < 3; round++) {
    const items = [];
    for (let i = 0; i < 60; i++, n++) items.push({ id: String(2000000 + n), author: "万战寻道", time: `2026-12-0${8 + (n % 2)} 10:${String(n % 60).padStart(2, "0")}:00`, action: "reply", text: `第 ${n} 条`, path: `/a/2xmD4EqOESs/${2000000 + n}` });
    await service.ingest({ v: 1, source: "tgb-follow", items });
  }
  const stored = cache.files["news.json"].items;
  assert.equal(stored.filter((item) => item.pushed).length, 150);
  assert.equal(stored.filter((item) => item.kind === "announcement").length, 2, "both announcements are still there");
});

// ---- Xueqiu, sent in by the extension from the owner's Chrome ----

const XQ = {
  v: 1,
  source: "xueqiu-follow",
  items: [
    { id: "420085087", uid: "1247347556", author: "大道无形我有型", time: "2026-12-07 11:53",
      text: "$贵州茅台(SH600519)$茅台静悄悄地又回到1500了？华映科技也看看。", summary: "", path: "/1247347556/420085087" },
    { id: "420341816", uid: "1247347556", author: "大道无形我有型", time: "2026-12-09 08:44",
      text: "也许车钥匙？", summary: "转 @慈爱的回报小乐手：段哥，您车上有放泡泡玛特吗", path: "/1247347556/420341816" },
    { id: "365686278", uid: "1247347556", author: "大道无形我有型", time: "2025-12-11 21:03", text: "置顶的旧帖", path: "/1247347556/365686278" },
    { id: "1", uid: "9999", author: "路人", time: "2026-12-09 08:00", text: "不在名单里的人", path: "/9999/1" },
    { id: "2", uid: "1247347556", author: "大道无形我有型", time: "2026-12-09 08:00", text: "链接是别处的", path: "https://evil.example/1247347556/2" },
    { id: "3", uid: "1247347556", author: "大道无形我有型", time: "2026-12-09 08:00", text: "编号和链接对不上", path: "/1247347556/4" },
    { id: "5", uid: "1102105103", author: "但斌", time: "2026-12-09 08:00", text: "作者和链接对不上", path: "/1247347556/5" },
  ],
};

test("xueqiuUid: the number in a Xueqiu author's profile address", () => {
  assert.equal(xueqiuUid({ platform: "雪球", homeUrl: "https://xueqiu.com/u/1247347556" }), "1247347556");
  assert.equal(xueqiuUid({ platform: "雪球", homeUrl: "https://www.xueqiu.com/u/1102105103/" }), "1102105103");
  assert.equal(xueqiuUid({ platform: "雪球", homeUrl: "https://xueqiu.com/danbin" }), null);
  assert.equal(xueqiuUid({ platform: "雪球", homeUrl: "https://evil.example/u/1" }), null);
  assert.equal(xueqiuUid({ platform: "淘股吧", homeUrl: "https://xueqiu.com/u/1" }), null);
  assert.equal(xueqiuUid({ platform: "雪球" }), null);
});

test("cleanPush, Xueqiu: only the followed authors, under the owner's name for them, with a Xueqiu link", () => {
  const entries = cleanPush(XQ, { now: new Date("2026-12-09T03:00:00Z") });
  assert.deepEqual(entries, [
    { id: "kol:xq:420085087", kind: "kol", source: "雪球·段永平", time: "2026-12-07 11:53",
      title: "$贵州茅台(SH600519)$茅台静悄悄地又回到1500了？华映科技也看看。", summary: "",
      url: "https://xueqiu.com/1247347556/420085087", about: [], author: "段永平", platform: "雪球", pushed: true },
    { id: "kol:xq:420341816", kind: "kol", source: "雪球·段永平", time: "2026-12-09 08:44",
      title: "也许车钥匙？", summary: "转 @慈爱的回报小乐手：段哥，您车上有放泡泡玛特吗",
      url: "https://xueqiu.com/1247347556/420341816", about: [], author: "段永平", platform: "雪球", pushed: true },
  ]);
  // The owner's own list decides who is followed.
  const mine = [{ id: "xq-someone", platform: "雪球", name: "某人", homeUrl: "https://xueqiu.com/u/9999" }];
  assert.deepEqual(cleanPush(XQ, { now: new Date("2026-12-09T03:00:00Z"), kols: mine }).map((entry) => [entry.id, entry.source]), [["kol:xq:1", "雪球·某人"]]);
  assert.throws(() => cleanPush({ v: 1, source: "xueqiu", items: [] }), RangeError);
  assert.throws(() => cleanPush({ v: 1, source: "xueqiu-follow", items: Array(61).fill({}) }), RangeError);
});

test("ingest, Xueqiu: the author's own row follows the deliveries; 我的关注's does not", async () => {
  const { service, clock, cache } = serviceWith({ at: "2026-12-09T03:00:00Z", phase: "post", fetchers: { flash: async () => [], tgb: async () => [] } });
  const rows = async () => Object.fromEntries((await service.view()).sources.map((row) => [row.label, row]));
  const before = await rows();
  assert.equal(before["雪球·段永平"].status, "off");
  assert.match(before["雪球·段永平"].reason, /^还没收到。工作台自己不抓雪球（有反爬验证）/);
  assert.equal(before["雪球·段永平"].homeUrl, "https://xueqiu.com/u/1247347556");

  assert.deepEqual(await service.ingest(XQ), { received: 7, kept: 2, tracked: true });
  const view = await service.view();
  const post = view.items.find((item) => item.id === "kol:xq:420085087");
  assert.equal(post.author, "段永平");
  assert.deepEqual(post.about, [{ symbol: "sz000536", name: "华映科技" }]);
  assert.deepEqual(post.attention, ["华映科技"], "a tracked stock it names is marked, nothing more");
  const after = await rows();
  assert.equal(after["雪球·段永平"].status, "ok");
  assert.match(after["雪球·段永平"].note, /Chrome 扩展/);
  assert.equal(after["雪球·但斌"].status, "off", "his page has not been sent");
  assert.equal(after["淘股吧·我的关注"].status, "idle");
  assert.equal(cache.files["news.json"].sources["kol:xq-duanyongping"].pushed, true);

  // An author the workbench does not follow: nothing kept, and the extension is told.
  assert.deepEqual(await service.ingest({ v: 1, source: "xueqiu-follow", items: [XQ.items[3]] }), { received: 1, kept: 0, tracked: false });
  // A followed author with nothing new this week is still heard from.
  assert.deepEqual(await service.ingest({ v: 1, source: "xueqiu-follow", items: [{ ...XQ.items[2], uid: "1102105103", path: "/1102105103/365686278" }] }), { received: 1, kept: 0, tracked: true });
  assert.equal((await rows())["雪球·但斌"].status, "ok");

  // Quiet for more than two reloads, at any hour: the row says so.
  clock.time = new Date(clock.time.getTime() + 80 * 60 * 1000);
  const quiet = (await rows())["雪球·段永平"];
  assert.equal(quiet.status, "failed");
  assert.match(quiet.reason, /^80 分钟没收到。看看 Chrome 里这位的雪球主页还开着。$/);
  clock.time = new Date(clock.time.getTime() + 5 * 60 * 60 * 1000);
  assert.match((await rows())["雪球·段永平"].reason, /^6 小时没收到/);
});

test("a Xueqiu author with no profile address is still listed as unreachable", async () => {
  const files = { "news-sources.json": { v: 1, kols: [{ id: "xq-x", platform: "雪球", name: "某人" }] } };
  const { service } = serviceWith({ files, fetchers: { flash: async () => [] } });
  const row = (await service.view()).sources.find((source) => source.label === "雪球·某人");
  assert.equal(row.status, "off");
  assert.match(row.reason, /主页地址/);
  assert.deepEqual(await service.ingest(XQ), { received: 7, kept: 0, tracked: false });
});

test("pushed posts are kept by site: a busy 我的关注 page does not crowd Xueqiu out", async () => {
  const { service, cache } = serviceWith({ at: "2026-12-09T03:00:00Z", fetchers: { flash: async () => [], tgb: async () => [] } });
  await service.ingest({ v: 1, source: "xueqiu-follow", items: [XQ.items[0]] });
  let n = 0;
  for (let round = 0; round < 3; round++) {
    const items = [];
    for (let i = 0; i < 60; i++, n++) items.push({ id: String(3000000 + n), author: "万战寻道", time: `2026-12-09 10:${String(n % 60).padStart(2, "0")}:00`, action: "reply", text: `第 ${n} 条`, path: `/a/2xmD4EqOESs/${3000000 + n}` });
    await service.ingest({ v: 1, source: "tgb-follow", items });
  }
  const stored = cache.files["news.json"].items;
  assert.equal(stored.filter((item) => item.pushed && item.platform === "淘股吧").length, 150);
  assert.ok(stored.some((item) => item.id === "kol:xq:420085087"), "older than all 180 Taoguba posts, and still kept");
});

test("the backup Chrome: its own row when the workbench runs with it, and an author's row says which way the posts came", async () => {
  const chrome = { state: { status: "off", at: null, lastOk: null, count: 0, reason: null } };
  const { service } = serviceWith({ at: "2026-12-09T03:00:00Z", fetchers: { flash: async () => [], tgb: async () => [] }, xueqiuChrome: () => chrome.state });
  const rows = async () => Object.fromEntries((await service.view()).sources.map((row) => [row.label, row]));
  let row = (await rows())["雪球·备用 Chrome"];
  assert.equal(row.status, "off");
  assert.match(row.reason, /scripts\/xueqiu-chrome\.sh/);
  chrome.state = { status: "failed", at: "2026-12-09T03:00:00.000Z", lastOk: null, count: 0, reason: "雪球回答 400。" };
  assert.equal((await rows())["雪球·备用 Chrome"].reason, "那个 Chrome 开着，但没读成：雪球回答 400。");
  chrome.state = { status: "ok", at: "2026-12-09T03:00:00.000Z", lastOk: "2026-12-09T03:00:00.000Z", count: 2, reason: null };
  assert.match((await rows())["雪球·备用 Chrome"].note, /上次留下 2 条/);
  await service.ingest({ v: 1, source: "xueqiu-follow", items: [XQ.items[1]] }, { via: "chrome" });
  assert.match((await rows())["雪球·段永平"].note, /^备用 Chrome/);
  await service.ingest({ v: 1, source: "xueqiu-follow", items: [XQ.items[1]] });
  assert.match((await rows())["雪球·段永平"].note, /^Chrome 扩展/);
});

test("without the backup Chrome there is no row for it", async () => {
  const { service } = serviceWith({ fetchers: { flash: async () => [] } });
  assert.equal((await service.view()).sources.some((row) => row.label === "雪球·备用 Chrome"), false);
});

test("kept: the entries already held, newest first, without asking any source or the tracked list", async () => {
  let trackedAsked = 0;
  const cache = storeOf();
  cache.writeJson("news.json", { v: 1, sources: {}, items: [
    { id: "flash:1", kind: "flash", source: "新浪7×24", time: "2026-12-08 09:50", title: "量子科技走强", summary: "", url: null, about: [] },
    { id: "kol:1", kind: "kol", source: "淘股吧·红姑", time: "2026-12-08 10:10", title: "帖子", summary: "", url: null, about: [] },
  ] });
  const refuse = async () => { throw new Error("no source is asked"); };
  const service = createNewsService({
    cache, store: storeOf(), now: () => new Date("2026-12-08T02:00:00Z"), getPhase: () => ({ phase: "mid" }),
    tracked: async () => { trackedAsked += 1; return { symbols: [], words: [] }; },
    fetchers: { announcements: refuse, flash: refuse, tgb: refuse, feed: refuse },
  });
  const kept = service.kept();
  assert.deepEqual(kept.map((item) => item.id), ["kol:1", "flash:1"]);
  kept[0].title = "改了";
  assert.equal(service.kept()[0].title, "帖子", "the copies are the caller's");
  assert.equal(trackedAsked, 0);
});

// ---- the service's own timer and the flash archive ----

const noKols = { tgb: async () => [], feed: async () => [] };

test("every flash read goes to the archive, kept or not", async () => {
  const added = [];
  const service = createNewsService({ cache: storeOf(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => ({ symbols: [], words: ["量子"], themes: [] }),
    archive: { add: (entries) => { added.push(...entries.map((e) => e.id)); return entries.length; } },
    fetchers: { ...noKols, flash: async () => [{ id: "f1", time: "2026-12-15 10:00", title: "量子大会开幕", summary: "" }, { id: "f2", time: "2026-12-15 10:01", title: "白酒走弱", summary: "" }], announcements: async () => [] } });
  await service.pull();
  assert.deepEqual(added, ["f1", "f2"]);
  assert.deepEqual(service.kept().map((item) => item.id), ["f1"]);
});

test("pull asks nothing a second time inside a source's interval, and never throws", async () => {
  let asks = 0;
  const service = createNewsService({ cache: storeOf(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => { throw new Error("名单读不了"); },
    fetchers: { ...noKols, flash: async () => { asks += 1; throw new Error("没回应"); }, announcements: async () => [] } });
  await service.pull();
  await service.pull();
  assert.equal(asks, 1);
});

test("a source's interval survives a restart: a new service on the same cache does not ask again", async () => {
  const cache = storeOf();
  let asks = 0;
  const build = () => createNewsService({ cache, store: null, now: () => new Date("2026-12-15T02:00:00Z"), getPhase: () => ({ phase: "mid" }),
    tracked: async () => ({ symbols: [], words: [], themes: [] }),
    fetchers: { ...noKols, flash: async () => { asks += 1; return []; }, announcements: async () => [] } });
  await build().pull();
  await build().pull();
  assert.equal(asks, 1);
});

test("an archive that throws does not stop the flash source", async () => {
  const service = createNewsService({ cache: storeOf(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => ({ symbols: [], words: ["量子"], themes: [] }),
    archive: { add: () => { throw new Error("坏了"); } },
    fetchers: { ...noKols, flash: async () => [{ id: "f1", time: "2026-12-15 10:00", title: "量子大会开幕", summary: "" }], announcements: async () => [] } });
  await service.pull();
  assert.deepEqual(service.kept().map((item) => item.id), ["f1"]);
});

test("the timer pulls at once, then every 5 minutes in the session and every 30 outside it; stop cancels", async () => {
  const delays = [];
  let run = null, phase = "mid";
  const service = createNewsService({ cache: storeOf(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => ({ symbols: [], words: [], themes: [] }), getPhase: () => ({ phase }),
    fetchers: { ...noKols, flash: async () => [], announcements: async () => [] },
    setTimer: (fn, ms) => { delays.push(ms); run = fn; return delays.length; }, clearTimer: () => { run = null; } });
  service.start();
  service.start();
  assert.deepEqual(delays, [0], "started once");
  await run();
  assert.deepEqual(delays, [0, 300_000]);
  phase = "post";
  await run();
  assert.deepEqual(delays, [0, 300_000, 1_800_000]);
  service.stop();
  assert.equal(run, null);
});

// ---- the flash archive joins up with the pull before ----

import { createFlashArchive } from "../flash-archive.mjs";
import { fetchFlash } from "../news-sources.mjs";

const archiveStore = () => {
  const files = new Map();
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback),
    writeJson: (name, value) => { files.set(name, structuredClone(value)); },
    names: (prefix) => [...files.keys()].filter((name) => name.startsWith(prefix)).sort() };
};
const headline = (n) => ({ id: `flash:${n}`, kind: "flash", source: "新浪7×24", time: `2026-12-15 ${String(10 + Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`, title: `标题${n}`, summary: "", text: `标题${n}`, url: null, about: [] });
// A feed of headlines 1..top, newest first, 50 a page, as Sina pages it.
const feedOf = (state, asked, failOn = () => false) => async ({ page = 1 } = {}) => {
  asked.push(page);
  if (failOn(page)) throw new Error("快讯数据源暂不可用。");
  const out = [];
  for (let n = state.top - (page - 1) * 50; n > state.top - page * 50 && n >= 1; n--) out.push(headline(n));
  return out;
};
function archiving({ top, kept = [], failOn, pages } = {}) {
  const store = archiveStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T04:00:00Z") });
  archive.add(kept.map(headline));
  const state = { top }, asked = [], logs = [];
  const clock = { time: new Date("2026-12-15T04:00:00Z") };
  const service = createNewsService({
    cache: storeOf(), store: null, now: () => clock.time, getPhase: () => ({ phase: "mid" }), archive, log: (line) => logs.push(line),
    tracked: async () => ({ symbols: [], words: ["标题120"], themes: [] }),
    fetchers: { flash: feedOf(state, asked, failOn), announcements: async () => [], tgb: async () => [], feed: async () => [] },
    ...(pages ? { maxFlashPages: pages } : {}),
  });
  const ids = () => archive.latest().map((item) => Number(item.id.slice(6))).sort((a, b) => a - b);
  const next = async (minutes = 2) => { clock.time = new Date(clock.time.getTime() + minutes * 60_000); asked.length = 0; await service.pull(); };
  return { service, archive, state, asked, logs, ids, next };
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("fetchFlash asks for the page it is told to, the first by default", async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ result: { data: { feed: { list: [] } } } }), { headers: { "content-type": "application/json" } }); };
  await fetchFlash({ fetchImpl });
  await fetchFlash({ fetchImpl, page: 3 });
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "3"]);
  await assert.rejects(() => fetchFlash({ fetchImpl, page: 0 }), RangeError);
});

test("a pull reaches back page by page until it joins up with what the archive held", async () => {
  // Kept up to headline 100; since then 150 more came: three pages of fifty and one that reaches the kept ones.
  const { service, asked, ids } = archiving({ top: 250, kept: range(51, 100) });
  await service.pull();
  assert.deepEqual(asked, [1, 2, 3, 4]);
  assert.deepEqual(ids(), range(51, 250), "nothing between is missing");
  assert.deepEqual(service.kept().map((item) => item.id), ["flash:120"], "the tab keeps what names a tracked word, from an older page too");
});

test("a pull whose first page already reaches the kept headlines asks one page; an empty archive has nothing to join", async () => {
  const joined = archiving({ top: 130, kept: range(51, 100) });
  await joined.service.pull();
  assert.deepEqual(joined.asked, [1]);
  assert.deepEqual(joined.ids(), range(51, 130));
  const fresh = archiving({ top: 500 });
  await fresh.service.pull();
  assert.deepEqual(fresh.asked, [1]);
  assert.deepEqual(fresh.ids(), range(451, 500));
});

test("after a pull that joined, the next reaches back only to that pull", async () => {
  const { service, state, asked, ids, next } = archiving({ top: 130, kept: range(51, 100) });
  await service.pull();
  state.top = 250; // 120 more by the next pull
  await next();
  assert.deepEqual(asked, [1, 2, 3], "to headline 130, not to 100");
  assert.deepEqual(ids(), range(51, 250));
});

test("an older page that does not come keeps what came and the tab working; the next pull reaches back again", async () => {
  let down = true;
  const { service, asked, ids, next } = archiving({ top: 250, kept: range(51, 100), failOn: (page) => down && page === 3 });
  await service.pull();
  assert.deepEqual(asked, [1, 2, 3]);
  assert.deepEqual(ids(), [...range(51, 100), ...range(151, 250)], "a hole of fifty for now");
  assert.deepEqual((await service.view()).sources.find((row) => row.id === "flash").status, "ok", "the first page came: the source is fine");
  down = false;
  await next();
  assert.deepEqual(asked, [1, 2, 3, 4], "back to headline 100 again, though 250 is kept");
  assert.deepEqual(ids(), range(51, 250), "the hole is filled");
});

test("a gap longer than the pages a pull may ask is given up on, said once, and not reached for again", async () => {
  const { service, asked, logs, ids, next } = archiving({ top: 1000, kept: range(51, 100), pages: 3 });
  await service.pull();
  assert.deepEqual(asked, [1, 2, 3]);
  assert.deepEqual(ids(), [...range(51, 100), ...range(851, 1000)]);
  assert.deepEqual(logs, ["快讯存档没接上：往前翻了 3 页还没到上次存的那条，中间的没有存下。"]);
  await next();
  assert.deepEqual(asked, [1]);
  assert.equal(logs.length, 1);
});

test("a first page that fails is a failed source as before, and asks no other page", async () => {
  const { service, asked } = archiving({ top: 250, kept: range(51, 100), failOn: (page) => page === 1 });
  await service.pull();
  assert.deepEqual(asked, [1]);
  assert.equal((await service.view()).sources.find((row) => row.id === "flash").status, "failed");
});

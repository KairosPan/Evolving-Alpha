import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

// The extension's feed.js is a classic script; it is loaded the way Chrome loads it.
async function feed() {
  const source = await readFile(new URL("../extension/tgb-follow/feed.js", import.meta.url), "utf8");
  const context = {};
  context.globalThis = context;
  runInNewContext(source, context);
  return context.lunhuiFeed;
}
const at = (beijing) => new Date(`${beijing}+08:00`);

test("the page is reloaded every five minutes in trading hours, Beijing time, and left alone otherwise", async () => {
  const { nextLook } = await feed();
  assert.equal(nextLook(at("2026-12-09T09:10:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T11:35:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T12:00:00")), null, "lunch");
  assert.equal(nextLook(at("2026-12-09T14:59:00")), 300000);
  assert.equal(nextLook(at("2026-12-09T15:06:00")), null);
  assert.equal(nextLook(at("2026-12-09T08:40:00")), null);
  assert.equal(nextLook(at("2026-12-12T10:00:00")), null, "Saturday");
});

test("the manifest reads one Taoguba page and Xueqiu profile pages, and talks only to this machine", async () => {
  const manifest = JSON.parse(await readFile(new URL("../extension/tgb-follow/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.content_scripts.map((script) => script.matches), [
    ["https://www.tgb.cn/user/getMoreListAction*"],
    ["https://xueqiu.com/u/*", "https://www.xueqiu.com/u/*"],
  ]);
  assert.deepEqual(manifest.content_scripts[1].js, ["xueqiu.js", "xueqiu-content.js"]);
});

// ---- Xueqiu ----

async function xueqiu() {
  const source = await readFile(new URL("../extension/tgb-follow/xueqiu.js", import.meta.url), "utf8");
  const context = {};
  context.globalThis = context;
  runInNewContext(source, context);
  return context.lunhuiXueqiu;
}
// What the page would show at this computer's clock, to Beijing time: the tests hold in any time zone.
const two = (n) => String(n).padStart(2, "0");
function beijingOf(year, month, day, hour, minute) {
  const d = new Date(new Date(year, month - 1, day, hour, minute).getTime() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

test("xueqiu: every way the page writes a time becomes Beijing time", async () => {
  const { timeOf } = await xueqiu();
  const now = new Date(2026, 11, 9, 0, 9, 53); // this computer's clock
  assert.equal(timeOf("2025-12-11 21:03· 来自iPhone", now), beijingOf(2025, 12, 11, 21, 3));
  assert.equal(timeOf("昨天 22:57· 来自iPhone", now), beijingOf(2026, 12, 8, 22, 57));
  assert.equal(timeOf("今天 00:05", now), beijingOf(2026, 12, 9, 0, 5));
  assert.equal(timeOf("12-07 21:21· 来自雪球", now), beijingOf(2026, 12, 7, 21, 21));
  assert.equal(timeOf("修改于12-07 22:39· 来自iPhone", now), beijingOf(2026, 12, 7, 22, 39));
  assert.equal(timeOf("12-30 10:00", now), beijingOf(2025, 12, 30, 10, 0), "a date ahead of now is last year's");
  assert.equal(timeOf("5分钟前", now), beijingOf(2026, 12, 9, 0, 4));
  assert.equal(timeOf("2小时前", now), beijingOf(2026, 12, 8, 22, 9));
  assert.equal(timeOf("刚刚", now), beijingOf(2026, 12, 9, 0, 9));
  assert.equal(timeOf("上周", now), null);
  assert.equal(timeOf("", now), null);
  // On a Beijing clock the page's time is the time.
  if (new Date(2026, 11, 9).getTimezoneOffset() === -480) assert.equal(timeOf("昨天 22:57", now), "2026-12-08 22:57");
});

test("xueqiu: the author's number comes from a profile address and nothing else", async () => {
  const { pageUid, nextLook } = await xueqiu();
  assert.equal(pageUid("/u/1247347556"), "1247347556");
  assert.equal(pageUid("/u/1247347556/"), "1247347556");
  assert.equal(pageUid("/danbin"), null);
  assert.equal(pageUid("/u/abc"), null);
  assert.equal(pageUid("/1247347556/420341816"), null);
  assert.equal(nextLook(), 30 * 60 * 1000, "half an hour, slower than Taoguba's five minutes");
});

// A stand-in for the page: each element answers the few selectors the reader asks.
const el = (textContent, parts = {}, attrs = {}) => ({
  textContent,
  querySelector: (selector) => parts[selector] ?? null,
  getAttribute: (name) => attrs[name] ?? null,
});
function article({ href, shown = "昨天 22:57", name = "大道无形我有型", headline, body, forward }) {
  const own = el("", {
    ...(headline ? { ".timeline__item__title": el(headline) } : {}),
    ...(body ? { ".content--description > div": el(body) } : {}),
  });
  return el("", {
    "a.date-and-source": el(`${shown}· 来自iPhone`, {}, { href }),
    ".timeline__item__info .user-name": el(name),
    ".timeline__item__content": own,
    ...(forward ? { ".timeline__item__forward": el("", {
      ".user-name": el(forward.name),
      ...(forward.title ? { ".timeline__item__forward__title": el(forward.title) } : {}),
      ".content--description": el(forward.text ?? ""),
    }) } : {}),
  });
}

test("xueqiu: the profile page's posts, the author's own only, with what was forwarded as the summary", async () => {
  const { readProfile } = await xueqiu();
  const now = new Date(2026, 11, 9, 0, 9, 53);
  const page = { querySelectorAll: (selector) => (selector === "article.timeline__item" ? [
    article({ href: "/1247347556/420085087", body: "$贵州茅台(SH600519)$茅台静悄悄地又回到1500了？  有点意思。" }),
    article({ href: "/1247347556/420341816", body: "也许车钥匙？", forward: { name: "@慈爱的回报小乐手", text: "段哥，您车上有放泡泡玛特吗" } }),
    article({ href: "/1247347556/419989532", forward: { name: "@乡巴佬的思考", title: "每周一信之2009年", text: "正文" } }),
    article({ href: "/1247347556/420143591", headline: "港湾观点︱2026年11月：置身市外", body: "作者：东方港湾黄海平" }),
    article({ href: "/9999/420000000", body: "别人的帖子" }),
    article({ href: "https://evil.example/1247347556/1", body: "链接不对" }),
    article({ href: "/1247347556/420000001", shown: "上周", body: "时间读不出" }),
    article({ href: "/1247347556/420000002" }),
    article({ href: "/1247347556/420000003", body: "长".repeat(500) }),
  ] : []) };
  const items = readProfile(page, { uid: "1247347556", now });
  assert.deepEqual([...items].map((item) => item.id), ["420085087", "420341816", "419989532", "420143591", "420000003"]);
  assert.deepEqual({ ...items[0] }, {
    id: "420085087", uid: "1247347556", author: "大道无形我有型", time: beijingOf(2026, 12, 8, 22, 57),
    text: "$贵州茅台(SH600519)$茅台静悄悄地又回到1500了？ 有点意思。", summary: "", path: "/1247347556/420085087",
  });
  assert.equal(items[1].summary, "转 @慈爱的回报小乐手：段哥，您车上有放泡泡玛特吗");
  assert.equal(items[2].text, "转发");
  assert.equal(items[2].summary, "转 @乡巴佬的思考：每周一信之2009年");
  assert.equal(items[3].text, "港湾观点︱2026年11月：置身市外");
  assert.equal(items[3].summary, "作者：东方港湾黄海平");
  assert.equal(items[4].text.length, 200);
  assert.equal(readProfile(page, { now }).length, 0, "no author number, nothing read");
});

test("xueqiu: the timeline Xueqiu answers, the author's own posts only, tags and entities turned to text", async () => {
  const { readStatuses, plain } = await xueqiu();
  const at = Date.UTC(2026, 11, 9, 0, 44); // 08:44 Beijing
  const user = { screen_name: "大道无形我有型" };
  const data = { statuses: [
    { id: 420341816, user_id: 1247347556, created_at: at, title: "", description: "也许车钥匙？", user,
      retweeted_status: { user: { screen_name: "慈爱的回报小乐手" }, title: "", description: '<a href="https://xueqiu.com/n/x">@大道无形我有型</a> 段哥，您车上有放泡泡玛特' } },
    { id: 420143591, user_id: 1247347556, created_at: at, title: "港湾观点︱置身市外", description: "作者：东方港湾&amp;黄海平<br/>第二行", user },
    { id: 1, user_id: 9999, created_at: at, description: "别人的", user },
    { id: "x1", user_id: 1247347556, created_at: at, description: "编号不对", user },
    { id: 2, user_id: 1247347556, created_at: "昨天", description: "时间不对", user },
    { id: 3, user_id: 1247347556, created_at: at, description: "", user },
    { id: 4, user_id: 1247347556, created_at: at, description: "没有作者" },
  ] };
  const items = readStatuses(data, { uid: "1247347556" });
  assert.deepEqual([...items].map((item) => item.id), ["420341816", "420143591"]);
  assert.deepEqual({ ...items[0] }, {
    id: "420341816", uid: "1247347556", author: "大道无形我有型", time: "2026-12-09 08:44",
    text: "也许车钥匙？", summary: "转 慈爱的回报小乐手：@大道无形我有型 段哥，您车上有放泡泡玛特", path: "/1247347556/420341816",
  });
  assert.equal(items[1].text, "港湾观点︱置身市外");
  assert.equal(items[1].summary, "作者：东方港湾&黄海平 第二行");
  assert.equal(readStatuses(data, {}).length, 0, "no author number, nothing read");
  assert.equal(readStatuses({ nope: 1 }, { uid: "1247347556" }).length, 0);
  assert.equal(plain("a <b>bold</b> &lt;tag&gt; <unclosed"), "a bold <tag>");
  assert.equal(plain("<".repeat(50000)).length, 0, "a long run of < is read in one pass");
});

test("xueqiu: the timeline is asked for once, the way the page asks, and a bad answer is an error", async () => {
  const { readTimeline } = await xueqiu();
  const asked = [];
  const answer = (status, body) => async (url) => { asked.push(url); return { ok: status === 200, status, json: async () => body }; };
  const items = await readTimeline("1247347556", answer(200, { statuses: [{ id: 5, user_id: 1247347556, created_at: Date.UTC(2026, 11, 9), description: "帖子", user: { screen_name: "段" } }] }));
  assert.deepEqual(asked, ["/v4/statuses/user_timeline.json?page=1&user_id=1247347556"]);
  assert.equal(items.length, 1);
  await assert.rejects(readTimeline("1247347556", answer(400, {})), /雪球回答 400/);
  await assert.rejects(readTimeline("1247347556", answer(200, { error_description: "要登录" })), /没有帖子列表/);
  await assert.rejects(readTimeline("../evil", answer(200, {})), /号码/);
  assert.equal(asked.length, 3, "a bad number is never asked for");
});

test("the background listens to its own two pages only, and sends each under its own name", async () => {
  const source = await readFile(new URL("../extension/tgb-follow/background.js", import.meta.url), "utf8");
  let listener;
  const sent = [];
  const saved = { key: "a".repeat(64) };
  const context = {
    chrome: {
      runtime: { id: "me", onMessage: { addListener: (fn) => { listener = fn; } } },
      storage: { local: { get: async () => ({ ...saved }), set: async (values) => Object.assign(saved, values) } },
    },
    fetch: async (url, options) => {
      sent.push({ url, body: JSON.parse(options.body), key: options.headers["X-News-Key"] });
      const tracked = !options.body.includes("/9999/");
      return { ok: true, status: 200, json: async () => ({ received: 1, kept: tracked ? 1 : 0, ...(options.body.includes("xueqiu") ? { tracked } : {}) }) };
    },
  };
  runInNewContext(source, context);
  const ask = (message, sender) => new Promise((resolve) => { if (listener(message, sender, resolve) !== true) resolve(undefined); });
  const item = { id: "1", uid: "1247347556", path: "/1247347556/1" };
  const ok = await ask({ type: "xueqiu", items: [item] }, { id: "me", url: "https://www.xueqiu.com/u/1247347556" });
  assert.equal(ok.ok, true);
  assert.equal(ok.message, "雪球：送到了 1 条。");
  assert.deepEqual(sent[0], { url: "http://127.0.0.1:4174/api/news/inbox", body: { v: 1, source: "xueqiu-follow", items: [item] }, key: "a".repeat(64) });
  const other = await ask({ type: "xueqiu", items: [{ id: "2", uid: "9999", path: "/9999/2" }] }, { id: "me", url: "https://xueqiu.com/u/9999" });
  assert.equal(other.tracked, false, "the page is told the workbench does not follow this author");
  const tgb = await ask({ type: "feed", items: [{ id: "3" }] }, { id: "me", url: "https://www.tgb.cn/user/getMoreListAction" });
  assert.equal(tgb.message, "淘股吧：送到了 1 条。");
  assert.equal(sent[2].body.source, "tgb-follow");
  // Another page, another extension, or one page's message from the other page: not listened to.
  assert.equal(await ask({ type: "xueqiu", items: [item] }, { id: "me", url: "https://xueqiu.com/" }), undefined);
  assert.equal(await ask({ type: "xueqiu", items: [item] }, { id: "me", url: "https://xueqiu.com.evil.example/u/1" }), undefined);
  assert.equal(await ask({ type: "xueqiu", items: [item] }, { id: "other", url: "https://xueqiu.com/u/1247347556" }), undefined);
  assert.equal(await ask({ type: "feed", items: [item] }, { id: "me", url: "https://xueqiu.com/u/1247347556" }), undefined);
  assert.equal(await ask({ type: "xueqiu", items: [item] }, { id: "me", url: "https://www.tgb.cn/user/getMoreListAction" }), undefined);
  assert.equal(sent.length, 3);
});

test("the 淘股吧 page opened outside trading hours keeps looking at the clock and reloads once the session is on", async () => {
  const source = await readFile(new URL("../extension/tgb-follow/content.js", import.meta.url), "utf8");
  const feedSource = await readFile(new URL("../extension/tgb-follow/feed.js", import.meta.url), "utf8");
  // A fake page and clock: lunch break first, then the afternoon session.
  let clock = new Date("2026-12-09T12:07:00+08:00");
  const timers = [];
  let reloads = 0;
  const context = {
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock.getTime(); } },
    setTimeout: (fn, ms) => timers.push({ fn, at: clock.getTime() + ms }),
    document: { documentElement: { dataset: {} }, activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
    location: { reload: () => { reloads++; } },
    chrome: { runtime: { sendMessage: async () => ({ ok: true, message: "送到了 0 条。" }) } },
    Promise,
  };
  context.globalThis = context;
  runInNewContext(feedSource, context);
  runInNewContext(source, context);
  // Run timers in time order up to `until`, moving the clock.
  const runUntil = async (until) => {
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > until.getTime()) break;
      const next = timers.shift();
      clock = new Date(next.at);
      next.fn();
    }
    clock = until;
  };
  await runUntil(new Date("2026-12-09T12:50:00+08:00"));
  assert.equal(reloads, 0, "no reload in the lunch break");
  await runUntil(new Date("2026-12-09T13:06:00+08:00"));
  assert.ok(reloads >= 1, "reloading again in the afternoon session");
});

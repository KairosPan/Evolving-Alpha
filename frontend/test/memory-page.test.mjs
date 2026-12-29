import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryPage, memoryPageHtml, parseMemorySub } from "../memory-page.js";
import { ANY_STAGE, MEMORY_STAGES } from "../mode-words.js";

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
const part = (html, re) => re.exec(html)?.[0] ?? "";
const EVIL = '<b>"&</b>';
const EVIL_OUT = "&lt;b&gt;&quot;&amp;&lt;/b&gt;";

// A MemoryView as memory-service.mjs builds it, written by hand.
const VIEW = {
  servedAt: "2026-12-09T06:00:00.000Z",
  stages: [...MEMORY_STAGES],
  kinds: [["see", "看什么"], ["do", "做什么"], ["dont", "别做什么"], ["case", "书里的例子"]],
  totals: { paragraphs: 12, inApp: 3, left: 9 },
  chapters: [
    { id: "big-cycle", name: "大周期", total: 4, inApp: 1, left: 3, places: ["模式栏"], carded: false, reviewedOn: null },
    { id: "emotion-cycle", name: "情绪周期", total: 6, inApp: 2, left: 4, places: ["模式栏", "复盘栏"], carded: true, reviewedOn: null },
    { id: "kuihua", name: "葵花宝典", total: 2, inApp: 0, left: 2, places: [], carded: true, reviewedOn: "2026-12-10" },
  ],
  cards: [
    { id: "retreat-see", chapter: "emotion-cycle", text: "退潮看高标断板", kind: "see", stages: ["退潮"], sources: [{ id: "P0374", text: "原文甲" }, { id: "P0380", text: "原文乙" }] },
    { id: "retreat-dont", chapter: "emotion-cycle", text: "退潮别接力", kind: "dont", stages: ["退潮"], sources: [{ id: "P0390", text: "原文丙" }] },
    { id: "retreat-case", chapter: "emotion-cycle", text: "Alpha 例子", kind: "case", stages: ["退潮", "修复"], sources: [{ id: "P0400", text: "原文丁" }] },
    { id: "start-do", chapter: "kuihua", text: "启动日做首板", kind: "do", stages: ["启动"], sources: [{ id: "P0500", text: "原文戊" }] },
  ],
  paragraphs: [
    { id: "P0020", chapter: "big-cycle", text: "大周期原文 ALPHA 一" },
    { id: "P0021", chapter: "big-cycle", text: "大周期原文二" },
    { id: "P0022", chapter: "big-cycle", text: "大周期原文三" },
  ],
  inAppNotes: { 退潮: "这个阶段书里有 2 段已经做进模式栏，不在这里重复：P0300、P0301。" },
  rules: [
    { id: "r2", recordedAt: "2026-12-09T02:00:00.000Z", text: "修复只接在退潮后", stages: ["退潮", "修复"], by: "owner", note: null },
    { id: "r1", recordedAt: "2026-12-05T17:00:00.000Z", text: "复盘先找最热题材", stages: [ANY_STAGE], by: "claude", note: "2026-12-06 你纠正复盘时说的" },
  ],
  damagedLines: 0,
  problems: [],
};
const ui = (over = {}) => ({
  route: { page: "stage", stage: null }, today: "退潮", open: new Set(), query: "", chapter: null,
  draft: { text: "", stage: "" }, armed: null, busy: false, note: null, failed: false, ...over,
});
const stageLinks = (html) => [...html.matchAll(/<a href="#memory\/stage\/([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g)]
  .map((m) => ({ stage: decodeURIComponent(m[1]), current: /aria-current="page"/.test(m[2]), label: text(m[3]) }));
const groups = (html) => [...html.matchAll(/<section class="mem-group"><h2>([^<]+)<\/h2>([\s\S]*?)<\/section>/g)].map((m) => [m[1], m[2]]);

test("parseMemorySub", () => {
  assert.deepEqual(parseMemorySub(null), { page: "stage", stage: null });
  assert.deepEqual(parseMemorySub("book"), { page: "book", stage: null });
  assert.deepEqual(parseMemorySub("mine"), { page: "mine", stage: null });
  assert.deepEqual(parseMemorySub(`stage/${encodeURIComponent("退潮")}`), { page: "stage", stage: "退潮" });
  assert.deepEqual(parseMemorySub("stage/退潮"), { page: "stage", stage: "退潮" }, "an already decoded name works too");
  assert.deepEqual(parseMemorySub(`stage/${encodeURIComponent(ANY_STAGE)}`), { page: "stage", stage: ANY_STAGE });
});

test("a stage the route cannot name falls back to the default, without throwing", () => {
  for (const sub of ["stage/%E0", "stage/不存在", "stage/", "whatever", "stage", "book/x"]) assert.deepEqual(parseMemorySub(sub), { page: "stage", stage: null }, sub);
});

test("the sub-page nav marks where you are", () => {
  const nav = (route) => [...memoryPageHtml(VIEW, ui({ route })).matchAll(/<nav class="wb-subnav"[\s\S]*?<\/nav>/g)][0][0];
  assert.match(nav({ page: "stage", stage: null }), /<a href="#memory" aria-current="page">按阶段<\/a><a href="#memory\/judge">怎么判<\/a><a href="#memory\/book">全书<\/a><a href="#memory\/mine">你定的<\/a>/);
  assert.match(nav({ page: "judge", stage: null, judgment: null, gaps: false }), /<a href="#memory\/judge" aria-current="page">怎么判<\/a>/);
  assert.match(nav({ page: "book", stage: null }), /<a href="#memory\/book" aria-current="page">全书<\/a>/);
  assert.match(nav({ page: "mine", stage: null }), /<a href="#memory\/mine" aria-current="page">你定的<\/a>/);
});

test("the stage page opens on today's stage and marks it", () => {
  const html = memoryPageHtml(VIEW, ui());
  const links = stageLinks(html);
  assert.deepEqual(links.map((l) => l.stage), [...MEMORY_STAGES]);
  assert.deepEqual(links.filter((l) => l.current).map((l) => l.stage), ["退潮"]);
  assert.equal(links.find((l) => l.stage === "退潮").label, "退潮 今天");
  assert.equal(links.filter((l) => /今天/.test(l.label)).length, 1);
  assert.match(html, /<h1 class="mem-stage">退潮<\/h1>/);
  // 3 cards and 1 rule are marked 退潮
  assert.match(text(html), /今天的模式是退潮。书里和你自己关于退潮记着 4 条。/);
  // Another stage chosen by the route: no 今天的模式是 sentence, 今天 stays on 退潮.
  const other = memoryPageHtml(VIEW, ui({ route: { page: "stage", stage: "启动" } }));
  assert.match(other, /<h1 class="mem-stage">启动<\/h1>/);
  assert.match(text(other), /书里和你自己关于启动记着 1 条。/);
  assert.doesNotMatch(text(other), /今天的模式是/);
  assert.equal(stageLinks(other).find((l) => l.stage === "退潮").label, "退潮 今天");
  assert.deepEqual(stageLinks(other).filter((l) => l.current).map((l) => l.stage), ["启动"]);
});

test("today not among the ten (未知, null): 不分阶段, no 今天", () => {
  for (const today of ["未知", null]) {
    const html = memoryPageHtml(VIEW, ui({ today }));
    assert.match(html, new RegExp(`<h1 class="mem-stage">${ANY_STAGE}</h1>`));
    assert.match(text(html), /不分阶段的，书里和你自己记着 1 条。/);
    assert.doesNotMatch(text(html), /今天/);
    assert.deepEqual(stageLinks(html).filter((l) => l.current).map((l) => l.stage), [ANY_STAGE]);
  }
});

test("the owner's rules come first, then 看什么, 做什么, 别做什么, 书里的例子; empty groups are left out", () => {
  const found = groups(memoryPageHtml(VIEW, ui()));
  assert.deepEqual(found.map(([name]) => name), ["你定的", "看什么", "别做什么", "书里的例子"]);
  assert.match(text(found[0][1]), /修复只接在退潮后 你记的 · 12-09/);
  assert.match(text(found[1][1]), /退潮看高标断板 原文 P0374、P0380/);
  // 不分阶段's rules only show under 不分阶段.
  assert.doesNotMatch(memoryPageHtml(VIEW, ui()), /复盘先找最热题材/);
  const any = groups(memoryPageHtml(VIEW, ui({ today: null })));
  assert.deepEqual(any.map(([name]) => name), ["你定的"]);
  assert.match(text(any[0][1]), /复盘先找最热题材 Claude 替你记的 · 12-06/);
  // A stage with nothing.
  const empty = memoryPageHtml(VIEW, ui({ route: { page: "stage", stage: "高潮" } }));
  assert.deepEqual(groups(empty), []);
  assert.match(text(empty), /这个阶段还没有记什么。/);
});

test("the caveat is always there; the unreviewed note only for cards of an unreviewed chapter", () => {
  const caveat = "书里的话没有检验过，不是系统给的买卖建议。";
  const unreviewed = "这一章的卡片还没经你核对。";
  const retreat = memoryPageHtml(VIEW, ui());
  assert.ok(retreat.includes(caveat));
  assert.ok(retreat.includes(unreviewed));
  assert.ok(retreat.includes(VIEW.inAppNotes["退潮"]));
  // The order under the heading: the in-app note, the caveat, the unreviewed note.
  const order = [VIEW.inAppNotes["退潮"], caveat, unreviewed].map((s) => retreat.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const start = memoryPageHtml(VIEW, ui({ route: { page: "stage", stage: "启动" } }));
  assert.ok(start.includes(caveat));
  assert.ok(!start.includes(unreviewed), "葵花宝典 has been reviewed");
  assert.ok(!start.includes("这个阶段书里有"), "no in-app note for 启动");
  const empty = memoryPageHtml(VIEW, ui({ route: { page: "stage", stage: "高潮" } }));
  assert.ok(empty.includes(caveat));
  assert.ok(!empty.includes(unreviewed));
});

test("an opened source shows each paragraph with its id", () => {
  const closed = memoryPageHtml(VIEW, ui());
  assert.match(closed, /<button type="button" class="mem-src" data-memory="open" data-key="card:retreat-see" aria-expanded="false">原文 P0374、P0380<\/button>/);
  assert.doesNotMatch(closed, /原文甲/);
  const open = memoryPageHtml(VIEW, ui({ open: new Set(["card:retreat-see", "rule:r2"]) }));
  assert.match(open, /data-key="card:retreat-see" aria-expanded="true"/);
  assert.match(open, /<p>P0374　原文甲<\/p><p>P0380　原文乙<\/p>/);
  assert.doesNotMatch(open, /原文丙/, "only the opened one");
  assert.match(text(open), /你 12-09 记的。没有写来历。/);
  const any = memoryPageHtml(VIEW, ui({ today: null, open: new Set(["rule:r1"]) }));
  assert.match(text(any), /Claude 替你 12-06 记的。2026-12-06 你纠正复盘时说的/);
});

test("owner text is escaped everywhere", () => {
  const view = { ...VIEW, rules: [{ id: 'x"y', recordedAt: "2026-12-09T02:00:00.000Z", text: EVIL, stages: ["退潮"], by: "owner", note: EVIL }] };
  const stage = memoryPageHtml(view, ui({ open: new Set(['rule:x"y']) }));
  assert.ok(!stage.includes(EVIL));
  assert.equal(stage.split(EVIL_OUT).length - 1, 2, "the text and its note");
  const mine = memoryPageHtml(view, ui({ route: { page: "mine", stage: null } }));
  assert.ok(!mine.includes(EVIL));
  assert.equal(mine.split(EVIL_OUT).length - 1, 2);
  assert.match(mine, /data-id="x&quot;y"/);
  const draft = memoryPageHtml(view, ui({ draft: { text: "</textarea>" + EVIL, stage: "" } }));
  assert.match(draft, /<textarea id="memory-text"[^>]*>&lt;\/textarea&gt;&lt;b&gt;/);
  const search = memoryPageHtml(view, ui({ query: EVIL, route: { page: "book", stage: null } }));
  assert.match(search, /<input id="memory-search"[^>]*value="&lt;b&gt;&quot;&amp;&lt;\/b&gt;"/);
});

test("the record box: a textarea, a select of the ten stages preset by the page, and 记下", () => {
  const select = (html) => part(html, /<select id="memory-stage"[\s\S]*?<\/select>/);
  const chosen = (html) => [...select(html).matchAll(/<option value="([^"]*)"( selected)?>/g)].filter((m) => m[2]).map((m) => m[1]);
  const html = memoryPageHtml(VIEW, ui());
  assert.match(html, /<textarea id="memory-text"/);
  assert.equal([...select(html).matchAll(/<option /g)].length, 10);
  assert.deepEqual(chosen(html), ["退潮"]);
  assert.deepEqual(chosen(memoryPageHtml(VIEW, ui({ route: { page: "mine", stage: null } }))), [ANY_STAGE]);
  assert.deepEqual(chosen(memoryPageHtml(VIEW, ui({ draft: { text: "", stage: "高潮" } }))), ["高潮"], "the owner's own choice stands");
  assert.match(html, /<button type="button" class="wb-btn" data-memory="record">记下<\/button>/);
  assert.match(memoryPageHtml(VIEW, ui({ busy: true })), /data-memory="record" disabled>记下/);
  assert.match(text(memoryPageHtml(VIEW, ui({ note: "话不能是空的。" }))), /话不能是空的。/);
});

test("书整理到哪了 lists the carded chapters, rolls up the rest, links to the book", () => {
  const where = text(part(memoryPageHtml(VIEW, ui()), /<section class="mem-progress">[\s\S]*?<\/section>/));
  assert.match(where, /^书整理到哪了 /);
  assert.match(where, /情绪周期 已整理成卡片，还没经你核对/);
  assert.match(where, /葵花宝典 已整理成卡片(?!，)/);
  assert.match(where, /其余 1 章 \/ 3 段 先原样挂着，还是原文/);
  assert.match(where, /书里已经做进模式栏、复盘栏和打法库的 3 段不在记忆里重复。/);
  assert.match(part(memoryPageHtml(VIEW, ui()), /<section class="mem-progress">[\s\S]*?<\/section>/), /<a [^>]*href="#memory\/book">/);
});

test("the book page: totals, chapters, the chosen chapter's text; search finds cards and paragraphs, at most 50", () => {
  const book = ui({ route: { page: "book", stage: null } });
  const html = memoryPageHtml(VIEW, book);
  assert.match(text(html), /一共 12 段，3 段已在 app，剩下 9 段。/);
  assert.match(html, /<input id="memory-search"/);
  const chapters = [...html.matchAll(/<button type="button" class="mem-chapter" data-memory="chapter" data-chapter="([^"]+)" aria-pressed="(true|false)">([\s\S]*?)<\/button>/g)];
  assert.deepEqual(chapters.map((m) => [m[1], m[2]]), [["big-cycle", "true"], ["emotion-cycle", "false"], ["kuihua", "false"]]);
  assert.equal(text(chapters[0][3]), "大周期 剩下 3 段 另有 1 段已在 app 还是原文");
  assert.equal(text(chapters[2][3]), "葵花宝典 剩下 2 段 已整理成卡片");
  const first = text(part(html, /<section class="mem-chosen">[\s\S]*?<\/section>/));
  assert.match(first, /本章 4 段，其中 1 段已经做进模式栏，不在这里重复。/);
  assert.match(first, /P0020 大周期原文 ALPHA 一 P0021 大周期原文二 P0022 大周期原文三/, "each paragraph with its id");
  const carded = part(memoryPageHtml(VIEW, { ...book, chapter: "emotion-cycle" }), /<section class="mem-chosen">[\s\S]*?<\/section>/);
  assert.match(text(carded), /本章 6 段，其中 2 段已经做进模式栏和复盘栏，不在这里重复。/);
  assert.match(carded, /<a [^>]*href="#memory">/);
  assert.doesNotMatch(carded, /P0020/);
  assert.match(text(part(memoryPageHtml(VIEW, { ...book, chapter: "kuihua" }), /<section class="mem-chosen">[\s\S]*?<\/section>/)), /本章 2 段。/);

  // Search: case-insensitive, cards and paragraphs, in book order.
  const found = part(memoryPageHtml(VIEW, { ...book, query: "alpha" }), /<section class="mem-chosen">[\s\S]*?<\/section>/);
  assert.deepEqual([...found.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1])),
    ["大周期 P0020 大周期原文 ALPHA 一", "情绪周期 P0400 卡片 Alpha 例子"]);
  assert.match(text(memoryPageHtml(VIEW, { ...book, query: "找不到的词" })), /没找到。/);
  const many = { ...VIEW, paragraphs: Array.from({ length: 60 }, (_, i) => ({ id: `P${String(20 + i).padStart(4, "0")}`, chapter: "big-cycle", text: `词 ${i}` })) };
  const listed = memoryPageHtml(many, { ...book, query: "词" });
  assert.equal([...listed.matchAll(/<li class="mem-hit"/g)].length, 50);
  assert.match(text(listed), /还有 10 条没列出，换个词再找/);
});

test("the mine page: the live rules newest first, a void button each, 系统提的", () => {
  const html = memoryPageHtml(VIEW, ui({ route: { page: "mine", stage: null } }));
  const items = [...html.matchAll(/<li class="mem-rule">([\s\S]*?)<\/li>/g)].map((m) => text(m[1]));
  assert.deepEqual(items, [
    "12-09 修复只接在退潮后 用在：退潮、修复 你记的 作废",
    "12-06 复盘先找最热题材 用在：不分阶段 Claude 替你记的 2026-12-06 你纠正复盘时说的 作废",
  ]);
  assert.match(html, /<button type="button" class="wb-pill" data-memory="void" data-id="r2">作废<\/button>/);
  assert.match(text(html), /系统提的 第一版没有/);
  assert.match(memoryPageHtml(VIEW, ui({ route: { page: "mine", stage: null }, armed: "r2" })), /data-id="r2">确定作废？再点一次</);
  assert.match(text(memoryPageHtml({ ...VIEW, rules: [] }, ui({ route: { page: "mine", stage: null } }))), /还没有记规矩。/);
});

test("a failed read keeps what was shown and says so; problems and damaged lines are shown", () => {
  assert.match(text(memoryPageHtml(null, ui())), /正在读取记忆。/);
  const none = memoryPageHtml(null, ui({ failed: true }));
  assert.match(none, /<p class="wb-warn"><span>记忆暂时读不到，工作台的服务可能没在运行。<\/span><\/p>/);
  const stale = memoryPageHtml({ ...VIEW, problems: ["卡片文件 x.json 读不出来。", EVIL], damagedLines: 2 }, ui({ failed: true }));
  assert.ok(stale.indexOf("这次没读到，下面是上一次读到的。") < stale.indexOf("<h1"));
  assert.match(stale, /<p class="wb-warn"><span>卡片文件 x.json 读不出来。<\/span><\/p>/);
  assert.ok(stale.includes(`<p class="wb-warn"><span>${EVIL_OUT}</span></p>`));
  assert.match(stale, /<p class="wb-warn"><span>记忆文件里有 2 行读不出来，没有计入。<\/span><\/p>/);
  assert.match(stale, /<h1 class="mem-stage">退潮<\/h1>/, "the last view is still shown");
  assert.doesNotMatch(memoryPageHtml(VIEW, ui()), /wb-warn/);
});

// ---- the page with a fake document and fetch ----

function fixture(t, { answer = () => ({ status: 201, body: { record: {}, duplicate: false } }), read = () => VIEW } = {}) {
  const listeners = new Map(), calls = [], toasts = [];
  let renders = 0, ops = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, "document"), fetchOriginal = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]) } });
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url, options = {}) => {
    const method = options.method ?? "GET";
    calls.push({ method, url, token: options.headers?.["X-Workbench-Token"] ?? null, body: options.body ? JSON.parse(options.body) : null });
    const reply = method === "GET" ? await read() : await answer(url);
    const status = reply?.status ?? 200;
    return { ok: status < 400, status, json: async () => structuredClone(reply?.body ?? reply) };
  } });
  t.after(() => {
    original ? Object.defineProperty(globalThis, "document", original) : delete globalThis.document;
    fetchOriginal ? Object.defineProperty(globalThis, "fetch", fetchOriginal) : delete globalThis.fetch;
  });
  const page = createMemoryPage({
    onChange: () => { renders += 1; }, toast: (words) => toasts.push(words), getToken: () => "tok",
    todayStage: () => "退潮", newOpId: () => `op-${++ops}`,
  });
  const fire = async (type, event) => { for (const fn of listeners.get(type) ?? []) fn(event); await settle(); };
  const click = (dataset, detail = 1) => fire("click", { target: { closest: (selector) => (selector === "[data-memory]" && dataset ? { dataset, disabled: false } : null) }, detail });
  const type = (id, value) => fire("input", { type: "input", isComposing: false, target: { id, value } });
  const choose = (id, value) => fire("change", { type: "change", target: { id, value } });
  const compose = (id, value, end = false) => fire(end ? "compositionend" : "input", { type: end ? "compositionend" : "input", isComposing: !end, target: { id, value } });
  return { page, calls, toasts, click, type, choose, compose, renders: () => renders, gets: () => calls.filter((c) => c.method === "GET").length, posts: () => calls.filter((c) => c.method === "POST") };
}

test("draft survives a redraw", async (t) => {
  const f = fixture(t);
  f.page.setActive(true, null);
  await settle();
  const before = f.renders();
  await f.type("memory-text", "退潮先看高标");
  assert.equal(f.renders(), before, "typing the draft does not redraw");
  await f.choose("memory-stage", "高潮");
  await f.type("memory-search", "主线");
  assert.equal(f.renders(), before + 1, "only the search redraws");
  for (let i = 0; i < 2; i++) {
    const html = f.page.render(null);
    assert.match(html, /<textarea id="memory-text"[^>]*>退潮先看高标<\/textarea>/);
    assert.match(html, /<option value="高潮" selected>/);
  }
  assert.match(f.page.render("book"), /<input id="memory-search"[^>]*value="主线"/);
  assert.match(f.page.render(null), /<textarea id="memory-text"[^>]*>退潮先看高标<\/textarea>/, "and across sub-pages");
});

test("it reads on every entry, not on a sub-route change", async (t) => {
  let fail = true;
  const f = fixture(t, { read: () => (fail ? { status: 500, body: { error: { message: "坏了" } } } : VIEW) });
  f.page.setActive(true, null);
  await settle();
  assert.equal(f.gets(), 1);
  assert.match(text(f.page.render(null)), /记忆暂时读不到/);
  f.page.setActive(true, "book");
  await settle();
  assert.equal(f.gets(), 1, "a sub-route change reads nothing");
  f.page.setActive(false, null);
  fail = false;
  f.page.setActive(true, null);
  await settle();
  assert.equal(f.gets(), 2, "re-entered after a failure: read again");
  assert.match(f.page.render(null), /<h1 class="mem-stage">退潮<\/h1>/);
  f.page.setActive(false, null);
  f.page.setActive(true, "mine");
  await settle();
  assert.equal(f.gets(), 3, "re-entered after a good read too: rules are written on the market tab as well");
});

test("a rule written on another tab shows on coming back, with the words typed here kept and what was shown till then", async (t) => {
  let answer = () => VIEW;
  const f = fixture(t, { read: () => answer() });
  f.page.setActive(true, "mine");
  await settle();
  await f.type("memory-text", "写到一半");
  await f.type("memory-search", "主线");
  f.page.setActive(false, null);
  let land;
  answer = () => new Promise((resolve) => { land = resolve; });
  f.page.setActive(true, "mine");
  await settle();
  assert.match(f.page.render("mine"), /<h1>你定的<\/h1>/, "no blank page meanwhile");
  await f.type("memory-text", "写到一半，接着写");
  land({ ...VIEW, rules: [...VIEW.rules, { ...VIEW.rules[0], id: "rule-new", text: "在行情栏新定的一条。" }] });
  await settle();
  const html = f.page.render("mine");
  assert.match(html, /在行情栏新定的一条。/);
  assert.match(html, /<textarea id="memory-text"[^>]*>写到一半，接着写<\/textarea>/);
  assert.match(f.page.render("book"), /<input id="memory-search"[^>]*value="主线"/);
  // A read begun before leaving, landing after the newer one, does not bring the old page back.
  f.page.setActive(false, null);
  const lands = [];
  answer = () => new Promise((resolve) => lands.push(resolve));
  f.page.setActive(true, "mine"); f.page.setActive(false, null); f.page.setActive(true, "mine");
  await settle();
  lands[1]({ ...VIEW, rules: [] }); await settle();
  lands[0](VIEW); await settle();
  assert.match(f.page.render("mine"), /<p class="wb-empty">/);
  assert.doesNotMatch(f.page.render("mine"), /data-memory="void"/);
});

test("record: posts the draft with a new opId, says where it went, clears the draft", async (t) => {
  const f = fixture(t);
  f.page.setActive(true, `stage/${encodeURIComponent("修复")}`);
  await settle();
  await f.type("memory-text", "  修复只接在退潮后  ");
  await f.click({ memory: "record" });
  assert.deepEqual(f.posts().map(({ url, token, body }) => ({ url, token, body })),
    [{ url: "/api/memory/rules", token: "tok", body: { opId: "op-1", text: "修复只接在退潮后", stages: ["修复"], by: "owner" } }]);
  assert.deepEqual(f.toasts, ["记下了，在「修复」。"]);
  assert.equal(f.gets(), 2, "read again after the write");
  assert.match(f.page.render(`stage/${encodeURIComponent("修复")}`), /<textarea id="memory-text"[^>]*><\/textarea>/);
  // The next one gets a new opId.
  await f.type("memory-text", "第二条");
  await f.choose("memory-stage", "高潮");
  await f.click({ memory: "record" });
  assert.deepEqual(f.posts()[1].body, { opId: "op-2", text: "第二条", stages: ["高潮"], by: "owner" });
  assert.equal(f.toasts.at(-1), "记下了，在「高潮」。");
});

test("an empty draft is not sent; a refusal is said under the box and the draft stays", async (t) => {
  const f = fixture(t, { answer: () => ({ status: 422, body: { error: { message: "话最多 300 个字。" } } }) });
  f.page.setActive(true, null);
  await settle();
  await f.click({ memory: "record" });
  assert.equal(f.posts().length, 0);
  assert.match(text(f.page.render(null)), /先写下要记的话。/);
  await f.type("memory-text", "太长的话");
  await f.click({ memory: "record" });
  assert.equal(f.posts().length, 1);
  const html = f.page.render(null);
  assert.match(text(html), /话最多 300 个字。/);
  assert.match(html, /<textarea id="memory-text"[^>]*>太长的话<\/textarea>/);
  assert.deepEqual(f.toasts, []);
});

test("a retry after no answer reuses the opId", async (t) => {
  let offline = true;
  const f = fixture(t, { answer: () => { if (offline) throw new TypeError("Failed to fetch"); return { status: 201, body: { record: {}, duplicate: true } }; } });
  f.page.setActive(true, null);
  await settle();
  await f.type("memory-text", "退潮别接力");
  await f.click({ memory: "record" });
  const html = f.page.render(null);
  assert.match(text(html), /没记上，网络不通。再点一次&quot;记下&quot;会接着记这一条，不会重复。/);
  assert.match(html, /<textarea id="memory-text"[^>]*>退潮别接力<\/textarea>/);
  offline = false;
  await f.click({ memory: "record" });
  assert.deepEqual(f.posts().map((p) => p.body.opId), ["op-1", "op-1"]);
  assert.deepEqual(f.toasts, ["记下了，在「退潮」。"]);
  assert.doesNotMatch(text(f.page.render(null)), /没记上/);
});

test("void asks once more before it sends", async (t) => {
  const f = fixture(t);
  f.page.setActive(true, "mine");
  await settle();
  await f.click({ memory: "void", id: "r2" });
  assert.equal(f.posts().length, 0, "the first click only asks");
  assert.match(f.page.render("mine"), /data-id="r2">确定作废？再点一次</);
  await f.click({ memory: "void", id: "r2" }, 2);
  assert.equal(f.posts().length, 0, "a double-click's second click is not the confirmation");
  await f.click(null);
  assert.doesNotMatch(f.page.render("mine"), /确定作废/, "a click elsewhere puts it back");
  await f.click({ memory: "void", id: "r2" });
  await f.click({ memory: "void", id: "r2" });
  assert.deepEqual(f.posts().map(({ url, body }) => ({ url, body })), [{ url: "/api/memory/rules/r2/void", body: { opId: "op-1" } }]);
  assert.deepEqual(f.toasts, ["作废了。"]);
  assert.equal(f.gets(), 2);
});

test("clicks open a source and choose a chapter", async (t) => {
  const f = fixture(t);
  f.page.setActive(true, null);
  await settle();
  await f.click({ memory: "open", key: "card:retreat-see" });
  assert.match(f.page.render(null), /P0374　原文甲/);
  await f.click({ memory: "open", key: "card:retreat-see" });
  assert.doesNotMatch(f.page.render(null), /P0374　原文甲/);
  await f.click({ memory: "chapter", chapter: "kuihua" });
  assert.match(f.page.render("book"), /data-chapter="kuihua" aria-pressed="true"/);
});

test("an input method's composition in the search is stored but not redrawn until it ends", async (t) => {
  const f = fixture(t);
  f.page.setActive(true, "book");
  await settle();
  const before = f.renders();
  await f.compose("memory-search", "tui");
  await f.compose("memory-search", "退");
  assert.equal(f.renders(), before, "no redraw while composing");
  assert.match(f.page.render("book"), /<input id="memory-search"[^>]*value="退"/, "the value is kept");
  await f.compose("memory-search", "退", true);
  assert.equal(f.renders(), before + 1, "compositionend redraws once");
  await f.type("memory-search", "退");
  assert.equal(f.renders(), before + 1, "an input with the same words does not redraw again");
  await f.type("memory-search", "退潮");
  assert.equal(f.renders(), before + 2);
  // The draft composes without redrawing, before and after the end.
  await f.compose("memory-text", "xiu");
  await f.compose("memory-text", "修", true);
  await f.choose("memory-stage", "修复");
  assert.equal(f.renders(), before + 2, "the draft and the stage never redraw");
  assert.match(f.page.render(null), /<textarea id="memory-text"[^>]*>修<\/textarea>/);
});

test("words typed while a send is out stay when the 201 arrives", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { answer: async () => { await gate; return { status: 201, body: { record: {}, duplicate: false } }; } });
  f.page.setActive(true, null);
  await settle();
  await f.type("memory-text", "第一句");
  const sending = f.click({ memory: "record" });
  await settle();
  await f.type("memory-text", "第一句，又补了一句");
  release();
  await sending;
  await settle();
  assert.deepEqual(f.toasts, ["记下了，在「退潮」。"]);
  assert.match(f.page.render(null), /<textarea id="memory-text"[^>]*>第一句，又补了一句<\/textarea>/);
});

test("a 409 on a reused opId says so in plain words, and the next click uses a new opId", async (t) => {
  let step = 0;
  const f = fixture(t, { answer: () => {
    step += 1;
    if (step === 1) throw new TypeError("Failed to fetch");
    if (step === 2) return { status: 409, body: { error: { message: "这个操作标识已经用过，内容不一样。" } } };
    return { status: 201, body: { record: {}, duplicate: false } };
  } });
  f.page.setActive(true, null);
  await settle();
  await f.type("memory-text", "原来的话");
  await f.click({ memory: "record" });
  await f.type("memory-text", "改过的话");
  await f.click({ memory: "record" });
  const html = f.page.render(null);
  assert.match(text(html), /上一次其实已经记上了，看下面；要记改过的这句，再点一次记下。/);
  assert.doesNotMatch(text(html), /操作标识/);
  assert.match(html, /<textarea id="memory-text"[^>]*>改过的话<\/textarea>/);
  await f.click({ memory: "record" });
  assert.deepEqual(f.posts().map((p) => p.body.opId), ["op-1", "op-1", "op-2"]);
  assert.deepEqual(f.toasts, ["记下了，在「退潮」。"]);
});

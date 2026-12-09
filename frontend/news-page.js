// The news tab (消息): has anything happened I should know about. One
// timeline (announcements of the tracked stocks, flashes that name them or a
// theme, the KOLs' posts), newest first, filtered by kind; who is tracked and
// how each source is doing on the side. The markup is built by the pure
// functions below from the server's view (GET /api/news); createNewsPage
// holds the state and the reads. The tab name carries the number of new 注意
// announcements since the tab was last open.
import { esc, readJson, writeJson } from "./page-io.js";

const NEWS = "/api/news";
// While the tab is open the page asks every minute (the server reads each
// source no more often than its own interval); elsewhere, every three minutes
// for the number on the tab.
const ACTIVE_MS = 60000;
const IDLE_MS = 180000;
const SEEN_KEY = "lunhui.news.seen.v1";
export const FILTERS = [["all", "全部"], ["announcement", "公告"], ["flash", "消息"], ["kol", "KOL"]];
const KIND_LABEL = { announcement: "公告", flash: "消息", kol: "KOL" };
const EMPTY = {
  all: "还没有消息。",
  announcement: "追踪的票最近没有公告。",
  flash: "最近的快讯里没有提到追踪的票或题材的。",
  kol: "KOL 还没有拉到帖子。",
};
const WHY = ["信号", "持仓", "自选"];

const isText = (value) => typeof value === "string" && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const isView = (data) => data !== null && typeof data === "object" && Array.isArray(data.items) && Array.isArray(data.sources);
const safeUrl = (value) => (typeof value === "string" && /^https?:\/\//.test(value) ? value : null);

const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const clockOf = (iso) => {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? CLOCK.format(date) : "—";
};

/** "2026-12-08 09:54" as "09:54" on `today`, "12-07" on any other day; a date alone as "10-18". */
export function timeText(time, today) {
  const text = String(time ?? "");
  const day = text.slice(0, 10);
  if (day === today && text.length > 10) return text.slice(11, 16);
  return day.slice(5) || "—";
}

/** The year under the date, for an entry from another year than `today`'s; "" otherwise. */
export function otherYear(time, today) {
  const year = String(time ?? "").slice(0, 4);
  return /^\d{4}$/.test(year) && year !== String(today ?? "").slice(0, 4) ? year : "";
}

/** How long ago, in plain words: "刚才", "5 分钟前", "2 小时前", or the date. */
export function agoText(iso, now = new Date()) {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  const minutes = Math.floor((now.getTime() - time) / 60000);
  if (minutes < 1) return "刚才";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  return DAY.format(new Date(time)).slice(5);
}

/** One entry of the timeline. */
export function itemHtml(item, today) {
  const about = list(item.about).map((stock) => stock?.name || stock?.symbol).filter(isText);
  const words = list(item.words).filter((word) => !about.includes(word));
  // A KOL's 提到 label already names what it matched: the tags are not said twice.
  const tags = item.kind === "kol" && list(item.attention).length ? "" : [...about, ...words].slice(0, 4).join("、");
  // An announcement's 注意 is its words; a KOL's is what it names that is tracked.
  const flag = list(item.attention).length ? ` <span class="flag">${item.kind === "kol" ? "提到" : "注意"}：${esc(item.attention.join("、"))}</span>` : "";
  const url = safeUrl(item.url);
  const title = url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>` : esc(item.title);
  const year = otherYear(item.time, today);
  return `<li${flag ? ' class="is-flag"' : ""}><time class="n">${esc(timeText(item.time, today))}${year ? `<small>${year}</small>` : ""}</time><div>` +
    `<div class="src"><b>${esc(item.source)}</b>${esc(tags)}${flag}</div><strong>${title}</strong>` +
    `${isText(item.summary) ? `<p>${esc(item.summary)}</p>` : ""}</div></li>`;
}

/** The timeline under `filter`. */
export function timelineHtml(view, filter, today) {
  const items = list(view?.items).filter((item) => filter === "all" || item?.kind === filter);
  if (!items.length) return `<p class="wb-empty">${esc(EMPTY[filter] ?? EMPTY.all)}</p>`;
  return `<ol class="news-tl">${items.map((item) => itemHtml(item, today)).join("")}</ol>`;
}

/** How a source is doing, in one line. */
export function sourceText(row, now = new Date()) {
  if (row.status === "ok") return `正常，${agoText(row.lastOk, now)}${isText(row.note) ? `（${row.note}）` : ""}`;
  if (row.status === "failed")
    return `拉不到：${row.reason ?? "原因不明"}${row.lastOk ? `上次拿到是${agoText(row.lastOk, now)}。` : ""}`;
  if (row.status === "waiting") return "还没拉过，马上拉。";
  return row.reason ?? "没有接上。";
}

/**
 * The extension's part of the side column: the key, shown only when asked for
 * (`key`), and where the extension is. `keyState` is "loading" or "failed" while
 * asking for it goes that way.
 */
export function extensionHtml({ key = null, keyState = null } = {}) {
  const value = key
    ? `<span class="n">${esc(key)}</span>`
    : `<span><button type="button" class="wb-btn plain" data-news="key"${keyState === "loading" ? " disabled" : ""}>显示口令</button>${keyState === "failed" ? " 没拿到，再点一次。" : ""}</span>`;
  return `<h2>Chrome 扩展</h2><div class="wb-kv"><div>口令</div>${value}</div>` +
    '<p class="wb-cap">扩展会自己向工作台要口令，不用复制；这里只是让你看得到。口令只能往消息栏送条目，别的什么也做不了。' +
    '扩展在仓库的 frontend/extension/tgb-follow，用 Chrome 的"加载已解压的扩展程序"装上，再开着淘股吧"我的关注"页；雪球的作者，开着他的主页。</p>';
}

/** The side column: who is tracked, and every source's state. */
export function asideHtml(view, now = new Date(), extension = {}) {
  const symbols = list(view?.tracked?.symbols);
  const count = (why) => symbols.filter((item) => list(item.why).includes(why)).length;
  const names = (why) => symbols.filter((item) => list(item.why).includes(why)).map((item) => item.name || item.symbol).join("、");
  const tracked = WHY.map((why) => {
    const n = count(why);
    return `<div class="wb-kv"><div>${why === "信号" ? "今天的信号股" : why}</div><span${n ? ` title="${esc(names(why))}"` : ""}>${n ? `${n} 只` : "没有"}</span></div>`;
  }).join("");
  const themes = list(view?.tracked?.themes);
  // Accounts, not ways of reading them: the extension's row is not one.
  const kols = list(view?.sources).filter((row) => row.kind === "kol" && !String(row.id).startsWith("push:"));
  const byPlatform = new Map();
  for (const row of kols) {
    const platform = String(row.label).split("·")[0];
    byPlatform.set(platform, (byPlatform.get(platform) ?? 0) + 1);
  }
  const sources = list(view?.sources).map((row) => {
    const home = safeUrl(row.homeUrl);
    const label = home ? `<a href="${esc(home)}" target="_blank" rel="noopener noreferrer">${esc(row.label)}</a>` : esc(row.label);
    const bad = row.status === "failed" || row.status === "off";
    return `<div class="wb-kv"><div>${label}</div><span${bad ? ' class="bad"' : ""}>${esc(sourceText(row, now))}</span></div>`;
  }).join("");
  const failed = view?.tracked?.failed ? '<p class="wb-cap">追踪对象这次没读全，用的是上一次的。</p>' : "";
  const problem = isText(view?.problem) ? `<p class="wb-cap">${esc(view.problem)}</p>` : "";
  return `<aside class="news-side"><h2>追踪对象</h2>${tracked}` +
    `<div class="wb-kv"><div>题材关键词</div><span>${themes.length ? esc(themes.join("、")) : "没有"}</span></div>` +
    `<div class="wb-kv"><div>KOL 账号</div><span>${esc([...byPlatform].map(([platform, n]) => `${platform} ${n}`).join("，") || "没有")}</span></div>${failed}` +
    `<h2>来源状态</h2>${sources}${problem}` +
    '<p class="wb-cap">公告和快讯只看标题和一两句；KOL 只存标题、开头和链接，说的话只给你看，工作台不照着做任何事。改订阅在数据目录的 news-sources.json。</p>' +
    `${extensionHtml(extension)}</aside>`;
}

/** The newest 注意 time in the view, or "" when there is none. */
export function newestAttention(view) {
  return list(view?.items).filter((item) => list(item.attention).length).reduce((max, item) => (item.time > max ? item.time : max), "");
}
/** How many 注意 entries are newer than `seen`. */
export function unseenCount(view, seen) {
  return list(view?.items).filter((item) => list(item.attention).length && item.time > (seen ?? "")).length;
}

/**
 * The few entries about a theme, for the market tab's side column: a flash
 * that names the theme or one of its stocks, or an announcement of one of them.
 */
export function themeNewsHtml(view, theme, today, max = 5) {
  if (!view) return '<p class="wb-cap">消息还没读到。</p>';
  const members = [...list(theme?.leaders), ...list(theme?.followers)];
  const symbols = new Set(members.map((item) => item?.symbol).filter(isText));
  const names = new Set([theme?.name, ...members.map((item) => item?.name)].filter((name) => isText(name) && name.length >= 2));
  const items = list(view.items).filter((item) =>
    item.kind !== "kol" && (list(item.about).some((stock) => symbols.has(stock?.symbol)) || list(item.words).some((word) => names.has(word)))).slice(0, max);
  if (!items.length) return '<p class="wb-cap">最近没有提到这个题材的公告和快讯。</p>';
  return `<ol class="news-tl compact">${items.map((item) => itemHtml(item, today)).join("")}</ol>`;
}

export function createNewsPage({ onChange, getToken, timers = globalThis, storage = globalThis.localStorage }) {
  const state = { active: false, view: null, failed: false, loading: false, filter: "all", seen: readSeen(), key: null, keyState: null };
  let timer, readId = 0, reading = null;
  const changed = () => onChange();

  function readSeen() {
    try {
      return storage?.getItem(SEEN_KEY) ?? "";
    } catch {
      return "";
    }
  }
  // Opening the tab counts every 注意 on it as seen.
  function markSeen() {
    const newest = newestAttention(state.view);
    if (!newest || newest <= state.seen) return;
    state.seen = newest;
    try {
      storage?.setItem(SEEN_KEY, newest);
    } catch { /* kept for this visit only */ }
  }
  const today = () => DAY.format(new Date());

  function schedule() {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(poll, state.active && !globalThis.document?.hidden ? ACTIVE_MS : IDLE_MS);
  }
  async function readView() {
    timers.clearTimeout(timer);
    const id = ++readId;
    reading?.abort();
    const controller = (reading = new AbortController());
    state.loading = true;
    let data = null;
    try {
      data = await readJson(NEWS, { signal: controller.signal, timeoutMs: 20000 });
      if (!isView(data)) data = null;
    } catch { /* counted as a failed read below */ }
    if (id !== readId) return;
    reading = null;
    if (data) state.view = data;
    state.failed = !data;
    state.loading = false;
    // The first read ever counts what is already there as seen: the number on
    // the tab is for what comes after the workbench started watching.
    if (state.active || (data && !state.seen)) markSeen();
    changed();
    schedule();
  }
  const poll = () => (state.loading ? Promise.resolve() : readView());

  function render() {
    const view = state.view;
    const seg = FILTERS.map(([id, label]) => {
      const n = view ? list(view.items).filter((item) => id === "all" || item.kind === id).length : 0;
      return `<button type="button" data-news="filter" data-filter="${id}" aria-pressed="${state.filter === id}">${label}${view ? ` <small class="n">${n}</small>` : ""}</button>`;
    }).join("");
    const fresh = `<p class="freshness news-fresh">${esc(view ? `更新于 ${clockOf(view.servedAt)}` : state.failed ? "消息读不到" : "读取中")}` +
      `${state.failed && view ? "，这次没读到，显示的是上一次的" : ""}<button type="button" data-news="refresh"${state.loading ? " disabled" : ""}>刷新</button></p>`;
    const body = view ? timelineHtml(view, state.filter, today())
      : `<p class="wb-empty">${state.failed ? "消息服务没有回应，稍后会再试。" : "正在读消息…"}</p>`;
    return `<div class="wb-two wide"><section><header><h1>有没有该知道的事</h1><div class="wb-seg" role="group" aria-label="看哪类消息">${seg}</div></header>` +
      `${fresh}${body}</section>${view ? asideHtml(view, new Date(), { key: state.key, keyState: state.keyState }) : ""}</div>`;
  }

  globalThis.document?.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-news]");
    if (!button || !state.active) return;
    if (button.dataset.news === "filter" && FILTERS.some(([id]) => id === button.dataset.filter)) {
      state.filter = button.dataset.filter;
      changed();
    }
    if (button.dataset.news === "refresh") poll();
    if (button.dataset.news === "key" && state.keyState !== "loading") showKey();
  });
  // Asks the server for the extension's key (made the first time), to show it for copying.
  async function showKey() {
    state.keyState = "loading";
    changed();
    let answer = null;
    try {
      answer = await writeJson("POST", "/api/news/inbox-key", undefined, { getToken });
    } catch { /* no answer: said below */ }
    const key = answer?.ok && typeof answer.data?.key === "string" && /^[0-9a-f]{64}$/.test(answer.data.key) ? answer.data.key : null;
    state.key = key;
    state.keyState = key ? null : "failed";
    changed();
  }
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (!globalThis.document.hidden && state.active) poll();
    else schedule();
  });

  return {
    render,
    /** Starts the reads that keep the number on the tab; the tab itself may never be opened. */
    start() {
      poll();
    },
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      if (active) {
        markSeen();
        poll();
      } else schedule();
    },
    /** The number for the tab name: new 注意 entries since the tab was last open. */
    badge() {
      return state.active ? 0 : unseenCount(state.view, state.seen);
    },
    /** The market tab's 「这个题材的消息」. */
    themeNews(theme) {
      return themeNewsHtml(state.view, theme, today());
    },
  };
}

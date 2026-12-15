// The news tab (消息): one timeline of announcements of the tracked stocks,
// 7×24 flashes that name a tracked stock or a theme, and the KOLs' posts.
//
// Sources are read only when someone asks for the tab (the page reads it while
// the workbench is open), each no more often than its own interval, and one
// failing leaves the others as they are. What was read is kept in the cache
// directory (news.json): titles, a line or two, links, never a post's full text.
// Announcements and flashes older than 45 days are dropped; KOL posts are kept.
// Who is tracked comes from outside (`tracked`): the holdings, the watchlist
// and today's signals by code, the themes by name.
import {
  DEFAULT_ATTENTION_WORDS, DEFAULT_KOLS, XUEQIU_REASON,
  beijingMinute, cleanText, fetchAnnouncements, fetchFeedAuthor, fetchFlash, fetchTgbAuthor, kolWay, minuteOf, tgbBlogUrl,
} from "./news-sources.mjs";
import { randomBytes, timingSafeEqual } from "node:crypto";

const FILE = "news.json";
const SETTINGS_FILE = "news-sources.json";
const MAX_ITEMS = 400;
const KEEP_DAYS = 45;
const VIEW_ITEMS = 200;
// How long a view waits for the sources it set going before it answers with what it has.
const VIEW_WAIT_MS = 4000;
const TRACKED_MS = 5 * 60 * 1000;
// Attention announcements a holding shows as reminders: this many days back.
const REMINDER_DAYS = 10;
const MINUTE = 60 * 1000;
// Each source's interval, in the session and outside it.
const INTERVALS = {
  flash: { mid: MINUTE, other: 10 * MINUTE },
  announcements: { mid: 3 * MINUTE, other: 15 * MINUTE },
  kol: { mid: 20 * MINUTE, other: 30 * MINUTE },
};
// How many pages of fifty a pull of the flashes may ask to join up with the pull before.
const MAX_FLASH_PAGES = 8;
// "flash:5282170" -> 5282170: Sina numbers its flashes upward; null for any other id.
const flashNumber = (id) => {
  const match = typeof id === "string" ? /^flash:(\d+)$/.exec(id) : null;
  return match ? Number(match[1]) : null;
};
const flashNumbers = (entries) => entries.map((entry) => flashNumber(entry?.id)).filter((n) => n !== null);
const MAX_KOLS = 12;
const MAX_WORDS = 30;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The owner's news-sources.json, or the defaults: { kols, attentionWords,
 * problem }. A file that breaks the rules is not read around: the defaults are
 * used and `problem` says why.
 */
export function readSettings(store) {
  const defaults = { kols: DEFAULT_KOLS, attentionWords: DEFAULT_ATTENTION_WORDS, aliases: DEFAULT_ALIASES, problem: null };
  let saved;
  try {
    saved = store?.readJson(SETTINGS_FILE, null) ?? null;
  } catch {
    return { ...defaults, problem: `${SETTINGS_FILE} 不是有效的 JSON，用的是默认来源。` };
  }
  if (saved === null) return defaults;
  const bad = { ...defaults, problem: `${SETTINGS_FILE} 的内容不对，用的是默认来源。` };
  if (!isObject(saved) || saved.v !== 1) return bad;
  let kols = DEFAULT_KOLS, attentionWords = DEFAULT_ATTENTION_WORDS, aliases = DEFAULT_ALIASES;
  if (saved.kols !== undefined) {
    if (!Array.isArray(saved.kols) || saved.kols.length > MAX_KOLS) return bad;
    kols = [];
    for (const kol of saved.kols) {
      if (!isObject(kol) || !ID_RE.test(String(kol.id)) || !isText(kol.platform) || !isText(kol.name)) return bad;
      if (kols.some((other) => other.id === kol.id)) return bad;
      kols.push(Object.freeze({
        id: kol.id, platform: cleanText(kol.platform, 8), name: cleanText(kol.name, 20),
        ...(isText(kol.tgbUserId) ? { tgbUserId: kol.tgbUserId.trim() } : {}),
        ...(isText(kol.feedUrl) ? { feedUrl: kol.feedUrl.trim() } : {}),
        ...(isText(kol.homeUrl) ? { homeUrl: kol.homeUrl.trim() } : {}),
      }));
    }
  }
  if (saved.attentionWords !== undefined) {
    if (!Array.isArray(saved.attentionWords) || saved.attentionWords.length > MAX_WORDS ||
        saved.attentionWords.some((word) => !isText(word) || word.length > 10)) return bad;
    attentionWords = saved.attentionWords.map((word) => word.trim());
  }
  // The owner's own short names: { "常山北明": ["常山"] }, added to the defaults.
  if (saved.aliases !== undefined) {
    if (!isObject(saved.aliases) || Object.keys(saved.aliases).length > MAX_ALIAS_NAMES) return bad;
    const own = {};
    for (const [name, list] of Object.entries(saved.aliases)) {
      if (!isText(name) || name.length > 12 || !Array.isArray(list) || !list.length || list.length > 5 ||
          list.some((alias) => !isText(alias) || alias.trim().length < 2 || alias.length > 8)) return bad;
      own[name.trim()] = list.map((alias) => alias.trim());
    }
    aliases = { ...DEFAULT_ALIASES };
    for (const [name, list] of Object.entries(own)) aliases[name] = [...new Set([...(aliases[name] ?? []), ...list])];
  }
  return { kols, attentionWords, aliases, problem: null };
}

// The words of a flash that tie it to the tracked: { about, words }.
// ---- short names (简称) ----

// Short names no rule below can make, as traders write them. The owner adds
// more in news-sources.json ("aliases").
export const DEFAULT_ALIASES = Object.freeze({ "常山北明": ["常山"], "华胜天成": ["华胜"] });
const MAX_ALIAS_NAMES = 300;
// A generic word at the end of a company name: "九阳股份" is said "九阳".
const SUFFIXES = ["股份", "科技", "信息", "电子", "软件", "数码", "集团", "控股", "实业", "发展", "技术", "智能",
  "电气", "电器", "新材", "医药", "药业", "生物", "网络", "通信", "光电", "能源", "新能", "环境", "装备", "制造",
  "精密", "机械", "材料", "电力", "传媒", "文化", "化工", "汽车", "重工", "矿业", "轴承", "照明", "证券", "银行"];
// A place at the start: "深圳华强" is said "华强".
const PREFIXES = ["深圳", "上海", "北京", "广东", "广州", "江苏", "浙江", "四川", "山东", "湖南", "湖北", "福建",
  "安徽", "河南", "河北", "天津", "重庆", "杭州", "南京", "厦门", "宁波", "西安", "成都", "武汉", "苏州", "大连", "青岛"];
// Everyday words a rule may leave behind; alone they name no stock.
const COMMON = new Set(["中国", "东方", "国际", "发展", "光明", "平安", "长城", "中华", "华夏", "第一", "新华", "人民",
  "安全", "健康", "未来", "成长", "中信", "招商", "太平", "长江", "金融", "证券", "银行", "科技", "电子", "智能",
  "信息", "航天", "通用", "设备", "电影", "城市", "创意", "高新", "阳光", "黄金", "机器", "传媒", "照明", "文化"]);

// Other listed companies whose names hold a short name: in "长虹美菱涨停",
// 长虹 is not 四川长虹. Text that is one of these is skipped when a short name
// is looked for. Known ones only; a missing one means at worst a wrong 提到.
const COLLISIONS = Object.freeze({
  "长虹": ["长虹美菱", "长虹华意", "长虹能源"],
  "常山": ["常山药业"],
  "华强": ["华强科技"],
  "华丰": ["华丰股份"],
  "荣泰": ["荣泰健康"],
  "欧普": ["欧普康视"],
  "卧龙": ["卧龙电驱", "卧龙地产"],
  "航发": ["航发动力", "航发控制"],
  "皖通": ["皖通高速"],
  "百洋": ["百洋医药"],
  "奥普": ["奥普家居", "奥普科技"],
});

/** The short names a rule makes of `name` (not `name` itself). */
export function shortNames(name) {
  const out = new Set();
  const base = String(name).replace(/[ＡＢAB]$/u, "").replace(/[ⅠⅡⅢⅣ]+$/u, "");
  if (base !== name && base.length >= 2) out.add(base);
  for (const part of base.split(/[·\/]/)) if (part !== base && part.length >= 2) out.add(part);
  for (const suffix of SUFFIXES) if (base.endsWith(suffix) && base.length - suffix.length >= 2) out.add(base.slice(0, -suffix.length));
  for (const prefix of PREFIXES) if (base.startsWith(prefix) && base.length - prefix.length >= 2) out.add(base.slice(prefix.length));
  return [...out].filter((alias) => !COMMON.has(alias));
}

/**
 * A matcher for the tracked stocks and words: text → { about: [{ symbol,
 * name }], words: [full names] }. Full names always count, and so do the
 * owner's table and the defaults (`extra`). With `short`, so do the short names
 * a rule makes: for traders' posts, not for news flashes, which write full
 * names. A short name two of the names share (神州: 神州数码 and 神州信息) is
 * dropped, and one inside another company's name (长虹美菱) does not count.
 */
export function buildMatcher(tracked, extra = DEFAULT_ALIASES, { short = true } = {}) {
  const owners = new Map(); // what is written → the full names it stands for
  const add = (written, name) => {
    if (!owners.has(written)) owners.set(written, new Set());
    owners.get(written).add(name);
  };
  const symbolsOf = new Map();
  for (const { symbol, name } of tracked.symbols ?? [])
    if (isText(name) && name.length >= 2) symbolsOf.set(name, [...(symbolsOf.get(name) ?? []), { symbol, name }]);
  const names = new Set([...symbolsOf.keys(), ...(tracked.words ?? []).filter((word) => isText(word) && word.length >= 2)]);
  for (const name of names) {
    add(name, name);
    if (short) for (const alias of shortNames(name)) add(alias, name);
    for (const alias of extra?.[name] ?? []) add(alias, name);
  }
  const table = [];
  for (const [written, set] of owners) {
    if (set.has(written)) table.push([written, [written]]);
    else if (set.size === 1) table.push([written, [...set]]);
  }
  return (text) => {
    const about = [];
    const words = new Set();
    const said = String(text ?? "");
    for (const [written, full] of table) {
      if (!said.includes(written)) continue;
      // A short name that is only there as part of another company's name.
      if (!full.includes(written) && !(COLLISIONS[written] ?? []).reduce((rest, other) => rest.split(other).join(" "), said).includes(written)) continue;
      for (const name of full) {
        words.add(name);
        for (const stock of symbolsOf.get(name) ?? []) if (!about.some((item) => item.symbol === stock.symbol)) about.push(stock);
      }
    }
    return { about, words: [...words] };
  };
}

/** One text against the tracked, full and short names: { about, words }. */
export function matchFlash(text, tracked, extra = DEFAULT_ALIASES, options) {
  return buildMatcher(tracked, extra, options)(text);
}

// An entry's matches again, with the tracked as they are now: what it named
// when it came stays, what it names under today's names and short names is added.
// A post sent in by the extension is matched on its own words, not on the
// title of the thread it replied in.
function rematch(item, matchers) {
  if (item.kind !== "flash" && !(item.kind === "kol" && item.pushed)) return item;
  const found = item.pushed ? matchers.post(item.title) : matchers.flash(`${item.title} ${item.summary ?? ""}`);
  const about = [...(item.about ?? [])];
  for (const stock of found.about) if (!about.some((known) => known.symbol === stock.symbol)) about.push(stock);
  const words = [...new Set([...(item.words ?? []), ...found.words])];
  return { ...item, about, words };
}

// What puts 注意 on an entry: an announcement's title with one of the words, or
// a post sent in by the extension that names a tracked stock or a theme.
const attentionOf = (item, attentionWords) => {
  if (item.kind === "announcement") return attentionWords.filter((word) => item.title.includes(word));
  if (item.kind === "kol" && item.pushed && Array.isArray(item.words)) return item.words.filter(isText);
  return [];
};

// ---- what the browser extension sends in (frontend/extension/) ----

const INBOX_FILE = "news-inbox.json";
const PUSH_SOURCE = "push:tgb-follow";
export const PUSH_MAX_ITEMS = 60;
// What the store keeps of pushed posts, apart from everything else: the
// newest this many, none older than this many days. Pushed posts can never
// crowd announcements or flashes out of the store.
const PUSH_KEEP = 150;
const PUSH_KEEP_DAYS = 7;
// A pushed post timed more than this far ahead of now is not taken.
const PUSH_AHEAD_MS = 10 * MINUTE;
// The extension reloads the page every five minutes in the session: two
// deliveries missed and a bit is when its row says it has gone quiet.
const PUSH_STALE_MS = 12 * MINUTE;
const TGB_PATH_RE = /^\/a\/[0-9A-Za-z]{6,20}(?:\/\d{1,12})?(?:#\d{1,12})?$/;
// A Xueqiu author's profile page reloads itself every half hour while it is
// open in the owner's Chrome: two deliveries missed and a bit is when the
// author's row says it has gone quiet.
const XUEQIU_STALE_MS = 75 * MINUTE;
const XUEQIU_HOME_RE = /^https:\/\/(?:www\.)?xueqiu\.com\/u\/(\d{1,12})\/?$/;
const XUEQIU_PATH_RE = /^\/(\d{1,12})\/(\d{1,12})$/;

/** A Xueqiu author's number, from the profile address in `homeUrl`; null when it has none. */
export function xueqiuUid(kol) {
  return kol?.platform === "雪球" ? (XUEQIU_HOME_RE.exec(String(kol?.homeUrl ?? "")) ?? [])[1] ?? null : null;
}

/**
 * The extension's delivery to entries. It must be { v: 1, source, items } with
 * source "tgb-follow" (Taoguba's 我的关注 page) or "xueqiu-follow" (a Xueqiu
 * author's profile page) and at most PUSH_MAX_ITEMS items; an item that is not
 * what the extension makes is left out, never repaired, and so is one timed
 * more than ten minutes after `now` or more than seven days before it. Only a
 * line of text (at most 200 characters), the author, the time and a link to
 * that site are kept: what a post says is data to show, never something to
 * act on. A Xueqiu post is kept only when its author is one of `kols` (by the
 * number in their profile address), under the name the owner gave them.
 */
export function cleanPush(payload, options) {
  return readPush(payload, options).entries;
}

// cleanPush, and with it the ids of the Xueqiu authors whose page the delivery came from (`heard`).
function readPush(payload, { now = new Date(), kols = DEFAULT_KOLS } = {}) {
  const latest = beijingMinute(new Date(now.getTime() + PUSH_AHEAD_MS));
  const earliest = beijingMinute(new Date(now.getTime() - PUSH_KEEP_DAYS * 24 * 60 * MINUTE));
  if (!isObject(payload) || payload.v !== 1 || !(payload.source === "tgb-follow" || payload.source === "xueqiu-follow") ||
      !Array.isArray(payload.items) || payload.items.length > PUSH_MAX_ITEMS)
    throw new RangeError(`送来的内容不对：要 { v: 1, source: "tgb-follow" 或 "xueqiu-follow", items }，一次最多 ${PUSH_MAX_ITEMS} 条。`);
  const entries = [];
  if (payload.source === "xueqiu-follow") {
    const byUid = new Map(kols.map((kol) => [xueqiuUid(kol), kol]).filter(([uid]) => uid));
    const heard = new Set();
    for (const raw of payload.items) {
      if (!isObject(raw)) continue;
      const path = XUEQIU_PATH_RE.exec(typeof raw.path === "string" ? raw.path : "");
      const kol = path ? byUid.get(path[1]) : null;
      const time = minuteOf(raw.time);
      const text = cleanText(raw.text, 200);
      // The post's number and its author's come from the link, and must be what the item says they are.
      if (!kol || String(raw.id ?? "") !== path[2] || String(raw.uid ?? "") !== path[1] || !time || !text) continue;
      heard.add(kol.id);
      if (time > latest || time < earliest) continue;
      entries.push({
        id: `kol:xq:${path[2]}`,
        kind: "kol",
        source: `雪球·${kol.name}`,
        time,
        title: text,
        summary: cleanText(raw.summary, 140),
        url: `https://xueqiu.com${path[0]}`,
        about: [],
        author: kol.name,
        platform: "雪球",
        pushed: true,
      });
    }
    return { entries, heard: [...heard] };
  }
  for (const raw of payload.items) {
    if (!isObject(raw)) continue;
    const id = String(raw.id ?? "");
    const author = cleanText(raw.author, 20);
    const time = minuteOf(raw.time);
    const text = cleanText(raw.text, 200);
    if (!/^[0-9A-Za-z]{4,24}$/.test(id) || !author || !time || !text) continue;
    if (time > latest || time < earliest) continue;
    const path = typeof raw.path === "string" && TGB_PATH_RE.test(raw.path) ? raw.path : null;
    const thread = cleanText(raw.thread, 60);
    const post = raw.action === "post";
    entries.push({
      id: `kol:tgbf:${id}`,
      kind: "kol",
      source: `淘股吧·${author}`,
      time,
      title: text,
      summary: post ? cleanText(raw.summary, 140) : thread ? `回复在《${thread}》` : "",
      url: path ? `https://www.tgb.cn${path}` : null,
      about: [],
      author,
      platform: "淘股吧",
      pushed: true,
    });
  }
  return { entries, heard: [] };
}

const byTimeDesc = (a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.id < b.id ? 1 : -1);

// The saved state, or an empty one when there is none or it cannot be used.
function readState(cache) {
  let saved = null;
  try {
    saved = cache.readJson(FILE, null);
  } catch {
    saved = null;
  }
  const items = Array.isArray(saved?.items) ? saved.items.filter((item) => isObject(item) && isText(item.id) && isText(item.time) && isText(item.title)) : [];
  const sources = isObject(saved?.sources) ? saved.sources : {};
  return { items, sources };
}

export function createNewsService({
  cache,
  // The owner's data directory: news-sources.json is read from it, never written.
  store,
  // async () => ({ symbols: [{ symbol, name, why }], words: [string], themes: [string] }):
  // `words` are what a flash may mention (theme and member names), `themes` the theme names alone.
  tracked = async () => ({ symbols: [], words: [] }),
  fetchers = {},
  now = () => new Date(),
  getPhase = () => ({ phase: "post" }),
  // () => the backup Chrome's state (xueqiu-chrome.mjs: { status, at, lastOk,
  // count, reason }), or null when the workbench runs without it.
  xueqiuChrome = () => null,
  // The flash archive (flash-archive.mjs): every flash read goes in, kept or not.
  archive = null,
  maxFlashPages = MAX_FLASH_PAGES,
  log = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const read = {
    announcements: fetchers.announcements ?? fetchAnnouncements,
    flash: fetchers.flash ?? fetchFlash,
    tgb: fetchers.tgb ?? fetchTgbAuthor,
    feed: fetchers.feed ?? fetchFeedAuthor,
  };
  let state;
  const loaded = () => (state ??= readState(cache));
  const inFlight = new Map();
  let trackedAt = 0, trackedValue = { symbols: [], words: [], themes: [] }, trackedFailed = false, trackedPromise = null;

  async function currentTracked() {
    const time = now().getTime();
    if (trackedPromise) return trackedPromise;
    if (time - trackedAt < TRACKED_MS && trackedAt) return trackedValue;
    trackedPromise = (async () => {
      try {
        const value = await tracked();
        trackedValue = {
          symbols: Array.isArray(value?.symbols) ? value.symbols.filter((item) => isText(item?.symbol)) : [],
          words: Array.isArray(value?.words) ? value.words.filter(isText) : [],
          themes: Array.isArray(value?.themes) ? value.themes.filter(isText) : [],
        };
        trackedFailed = false;
      } catch {
        trackedFailed = true;
      }
      trackedAt = now().getTime();
      return trackedValue;
    })();
    try {
      return await trackedPromise;
    } finally {
      trackedPromise = null;
    }
  }

  function save() {
    const s = loaded();
    const cutoff = new Date(now().getTime() - KEEP_DAYS * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    // A KOL's blog post stays however old: an author may post once a month, and
    // the blog page lists only the newest few anyway. Pushed posts are kept
    // apart: a week at most, the newest PUSH_KEEP, never at the others' cost.
    const pushCutoff = beijingMinute(new Date(now().getTime() - PUSH_KEEP_DAYS * 24 * 60 * MINUTE));
    // The newest PUSH_KEEP of each site: a busy 我的关注 page never crowds the Xueqiu authors out.
    const perSite = new Map();
    const pushed = s.items.filter((item) => item.pushed && item.time >= pushCutoff).sort(byTimeDesc).filter((item) => {
      const n = (perSite.get(item.platform) ?? 0) + 1;
      perSite.set(item.platform, n);
      return n <= PUSH_KEEP;
    });
    const rest = s.items.filter((item) => !item.pushed && (item.kind === "kol" || item.time.slice(0, 10) >= cutoff)).sort(byTimeDesc).slice(0, MAX_ITEMS);
    s.items = [...rest, ...pushed].sort(byTimeDesc);
    try {
      cache.writeJson(FILE, { v: 1, items: s.items, sources: s.sources });
    } catch {
      // The timeline still answers from memory; it is only not kept across a restart.
    }
  }

  // Puts entries in, by id. A KOL post seen again keeps the summary it had.
  function merge(entries) {
    const s = loaded();
    const byId = new Map(s.items.map((item) => [item.id, item]));
    for (const entry of entries) {
      const old = byId.get(entry.id);
      const { text, ...kept } = entry;
      byId.set(entry.id, old && !kept.summary && old.summary ? { ...kept, summary: old.summary } : kept);
    }
    s.items = [...byId.values()];
  }

  function intervalOf(kind) {
    let phase = "post";
    try {
      phase = getPhase(now())?.phase;
    } catch { /* outside the session */ }
    return INTERVALS[kind][phase === "mid" ? "mid" : "other"];
  }

  // Reads one source if it is due; the same read is shared by everyone who asks meanwhile.
  function refresh(id, kind, run) {
    if (inFlight.has(id)) return inFlight.get(id);
    const s = loaded();
    const record = s.sources[id] ?? {};
    const lastTry = Date.parse(record.lastTry ?? "");
    if (Number.isFinite(lastTry) && now().getTime() - lastTry < intervalOf(kind)) return Promise.resolve();
    const promise = (async () => {
      const startedAt = now().toISOString();
      try {
        const entries = await run();
        merge(entries);
        s.sources[id] = { lastTry: startedAt, lastOk: now().toISOString(), reason: null, count: entries.length };
      } catch (error) {
        s.sources[id] = { ...record, lastTry: startedAt, reason: cleanText(error?.message, 80) || "拉取失败。" };
      }
      save();
    })().finally(() => inFlight.delete(id));
    inFlight.set(id, promise);
    return promise;
  }

  // The newest flash number the archive is known to hold without a hole behind
  // it: what a pull must reach back to. undefined until first asked (then the
  // archive's own newest), null when there is nothing to join up with.
  let flashFloor;
  /**
   * The flashes of a pull. The first page is what the tab needs: when it fails,
   * the pull fails. With an archive, older pages are asked too, one by one,
   * until a page reaches the floor (or the feed ends, or `maxFlashPages` pages
   * were asked: then the hole is given up on, and said). Fifty flashes is about
   * a quarter of an hour after the close, and pulls are half an hour apart.
   * An older page that fails leaves the floor where it was, so the next pull
   * reaches back again. Everything read goes to the archive.
   */
  async function readFlashes() {
    const first = await read.flash({ page: 1 });
    if (!archive) return first;
    if (flashFloor === undefined) {
      let held = [];
      try { held = typeof archive.latest === "function" ? archive.latest() : []; } catch { /* nothing to join up with */ }
      const numbers = flashNumbers(held);
      flashFloor = numbers.length ? Math.max(...numbers) : null;
    }
    // A page whose numbers cannot be read says nothing: it is taken as reaching.
    const reaches = (entries) => {
      const numbers = flashNumbers(entries);
      return flashFloor === null || !numbers.length || Math.min(...numbers) <= flashFloor;
    };
    const all = [...first];
    const seen = new Set(first.map((entry) => entry.id));
    let joined = reaches(first), page = 1, failed = false;
    while (!joined && page < maxFlashPages) {
      page += 1;
      let more;
      try {
        more = (await read.flash({ page })).filter((entry) => !seen.has(entry.id));
      } catch {
        failed = true;
        break;
      }
      if (!more.length) { joined = true; break; } // the feed has no more
      for (const entry of more) seen.add(entry.id);
      all.push(...more);
      joined = reaches(more);
    }
    try { archive.add(all); } catch { /* the archive never stops the tab */ }
    if (!failed) {
      if (!joined) log(`快讯存档没接上：往前翻了 ${maxFlashPages} 页还没到上次存的那条，中间的没有存下。`);
      const numbers = flashNumbers(all);
      if (numbers.length) flashFloor = Math.max(flashFloor ?? -Infinity, ...numbers);
    }
    return all;
  }

  function startRefreshes(settings, who) {
    const jobs = [];
    const codes = who.symbols.map((item) => item.symbol);
    if (codes.length) jobs.push(refresh("announcements", "announcements", () => read.announcements(codes)));
    const match = buildMatcher(who, settings.aliases, { short: false });
    jobs.push(refresh("flash", "flash", async () => {
      const kept = [];
      const notNow = new Set();
      const flashes = await readFlashes();
      for (const entry of flashes) {
        const { about, words } = match(entry.text ?? `${entry.title} ${entry.summary}`);
        if (words.length) kept.push({ ...entry, about, words });
        else notNow.add(entry.id);
      }
      // A flash kept earlier under a looser match that no longer holds goes.
      if (notNow.size) loaded().items = loaded().items.filter((item) => !notNow.has(item.id));
      return kept;
    }));
    const known = (id) => loaded().items.some((item) => item.id === id);
    for (const kol of settings.kols) {
      const way = kolWay(kol);
      if (way === "tgb") jobs.push(refresh(`kol:${kol.id}`, "kol", () => read.tgb(kol, { known })));
      if (way === "feed") jobs.push(refresh(`kol:${kol.id}`, "kol", () => read.feed(kol, { fallbackTime: now().toISOString().slice(0, 10) })));
    }
    return Promise.allSettled(jobs);
  }

  function sourceRow(id, label, kind, extra = {}) {
    const record = loaded().sources[id];
    let status = "waiting";
    if (record?.lastTry) status = record.reason ? "failed" : "ok";
    return {
      id, label, kind, status,
      lastOk: record?.lastOk ?? null,
      lastTry: record?.lastTry ?? null,
      reason: record?.reason ?? null,
      ...extra,
    };
  }

  // The last time anything knocked at the inbox, kept in memory only: what it
  // asked for ("pair" or "send"), and what it was told. It is what the row
  // says when nothing has been delivered, so a stuck extension can be told
  // from one that never came.
  let lastKnock = null;
  function knock(what, result) {
    lastKnock = { at: now().toISOString(), what, result: cleanText(String(result ?? ""), 60) };
  }
  const clockOf = (iso) => new Date(new Date(iso).getTime() + 8 * 3600 * 1000).toISOString().slice(11, 16);

  // The extension's row: when it last delivered, and in the session, whether it has gone quiet.
  function pushRow() {
    const label = "淘股吧·我的关注";
    const record = loaded().sources[PUSH_SOURCE];
    const base = { id: PUSH_SOURCE, label, kind: "kol", homeUrl: "https://www.tgb.cn/user/getMoreListAction" };
    if (!record?.lastOk) {
      const heard = lastKnock
        ? `${clockOf(lastKnock.at)} 有扩展来过（${lastKnock.what === "pair" ? "要口令" : "送条目"}），${lastKnock.result}`
        : "工作台这次启动以来没有扩展来过：看看扩展是不是从 frontend/extension/tgb-follow 装的、改完有没有重新加载。";
      return { ...base, status: lastKnock ? "failed" : "idle", lastOk: null, lastTry: lastKnock?.at ?? null,
        reason: `还没收到。${heard}` };
    }
    let phase = "post";
    try {
      phase = getPhase(now())?.phase;
    } catch { /* outside the session */ }
    const quiet = now().getTime() - Date.parse(record.lastOk);
    if (phase === "mid" && quiet > PUSH_STALE_MS)
      return { ...base, status: "failed", lastOk: record.lastOk, lastTry: record.lastOk,
        reason: `${Math.floor(quiet / MINUTE)} 分钟没收到。看看 Chrome 里"我的关注"那页还开着、还登录着。` };
    return { ...base, status: "ok", lastOk: record.lastOk, lastTry: record.lastOk, reason: null, note: "Chrome 扩展送来的，盘中每 5 分钟一次" };
  }

  // A Xueqiu author's row: the workbench never asks Xueqiu for anything, so the
  // row says when the extension last sent this author's page, at any hour.
  function xueqiuRow(kol, label) {
    const record = loaded().sources[`kol:${kol.id}`];
    const base = { id: `kol:${kol.id}`, label, kind: "kol", homeUrl: kol.homeUrl };
    if (!record?.pushed || !record.lastOk)
      return { ...base, status: "off", lastOk: null, lastTry: null,
        reason: "还没收到。工作台自己不抓雪球（有反爬验证）：在装了扩展的 Chrome 里登录雪球，开着这位的主页，扩展就会把页面上的帖子送来。" };
    const quiet = now().getTime() - Date.parse(record.lastOk);
    if (quiet > XUEQIU_STALE_MS) {
      const minutes = Math.floor(quiet / MINUTE);
      return { ...base, status: "failed", lastOk: record.lastOk, lastTry: record.lastOk,
        reason: `${minutes >= 120 ? `${Math.floor(minutes / 60)} 小时` : `${minutes} 分钟`}没收到。看看 Chrome 里这位的雪球主页还开着。` };
    }
    return { ...base, status: "ok", lastOk: record.lastOk, lastTry: record.lastOk, reason: null,
      note: record.via === "chrome"
        ? "备用 Chrome 读的（调试端口），每 30 分钟一次"
        : "Chrome 扩展从你开着的主页读的，开着时每 30 分钟一次" };
  }

  // The backup Chrome's row (xueqiu-chrome.mjs), when the workbench runs with it.
  function xueqiuChromeRow() {
    const state = xueqiuChrome();
    if (!state) return null;
    const base = { id: "xueqiu-chrome", label: "雪球·备用 Chrome", kind: "kol", homeUrl: null, lastTry: state.at, lastOk: state.lastOk };
    if (state.status === "ok") return { ...base, status: "ok", reason: null, note: `从调试端口读的，每 30 分钟一次，上次留下 ${state.count} 条` };
    if (state.status === "failed") return { ...base, status: "failed", reason: `那个 Chrome 开着，但没读成：${state.reason}` };
    return { ...base, status: "off", reason: "没开。要用就运行 frontend/scripts/xueqiu-chrome.sh，在弹出来的那个 Chrome 里登录一次雪球，之后让它开着。" };
  }

  function sourcesOf(settings, who) {
    const rows = [
      who.symbols.length
        ? sourceRow("announcements", "公告·东方财富", "announcement", { note: `查 ${who.symbols.length} 只追踪的票` })
        : { id: "announcements", label: "公告·东方财富", kind: "announcement", status: "idle", lastOk: null, lastTry: null, reason: "还没有追踪的票（持仓、自选、今天的信号股）。" },
      sourceRow("flash", "快讯·新浪7×24", "flash", { note: "只留提到追踪的票或题材的" }),
    ];
    for (const kol of settings.kols) {
      const label = `${kol.platform}·${kol.name}`;
      const way = kolWay(kol);
      const homeUrl = kol.homeUrl ?? (way === "tgb" ? tgbBlogUrl(kol.tgbUserId) : null);
      if (!way && xueqiuUid(kol)) {
        rows.push(xueqiuRow(kol, label));
        continue;
      }
      if (!way) {
        rows.push({ id: `kol:${kol.id}`, label, kind: "kol", status: "off", lastOk: null, lastTry: null,
          reason: kol.platform === "雪球" ? XUEQIU_REASON : "没有订阅地址，拉不到。", homeUrl });
        continue;
      }
      rows.push(sourceRow(`kol:${kol.id}`, label, "kol", { homeUrl, note: way === "tgb" ? "公开主帖" : null }));
    }
    rows.push(pushRow());
    const backup = xueqiuChromeRow();
    if (backup) rows.push(backup);
    return rows;
  }

  /**
   * What view() starts with, without an answer: reads the settings and the
   * tracked, sets each source going if its own interval has passed, and waits
   * for them. Never throws.
   */
  async function pull() {
    try {
      const settings = readSettings(store);
      const who = await currentTracked();
      await startRefreshes(settings, who);
    } catch { /* the next pull tries again */ }
  }

  // The timer: pull at once, then again after each pull ends, 5 minutes apart
  // in the session and 30 outside it (weekends are outside it).
  let started = false, pending = null;
  const PULL_MID_MS = 5 * MINUTE, PULL_OTHER_MS = 30 * MINUTE;
  function nextDelay() {
    try {
      return getPhase(now())?.phase === "mid" ? PULL_MID_MS : PULL_OTHER_MS;
    } catch {
      return PULL_OTHER_MS;
    }
  }
  function schedule(ms) {
    pending = setTimer(async () => {
      pending = null;
      await pull();
      if (started && pending === null) schedule(nextDelay());
    }, ms);
  }
  function start() {
    if (started) return;
    started = true;
    schedule(0);
  }
  function stop() {
    started = false;
    if (pending !== null) clearTimer(pending);
    pending = null;
  }

  /**
   * The tab: { servedAt, items, sources, tracked, attentionWords, problem }.
   * Never rejects for a source: a failed one is in `sources` with its reason.
   */
  async function view() {
    const settings = readSettings(store);
    const who = await currentTracked();
    const running = startRefreshes(settings, who);
    let timer;
    await Promise.race([running, new Promise((resolve) => { timer = setTimeout(resolve, VIEW_WAIT_MS); })]);
    clearTimeout(timer);
    const matchers = { flash: buildMatcher(who, settings.aliases, { short: false }), post: buildMatcher(who, settings.aliases) };
    const items = loaded().items.slice().sort(byTimeDesc).slice(0, VIEW_ITEMS)
      .map((item) => rematch(item, matchers))
      .map((item) => ({ ...item, attention: attentionOf(item, settings.attentionWords) }));
    return {
      servedAt: now().toISOString(),
      items,
      sources: sourcesOf(settings, who),
      tracked: { symbols: who.symbols, themes: who.themes, failed: trackedFailed },
      attentionWords: [...settings.attentionWords],
      problem: settings.problem,
    };
  }

  /**
   * The 注意 announcements of each symbol in the last ten days, from what was
   * already read (nothing is fetched): Map(symbol → [{ kind, text, url }]).
   */
  function attentionFor(symbols) {
    const settings = readSettings(store);
    const since = new Date(now().getTime() - REMINDER_DAYS * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    // A KOL's mention is news for a day or two, not ten.
    const kolSince = new Date(now().getTime() - 2 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const wanted = new Set(symbols);
    const out = new Map();
    const note = (symbol, reminder) => {
      if (!out.has(symbol)) out.set(symbol, []);
      out.get(symbol).push(reminder);
    };
    const matchers = { flash: buildMatcher(trackedValue, settings.aliases, { short: false }), post: buildMatcher(trackedValue, settings.aliases) };
    for (const stored of loaded().items.slice().sort(byTimeDesc)) {
      const item = rematch(stored, matchers);
      if (item.kind === "kol" && item.pushed && item.time.slice(0, 10) >= kolSince) {
        for (const { symbol } of item.about ?? [])
          if (wanted.has(symbol)) note(symbol, { kind: "news", text: `${item.author ?? "KOL"} 提到：${item.title}`, url: item.url });
        continue;
      }
      if (item.kind !== "announcement" || item.time.slice(0, 10) < since) continue;
      const words = attentionOf(item, settings.attentionWords);
      if (!words.length) continue;
      for (const { symbol } of item.about ?? [])
        if (wanted.has(symbol)) note(symbol, { kind: "news", text: `公告注意（${words.join("、")}）：${item.title}`, url: item.url });
    }
    return out;
  }

  /**
   * Takes a delivery from the extension: each entry is matched against the
   * tracked stocks and themes (what it names is its 注意) and kept like any
   * other. Resolves to { received, kept }; a delivery that is not the
   * extension's shape is a RangeError. A Xueqiu delivery also says whether the
   * page it came from is an author the workbench follows (`tracked`), and is
   * noted on that author's own row, not on 我的关注's.
   */
  async function ingest(payload, { via = "extension" } = {}) {
    const settings = readSettings(store);
    const { entries, heard } = readPush(payload, { now: now(), kols: settings.kols });
    const who = await currentTracked();
    const match = buildMatcher(who, settings.aliases);
    merge(entries.map((entry) => ({ ...entry, ...match(entry.title) })));
    const at = now().toISOString();
    const xueqiu = payload.source === "xueqiu-follow";
    if (xueqiu) for (const id of heard) loaded().sources[`kol:${id}`] = { lastTry: at, lastOk: at, reason: null, count: entries.length, pushed: true, via: via === "chrome" ? "chrome" : "extension" };
    else loaded().sources[PUSH_SOURCE] = { lastTry: at, lastOk: at, reason: null, count: entries.length };
    save();
    return { received: payload.items.length, kept: entries.length, ...(xueqiu ? { tracked: heard.length > 0 } : {}) };
  }

  // The key the extension sends with each delivery, kept in the data directory
  // (news-inbox.json). It opens the inbox and nothing else.
  function readKey() {
    const saved = store?.readJson(INBOX_FILE, null);
    return isObject(saved) && saved.v === 1 && /^[0-9a-f]{64}$/.test(saved.key ?? "") ? saved.key : null;
  }
  /** The key, made the first time it is asked for. */
  function inboxKey() {
    const key = readKey();
    if (key) return key;
    const made = randomBytes(32).toString("hex");
    store.writeJson(INBOX_FILE, { v: 1, key: made });
    return made;
  }
  /** Whether `given` is the key; false while there is none. */
  function keyMatches(given) {
    const key = readKey();
    if (!key || typeof given !== "string") return false;
    const a = Buffer.from(given), b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * The entries already kept, newest first, as copies: no source is asked and
   * nobody's tracked list (holdings, watchlist, signals) is read.
   */
  function kept() {
    return loaded().items.slice().sort(byTimeDesc).map((item) => structuredClone(item));
  }

  return { view, pull, start, stop, kept, attentionFor, ingest, inboxKey, keyMatches, knock };
}

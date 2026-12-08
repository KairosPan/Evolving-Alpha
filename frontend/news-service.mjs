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
  cleanText, fetchAnnouncements, fetchFeedAuthor, fetchFlash, fetchTgbAuthor, kolWay, tgbBlogUrl,
} from "./news-sources.mjs";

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
  const defaults = { kols: DEFAULT_KOLS, attentionWords: DEFAULT_ATTENTION_WORDS, problem: null };
  let saved;
  try {
    saved = store?.readJson(SETTINGS_FILE, null) ?? null;
  } catch {
    return { ...defaults, problem: `${SETTINGS_FILE} 不是有效的 JSON，用的是默认来源。` };
  }
  if (saved === null) return defaults;
  const bad = { ...defaults, problem: `${SETTINGS_FILE} 的内容不对，用的是默认来源。` };
  if (!isObject(saved) || saved.v !== 1) return bad;
  let kols = DEFAULT_KOLS, attentionWords = DEFAULT_ATTENTION_WORDS;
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
  return { kols, attentionWords, problem: null };
}

// The words of a flash that tie it to the tracked: { about, words }.
export function matchFlash(text, tracked) {
  const about = [];
  const words = new Set();
  for (const { symbol, name } of tracked.symbols)
    if (isText(name) && name.length >= 2 && text.includes(name)) {
      about.push({ symbol, name });
      words.add(name);
    }
  for (const word of tracked.words) if (isText(word) && word.length >= 2 && text.includes(word)) words.add(word);
  return { about, words: [...words] };
}

const attentionOf = (item, attentionWords) =>
  item.kind === "announcement" ? attentionWords.filter((word) => item.title.includes(word)) : [];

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
    // A KOL post stays however old: an author may post once a month, and the
    // blog page lists only the newest few anyway.
    s.items = s.items.filter((item) => item.kind === "kol" || item.time.slice(0, 10) >= cutoff).sort(byTimeDesc).slice(0, MAX_ITEMS);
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

  function startRefreshes(settings, who) {
    const jobs = [];
    const codes = who.symbols.map((item) => item.symbol);
    if (codes.length) jobs.push(refresh("announcements", "announcements", () => read.announcements(codes)));
    jobs.push(refresh("flash", "flash", async () => {
      const kept = [];
      for (const entry of await read.flash()) {
        const { about, words } = matchFlash(entry.text ?? `${entry.title} ${entry.summary}`, who);
        if (words.length) kept.push({ ...entry, about, words });
      }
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
      if (!way) {
        rows.push({ id: `kol:${kol.id}`, label, kind: "kol", status: "off", lastOk: null, lastTry: null,
          reason: kol.platform === "雪球" ? XUEQIU_REASON : "没有订阅地址，拉不到。", homeUrl });
        continue;
      }
      rows.push(sourceRow(`kol:${kol.id}`, label, "kol", { homeUrl, note: way === "tgb" ? "只有主帖；楼里的回复和直播动态要登录" : null }));
    }
    return rows;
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
    const items = loaded().items.slice().sort(byTimeDesc).slice(0, VIEW_ITEMS)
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
    const wanted = new Set(symbols);
    const out = new Map();
    for (const item of loaded().items.slice().sort(byTimeDesc)) {
      if (item.kind !== "announcement" || item.time.slice(0, 10) < since) continue;
      const words = attentionOf(item, settings.attentionWords);
      if (!words.length) continue;
      for (const { symbol } of item.about ?? []) {
        if (!wanted.has(symbol)) continue;
        if (!out.has(symbol)) out.set(symbol, []);
        out.get(symbol).push({ kind: "news", text: `公告注意（${words.join("、")}）：${item.title}`, url: item.url });
      }
    }
    return out;
  }

  return { view, attentionFor };
}

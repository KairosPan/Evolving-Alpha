// Where the news tab's entries come from, and how each answer becomes entries.
// None of these is a documented or promised API: each is what a public page
// of the site asks for itself, and can change or go away without notice. No
// cookies or accounts are sent anywhere; the announcement query carries the
// six-digit codes of the tracked stocks, the others carry nothing of the owner.
//
//   公告  Eastmoney's announcement list (data.eastmoney.com/notices), by code.
//   消息  Sina's 7×24 flash feed (finance.sina.com.cn/7x24).
//   KOL   Taoguba blog pages (public main posts only: an author's replies in
//         their threads and their 直播动态 need a login), or a feed address
//         (RSS or Atom) the owner fills in. Xueqiu sits behind an anti-bot
//         check, so a Xueqiu author without a feed address is listed as
//         unreachable rather than fetched.
import { fetchBoundedJson, fetchBoundedText } from "./bounded-fetch.mjs";

const UA = "Lunhui-Market-Dashboard/1.0";
const ANN_URL = "https://np-anotice-stock.eastmoney.com/api/security/ann";
const FLASH_URL = "https://zhibo.sina.com.cn/api/zhibo/feed";
const TGB = "https://www.tgb.cn";
// Codes per announcement request; the list page itself asks for one at a time.
export const ANN_CHUNK = 20;
const TITLE_MAX = 120;
const SUMMARY_MAX = 140;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TGB_USER_RE = /^\d{1,12}$/;
const TGB_POST_RE = /^[0-9A-Za-z]{6,20}$/;

/** The words that put 注意 on a tracked stock's announcement, until the owner changes them. */
export const DEFAULT_ATTENTION_WORDS = Object.freeze(["减持", "澄清", "异常波动", "问询", "关注函", "立案", "处罚", "解禁", "退市风险"]);

/**
 * The KOLs the owner asked for (2026-12-08). A Taoguba author is read from
 * their blog page; a Xueqiu author needs a feed address, which none has yet.
 */
export const DEFAULT_KOLS = Object.freeze([
  { id: "tgb-2814133", platform: "淘股吧", name: "行者9966", tgbUserId: "2814133" },
  { id: "tgb-822301", platform: "淘股吧", name: "红姑", tgbUserId: "822301" },
  // Xueqiu's own search, so the link holds whatever the author's account number is.
  { id: "xq-duanyongping", platform: "雪球", name: "段永平", homeUrl: "https://xueqiu.com/k?q=%E6%AE%B5%E6%B0%B8%E5%B9%B3" },
  { id: "xq-danbin", platform: "雪球", name: "但斌", homeUrl: "https://xueqiu.com/k?q=%E4%BD%86%E6%96%8C" },
].map(Object.freeze));

export const XUEQIU_REASON = "雪球有反爬验证，工作台不直接抓；有这位的订阅地址（RSS）填进来就能接上。";

const formatError = (label) => Object.assign(new Error(`${label}的数据格式不对。`), { code: "PROVIDER_FORMAT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// One line of plain text, no longer than `max`, or "" when there is none.
export function cleanText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.replace(CONTROL_RE, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
// HTML or XML text to plain text: CDATA kept, tags dropped, entities decoded.
export function plainText(markup) {
  return String(markup ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/p>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    });
}

// "2026-11-27 17:35:56:428" or "2026-12-08 09:54:45" to "2026-11-27 17:35"; null when it is neither.
export function minuteOf(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(String(value ?? ""));
  return match ? `${match[1]} ${match[2]}` : null;
}

// A moment as Beijing wall time, "YYYY-MM-DD HH:MM"; null for an invalid date.
const BEIJING = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function beijingMinute(date) {
  return Number.isFinite(date?.getTime?.()) ? BEIJING.format(date).replace(",", "") : null;
}

const httpsUrl = (value) => {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
};

// ---- 公告 ----

/** "sh600519" to "600519"; null for anything else. */
export const sixDigits = (symbol) => (/^(sh|sz)(\d{6})$/.exec(String(symbol)) ?? [])[2] ?? null;

/**
 * Eastmoney's announcement answer to entries. Each names the tracked stocks
 * it is about (by the code the answer gives, matched back to the symbol).
 */
export function parseAnnouncements(data, symbolsByCode = new Map()) {
  const list = data?.data?.list;
  if (!isObject(data?.data) || !Array.isArray(list)) throw formatError("公告");
  const entries = [];
  for (const raw of list) {
    if (!isObject(raw) || typeof raw.art_code !== "string" || !/^[A-Z0-9]{6,40}$/.test(raw.art_code)) continue;
    const title = cleanText(raw.title_ch || raw.title, TITLE_MAX);
    const time = minuteOf(raw.display_time) ?? minuteOf(raw.notice_date);
    if (!title || !time) continue;
    const about = [];
    for (const code of Array.isArray(raw.codes) ? raw.codes : []) {
      const six = typeof code?.stock_code === "string" ? code.stock_code : null;
      const symbol = six ? symbolsByCode.get(six) : null;
      if (symbol && !about.some((item) => item.symbol === symbol)) about.push({ symbol, name: cleanText(code.short_name, 12) || symbol });
    }
    const first = about[0] ? sixDigits(about[0].symbol) : typeof raw.codes?.[0]?.stock_code === "string" ? raw.codes[0].stock_code : null;
    const column = cleanText(raw.columns?.[0]?.column_name, 20);
    entries.push({
      id: `ann:${raw.art_code}`,
      kind: "announcement",
      source: "东方财富公告",
      time,
      title,
      summary: column,
      url: first && /^\d{6}$/.test(first) ? `https://data.eastmoney.com/notices/detail/${first}/${raw.art_code}.html` : null,
      about,
    });
  }
  return entries;
}

/** The latest announcements of the given symbols, `ANN_CHUNK` codes a request. */
export async function fetchAnnouncements(symbols, { fetchImpl } = {}) {
  const symbolsByCode = new Map();
  for (const symbol of symbols) {
    const six = sixDigits(symbol);
    if (six) symbolsByCode.set(six, symbol);
  }
  const codes = [...symbolsByCode.keys()];
  const entries = [];
  for (let start = 0; start < codes.length; start += ANN_CHUNK) {
    const query = new URLSearchParams({
      sr: "-1", page_size: "30", page_index: "1", ann_type: "A", client_source: "web",
      stock_list: codes.slice(start, start + ANN_CHUNK).join(","), f_node: "0", s_node: "0",
    });
    const data = await fetchBoundedJson(`${ANN_URL}?${query}`, {
      fetchImpl, timeoutMs: 8000, maxBytes: 512 * 1024, label: "公告",
      headers: { Accept: "application/json", Referer: "https://data.eastmoney.com/notices/", "User-Agent": UA },
    });
    entries.push(...parseAnnouncements(data, symbolsByCode));
  }
  return entries;
}

// ---- 消息 ----

/** Sina's 7×24 answer to entries; "【headline】rest" becomes the title and the summary. */
export function parseFlash(data) {
  const list = data?.result?.data?.feed?.list;
  if (!Array.isArray(list)) throw formatError("快讯");
  const entries = [];
  for (const raw of list) {
    if (!isObject(raw) || !Number.isSafeInteger(raw.id)) continue;
    const text = cleanText(plainText(raw.rich_text), 600);
    const time = minuteOf(raw.create_time);
    if (!text || !time) continue;
    const headed = /^【([^】]{2,80})】\s*(.*)$/.exec(text);
    entries.push({
      id: `flash:${raw.id}`,
      kind: "flash",
      source: "新浪7×24",
      time,
      // Without a headline the text is the title, said once.
      title: cleanText(headed ? headed[1] : text, headed ? TITLE_MAX : SUMMARY_MAX),
      summary: headed ? cleanText(headed[2], SUMMARY_MAX) : "",
      // Kept for matching against the tracked names and theme words; not stored.
      text,
      url: httpsUrl(raw.docurl),
      about: [],
    });
  }
  return entries;
}

/** The newest 7×24 flashes, one page. */
export async function fetchFlash({ fetchImpl } = {}) {
  const query = new URLSearchParams({ page: "1", page_size: "50", zhibo_id: "152", tag_id: "0", dire: "f", dpc: "1" });
  const data = await fetchBoundedJson(`${FLASH_URL}?${query}`, {
    // Sina's feed has taken over 8 s to answer Node here while curl took 1 s.
    fetchImpl, timeoutMs: 15000, maxBytes: 1024 * 1024, label: "快讯",
    headers: { Accept: "application/json", Referer: "https://finance.sina.com.cn/7x24/", "User-Agent": UA },
  });
  return parseFlash(data);
}

// ---- KOL ----

/** A Taoguba blog page to its main posts: { postId, title, date }, newest first, at most `max`. */
export function parseTgbBlog(html, max = 8) {
  const text = String(html ?? "");
  if (!/class="article_tittle"/.test(text)) throw formatError("淘股吧博客");
  const posts = [];
  for (const block of text.split('class="article_tittle"').slice(1)) {
    const link = /<a href="\/a\/([0-9A-Za-z]+)" title="([^"]*)"/.exec(block);
    const date = /class="tittle_fbshijian[^"]*">\s*(\d{4}-\d{2}-\d{2})\s*</.exec(block);
    if (!link || !date || !TGB_POST_RE.test(link[1])) continue;
    const title = cleanText(plainText(link[2]), TITLE_MAX);
    if (title && !posts.some((post) => post.postId === link[1])) posts.push({ postId: link[1], title, date: date[1] });
  }
  return posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, max);
}

/** The opening words of a Taoguba post page (its first floor); "" when the page has none. */
export function parseTgbSummary(html) {
  const match = /id="first"[^>]*>([\s\S]*?)<\/div>\s*<\/div>|id="first"[^>]*>([\s\S]{0,6000})/.exec(String(html ?? ""));
  return match ? cleanText(plainText(match[1] ?? match[2]), SUMMARY_MAX) : "";
}

export const tgbPostUrl = (postId) => `${TGB}/a/${postId}`;
export const tgbBlogUrl = (userId) => `${TGB}/blog/${userId}`;

const textOptions = (fetchImpl, label) => ({
  fetchImpl, timeoutMs: 10000, maxBytes: 1024 * 1024, label,
  headers: { Accept: "text/html", "User-Agent": UA },
});

/**
 * A Taoguba author's newest main posts as entries. A post already known
 * (`known(id)`) keeps no new summary; up to `newSummaries` new posts get their
 * opening words from the post page, the rest go without.
 */
export async function fetchTgbAuthor(kol, { fetchImpl, known = () => false, newSummaries = 2 } = {}) {
  if (!TGB_USER_RE.test(String(kol.tgbUserId))) throw new TypeError("淘股吧用户编号不对。");
  const posts = parseTgbBlog(await fetchBoundedText(tgbBlogUrl(kol.tgbUserId), textOptions(fetchImpl, "淘股吧博客")));
  const entries = [];
  let budget = newSummaries;
  for (const post of posts) {
    const id = `kol:tgb:${post.postId}`;
    let summary = "";
    if (!known(id) && budget > 0) {
      budget -= 1;
      try {
        summary = parseTgbSummary(await fetchBoundedText(tgbPostUrl(post.postId), textOptions(fetchImpl, "淘股吧帖子")));
      } catch {
        // The title and the link are enough; the summary is a convenience.
      }
    }
    entries.push({ id, kind: "kol", source: `淘股吧·${kol.name}`, time: post.date, title: post.title, summary, url: tgbPostUrl(post.postId), about: [], author: kol.name, platform: kol.platform });
  }
  return entries;
}

/** An RSS 2.0 or Atom document to { key, title, summary, url, time } items. */
export function parseFeed(xml) {
  const text = String(xml ?? "");
  const blocks = text.match(/<item\b[\s\S]*?<\/item>/gi) ?? text.match(/<entry\b[\s\S]*?<\/entry>/gi);
  if (!blocks && !/<(rss|feed)\b/i.test(text)) throw formatError("订阅源");
  const field = (block, name) => (new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block) ?? [])[1] ?? "";
  const items = [];
  for (const block of blocks ?? []) {
    const title = cleanText(plainText(field(block, "title")), TITLE_MAX);
    const url = httpsUrl(plainText(field(block, "link")).trim()) ?? httpsUrl((/<link\b[^>]*href="([^"]+)"/i.exec(block) ?? [])[1]);
    const when = plainText(field(block, "pubDate") || field(block, "updated") || field(block, "published")).trim();
    const time = when ? beijingMinute(new Date(when)) : null;
    // A description is often HTML escaped once more inside the XML.
    const summary = cleanText(plainText(plainText(field(block, "description") || field(block, "summary") || field(block, "content"))), SUMMARY_MAX);
    const key = cleanText(plainText(field(block, "guid") || field(block, "id")), 200) || url || title;
    if ((title || summary) && key) items.push({ key, title: title || summary.slice(0, 40), summary: title ? summary : "", url, time });
  }
  return items;
}

/** A feed author's newest items as entries; an item without a date takes `fallbackTime`. */
export async function fetchFeedAuthor(kol, { fetchImpl, fallbackTime } = {}) {
  const url = httpsUrl(kol.feedUrl);
  if (!url) throw new TypeError("订阅地址不对。");
  const xml = await fetchBoundedText(url, { ...textOptions(fetchImpl, "订阅源"), headers: { Accept: "application/rss+xml, application/atom+xml, text/xml", "User-Agent": UA } });
  return parseFeed(xml).slice(0, 20).map((item) => ({
    id: `kol:${kol.id}:${item.key}`.slice(0, 300),
    kind: "kol",
    source: `${kol.platform}·${kol.name}`,
    time: item.time ?? fallbackTime,
    title: item.title,
    summary: item.summary,
    url: item.url,
    about: [],
    author: kol.name,
    platform: kol.platform,
  }));
}

/** How a KOL is reached: "tgb", "feed", or null when there is no way (a Xueqiu author without a feed). */
export function kolWay(kol) {
  if (httpsUrl(kol?.feedUrl)) return "feed";
  if (kol?.platform === "淘股吧" && TGB_USER_RE.test(String(kol?.tgbUserId ?? ""))) return "tgb";
  return null;
}

export { DATE_RE };

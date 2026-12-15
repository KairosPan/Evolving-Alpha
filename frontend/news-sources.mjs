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
//         check, so it is never fetched from here: the owner's own Chrome
//         shows a Xueqiu author's profile page, and the extension
//         (extension/tgb-follow) sends what that page lists to the inbox.
//         A Xueqiu author with neither a profile address nor a feed address
//         is listed as unreachable.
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
 * The KOLs the owner asked for (2026-12-08, 万战寻道 2026-12-09). A Taoguba author is read from
 * their blog page; a Xueqiu author's posts come in from the owner's Chrome (the
 * extension reads the profile page at `homeUrl`), or from a feed address.
 */
export const DEFAULT_KOLS = Object.freeze([
  { id: "tgb-2814133", platform: "淘股吧", name: "行者9966", tgbUserId: "2814133" },
  { id: "tgb-822301", platform: "淘股吧", name: "红姑", tgbUserId: "822301" },
  // Added 2026-12-09 at the owner's word.
  { id: "tgb-7435219", platform: "淘股吧", name: "万战寻道", tgbUserId: "7435219" },
  // Profiles checked in a signed-in browser on 2026-12-08: 段永平 posts as 大道无形我有型.
  { id: "xq-duanyongping", platform: "雪球", name: "段永平", homeUrl: "https://xueqiu.com/u/1247347556" },
  { id: "xq-danbin", platform: "雪球", name: "但斌", homeUrl: "https://xueqiu.com/u/1102105103" },
].map(Object.freeze));

export const XUEQIU_REASON = "雪球有反爬验证，工作台不直接抓；填上这位的主页地址（https://xueqiu.com/u/数字）由 Chrome 扩展送，或者填订阅地址（RSS）。";

const formatError = (label) => Object.assign(new Error(`${label}的数据格式不对。`), { code: "PROVIDER_FORMAT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// One line of plain text, no longer than `max`, or "" when there is none.
export function cleanText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.replace(CONTROL_RE, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
// The most markup plainText reads; what follows is dropped.
const PLAIN_MAX = 20000;
// A part of a page (an item, a list entry) is cut to this before any pattern runs on it.
const BLOCK_MAX = 20000;

/**
 * HTML or XML text to plain text: CDATA kept, tags dropped (script and style
 * with what they hold), entities decoded. One pass from left to right with
 * indexOf, so markup from the sources cannot make it slow: no pattern here
 * scans the rest of the text again from each "<". A "<" with no ">" after it
 * is text, and so is everything after it.
 */
export function plainText(markup) {
  const text = String(markup ?? "").slice(0, PLAIN_MAX);
  const lower = text.toLowerCase();
  let out = "", i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      out += text.slice(lt + 9, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    const gt = text.indexOf(">", lt + 1);
    if (gt < 0) {
      out += text.slice(lt);
      break;
    }
    const name = (/^\/?([a-z0-9]+)/.exec(lower.slice(lt + 1, Math.min(gt, lt + 12))) ?? [])[1] ?? "";
    const closing = text[lt + 1] === "/";
    i = gt + 1;
    if (!closing && (name === "script" || name === "style")) {
      // Everything up to the closing tag goes; an unclosed one takes the rest.
      const end = lower.indexOf(`</${name}`, i);
      const close = end < 0 ? -1 : text.indexOf(">", end);
      i = close < 0 ? text.length : close + 1;
      out += " ";
    } else if (name === "br" || (closing && name === "p")) out += " ";
  }
  return out.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{1,8});/gi, (whole, name) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
      }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// The text between `<name ...>` and `</name>` in `block`, found with indexOf; "" when there is none.
function tagText(block, lower, tagName) {
  const name = tagName.toLowerCase();
  let at = 0;
  while (at < lower.length) {
    const open = lower.indexOf(`<${name}`, at);
    if (open < 0) return "";
    const next = lower[open + name.length + 1];
    // <link> is not <linkx>: the name ends at a space, "/" or ">".
    if (next === ">" || next === "/" || /\s/.test(next ?? "")) {
      const gt = lower.indexOf(">", open);
      if (gt < 0) return "";
      if (lower[gt - 1] === "/") return "";
      const end = lower.indexOf(`</${name}>`, gt + 1);
      return block.slice(gt + 1, end < 0 ? block.length : end);
    }
    at = open + 1;
  }
  return "";
}
// The value of attribute `attr` on the first `<name ...>` in `block`; "" when there is none.
function tagAttribute(block, lower, name, attr) {
  const open = lower.indexOf(`<${name}`);
  if (open < 0) return "";
  const gt = lower.indexOf(">", open);
  const tag = block.slice(open, gt < 0 ? Math.min(block.length, open + 2000) : gt);
  const at = tag.toLowerCase().indexOf(`${attr}="`);
  if (at < 0) return "";
  const end = tag.indexOf('"', at + attr.length + 2);
  return end < 0 ? "" : tag.slice(at + attr.length + 2, end);
}
// Every `<name ...>...</name>` part of `text`, at most `max`, each cut to BLOCK_MAX, found with indexOf.
function blocksOf(text, lower, name, max) {
  const blocks = [];
  let at = 0;
  while (blocks.length < max) {
    const open = lower.indexOf(`<${name}`, at);
    if (open < 0) break;
    const next = lower[open + name.length + 1];
    if (!(next === ">" || /\s/.test(next ?? ""))) {
      at = open + 1;
      continue;
    }
    const end = lower.indexOf(`</${name}>`, open);
    if (end < 0) break;
    blocks.push(text.slice(open, Math.min(end, open + BLOCK_MAX)));
    at = end + name.length + 3;
  }
  return blocks;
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
    const text = cleanText(plainText(typeof raw.rich_text === "string" ? raw.rich_text.slice(0, 2000) : ""), 600);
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
// `page`: 1 is the newest fifty; each page after it is the fifty before
// (2026-12-15: page 2 began at the id just under page 1's last).
export async function fetchFlash({ fetchImpl, page = 1 } = {}) {
  if (!Number.isSafeInteger(page) || page < 1) throw new RangeError("快讯的页码不对。");
  const query = new URLSearchParams({ page: String(page), page_size: "50", zhibo_id: "152", tag_id: "0", dire: "f", dpc: "1" });
  const data = await fetchBoundedJson(`${FLASH_URL}?${query}`, {
    // Sina's feed has taken over 8 s to answer Node here while curl took 1 s.
    fetchImpl, timeoutMs: 15000, maxBytes: 1024 * 1024, label: "快讯",
    headers: { Accept: "application/json", Referer: "https://finance.sina.com.cn/7x24/", "User-Agent": UA },
  });
  return parseFlash(data);
}

// ---- KOL ----

/** A Taoguba blog page to its main posts: { postId, title, date } ("YYYY-MM-DD", or with " HH:MM" when the blog shows it), newest first, at most `max`. */
export function parseTgbBlog(html, max = 8) {
  const text = String(html ?? "");
  if (!/class="article_tittle"/.test(text)) throw formatError("淘股吧博客");
  const posts = [];
  // Each entry is a few hundred characters: it is cut to 3000 and at most 60 are read,
  // so the patterns below never run over a long stretch of the page.
  for (const whole of text.split('class="article_tittle"').slice(1, 61)) {
    const block = whole.slice(0, 3000);
    const link = /<a href="\/a\/([0-9A-Za-z]+)" title="([^"]*)"/.exec(block);
    // A date, or (on some blogs) a date and a time: "2026-12-08 19:30".
    const date = /class="tittle_fbshijian[^"]*">\s*(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s*</.exec(block);
    if (!link || !date || !TGB_POST_RE.test(link[1])) continue;
    // Some titles are escaped twice ("&amp;nbsp;"): the space left over is a space.
    const title = cleanText(plainText(link[2]).replace(/&nbsp;/gi, " "), TITLE_MAX);
    if (title && !posts.some((post) => post.postId === link[1])) posts.push({ postId: link[1], title, date: date[1] });
  }
  return posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, max);
}

/** The opening words of a Taoguba post page (its first floor); "" when the page has none. */
export function parseTgbSummary(html) {
  const text = String(html ?? "");
  const at = text.indexOf('id="first"');
  const gt = at < 0 ? -1 : text.indexOf(">", at);
  if (gt < 0) return "";
  // The opening words are all that is kept: the first 8000 characters of the
  // floor, up to its first closing div, are plenty.
  const floor = text.slice(gt + 1, gt + 1 + 8000);
  const end = floor.indexOf("</div>");
  return cleanText(plainText(end < 0 ? floor : floor.slice(0, end)), SUMMARY_MAX) ||
    cleanText(plainText(floor), SUMMARY_MAX);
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
  const lower = text.toLowerCase();
  let blocks = blocksOf(text, lower, "item", 50);
  if (!blocks.length) blocks = blocksOf(text, lower, "entry", 50);
  if (!blocks.length && !/<(rss|feed)[\s>]/.test(lower.slice(0, 4000))) throw formatError("订阅源");
  const items = [];
  for (const block of blocks) {
    const low = block.toLowerCase();
    const field = (_, name) => tagText(block, low, name);
    const title = cleanText(plainText(field(block, "title")), TITLE_MAX);
    const url = httpsUrl(plainText(field(block, "link")).trim()) ?? httpsUrl(plainText(tagAttribute(block, low, "link", "href")));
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

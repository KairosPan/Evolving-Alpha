// Reading one author's posts on Xueqiu (https://xueqiu.com/u/<uid>) and
// deciding when to look again. Plain functions on globalThis.lunhuiXueqiu, so
// the content script uses them, a test can load this file on its own, and the
// workbench's backup Chrome (xueqiu-chrome.mjs) can run it inside a Xueqiu page.
// Two ways: the author's timeline as the page itself asks Xueqiu for it
// (readTimeline: one request, from a Xueqiu page, with the login of whoever
// has that page open; nothing is kept), or what the page shows (readProfile).
(() => {
  const MAX_ITEMS = 30;
  const LOOK_MS = 30 * 60 * 1000;
  const text = (el) => String(el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const POST_PATH = /^\/(\d{1,12})\/(\d{1,12})$/;
  const two = (n) => String(n).padStart(2, "0");

  /** The author's number in a profile address ("/u/1247347556"), or null. */
  function pageUid(pathname) {
    return (/^\/u\/(\d{1,12})\/?$/.exec(String(pathname ?? "")) ?? [])[1] ?? null;
  }

  // A moment as Beijing wall time, "YYYY-MM-DD HH:MM".
  function beijingMinute(date) {
    const d = new Date(date.getTime() + 8 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  }

  /**
   * The time the page shows on a post, as Beijing time "YYYY-MM-DD HH:MM", or
   * null when it is not one of the ways the page writes it. The page writes
   * times by this computer's clock, not Beijing's (checked 2026-12-09: a post
   * made 03:57 UTC showed as 昨天 22:57 on a New York clock), in these ways:
   * "2025-12-11 21:03", "12-07 21:21" (this year, or last when that would be
   * ahead of now), "今天 09:30", "昨天 22:57", "5分钟前", "刚刚"; an edited post
   * has "修改于" in front.
   */
  function timeOf(shown, now = new Date()) {
    const said = String(shown ?? "").replace(/\s+/g, " ").trim().replace(/^修改于\s*/, "");
    const local = (year, month, day, hour, minute) => {
      const date = new Date(year, month - 1, day, hour, minute);
      return Number.isFinite(date.getTime()) ? date : null;
    };
    let match, date = null;
    if ((match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(said))) date = local(+match[1], +match[2], +match[3], +match[4], +match[5]);
    else if ((match = /^(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(said))) {
      date = local(now.getFullYear(), +match[1], +match[2], +match[3], +match[4]);
      if (date && date.getTime() > now.getTime() + 24 * 3600 * 1000) date = local(now.getFullYear() - 1, +match[1], +match[2], +match[3], +match[4]);
    } else if ((match = /^(今天|昨天) (\d{2}):(\d{2})/.exec(said)))
      date = local(now.getFullYear(), now.getMonth() + 1, now.getDate() - (match[1] === "昨天" ? 1 : 0), +match[2], +match[3]);
    else if ((match = /^(\d{1,3}) ?(秒|分钟|小时)前/.exec(said)))
      date = new Date(now.getTime() - +match[1] * { 秒: 1000, 分钟: 60000, 小时: 3600000 }[match[2]]);
    else if (said.startsWith("刚刚")) date = new Date(now.getTime());
    return date ? beijingMinute(date) : null;
  }

  /**
   * The posts on the profile page, as the page lists them, at most 30:
   * { id, uid, author, time, text, summary, path }. Only the posts of the
   * page's own author (`uid`) are read; one missing its author, time or link
   * is left out. `text` is the post's headline or its own words (200
   * characters at most); `summary` is the opening of a long post, or whose
   * post was forwarded and how it begins.
   */
  function readProfile(root, { uid, now = new Date() } = {}) {
    const items = [];
    if (!uid) return items;
    for (const el of root.querySelectorAll("article.timeline__item")) {
      if (items.length >= MAX_ITEMS) break;
      const link = el.querySelector("a.date-and-source");
      const path = POST_PATH.exec(link?.getAttribute("href") ?? "");
      const author = text(el.querySelector(".timeline__item__info .user-name"));
      const time = timeOf(text(link), now);
      if (!path || path[1] !== uid || !author || !time) continue;
      const own = el.querySelector(".timeline__item__content");
      const headline = text(own?.querySelector(".timeline__item__title"));
      const body = text(own?.querySelector(".content--description > div"));
      const forward = el.querySelector(".timeline__item__forward");
      const forwarded = forward
        ? `转 ${text(forward.querySelector(".user-name")) || "别人"}：${text(forward.querySelector(".timeline__item__forward__title")) || text(forward.querySelector(".content--description"))}`
        : "";
      const said = headline || body || (forward ? "转发" : "");
      if (!said) continue;
      items.push({
        id: path[2],
        uid,
        author,
        time,
        text: said.slice(0, 200),
        summary: (headline ? body : forwarded).slice(0, 140),
        path: path[0],
      });
    }
    return items;
  }

  // An HTML fragment as one line of text, in one pass: tags dropped (a <br> is
  // a space), the few entities Xueqiu writes turned back into characters.
  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
  function plain(html) {
    const source = String(html ?? "").slice(0, 20000);
    let out = "", inTag = false;
    for (const ch of source) {
      if (inTag) { if (ch === ">") { inTag = false; out += " "; } }
      else if (ch === "<") inTag = true;
      else out += ch;
    }
    return out.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name]).replace(/\s+/g, " ").trim();
  }
  const STATUS_ID = /^\d{1,12}$/;

  /**
   * The author's timeline as Xueqiu answers it (/v4/statuses/user_timeline.json),
   * as the same items readProfile makes, at most 30. Only the posts of `uid`
   * are kept; one missing its number, time or author is left out.
   */
  function readStatuses(data, { uid } = {}) {
    const items = [];
    if (!uid || !Array.isArray(data?.statuses)) return items;
    for (const status of data.statuses) {
      if (items.length >= MAX_ITEMS) break;
      const id = String(status?.id ?? "");
      const at = Number(status?.created_at);
      const author = plain(status?.user?.screen_name).slice(0, 40);
      if (!STATUS_ID.test(id) || String(status?.user_id ?? "") !== uid || !Number.isFinite(at) || at <= 0 || !author) continue;
      const headline = plain(status.title);
      const body = plain(status.description ?? status.text);
      const forward = status.retweeted_status;
      const forwarded = forward && typeof forward === "object"
        ? `转 ${plain(forward.user?.screen_name) || "别人"}：${plain(forward.title) || plain(forward.description)}`
        : "";
      const said = headline || body || (forwarded ? "转发" : "");
      if (!said) continue;
      items.push({
        id,
        uid,
        author,
        time: beijingMinute(new Date(at)),
        text: said.slice(0, 200),
        summary: (headline ? body : forwarded).slice(0, 140),
        path: `/${uid}/${id}`,
      });
    }
    return items;
  }

  /**
   * Asks Xueqiu for the author's first page of posts, the way the profile page
   * does, from a page on xueqiu.com (the login is whatever that page has), and
   * reads them with readStatuses. Rejects when Xueqiu does not answer with them.
   */
  async function readTimeline(uid, ask = (url) => fetch(url, { credentials: "include" })) {
    if (!STATUS_ID.test(String(uid ?? ""))) throw new Error("不是雪球用户的号码。");
    const response = await ask(`/v4/statuses/user_timeline.json?page=1&user_id=${uid}`);
    if (!response.ok) throw new Error(`雪球回答 ${response.status}。`);
    const data = await response.json();
    if (!Array.isArray(data?.statuses)) throw new Error("雪球的回答里没有帖子列表。");
    return readStatuses(data, { uid: String(uid) });
  }

  /**
   * How long until the page should be read again, in milliseconds: half an
   * hour, at any hour of any day. These authors write a few times a day, often
   * in Beijing's night, so the session's hours mean nothing here.
   */
  const nextLook = () => LOOK_MS;

  globalThis.lunhuiXueqiu = { readProfile, readStatuses, readTimeline, plain, timeOf, pageUid, nextLook, MAX_ITEMS };
})();

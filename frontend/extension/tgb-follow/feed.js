// Reading Taoguba's 我的关注 page (https://www.tgb.cn/user/getMoreListAction)
// and deciding when to look again. Plain functions on globalThis.lunhuiFeed,
// so the content script uses them and a test can load this file on its own.
(() => {
  const MAX_ITEMS = 60;
  const text = (el) => String(el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const ID_FROM_REPLY = /\/(\d{1,12})(?:#\d{1,12})?$/;
  const ID_FROM_POST = /^\/a\/([0-9A-Za-z]{6,20})$/;
  const PATH = /^\/a\/[0-9A-Za-z]{6,20}(?:\/\d{1,12})?(?:#\d{1,12})?$/;

  /**
   * The entries on the page, newest first as the page lists them, at most 60:
   * { id, uid, author, time, action ("reply" | "post"), text, thread, summary, path }.
   * An entry missing its author, time or text is left out.
   */
  function readFeed(root) {
    const items = [];
    for (const el of root.querySelectorAll(".superM_content")) {
      if (items.length >= MAX_ITEMS) break;
      const author = el.querySelector(".superM_content_userName");
      const when = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\s*·\s*(\S+)/.exec(text(el.querySelector(".superM_content_time")));
      const own = el.querySelector('[class^="superM_content_text"]');
      if (!author || !when || !own) continue;
      const post = when[2].startsWith("发布");
      const links = [...el.querySelectorAll('a[href^="/a/"]')].map((a) => ({ href: a.getAttribute("href"), text: text(a) }));
      const from = el.querySelector(".superM_content_from a");
      const path = (post ? links[0]?.href : from?.getAttribute("href") ?? own.getAttribute("data-href")) ?? null;
      if (!path || !PATH.test(path)) continue;
      const id = (post ? ID_FROM_POST.exec(path)?.[1] : ID_FROM_REPLY.exec(path)?.[1]) ?? null;
      const said = text(own);
      if (!id || !said) continue;
      items.push({
        id,
        uid: (/^\/blog\/(\d{1,12})$/.exec(author.getAttribute("href") ?? "") ?? [])[1] ?? null,
        author: text(author),
        time: when[1],
        action: post ? "post" : "reply",
        text: said.slice(0, 200),
        thread: post ? "" : text(from).slice(0, 60),
        summary: post ? (links.find((link) => link.text && link.text !== said)?.text ?? "").slice(0, 140) : "",
        path,
      });
    }
    return items;
  }

  // Beijing wall time of `date`: { day (0 Sunday), minutes since midnight }.
  function beijing(date) {
    const shifted = new Date(date.getTime() + 8 * 3600 * 1000);
    return { day: shifted.getUTCDay(), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
  }

  /**
   * How long until the page should be read again, in milliseconds, or null to
   * leave it as it is. Weekdays from 9:10 to 11:35 and 12:55 to 15:05 Beijing
   * time the page is reloaded every five minutes (the owner's choice, 2026-12-09); at other times it is not
   * reloaded at all (what is on it is sent when the owner opens it). Holidays
   * are not known here: on one the page is reloaded for nothing, which is harmless.
   */
  function nextLook(date = new Date()) {
    const { day, minutes } = beijing(date);
    if (day === 0 || day === 6) return null;
    const open = (minutes >= 9 * 60 + 10 && minutes <= 11 * 60 + 35) || (minutes >= 12 * 60 + 55 && minutes <= 15 * 60 + 5);
    return open ? 5 * 60 * 1000 : null;
  }

  globalThis.lunhuiFeed = { readFeed, nextLook, MAX_ITEMS };
})();

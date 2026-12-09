// On one author's Xueqiu profile page (https://xueqiu.com/u/<uid>): read the
// author's posts, hand them to the extension's background (which sends them to
// the workbench), and reload the page every half hour. The posts are read the
// way the page itself gets them (one request for the author's timeline, with
// the owner's own login, nothing kept); when that does not work, from what the
// page shows. Nothing is clicked.
(() => {
  const { readProfile, readTimeline, pageUid, nextLook } = globalThis.lunhuiXueqiu;
  const uid = pageUid(location.pathname);
  if (!uid) return;

  // What was read and what the workbench answered are left on the page as two
  // data attributes of <html>, invisible, so a check from the page can see them.
  const mark = (name, value) => { document.documentElement.dataset[name] = `${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${value}`; };

  // The page fills in its list after it has loaded: wait for the posts,
  // looking every half second, for at most 30 seconds.
  function postsWhenShown(limitMs = 30000) {
    const started = Date.now();
    return new Promise((resolve) => {
      const look = () => {
        const items = readProfile(document, { uid });
        if (items.length || Date.now() - started >= limitMs) resolve(items);
        else setTimeout(look, 500);
      };
      look();
    });
  }

  // The timeline first; the page's own list when Xueqiu does not hand it over.
  async function posts() {
    try {
      const items = await readTimeline(uid);
      if (items.length) return { items, way: "接口" };
    } catch { /* read the page instead */ }
    return { items: await postsWhenShown(), way: "页面" };
  }

  const typing = () => {
    const el = document.activeElement;
    return Boolean(el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable));
  };
  // Not while the owner is typing here, and not once the address is no longer
  // this author's page (the site changes pages without loading a new one).
  function schedule() {
    setTimeout(() => {
      if (pageUid(location.pathname) !== uid) return;
      if (typing()) schedule();
      else location.reload();
    }, nextLook());
  }

  mark("lunhuiFeed", "等帖子出来…");
  posts().then(({ items, way }) => {
    mark("lunhuiFeed", `读到 ${items.length} 条（${way}）`);
    return chrome.runtime.sendMessage({ type: "xueqiu", items }).then(
      (result) => {
        mark("lunhuiResult", result ? `${result.ok ? "" : "没送成："}${result.message}` : "后台没回话");
        // The workbench said this author is not one it follows: the page is the owner's alone, never reloaded.
        if (result?.tracked !== false) schedule();
      },
      (error) => { mark("lunhuiResult", `后台出错：${error?.message ?? error}`); schedule(); },
    );
  });
})();

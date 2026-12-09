// On Taoguba's 我的关注 page: read the entries, hand them to the extension's
// background (which sends them to the workbench), and in trading hours reload
// the page every five minutes. Never while the owner is typing on the page.
(() => {
  const { readFeed, nextLook } = globalThis.lunhuiFeed;

  // What was read and what the workbench answered are left on the page as two
  // data attributes of <html>, invisible, so a check from the page can see them.
  const mark = (name, value) => { document.documentElement.dataset[name] = `${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${value}`; };

  // The page fills in its list after it has loaded: wait for the entries,
  // looking every half second, for at most 30 seconds. A signed-out page never
  // gets any; the background then notes that nothing was read.
  function entriesWhenShown(limitMs = 30000) {
    const started = Date.now();
    return new Promise((resolve) => {
      const look = () => {
        const items = readFeed(document);
        if (items.length || Date.now() - started >= limitMs) resolve(items);
        else setTimeout(look, 500);
      };
      look();
    });
  }

  mark("lunhuiFeed", "等条目出来…");
  entriesWhenShown().then((items) => {
    mark("lunhuiFeed", `读到 ${items.length} 条`);
    return chrome.runtime.sendMessage({ type: "feed", items }).then(
      (result) => mark("lunhuiResult", result ? `${result.ok ? "" : "没送成："}${result.message}` : "后台没回话"),
      (error) => mark("lunhuiResult", `后台出错：${error?.message ?? error}`),
    );
  });

  const typing = () => {
    const el = document.activeElement;
    return Boolean(el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable));
  };
  // Outside trading hours the page is not reloaded, but the time is looked at
  // again every five minutes: a page opened at lunch or the evening before
  // starts reloading by itself once the session is on.
  const OFF_HOURS_LOOK_MS = 5 * 60 * 1000;
  function schedule() {
    const wait = nextLook();
    if (wait === null) {
      setTimeout(schedule, OFF_HOURS_LOOK_MS);
      return;
    }
    setTimeout(() => {
      if (nextLook() === null) schedule();
      else if (typing() || document.querySelector('[id^="addActionReply_"][style*="block"]')) schedule();
      else location.reload();
    }, wait);
  }
  schedule();
})();

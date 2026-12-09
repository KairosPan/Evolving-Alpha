// Sends what the 我的关注 page holds to the workbench on this machine, with the
// key it gets from the workbench itself the first time (nobody copies it). Nothing else leaves:
// no cookies, no account, only the entries' text, author, time and link.
const DEFAULTS = { port: 4174, key: "" };

async function settings() {
  const saved = await chrome.storage.local.get(["port", "key"]);
  return { ...DEFAULTS, ...saved };
}

// Keeps the result for the popup, and hands it back for the page's note.
async function remember(result) {
  const entry = { at: new Date().toISOString(), ...result };
  await chrome.storage.local.set({ last: entry });
  return entry;
}

const base = (port) => `http://127.0.0.1:${Number(port) || DEFAULTS.port}`;

// Asks the workbench for the key (it hands it only to an extension) and keeps it.
async function pair(port) {
  try {
    const response = await fetch(`${base(port)}/api/news/inbox/pair`, { method: "POST" });
    const data = await response.json().catch(() => null);
    if (!response.ok || !/^[0-9a-f]{64}$/.test(data?.key ?? "")) return null;
    await chrome.storage.local.set({ key: data.key });
    return data.key;
  } catch {
    return null;
  }
}

function send(port, key, items) {
  return fetch(`${base(port)}/api/news/inbox`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-News-Key": key },
    body: JSON.stringify({ v: 1, source: "tgb-follow", items }),
  });
}

async function deliver(items) {
  const { port, key: saved } = await settings();
  try {
    // No key yet: get one, even when there is nothing to send, so the way to
    // the workbench is tried either way. A key the workbench no longer takes
    // (it was changed): get the new one and send once more.
    let key = /^[0-9a-f]{64}$/.test(saved) ? saved : await pair(port);
    if (!key) return remember({ ok: false, message: "连不上工作台，拿不到口令：看看它是不是在跑（127.0.0.1）。" });
    if (!items.length) return remember({ ok: false, message: "页面上没有读到条目：可能没登录，或者页面改版了。" });
    let response = await send(port, key, items);
    if (response.status === 403) {
      key = await pair(port);
      if (key) response = await send(port, key, items);
    }
    const data = await response.json().catch(() => null);
    if (response.ok) return remember({ ok: true, message: `送到了 ${data?.kept ?? items.length} 条。` });
    return remember({ ok: false, message: data?.error?.message ?? `工作台回答 ${response.status}。` });
  } catch (error) {
    return remember({ ok: false, message: `连不上工作台（${error?.message ?? error}）：看看它是不是在跑（127.0.0.1）。` });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own content script on the 我的关注 page is listened to.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith("https://www.tgb.cn/user/getMoreListAction")) return;
  if (message?.type !== "feed" || !Array.isArray(message.items)) return;
  deliver(message.items.slice(0, 60)).then(sendResponse, (error) => sendResponse({ ok: false, message: `后台出错：${error?.message ?? error}` }));
  return true; // the answer comes after the delivery
});

// The backup way to Xueqiu: a Chrome of its own (its own user folder, started
// by scripts/xueqiu-chrome.sh, logged in to Xueqiu once by the owner) with its
// debugging port open on this machine only (127.0.0.1:9333). Every half hour
// the workbench asks that Chrome, through the port, to run the extension's own
// reader (extension/tgb-follow/xueqiu.js, readTimeline) inside a Xueqiu page:
// the same one request the profile page makes, with that Chrome's login. The
// posts go into the news tab the way the extension's do (they are cleaned and
// kept by the news service, as data only). Nothing is clicked, no login is
// read or kept by the workbench, and when that Chrome is not open nothing
// happens at all.
import { readFile } from "node:fs/promises";

export const XUEQIU_CHROME_PORT = 9333;
const MINUTE = 60 * 1000;
const LOOK_MS = 30 * MINUTE;
const FIRST_LOOK_MS = 20 * 1000;
const READER = new URL("./extension/tgb-follow/xueqiu.js", import.meta.url);
const XUEQIU_PAGE = /^https:\/\/(?:www\.)?xueqiu\.com\//;
const UID = /^\d{1,12}$/;

// The reader run inside the page, with its globalThis shadowed so the page is
// left as it was; it refuses to run anywhere but xueqiu.com.
function expression(reader, uid) {
  return `(async () => {
    if (!/^(?:www\\.)?xueqiu\\.com$/.test(location.hostname)) throw new Error("不在雪球的页面上。");
    const scope = {};
    (function (globalThis) { ${reader}\n }).call(null, scope);
    return await scope.lunhuiXueqiu.readTimeline(${JSON.stringify(uid)});
  })()`;
}

/**
 * The backup reader. `uids()` is the Xueqiu authors to read (their numbers),
 * `ingest(payload)` takes a delivery like the extension's. `look()` reads
 * once; `start()`/`stop()` run it every half hour; `status()` is the row the
 * news tab shows: off (that Chrome is not open), ok, or failed.
 */
export function createXueqiuChrome({
  uids,
  ingest,
  port = XUEQIU_CHROME_PORT,
  fetchImpl = (url, options) => fetch(url, options),
  WebSocketImpl = globalThis.WebSocket,
  readReader = () => readFile(READER, "utf8"),
  now = () => new Date(),
  everyMs = LOOK_MS,
} = {}) {
  const origin = `http://127.0.0.1:${port}`;
  const socketPrefix = `ws://127.0.0.1:${port}/devtools/page/`;
  let state = { status: "off", at: null, lastOk: null, count: 0, reason: null };
  let timer = null;
  let running = null;

  const ask = async (path, options = {}) => {
    const response = await fetchImpl(`${origin}${path}`, { ...options, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`调试端口回答 ${response.status}。`);
    return response.json();
  };

  // One command to one page over its socket, answered or given up after `ms`.
  function evaluate(socketUrl, source, ms = 30000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(socketUrl);
      const done = (fn, value) => { clearTimeout(timeout); try { ws.close(); } catch { /* closed */ } fn(value); };
      const timeout = setTimeout(() => done(reject, new Error("那个 Chrome 没在时限里回答。")), ms);
      ws.addEventListener("open", () => ws.send(JSON.stringify({
        id: 1, method: "Runtime.evaluate", params: { expression: source, awaitPromise: true, returnByValue: true },
      })));
      ws.addEventListener("message", (event) => {
        let message;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        if (message?.id !== 1) return;
        const thrown = message.result?.exceptionDetails;
        if (message.error || thrown) done(reject, new Error(String(thrown?.exception?.description ?? message.error?.message ?? "页面里出错了。").split("\n")[0].slice(0, 80)));
        else done(resolve, message.result?.result?.value);
      });
      ws.addEventListener("error", () => done(reject, new Error("连不上那个 Chrome 的页面。")));
    });
  }

  // A Xueqiu page in that Chrome to read from: one already open, or a new one.
  async function xueqiuPage() {
    const pages = (await ask("/json/list")).filter((page) => page?.type === "page");
    const open = pages.find((page) => XUEQIU_PAGE.test(String(page.url ?? "")) && String(page.webSocketDebuggerUrl ?? "").startsWith(socketPrefix));
    if (open) return open.webSocketDebuggerUrl;
    const made = await ask(`/json/new?${encodeURIComponent("https://xueqiu.com/")}`, { method: "PUT" });
    const socketUrl = String(made?.webSocketDebuggerUrl ?? "");
    if (!socketUrl.startsWith(socketPrefix)) throw new Error("那个 Chrome 给的页面地址不对。");
    // Wait for the new page to be on Xueqiu, for at most 30 seconds.
    for (let tries = 0; tries < 15; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const ready = await evaluate(socketUrl, `document.readyState === "complete" && location.hostname`, 5000).catch(() => null);
      if (typeof ready === "string" && /^(?:www\.)?xueqiu\.com$/.test(ready)) return socketUrl;
    }
    throw new Error("那个 Chrome 打不开雪球。");
  }

  async function lookOnce() {
    const at = now().toISOString();
    try {
      await ask("/json/version");
    } catch {
      state = { ...state, status: "off", at, reason: null };
      return state;
    }
    try {
      const reader = await readReader();
      const socketUrl = await xueqiuPage();
      let count = 0;
      for (const uid of (await uids()).filter((uid) => UID.test(String(uid)))) {
        const items = await evaluate(socketUrl, expression(reader, String(uid)));
        const result = await ingest({ v: 1, source: "xueqiu-follow", items: Array.isArray(items) ? items.slice(0, 30) : [] }, { via: "chrome" });
        count += result?.kept ?? 0;
      }
      state = { status: "ok", at, lastOk: at, count, reason: null };
    } catch (error) {
      state = { ...state, status: "failed", at, reason: String(error?.message ?? error).slice(0, 80) };
    }
    return state;
  }

  /** Reads once (a look already under way is waited for, not doubled). */
  function look() {
    running ??= lookOnce().finally(() => { running = null; });
    return running;
  }

  function start() {
    if (timer) return;
    const next = (ms) => { timer = setTimeout(() => look().finally(() => { if (timer) next(everyMs); }), ms); timer.unref?.(); };
    next(FIRST_LOOK_MS);
  }
  function stop() {
    clearTimeout(timer);
    timer = null;
  }

  return { look, start, stop, status: () => ({ ...state }) };
}

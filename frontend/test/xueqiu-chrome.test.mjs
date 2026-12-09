import assert from "node:assert/strict";
import { test } from "node:test";
import { createXueqiuChrome } from "../xueqiu-chrome.mjs";

// A Chrome on its debugging port, as far as the reader sees it: the page list,
// a new page, and each page's socket answering Runtime.evaluate.
function fakeChrome({ up = true, pages = [], answer = () => ({ result: { value: [] } }) } = {}) {
  const calls = { http: [], evaluated: [] };
  const fetchImpl = async (url, options = {}) => {
    calls.http.push(`${options.method ?? "GET"} ${url}`);
    if (!up) throw new Error("ECONNREFUSED");
    const path = new URL(url).pathname;
    const body = path === "/json/version" ? { Browser: "Chrome/158" }
      : path === "/json/list" ? pages
      : path === "/json/new" ? { type: "page", url: "https://xueqiu.com/", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/NEW" }
      : null;
    return { ok: body !== null, status: body ? 200 : 404, json: async () => body };
  };
  class FakeSocket {
    constructor(url) { this.url = url; this.listeners = {}; queueMicrotask(() => this.emit("open")); }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    emit(type, event) { for (const fn of this.listeners[type] ?? []) fn(event); }
    send(text) {
      const { id, params } = JSON.parse(text);
      calls.evaluated.push({ url: this.url, expression: params.expression });
      const result = answer(params.expression, this.url);
      queueMicrotask(() => this.emit("message", { data: JSON.stringify({ id, result }) }));
    }
    close() {}
  }
  return { fetchImpl, WebSocketImpl: FakeSocket, calls };
}

const XQ_PAGE = { type: "page", url: "https://xueqiu.com/u/1247347556", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/A" };
const post = (uid, id) => ({ id: String(id), uid, author: "某人", time: "2026-12-09 08:44", text: "帖子", summary: "", path: `/${uid}/${id}` });

test("that Chrome not open: off, and nothing else is tried", async () => {
  const chrome = fakeChrome({ up: false });
  const ingested = [];
  const reader = createXueqiuChrome({ ...chrome, uids: () => ["1247347556"], ingest: async (p) => { ingested.push(p); return { kept: 0 }; }, readReader: async () => "" });
  const state = await reader.look();
  assert.equal(state.status, "off");
  assert.deepEqual(chrome.calls.http, ["GET http://127.0.0.1:9333/json/version"]);
  assert.equal(ingested.length, 0);
});

test("each author is read inside the open Xueqiu page and handed in as the extension's delivery", async () => {
  const chrome = fakeChrome({
    pages: [{ type: "page", url: "https://evil.example/", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/E" }, XQ_PAGE],
    answer: (expression) => ({ result: { value: [post(/readTimeline\("(\d+)"\)/.exec(expression)[1], 7)] } }),
  });
  const ingested = [];
  const reader = createXueqiuChrome({
    ...chrome, uids: () => ["1247347556", "1102105103", "../x"], readReader: async () => "/* reader */",
    ingest: async (payload, options) => { ingested.push({ payload, options }); return { kept: 1 }; },
    now: () => new Date("2026-12-09T03:00:00Z"),
  });
  const state = await reader.look();
  assert.equal(state.status, "ok");
  assert.equal(state.count, 2);
  assert.ok(chrome.calls.evaluated.every((call) => call.url === XQ_PAGE.webSocketDebuggerUrl), "only the Xueqiu page is used");
  assert.equal(chrome.calls.evaluated.length, 2, "a number that is not one is never asked for");
  assert.match(chrome.calls.evaluated[0].expression, /xueqiu\\\.com\$\/\.test\(location\.hostname\)/);
  assert.match(chrome.calls.evaluated[0].expression, /\/\* reader \*\//);
  assert.deepEqual(ingested.map((call) => [call.payload.source, call.payload.items[0].uid, call.options.via]),
    [["xueqiu-follow", "1247347556", "chrome"], ["xueqiu-follow", "1102105103", "chrome"]]);
});

test("no Xueqiu page open: one is opened, and a socket elsewhere than this machine is refused", async () => {
  const chrome = fakeChrome({ pages: [], answer: (expression) => expression.startsWith("document.readyState")
    ? { result: { value: "xueqiu.com" } } : { result: { value: [] } } });
  const reader = createXueqiuChrome({ ...chrome, uids: () => ["1247347556"], readReader: async () => "", ingest: async () => ({ kept: 0 }) });
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realTimeout(fn, ms >= 2000 && ms < 5000 ? 0 : ms, ...rest);
  try {
    assert.equal((await reader.look()).status, "ok");
  } finally {
    globalThis.setTimeout = realTimeout;
  }
  assert.ok(chrome.calls.http.includes("PUT http://127.0.0.1:9333/json/new?https%3A%2F%2Fxueqiu.com%2F"));

  const far = fakeChrome({ pages: [{ ...XQ_PAGE, webSocketDebuggerUrl: "ws://10.0.0.5:9333/devtools/page/A" }] });
  far.fetchImpl = ((inner) => async (url, options) => (new URL(url).pathname === "/json/new"
    ? { ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: "ws://10.0.0.5:9333/devtools/page/B" }) }
    : inner(url, options)))(far.fetchImpl);
  const refused = createXueqiuChrome({ ...far, uids: () => ["1247347556"], readReader: async () => "", ingest: async () => ({ kept: 0 }) });
  const state = await refused.look();
  assert.equal(state.status, "failed");
  assert.match(state.reason, /页面地址不对/);
  assert.equal(far.calls.evaluated.length, 0);
});

test("an error inside the page is a failed look with the page's first line", async () => {
  const chrome = fakeChrome({ pages: [XQ_PAGE], answer: () => ({ result: { type: "object" }, exceptionDetails: { exception: { description: "Error: 雪球回答 400。\n    at x" } } }) });
  const reader = createXueqiuChrome({ ...chrome, uids: () => ["1247347556"], readReader: async () => "", ingest: async () => ({ kept: 0 }) });
  const state = await reader.look();
  assert.equal(state.status, "failed");
  assert.equal(state.reason, "Error: 雪球回答 400。");
});

import test from "node:test";
import assert from "node:assert/strict";
import { esc, readJson, writeJson } from "../page-io.js";

// Swaps globalThis.fetch for one test; `answer(url, options)` gives the response or throws.
function fakeFetch(t, answer) {
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (url, options) => {
    calls.push({ url, options });
    return answer(url, options);
  } });
  t.after(() => Object.defineProperty(globalThis, "fetch", original));
  return calls;
}
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
// Settles only when its signal aborts, as a real fetch does.
const hanging = (url, options) => new Promise((resolve, reject) => {
  options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
});

test("esc makes any value inert in text and in attributes", () => {
  assert.equal(esc(`<img src=x onerror="a('b')">&`), "&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;");
  assert.equal(esc(null), "");
  assert.equal(esc(undefined), "");
  assert.equal(esc(12.5), "12.5");
});

test("readJson: a plain no-store GET that gives the parsed body", async (t) => {
  const calls = fakeFetch(t, () => json(200, { a: 1 }));
  assert.deepEqual(await readJson("/api/x"), { a: 1 });
  const { options } = calls[0];
  assert.equal(calls[0].url, "/api/x");
  assert.equal(options.cache, "no-store");
  assert.ok(options.signal instanceof AbortSignal);
  assert.ok(!("method" in options) && !("headers" in options) && !("body" in options));
});

test("readJson: a refusal rejects with the status and the server's reason", async (t) => {
  fakeFetch(t, (url) => (url === "/reason" ? json(400, { error: { code: "INVALID_REQUEST", message: "题材编号不对。" } }) : json(503, "not json")));
  await assert.rejects(readJson("/reason"), (error) => error.status === 400 && error.serverMessage === "题材编号不对。");
  await assert.rejects(readJson("/plain"), (error) => error.status === 503 && error.serverMessage === null);
});

test("readJson: no answer, a timeout, or the caller's abort all reject", async (t) => {
  let mode = "down";
  const calls = fakeFetch(t, (url, options) => (mode === "down" ? Promise.reject(new TypeError("Failed to fetch")) : hanging(url, options)));
  await assert.rejects(readJson("/x"), TypeError);
  mode = "hang";
  await assert.rejects(readJson("/x", { timeoutMs: 5 }), { name: "AbortError" });
  const caller = new AbortController();
  const pending = readJson("/x", { signal: caller.signal });
  caller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  // A signal that is already aborted never lets the request run.
  const before = calls.length;
  await assert.rejects(readJson("/x", { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(calls.length, before);
});

test("writeJson: a JSON body with the token, answered as { ok, status, data, message }", async (t) => {
  const calls = fakeFetch(t, (url) => (url === "/bad" ? json(400, { error: { code: "INVALID_REQUEST", message: "自选最多 16 只。" } }) : json(200, { saved: true })));
  const result = await writeJson("PUT", "/api/watchlist", { symbols: ["sz002050"] }, { getToken: () => "tok" });
  assert.deepEqual(result, { ok: true, status: 200, data: { saved: true }, message: null });
  const { options } = calls[0];
  assert.equal(options.method, "PUT");
  assert.deepEqual(options.headers, { "X-Workbench-Token": "tok", "Content-Type": "application/json" });
  assert.equal(options.body, '{"symbols":["sz002050"]}');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(await writeJson("PUT", "/bad", {}, { getToken: () => "tok" }),
    { ok: false, status: 400, data: { error: { code: "INVALID_REQUEST", message: "自选最多 16 只。" } }, message: "自选最多 16 只。" });
});

test("writeJson: no body means no Content-Type and no body; an empty answer has no data", async (t) => {
  const calls = fakeFetch(t, () => ({ ok: true, status: 204, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } }));
  assert.deepEqual(await writeJson("DELETE", "/api/themes/robotics", undefined, { getToken: () => "tok" }), { ok: true, status: 204, data: null, message: null });
  assert.deepEqual(calls[0].options.headers, { "X-Workbench-Token": "tok" });
  assert.ok(!("body" in calls[0].options));
  // Without a token function the header is still sent, empty, and the server refuses.
  await writeJson("DELETE", "/x");
  assert.deepEqual(calls[1].options.headers, { "X-Workbench-Token": "" });
});

test("writeJson: a token function that throws gives a rejected promise, and nothing is sent", async (t) => {
  const calls = fakeFetch(t, () => json(200, {}));
  let pending;
  assert.doesNotThrow(() => { pending = writeJson("PUT", "/x", {}, { getToken: () => { throw new Error("no token yet"); } }); });
  await assert.rejects(pending, /no token yet/);
  assert.equal(calls.length, 0);
});

test("writeJson: a request that never got an answer rejects", async (t) => {
  let mode = "down";
  fakeFetch(t, (url, options) => (mode === "down" ? Promise.reject(new TypeError("Failed to fetch")) : hanging(url, options)));
  await assert.rejects(writeJson("PUT", "/x", {}, { getToken: () => "tok" }), TypeError);
  mode = "hang";
  await assert.rejects(writeJson("PUT", "/x", {}, { getToken: () => "tok", timeoutMs: 5 }), { name: "AbortError" });
});

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fetchBoundedJson } from "../bounded-fetch.mjs";

const URL_ = "https://example.test/data";
const base = { maxBytes: 1024, label: "测试源" };
const json = (value) => new Response(JSON.stringify(value));
// A body whose cancel is observable: `cancelled` holds the reason once cancelled.
// It sends `chunks`, then stalls (or, if `endless`, keeps sending 512 bytes).
function watchedBody({ chunks = [], endless = false } = {}) {
  const watch = { cancelled: undefined };
  watch.stream = new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else if (endless) controller.enqueue(new Uint8Array(512));
    },
    cancel(reason) { watch.cancelled = reason ?? "cancelled"; },
  });
  return watch;
}

test("happy path: one request with exactly the given headers, the JSON back", async () => {
  const seen = [];
  const result = await fetchBoundedJson(URL_, { ...base, headers: { Accept: "application/json" }, fetchImpl: async (url, options) => {
    seen.push({ url, options });
    return json({ ok: [1, 2] });
  } });
  assert.deepEqual(result, { ok: [1, 2] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, URL_);
  const { signal, ...rest } = seen[0].options;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  assert.deepEqual(rest, { redirect: "error", headers: { Accept: "application/json" } });
});

test("timeout: the request's signal is aborted with the timeout error", async () => {
  let signal;
  await assert.rejects(fetchBoundedJson(URL_, { ...base, timeoutMs: 20, fetchImpl: (url, options) => { signal = options.signal; return new Promise(() => {}); } }),
    { code: "PROVIDER_TIMEOUT", message: "测试源请求超时。" });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.code, "PROVIDER_TIMEOUT");
  // A fetch that honours the signal rejects with its reason: still a timeout.
  await assert.rejects(fetchBoundedJson(URL_, { ...base, timeoutMs: 20, fetchImpl: (url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) }), { code: "PROVIDER_TIMEOUT" });
});

test("timeout while the body is being read: the body is cancelled with the timeout error", async () => {
  const body = watchedBody();
  await assert.rejects(fetchBoundedJson(URL_, { ...base, timeoutMs: 20, fetchImpl: async () => new Response(body.stream) }), { code: "PROVIDER_TIMEOUT" });
  await delay(5);
  assert.equal(body.cancelled?.code, "PROVIDER_TIMEOUT");
});

test("a response that arrives after the timeout has its body cancelled", async () => {
  const body = watchedBody();
  await assert.rejects(fetchBoundedJson(URL_, { ...base, timeoutMs: 10, fetchImpl: async () => { await delay(30); return new Response(body.stream); } }), { code: "PROVIDER_TIMEOUT" });
  await delay(40);
  assert.notEqual(body.cancelled, undefined);
});

test("a non-OK status is refused and its body cancelled, not left open", async () => {
  const body = watchedBody({ chunks: [new TextEncoder().encode("down")] });
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => new Response(body.stream, { status: 503 }) }),
    { code: "PROVIDER_HTTP_ERROR", message: "测试源数据源暂不可用。" });
  await delay(5);
  assert.notEqual(body.cancelled, undefined);
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => null }), { code: "PROVIDER_HTTP_ERROR" });
});

test("an oversized body is refused, whether declared or streamed, and cancelled", async () => {
  const declared = watchedBody({ chunks: [new Uint8Array(10)] });
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => new Response(declared.stream, { headers: { "content-length": "1025" } }) }),
    { code: "RESPONSE_TOO_LARGE", message: "测试源响应超过大小限制。" });
  await delay(5);
  assert.notEqual(declared.cancelled, undefined);

  const streamed = watchedBody({ endless: true });
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => new Response(streamed.stream) }), { code: "RESPONSE_TOO_LARGE" });
  assert.notEqual(streamed.cancelled, undefined);

  // A response without a readable stream is read whole and still capped.
  const plain = { ok: true, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(1025) };
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => plain }), { code: "RESPONSE_TOO_LARGE" });
  assert.deepEqual(await fetchBoundedJson(URL_, { ...base, fetchImpl: async () => ({ ok: true, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode("[1]").buffer }) }), [1]);
});

test("a body that is not UTF-8 JSON is a format error", async () => {
  for (const bytes of [new Uint8Array([0x7b, 0xff, 0x7d]), new TextEncoder().encode("cb({})"), new Uint8Array()])
    await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => new Response(bytes) }), { code: "PROVIDER_FORMAT", message: "测试源响应不是有效的 JSON。" });
});

test("a network failure passes through once; bad settings never call fetch", async () => {
  let calls = 0;
  const failure = new TypeError("fetch failed");
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => { calls++; throw failure; } }), (error) => error === failure);
  assert.equal(calls, 1);
  const fetchImpl = async () => { calls++; return json({}); };
  for (const options of [{ ...base, fetchImpl: "fetch" }, { ...base, fetchImpl, timeoutMs: 0 }, { ...base, fetchImpl, timeoutMs: 30001 },
    { ...base, fetchImpl, timeoutMs: 1.5 }, { ...base, fetchImpl, maxBytes: 0 }, { ...base, fetchImpl, maxBytes: undefined }])
    await assert.rejects(fetchBoundedJson(URL_, options), TypeError);
  assert.equal(calls, 1);
});

test("an error status is passed on with the error, so a caller can tell a 406 from a 500", async () => {
  await assert.rejects(fetchBoundedJson(URL_, { ...base, fetchImpl: async () => new Response("no", { status: 406 }) }),
    { code: "PROVIDER_HTTP_ERROR", status: 406 });
});

// Browser I/O shared by the workbench pages: escaping for HTML, and bounded
// JSON reads and writes to the workbench's own server. A write carries the
// session token in X-Workbench-Token.
const TIMEOUT_MS = 12000;

export const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The reason the server gave in its { error: { message } } shape, if any.
const reasonOf = (data) => (typeof data?.error?.message === "string" && data.error.message.trim() ? data.error.message.slice(0, 200) : null);

// Runs request(signal), aborting it after timeoutMs or when `outer` aborts. The
// timer is dropped as soon as either happens, so nothing outlives the request.
async function bounded(timeoutMs, outer, request) {
  if (outer?.aborted) throw outer.reason;
  const controller = new AbortController();
  const abort = () => {
    clearTimeout(timer);
    controller.abort();
  };
  const timer = setTimeout(abort, timeoutMs);
  outer?.addEventListener("abort", abort, { once: true });
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  }
}

/**
 * A no-store GET. Resolves to the parsed body of a 2xx answer. Rejects when
 * there is no answer (offline, timed out, aborted through `signal`), and on any
 * other status with an Error carrying `status` and `serverMessage` (the
 * server's reason, or null).
 */
export function readJson(url, { timeoutMs = TIMEOUT_MS, signal } = {}) {
  return bounded(timeoutMs, signal, async (bound) => {
    const response = await fetch(url, { signal: bound, cache: "no-store" });
    if (response.ok) return response.json();
    let data = null;
    try { data = await response.json(); } catch { /* no reason given */ }
    throw Object.assign(new Error(`服务响应 ${response.status}`), { status: response.status, serverMessage: reasonOf(data) });
  });
}

/**
 * A write with the session token. A JSON body and its Content-Type go only
 * when `body` is not undefined, so a bodiless DELETE works. Resolves to
 * { ok, status, data, message } for any answer (`data` is null when the answer
 * has no JSON; `message` is the server's reason or null). Rejects only when no
 * answer came (offline, timed out), or when `getToken` throws: never throws
 * where it is called.
 */
export async function writeJson(method, url, body, { getToken, timeoutMs = TIMEOUT_MS } = {}) {
  const headers = { "X-Workbench-Token": String(getToken?.() ?? "") };
  const options = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  return bounded(timeoutMs, undefined, async (signal) => {
    const response = await fetch(url, { ...options, signal });
    let data = null;
    try { data = await response.json(); } catch { /* an empty or non-JSON answer */ }
    return { ok: response.ok, status: response.status, data, message: reasonOf(data) };
  });
}

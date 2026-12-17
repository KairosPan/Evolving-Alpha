// One GET for a JSON document, with a hard deadline and a size cap. The
// deadline covers the whole exchange: the response and every byte of its body.
// On timeout the request's signal is aborted with the timeout error, and a
// body being read is cancelled with it. A body that will not be read (an error
// status, a declared size over the cap, a response that came too late) is
// cancelled rather than left open. Never retries.

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

// Cancel a body we will not read; nothing about it may throw or reject.
function discard(body) {
  try { Promise.resolve(body?.cancel?.()).catch(() => {}); } catch {}
}

/**
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes: number,
 *   headers?: Record<string, string>, label: string }} options
 *   `label` names the source in error messages, e.g. "涨停池".
 * @returns {Promise<unknown>} the parsed JSON
 * Errors carry `code`: PROVIDER_TIMEOUT, PROVIDER_HTTP_ERROR (with the
 * response's `status` when it had one),
 * RESPONSE_TOO_LARGE, PROVIDER_FORMAT (not UTF-8, or not JSON). A failure
 * thrown by `fetchImpl` itself (e.g. a network TypeError) passes through
 * unchanged. Bad settings are a TypeError before any request.
 */
export async function fetchBoundedJson(url, options = {}) {
  let text;
  try { text = await fetchBoundedText(url, options); }
  catch (cause) {
    if (cause?.code === "PROVIDER_FORMAT") throw error("PROVIDER_FORMAT", `${options.label}响应不是有效的 JSON。`);
    throw cause;
  }
  try { return JSON.parse(text); }
  catch { throw error("PROVIDER_FORMAT", `${options.label}响应不是有效的 JSON。`); }
}

/**
 * The same exchange as fetchBoundedJson, for a page that is not JSON: resolves
 * to the body decoded as UTF-8. PROVIDER_FORMAT here means not UTF-8.
 */
export async function fetchBoundedText(url, { fetchImpl = fetch, timeoutMs = 7000, maxBytes, headers = {}, label } = {}) {
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new TypeError(`${label}请求设置无效。`);
  const tooLarge = () => error("RESPONSE_TOO_LARGE", `${label}响应超过大小限制。`);
  const controller = new AbortController();
  const timeoutError = error("PROVIDER_TIMEOUT", `${label}请求超时。`);
  let reader, timer;
  const cancelReader = () => { reader?.cancel(controller.signal.reason).catch(() => {}); };
  controller.signal.addEventListener("abort", cancelReader, { once: true });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(timeoutError); reject(timeoutError); }, timeoutMs);
  });
  const request = async () => {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: "error", headers });
    if (controller.signal.aborted) {
      discard(response?.body);
      throw timeoutError;
    }
    if (!response?.ok) {
      discard(response?.body);
      throw Object.assign(error("PROVIDER_HTTP_ERROR", `${label}数据源暂不可用。`),
        Number.isSafeInteger(response?.status) ? { status: response.status } : {});
    }
    if (Number(response.headers?.get?.("content-length")) > maxBytes) {
      discard(response.body);
      throw tooLarge();
    }
    let bytes;
    if (response.body?.getReader) {
      reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (controller.signal.aborted) throw timeoutError;
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw tooLarge();
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); reader = undefined; }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) throw tooLarge();
    }
    if (controller.signal.aborted) throw timeoutError;
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw error("PROVIDER_FORMAT", `${label}响应不是有效的 UTF-8 文本。`); }
  };
  try { return await Promise.race([request(), timeout]); }
  finally { clearTimeout(timer); controller.signal.removeEventListener("abort", cancelReader); }
}

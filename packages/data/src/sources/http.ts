// The one HTTP helper adapters use: every request has a timeout, failures are retried a bounded number of times with
// backoff, and requests are never issued in parallel by the capture (it awaits each one). A hung socket must not hang
// a capture; that was the lesson of the D-tier ingest.
import type { FetchOptions } from "#data/sources/types.ts";

export const REQUEST_TIMEOUT_MS = 15_000;
export const BACKOFF_MS: readonly number[] = [2_000, 5_000, 10_000];
const MAX_BYTES = 4 * 1024 * 1024;

/** The request did not produce a body (timeout, reset, HTTP error): a network miss. */
export class SourceRequestError extends Error {}
/** A body arrived but failed the adapter's strict parse: recorded as PARSE_ERROR, never as a network miss. */
export class SourceFormatError extends Error {}
/** The source cannot serve this code at all (e.g. an exchange it does not cover). */
export class SourceUnsupportedError extends Error {}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function once(url: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error", headers: { accept: "application/json,text/plain,*/*" } });
  if (!res.ok) throw new SourceRequestError(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new SourceRequestError(`response of ${buf.byteLength} bytes exceeds ${MAX_BYTES}`);
  return new TextDecoder("utf-8").decode(buf);
}

/** GET `url` as text: 1 + BACKOFF_MS.length attempts, each bounded by `timeoutMs`. Throws SourceRequestError naming `what`. */
export async function getText(url: string, what: string, opts: FetchOptions & { timeoutMs?: number; backoffMs?: readonly number[] } = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleep = opts.sleep ?? realSleep;
  const delays = opts.backoffMs ?? BACKOFF_MS;
  let last: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await once(url, opts.timeoutMs ?? REQUEST_TIMEOUT_MS, fetchImpl);
    } catch (e) {
      last = e;
      if (attempt < delays.length) await sleep(delays[attempt] as number);
    }
  }
  const why = last instanceof Error ? `${last.name}: ${last.message}` : String(last);
  throw new SourceRequestError(`${what} failed after ${delays.length + 1} attempts: ${why}`);
}

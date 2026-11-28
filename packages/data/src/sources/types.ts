// Source interfaces of the M/E forward archive. Adapters are the only code that touches the network; the archive and
// the capture CLI see validated values only. No adapter takes credentials.
import type { Code, IsoDate } from "#data/types.ts";
import type { MinuteBar } from "#data/m1.ts";

export interface FetchOptions {
  /** Injected for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** An M-tier source: the one-minute bars of one code on one date, in archive units (分, 股). Throws on failure. */
export interface MinuteSource {
  readonly name: string;
  readonly version: string;
  fetchDay(code: Code, date: IsoDate, opts?: FetchOptions): Promise<MinuteBar[]>;
}

/**
 * An E-tier source: every event whose availableAt falls on `date` (Asia/Shanghai), as e-event/1 records (validated
 * again by the capture). Throws on failure.
 */
export interface EventSource {
  readonly name: string;
  readonly version: string;
  fetchDay(date: IsoDate, opts?: FetchOptions): Promise<unknown[]>;
}

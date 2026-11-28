// M-tier adapter on Tencent public quotes (no key, no login).
//
// Endpoint: GET https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=<code>,m1,,320
// This is Tencent's public minute-kline endpoint, the sibling of the day-kline endpoint the workbench uses
// (frontend/market-provider.mjs: web.ifzq.gtimg.cn/appstock/app/fqkline/get, and qt.gtimg.cn for quotes). The
// workbench does not call the minute endpoint, and this branch has never called it live. The documented body is
//   {"code":0,"msg":"","data":{"<code>":{"m1":[["YYYYMMDDHHMM","open","close","high","low","volume", ...], ...], ...}}}
// with prices in 元 and volume in 手 (100 股); later row elements vary and are ignored. Only the most recent ~320 bars
// are served, so a day can only be captured on that day, after the close. The fixture under
// packages/data/test/fixtures/ was authored from this documented format, not recorded from a live response; the first
// live capture is the check of field order and units, and is part of the M/E certification.
//
// The endpoint gives no turnover per minute, so `amount` is archived empty (null).
import type { Code, IsoDate } from "#data/types.ts";
import type { MinuteBar } from "#data/m1.ts";
import { minuteBarViolation } from "#data/m1.ts";
import { getText, SourceFormatError, SourceUnsupportedError } from "#data/sources/http.ts";
import type { FetchOptions, MinuteSource } from "#data/sources/types.ts";

export const TENCENT_MINUTE_URL = "https://ifzq.gtimg.cn/appstock/app/kline/mkline";
const SUPPORTED = /^(sh|sz)\d{6}$/;

export class TencentMinuteFormatError extends SourceFormatError {}

/** 元 string with at most 2 significant decimals -> 分, exactly (no float arithmetic). */
function cents(v: unknown, code: Code): number {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(v));
  const frac = m?.[2] ?? "";
  if (!m || !/^0*$/.test(frac.slice(2))) throw new TencentMinuteFormatError(`tencent m1 ${code}: bad price ${String(v)}`);
  const n = Number(m[1]) * 100 + Number(frac.slice(0, 2).padEnd(2, "0"));
  if (!Number.isSafeInteger(n) || n <= 0) throw new TencentMinuteFormatError(`tencent m1 ${code}: bad price ${String(v)}`);
  return n;
}

/** 手 string, integral (trailing ".00" allowed) -> 股. */
function shares(v: unknown, code: Code): number {
  const m = /^(\d+)(?:\.(0+))?$/.exec(String(v));
  const n = m ? Number(m[1]) * 100 : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new TencentMinuteFormatError(`tencent m1 ${code}: bad volume ${String(v)}`);
  return n;
}

/** Parses a minute-kline body and returns the bars of `date` only, ascending; other days' rows are ignored. */
export function parseTencentMinute(text: string, code: Code, date: IsoDate): MinuteBar[] {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new TencentMinuteFormatError(`tencent m1 ${code}: response is not JSON`);
  }
  const r = root as { code?: unknown; data?: unknown };
  if (r.code !== 0 && r.code !== "0") throw new TencentMinuteFormatError(`tencent m1 ${code}: error status ${String(r.code)}`);
  if (!r.data || Array.isArray(r.data) || typeof r.data !== "object") throw new TencentMinuteFormatError(`tencent m1 ${code}: no data object`);
  const node = (r.data as Record<string, { m1?: unknown } | undefined>)[code];
  if (!node || !Array.isArray(node.m1)) throw new TencentMinuteFormatError(`tencent m1 ${code}: no "m1" rows`);
  const prefix = date.replaceAll("-", "");
  const out: MinuteBar[] = [];
  for (const row of node.m1 as unknown[]) {
    if (!Array.isArray(row) || row.length < 6 || !/^\d{12}$/.test(String(row[0]))) throw new TencentMinuteFormatError(`tencent m1 ${code}: bad row ${JSON.stringify(row)}`);
    const ts = String(row[0]);
    if (!ts.startsWith(prefix)) continue;
    const bar: MinuteBar = {
      code,
      minute: `${ts.slice(8, 10)}:${ts.slice(10, 12)}`,
      open: cents(row[1], code),
      close: cents(row[2], code),
      high: cents(row[3], code),
      low: cents(row[4], code),
      volume: shares(row[5], code),
      amount: null,
    };
    const bad = minuteBarViolation(bar);
    if (bad) throw new TencentMinuteFormatError(`tencent m1 ${code} ${ts}: ${bad}`);
    const prev = out[out.length - 1];
    if (prev && prev.minute >= bar.minute) throw new TencentMinuteFormatError(`tencent m1 ${code} ${ts}: rows not strictly ascending`);
    out.push(bar);
  }
  return out;
}

export const tencentMinute: MinuteSource = {
  name: "tencent-minute",
  version: "mkline-m1/1",
  supports: (code: Code) => SUPPORTED.test(code),
  async fetchDay(code: Code, date: IsoDate, opts: FetchOptions = {}): Promise<MinuteBar[]> {
    if (!SUPPORTED.test(code)) throw new SourceUnsupportedError(`tencent m1 ${code}: unsupported exchange (sh/sz only)`);
    const url = `${TENCENT_MINUTE_URL}?param=${code},m1,,320`;
    const body = await getText(url, `tencent m1 ${code}`, opts);
    return parseTencentMinute(body, code, date);
  },
};

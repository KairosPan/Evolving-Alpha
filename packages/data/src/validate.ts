import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";

/**
 * Listed stocks that have no row on a day the store has data for.
 * A suspended row is a row, so it does not count; days before listing and after delisting do not count either.
 * The delisting day itself is still expected to have a row.
 */
export function findMissingRows(store: DailyStore): { date: IsoDate; codes: Code[] }[] {
  const stocks = [...store.tradingDays()]
    .filter((d) => d >= store.firstDate && d <= store.lastDate && store.availability(d) !== undefined);
  const out: { date: IsoDate; codes: Code[] }[] = [];
  const listed = stockSecurities(store);
  for (const date of stocks) {
    const present = new Set(store.codesOn(date));
    const codes = listed
      .filter((s) => s.listDate <= date && (s.delistDate === null || date <= s.delistDate) && !present.has(s.code))
      .map((s) => s.code)
      .sort();
    if (codes.length > 0) out.push({ date, codes });
  }
  return out;
}

function stockSecurities(store: DailyStore) {
  // The store exposes securities only by code, so recover the code universe from the rows themselves
  // plus every code ever seen on any day.
  const seen = new Set<Code>();
  for (const d of store.tradingDays()) {
    if (store.availability(d) === undefined) continue;
    for (const c of store.codesOn(d)) seen.add(c);
  }
  const out = [];
  for (const code of [...seen].sort()) {
    const s = store.security(code);
    if (s && s.kind === "STOCK") out.push(s);
  }
  return out;
}

export interface ThirdPartyBar {
  date: IsoDate;
  open: number;
  high: number;
  low: number;
  close: number;
} // 分

export interface BarMismatch {
  date: IsoDate;
  field: string;
  ours: number;
  theirs: number;
}

const FIELDS = ["open", "high", "low", "close"] as const;

/**
 * Exact-cent comparison, keyed by date. `compared` counts third-party bars; `matched` counts those
 * with all four prices equal. A third-party date with no row of ours is a mismatch on field "missing_row"
 * (ours 0, theirs = their close). Dates only we have are not compared (the third party may omit suspended days).
 */
export function compareBars(
  ours: readonly DailyBar[],
  theirs: readonly ThirdPartyBar[],
): { compared: number; matched: number; mismatches: BarMismatch[] } {
  const byDate = new Map(ours.map((b) => [b.date, b]));
  const mismatches: BarMismatch[] = [];
  let matched = 0;
  for (const t of theirs) {
    const o = byDate.get(t.date);
    if (!o) {
      mismatches.push({ date: t.date, field: "missing_row", ours: 0, theirs: t.close });
      continue;
    }
    let ok = true;
    for (const f of FIELDS) {
      if (o[f] !== t[f]) {
        ok = false;
        mismatches.push({ date: t.date, field: f, ours: o[f], theirs: t[f] });
      }
    }
    if (ok) matched++;
  }
  return { compared: theirs.length, matched, mismatches };
}

/** Parses a Tencent unadjusted day-kline body: data.<code>.day rows are [date, open, close, high, low, volume(手)]. */
export function parseTencentDayKline(text: string, code: Code): ThirdPartyBar[] {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error(`tencent ${code}: response is not JSON`);
  }
  const r = root as { code?: unknown; data?: Record<string, { day?: unknown }> | unknown[] };
  if (r.code !== 0 && r.code !== "0") throw new Error(`tencent ${code}: error status ${String(r.code)}`);
  if (!r.data || Array.isArray(r.data) || typeof r.data !== "object") throw new Error(`tencent ${code}: no data object`);
  const node = r.data[code];
  if (!node || !Array.isArray(node.day)) throw new Error(`tencent ${code}: no unadjusted "day" rows`);
  // Exact: digits beyond the 2nd decimal must all be zero; no float arithmetic.
  const cents = (v: unknown): number => {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(String(v));
    const frac = m?.[2] ?? "";
    if (!m || !/^0*$/.test(frac.slice(2))) throw new Error(`tencent ${code}: bad price ${String(v)}`);
    const n = Number(m[1]) * 100 + Number(frac.slice(0, 2).padEnd(2, "0"));
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`tencent ${code}: bad price ${String(v)}`);
    return n;
  };
  return node.day.map((row: unknown) => {
    if (!Array.isArray(row) || !/^\d{4}-\d{2}-\d{2}$/.test(String(row[0]))) throw new Error(`tencent ${code}: bad row`);
    return { date: String(row[0]), open: cents(row[1]), close: cents(row[2]), high: cents(row[3]), low: cents(row[4]) };
  });
}

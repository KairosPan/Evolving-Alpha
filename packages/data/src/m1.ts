// M tier (one-minute bars) of the forward archive, design §16. Layout, one file per trading day:
//   <store>/m1/bars/YYYY/YYYY-MM-DD.csv   all codes, sorted by code then minute
//   <store>/m1/bars/YYYY/YYYY-MM-DD.json  manifest (contracts/m1-day-manifest.schema.json), written last
// Units follow D1: prices and amount in 分 (integer), volume in 股. `amount` is empty when the source does not give it.
// The same-minute volume baseline (同刻量能基线) is derived from earlier archived days, never stored, so a day file
// depends on nothing but that day's capture.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Code, IsoDate } from "#data/types.ts";
import { DataContractError } from "#data/format.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { sha256Hex } from "#data/hash.ts";
import { archivedDates, cstDate, cstMs, dayRel, instantMs } from "#data/forward.ts";

export const M1_DIR = "m1/bars";
export const M1_HEADER = "code,minute,open,high,low,close,volume,amount";

export interface MinuteBar {
  code: Code;
  minute: string; // "HH:MM", the source's label for the bar
  open: number; // 分
  high: number;
  low: number;
  close: number;
  volume: number; // 股
  amount: number | null; // 分; null = not provided by the source
}

/** Why a requested code has no bars in the day file. PARSE_ERROR is a strict-parse failure, never a network miss. */
export type MissingKind = "NETWORK" | "PARSE_ERROR" | "NO_BARS" | "TRUNCATED" | "UNSUPPORTED" | "OTHER";
export interface MissingCode {
  code: Code;
  kind: MissingKind;
  reason: string;
}

export interface M1Manifest {
  schema: "m1-day/1";
  date: IsoDate;
  rows: number;
  sha256: string;
  codes_requested: number;
  codes_captured: number;
  coverage: number;
  min_coverage: number;
  min_bars_per_code: number;
  missing: MissingCode[];
  source: string;
  source_version: string;
  fetched_at: string;
  availability_basis: "SOURCE_LABEL_RECEIVED_AFTER_CLOSE";
  available_at_rule: "label_plus_1min";
}

const CODE_RE = /^(sh|sz|bj)\d{6}$/;
const MINUTE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const UINT_RE = /^(0|[1-9]\d*)$/;

/** Continuous-session labels: 09:30..11:30 and 13:00..15:00 inclusive (a source may label by bar start or end). */
export function isSessionMinute(minute: string): boolean {
  if (!MINUTE_RE.test(minute)) return false;
  return (minute >= "09:30" && minute <= "11:30") || (minute >= "13:00" && minute <= "15:00");
}

/**
 * Epoch ms at which a bar becomes usable: label + 1 minute. Conservative whichever convention the source labels by
 * (start or end of the minute); this is the claim the M/E certification accepts or rejects.
 */
export function minuteAvailableMs(date: IsoDate, minute: string): number {
  return cstMs(date, minute) + 60_000;
}

export function minuteBarViolation(b: MinuteBar): string | null {
  if (!CODE_RE.test(b.code)) return `invalid code "${b.code}"`;
  if (!isSessionMinute(b.minute)) return `minute "${b.minute}" is outside the trading session`;
  for (const k of ["open", "high", "low", "close", "volume"] as const) {
    if (!Number.isSafeInteger(b[k]) || b[k] < 0) return `${k} must be a non-negative integer, got ${b[k]}`;
  }
  if (b.amount !== null && (!Number.isSafeInteger(b.amount) || b.amount < 0)) return `amount must be a non-negative integer or empty, got ${b.amount}`;
  if (b.low <= 0) return `low ${b.low} must be positive`;
  if (b.high < b.low) return `high ${b.high} below low ${b.low}`;
  if (Math.min(b.open, b.close) < b.low || Math.max(b.open, b.close) > b.high) {
    return `open ${b.open}/close ${b.close} outside [low ${b.low}, high ${b.high}]`;
  }
  return null;
}

function cmpBar(a: MinuteBar, b: MinuteBar): number {
  return a.code < b.code ? -1 : a.code > b.code ? 1 : a.minute < b.minute ? -1 : a.minute > b.minute ? 1 : 0;
}

/** Canonical bytes of a day: sorted by code then minute; duplicates and invalid bars are refused. */
export function formatM1Csv(bars: readonly MinuteBar[]): string {
  const sorted = [...bars].sort(cmpBar);
  const lines = [M1_HEADER];
  sorted.forEach((b, i) => {
    const bad = minuteBarViolation(b);
    if (bad) throw new DataContractError(`m1 ${b.code} ${b.minute}: ${bad}`);
    if (i > 0 && cmpBar(sorted[i - 1] as MinuteBar, b) === 0) throw new DataContractError(`m1 ${b.code} ${b.minute}: duplicate bar`);
    lines.push(`${b.code},${b.minute},${b.open},${b.high},${b.low},${b.close},${b.volume},${b.amount ?? ""}`);
  });
  return `${lines.join("\n")}\n`;
}

function uint(raw: string, name: string, file: string, line: number): number {
  if (!UINT_RE.test(raw)) throw new DataContractError(`${file}:${line}: ${name} must be a non-negative integer, got "${raw}"`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new DataContractError(`${file}:${line}: ${name} is too large: "${raw}"`);
  return n;
}

export function parseM1Csv(text: string, file: string): MinuteBar[] {
  if (text.includes("\r")) throw new DataContractError(`${file}:1: carriage return found; lines must end with \\n`);
  if (!text.endsWith("\n")) throw new DataContractError(`${file}: missing trailing newline`);
  const lines = text.slice(0, -1).split("\n");
  if (lines[0] !== M1_HEADER) throw new DataContractError(`${file}:1: header must be "${M1_HEADER}"`);
  const out: MinuteBar[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = i + 1;
    const f = (lines[i] as string).split(",");
    if (f.length !== 8) throw new DataContractError(`${file}:${line}: expected 8 fields, got ${f.length}`);
    const [code, minute, o, h, l, c, v, a] = f as [string, string, string, string, string, string, string, string];
    const b: MinuteBar = {
      code,
      minute,
      open: uint(o, "open", file, line),
      high: uint(h, "high", file, line),
      low: uint(l, "low", file, line),
      close: uint(c, "close", file, line),
      volume: uint(v, "volume", file, line),
      amount: a === "" ? null : uint(a, "amount", file, line),
    };
    const bad = minuteBarViolation(b);
    if (bad) throw new DataContractError(`${file}:${line}: ${bad}`);
    const prev = out[out.length - 1];
    if (prev && cmpBar(prev, b) >= 0) throw new DataContractError(`${file}:${line}: rows must be sorted by code then minute and unique (${code} ${minute})`);
    out.push(b);
  }
  return out;
}

const validateManifest = new Ajv2020({ allErrors: true }).compile(
  JSON.parse(readFileSync(new URL("../../../contracts/m1-day-manifest.schema.json", import.meta.url), "utf8")),
);

export function parseM1Manifest(text: string, file: string): M1Manifest {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new DataContractError(`${file}: invalid JSON (${(e as Error).message})`);
  }
  if (!validateManifest(obj)) {
    const why = (validateManifest.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
    throw new DataContractError(`${file}: manifest violates m1-day schema: ${why}`);
  }
  return obj as M1Manifest;
}

export interface M1Day {
  date: IsoDate;
  manifest: M1Manifest;
  bars: Map<Code, MinuteBar[]>; // ascending by minute
}

/** Loads and validates one archived day; undefined if the day was not captured (no manifest). */
export function loadM1Day(store: string, date: IsoDate): M1Day | undefined {
  const csvRel = dayRel(M1_DIR, date, "csv");
  const jsonRel = dayRel(M1_DIR, date, "json");
  if (!existsSync(join(store, jsonRel))) return undefined;
  const manifest = parseM1Manifest(readFileSync(join(store, jsonRel), "utf8"), jsonRel);
  if (manifest.date !== date) throw new DataContractError(`${jsonRel}: manifest date ${manifest.date} does not match file date ${date}`);
  if (!existsSync(join(store, csvRel))) throw new DataContractError(`${csvRel}: file not found`);
  const bytes = readFileSync(join(store, csvRel));
  const digest = sha256Hex(bytes);
  if (digest !== manifest.sha256) throw new DataContractError(`${jsonRel}: sha256 ${manifest.sha256} does not match ${csvRel} (${digest})`);
  const rows = parseM1Csv(bytes.toString("utf8"), csvRel);
  if (rows.length !== manifest.rows) throw new DataContractError(`${jsonRel}: rows ${manifest.rows} does not match ${csvRel} (${rows.length} rows)`);
  const fetchedMs = instantMs(manifest.fetched_at, `${jsonRel} fetched_at`);
  const bars = new Map<Code, MinuteBar[]>();
  for (const b of rows) {
    // A bar cannot have been received before it existed: catches a wrong date or a clock error at capture time.
    if (minuteAvailableMs(date, b.minute) > fetchedMs) {
      throw new DataContractError(`${csvRel}: bar ${b.code} ${b.minute} becomes available after fetched_at ${manifest.fetched_at}`);
    }
    let list = bars.get(b.code);
    if (!list) bars.set(b.code, (list = []));
    list.push(b);
  }
  if (bars.size !== manifest.codes_captured) {
    throw new DataContractError(`${jsonRel}: codes_captured ${manifest.codes_captured} does not match ${csvRel} (${bars.size} codes)`);
  }
  return { date, manifest, bars };
}

export interface M1AsOfView {
  readonly asOf: string;
  /** Bars of `code` on `date` that are available at asOf; undefined when the day or the code was not archived. */
  bars(code: Code, date: IsoDate): MinuteBar[] | undefined;
  /** One bar; throws FutureDataAccessError when it is not yet available at asOf. */
  bar(code: Code, date: IsoDate, minute: string): MinuteBar | undefined;
  /**
   * 同刻量能基线: mean volume of `code` at `minute` over the last `n` archived days strictly before asOf's date that
   * have that bar. null when no such day exists. `days` is how many were averaged (may be < n).
   */
  sameMinuteVolumeBaseline(code: Code, minute: string, n: number): { mean: number; days: number } | null;
}

/** A read-only window on the M archive that cannot see a bar before its availability instant. */
export function m1AsOf(store: string, asOf: string): M1AsOfView {
  const asOfMs = instantMs(asOf, "asOf");
  const asOfDate = cstDate(asOfMs);
  const cache = new Map<IsoDate, M1Day | undefined>();
  const day = (d: IsoDate): M1Day | undefined => {
    if (!cache.has(d)) cache.set(d, loadM1Day(store, d));
    return cache.get(d);
  };
  const guardDate = (code: Code, date: IsoDate): void => {
    if (date > asOfDate) throw new FutureDataAccessError(`${code}: minute bars of ${date} are after asOf ${asOf}`);
  };
  return {
    asOf,
    bars(code, date) {
      guardDate(code, date);
      const list = day(date)?.bars.get(code);
      return list?.filter((b) => minuteAvailableMs(date, b.minute) <= asOfMs);
    },
    bar(code, date, minute) {
      guardDate(code, date);
      if (minuteAvailableMs(date, minute) > asOfMs) {
        throw new FutureDataAccessError(`${code}: minute bar ${date} ${minute} is not available until ${minute}+1min, after asOf ${asOf}`);
      }
      return day(date)?.bars.get(code)?.find((b) => b.minute === minute);
    },
    sameMinuteVolumeBaseline(code, minute, n) {
      if (!Number.isInteger(n) || n <= 0) throw new RangeError(`n must be a positive integer, got ${n}`);
      let sum = 0;
      let days = 0;
      for (const d of archivedDates(store, M1_DIR).filter((x) => x < asOfDate).reverse()) {
        const b = day(d)?.bars.get(code)?.find((x) => x.minute === minute);
        if (!b) continue;
        sum += b.volume;
        if (++days === n) break;
      }
      return days === 0 ? null : { mean: sum / days, days };
    },
  };
}

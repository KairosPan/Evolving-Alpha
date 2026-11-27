import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AvailabilityBasis, BarStatus, DailyBar, IsoDate, Security } from "#data/types.ts";

export class DataContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataContractError";
  }
}

export const BARS_HEADER = "code,open,high,low,close,preclose,volume,amount,status,risk_warning";
export const CALENDAR_HEADER = "date";
export const SECURITIES_HEADER = "code,kind,list_date,delist_date";

export interface DayManifest {
  schema: "d1-day/1";
  date: IsoDate;
  rows: number;
  sha256: string;
  source: string;
  source_version: string;
  fetched_at: string;
  availability_basis: AvailabilityBasis;
}

const CODE_RE = /^(sh|sz|bj)\d{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UINT_RE = /^(0|[1-9]\d*)$/;

export function isIsoDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Structural bar check shared by the CSV parser and in-memory construction. Returns a reason or null. */
export function barViolation(b: DailyBar): string | null {
  if (b.status === "SUSPENDED") {
    return b.volume === 0 ? null : `suspended bar has volume ${b.volume}`;
  }
  if (b.high < b.low) return `high ${b.high} below low ${b.low}`;
  if (b.low <= 0) return `low ${b.low} must be positive`;
  if (Math.min(b.open, b.close) < b.low || Math.max(b.open, b.close) > b.high) {
    return `open ${b.open}/close ${b.close} outside [low ${b.low}, high ${b.high}]`;
  }
  return null;
}

function riskCell(rw: boolean | null): string {
  return rw === null ? "" : rw ? "1" : "0";
}

export function formatBarsCsv(bars: readonly DailyBar[]): string {
  const sorted = [...bars].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const lines = [BARS_HEADER];
  for (const b of sorted) {
    const st = b.status === "TRADED" ? "T" : "S";
    lines.push(
      `${b.code},${b.open},${b.high},${b.low},${b.close},${b.preclose},${b.volume},${b.amount},${st},${riskCell(b.riskWarning)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatCalendarCsv(dates: readonly IsoDate[]): string {
  return `${[CALENDAR_HEADER, ...dates].join("\n")}\n`;
}

export function formatSecuritiesCsv(securities: readonly Security[]): string {
  const sorted = [...securities].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const lines = [SECURITIES_HEADER, ...sorted.map((s) => `${s.code},${s.kind},${s.listDate},${s.delistDate ?? ""}`)];
  return `${lines.join("\n")}\n`;
}

/** Splits CSV text into lines; the text must be "\n"-terminated and free of "\r". */
function csvLines(text: string, header: string, file: string): string[] {
  if (text.includes("\r")) throw new DataContractError(`${file}:1: carriage return found; lines must end with \\n`);
  if (!text.endsWith("\n")) throw new DataContractError(`${file}: missing trailing newline`);
  const lines = text.slice(0, -1).split("\n");
  if (lines[0] !== header) throw new DataContractError(`${file}:1: header must be "${header}"`);
  return lines;
}

function intField(raw: string, name: string, file: string, line: number): number {
  if (!UINT_RE.test(raw)) throw new DataContractError(`${file}:${line}: ${name} must be a non-negative integer, got "${raw}"`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new DataContractError(`${file}:${line}: ${name} is too large: "${raw}"`);
  return n;
}

export function parseBarsCsv(text: string, date: IsoDate, file: string): DailyBar[] {
  const lines = csvLines(text, BARS_HEADER, file);
  const bars: DailyBar[] = [];
  const seen = new Set<string>();
  let prev = "";
  for (let i = 1; i < lines.length; i++) {
    const line = i + 1;
    const f = (lines[i] as string).split(",");
    if (f.length !== 10) throw new DataContractError(`${file}:${line}: expected 10 fields, got ${f.length}`);
    const [code, o, h, l, c, pc, v, a, st, rw] = f as [string, string, string, string, string, string, string, string, string, string];
    if (!CODE_RE.test(code)) throw new DataContractError(`${file}:${line}: invalid code "${code}"`);
    if (seen.has(code)) throw new DataContractError(`${file}:${line}: duplicate code ${code}`);
    if (code < prev) throw new DataContractError(`${file}:${line}: rows must be sorted by code (${code} after ${prev})`);
    seen.add(code);
    prev = code;
    if (st !== "T" && st !== "S") throw new DataContractError(`${file}:${line}: status must be T or S, got "${st}"`);
    if (rw !== "1" && rw !== "0" && rw !== "") throw new DataContractError(`${file}:${line}: risk_warning must be 1, 0 or empty, got "${rw}"`);
    const status: BarStatus = st === "T" ? "TRADED" : "SUSPENDED";
    const bar: DailyBar = {
      code,
      date,
      open: intField(o, "open", file, line),
      high: intField(h, "high", file, line),
      low: intField(l, "low", file, line),
      close: intField(c, "close", file, line),
      preclose: intField(pc, "preclose", file, line),
      volume: intField(v, "volume", file, line),
      amount: intField(a, "amount", file, line),
      status,
      riskWarning: rw === "" ? null : rw === "1",
    };
    const bad = barViolation(bar);
    if (bad) throw new DataContractError(`${file}:${line}: ${bad}`);
    bars.push(bar);
  }
  return bars;
}

export function parseCalendarCsv(text: string, file: string): IsoDate[] {
  const lines = csvLines(text, CALENDAR_HEADER, file);
  const out: IsoDate[] = [];
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i] as string;
    if (!isIsoDate(d)) throw new DataContractError(`${file}:${i + 1}: invalid date "${d}"`);
    if (out.length > 0 && d <= (out[out.length - 1] as string)) {
      throw new DataContractError(`${file}:${i + 1}: dates must be strictly ascending (${d} after ${out[out.length - 1]})`);
    }
    out.push(d);
  }
  return out;
}

export function parseSecuritiesCsv(text: string, file: string): Security[] {
  const lines = csvLines(text, SECURITIES_HEADER, file);
  const out: Security[] = [];
  let prev = "";
  for (let i = 1; i < lines.length; i++) {
    const line = i + 1;
    const f = (lines[i] as string).split(",");
    if (f.length !== 4) throw new DataContractError(`${file}:${line}: expected 4 fields, got ${f.length}`);
    const [code, kind, listDate, delist] = f as [string, string, string, string];
    if (!CODE_RE.test(code)) throw new DataContractError(`${file}:${line}: invalid code "${code}"`);
    if (code <= prev) throw new DataContractError(`${file}:${line}: codes must be unique and ascending (${code} after ${prev})`);
    prev = code;
    if (kind !== "STOCK" && kind !== "INDEX") throw new DataContractError(`${file}:${line}: kind must be STOCK or INDEX, got "${kind}"`);
    if (!isIsoDate(listDate)) throw new DataContractError(`${file}:${line}: invalid list_date "${listDate}"`);
    if (delist !== "" && !isIsoDate(delist)) throw new DataContractError(`${file}:${line}: invalid delist_date "${delist}"`);
    out.push({ code, kind, listDate, delistDate: delist === "" ? null : delist });
  }
  return out;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
  }
  return value;
}

/** Byte-identical to Python json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=False) + "\n". */
export function formatManifestJson(obj: unknown): string {
  return `${JSON.stringify(sortKeys(obj), null, 2)}\n`;
}

const schemaUrl = new URL("../../../contracts/d1-day-manifest.schema.json", import.meta.url);
const validateManifestSchema = new Ajv2020({ allErrors: true }).compile(JSON.parse(readFileSync(schemaUrl, "utf8")));

export function parseManifest(text: string, file: string): DayManifest {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new DataContractError(`${file}: invalid JSON (${(e as Error).message})`);
  }
  if (!validateManifestSchema(obj)) {
    const why = (validateManifestSchema.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
    throw new DataContractError(`${file}: manifest violates d1-day schema: ${why}`);
  }
  const m = obj as DayManifest;
  if (!isIsoDate(m.date)) throw new DataContractError(`${file}: manifest date "${m.date}" is not a valid date`);
  return m;
}

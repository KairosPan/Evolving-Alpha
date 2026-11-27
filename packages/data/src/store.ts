import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailabilityBasis, Code, DailyBar, IsoDate, Security } from "#data/types.ts";
import { sha256Hex } from "#data/hash.ts";
import {
  barViolation,
  DataContractError,
  formatBarsCsv,
  formatCalendarCsv,
  formatSecuritiesCsv,
  parseBarsCsv,
  parseCalendarCsv,
  parseManifest,
  parseSecuritiesCsv,
} from "#data/format.ts";

export interface DailyStore {
  readonly datasetHash: string;
  readonly firstDate: IsoDate;
  readonly lastDate: IsoDate; // last trading day that has a day file
  readonly certified: boolean;
  tradingDays(): readonly IsoDate[]; // whole calendar, may extend past lastDate
  nextTradingDay(d: IsoDate): IsoDate | null;
  prevTradingDay(d: IsoDate): IsoDate | null;
  bar(code: Code, date: IsoDate): DailyBar | undefined;
  barsBetween(code: Code, from: IsoDate, to: IsoDate): DailyBar[]; // closed interval, ascending
  lastBarBefore(code: Code, date: IsoDate): DailyBar | undefined; // strictly before date
  lastBars(code: Code, to: IsoDate, n: number): DailyBar[]; // last n rows with date <= to (rows, not calendar days), ascending
  codesOn(date: IsoDate): Code[]; // codes with a row that day, ascending
  security(code: Code): Security | undefined;
  availability(date: IsoDate): AvailabilityBasis | undefined;
  /**
   * Hash of the data as it stood on `date`: loaded day files up to `date`, calendar days up to the next trading day,
   * securities listed by `date` (a later delisting date reads as none). Unlike datasetHash it does not change when later
   * capture extends the calendar or the securities file. Optional so read-only views need not provide it.
   */
  datasetHashAsOf?(date: IsoDate): string;
}

/** One code's history as typed columns; `day` holds calendar indices, strictly ascending. */
class Columns {
  n = 0;
  cap = 16;
  day = new Int32Array(16);
  open = new Int32Array(16);
  high = new Int32Array(16);
  low = new Int32Array(16);
  close = new Int32Array(16);
  preclose = new Int32Array(16);
  volume = new Float64Array(16);
  amount = new Float64Array(16);
  status = new Uint8Array(16); // 1 = SUSPENDED
  risk = new Int8Array(16); // -1 unknown, 0 false, 1 true

  push(dayIdx: number, b: DailyBar): void {
    if (this.n === this.cap) this.grow(this.cap * 2);
    const i = this.n++;
    this.day[i] = dayIdx;
    this.open[i] = b.open;
    this.high[i] = b.high;
    this.low[i] = b.low;
    this.close[i] = b.close;
    this.preclose[i] = b.preclose;
    this.volume[i] = b.volume;
    this.amount[i] = b.amount;
    this.status[i] = b.status === "SUSPENDED" ? 1 : 0;
    this.risk[i] = b.riskWarning === null ? -1 : b.riskWarning ? 1 : 0;
  }

  private grow(cap: number): void {
    const re = <T extends Int32Array | Float64Array | Uint8Array | Int8Array>(a: T): T => {
      const next = new (a.constructor as new (n: number) => T)(cap);
      next.set(a.subarray(0, this.n));
      return next;
    };
    this.day = re(this.day);
    this.open = re(this.open);
    this.high = re(this.high);
    this.low = re(this.low);
    this.close = re(this.close);
    this.preclose = re(this.preclose);
    this.volume = re(this.volume);
    this.amount = re(this.amount);
    this.status = re(this.status);
    this.risk = re(this.risk);
    this.cap = cap;
  }

  trim(): void {
    if (this.cap !== this.n) this.grow(Math.max(this.n, 1));
  }

  /** First position whose day index is >= dayIdx. */
  lowerBound(dayIdx: number): number {
    let lo = 0;
    let hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.day[mid] as number) < dayIdx) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

interface DayData {
  basis: AvailabilityBasis;
  sha256: string;
  codeIds: Int32Array; // ascending by code
}

class ColumnarStore implements DailyStore {
  readonly datasetHash: string;
  readonly firstDate: IsoDate;
  readonly lastDate: IsoDate;
  readonly certified: boolean;
  private readonly days: readonly IsoDate[];
  private readonly dayIndex: Map<IsoDate, number>;
  private readonly cols: Map<Code, Columns>;
  private readonly codeList: readonly Code[];
  private readonly dayData: Map<number, DayData>;
  private readonly secs: Map<Code, Security>;

  constructor(p: {
    datasetHash: string;
    certified: boolean;
    days: readonly IsoDate[];
    cols: Map<Code, Columns>;
    codeList: readonly Code[];
    dayData: Map<number, DayData>;
    securities: readonly Security[];
  }) {
    this.datasetHash = p.datasetHash;
    this.certified = p.certified;
    this.days = p.days;
    this.dayIndex = new Map(p.days.map((d, i) => [d, i]));
    this.cols = p.cols;
    this.codeList = p.codeList;
    this.dayData = p.dayData;
    this.secs = new Map(p.securities.map((s) => [s.code, s]));
    const withData = [...p.dayData.keys()].sort((a, b) => a - b);
    this.firstDate = p.days[withData[0] as number] as IsoDate;
    this.lastDate = p.days[withData[withData.length - 1] as number] as IsoDate;
  }

  tradingDays(): readonly IsoDate[] {
    return this.days;
  }

  /** Index of the first calendar day strictly after d. */
  private firstAfter(d: IsoDate): number {
    let lo = 0;
    let hi = this.days.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.days[mid] as IsoDate) <= d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  nextTradingDay(d: IsoDate): IsoDate | null {
    return this.days[this.firstAfter(d)] ?? null;
  }

  prevTradingDay(d: IsoDate): IsoDate | null {
    // first index with days[i] >= d, minus one
    let lo = 0;
    let hi = this.days.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.days[mid] as IsoDate) < d) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? null : (this.days[lo - 1] as IsoDate);
  }

  private make(code: Code, c: Columns, i: number): DailyBar {
    const risk = c.risk[i] as number;
    return {
      code,
      date: this.days[c.day[i] as number] as IsoDate,
      open: c.open[i] as number,
      high: c.high[i] as number,
      low: c.low[i] as number,
      close: c.close[i] as number,
      preclose: c.preclose[i] as number,
      volume: c.volume[i] as number,
      amount: c.amount[i] as number,
      status: c.status[i] === 1 ? "SUSPENDED" : "TRADED",
      riskWarning: risk < 0 ? null : risk === 1,
    };
  }

  bar(code: Code, date: IsoDate): DailyBar | undefined {
    const c = this.cols.get(code);
    const di = this.dayIndex.get(date);
    if (!c || di === undefined) return undefined;
    const i = c.lowerBound(di);
    return i < c.n && c.day[i] === di ? this.make(code, c, i) : undefined;
  }

  barsBetween(code: Code, from: IsoDate, to: IsoDate): DailyBar[] {
    const c = this.cols.get(code);
    if (!c) return [];
    const out: DailyBar[] = [];
    const start = c.lowerBound(this.dayIndex.get(from) ?? this.firstAfter(from));
    const end = this.firstAfter(to); // days with index < end are <= to
    for (let i = start; i < c.n && (c.day[i] as number) < end; i++) out.push(this.make(code, c, i));
    return out;
  }

  lastBarBefore(code: Code, date: IsoDate): DailyBar | undefined {
    const c = this.cols.get(code);
    if (!c) return undefined;
    // calendar indices strictly before `date` are those < firstAfter(date) minus (date itself if on calendar)
    const bound = this.dayIndex.get(date) ?? this.firstAfter(date);
    const i = c.lowerBound(bound) - 1;
    return i >= 0 ? this.make(code, c, i) : undefined;
  }

  lastBars(code: Code, to: IsoDate, n: number): DailyBar[] {
    const c = this.cols.get(code);
    if (!c || n <= 0) return [];
    const end = c.lowerBound(this.firstAfter(to)); // rows with calendar index <= to
    const out: DailyBar[] = [];
    for (let i = Math.max(0, end - n); i < end; i++) out.push(this.make(code, c, i));
    return out;
  }

  codesOn(date: IsoDate): Code[] {
    const di = this.dayIndex.get(date);
    const dd = di === undefined ? undefined : this.dayData.get(di);
    return dd ? Array.from(dd.codeIds, (id) => this.codeList[id] as Code) : [];
  }

  security(code: Code): Security | undefined {
    return this.secs.get(code);
  }

  availability(date: IsoDate): AvailabilityBasis | undefined {
    const di = this.dayIndex.get(date);
    return di === undefined ? undefined : this.dayData.get(di)?.basis;
  }

  datasetHashAsOf(date: IsoDate): string {
    const dayLines = [...this.dayData.keys()]
      .sort((a, b) => a - b)
      .filter((di) => (this.days[di] as IsoDate) <= date)
      .map((di) => `${this.days[di]}:${(this.dayData.get(di) as DayData).sha256}\n`)
      .join("");
    const next = this.nextTradingDay(date);
    const calendar = this.days.filter((d) => d <= date || d === next);
    const securities = [...this.secs.values()]
      .filter((s) => s.listDate <= date)
      .map((s) => ({ ...s, delistDate: s.delistDate !== null && s.delistDate <= date ? s.delistDate : null }));
    return sha256Hex(`${dayLines}${sha256Hex(formatCalendarCsv(calendar))}${sha256Hex(formatSecuritiesCsv(securities))}`);
  }
}

/** Accumulates days (ascending) into per-code columns and computes the dataset hash. */
class Builder {
  readonly cols = new Map<Code, Columns>();
  readonly ids = new Map<Code, number>();
  readonly codeList: Code[] = [];
  readonly dayData = new Map<number, DayData>();

  addDay(dayIdx: number, bars: readonly DailyBar[], basis: AvailabilityBasis, sha256: string): void {
    const codeIds = new Int32Array(bars.length);
    bars.forEach((b, k) => {
      let id = this.ids.get(b.code);
      if (id === undefined) {
        id = this.codeList.length;
        this.ids.set(b.code, id);
        this.codeList.push(b.code);
        this.cols.set(b.code, new Columns());
      }
      codeIds[k] = id;
      (this.cols.get(b.code) as Columns).push(dayIdx, b);
    });
    this.dayData.set(dayIdx, { basis, sha256, codeIds });
  }

  finish(p: { days: readonly IsoDate[]; securities: readonly Security[]; certified: boolean; calendarSha: string; securitiesSha: string; file: string }): DailyStore {
    if (this.dayData.size === 0) throw new DataContractError(`${p.file}: no day files found`);
    for (const c of this.cols.values()) c.trim();
    const dayLines = [...this.dayData.keys()]
      .sort((a, b) => a - b)
      .map((di) => `${p.days[di]}:${(this.dayData.get(di) as DayData).sha256}\n`)
      .join("");
    return new ColumnarStore({
      datasetHash: sha256Hex(`${dayLines}${p.calendarSha}${p.securitiesSha}`),
      certified: p.certified,
      days: p.days,
      cols: this.cols,
      codeList: this.codeList,
      dayData: this.dayData,
      securities: p.securities,
    });
  }
}

function readText(dir: string, rel: string): string {
  const full = join(dir, rel);
  if (!existsSync(full)) throw new DataContractError(`${rel}: file not found`);
  return readFileSync(full, "utf8");
}

function dayPaths(date: IsoDate): { csv: string; json: string } {
  const base = `d1/bars/${date.slice(0, 4)}/${date}`;
  return { csv: `${base}.csv`, json: `${base}.json` };
}

/** `from` / `to` load only the day files inside [from, to]; the calendar and securities files are always read whole. */
export function loadStore(dir: string, opts: { from?: IsoDate; to?: IsoDate } = {}): DailyStore {
  const calendarText = readText(dir, "d1/calendar.csv");
  const securitiesText = readText(dir, "d1/securities.csv");
  const days = parseCalendarCsv(calendarText, "d1/calendar.csv");
  const securities = parseSecuritiesCsv(securitiesText, "d1/securities.csv");
  const known = new Set(days);

  // Day files must belong to the calendar.
  const barsRoot = join(dir, "d1/bars");
  if (existsSync(barsRoot)) {
    for (const year of readdirSync(barsRoot)) {
      if (year.startsWith(".")) continue; // .DS_Store and friends
      for (const name of readdirSync(join(barsRoot, year))) {
        if (name.startsWith(".")) continue;
        const m = /^(\d{4}-\d{2}-\d{2})\.(csv|json)$/.exec(name);
        if (m && !known.has(m[1] as string)) {
          throw new DataContractError(`d1/bars/${year}/${name}: date ${m[1]} is not in d1/calendar.csv`);
        }
      }
    }
  }

  const from = opts.from ?? "";
  const builder = new Builder();
  let missingSince: IsoDate | null = null;
  for (let di = 0; di < days.length; di++) {
    const date = days[di] as IsoDate;
    if (date < from) continue;
    if (opts.to !== undefined && date > opts.to) break;
    const paths = dayPaths(date);
    const hasCsv = existsSync(join(dir, paths.csv));
    const hasJson = existsSync(join(dir, paths.json));
    if (!hasCsv && !hasJson) {
      missingSince ??= date; // only legal for a tail of future days
      continue;
    }
    if (missingSince !== null) {
      throw new DataContractError(`${paths.csv}: calendar day ${missingSince} has no day file but later day ${date} does`);
    }
    const manifest = parseManifest(readText(dir, paths.json), paths.json);
    if (manifest.date !== date) throw new DataContractError(`${paths.json}: manifest date ${manifest.date} does not match file date ${date}`);
    if (!hasCsv) throw new DataContractError(`${paths.csv}: file not found`);
    const csvBytes = readFileSync(join(dir, paths.csv));
    const digest = sha256Hex(csvBytes);
    if (digest !== manifest.sha256) {
      throw new DataContractError(`${paths.json}: sha256 ${manifest.sha256} does not match ${paths.csv} (${digest})`);
    }
    const bars = parseBarsCsv(csvBytes.toString("utf8"), date, paths.csv);
    if (bars.length !== manifest.rows) {
      throw new DataContractError(`${paths.json}: rows ${manifest.rows} does not match ${paths.csv} (${bars.length} rows)`);
    }
    builder.addDay(di, bars, manifest.availability_basis, manifest.sha256);
  }

  let certified = false;
  const certPath = join(dir, "d1/certification.json");
  if (existsSync(certPath)) {
    try {
      certified = (JSON.parse(readFileSync(certPath, "utf8")) as { certified?: unknown }).certified === true;
    } catch (e) {
      throw new DataContractError(`d1/certification.json: invalid JSON (${(e as Error).message})`);
    }
  }

  return builder.finish({
    days,
    securities,
    certified,
    calendarSha: sha256Hex(calendarText),
    securitiesSha: sha256Hex(securitiesText),
    file: dir,
  });
}

export function storeFromBars(
  bars: readonly DailyBar[],
  securities: readonly Security[],
  tradingDays: readonly IsoDate[],
  opts: { certified?: boolean; availability?: AvailabilityBasis } = {},
): DailyStore {
  const dayIndex = new Map(tradingDays.map((d, i) => [d, i]));
  const byDate = new Map<IsoDate, DailyBar[]>();
  for (const b of bars) {
    if (!dayIndex.has(b.date)) throw new DataContractError(`storeFromBars: ${b.code} bar on ${b.date}, which is not a trading day`);
    const bad = barViolation(b);
    if (bad) throw new DataContractError(`storeFromBars:${b.date}:${b.code}: ${bad}`);
    let list = byDate.get(b.date);
    if (!list) byDate.set(b.date, (list = []));
    list.push(b);
  }
  const builder = new Builder();
  for (const date of [...byDate.keys()].sort()) {
    const sorted = (byDate.get(date) as DailyBar[]).sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]?.code === sorted[i - 1]?.code) throw new DataContractError(`storeFromBars:${date}: duplicate code ${sorted[i]?.code}`);
    }
    builder.addDay(dayIndex.get(date) as number, sorted, opts.availability ?? "SYNTHETIC", sha256Hex(formatBarsCsv(sorted)));
  }
  return builder.finish({
    days: tradingDays,
    securities,
    certified: opts.certified ?? false,
    calendarSha: sha256Hex(formatCalendarCsv(tradingDays)),
    securitiesSha: sha256Hex(formatSecuritiesCsv(securities)),
    file: "storeFromBars",
  });
}

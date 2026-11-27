import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BarStatus, Code, DailyBar, IsoDate, Security } from "#data/types.ts";
import { sha256Hex } from "#data/hash.ts";
import { formatBarsCsv, formatCalendarCsv, formatManifestJson, formatSecuritiesCsv } from "#data/format.ts";

export function bar(
  code: Code,
  date: IsoDate,
  p: { o: number; h: number; l: number; c: number; pc: number; v?: number; s?: BarStatus; rw?: boolean | null },
): DailyBar {
  const v = p.v ?? 1_000_000;
  return {
    code,
    date,
    open: p.o,
    high: p.h,
    low: p.l,
    close: p.c,
    preclose: p.pc,
    volume: v,
    amount: v * p.c,
    status: p.s ?? "TRADED",
    riskWarning: p.rw === undefined ? false : p.rw,
  };
}

export function sec(code: Code, listDate: IsoDate = "2010-01-04", delistDate: IsoDate | null = null, kind: "STOCK" | "INDEX" = "STOCK"): Security {
  return { code, kind, listDate, delistDate };
}

/** Writes a normalized D1 store under `dir`; every day manifest is marked SYNTHETIC. */
export function writeStoreDir(
  dir: string,
  spec: { calendar: IsoDate[]; securities: Security[]; days: Record<IsoDate, DailyBar[]> },
): void {
  mkdirSync(join(dir, "d1/bars"), { recursive: true });
  writeFileSync(join(dir, "d1/calendar.csv"), formatCalendarCsv(spec.calendar));
  writeFileSync(join(dir, "d1/securities.csv"), formatSecuritiesCsv(spec.securities));
  for (const [date, bars] of Object.entries(spec.days)) {
    const yearDir = join(dir, "d1/bars", date.slice(0, 4));
    mkdirSync(yearDir, { recursive: true });
    const csv = formatBarsCsv(bars);
    writeFileSync(join(yearDir, `${date}.csv`), csv);
    writeFileSync(
      join(yearDir, `${date}.json`),
      formatManifestJson({
        schema: "d1-day/1",
        date,
        rows: bars.length,
        sha256: sha256Hex(csv),
        source: "synthetic",
        source_version: "test",
        fetched_at: "2026-01-01T00:00:00Z",
        availability_basis: "SYNTHETIC",
      }),
    );
  }
}

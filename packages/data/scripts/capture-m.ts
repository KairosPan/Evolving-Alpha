// npm run capture-m -- --store <dir> --date YYYY-MM-DD (--codes sh600000,sz000001 | --universe)
//   [--dry-run --out <scratch-dir>] [--source tencent-minute] [--delay-ms 300]
//   [--max-consecutive-failures 20] [--min-coverage 0.95] [--min-bars 235]
// Captures one day of one-minute bars into <store>/m1/bars/YYYY/YYYY-MM-DD.{csv,json}. Run it on that day after 15:05
// Asia/Shanghai. Write-once: an identical re-run is a no-op, a different one is refused. No credentials, no scheduling.
// --dry-run writes the same files into <scratch-dir> instead (a throwaway store); --universe still reads D1 from --store.
import { resolve } from "node:path";
import { CaptureError } from "#data/forward.ts";
import {
  captureM,
  DEFAULT_DELAY_MS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MIN_BARS_PER_CODE,
  DEFAULT_MIN_COVERAGE,
  parseCodes,
  universeFromD1,
} from "#data/capture.ts";
import { DEFAULT_MINUTE_SOURCE, MINUTE_SOURCES } from "#data/sources/registry.ts";

const USAGE =
  "usage: capture-m --store <dir> --date YYYY-MM-DD (--codes <c1,c2,...> | --universe) [--dry-run --out <scratch-dir>] [--source <name>] [--delay-ms <n>] [--max-consecutive-failures <n>] [--min-coverage <0..1>] [--min-bars <n>]";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function num(name: string, fallback: number): number {
  const raw = arg(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) throw new CaptureError(`--${name} must be a number, got "${raw}"`, 2);
  return n;
}

async function main(): Promise<number> {
  const store = arg("store");
  const date = arg("date");
  const codesRaw = arg("codes");
  const universe = process.argv.includes("--universe");
  const dryRun = process.argv.includes("--dry-run");
  const out = arg("out");
  if (!store || !date || (codesRaw === undefined) === !universe || dryRun !== (out !== undefined)) {
    console.error(USAGE);
    return 2;
  }
  if (out !== undefined && resolve(out) === resolve(store)) {
    console.error("--out must be a scratch directory, not the store itself");
    return 2;
  }
  const sourceName = arg("source") ?? DEFAULT_MINUTE_SOURCE;
  const source = MINUTE_SOURCES[sourceName];
  if (!source) {
    console.error(`unknown M source "${sourceName}"; configured: ${Object.keys(MINUTE_SOURCES).join(", ")}`);
    return 2;
  }
  const delayMs = num("delay-ms", DEFAULT_DELAY_MS);
  if (!Number.isInteger(delayMs) || delayMs < 0) throw new CaptureError(`--delay-ms must be a non-negative integer, got ${delayMs}`, 2);
  const target = out ?? store;
  const codes = codesRaw !== undefined ? parseCodes(codesRaw) : universeFromD1(store, date);
  console.error(`capture-m ${date}${dryRun ? ` (dry run into ${target})` : ""}: ${codes.length} codes from ${source.name}, one request at a time`);
  const r = await captureM(
    {
      store: target,
      date,
      codes,
      source,
      delayMs,
      maxConsecutiveFailures: num("max-consecutive-failures", DEFAULT_MAX_CONSECUTIVE_FAILURES),
      minCoverage: num("min-coverage", DEFAULT_MIN_COVERAGE),
      minBarsPerCode: num("min-bars", DEFAULT_MIN_BARS_PER_CODE),
    },
    { log: (s) => console.error(s) },
  );
  console.log(`${r.status === "noop" ? "no-op (identical day already archived)" : "written"}: ${target}/${r.dataPath} (${r.rows} bars, coverage ${((r.coverage ?? 0) * 100).toFixed(1)}%)`);
  console.log(`missing codes: ${r.missing.length}`);
  for (const m of r.missing.slice(0, 20)) console.log(`  ${m.code}: ${m.kind} ${m.reason}`);
  if (dryRun) console.log(`dry run: check it with npm run verify-m -- --m-store ${target} --d-store ${store} --date ${date} once D1 has that day`);
  console.log("uncertified: the M tier stays unavailable to playbooks until docs/data-certification/m-e-certification.md is signed");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof CaptureError ? e.exitCode : 1);
  },
);

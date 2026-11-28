// npm run capture-m -- --store <dir> --date YYYY-MM-DD (--codes sh600000,sz000001 | --universe) [--source tencent-minute] [--delay-ms 300]
// Captures one day of one-minute bars into <store>/m1/bars/YYYY/YYYY-MM-DD.{csv,json}. Run it on that day after 15:05
// Asia/Shanghai. Write-once: an identical re-run is a no-op, a different one is refused. No credentials, no scheduling.
import { CaptureError } from "#data/forward.ts";
import { captureM, DEFAULT_DELAY_MS, parseCodes, universeFromD1 } from "#data/capture.ts";
import { DEFAULT_MINUTE_SOURCE, MINUTE_SOURCES } from "#data/sources/registry.ts";

const USAGE = "usage: capture-m --store <dir> --date YYYY-MM-DD (--codes <c1,c2,...> | --universe) [--source <name>] [--delay-ms <n>]";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const store = arg("store");
  const date = arg("date");
  const codesRaw = arg("codes");
  const universe = process.argv.includes("--universe");
  if (!store || !date || (codesRaw === undefined) === !universe) {
    console.error(USAGE);
    return 2;
  }
  const sourceName = arg("source") ?? DEFAULT_MINUTE_SOURCE;
  const source = MINUTE_SOURCES[sourceName];
  if (!source) {
    console.error(`unknown M source "${sourceName}"; configured: ${Object.keys(MINUTE_SOURCES).join(", ")}`);
    return 2;
  }
  const delayRaw = arg("delay-ms");
  const delayMs = delayRaw === undefined ? DEFAULT_DELAY_MS : Number(delayRaw);
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    console.error(`--delay-ms must be a non-negative integer, got "${delayRaw}"`);
    return 2;
  }
  const codes = codesRaw !== undefined ? parseCodes(codesRaw) : universeFromD1(store, date);
  console.error(`capture-m ${date}: ${codes.length} codes from ${source.name}, one request at a time`);
  const r = await captureM({ store, date, codes, source, delayMs }, { log: (s) => console.error(s) });
  console.log(`${r.status === "noop" ? "no-op (identical day already archived)" : "written"}: ${r.dataPath} (${r.rows} bars)`);
  console.log(`missing codes: ${r.missing.length}`);
  for (const m of r.missing.slice(0, 20)) console.log(`  ${m.code}: ${m.reason}`);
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

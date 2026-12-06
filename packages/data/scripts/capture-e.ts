// npm run capture-e -- --store <dir> --date YYYY-MM-DD --source <name>
// Captures one day of events into <store>/e/events/YYYY/YYYY-MM-DD.{jsonl,json}, after that day has ended. No E source is
// configured yet (the vendor is the user's choice), so today this exits 2 with "no E source configured".
import { CaptureError } from "#data/forward.ts";
import { captureE } from "#data/capture.ts";
import { EVENT_SOURCES } from "#data/sources/registry.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const store = arg("store");
  const date = arg("date");
  const sourceName = arg("source");
  // The source check comes first so that, while none is configured, any invocation says so plainly.
  const r = await captureE({ store: store ?? "", date: date ?? "", sourceName, sources: EVENT_SOURCES });
  console.log(`${r.status === "noop" ? "no-op (identical day already archived)" : "written"}: ${r.dataPath} (${r.rows} events)`);
  console.log("uncertified: the E tier stays unavailable to playbooks until docs/data-certification/m-e-certification.md is signed");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e instanceof CaptureError ? e.exitCode : 1);
  },
);

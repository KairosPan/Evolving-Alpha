import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import { buildSplit } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { buildReport, renderReport } from "#evaluation/report.ts";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { SlippageProfile } from "#ledger/types.ts";
import { DEMO_SOURCES } from "#replay/demo-sources.ts";
import { runReplay } from "#replay/driver.ts";

const PROFILES: readonly string[] = ["base", "conservative", "extreme"];
const LOOKBACK_DAYS = 400;

function daysBefore(date: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function replay(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      store: { type: "string" }, from: { type: "string" }, to: { type: "string" }, source: { type: "string" },
      profile: { type: "string", default: "base" }, "allow-hidden-roles": { type: "boolean", default: false },
    },
  });
  const { store: dir, from, to, source: sourceId, profile } = values;
  if (!dir || !from || !to || !sourceId) fail("usage: replay --store <dir> --from <date> --to <date> --source <id> [--profile base] [--allow-hidden-roles]");
  if (!PROFILES.includes(profile)) fail(`unknown profile: ${profile}`);
  const source = DEMO_SOURCES.get(sourceId);
  if (source === undefined) fail(`unknown source: ${sourceId}`);

  const store = loadStore(dir, { from: daysBefore(from, LOOKBACK_DAYS) });
  const ledgerDir = join(dir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  // The run id is derived inside runReplay, so write under a scratch name and rename once it is known.
  const scratch = join(ledgerDir, `pending-${process.pid}.jsonl`);
  const summary = runReplay({
    store, ruler: RULER_R0_DRAFT, sources: [source], start: from, end: to, profile: profile as SlippageProfile,
    ledgerPath: scratch, allowHiddenRoles: values["allow-hidden-roles"],
  });
  const finalPath = join(ledgerDir, `${summary.runId}-${profile}.jsonl`);
  if (existsSync(finalPath)) fail(`ledger already exists: ${finalPath}`);
  renameSync(scratch, finalPath);
  process.stdout.write(JSON.stringify({ ...summary, ledgerPath: finalPath }) + "\n");
}

function report(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, ledger: { type: "string" } } });
  if (!values.store || !values.ledger) fail("usage: report --store <dir> --ledger <path>");
  const records = readLedger(values.ledger);
  const started = records.find((r) => r.type === "RunStarted");
  if (started === undefined || started.type !== "RunStarted") fail("ledger has no RunStarted record");
  if (started.payload.rulerHash !== rulerHash(RULER_R0_DRAFT)) fail("ledger was produced under a different ruler", 2);
  const store = loadStore(values.store, { from: daysBefore(started.payload.start, LOOKBACK_DAYS) });
  const split = buildSplit(store.tradingDays(), RULER_R0_DRAFT.split);
  process.stdout.write(renderReport(buildReport(records, split)));
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "replay") replay(rest);
  else if (command === "report") report(rest);
  else fail("usage: cli.ts replay|report ...");
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}

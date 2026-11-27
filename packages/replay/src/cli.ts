import { existsSync, mkdirSync } from "node:fs";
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
import { computeRunId, runReplay } from "#replay/driver.ts";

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
  const ruler = RULER_R0_DRAFT;
  const common = { store, ruler, sources: [source], start: from, end: to, profile: profile as SlippageProfile };
  const ledgerPath = join(ledgerDir, `${computeRunId(common)}-${profile}.jsonl`);
  if (existsSync(ledgerPath)) fail(`ledger already exists: ${ledgerPath}`);
  const summary = runReplay({ ...common, ledgerPath, allowHiddenRoles: values["allow-hidden-roles"] });
  process.stdout.write(JSON.stringify(summary) + "\n");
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

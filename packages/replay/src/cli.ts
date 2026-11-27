import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import type { DataRole } from "#data/split.ts";
import { buildSplit } from "#data/split.ts";
import { parseCalendarCsv } from "#data/format.ts";
import { loadStore } from "#data/store.ts";
import { buildDevReport, renderDevReport } from "#evaluation/dev-report.ts";
import { buildReport, renderReport } from "#evaluation/report.ts";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { Env, SlippageProfile } from "#ledger/types.ts";
import { makeLock, readLock, verifyLock } from "#playbooks/freeze.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import { AVAILABLE_TIERS, buildRegistry, loadBatch, toRegistrations } from "#playbooks/registry.ts";
import type { Registry } from "#playbooks/registry.ts";
import { cashArm, literalArm } from "#replay/arms.ts";
import { DEMO_SOURCES } from "#replay/demo-sources.ts";
import { computeRunId, runReplay } from "#replay/driver.ts";
import { registrySources } from "#replay/playbook-source.ts";
import { devRange, forwardRange } from "#replay/ranges.ts";

const PROFILES: readonly string[] = ["base", "conservative", "extreme"];
const LOOKBACK_DAYS = 400;

function daysBefore(date: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const EXIT_LOCK = 3;
const EXIT_LOCK_EXISTS = 4;

/** Batch and lock files live here; LUNHUI_PLAYBOOK_DIR exists only so tests can use a scratch directory. */
function playbookDir(): string {
  return process.env["LUNHUI_PLAYBOOK_DIR"] ?? fileURLToPath(new URL("../../playbooks/data", import.meta.url));
}
const lockPath = (batchId: string): string => join(playbookDir(), `${batchId}.lock.json`);

function loadRegistry(batchId: string): Registry {
  const batch = loadBatch(join(playbookDir(), `${batchId}.json`), undefined, RULER_R0_DRAFT);
  if (batch.batchId !== batchId) fail(`batch file ${batchId}.json declares batchId ${batch.batchId}`);
  return buildRegistry(batch, AVAILABLE_TIERS, RULER_R0_DRAFT);
}

/** Replays `[from, to]` over the registry's playbooks with the cash, literal and reference-pool arms; writes the ledger and prints its summary. */
function runBatch(opts: { dir: string; reg: Registry; profile: string; env: Env; range: { from: IsoDate; to: IsoDate }; allowHiddenRoles: boolean; lock: PlaybookLock | null }): void {
  const { dir, reg, profile, env, range, allowHiddenRoles, lock } = opts;
  const store = loadStore(dir, { from: daysBefore(range.from, LOOKBACK_DAYS) });
  if (store.lastDate < range.from) fail(`the store has no data from ${range.from}; its last day is ${store.lastDate}`);
  const cash = cashArm();
  const literal = literalArm(reg);
  const common = {
    store, ruler: RULER_R0_DRAFT, sources: registrySources(reg), start: range.from, end: range.to < store.lastDate ? range.to : store.lastDate, profile: profile as SlippageProfile,
    env, stateLabeler: createStateLabeler(store), arms: [cash.spec, literal.spec], registrations: toRegistrations(reg), referenceArm: true,
  };
  const ledgerDir = join(dir, "ledger");
  const ledgerPath = join(ledgerDir, `${computeRunId(common)}-${profile}.jsonl`);
  if (existsSync(ledgerPath)) fail(`ledger already exists: ${ledgerPath}`);
  mkdirSync(ledgerDir, { recursive: true });
  const summary = runReplay({ ...common, armRegistrations: [cash.registration, literal.registration], ledgerPath, allowHiddenRoles, lock });
  process.stdout.write(JSON.stringify(summary) + "\n");
}

/** The calendar alone, without opening any day file. */
function calendarOf(dir: string): readonly IsoDate[] {
  return parseCalendarCsv(readFileSync(join(dir, "d1/calendar.csv"), "utf8"), "d1/calendar.csv");
}

function devRangeOf(dir: string): { from: IsoDate; to: IsoDate } {
  const days = calendarOf(dir);
  return devRange(buildSplit(days, RULER_R0_DRAFT.split), days, STATE_RULES_V1.warmupDays, RULER_R0_DRAFT.maxHoldDays);
}

/** The lock when it exists and matches the batch and state rules; otherwise null. */
function verifiedLock(reg: Registry): { lock: PlaybookLock } | { problem: string } {
  const path = lockPath(reg.batchId);
  const lock = readLock(path);
  if (lock === null) return { problem: `playbook lock missing: ${path}` };
  const v = verifyLock(lock, reg, stateRulesVersion(STATE_RULES_V1));
  return v.ok ? { lock } : { problem: `playbook lock does not match the batch: ${v.reason}` };
}

function replay(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      store: { type: "string" }, from: { type: "string" }, to: { type: "string" }, source: { type: "string" },
      batch: { type: "string" }, dev: { type: "boolean", default: false },
      profile: { type: "string", default: "base" }, "allow-hidden-roles": { type: "boolean", default: false },
    },
  });
  const { store: dir, from, to, source: sourceId, batch: batchId, profile } = values;
  if (!PROFILES.includes(profile)) fail(`unknown profile: ${profile}`);
  const allowHiddenRoles = values["allow-hidden-roles"];

  if (batchId !== undefined) {
    const usage = "usage: replay --store <dir> --batch <id> (--dev | --from <date> --to <date>) [--profile base] [--allow-hidden-roles]";
    if (sourceId !== undefined) fail("--batch and --source are mutually exclusive");
    if (!dir) fail(usage);
    if (values.dev === (from !== undefined || to !== undefined) || (!values.dev && (from === undefined || to === undefined))) fail(usage);
    const reg = loadRegistry(batchId);
    let lock: PlaybookLock | null = null;
    if (allowHiddenRoles) {
      const v = verifiedLock(reg);
      if ("problem" in v) fail(v.problem, EXIT_LOCK);
      lock = v.lock;
    }
    const range = values.dev ? devRangeOf(dir) : { from: from as IsoDate, to: to as IsoDate };
    runBatch({ dir, reg, profile, env: "replay", range, allowHiddenRoles, lock });
    return;
  }

  if (!dir || !from || !to || !sourceId) fail("usage: replay --store <dir> --from <date> --to <date> --source <id> [--profile base] [--allow-hidden-roles]");
  const source = DEMO_SOURCES.get(sourceId);
  if (source === undefined) fail(`unknown source: ${sourceId}`);

  const store = loadStore(dir, { from: daysBefore(from, LOOKBACK_DAYS) });
  const ledgerDir = join(dir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  const ruler = RULER_R0_DRAFT;
  const common = { store, ruler, sources: [source], start: from, end: to, profile: profile as SlippageProfile };
  const ledgerPath = join(ledgerDir, `${computeRunId(common)}-${profile}.jsonl`);
  if (existsSync(ledgerPath)) fail(`ledger already exists: ${ledgerPath}`);
  const summary = runReplay({ ...common, ledgerPath, allowHiddenRoles });
  process.stdout.write(JSON.stringify(summary) + "\n");
}

function shadow(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, batch: { type: "string" }, profile: { type: "string", default: "base" } } });
  const { store: dir, batch: batchId, profile } = values;
  if (!dir || !batchId) fail("usage: shadow --store <dir> --batch <id> [--profile base]");
  if (!PROFILES.includes(profile)) fail(`unknown profile: ${profile}`);
  const reg = loadRegistry(batchId);
  const v = verifiedLock(reg);
  if ("problem" in v) fail(v.problem, EXIT_LOCK);
  const days = calendarOf(dir);
  const range = forwardRange(buildSplit(days, RULER_R0_DRAFT.split), days, days.at(-1) as IsoDate);
  if (range === null) fail("no forward days after the history end in this store");
  runBatch({ dir, reg, profile, env: "shadow", range, allowHiddenRoles: true, lock: v.lock });
}

function freeze(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { batch: { type: "string" }, "confirmed-by": { type: "string" }, date: { type: "string" } } });
  const { batch: batchId, "confirmed-by": confirmedBy, date } = values;
  if (!batchId || !confirmedBy || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail("usage: freeze-playbooks --batch <id> --confirmed-by <name> --date <YYYY-MM-DD>");
  const reg = loadRegistry(batchId);
  const path = lockPath(batchId);
  if (existsSync(path)) fail(`playbook lock already exists: ${path}`, EXIT_LOCK_EXISTS);
  writeFileSync(path, JSON.stringify(makeLock(reg, stateRulesVersion(STATE_RULES_V1), confirmedBy, date), null, 2) + "\n", { flag: "wx" });
  process.stdout.write(`${path}\n`);
}

function report(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { store: { type: "string" }, ledger: { type: "string" }, dev: { type: "boolean", default: false }, forward: { type: "boolean", default: false } },
  });
  if (!values.store || !values.ledger || (values.dev && values.forward)) fail("usage: report --store <dir> --ledger <path> [--dev | --forward]");
  const records = readLedger(values.ledger);
  const started = records.find((r) => r.type === "RunStarted");
  if (started === undefined || started.type !== "RunStarted") fail("ledger has no RunStarted record");
  if (started.payload.rulerHash !== rulerHash(RULER_R0_DRAFT)) fail("ledger was produced under a different ruler", 2);
  const store = loadStore(values.store, { from: daysBefore(started.payload.start, LOOKBACK_DAYS) });
  const split = buildSplit(store.tradingDays(), RULER_R0_DRAFT.split);
  if (values.dev || values.forward) {
    const roles: DataRole[] = values.dev ? ["DEV"] : ["FORWARD_PUBLIC"];
    process.stdout.write(renderDevReport(buildDevReport(records, split, roles)));
  } else process.stdout.write(renderReport(buildReport(records, split)));
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "replay") replay(rest);
  else if (command === "report") report(rest);
  else if (command === "shadow") shadow(rest);
  else if (command === "freeze-playbooks") freeze(rest);
  else fail("usage: cli.ts replay|report|shadow|freeze-playbooks ...");
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}

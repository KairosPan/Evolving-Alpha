// The forward shadow runner, run by hand after each day's capture (no scheduled task). Data lives under
// <store>/evolution/<namespace>/: segments/ holds the segmented evolution ledger, g1/ the G1 replay ledgers.
// Exit codes: 1 usage or refused input, 2 verify mismatch, 3 playbook lock missing or stale, 4 already initialised,
// 5 segments out of order (run the missing days first).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import { buildSplit } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, manualSegmentPath, readLedger, readSegments, segmentFiles, segmentPath } from "#ledger/ledger.ts";
import type { FreezeKind, LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import { readLock, verifyLock } from "#playbooks/freeze.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import { buildRegistry, loadBatch } from "#playbooks/registry.ts";
import type { Registry } from "#playbooks/registry.ts";
import { dormantPlaybooks } from "#evolution/allocation-layer.ts";
import { loadEvolutionConfig, requireLiveConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { storeFactsSource } from "#evolution/facts.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { foldFreezes, manualFreeze } from "#evolution/monitor-wiring.ts";
import { storeReplayEvidence } from "#evolution/replay-evidence.ts";
import { genesisEvents, stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { foldVersions } from "#evolution/versions.ts";

const EXIT_MISMATCH = 2, EXIT_LOCK = 3, EXIT_EXISTS = 4, EXIT_ORDER = 5;
/** Calendar days of history loaded before the run day (state-label warm-up and pending settlements). */
const LOOKBACK_DAYS = 400;

class CliExit extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}
const fail = (message: string, code = 1): never => { throw new CliExit(message, code); };

/** LUNHUI_RULERS_DIR and LUNHUI_PLAYBOOK_DIR exist only so tests can use scratch directories. */
const rulersDir = (): string => process.env["LUNHUI_RULERS_DIR"] ?? fileURLToPath(new URL("../../evaluation/rulers", import.meta.url));
const playbookDir = (): string => process.env["LUNHUI_PLAYBOOK_DIR"] ?? fileURLToPath(new URL("../../playbooks/data", import.meta.url));

const isDate = (d: string | undefined): d is IsoDate => d !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(d);
function daysBefore(date: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

const baseDir = (store: string, namespace: string): string => join(store, "evolution", namespace);
const segDir = (store: string, namespace: string): string => join(baseDir(store, namespace), "segments");

function config(store: string, namespace: string): EvolutionConfig {
  return requireLiveConfig(loadEvolutionConfig({ rulersDir: rulersDir(), storeDir: store, namespace }));
}

function batchAndLock(batchId: string): { registry: Registry; lock: PlaybookLock } {
  const batch = loadBatch(join(playbookDir(), `${batchId}.json`));
  if (batch.batchId !== batchId) fail(`batch file ${batchId}.json declares batchId ${batch.batchId}`);
  const registry = buildRegistry(batch);
  const path = join(playbookDir(), `${batchId}.lock.json`);
  const lock = readLock(path);
  if (lock === null) return fail(`playbook lock missing: ${path}`, EXIT_LOCK);
  const v = verifyLock(lock, registry, stateRulesVersion(STATE_RULES_V1));
  if (!v.ok) fail(`playbook lock does not match the batch: ${v.reason}`, EXIT_LOCK);
  return { registry, lock };
}

function batchOf(records: readonly LedgerRecord[]): string {
  const r = records.find((x) => x.type === "PlaybookRegistered");
  if (r?.type !== "PlaybookRegistered") return fail("the genesis segment registers no playbook");
  return r.payload.batchId;
}

/** Ports of day D: the store as it was on D (day files up to D, the same lookback), the shadow executor. */
function portsFor(store: string, D: IsoDate, cfg: EvolutionConfig, lock: PlaybookLock, devLedger: readonly LedgerRecord[], workDir: string): Ports {
  const s = loadStore(store, { from: daysBefore(D, LOOKBACK_DAYS), to: D });
  if (s.lastDate !== D) fail(`the store has no day file for ${D}; its last day is ${s.lastDate}`);
  const labeler = createStateLabeler(s);
  const calendar = s.tradingDays();
  const index = new Map(calendar.map((d, i) => [d, i]));
  return {
    facts: storeFactsSource({ store: s, ruler: cfg.ruler, rulerHash: cfg.rulerHash, profile: cfg.profile, labeler, env: "shadow" }),
    replay: storeReplayEvidence({ store: s, ruler: cfg.ruler, lock, workDir, labeler, forwardSealedMinDays: cfg.addendum.forwardSealedMinDays }),
    execution: SHADOW_EXECUTION, split: buildSplit(calendar, cfg.ruler.split),
    nextTradingDay: (d) => s.nextTradingDay(d) ?? fail(`the calendar has no trading day after ${d}; extend d1/calendar.csv`),
    prevTradingDay: (d) => s.prevTradingDay(d),
    decisionDayIndex: (d) => index.get(d) ?? fail(`${d} is not in the calendar`),
    devLedger, datasetHash: s.datasetHash,
  };
}

function writeSegment(path: string, events: readonly LedgerEvent[], prior: readonly LedgerRecord[]): string {
  const last = prior[prior.length - 1];
  const w = LedgerWriter.create(path, last === undefined ? undefined : { prevHash: last.hash, firstSeq: last.seq + 1 });
  try {
    for (const e of events) w.append(e);
    const head = w.head;
    w.commit();
    return head;
  } catch (e) {
    w.abort();
    throw e;
  }
}

const out = (v: unknown): void => { process.stdout.write(typeof v === "string" ? `${v}\n` : `${JSON.stringify(v)}\n`); };

function init(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, batch: { type: "string" }, date: { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, batch, date, namespace } = values;
  if (!store || !batch || !isDate(date)) return fail("usage: init --store <dir> --batch <id> --date <YYYY-MM-DD> [--namespace main]");
  const cfg = config(store, namespace);
  const { registry, lock } = batchAndLock(batch);
  const s = loadStore(store, { from: daysBefore(date, LOOKBACK_DAYS) });
  if (s.lastDate !== date) fail(`--date ${date} must be the store's last day ${s.lastDate}`);
  const dir = segDir(store, namespace);
  if (segmentFiles(dir).length > 0) fail(`already initialised: ${dir}`, EXIT_EXISTS);
  mkdirSync(dir, { recursive: true });
  const events = genesisEvents({ registry, lock, config: cfg, effectiveDate: date, stateRuleVersion: stateRulesVersion(STATE_RULES_V1), datasetHash: s.datasetHash });
  out({ date, head: writeSegment(segmentPath(dir, date), events, []), segment: segmentPath(dir, date) });
}

function daily(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, date: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, date, namespace } = values;
  if (!store || !isDate(date)) return fail("usage: daily --store <dir> --date <YYYY-MM-DD> [--dev-ledger <path>] [--namespace main]");
  const dir = segDir(store, namespace);
  const { records, segments } = readSegments(dir);
  if (segments.length === 0) fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const own = segments.find((s) => s.path === segmentPath(dir, date));
  if (own !== undefined) {
    out(`already processed ${own.head}`);
    return;
  }
  const cfg = config(store, namespace);
  const s = loadStore(store, { from: daysBefore(date, LOOKBACK_DAYS) });
  if (s.lastDate !== date) fail(`--date ${date} must be the store's last day ${s.lastDate}`);
  const prev = s.prevTradingDay(date);
  const lastDate = segments[segments.length - 1]!.date;
  if (prev === null || lastDate !== prev) {
    fail(`the segment of the previous trading day ${String(prev)} is missing (last segment ${lastDate}); run the days in order`, EXIT_ORDER);
  }
  const { lock } = batchAndLock(batchOf(records));
  const devLedger = values["dev-ledger"] === undefined ? [] : readLedger(values["dev-ledger"]);
  const events = stepDay(records, date, cfg, portsFor(store, date, cfg, lock, devLedger, baseDir(store, namespace)));
  const head = writeSegment(segmentPath(dir, date), events, records);

  const all = readSegments(dir).records;
  const frozen = events.findLast((e) => e.type === "AllocationFrozen");
  out({
    date, head, versionOrdinal: foldVersions(all).current().ordinal,
    inflight: foldInFlight(all).filter((f) => f.phase !== "DONE").map((f) => ({ proposalId: f.proposal.proposalId, scope: f.proposal.scope, phase: f.phase })),
    verdicts: events.flatMap((e) => (e.type === "GateVerdict" ? [{ proposalId: e.payload.proposalId, gate: e.payload.gate, outcome: e.payload.outcome, reasons: e.payload.reasons }] : [])),
    monitorsTriggered: events.flatMap((e) => (e.type === "MonitorChecked" && e.payload.status === "TRIGGERED" ? [e.payload.monitor] : [])),
    allocationMode: frozen?.type === "AllocationFrozen" ? frozen.payload.mode : null,
  });
}

function status(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, namespace: { type: "string", default: "main" } } });
  if (!values.store) return fail("usage: status --store <dir> [--namespace main]");
  const dir = segDir(values.store, values.namespace);
  const { records, segments } = readSegments(dir);
  if (segments.length === 0) fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const version = foldVersions(records).current();
  const inflight = foldInFlight(records).filter((f) => f.phase !== "DONE");
  const table = records.findLast((r) => r.type === "AllocationFrozen");
  const monitors: Record<string, unknown> = {};
  for (const r of records) if (r.type === "MonitorChecked") monitors[r.payload.monitor] = { date: r.payload.date, status: r.payload.status, action: r.payload.action };
  out({
    lastSegment: segments[segments.length - 1]!.date,
    version: { ordinal: version.ordinal, versionId: version.versionId, effectiveDate: version.effectiveDate, reason: version.reason, scopes: version.scopes },
    inflight: inflight.map((f) => ({ proposalId: f.proposal.proposalId, scope: f.proposal.scope, phase: f.phase, registeredOn: f.registeredOn })),
    observation: inflight.filter((f) => f.phase === "OBSERVATION").map((f) => ({ proposalId: f.proposal.proposalId, scope: f.proposal.scope, promotedOn: f.promotedOn })),
    freezes: foldFreezes(records),
    allocation: table?.type === "AllocationFrozen"
      ? { effectiveDate: table.payload.effectiveDate, mode: table.payload.mode, applied: table.payload.applied, dormant: dormantPlaybooks(version, table.payload.applied) }
      : null,
    monitors,
  });
}

const MANUAL_KINDS: readonly FreezeKind[] = ["SLOW_LOOP", "ALLOCATION", "PROMOTIONS"];

function setFreeze(argv: string[], on: boolean): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, kind: { type: "string" }, by: { type: "string" }, date: { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, kind, by, date, namespace } = values;
  const usage = `usage: ${on ? "freeze" : "unfreeze"} --store <dir> --kind <SLOW_LOOP|ALLOCATION|PROMOTIONS> --by <name> --date <YYYY-MM-DD> [--namespace main]`;
  if (!store || !kind || !by || by.trim() === "" || !isDate(date) || !MANUAL_KINDS.includes(kind as FreezeKind)) return fail(usage);
  const dir = segDir(store, namespace);
  const files = segmentFiles(dir);
  const last = files[files.length - 1];
  if (last === undefined || last.date !== date || !files.some((f) => f.date === date && f.manual === null)) {
    fail(`--date ${date} must be the day of the last segment (${last?.date ?? "none"})`, EXIT_ORDER);
  }
  const n = files.filter((f) => f.date === date && f.manual !== null).length + 1;
  const { records } = readSegments(dir);
  const path = manualSegmentPath(dir, date, n);
  out({ segment: path, head: writeSegment(path, [manualFreeze(kind as FreezeKind, on, by, date)], records) });
}

function verify(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, namespace } = values;
  if (!store) return fail("usage: verify --store <dir> [--dev-ledger <path>] [--namespace main]");
  const dir = segDir(store, namespace);
  const files = segmentFiles(dir);
  if (files.length === 0) fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const cfg = config(store, namespace);
  // Only the genesis is read here: a damaged later segment is verifyEvolution's finding, not a read error.
  const { lock } = batchAndLock(batchOf(readLedger(files[0]!.path)));
  const devLedger = values["dev-ledger"] === undefined ? [] : readLedger(values["dev-ledger"]);
  // G1 is recomputed from scratch, so its replay ledgers go to a scratch directory instead of the run's g1/.
  const work = mkdtempSync(join(tmpdir(), "evolution-verify-"));
  try {
    const r = verifyEvolution(dir, cfg, (D) => portsFor(store, D, cfg, lock, devLedger, work));
    if (!r.ok) fail(`mismatch ${r.firstMismatch ?? "(no segments)"}`, EXIT_MISMATCH);
    out("ok");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const COMMANDS: Record<string, (argv: string[]) => void> = {
  init, daily, status, verify, freeze: (a) => setFreeze(a, true), unfreeze: (a) => setFreeze(a, false),
};

const [command, ...rest] = process.argv.slice(2);
try {
  const run = command === undefined ? undefined : COMMANDS[command];
  if (run === undefined) fail("usage: cli.ts init|daily|status|freeze|unfreeze|verify ...");
  else run(rest);
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(e instanceof CliExit ? e.code : 1);
}

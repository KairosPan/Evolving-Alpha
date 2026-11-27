// The forward shadow runner, run by hand after each day's capture (no scheduled task). Data lives under
// <store>/evolution/<namespace>/: segments/ holds the segmented evolution ledger, g1/ the G1 replay ledgers.
// Exit codes: 1 usage or refused input, 2 verify mismatch, 3 playbook lock missing or stale, 4 already initialised,
// 5 segments out of order (run the missing days first), 6 verify found the store's data changed (not the logic).
// `daily` can exit 2 AFTER its segment is committed (the weekly report file failed its sha check): the ledger is then
// correct and the day is done; recover with `report --week <YYYY-Www>`, which regenerates the missing file.
// `report --week` prints a weekly report after checking it against the ledger (2 on a mismatch).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import { loadStore } from "#data/store.ts";
import { sha256Hex } from "#data/hash.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, manualSegmentPath, readLedger, readSegments, segmentFiles, segmentPath } from "#ledger/ledger.ts";
import type { FreezeKind, LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import { readLock, verifyLock } from "#playbooks/freeze.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { PlaybookLimits } from "#playbooks/compile.ts";
import { AVAILABLE_TIERS, buildRegistry, loadBatch } from "#playbooks/registry.ts";
import type { Registry } from "#playbooks/registry.ts";
import { dormantPlaybooks } from "#evolution/allocation-layer.ts";
import { loadEvolutionConfig, requireLiveConfig } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { foldFreezes, manualFreeze } from "#evolution/monitor-wiring.ts";
import { devLedgerHead, genesisEvents, pinnedDevLedgerHead, stepDay, weeklyReportText } from "#evolution/step-day.ts";
import { daysBefore, LOOKBACK_DAYS, pinStore, runnerPorts, sensitivityRows } from "#evolution/runner-ports.ts";
import { verifyEvolution } from "#evolution/verify.ts";
import { foldVersions } from "#evolution/versions.ts";
import { bestEffortSensitivity, isoWeekRange, sensitivityPath } from "#evolution/weekly-report.ts";
import { foldDefinitions } from "#evolution/definitions.ts";

const EXIT_MISMATCH = 2, EXIT_LOCK = 3, EXIT_EXISTS = 4, EXIT_ORDER = 5, EXIT_DRIFT = 6;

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

const baseDir = (store: string, namespace: string): string => join(store, "evolution", namespace);
const segDir = (store: string, namespace: string): string => join(baseDir(store, namespace), "segments");

function config(store: string, namespace: string): EvolutionConfig {
  return requireLiveConfig(loadEvolutionConfig({ rulersDir: rulersDir(), storeDir: store, namespace }));
}

function batchAndLock(batchId: string, ruler: PlaybookLimits): { registry: Registry; lock: PlaybookLock } {
  const batch = loadBatch(join(playbookDir(), `${batchId}.json`), undefined, ruler);
  if (batch.batchId !== batchId) fail(`batch file ${batchId}.json declares batchId ${batch.batchId}`);
  const registry = buildRegistry(batch, AVAILABLE_TIERS, ruler);
  const path = join(playbookDir(), `${batchId}.lock.json`);
  const lock = readLock(path);
  if (lock === null) return fail(`playbook lock missing: ${path}`, EXIT_LOCK);
  const v = verifyLock(lock, registry, stateRulesVersion(STATE_RULES_V1));
  if (!v.ok) fail(`playbook lock does not match the batch: ${v.reason}`, EXIT_LOCK);
  return { registry, lock };
}

/** The development ledger named on the command line, which must be the one the genesis pinned. */
function devLedgerFor(path: string | undefined, records: readonly LedgerRecord[]): LedgerRecord[] {
  const devLedger = path === undefined ? [] : readLedger(path);
  const pinned = pinnedDevLedgerHead(records), given = devLedgerHead(devLedger);
  if (pinned !== given) {
    fail(`--dev-ledger ${path ?? "(none)"} ends at ${given}, but init pinned ${pinned}; pass the same development ledger as at init`);
  }
  return devLedger;
}

const genesisDateOf = (records: readonly LedgerRecord[]): IsoDate => {
  const r = records.find((x) => x.type === "SegmentStarted");
  return r?.type === "SegmentStarted" ? r.payload.date : fail("the genesis segment has no SegmentStarted");
};

function batchOf(records: readonly LedgerRecord[]): string {
  const r = records.find((x) => x.type === "PlaybookRegistered");
  if (r?.type !== "PlaybookRegistered") return fail("the genesis segment registers no playbook");
  return r.payload.batchId;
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

/** Writes `<base>/<relPath>` through a temporary file, so a reader never sees half a report. */
function writeReportFile(base: string, relPath: string, text: string): void {
  const path = join(base, relPath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

const out = (v: unknown): void => { process.stdout.write(typeof v === "string" ? `${v}\n` : `${JSON.stringify(v)}\n`); };

function init(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { store: { type: "string" }, batch: { type: "string" }, date: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" } },
  });
  const { store, batch, date, namespace } = values;
  if (!store || !batch || !isDate(date)) return fail("usage: init --store <dir> --batch <id> --date <YYYY-MM-DD> [--dev-ledger <path>] [--namespace main]");
  const cfg = config(store, namespace);
  const { registry, lock } = batchAndLock(batch, cfg.ruler);
  const s = loadStore(store, { from: daysBefore(date, LOOKBACK_DAYS) });
  if (s.lastDate !== date) fail(`--date ${date} must be the store's last day ${s.lastDate}`);
  const dir = segDir(store, namespace);
  if (segmentFiles(dir).length > 0) fail(`already initialised: ${dir}`, EXIT_EXISTS);
  mkdirSync(dir, { recursive: true });
  const devHead = devLedgerHead(values["dev-ledger"] === undefined ? [] : readLedger(values["dev-ledger"]));
  const events = genesisEvents({
    registry, lock, config: cfg, effectiveDate: date, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(s, date).datasetHash, devLedgerHead: devHead,
  });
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
  const { lock } = batchAndLock(batchOf(records), cfg.ruler);
  const devLedger = devLedgerFor(values["dev-ledger"], records);
  const ports = runnerPorts({ storeDir: store, date, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(records) });
  const events = stepDay(records, date, cfg, ports);
  const head = writeSegment(segmentPath(dir, date), events, records);
  const wr = events.find((e) => e.type === "WeeklyReportWritten");
  if (wr?.type === "WeeklyReportWritten") {
    // The text is recomputed from the records before the event (the segment is already committed, so a failure here is
    // repaired by `report --week`, which regenerates a missing file from the ledger).
    const before = readSegments(dir).records;
    const text = weeklyReportText(before.slice(0, before.findLastIndex((r) => r.type === "WeeklyReportWritten")), date, cfg, ports);
    if (sha256Hex(text) !== wr.payload.sha256) fail(`weekly report ${wr.payload.isoWeek} does not match the sha256 the ledger recorded`, EXIT_MISMATCH);
    writeReportFile(baseDir(store, namespace), wr.payload.path, text);
    // The sensitivity diagnostic: best effort, after the commit, outside the hash and the ledger; any error is a note in the file.
    const upto = before.slice(0, before.findLastIndex((r) => r.type === "WeeklyReportWritten"));
    const appendix = bestEffortSensitivity(() => sensitivityRows({
      storeDir: store, date, config: cfg, workDir: baseDir(store, namespace), version: foldVersions(upto).current(), defs: foldDefinitions(upto, cfg.ruler),
    }));
    try {
      writeReportFile(baseDir(store, namespace), sensitivityPath(wr.payload.isoWeek), appendix);
    } catch { /* a diagnostic never stops the day */ }
  }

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

const MANUAL_KINDS: readonly FreezeKind[] = ["SLOW_LOOP", "ALLOCATION", "PROMOTIONS", "GATES"];

function setFreeze(argv: string[], on: boolean): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, kind: { type: "string" }, by: { type: "string" }, date: { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, kind, by, date, namespace } = values;
  const usage = `usage: ${on ? "freeze" : "unfreeze"} --store <dir> --kind <SLOW_LOOP|ALLOCATION|PROMOTIONS|GATES> --by <name> --date <YYYY-MM-DD> [--namespace main]`;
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
  const genesis = readLedger(files[0]!.path);
  const { lock } = batchAndLock(batchOf(genesis), cfg.ruler);
  const devLedger = devLedgerFor(values["dev-ledger"], genesis);
  // G1 days read the archived evidence under g1/ (checked against the recorded heads); sealed data is never replayed.
  const r = verifyEvolution(dir, cfg, (D) => runnerPorts({
    storeDir: store, date: D, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(genesis),
  }));
  if (r.reason === "DATA_DRIFT") fail(`data drift ${r.firstMismatch}: the store's data as of that day changed since the segment was written`, EXIT_DRIFT);
  if (!r.ok) fail(`mismatch ${r.firstMismatch ?? "(no segments)"} (${r.reason ?? "EMPTY"})`, EXIT_MISMATCH);
  // A weekly report file that exists must be the one the ledger hashed; a missing one is regenerated by `report`.
  for (const rec of readSegments(dir).records) {
    if (rec.type !== "WeeklyReportWritten") continue;
    const file = join(baseDir(store, namespace), rec.payload.path);
    if (existsSync(file) && sha256Hex(readFileSync(file)) !== rec.payload.sha256) fail(`weekly report ${rec.payload.isoWeek} was changed after it was written (${file})`, EXIT_MISMATCH);
  }
  out("ok");
}

const WEEK = /^\d{4}-W\d{2}$/;

/** Prints the weekly report of an ISO week, after checking it against the sha256 the ledger recorded (a missing file is regenerated). */
function report(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, week: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, week, namespace } = values;
  const usage = "usage: report --store <dir> --week <YYYY-Www> [--dev-ledger <path>] [--namespace main]";
  if (!store || week === undefined || !WEEK.test(week)) return fail(usage);
  try {
    isoWeekRange(week);
  } catch (e) {
    return fail(`${(e as Error).message}\n${usage}`);
  }
  const dir = segDir(store, namespace);
  const { records, segments } = readSegments(dir);
  if (segments.length === 0) fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const idx = records.findLastIndex((r) => r.type === "WeeklyReportWritten" && r.payload.isoWeek === week);
  const rec = records[idx];
  if (rec?.type !== "WeeklyReportWritten") return fail(`no weekly report for ${week}: it is written on the last trading day of the week`);
  const file = join(baseDir(store, namespace), rec.payload.path);
  let text: string;
  if (existsSync(file)) {
    text = readFileSync(file, "utf8");
    if (sha256Hex(text) !== rec.payload.sha256) fail(`weekly report ${week} (${file}) does not match the ledger's sha256 ${rec.payload.sha256}`, EXIT_MISMATCH);
  } else {
    const date = records.slice(0, idx).findLast((r) => r.type === "SegmentStarted");
    if (date?.type !== "SegmentStarted") return fail("the ledger has no segment before the report");
    const cfg = config(store, namespace);
    const { lock } = batchAndLock(batchOf(records), cfg.ruler);
    const devLedger = devLedgerFor(values["dev-ledger"], records);
    const ports = runnerPorts({ storeDir: store, date: date.payload.date, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(records) });
    text = weeklyReportText(records.slice(0, idx), date.payload.date, cfg, ports);
    if (sha256Hex(text) !== rec.payload.sha256) fail(`weekly report ${week} regenerated differently from the ledger's sha256 ${rec.payload.sha256}`, EXIT_MISMATCH);
    writeReportFile(baseDir(store, namespace), rec.payload.path, text);
  }
  process.stdout.write(text);
  const sens = join(baseDir(store, namespace), sensitivityPath(week));
  if (existsSync(sens)) process.stdout.write(`\n诊断，不入账（不在账本哈希内）\n${readFileSync(sens, "utf8")}`);
}

const COMMANDS: Record<string, (argv: string[]) => void> = {
  init, daily, status, verify, report, freeze: (a) => setFreeze(a, true), unfreeze: (a) => setFreeze(a, false),
};

const [command, ...rest] = process.argv.slice(2);
try {
  const run = command === undefined ? undefined : COMMANDS[command];
  if (run === undefined) fail("usage: cli.ts init|daily|status|freeze|unfreeze|verify|report ...");
  else run(rest);
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(e instanceof CliExit ? e.code : 1);
}

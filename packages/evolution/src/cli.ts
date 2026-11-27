// The forward shadow runner, run by hand after each day's capture (no scheduled task). Data lives under
// <store>/evolution/<namespace>/: segments/ holds the segmented evolution ledger, g1/ the G1 replay ledgers.
// Exit codes: 1 usage or refused input, 2 verify mismatch, 3 playbook lock missing or stale, 4 already initialised,
// 5 segments out of order (run the missing days first), 6 verify found the store's data changed (not the logic).
// `daily` can exit 2 AFTER its segment is committed (the weekly report file failed its sha check): the ledger is then
// correct and the day is done; recover with `report --week <YYYY-Www>`, which regenerates the missing file.
// `report --week` prints a weekly report after checking it against the ledger (2 on a mismatch).
// The LLM proposer (E4 Task 13): every daily wires the namespace's recordings (<namespace>/llm/<inputHash>/) under the
// pin in force that day: a PROPOSER_PIN notice on the ledger (preset hash, computed in-process from the worker's preset
// files, and model). The first daily writes it; `repin --by <name> [--model m]` writes a new one from the next trading
// day. No subprocess starts unless `daily --live-proposer` has DEEPSEEK_API_KEY, an unchanged preset, a signed price for
// the model, room in the daily budget and no earlier attempt that day; it then runs the worker once, BEFORE the day's
// segment is written. Any refusal or worker failure is a notice in that segment. `verify` re-reads recordings under the
// ledger's pins and never runs the worker. `propose --file <draft.json> --by <name>` writes a human proposal (source
// HUMAN) as a manual segment before the next day's segment, which judges it at G0.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import { loadStore } from "#data/store.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { buildSplit } from "#data/split.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, manualSegmentPath, readLedger, readSegments, segmentFiles, segmentPath, validateEvent } from "#ledger/ledger.ts";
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
import { HUMAN_PROPOSAL, devLedgerHead, genesisEvents, pinnedDevLedgerHead, stepDay, weeklyReportText } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";
import {
  LLM_BUDGET, LLM_NO_PRICE, PROPOSER_NO_CREDENTIAL, PROPOSER_PIN, PROPOSER_PRESET_CHANGED, PROPOSER_WORKER_REFUSED, RECORDING_DIR, checkRecording,
  draftProblem, foldPin, llmRunEvent, pinText, recordingsPort,
} from "#evolution/proposer.ts";
import type { ProposerInput, ProposerPin, ProposerPort, ProposerSetup, Recording } from "#evolution/proposer.ts";
import { REPO_ROOT, presetFiles, presetHashOf } from "../../../apps/research-worker/lib/preset-hash.mjs";
import { canSpend, costOf } from "#evolution/llm-budget.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { VersionError } from "#evolution/versions.ts";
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

// ---- the LLM proposer (E4 Task 13) ----

/** The worker's cli; LUNHUI_PROPOSER_CLI exists only so tests can use a stub script. */
const workerCli = (): string => process.env["LUNHUI_PROPOSER_CLI"] ?? fileURLToPath(new URL("../../../apps/research-worker/proposer/cli.mjs", import.meta.url));
const llmDir = (store: string, namespace: string): string => join(baseDir(store, namespace), RECORDING_DIR);
const runsDir = (store: string, namespace: string): string => join(baseDir(store, namespace), "llm-runs");
const DEFAULT_MODEL = "deepseek-flash";
/** The worker's own limits (plugin.mjs MAX_STEPS, cordis.patch.yml maxTokens): the upper bound of one run's cost. */
const WORKER_MAX_STEPS = 8, WORKER_MAX_OUTPUT_TOKENS = 8192;

/**
 * The preset hash of the worker files as they are now, computed in-process with the worker's own function
 * (apps/research-worker/lib/preset-hash.mjs): no process is started. LUNHUI_PRESET_ROOT exists only so tests can hash a
 * copy of the preset files.
 */
const presetHashNow = (): string => presetHashOf(presetFiles(process.env["LUNHUI_PRESET_ROOT"] ?? REPO_ROOT));

/** A child environment with only what the worker needs: PATH and LANG, plus the key for a real run. */
function workerEnv(key: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  env["DEEPSEEK_API_KEY"] = key;
  return env;
}

/** Writes a manual segment holding one PROPOSER_PIN notice after the last segment of `lastDate`. */
function writePin(dir: string, records: readonly LedgerRecord[], lastDate: IsoDate, pin: ProposerPin): string {
  const n = segmentFiles(dir).filter((f) => f.date === lastDate && f.manual !== null).length + 1;
  const path = manualSegmentPath(dir, lastDate, n);
  writeSegment(path, [{ type: "Notice", payload: { date: lastDate, level: "INFO", code: PROPOSER_PIN, text: pinText(pin) } }], records);
  return path;
}

const proposerSetup = (store: string, namespace: string, pin: Pick<ProposerPin, "presetHash" | "requestedModel">, refusal?: ProposerSetup["refusal"]): ProposerSetup => ({
  port: recordingsPort(llmDir(store, namespace)), presetHash: pin.presetHash, requestedModel: pin.requestedModel, ...(refusal === undefined ? {} : { refusal }),
});

/** True when `path` lies inside a git work tree (a `.git` entry in it or any parent). */
function insideGitWorkTree(path: string): boolean {
  for (let d = resolve(path); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

/**
 * Upper bound of one run's cost: every step reads at most the whole input (one token per character) and writes at most
 * maxTokens. Null without a price for the model.
 */
function runCostCeiling(input: ProposerInput, model: string, prices: EvolutionConfig["addendum4"]["llm"]["prices"]): number | null {
  const chars = JSON.stringify(input).length;
  return costOf({ inputTokens: WORKER_MAX_STEPS * chars, outputTokens: WORKER_MAX_STEPS * WORKER_MAX_OUTPUT_TOKENS, cacheReadTokens: 0, reasoningTokens: 0 }, model, prices);
}

/**
 * One live proposer run for `input` (no recording exists), or the refusal code. Refused, with no process started: no
 * DEEPSEEK_API_KEY (PROPOSER_NO_CREDENTIAL); the preset files no longer hash to the pin in force (PROPOSER_PRESET_CHANGED:
 * run `repin`); no signed price for the pinned model (LLM_NO_PRICE); an earlier attempt of the same day left a trace in
 * <namespace>/llm-runs (its spend is unknown, so no second run that day), or the day's spend plus the run's ceiling exceeds
 * the budget (LLM_BUDGET). Otherwise the worker runs once in a fresh private directory under <namespace>/llm-runs (its
 * input file and run directory stay there: the day's spend marker; the run's dsh-home holds model prose). Exit 0/1 with
 * a readable recording that checks: input.json, drafts.json and run.json are copied into <namespace>/llm/<inputHash>/
 * (atomically), with run.costCny = costOf(usage, requestedModel, prices) when worker.json says the usage is complete
 * (else null). Anything else — exit 2 (refused before launching), a crash, a timeout, missing or unreadable files, a
 * recording that fails checkRecording — stores nothing and is PROPOSER_WORKER_REFUSED; the day is written either way.
 */
function liveRun(i: { store: string; namespace: string; date: IsoDate; inputHash: string; input: ProposerInput; pin: ProposerPin; cfg: EvolutionConfig; records: readonly LedgerRecord[] }): string | null {
  const key = process.env["DEEPSEEK_API_KEY"];
  if (key === undefined || key === "") return PROPOSER_NO_CREDENTIAL;
  if (presetHashNow() !== i.pin.presetHash) return PROPOSER_PRESET_CHANGED;
  const { prices, dailyBudgetCny } = i.cfg.addendum4.llm;
  const ceiling = runCostCeiling(i.input, i.pin.requestedModel, prices);
  if (ceiling === null) return LLM_NO_PRICE;
  const work = runsDir(i.store, i.namespace);
  const triedToday = existsSync(work) && readdirSync(work).some((f) => f.startsWith(`${i.date}-`));
  if (triedToday || !canSpend(i.records, i.date, ceiling, dailyBudgetCny)) return LLM_BUDGET;

  mkdirSync(work, { recursive: true, mode: 0o700 });
  const stamp = `${i.date}-${i.inputHash.slice(0, 16)}-${process.pid}-${Date.now()}`;
  const inputPath = join(work, `${stamp}.input.json`), runDir = join(work, stamp);
  // Written before the spawn and kept: a retry of the same day sees it and refuses (LLM_BUDGET).
  writeFileSync(inputPath, JSON.stringify(i.input), { mode: 0o600, flag: "wx" });
  const r = spawnSync(process.execPath, [workerCli(), "--input", inputPath, "--run-dir", runDir, "--model", i.pin.requestedModel], {
    env: workerEnv(key), encoding: "utf8", timeout: 15 * 60_000,
  });
  process.stderr.write(r.stderr ?? "");
  if (r.error !== undefined || (r.status !== 0 && r.status !== 1)) return PROPOSER_WORKER_REFUSED;

  let rec: Recording;
  try {
    const read = (f: string): unknown => JSON.parse(readFileSync(join(runDir, f), "utf8"));
    const worker = read("worker.json") as { usageComplete?: unknown };
    const run = read("run.json") as Recording["run"];
    rec = checkRecording({
      input: read("input.json") as ProposerInput, drafts: read("drafts.json"),
      run: { ...run, costCny: worker.usageComplete === true ? costOf(run.usage, run.requestedModel, prices) : null },
    }, i.inputHash);
    validateEvent({ type: "LlmRunRecorded", payload: llmRunEvent(rec, i.date, i.inputHash) });
  } catch (e) {
    process.stderr.write(`proposer: no usable recording (${(e as Error).message.split("\n")[0]})\n`);
    return PROPOSER_WORKER_REFUSED;
  }
  const dest = join(llmDir(i.store, i.namespace), i.inputHash), tmp = `${dest}.tmp-${process.pid}`;
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, "input.json"), `${JSON.stringify(rec.input)}\n`, { mode: 0o600 });
  writeFileSync(join(tmp, "drafts.json"), `${JSON.stringify(rec.drafts)}\n`, { mode: 0o600 });
  writeFileSync(join(tmp, "run.json"), `${JSON.stringify(rec.run)}\n`, { mode: 0o600 });
  renameSync(tmp, dest);
  return null;
}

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
  const { values } = parseArgs({
    args: argv,
    options: {
      store: { type: "string" }, date: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" },
      "live-proposer": { type: "boolean", default: false }, model: { type: "string" },
    },
  });
  const { store, date, namespace } = values;
  if (!store || !isDate(date) || values.model === "") return fail("usage: daily --store <dir> --date <YYYY-MM-DD> [--dev-ledger <path>] [--namespace main] [--live-proposer] [--model deepseek-flash]");
  const dir = segDir(store, namespace);
  const read = readSegments(dir);
  let records = read.records;
  const { segments } = read;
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
  // The proposer pin in force today, from the ledger. The first daily writes it (a manual segment of the previous day,
  // effective today) with the preset hash computed in-process; a different --model needs `repin`.
  let pin = foldPin(records, date);
  if (pin === null) {
    writePin(dir, records, lastDate, { presetHash: presetHashNow(), requestedModel: values.model ?? DEFAULT_MODEL, by: "daily", effectiveFrom: date });
    records = readSegments(dir).records;
    pin = foldPin(records, date)!;
  } else if (values.model !== undefined && values.model !== pin.requestedModel) {
    return fail(`namespace ${namespace} is pinned to model ${pin.requestedModel}; run \`repin --model ${values.model} --by <name>\` to change it from the next trading day`);
  }
  if (values["live-proposer"] && insideGitWorkTree(store)) {
    return fail(`--live-proposer refused: the store ${store} is inside a git work tree, and <namespace>/llm-runs keeps model prose; move the store outside any repository`);
  }
  const base = runnerPorts({ storeDir: store, date, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(records) });
  // Capture → live call → record, all before the segment: a trigger day written without a recording has used its
  // triggers for good. The capture is stepDay itself with a port that remembers the input it is asked for (its events are
  // discarded; G1 evidence it computes is archived and returned again below).
  let refused: { inputHash: string; code: string } | null = null;
  if (values["live-proposer"]) {
    const recordings = recordingsPort(llmDir(store, namespace));
    let asked: { inputHash: string; input: ProposerInput } | null = null;
    const capture: ProposerPort = { lookup: (inputHash, input) => { asked = { inputHash, input }; return recordings.lookup(inputHash, input); } };
    stepDay(records, date, cfg, { ...base, proposer: { ...proposerSetup(store, namespace, pin), port: capture } });
    const a = asked as { inputHash: string; input: ProposerInput } | null;
    if (a !== null && recordings.lookup(a.inputHash, a.input) === null) {
      const code = liveRun({ store, namespace, date, inputHash: a.inputHash, input: a.input, pin, cfg, records });
      if (code !== null) refused = { inputHash: a.inputHash, code };
    }
  }
  const ports: Ports = { ...base, proposer: proposerSetup(store, namespace, pin, (h) => (refused !== null && refused.inputHash === h ? refused.code : null)) };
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
  if (last === undefined || last.date !== date || !files.some((f) => f.date === date && f.kind === "main")) {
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
  // LLM proposer runs are re-read from their recordings under the pin in force on each day (from the ledger); the worker
  // never runs here and no file outside the ledger and the recordings is read.
  const r = verifyEvolution(dir, cfg, (D, before) => {
    const pin = foldPin(before, D);
    return runnerPorts({
      storeDir: store, date: D, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(genesis),
      ...(pin === null ? {} : { proposer: proposerSetup(store, namespace, pin) }),
    });
  });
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

/**
 * A human proposal (source HUMAN, NO_REPLAY): the draft must meet the proposal-draft contract and name no hidden-role date.
 * It is built against the version as of now and submitted for the next trading day, written as a manual segment of the
 * last runner day (a HUMAN_PROPOSAL notice naming who, then ProposalSubmitted); that next day's segment judges it at G0.
 */
function propose(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, file: { type: "string" }, by: { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, file, by, namespace } = values;
  if (!store || !file || !by || by.trim() === "") return fail("usage: propose --store <dir> --file <draft.json> --by <name> [--namespace main]");
  const dir = segDir(store, namespace);
  const files = segmentFiles(dir);
  const runnerDays = files.filter((f) => f.kind === "main");
  const last = runnerDays[runnerDays.length - 1];
  if (last === undefined) return fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const cfg = config(store, namespace);
  const s = loadStore(store, { from: daysBefore(last.date, LOOKBACK_DAYS) });
  const next = s.nextTradingDay(last.date);
  if (next === null) return fail(`the calendar has no trading day after ${last.date}; extend d1/calendar.csv`);
  let draft: unknown;
  try {
    draft = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return fail(`${file}: unreadable draft (${(e as Error).message})`);
  }
  const problem = draftProblem(draft, buildSplit(s.tradingDays(), cfg.ruler.split));
  if (problem !== null) return fail(`${file}: ${problem}`);
  const { records } = readSegments(dir);
  let p;
  try {
    p = buildProposal(draft as Parameters<typeof buildProposal>[0], {
      source: "HUMAN", submittedOn: next, version: foldVersions(records).current(), defs: foldDefinitions(records, cfg.ruler), ruler: cfg.ruler, stats: cfg.ruler.stats,
    });
  } catch (e) {
    if (e instanceof VersionError) return fail(`${file}: ${e.message}`);
    throw e;
  }
  const id = p.proposalId;
  if (records.some((r) => r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === id)) return fail(`proposal ${id} is already on the ledger`);
  const n = files.filter((f) => f.date === last.date && f.manual !== null).length + 1;
  const path = manualSegmentPath(dir, last.date, n);
  const events: LedgerEvent[] = [
    { type: "Notice", payload: { date: last.date, level: "INFO", code: HUMAN_PROPOSAL, text: canonicalJson({ by, proposalId: id }) } },
    { type: "ProposalSubmitted", payload: { proposal: p } },
  ];
  out({ segment: path, head: writeSegment(path, events, records), proposalId: id, submittedOn: next, channel: p.channel });
}

/**
 * Re-pins the proposer (after a preset change, or to change the model): a manual segment of the last runner day holding a
 * PROPOSER_PIN notice with the preset hash computed in-process now, `--model` (default: the model in force) and who,
 * effective the next trading day. Earlier days keep their pin, so their recordings still verify.
 */
function repin(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, model: { type: "string" }, by: { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, by, namespace } = values;
  if (!store || !by || by.trim() === "" || values.model === "") return fail("usage: repin --store <dir> --by <name> [--model deepseek-flash] [--namespace main]");
  const dir = segDir(store, namespace);
  const runnerDays = segmentFiles(dir).filter((f) => f.kind === "main");
  const last = runnerDays[runnerDays.length - 1];
  if (last === undefined) return fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const s = loadStore(store, { from: daysBefore(last.date, LOOKBACK_DAYS) });
  const next = s.nextTradingDay(last.date);
  if (next === null) return fail(`the calendar has no trading day after ${last.date}; extend d1/calendar.csv`);
  const { records } = readSegments(dir);
  const pin: ProposerPin = { presetHash: presetHashNow(), requestedModel: values.model ?? foldPin(records, next)?.requestedModel ?? DEFAULT_MODEL, by, effectiveFrom: next };
  out({ segment: writePin(dir, records, last.date, pin), ...pin });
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
  init, daily, status, verify, report, propose, repin, freeze: (a) => setFreeze(a, true), unfreeze: (a) => setFreeze(a, false),
};

const [command, ...rest] = process.argv.slice(2);
try {
  const run = command === undefined ? undefined : COMMANDS[command];
  if (run === undefined) fail("usage: cli.ts init|daily|status|freeze|unfreeze|verify|report|propose|repin ...");
  else run(rest);
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(e instanceof CliExit ? e.code : 1);
}

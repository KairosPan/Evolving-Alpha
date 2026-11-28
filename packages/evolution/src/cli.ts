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
// The agent phase (E5 Task 7): when the day needs one (the agent layer is on, or an agent-scope proposal is in G1/G2) the
// main segment leaves its ExecutionRef out and `daily` then writes `<date>.agent.jsonl` (stepAgentPhase) after it. Such a
// day needs a signed r1-e5 (refused before anything is written otherwise). No reviewer process starts unless
// `daily --live-agent`: then, in the signed budget order, the incumbent reviewer runs when its recording is missing (it
// needs DEEPSEEK_API_KEY and a signed price unless the batch is empty; the budget never stops it) and each G2 agent
// challenger's forward review runs only when the day's spend plus its ceiling fits the budget; every run happens BEFORE
// the agent segment is written and is stored under <namespace>/llm/agent/<configHash>/<snapshotHash>/. A refusal or a
// worker failure is an AgentUnavailable in the agent segment. A crash between the two segments is resumed by running
// `daily` again for the same date. `verify` replays agent segments from the recordings and never runs the reviewer.
// `agent-g1 --proposal <id> [--live]` (E5 Task 9) records the archive reviews an agent-scope proposal's G1 waits for, as a
// manual segment of the last runner day, under the same live rules (see agentG1).
// `agent-rerun --config <hash> --from <D> --to <D> [--live]` (E5 Task 10) calls a configuration again on its archived
// snapshots and reports how many reviews changed (driftReport). A new experiment, design §14: it writes nothing to the
// ledger, so no gate, day score or verify result can depend on it; its recordings live under <namespace>/llm/agent-rerun/<date>/.
// `revise-ruler --by <name>` (design §8.7) records a signed change of the ruler chain (r1, r1-e3/e4/e5) as a RulerRevised in a
// manual segment of the last runner day; the next `daily` recomputes the forward history under it as revision records.
// `init`, `daily` and `revise-ruler` archive the chain they run under <namespace>/rulers/<chainKey>.json, so `verify` can
// recompute history under the chain it was written with.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { IsoDate } from "#data/types.ts";
import { loadStore } from "#data/store.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { buildSplit } from "#data/split.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerIntegrityError, LedgerValidationError, LedgerWriter, manualSegmentPath, readLedger, readSegments, segmentFiles, segmentPath, validateEvent } from "#ledger/ledger.ts";
import type { AgentAction, AgentConfig, AgentReviewed, FreezeKind, LedgerEvent, LedgerRecord, LlmRunRecorded } from "#ledger/types.ts";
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
import { DEV_LEDGER_NOTICE, HUMAN_PROPOSAL, devLedgerHead, genesisEvents, stepDay, weeklyReportText } from "#evolution/step-day.ts";
import { replayDevLedgerFromStore } from "#evolution/dev-revision.ts";
import type { Ports } from "#evolution/step-day.ts";
import {
  LLM_BUDGET, LLM_NO_PRICE, PROPOSER_NO_CREDENTIAL, PROPOSER_PIN, PROPOSER_PRESET_CHANGED, PROPOSER_WORKER_REFUSED, ProposerError, RECORDING_DIR, checkRecording,
  draftProblem, foldPin, llmRunEvent, pinText, recordingsPort,
} from "#evolution/proposer.ts";
import type { ProposerInput, ProposerPin, ProposerPort, ProposerSetup, Recording } from "#evolution/proposer.ts";
import { REPO_ROOT, presetFiles, presetHashOf, reviewerPresetHashOf } from "../../../apps/research-worker/lib/preset-hash.mjs";
import { canSpend, costOf } from "#evolution/llm-budget.ts";
import { buildProposal } from "#evolution/proposals.ts";
import { VersionError } from "#evolution/versions.ts";
import { daysBefore, LOOKBACK_DAYS, pinStore, runnerPorts, sensitivityRows } from "#evolution/runner-ports.ts";
import { encodeSegment, verifyEvolution } from "#evolution/verify.ts";
import { AGENT_LLM_DIR, AGENT_SNAPSHOT_DIR, agentPhaseNeeded, agentWork, proposedAgentConfig, reservedAhead, reviewCeiling, stepAgentPhase } from "#evolution/agent-phase.ts";
import { AGENT_ARCHIVE_REVIEWS, AGENT_ARCHIVE_UNAVAILABLE, archiveReplayPlan, isAgentProposal } from "#evolution/agent-gates.ts";
import type { AgentJob, AgentPhasePorts, AgentSkip, AgentWho } from "#evolution/agent-phase.ts";
import { AgentPortError, agentRecordingPath, agentRecordingsPort, validateReviews } from "#evolution/agent-port.ts";
import { snapshotHash } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { proposerInputHash } from "#evolution/proposer.ts";
import { spentOn } from "#evolution/llm-budget.ts";
import type { DailyStore } from "#data/store.ts";
import { foldVersions } from "#evolution/versions.ts";
import { bestEffortSensitivity, driftReport, isoWeekRange, sensitivityPath } from "#evolution/weekly-report.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import {
  RulerArchiveError, RulerDriftError, RulerRevisionError, archiveRulerChain, archivedConfig, chainAdmits, chainKey, chainOf, chainOfSegment, checkRulerInForce,
  devLedgerHeadInForce, loadArchivedChain, rulerInForce, shareCapInFlightProblems, shareCapInForceProblem,
} from "#evolution/revision.ts";
import type { RulerChain, RulerRevised } from "#ledger/types.ts";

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

/** §8.7: `cfg` with the archived chain `chain` of the namespace instead (null if not archived; RulerArchiveError if altered). */
function archivedChainConfig(store: string, namespace: string, cfg: EvolutionConfig, chain: RulerChain): EvolutionConfig | null {
  if (chainAdmits(chain, chainOf(cfg))) return cfg;
  const a = loadArchivedChain(baseDir(store, namespace), chain);
  return a === null ? null : archivedConfig(cfg, a);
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

/** §8.7 fix I1: development ledgers by head under the namespace (the genesis pin and each revision's DEV replay). */
const devLedgersDir = (store: string, namespace: string): string => join(baseDir(store, namespace), "dev-ledgers");

/** Copies the development ledger at `path` into the namespace archive under its head (write-once); returns the head. */
function archiveDevLedger(store: string, namespace: string, path: string): string {
  const head = devLedgerHead(readLedger(path));
  if (head === "none") return head;
  const target = join(devLedgersDir(store, namespace), `${head}.jsonl`);
  if (!existsSync(target)) {
    mkdirSync(devLedgersDir(store, namespace), { recursive: true });
    writeFileSync(`${target}.tmp`, readFileSync(path));
    renameSync(`${target}.tmp`, target);
  }
  return head;
}

/**
 * §8.7 fix I1/N1/N3: `old` replayed under `cfg`'s r1 over the store to its settlement horizon (visible days only), stored
 * as <ns>/dev-ledgers/<head>.jsonl (write-once); returns its records.
 */
function replayDevInto(store: string, namespace: string, old: readonly LedgerRecord[], cfg: EvolutionConfig, registry: Registry, lock: PlaybookLock): LedgerRecord[] {
  const dir = devLedgersDir(store, namespace);
  mkdirSync(dir, { recursive: true });
  const staging = join(dir, ".staging.jsonl");
  rmSync(staging, { force: true });
  rmSync(`${staging}.tmp`, { force: true });
  const replayed = replayDevLedgerFromStore({ storeDir: store, old, ruler: cfg.ruler, registry, lock, ledgerPath: staging, lookbackDays: LOOKBACK_DAYS });
  const target = join(dir, `${devLedgerHead(replayed)}.jsonl`);
  if (existsSync(target)) rmSync(staging); else renameSync(staging, target);
  return replayed;
}

/**
 * The development ledger in force after `records` (the genesis pin, or the DEV replay the last effective RulerRevised
 * pinned): read from the namespace archive, else from `path` (which must end at that head; it is then archived).
 */
function devLedgerFor(store: string, namespace: string, path: string | undefined, records: readonly LedgerRecord[]): LedgerRecord[] {
  const pinned = devLedgerHeadInForce(records, DEV_LEDGER_NOTICE);
  if (pinned === "none") {
    if (path !== undefined && devLedgerHead(readLedger(path)) !== "none") fail(`--dev-ledger ${path}: the ledger pins no development ledger`);
    return [];
  }
  if (path !== undefined && devLedgerHead(readLedger(path)) !== pinned) {
    fail(`--dev-ledger ${path} ends at ${devLedgerHead(readLedger(path))}, but the ledger pinned ${pinned}; pass the same development ledger as at init (or after the last ruler revision), or none (the namespace keeps a copy)`);
  }
  const archived = join(devLedgersDir(store, namespace), `${pinned}.jsonl`);
  if (existsSync(archived)) {
    let dev: LedgerRecord[];
    try {
      dev = readLedger(archived);
    } catch (e) {
      // Fix round 2: a broken chain in the copy is a mismatch of the ledger's inputs, like an altered copy.
      if (e instanceof LedgerIntegrityError || e instanceof LedgerValidationError) return fail(`${archived}: ${(e as Error).message}`, EXIT_MISMATCH);
      throw e;
    }
    if (devLedgerHead(dev) !== pinned) fail(`${archived} does not end at ${pinned}; it was changed`, EXIT_MISMATCH);
    return dev;
  }
  const dev = path === undefined ? [] : readLedger(path);
  const given = devLedgerHead(dev);
  if (given !== pinned) {
    fail(`--dev-ledger ${path ?? "(none)"} ends at ${given}, but the ledger pinned ${pinned}; pass the same development ledger as at init (or after the last ruler revision)`);
  }
  archiveDevLedger(store, namespace, path!);
  return dev;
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
function liveRun(i: { store: string; namespace: string; date: IsoDate; inputHash: string; input: ProposerInput; pin: ProposerPin; cfg: EvolutionConfig; records: readonly LedgerRecord[];
  /** E5 decision 4: the ceilings of today's agent work ranked before the proposer in r1-e5's budget order (0 without). */
  reserved: number }): string | null {
  const key = process.env["DEEPSEEK_API_KEY"];
  if (key === undefined || key === "") return PROPOSER_NO_CREDENTIAL;
  if (presetHashNow() !== i.pin.presetHash) return PROPOSER_PRESET_CHANGED;
  const { prices, dailyBudgetCny } = i.cfg.addendum4.llm;
  const ceiling = runCostCeiling(i.input, i.pin.requestedModel, prices);
  if (ceiling === null) return LLM_NO_PRICE;
  const work = runsDir(i.store, i.namespace);
  const triedToday = existsSync(work) && readdirSync(work).some((f) => f.startsWith(`${i.date}-`));
  if (triedToday || !canSpend(i.records, i.date, ceiling + i.reserved, dailyBudgetCny)) return LLM_BUDGET;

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

// ---- the agent phase (E5 Task 7) ----

/** The reviewer worker's cli; LUNHUI_REVIEWER_CLI exists only so tests can use a stub script (never set it in real runs). */
const reviewerCli = (): string => process.env["LUNHUI_REVIEWER_CLI"] ?? fileURLToPath(new URL("../../../apps/research-worker/reviewer/cli.mjs", import.meta.url));
const snapshotsDir = (store: string, namespace: string): string => join(baseDir(store, namespace), AGENT_SNAPSHOT_DIR);
const agentLlmDir = (store: string, namespace: string): string => join(baseDir(store, namespace), AGENT_LLM_DIR);
const agentRecordingDir = (store: string, namespace: string, who: AgentWho, hash: string): string =>
  join(agentLlmDir(store, namespace), agentRecordingPath(who.agentConfigHash, hash));
const whoKey = (w: AgentWho): string => `${w.role}|${w.agentConfigHash}|${w.proposalId ?? ""}`;

/** The day's store as the runner ports read it (the facts window, its dataset hash as of `date`). */
const dayStore = (store: string, date: IsoDate): DailyStore => pinStore(loadStore(store, { from: daysBefore(date, LOOKBACK_DAYS), to: date }), date);

function agentPorts(store: string, namespace: string, date: IsoDate): AgentPhasePorts {
  const s = dayStore(store, date);
  return {
    store: s, agents: agentRecordingsPort(agentLlmDir(store, namespace)), snapshotsDir: snapshotsDir(store, namespace), execution: SHADOW_EXECUTION,
    nextTradingDay: (d) => s.nextTradingDay(d) ?? fail(`the calendar has no trading day after ${d}; extend d1/calendar.csv`),
  };
}

/** The records of `date`'s main segment (from its SegmentStarted to the next one). */
function mainSegmentOf(records: readonly LedgerRecord[], date: IsoDate): LedgerRecord[] {
  const at = records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === date);
  if (at < 0) return [];
  const end = records.findIndex((r, i) => i > at && r.type === "SegmentStarted");
  return records.slice(at, end < 0 ? records.length : end);
}

/** True when `date`'s runner segment (never the genesis) left its ExecutionRef to an agent segment that is not on disk. */
function agentPending(dir: string, records: readonly LedgerRecord[], date: IsoDate): boolean {
  const first = records.find((r) => r.type === "SegmentStarted");
  if (first?.type !== "SegmentStarted" || first.payload.date === date) return false;
  const main = mainSegmentOf(records, date);
  return main.length > 0 && !main.some((r) => r.type === "ExecutionRef") && !existsSync(segmentPath(dir, date, "agent"));
}

function refuseIfAgentPending(dir: string, records: readonly LedgerRecord[]): void {
  const last = segmentFiles(dir).filter((f) => f.kind === "main").at(-1);
  if (last !== undefined && agentPending(dir, records, last.date)) {
    fail(`the agent phase of ${last.date} has not been written; run \`daily --date ${last.date}\` again to finish it first`, EXIT_ORDER);
  }
}

/** A reviewer child environment: PATH and LANG, plus the key for a real run (never LUNHUI_MODEL: the model is the config's). */
function reviewerEnv(key: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (key !== null) env["DEEPSEEK_API_KEY"] = key;
  return env;
}

interface RunTrace { stored: boolean; agent: { agentConfigHash: string; snapshotHash: string; role: string; proposalId: string | null } | null }

/**
 * The day's live-run traces under <namespace>/llm-runs (proposer and reviewer input files `<date>-….input.json`) and whether
 * each one's recording was stored. A trace without a stored recording is spend the ledger does not know (fail closed).
 */
function runTraces(store: string, namespace: string, date: IsoDate): RunTrace[] {
  const work = runsDir(store, namespace);
  if (!existsSync(work)) return [];
  return readdirSync(work).filter((f) => f.startsWith(`${date}-`) && f.endsWith(".input.json")).map((f): RunTrace => {
    try {
      const x = JSON.parse(readFileSync(join(work, f), "utf8")) as { schema?: unknown; agentConfigHash?: unknown; snapshotHash?: unknown; role?: unknown; proposalId?: unknown };
      if (x.schema === "agent-run/1" && typeof x.agentConfigHash === "string" && typeof x.snapshotHash === "string") {
        const agent = { agentConfigHash: x.agentConfigHash, snapshotHash: x.snapshotHash, role: String(x.role), proposalId: typeof x.proposalId === "string" ? x.proposalId : null };
        return { stored: existsSync(join(agentLlmDir(store, namespace), agentRecordingPath(agent.agentConfigHash, agent.snapshotHash))), agent };
      }
      return { stored: existsSync(join(llmDir(store, namespace), proposerInputHash(x as unknown as ProposerInput))), agent: null };
    } catch {
      return { stored: false, agent: null };
    }
  });
}

/**
 * One live reviewer run for `job` on `snapshot` (no recording exists), BEFORE the agent segment is written. The trace (an
 * `agent-run/1` input file, the snapshot and config files, the run directory) is kept under <namespace>/llm-runs. Exit 0/1
 * with a recording that checks — its input hashes to the snapshot, an AGENT run of that input, the configuration's model,
 * presetHash = reviewerPresetHashOf(agentConfigHash) computed in-process — is copied (input.json, reviews.json, run.json)
 * atomically into <namespace>/llm/agent/<configHash>/<snapshotHash>/, with run.costCny = 0 for an empty batch, else
 * costOf(usage) when worker.json says the usage is complete (else null). Anything else stores nothing: ERROR.
 */
function liveReview(i: { store: string; namespace: string; date: IsoDate; job: Pick<AgentJob, "agentConfigHash" | "role" | "proposalId" | "config">; snapshot: AgentSnapshot;
  hash: string; key: string | null; cfg: EvolutionConfig; tag?: string; into?: string; stampPrefix?: string }):
  { ok: true; costCny: number | null } | { ok: false; skip: AgentSkip } {
  const work = runsDir(i.store, i.namespace);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const stamp = `${i.stampPrefix ?? ""}${i.date}-agent-${i.tag ?? i.job.role.toLowerCase()}-${i.job.agentConfigHash.slice(0, 16)}-${process.pid}-${Date.now()}`;
  const runDir = join(work, stamp), snapPath = join(work, `${stamp}.snapshot.json`), cfgPath = join(work, `${stamp}.config.json`);
  // Written before the spawn and kept: the day's spend marker (a retry sees it).
  writeFileSync(join(work, `${stamp}.input.json`), JSON.stringify({
    schema: "agent-run/1", agentConfigHash: i.job.agentConfigHash, snapshotHash: i.hash, role: i.job.role, proposalId: i.job.proposalId,
  }), { mode: 0o600, flag: "wx" });
  writeFileSync(snapPath, JSON.stringify(i.snapshot), { mode: 0o600, flag: "wx" });
  writeFileSync(cfgPath, JSON.stringify(i.job.config), { mode: 0o600, flag: "wx" });
  const r = spawnSync(process.execPath, [reviewerCli(), "--snapshot", snapPath, "--config", cfgPath, "--run-dir", runDir], {
    env: reviewerEnv(i.key), encoding: "utf8", timeout: 15 * 60_000,
  });
  // The reviewer's stderr is passed through with the key's value masked, so it can never be echoed.
  process.stderr.write(i.key === null ? (r.stderr ?? "") : (r.stderr ?? "").split(i.key).join("[redacted]"));
  if (r.error !== undefined || (r.status !== 0 && r.status !== 1)) return { ok: false, skip: { reason: "ERROR", detail: "WORKER_REFUSED" } };
  let input: unknown, reviews: unknown, run: AgentRecordingRun;
  try {
    const read = (f: string): unknown => JSON.parse(readFileSync(join(runDir, f), "utf8"));
    input = read("input.json");
    reviews = read("reviews.json");
    const worker = read("worker.json") as { usageComplete?: unknown };
    const raw = read("run.json") as AgentRecordingRun;
    if (snapshotHash(input as AgentSnapshot) !== i.hash) throw new Error("its input is not the snapshot");
    if (raw.role !== "AGENT" || raw.inputHash !== i.hash) throw new Error("it is not an AGENT run of the snapshot");
    if (raw.requestedModel !== i.job.config.requestedModel) throw new Error("it requested another model than the configuration's");
    if (raw.presetHash !== reviewerPresetHashOf(i.job.agentConfigHash)) throw new Error("its preset hash is not the reviewer preset's for this configuration");
    const prices = i.cfg.addendum4.llm.prices;
    run = { ...raw, costCny: i.snapshot.items.length === 0 ? 0 : worker.usageComplete === true ? costOf(raw.usage, raw.requestedModel, prices) : null };
    validateEvent({ type: "LlmRunRecorded", payload: { ...run, date: i.date, recording: `${AGENT_LLM_DIR}/${agentRecordingPath(i.job.agentConfigHash, i.hash)}` } });
  } catch (e) {
    process.stderr.write(`reviewer: no usable recording (${(e as Error).message.split("\n")[0]})\n`);
    return { ok: false, skip: { reason: "ERROR", detail: "UNUSABLE_RECORDING" } };
  }
  // `into` (agent-rerun): the recording goes to another tree, never into the original llm/agent one.
  const dest = i.into ?? agentRecordingDir(i.store, i.namespace, i.job, i.hash), tmp = `${dest}.tmp-${process.pid}`;
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    writeFileSync(join(tmp, "input.json"), `${JSON.stringify(input)}\n`, { mode: 0o600 });
    writeFileSync(join(tmp, "reviews.json"), `${JSON.stringify(reviews)}\n`, { mode: 0o600 });
    writeFileSync(join(tmp, "run.json"), `${JSON.stringify(run)}\n`, { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (e) {
    process.stderr.write(`reviewer: the recording could not be stored (${(e as Error).message.split("\n")[0]})\n`);
    return { ok: false, skip: { reason: "ERROR", detail: "UNUSABLE_RECORDING" } };
  }
  return { ok: true, costCny: run.costCny };
}
type AgentRecordingRun = Omit<LlmRunRecorded, "date" | "recording">;

/**
 * The agent phase of `date` (its main segment is on disk, without an ExecutionRef). With `live`, first the live runs, in
 * r1-e5's budget order: the incumbent always (a missing recording runs unless the batch is non-empty and there is no key
 * (NO_CREDENTIAL) or no signed price (BUDGET, LLM_NO_PRICE), or an earlier attempt of the same day left a trace without a
 * recording (ERROR, ALREADY_TRIED)); then each G2 challenger's forward review only while the day's spend (ledger, runs
 * stored so far, any unrecorded trace = unknown) plus its ceiling fits the budget (BUDGET otherwise), and with a key unless
 * its batch is empty. Then stepAgentPhase writes the agent segment.
 */
function runAgentPhase(i: { store: string; namespace: string; date: IsoDate; cfg: EvolutionConfig; records: readonly LedgerRecord[]; live: boolean }): { head: string; events: LedgerEvent[] } {
  const dir = segDir(i.store, i.namespace);
  const ports = agentPorts(i.store, i.namespace, i.date);
  const skips = new Map<string, AgentSkip>();
  if (i.live) {
    const work = agentWork(i.records, i.date, i.cfg, ports.store);
    const key = process.env["DEEPSEEK_API_KEY"] === undefined || process.env["DEEPSEEK_API_KEY"] === "" ? null : process.env["DEEPSEEK_API_KEY"]!;
    const { prices, dailyBudgetCny } = i.cfg.addendum4.llm;
    const traces = runTraces(i.store, i.namespace, i.date);
    let spent = traces.some((t) => !t.stored) ? Number.POSITIVE_INFINITY : spentOn(i.records, i.date);
    const empty = work.snapshot.items.length === 0;
    for (const job of work.jobs) {
      let found;
      try {
        found = ports.agents.lookup(job.agentConfigHash, work.snapshotHash);
      } catch (e) {
        if (!(e instanceof AgentPortError)) throw e;
        continue; // a corrupt recording is the agent phase's ERROR; it is never run over
      }
      if (found !== null) {
        spent += found.run.costCny ?? Number.POSITIVE_INFINITY;
        continue;
      }
      const ceiling = reviewCeiling(work.snapshot, job.config, prices);
      const tried = traces.some((t) => t.agent !== null && !t.stored && t.agent.agentConfigHash === job.agentConfigHash && t.agent.snapshotHash === work.snapshotHash);
      let skip: AgentSkip | null = null;
      if (job.kind === "INCUMBENT") {
        if (tried) skip = { reason: "ERROR", detail: "ALREADY_TRIED" };
        else if (!empty && key === null) skip = { reason: "NO_CREDENTIAL", detail: null };
        else if (ceiling === null) skip = { reason: "BUDGET", detail: "LLM_NO_PRICE" };
      } else if (ceiling === null) {
        skip = { reason: "BUDGET", detail: "LLM_NO_PRICE" };
      } else if (tried || !(spent + ceiling <= dailyBudgetCny + 1e-9)) {
        skip = { reason: "BUDGET", detail: null };
      } else if (!empty && key === null) {
        skip = { reason: "NO_CREDENTIAL", detail: null };
      }
      if (skip === null) {
        const r = liveReview({ store: i.store, namespace: i.namespace, date: i.date, job, snapshot: work.snapshot, hash: work.snapshotHash, key: empty ? null : key, cfg: i.cfg });
        if (r.ok) spent += r.costCny ?? Number.POSITIVE_INFINITY;
        else skip = r.skip;
      }
      if (skip !== null) skips.set(whoKey(job), skip);
    }
  }
  const events = stepAgentPhase(i.records, i.date, i.cfg, { ...ports, skipped: (who) => skips.get(whoKey(who)) ?? null });
  return { head: writeSegment(segmentPath(dir, i.date, "agent"), events, i.records), events };
}

/**
 * `agent-g1 --proposal <id> [--live]` (E5 Task 9): the archive reviews an agent-scope proposal in G1 needs
 * (archiveReplayPlan: every snapshot of the clean sealed weeks before its submission). Without --live it only reports what
 * is ledgered, stored and missing. With --live it records the missing ones, as daily records the agent phase: refused in a
 * store inside a git work tree; capture (the archived snapshot, checked against its hash) → call (liveReview: the reviewer
 * preset hash computed in-process, the key passed only to the child and masked in its stderr, never printed) → record; each
 * run only while the day's spend — the ledger's for the last runner day, plus any trace under llm-runs without a stored
 * recording (unknown: no more runs) — plus its ceiling fits r1-e4's daily budget, with a signed price and a key. The runs
 * are written as a manual segment of the last runner day (AGENT_ARCHIVE_REVIEWS, then an LlmRunRecorded per stored
 * recording, so the spend is on the ledger at once): a worker that fails is an AGENT_ARCHIVE_UNAVAILABLE notice (that day
 * is unavailable in G1, never retried), never a thrown error. A recording stored by a run whose segment was never written
 * is ledgered without a new call. The next daily's G1 reads only ledgered recordings; verify never calls the reviewer.
 */
function agentG1(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, proposal: { type: "string" }, namespace: { type: "string", default: "main" }, live: { type: "boolean", default: false } } });
  const { store, proposal: proposalId, namespace } = values;
  if (!store || !proposalId) return fail("usage: agent-g1 --store <dir> --proposal <id> [--namespace main] [--live]");
  if (values.live && insideGitWorkTree(store)) {
    return fail(`agent-g1 --live refused: the store ${store} is inside a git work tree, and <namespace>/llm-runs keeps model prose; move the store outside any repository`);
  }
  const dir = segDir(store, namespace);
  const runnerDays = segmentFiles(dir).filter((f) => f.kind === "main");
  const last = runnerDays[runnerDays.length - 1];
  if (last === undefined) return fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const cfg = config(store, namespace);
  if (cfg.addendum5 === null) return fail("agent-g1 needs the signed r1-e5 addendum (rulers/r1-e5.json and its signature)");
  const { records } = readSegments(dir);
  refuseIfAgentPending(dir, records);
  const f = foldInFlight(records).find((x) => x.proposal.proposalId === proposalId);
  if (f === undefined) return fail(`no proposal ${proposalId} on the ledger`);
  if (!isAgentProposal(f.proposal)) return fail(`proposal ${proposalId} is not an agent-scope proposal`);
  if (f.phase !== "G1") return fail(`proposal ${proposalId} is in phase ${f.phase}, not G1`);
  const p = f.proposal, L = last.date;
  const acfg = proposedAgentConfig(p, foldVersions(records), foldDefinitions(records, cfg.ruler), cfg.ruler);
  const hash = (p.newDef as { configHash: string }).configHash;
  const s = loadStore(store, { from: daysBefore(L, LOOKBACK_DAYS) });
  const plan = archiveReplayPlan(records, p, acfg, buildSplit(s.tradingDays(), cfg.ruler.split));
  const recordingOf = (snap: string): string => `${AGENT_LLM_DIR}/${agentRecordingPath(hash, snap)}`;
  const ledgered = new Set(records.flatMap((r) => (r.type === "LlmRunRecorded" && r.payload.role === "AGENT" ? [r.payload.recording] : [])));
  for (const r of records) {
    if (r.type === "Notice" && r.payload.code === AGENT_ARCHIVE_UNAVAILABLE) {
      const n = JSON.parse(r.payload.text) as { agentConfigHash: string; snapshotHash: string };
      if (n.agentConfigHash === hash) ledgered.add(recordingOf(n.snapshotHash));
    }
  }
  const stored = (snap: string): boolean => existsSync(agentRecordingDir(store, namespace, { agentConfigHash: hash, role: "CHALLENGER", proposalId }, snap));
  const todo = plan.filter((x) => !ledgered.has(recordingOf(x.snapshotHash)));
  if (!values.live) {
    out({ proposalId, planned: plan.length, ledgered: plan.length - todo.length, stored: todo.filter((x) => stored(x.snapshotHash)).length, missing: todo.filter((x) => !stored(x.snapshotHash)).length });
    return;
  }
  const key = process.env["DEEPSEEK_API_KEY"] === undefined || process.env["DEEPSEEK_API_KEY"] === "" ? null : process.env["DEEPSEEK_API_KEY"]!;
  const { prices, dailyBudgetCny } = cfg.addendum4.llm;
  const traces = runTraces(store, namespace, L);
  let spent = traces.some((t) => !t.stored) ? Number.POSITIVE_INFINITY : spentOn(records, L);
  const agents = agentRecordingsPort(agentLlmDir(store, namespace));
  const events: LedgerEvent[] = [];
  const unavailable = (snap: string, detail: string): void => {
    events.push({ type: "Notice", payload: { date: L, level: "WARN", code: AGENT_ARCHIVE_UNAVAILABLE, text: canonicalJson({ proposalId, agentConfigHash: hash, snapshotHash: snap, detail }) } });
  };
  /** Record: the stored recording's run as an LlmRunRecorded of the last runner day (unusable: unavailable). */
  const record = (snap: string): void => {
    let rec;
    try {
      rec = agents.lookup(hash, snap);
    } catch (e) {
      if (!(e instanceof AgentPortError)) throw e;
      rec = null;
    }
    const event: LedgerEvent | null = rec === null ? null : { type: "LlmRunRecorded", payload: { ...structuredClone(rec.run), date: L, recording: recordingOf(snap) } as LlmRunRecorded };
    try {
      if (event !== null) validateEvent(event);
    } catch (e) {
      if (!(e instanceof LedgerValidationError)) throw e;
      return unavailable(snap, "UNUSABLE_RECORDING");
    }
    if (event === null) return unavailable(snap, "UNUSABLE_RECORDING");
    events.push(event);
    spent += (event.payload as LlmRunRecorded).costCny ?? Number.POSITIVE_INFINITY;
  };
  let stopped: string | null = null;
  for (const x of todo) {
    if (stored(x.snapshotHash)) { record(x.snapshotHash); continue; } // a run whose segment was never written: no new call
    if (stopped !== null) continue;
    // Capture: the archived snapshot, exactly as the agent phase froze it.
    const snapRec = records.find((r) => r.type === "AgentSnapshotArchived" && r.payload.snapshotHash === x.snapshotHash);
    if (snapRec?.type !== "AgentSnapshotArchived") return fail(`snapshot ${x.snapshotHash} is not on the ledger`);
    const file = join(baseDir(store, namespace), snapRec.payload.path);
    const text = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (text === null || sha256Hex(text) !== x.snapshotHash) return fail(`archived snapshot ${file} is missing or differs from its content hash`);
    const snapshot = JSON.parse(text) as AgentSnapshot;
    const ceiling = reviewCeiling(snapshot, acfg, prices);
    const tried = traces.some((t) => t.agent !== null && !t.stored && t.agent.agentConfigHash === hash && t.agent.snapshotHash === x.snapshotHash);
    if (tried) { unavailable(x.snapshotHash, "ALREADY_TRIED"); continue; }
    if (ceiling === null) { stopped = LLM_NO_PRICE; continue; }
    if (key === null) { stopped = "NO_CREDENTIAL"; continue; }
    if (!(spent + ceiling <= dailyBudgetCny + 1e-9)) { stopped = LLM_BUDGET; continue; }
    // Call, then record.
    const r = liveReview({ store, namespace, date: L, job: { agentConfigHash: hash, role: "CHALLENGER", proposalId, config: acfg }, snapshot, hash: x.snapshotHash, key, cfg, tag: "archive" });
    if (r.ok) record(x.snapshotHash);
    else {
      unavailable(x.snapshotHash, r.skip.detail ?? r.skip.reason);
      spent = Number.POSITIVE_INFINITY; // its spend is unknown: no more runs today
    }
  }
  let segment: string | null = null;
  if (events.length > 0) {
    const n = segmentFiles(dir).filter((x) => x.date === L && x.manual !== null).length + 1;
    segment = manualSegmentPath(dir, L, n);
    writeSegment(segment, [{ type: "Notice", payload: { date: L, level: "INFO", code: AGENT_ARCHIVE_REVIEWS, text: canonicalJson({ proposalId }) } }, ...events], records);
  }
  const recorded = events.filter((e) => e.type === "LlmRunRecorded").length, failed = events.length - recorded;
  out({ proposalId, planned: plan.length, recorded, unavailable: failed, missing: todo.length - events.length, stopped, segment });
}

// ---- agent rerun (E5 Task 10) ----

/** A rerun's recordings of `date`, kept apart from the originals under llm/agent/: <namespace>/llm/agent-rerun/<date>/agent/<hash>/<snapshot>/. */
const RERUN_DIR = "agent-rerun";
const rerunDir = (store: string, namespace: string, date: IsoDate): string => join(agentLlmDir(store, namespace), RERUN_DIR, date);

/**
 * `agent-rerun --store <dir> --config <hash> --from <D> --to <D> [--namespace main] [--live]` (E5 Task 10, design §14): the
 * archived snapshots whose signal day is in [from, to] and that `config` reviewed, called again. A rerun is a new
 * experiment: it appends nothing to the evolution ledger, so it touches no gate, no day score and nothing verify reads, and
 * its recordings go to <namespace>/llm/agent-rerun/<date>/, never into llm/agent/. Without --live it only reports the
 * reruns already stored. With --live (refused inside a git work tree) each missing run goes capture (the archived
 * snapshot, checked against its hash) → call (liveReview: the reviewer preset hash computed in-process, the key only in
 * the child's environment and masked in its stderr, never printed) → record, under the live-safety rules of daily: a signed
 * price and a key unless the batch is empty, no earlier unrecorded attempt, and canSpend on the snapshot's day with the
 * day's ledgered spend, the reruns stored for that day and any unrecorded rerun trace (unknown spend) counted. A worker
 * that fails is a failure line in <date>/failures.jsonl and in the output, never a thrown error.
 */
function agentRerun(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: {
    store: { type: "string" }, config: { type: "string" }, from: { type: "string" }, to: { type: "string" }, namespace: { type: "string", default: "main" }, live: { type: "boolean", default: false },
  } });
  const { store, config: hash, namespace } = values;
  const usage = "usage: agent-rerun --store <dir> --config <hash> --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--namespace main] [--live]";
  if (!store || !hash || !isDate(values.from) || !isDate(values.to) || values.from > values.to) return fail(usage);
  const from = values.from, to = values.to;
  if (!/^[0-9a-f]{64}$/.test(hash)) return fail(`--config ${hash} is not a configuration hash\n${usage}`);
  if (values.live && insideGitWorkTree(store)) {
    return fail(`agent-rerun --live refused: the store ${store} is inside a git work tree, and <namespace>/llm-runs keeps model prose; move the store outside any repository`);
  }
  const dir = segDir(store, namespace);
  if (segmentFiles(dir).length === 0) return fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const { records } = readSegments(dir);
  const def = records.find((r) => r.type === "DefinitionStored" && r.payload.defHash === hash && r.payload.kind === "agent");
  if (def?.type !== "DefinitionStored") return fail(`no agent configuration ${hash} on the ledger`);
  const acfg = def.payload.body as AgentConfig;
  // The plan: archived snapshots of [from, to] this configuration reviewed, with the reviews it gave (the originals).
  const originals = new Map<string, AgentReviewed[]>();
  for (const r of records) if (r.type === "AgentReviewed" && r.payload.agentConfigHash === hash) originals.set(r.payload.snapshotHash, [...(originals.get(r.payload.snapshotHash) ?? []), r.payload]);
  const plan = records.flatMap((r) => (r.type === "AgentSnapshotArchived" && r.payload.date >= from && r.payload.date <= to && originals.has(r.payload.snapshotHash) ? [r.payload] : []))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const readSnapshot = (x: { snapshotHash: string; path: string }): AgentSnapshot | null => {
    const file = join(baseDir(store, namespace), x.path);
    const text = existsSync(file) ? readFileSync(file, "utf8") : null;
    return text === null || sha256Hex(text) !== x.snapshotHash ? null : (JSON.parse(text) as AgentSnapshot);
  };
  const failures: { date: IsoDate; snapshotHash: string; detail: string }[] = [];
  const failed = (x: { date: IsoDate; snapshotHash: string }, detail: string): void => {
    failures.push({ date: x.date, snapshotHash: x.snapshotHash, detail });
    mkdirSync(rerunDir(store, namespace, x.date), { recursive: true });
    appendFileSync(join(rerunDir(store, namespace, x.date), "failures.jsonl"), `${JSON.stringify({ agentConfigHash: hash, snapshotHash: x.snapshotHash, detail })}\n`);
  };
  const port = (date: IsoDate) => agentRecordingsPort(rerunDir(store, namespace, date));
  const lookup = (x: { date: IsoDate; snapshotHash: string }) => {
    try {
      return port(x.date).lookup(hash, x.snapshotHash);
    } catch (e) {
      if (!(e instanceof AgentPortError)) throw e;
      return "UNUSABLE" as const;
    }
  };
  let stopped: string | null = null;
  if (values.live) {
    const cfg = config(store, namespace);
    const key = process.env["DEEPSEEK_API_KEY"] === undefined || process.env["DEEPSEEK_API_KEY"] === "" ? null : process.env["DEEPSEEK_API_KEY"]!;
    const { prices, dailyBudgetCny } = cfg.addendum4.llm;
    const work = runsDir(store, namespace);
    /** Rerun traces of `date` without a stored recording: spend the ledger does not know (fail closed). */
    const unrecorded = (date: IsoDate): boolean => existsSync(work) && readdirSync(work).some((f) => {
      if (!f.startsWith(`${RERUN_PREFIX}${date}-`) || !f.endsWith(".input.json")) return false;
      const snap = snapshotOfTrace(work, f, hash);
      return snap !== null && !existsSync(join(rerunDir(store, namespace, date), "agent", hash, snap));
    });
    for (const x of plan) {
      const found = lookup(x);
      if (found !== null) continue; // stored (or corrupt: never run over it)
      const snapshot = readSnapshot(x);
      if (snapshot === null) { failed(x, "SNAPSHOT_MISSING"); continue; }
      const ceiling = reviewCeiling(snapshot, acfg, prices);
      if (unrecorded(x.date)) { failed(x, "ALREADY_TRIED"); continue; }
      if (ceiling === null) { stopped = LLM_NO_PRICE; break; }
      if (snapshot.items.length > 0 && key === null) { stopped = "NO_CREDENTIAL"; break; }
      // The day's spend: the ledger's, plus the reruns of that day already stored.
      const rerunSpent = storedRerunCost(rerunDir(store, namespace, x.date), hash);
      if (!canSpend(records, x.date, ceiling + rerunSpent, dailyBudgetCny)) { failed(x, LLM_BUDGET); continue; }
      const r = liveReview({
        store, namespace, date: x.date, job: { agentConfigHash: hash, role: "CHALLENGER", proposalId: null, config: acfg }, snapshot, hash: x.snapshotHash,
        key: snapshot.items.length === 0 ? null : key, cfg, tag: "rerun", stampPrefix: RERUN_PREFIX, into: join(rerunDir(store, namespace, x.date), agentRecordingPath(hash, x.snapshotHash)),
      });
      if (!r.ok) failed(x, r.skip.detail ?? r.skip.reason);
    }
  }
  // The report: every stored, usable rerun against the reviews of the original run.
  const orig: AgentReviewed[] = [], again: { signalId: string; action: AgentAction }[] = [];
  let stored = 0, unusable = 0;
  for (const x of plan) {
    const rec = lookup(x), snapshot = readSnapshot(x);
    if (rec === null) continue;
    if (rec === "UNUSABLE" || snapshot === null || !validateReviews(rec, snapshot).ok) { unusable += 1; continue; }
    stored += 1;
    orig.push(...originals.get(x.snapshotHash)!);
    again.push(...rec.reviews.map((v) => ({ signalId: v.signalId, action: v.action })));
  }
  out({ agentConfigHash: hash, from, to, planned: plan.length, stored, missing: plan.length - stored - unusable, unusable, stopped, failures, drift: orig.length === 0 ? null : driftReport(orig, again) });
}

/** The rerun traces' prefix in <namespace>/llm-runs: runTraces (the daily's spend markers) never matches it. */
const RERUN_PREFIX = "rerun-";

/** The snapshot hash of `hash`'s rerun trace (`<stamp>.input.json`); null for another configuration's trace. Unreadable: "" (no recording can match it). */
function snapshotOfTrace(work: string, file: string, hash: string): string | null {
  try {
    const x = JSON.parse(readFileSync(join(work, file), "utf8")) as { snapshotHash?: unknown; agentConfigHash?: unknown };
    return x.agentConfigHash !== hash ? null : typeof x.snapshotHash === "string" ? x.snapshotHash : "";
  } catch {
    return "";
  }
}

/** Sum of the stored reruns' costs under `<dir>/agent/<hash>/*` (a run of unknown cost: Infinity, so nothing more runs that day). */
function storedRerunCost(dir: string, hash: string): number {
  const d = join(dir, "agent", hash);
  if (!existsSync(d)) return 0;
  let sum = 0;
  for (const snap of readdirSync(d)) {
    try {
      const c = (JSON.parse(readFileSync(join(d, snap, "run.json"), "utf8")) as { costCny: number | null }).costCny;
      sum += c === null ? Number.POSITIVE_INFINITY : c;
    } catch {
      sum += Number.POSITIVE_INFINITY;
    }
  }
  return sum;
}

function agentSummary(events: readonly LedgerEvent[]): { reviewed: number; unavailable: { role: string; proposalId: string | null; reason: string }[] } {
  return {
    reviewed: events.filter((e) => e.type === "AgentReviewed").length,
    unavailable: events.flatMap((e) => (e.type === "AgentUnavailable" ? [{ role: e.payload.role, proposalId: e.payload.proposalId, reason: e.payload.reason }] : [])),
  };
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
  // Fix N3: the genesis pins a development ledger of the r1 in force. One of another caliber is replayed under it (over
  // the store to its settlement horizon, visible days only), never accepted as is.
  const given = values["dev-ledger"] === undefined ? [] : readLedger(values["dev-ledger"]);
  const otherCaliber = given.some((r) => r.type === "OutcomeSettled" && r.payload.rulerHash !== cfg.rulerHash);
  const dev = otherCaliber ? replayDevInto(store, namespace, given, cfg, registry, lock) : given;
  if (otherCaliber) process.stderr.write(`the development ledger was replayed under the r1 in force; pinned ${devLedgerHead(dev)}\n`);
  else if (values["dev-ledger"] !== undefined) archiveDevLedger(store, namespace, values["dev-ledger"]);
  const devHead = devLedgerHead(dev);
  const events = genesisEvents({
    registry, lock, config: cfg, effectiveDate: date, stateRuleVersion: stateRulesVersion(STATE_RULES_V1),
    datasetHash: pinStore(s, date).datasetHash, devLedgerHead: devHead,
  });
  const head = writeSegment(segmentPath(dir, date), events, []);
  archiveRulerChain(baseDir(store, namespace), cfg, rulersDir());
  out({ date, head, segment: segmentPath(dir, date), devLedgerHead: devHead });
}

function daily(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      store: { type: "string" }, date: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" },
      "live-proposer": { type: "boolean", default: false }, "live-agent": { type: "boolean", default: false }, model: { type: "string" },
    },
  });
  const { store, date, namespace } = values;
  if (!store || !isDate(date) || values.model === "") {
    return fail("usage: daily --store <dir> --date <YYYY-MM-DD> [--dev-ledger <path>] [--namespace main] [--live-proposer] [--live-agent] [--model deepseek-flash]");
  }
  const liveAgent = values["live-agent"];
  if ((values["live-proposer"] || liveAgent) && insideGitWorkTree(store)) {
    return fail(`--live-${values["live-proposer"] ? "proposer" : "agent"} refused: the store ${store} is inside a git work tree, and <namespace>/llm-runs keeps model prose; move the store outside any repository`);
  }
  const dir = segDir(store, namespace);
  const read = readSegments(dir);
  let records = read.records;
  const { segments } = read;
  if (segments.length === 0) fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const own = segments.find((s) => s.path === segmentPath(dir, date));
  if (own !== undefined) {
    // Same date again: done, unless a crash left its agent phase unwritten (the main segment is the last segment).
    if (agentPending(dir, records, date) && segments[segments.length - 1]!.path === own.path) {
      const cfg = config(store, namespace);
      if (cfg.addendum5 === null) return fail(`the agent phase of ${date} needs the signed r1-e5 addendum`);
      const agent = runAgentPhase({ store, namespace, date, cfg, records, live: liveAgent });
      out({ date, head: agent.head, resumed: "agent", agent: agentSummary(agent.events) });
      return;
    }
    const agentSeg = segments.find((x) => x.path === segmentPath(dir, date, "agent"));
    out(`already processed ${(agentSeg ?? own).head}`);
    return;
  }
  const cfg = config(store, namespace);
  // §8.7: the signed rulers must be the chain the ledger has in force (or a pending RulerRevised's); archived for verify.
  try {
    checkRulerInForce(records, date, cfg);
  } catch (e) {
    if (e instanceof RulerDriftError) return fail(`ruler drift: ${e.message}. Run \`revise-ruler --by <name>\` after signing, or restore the signed rulers in force`);
    if (e instanceof RulerRevisionError) return fail(e.message, EXIT_ORDER);
    throw e;
  }
  // Fix M2: a corrupt archive of the signed chain in force is rebuilt from the signed files; the bad file is kept.
  const repaired = archiveRulerChain(baseDir(store, namespace), cfg, rulersDir(), { repair: true }).repaired;
  if (repaired !== null) process.stderr.write(`ruler archive rebuilt from the signed rulers; the corrupt file is kept as ${join(baseDir(store, namespace), repaired)}\n`);
  const s = loadStore(store, { from: daysBefore(date, LOOKBACK_DAYS) });
  if (s.lastDate !== date) fail(`--date ${date} must be the store's last day ${s.lastDate}`);
  const prev = s.prevTradingDay(date);
  const lastDate = segments[segments.length - 1]!.date;
  if (prev === null || lastDate !== prev) {
    fail(`the segment of the previous trading day ${String(prev)} is missing (last segment ${lastDate}); run the days in order`, EXIT_ORDER);
  }
  if (prev !== null && agentPending(dir, records, prev)) fail(`the agent phase of ${prev} has not been written; run \`daily --date ${prev}\` again first`, EXIT_ORDER);
  // A day whose agent phase is needed (agent layer on today, or an agent-scope proposal in G1/G2) needs the signed r1-e5;
  // refused here, before any live run or segment (checked again on the day's own events below).
  if (cfg.addendum5 === null && agentPhaseNeeded(records, date)) return fail(`${date} needs an agent phase, which needs the signed r1-e5 addendum (rulers/r1-e5.json and its signature)`);
  const { lock } = batchAndLock(batchOf(records), cfg.ruler);
  const devLedger = devLedgerFor(store, namespace, values["dev-ledger"], records);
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
  const base = runnerPorts({ storeDir: store, date, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(records) });
  // Capture → live call → record, all before the segment: a trigger day written without a recording has used its
  // triggers for good. The capture is stepDay itself with a port that remembers the input it is asked for (its events are
  // discarded; G1 evidence it computes is archived and returned again below).
  let refused: { inputHash: string; code: string } | null = null;
  if (values["live-proposer"]) {
    const recordings = recordingsPort(llmDir(store, namespace));
    let asked: { inputHash: string; input: ProposerInput } | null = null;
    const capture: ProposerPort = { lookup: (inputHash, input) => { asked = { inputHash, input }; return recordings.lookup(inputHash, input); } };
    const captured = stepDay(records, date, cfg, { ...base, proposer: { ...proposerSetup(store, namespace, pin), port: capture } });
    const a = asked as { inputHash: string; input: ProposerInput } | null;
    // A corrupt recording is never run over (final review I4): stepDay records PROPOSER_RECORDING_CORRUPT for it.
    const missing = (x: { inputHash: string; input: ProposerInput }): boolean => {
      try {
        return recordings.lookup(x.inputHash, x.input) === null;
      } catch (e) {
        if (e instanceof ProposerError) return false;
        throw e;
      }
    };
    if (a !== null && missing(a)) {
      // E5 decision 4: the proposer runs before the agent phase but ranks after it in r1-e5's budget order, so it leaves
      // room for the live agent work ahead of it (the day as captured: its batch and agents).
      let reserved = 0;
      const afterMain = [...records, ...encodeSegment(captured, records.at(-1)!.hash, records.at(-1)!.seq + 1).records];
      if (liveAgent && cfg.addendum5 !== null && agentPhaseNeeded(afterMain, date)) {
        const agents = agentRecordingsPort(agentLlmDir(store, namespace));
        const work = agentWork(afterMain, date, cfg, dayStore(store, date));
        reserved = reservedAhead(work, "PROPOSER", cfg.addendum5, cfg.addendum4.llm.prices, (who) => {
          try {
            return agents.lookup(who.agentConfigHash, work.snapshotHash) !== null;
          } catch (e) {
            if (!(e instanceof AgentPortError)) throw e;
            return true; // a corrupt recording is never run over: nothing to reserve
          }
        });
      }
      const code = liveRun({ store, namespace, date, inputHash: a.inputHash, input: a.input, pin, cfg, records, reserved });
      if (code !== null) refused = { inputHash: a.inputHash, code };
    }
  }
  const ports: Ports = { ...base, proposer: proposerSetup(store, namespace, pin, (h) => (refused !== null && refused.inputHash === h ? refused.code : null)) };
  const events = stepDay(records, date, cfg, ports);
  const needsAgent = !events.some((e) => e.type === "ExecutionRef");
  // Second check, on the day's own events. Unlike the check on the prior records above it can follow a live proposer run,
  // but only when today's own main segment moves an agent-scope proposal into G1/G2 (E5 Task 9: a G0 PASS today); the
  // agent layer itself can only come on through a promotion written on an earlier day (seen by the first check). Nothing
  // is written then; the proposer's recording is stored, so a rerun after signing r1-e5 makes no second call.
  if (needsAgent && cfg.addendum5 === null) return fail(`${date} needs an agent phase, which needs the signed r1-e5 addendum (rulers/r1-e5.json and its signature)`);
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

  // The agent phase, after the main segment is committed (and after its weekly report).
  const agent = needsAgent ? runAgentPhase({ store, namespace, date, cfg, records: readSegments(dir).records, live: liveAgent }) : null;

  const all = readSegments(dir).records;
  const frozen = events.findLast((e) => e.type === "AllocationFrozen");
  out({
    date, head, versionOrdinal: foldVersions(all).current().ordinal, ...(agent === null ? {} : { agentHead: agent.head, agent: agentSummary(agent.events) }),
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
  refuseIfAgentPending(dir, records);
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
  // G1 days read the archived evidence under g1/ (checked against the recorded heads); sealed data is never replayed.
  // LLM proposer runs are re-read from their recordings under the pin in force on each day (from the ledger); the worker
  // never runs here and no file outside the ledger and the recordings is read.
  // §8.7: each segment is recomputed under the chain it binds (history revised from is read from <namespace>/rulers/).
  // §8.7 fix I1: each day reads the development ledger the ledger pins for it (genesis, or a revision's DEV replay).
  const r = verifyEvolution(dir, cfg, (D, before, dayCfg) => {
    const pin = foldPin(before, D);
    const devLedger = devLedgerFor(store, namespace, values["dev-ledger"], before);
    return runnerPorts({
      storeDir: store, date: D, config: dayCfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(genesis),
      ...(pin === null ? {} : { proposer: proposerSetup(store, namespace, pin) }),
    });
  }, (D) => agentPorts(store, namespace, D), (chain) => archivedChainConfig(store, namespace, cfg, chain));
  if (r.reason === "DATA_DRIFT") fail(`data drift ${r.firstMismatch}: the store's data as of that day changed since the segment was written`, EXIT_DRIFT);
  if (r.reason === "ADDENDUM_DRIFT") fail(`addendum drift ${r.firstMismatch}: the segment was written under another r1-e3, r1-e4 or r1-e5 than the signed ones now in rulers/, and no RulerRevised covers it`, EXIT_MISMATCH);
  if (r.reason === "RULER_DRIFT") fail(`ruler drift ${r.firstMismatch}: the segment was written under another r1 than the signed one now in rulers/, and no RulerRevised covers it (run \`revise-ruler\` for a signed change)`, EXIT_MISMATCH);
  if (r.reason === "RULER_ARCHIVE") fail(`ruler archive ${r.firstMismatch}: a revised ruler chain is missing or altered under ${join(baseDir(store, namespace), "rulers")}`, EXIT_MISMATCH);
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
  // Final review I3: an agent-scope proposal needs the signed r1-e5 (G0 would veto it AGENT_ADDENDUM_UNSIGNED anyway).
  if (cfg.addendum5 === null && (draft as { scope?: unknown }).scope === "agent") return fail(`${file}: an agent-scope proposal needs the signed r1-e5 addendum (rulers/r1-e5.json and its signature)`);
  const { records } = readSegments(dir);
  refuseIfAgentPending(dir, records);
  let p;
  try {
    // A human proposal is NO_REPLAY whatever the lane context; it is passed as stepDay passes it (E5 Task 7 carry).
    const agent = cfg.addendum5 === null ? {} : { agent: { records, split: buildSplit(s.tradingDays(), cfg.ruler.split), addendum5: cfg.addendum5 } };
    p = buildProposal(draft as Parameters<typeof buildProposal>[0], {
      source: "HUMAN", submittedOn: next, version: foldVersions(records).current(), defs: foldDefinitions(records, cfg.ruler), ruler: cfg.ruler, stats: cfg.ruler.stats, ...agent,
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
  refuseIfAgentPending(dir, records);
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
    const live = config(store, namespace);
    // §8.7: the report of a week before a ruler revision is regenerated under the chain its segment ran.
    const segChain = chainOfSegment(date.payload);
    const cfg = segChain === null ? live : archivedChainConfig(store, namespace, live, segChain) ?? fail(`the ruler chain of ${date.payload.date} is not archived`);
    const { lock } = batchAndLock(batchOf(records), cfg.ruler);
    const devLedger = devLedgerFor(store, namespace, values["dev-ledger"], records.slice(0, records.indexOf(date)));
    const ports = runnerPorts({ storeDir: store, date: date.payload.date, config: cfg, lock, devLedger, workDir: baseDir(store, namespace), genesisDate: genesisDateOf(records) });
    text = weeklyReportText(records.slice(0, idx), date.payload.date, cfg, ports);
    if (sha256Hex(text) !== rec.payload.sha256) fail(`weekly report ${week} regenerated differently from the ledger's sha256 ${rec.payload.sha256}`, EXIT_MISMATCH);
    writeReportFile(baseDir(store, namespace), rec.payload.path, text);
  }
  process.stdout.write(text);
  const sens = join(baseDir(store, namespace), sensitivityPath(week));
  if (existsSync(sens)) process.stdout.write(`\n诊断，不入账（不在账本哈希内）\n${readFileSync(sens, "utf8")}`);
}

/**
 * Design §8.7: records the user's signed change of the ruler chain. The rulers directory must hold the new r1 and its
 * addenda chain, each signed (the usual loaders refuse anything unsigned; this command never writes a signature).
 * Refused when the chain equals the one in force and nothing is pending (signing r1-e5 the first time is not a revision),
 * when the chain in force is not archived, when the split (hidden-data designation) changes, or when a stored playbook
 * definition no longer compiles under the new r1, or when the allocation config in force has a shareCap above the new
 * chain's playbookWeightCap ÷ grossExposureCap (spec revision 2026-11-28; lower it by an allocation_config_patch first),
 * or when an in-flight allocation_config proposal could still bring such a config into force (G1/G2 by promotion,
 * OBSERVATION by rollback; review I1: wait for it to finish, or withdraw it). A pending revision (written, not yet in effect) is superseded by a new
 * one, the last one wins; signing the chain in force again withdraws it (fix I3); an identical one is a no-op. When r1
 * changes, the pinned development ledger is replayed under the new r1 (fix I1) into <ns>/dev-ledgers/<head>.jsonl.
 * Writes the new chain's archive and a manual segment of the last runner day with one RulerRevised, effective the next
 * trading day.
 */
function reviseRuler(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { store: { type: "string" }, by: { type: "string" }, "dev-ledger": { type: "string" }, namespace: { type: "string", default: "main" } } });
  const { store, by, namespace } = values;
  if (!store || !by || by.trim() === "") return fail("usage: revise-ruler --store <dir> --by <name> [--dev-ledger <path>] [--namespace main]");
  const dir = segDir(store, namespace);
  const files = segmentFiles(dir);
  const runnerDays = files.filter((f) => f.kind === "main");
  const last = runnerDays[runnerDays.length - 1];
  if (last === undefined) return fail(`no evolution ledger in ${dir}; run init first`, EXIT_ORDER);
  const cfg = config(store, namespace); // refuses an unsigned r1 or addendum
  const { records } = readSegments(dir);
  refuseIfAgentPending(dir, records);
  const to = chainOf(cfg);
  const { chain: from, pending } = rulerInForce(records);
  if (pending !== null && chainKey(pending.to) === chainKey(to)) {
    out({ alreadyRevised: true, effectiveFrom: pending.effectiveFrom, signatureRef: pending.signatureRef });
    return;
  }
  if (from === null) return fail("the ledger binds no full ruler chain (a ledger written before the r1-e4 binding); start a new namespace");
  const withdraw = chainAdmits(from, to);
  if (withdraw && pending === null) {
    // Signing r1-e5 where none is in force (fix N2) is not a revision: the next daily binds it.
    if (from.addendum5Hash === null && to.addendum5Hash !== null) {
      out({ revisionNeeded: false, reason: "R1_E5_FIRST_SIGNING", addendum5Hash: to.addendum5Hash });
      return;
    }
    return fail(`nothing to revise: the signed rulers are the chain in force (${chainKey(from)})`);
  }
  const fromCfg = (() => {
    try {
      return archivedChainConfig(store, namespace, cfg, from);
    } catch (e) {
      if (e instanceof RulerArchiveError) return fail(`${e.message}; the archive of a chain no longer signed cannot be rebuilt: restore it from a backup, or start a new namespace`, EXIT_MISMATCH);
      throw e;
    }
  })();
  if (fromCfg === null) return fail(`the chain in force ${chainKey(from)} is not archived under ${join(baseDir(store, namespace), "rulers")}; it is archived by init and daily`);
  if (fromCfg.ruler.splitHash !== cfg.ruler.splitHash || canonicalJson(fromCfg.ruler.split) !== canonicalJson(cfg.ruler.split)) {
    return fail("the new r1 changes the data split: that re-designates hidden data, which a revision cannot recompute; start a new namespace");
  }
  let defs: DefinitionLibrary;
  try {
    defs = foldDefinitions(records, cfg.ruler);
  } catch (e) {
    return fail(`a stored definition does not compile under the new r1: ${(e as Error).message}`);
  }
  // Spec revision 2026-11-28: the allocation config in force must satisfy the new chain's shareCap bound (nothing written yet).
  const shareCapProblem = shareCapInForceProblem(records, defs, cfg);
  if (shareCapProblem !== null) return fail(shareCapProblem);
  // Review I1: nor may an in-flight allocation_config proposal bring one above the bound back by promotion or rollback.
  const inFlightProblems = shareCapInFlightProblems(records, defs, cfg);
  if (inFlightProblems.length > 0) return fail(inFlightProblems.join("\n"));
  const s = loadStore(store, { from: daysBefore(last.date, LOOKBACK_DAYS) });
  const effectiveFrom = s.nextTradingDay(last.date);
  if (effectiveFrom === null) return fail(`the calendar has no trading day after ${last.date}; extend d1/calendar.csv`);
  // The development ledger: the one in force at the last segment, replayed under the new r1 when r1 changes.
  const upToLast = records.slice(0, records.findLastIndex((r) => r.type === "SegmentStarted") + 1);
  const oldDev = devLedgerFor(store, namespace, values["dev-ledger"], upToLast);
  let devHead = devLedgerHead(oldDev);
  if (to.rulerHash !== from.rulerHash && oldDev.length > 0) {
    const { registry, lock } = batchAndLock(batchOf(records), cfg.ruler);
    devHead = devLedgerHead(replayDevInto(store, namespace, oldDev, cfg, registry, lock));
  }
  const signatureRef = archiveRulerChain(baseDir(store, namespace), cfg, rulersDir(), { repair: true }).rel;
  const revised: RulerRevised = { date: last.date, from, to, signatureRef, effectiveFrom, by, devLedgerHead: devHead };
  const n = files.filter((f) => f.date === last.date && f.manual !== null).length + 1;
  const path = manualSegmentPath(dir, last.date, n);
  out({
    segment: path, head: writeSegment(path, [{ type: "RulerRevised", payload: revised }], records), ...revised,
    ...(pending === null ? {} : { supersedes: pending.to.rulerHash, withdrawn: withdraw }),
  });
}

const COMMANDS: Record<string, (argv: string[]) => void> = {
  init, daily, status, verify, report, propose, repin, "revise-ruler": reviseRuler, "agent-g1": agentG1, "agent-rerun": agentRerun, freeze: (a) => setFreeze(a, true), unfreeze: (a) => setFreeze(a, false),
};

const [command, ...rest] = process.argv.slice(2);
try {
  const run = command === undefined ? undefined : COMMANDS[command];
  if (run === undefined) fail("usage: cli.ts init|daily|status|freeze|unfreeze|verify|report|propose|repin|revise-ruler|agent-g1|agent-rerun ...");
  else run(rest);
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(e instanceof CliExit ? e.code : 1);
}

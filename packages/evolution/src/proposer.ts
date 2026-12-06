// The engine side of the LLM proposer (E4 Task 11, decisions 9 and 10). The engine builds a deterministic ProposerInput
// from what the proposer may see — the visible view (views.ts), PROPOSER archive hits (archive.ts), the catalog and the
// passage ids — and looks a run up by the input's hash. Runs themselves happen outside stepDay (the CLI, Task 13, records
// them under <namespace>/llm/<inputHash>/); stepDay and verify only read recordings, so both stay pure and replayable.
// Nothing here reads the weekly report or fullNiche, and this file does not import archive.ts (whose all-roles functions
// must stay unreachable from the proposer's files): the caller passes the PROPOSER archive search in.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { VISIBLE_ROLES } from "#data/split.ts";
import type { Split } from "#data/split.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { LedgerRecord, LlmRunRecorded, MarketState, Proposal, ProposalDraft, VersionRegistered } from "#ledger/types.ts";
import { CATALOG } from "#evolution/catalog.ts";
import type { Catalog } from "#evolution/catalog.ts";
import type { E4Addendum } from "#evolution/config.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { buildProposal } from "#evolution/proposals.ts";
import type { AgentLaneContext } from "#evolution/proposals.ts";
import { VersionError } from "#evolution/versions.ts";
import { buildVisibleView, datesIn } from "#evolution/views.ts";
import type { ArchiveHit, VisibleView } from "#evolution/views.ts";

export type ProposerTrigger = "WEEKLY" | "LOSS_CLUSTER" | "DRIFT_ALARM" | "NICHE_GAP";
export interface ProposerInput {
  schema: "proposer-input/1"; triggers: ProposerTrigger[]; view: VisibleView; catalog: Catalog;
  archive: ArchiveHit[]; passageIds: string[]; draftSchema: unknown; maxProposals: number; presetHash: string; requestedModel: string;
}
export interface Recording { input: ProposerInput; drafts: unknown; run: Omit<LlmRunRecorded, "date" | "recording"> }
/**
 * Finds the recorded run of an input by its hash, or null. `input` is passed along for ports that want it (e.g. a dry run
 * that collects the inputs it would have to record); a lookup must not depend on it.
 */
export interface ProposerPort { lookup(inputHash: string, input: ProposerInput): Recording | null }
/**
 * What stepDay needs to run the proposer step: the recordings and the two input fields that name the worker. `refusal`
 * (E4 Task 13) names why the runner made no run for an input it has no recording of (one of PROPOSER_REFUSALS: no key,
 * no price, over budget, the worker refused), or null; verify reads it back from the segment it recomputes.
 */
export interface ProposerSetup { port: ProposerPort; presetHash: string; requestedModel: string; refusal?: (inputHash: string) => string | null }
export interface BuildContext {
  submittedOn: IsoDate; version: VersionRegistered; defs: DefinitionLibrary; ruler: RulerV1; stats: StatsConfig;
  /** Every date a draft names must have a visible role (Task 9 carry): see ingestDrafts. */
  split: Pick<Split, "roleOf">;
  /**
   * The lane context of agent-scope drafts (E5 decision 5; E5 Task 7 carry): the ledger, the split and the signed r1-e5.
   * Without it an agent-scope draft is NO_REPLAY; stepDay passes it whenever r1-e5 is signed, and G0 judges the same way.
   */
  agent?: AgentLaneContext;
}

export class ProposerError extends Error {}

/** Notice codes of the proposer step. */
export const PROPOSER_TRIGGERED = "PROPOSER_TRIGGERED", PROPOSER_NO_RECORDING = "PROPOSER_NO_RECORDING",
  PROPOSER_DRAFT_REJECTED = "PROPOSER_DRAFT_REJECTED";
/**
 * Why `daily --live-proposer` made no run (E4 Task 13), written after PROPOSER_NO_RECORDING with the input hash as text:
 * no DEEPSEEK_API_KEY; the signed price table has no price for the model; the day's spend plus the run's upper-bound cost
 * exceeds the daily budget; the worker refused the input before launching (exit 2).
 */
export const PROPOSER_NO_CREDENTIAL = "PROPOSER_NO_CREDENTIAL", LLM_NO_PRICE = "LLM_NO_PRICE", LLM_BUDGET = "LLM_BUDGET",
  PROPOSER_WORKER_REFUSED = "PROPOSER_WORKER_REFUSED", PROPOSER_PRESET_CHANGED = "PROPOSER_PRESET_CHANGED";
/**
 * PROPOSER_PRESET_CHANGED: the preset files hash to something other than the pin in force (re-pin with `repin`).
 * PROPOSER_WORKER_REFUSED also covers a worker that crashed, timed out or left no readable recording.
 */
/**
 * PROPOSER_RECORDING_CORRUPT (final review I4): a recording exists for the input but cannot be read or does not check
 * (checkRecording, or its LlmRunRecorded fails the contract). The day records no run and goes on; verify reads the notice
 * back like any refusal, and a recording a day did record that is corrupt later is verify's LLM_RECORDING.
 */
export const PROPOSER_RECORDING_CORRUPT = "PROPOSER_RECORDING_CORRUPT";
export const PROPOSER_REFUSALS: ReadonlySet<string> = new Set([
  PROPOSER_NO_CREDENTIAL, LLM_NO_PRICE, LLM_BUDGET, PROPOSER_WORKER_REFUSED, PROPOSER_PRESET_CHANGED, PROPOSER_RECORDING_CORRUPT,
]);

// ---- the pin (E4 Task 13, fix round 1) ----

/**
 * The notice that pins the proposer's preset hash and model from `effectiveFrom` on. It is written in a manual segment
 * (by the first daily that needs it, or by `repin`) and is the only source of the presetHash and requestedModel every
 * proposer input of a runner day carries; daily and verify read it from the ledger with foldPin.
 */
export const PROPOSER_PIN = "PROPOSER_PIN";
export interface ProposerPin { presetHash: string; requestedModel: string; by: string; effectiveFrom: IsoDate }

/** The pin a PROPOSER_PIN notice text names, or null when the text is not a well-formed pin. */
export function parsePin(text: string): ProposerPin | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const o = v as Record<string, unknown>;
  const ok = typeof v === "object" && v !== null && typeof o.presetHash === "string" && HASH.test(o.presetHash)
    && typeof o.requestedModel === "string" && o.requestedModel !== "" && typeof o.by === "string" && o.by.trim() !== ""
    && typeof o.effectiveFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.effectiveFrom) && Object.keys(o).length === 4;
  return ok ? { presetHash: o.presetHash as string, requestedModel: o.requestedModel as string, by: o.by as string, effectiveFrom: o.effectiveFrom as IsoDate } : null;
}

export function pinText(p: ProposerPin): string {
  return canonicalJson(p);
}

/** The pin in force on `date`: the last PROPOSER_PIN notice (ledger order) whose effectiveFrom is on or before it, or null. */
export function foldPin(records: readonly LedgerRecord[], date: IsoDate): ProposerPin | null {
  let out: ProposerPin | null = null;
  for (const r of records) {
    if (r.type !== "Notice" || r.payload.code !== PROPOSER_PIN) continue;
    const p = parsePin(r.payload.text);
    if (p === null) throw new ProposerError(`malformed ${PROPOSER_PIN} notice of ${r.payload.date}`);
    if (p.effectiveFrom <= date) out = p;
  }
  return out;
}

const TRIGGER_ORDER: readonly ProposerTrigger[] = ["WEEKLY", "LOSS_CLUSTER", "DRIFT_ALARM", "NICHE_GAP"];
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const loadContract = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), "utf8")) as Record<string, unknown>;
const DRAFT_SCHEMA = loadContract("proposal-draft");
const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(loadContract("proposal"));
ajv.addSchema(DRAFT_SCHEMA);
/** One draft (the items of proposal-draft.schema.json): drafts are judged one by one, not as a list. */
const validateDraft = ajv.getSchema(`${DRAFT_SCHEMA.$id as string}#/items`)!;

// ---- triggers (decision 9) ----

/** What a proposer run saw, written in the PROPOSER_TRIGGERED notice so the next day can tell what is new. */
interface TriggerBasis { inputHash: string; triggers: ProposerTrigger[]; lossClusters: string[]; nicheGaps: MarketState[] }

const clusterKeys = (view: VisibleView): string[] => view.lossClusters.map((c) => `${c.playbookId}|${c.state}|${c.tag}`).sort(cmp);
/** Market states whose niche row has no cell with a positive visible posterior mean (the weekly report's gap rule). */
const nicheGaps = (view: VisibleView): MarketState[] =>
  CATALOG.marketStates.filter((s) => !view.niche.some((c) => c.state === s && c.mean !== null && c.mean > 0));

/** The text of the PROPOSER_TRIGGERED notice. */
export function triggerNoticeText(view: VisibleView, triggers: readonly ProposerTrigger[], inputHash: string): string {
  const b: TriggerBasis = { inputHash, triggers: [...triggers], lossClusters: clusterKeys(view), nicheGaps: nicheGaps(view) };
  return canonicalJson(b);
}

function lastRun(records: readonly LedgerRecord[]): { date: IsoDate; basis: TriggerBasis } | null {
  const n = records.findLast((r) => r.type === "Notice" && r.payload.code === PROPOSER_TRIGGERED);
  if (n?.type !== "Notice") return null;
  let basis: TriggerBasis;
  try {
    basis = JSON.parse(n.payload.text) as TriggerBasis;
  } catch {
    throw new ProposerError(`unreadable ${PROPOSER_TRIGGERED} notice of ${n.payload.date}`);
  }
  if (!Array.isArray(basis.lossClusters) || !Array.isArray(basis.nicheGaps)) throw new ProposerError(`malformed ${PROPOSER_TRIGGERED} notice of ${n.payload.date}`);
  return { date: n.payload.date, basis };
}

/** True when a monitor turned TRIGGERED (from any other status) after `since` (any time when null) and on or before `date`. */
function newMonitorTriggers(records: readonly LedgerRecord[], since: IsoDate | null, date: IsoDate): boolean {
  const prev = new Map<string, string>();
  for (const r of records) {
    if (r.type !== "MonitorChecked") continue;
    const { monitor, status, date: d } = r.payload;
    const edge = status === "TRIGGERED" && prev.get(monitor) !== "TRIGGERED";
    prev.set(monitor, status);
    if (edge && (since === null || d > since) && d <= date) return true;
  }
  return false;
}

/**
 * Decision 9. WEEKLY on the weekly day; LOSS_CLUSTER for a visible loss cluster (view.lossClusters: same playbook, state and
 * tag, the latest minCount at or below maxMean) that the last run did not see; DRIFT_ALARM for a monitor that turned
 * TRIGGERED since the last run; NICHE_GAP for a niche row with no positive visible posterior that the last run did not see.
 * "The last run" is the last PROPOSER_TRIGGERED notice (whether or not a recording was found), which records what it saw.
 * Two runs are at least `minDaysBetweenRuns` decision days apart: closer to the last run nothing triggers (an event not
 * consumed stays new and triggers on the first day allowed; a weekly day that falls too close is skipped).
 * Reads only the view and non-data events (notices, monitor statuses).
 */
export function proposerTriggers(records: readonly LedgerRecord[], view: VisibleView, date: IsoDate, weekly: boolean, addendum4: E4Addendum,
  decisionDayIndex: (d: IsoDate) => number): ProposerTrigger[] {
  const last = lastRun(records);
  if (last !== null && decisionDayIndex(date) - decisionDayIndex(last.date) < addendum4.proposer.minDaysBetweenRuns) return [];
  const seenClusters = new Set(last?.basis.lossClusters ?? []), seenGaps = new Set<string>(last?.basis.nicheGaps ?? []);
  const out = new Set<ProposerTrigger>();
  if (weekly) out.add("WEEKLY");
  if (clusterKeys(view).some((k) => !seenClusters.has(k))) out.add("LOSS_CLUSTER");
  if (newMonitorTriggers(records, last?.date ?? null, date)) out.add("DRIFT_ALARM");
  if (nicheGaps(view).some((s) => !seenGaps.has(s))) out.add("NICHE_GAP");
  return TRIGGER_ORDER.filter((t) => out.has(t));
}

// ---- input ----

/**
 * The proposer's input: the view, the PROPOSER archive hits, CATALOG, the passage ids (the union of the `sources` of the
 * view's playbooks, i.e. the version in force, sorted), the draft contract and the run limits. Nothing else.
 */
export function buildProposerInput(i: { view: VisibleView; triggers: ProposerTrigger[]; archive: ArchiveHit[]; addendum4: E4Addendum;
  presetHash: string; requestedModel: string }): ProposerInput {
  const passageIds = [...new Set(i.view.playbooks.flatMap((p) => p.def.sources))].sort(cmp);
  return {
    schema: "proposer-input/1", triggers: [...i.triggers], view: structuredClone(i.view), catalog: structuredClone(CATALOG),
    archive: structuredClone(i.archive), passageIds, draftSchema: structuredClone(DRAFT_SCHEMA), maxProposals: i.addendum4.proposer.maxProposals,
    presetHash: i.presetHash, requestedModel: i.requestedModel,
  };
}

export function proposerInputHash(i: ProposerInput): string {
  return sha256Hex(canonicalJson(i));
}

/**
 * The proposer step's input for `date` over `records`, or null when nothing triggers. `archive` is the PROPOSER archive
 * search (searchArchive(…, "PROPOSER", …), archive.ts), called only when something triggers. The same function serves
 * stepDay and any caller that has to know the input before stepDay (the CLI records a run under its hash).
 */
export function proposerInputFor(i: {
  records: readonly LedgerRecord[]; devLedger: readonly LedgerRecord[]; split: Split; version: VersionRegistered; defs: DefinitionLibrary;
  allocation: AllocationConfig; stats: StatsConfig; date: IsoDate; weekly: boolean; decisionDayIndex: (d: IsoDate) => number;
  addendum4: E4Addendum; presetHash: string; requestedModel: string; archive: () => ArchiveHit[];
}): { input: ProposerInput; inputHash: string } | null {
  const view = buildVisibleView({
    records: i.records, devLedger: i.devLedger, split: i.split, version: i.version, defs: i.defs, allocation: i.allocation, stats: i.stats,
    today: i.date, decisionDayIndex: i.decisionDayIndex, addendum4: i.addendum4,
  });
  const triggers = proposerTriggers(i.records, view, i.date, i.weekly, i.addendum4, i.decisionDayIndex);
  if (triggers.length === 0) return null;
  const input = buildProposerInput({
    view, triggers, archive: i.archive(), addendum4: i.addendum4,
    presetHash: i.presetHash, requestedModel: i.requestedModel,
  });
  return { input, inputHash: proposerInputHash(input) };
}

// ---- recordings ----

export const RECORDING_DIR = "llm";
/** The recording's path relative to the namespace directory, as LlmRunRecorded.recording names it. */
export function recordingPath(inputHash: string): string {
  return `${RECORDING_DIR}/${inputHash}`;
}

const HASH = /^[0-9a-f]{64}$/;

/**
 * Throws unless `rec` is the proposer run of `inputHash`: its input hashes to it and its run names it and the PROPOSER role.
 * Corrupt recordings fail loudly; they are never read as "no recording".
 */
export function checkRecording(rec: Recording, inputHash: string): Recording {
  if (proposerInputHash(rec.input) !== inputHash) throw new ProposerError(`recording ${inputHash}: its input hashes to ${proposerInputHash(rec.input)}`);
  if (rec.run.inputHash !== inputHash) throw new ProposerError(`recording ${inputHash}: its run names input ${rec.run.inputHash}`);
  if (rec.run.role !== "PROPOSER") throw new ProposerError(`recording ${inputHash}: its run is a ${rec.run.role} run`);
  return rec;
}

/** Recordings under `<dir>/<inputHash>/{input.json, drafts.json, run.json}`; a missing directory is null. Read-only. */
export function recordingsPort(dir: string): ProposerPort {
  return {
    lookup(inputHash) {
      if (!HASH.test(inputHash)) throw new ProposerError(`not an input hash: ${inputHash}`);
      const d = join(dir, inputHash);
      if (!existsSync(d)) return null;
      const read = (f: string): unknown => {
        try {
          return JSON.parse(readFileSync(join(d, f), "utf8"));
        } catch (e) {
          throw new ProposerError(`recording ${inputHash}: ${f} unreadable (${(e as Error).message})`);
        }
      };
      return checkRecording({ input: read("input.json") as ProposerInput, drafts: read("drafts.json"), run: read("run.json") as Recording["run"] }, inputHash);
    },
  };
}

/** Recordings from a map (drills and tests). */
export function scriptedPort(byHash: ReadonlyMap<string, Recording>): ProposerPort {
  return { lookup: (inputHash) => byHash.get(inputHash) ?? null };
}

/** The ledger event of a found recording: its run, dated today, pointing at the recording directory. */
export function llmRunEvent(rec: Recording, date: IsoDate, inputHash: string): LlmRunRecorded {
  const r = rec.run;
  return {
    runId: r.runId, role: r.role, date, inputHash, presetHash: r.presetHash, harnessVersion: r.harnessVersion, requestedModel: r.requestedModel,
    responseModels: r.responseModels === null ? null : [...r.responseModels], usage: { ...r.usage }, costCny: r.costCny, outcome: r.outcome,
    outputHash: r.outputHash, recording: recordingPath(inputHash),
  };
}

// ---- intake ----

/** True when `draft` names a date that has no visible role (hidden, malformed or outside the calendar). */
function namesHiddenDate(draft: unknown, split: Pick<Split, "roleOf">): boolean {
  return datesIn(canonicalJson(draft)).some((d) => {
    try {
      return !VISIBLE_ROLES.has(split.roleOf(d));
    } catch {
      return true;
    }
  });
}

/**
 * Why one draft cannot enter the ledger, or null: the proposal-draft contract (SCHEMA:<errors>), then HIDDEN_DATE (a date
 * it names, anywhere, has no visible role: such a draft in the ledger would make every later proposer view and archive
 * search refuse to run). Shared by the LLM intake and the human `propose` command.
 */
export function draftProblem(d: unknown, split: Pick<Split, "roleOf">): string | null {
  if (!validateDraft(d)) return `SCHEMA:${ajv.errorsText(validateDraft.errors, { dataVar: "draft" })}`;
  if (namesHiddenDate(d, split)) return "HIDDEN_DATE";
  return null;
}

/**
 * Drafts of a recording to proposals (source LLM, channel by channelOf: WITH_REPLAY, except agent-scope drafts, which take
 * agentChannel's lane with `ctx.agent` and are NO_REPLAY without it). Only the first `input.maxProposals`
 * drafts are read (the rest: OVER_MAX_PROPOSALS). Each draft, in order: draftProblem (SCHEMA:<errors>, HIDDEN_DATE); a
 * passage it cites outside the input's `passageIds` (PASSAGE — the worker's tool refuses these too; E4 Task 13 checks it
 * again at intake, before G0); buildProposal (SCOPE for a scope the version lacks, BUILD for any other failure); a second
 * draft with the same proposal id (DUPLICATE_DRAFT). Drafts that are not a list: one SCHEMA rejection at index 0.
 * Rejection reasons never quote the draft.
 */
export function ingestDrafts(rec: Recording, ctx: BuildContext): { proposals: Proposal[]; rejected: { index: number; reason: string }[] } {
  const proposals: Proposal[] = [], rejected: { index: number; reason: string }[] = [];
  if (!Array.isArray(rec.drafts)) return { proposals, rejected: [{ index: 0, reason: "SCHEMA:drafts is not a list" }] };
  const seen = new Set<string>(), allowedPassages = new Set(rec.input.passageIds);
  rec.drafts.forEach((d: unknown, index) => {
    if (index >= rec.input.maxProposals) return void rejected.push({ index, reason: "OVER_MAX_PROPOSALS" });
    const problem = draftProblem(d, ctx.split);
    if (problem !== null) return void rejected.push({ index, reason: problem });
    if ((d as ProposalDraft).basis.passages.some((id) => !allowedPassages.has(id))) return void rejected.push({ index, reason: "PASSAGE" });
    let p: Proposal;
    try {
      p = buildProposal(d as ProposalDraft, {
        source: "LLM", submittedOn: ctx.submittedOn, version: ctx.version, defs: ctx.defs, ruler: ctx.ruler, stats: ctx.stats, ...(ctx.agent === undefined ? {} : { agent: ctx.agent }),
      });
    } catch (e) {
      return void rejected.push({ index, reason: e instanceof VersionError ? "SCOPE" : "BUILD" });
    }
    if (seen.has(p.proposalId)) return void rejected.push({ index, reason: "DUPLICATE_DRAFT" });
    seen.add(p.proposalId);
    proposals.push(p);
  });
  return { proposals, rejected };
}

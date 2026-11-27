// G1 replay evidence (E3 plan decision 5; E4 Task 5). The port replays definitions over the hidden VAL and SEALED segments
// and assembles g1Decide's input: an activation against cash (allowHiddenRoles with the freeze lock), a local change of a
// playbook new-against-old, and a global change (state rules, allocation config) arm-against-arm (E4 decision 3) — the
// last two only under the proposal's HiddenReplayGranted, which stepDay writes before the call. Sealed data is read once
// per proposal: a proposal with a SealedAccessed record is refused, every evidence is archived with the heads of its
// replay ledgers, and a retry or verify gets the archive back. The statistics are E2's only (g1Decide, screenAbsolute,
// screenRelative, nonInferiority, g1Prediction, and the allocation estimator for decision 3).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import type { DailyStore } from "#data/store.ts";
import { buildSplit, VISIBLE_ROLES } from "#data/split.ts";
import type { DataRole, Split } from "#data/split.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationConfig, AllocationState } from "#evaluation/allocation.ts";
import { armDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import { g1Decide, g1Prediction, nonInferiority } from "#evaluation/decide.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { rulerHash } from "#evaluation/ruler.ts";
import { screenAbsolute, screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts } from "#evaluation/screens.ts";
import { alignPaired, seqStat } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import type { StateRules } from "#features/state-rules.ts";
import { readLedger } from "#ledger/ledger.ts";
import type {
  GateVerdict, HiddenReplayGranted, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, ScopeDef, SealedAccessed, SlippageProfile,
  VersionRegistered,
} from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { emitDay, runReplay, scoreDecisionDays, settlePending, UnfrozenPlaybooksError } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import { EMPTY_ALLOCATION, allocationEvidence, sharesFor } from "#evolution/allocation-layer.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { applyOperator } from "#evolution/operators.ts";
import { LOCAL_PREFIX } from "#evolution/versions.ts";

/** `heads`: last record hash of each replay ledger, by file name; the archive and the evolution ledger record them. */
export interface G1Evidence { input: G1Input; sealedAccess: SealedAccessed; ledgers: string[]; heads: Record<string, string> }
export interface ReplayEvidencePort {
  activationEvidence(p: Proposal, def: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number): G1Evidence;
  /** A playbook-scope change: `newDef` against `oldDef` (a retirement passes the old definition as both; it scores 0). */
  localEvidence(p: Proposal, oldDef: CompiledPlaybook, newDef: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number,
    grant: HiddenReplayGranted): G1Evidence;
  /** A global change (state_rule_patch, allocation_config_patch) to `version`: challenger arm against incumbent arm (decision 3). */
  globalEvidence(p: Proposal, version: VersionRegistered, defs: DefinitionLibrary, records: readonly LedgerRecord[], trialIndex: number,
    grant: HiddenReplayGranted): G1Evidence;
  /**
   * E5 Task 9, an agent-scope change: the evidence `compute` assembles from the ledger and the archive reviews
   * (agentG1Evidence), under the same once-per-proposal sealed read and archive as the others. Optional: without it stepDay
   * computes the evidence itself (and archives nothing).
   */
  agentEvidence?(p: Proposal, records: readonly LedgerRecord[], grant: HiddenReplayGranted, compute: () => G1Evidence): G1Evidence;
}
export class SealedReuseError extends Error {}
/** A hidden-replay grant that is malformed, names a visible role, belongs to another proposal or is not on the ledger. */
export class GrantError extends Error {}
/** The store given to the port does not reach back to the hidden segments it must replay. */
export class StoreCoverageError extends Error {}
/** An archived G1 evidence whose replay ledgers no longer match the recorded heads. */
export class G1ArchiveError extends Error {}

/**
 * Final review C1/C2: the G1 evidence of one proposal could not be assembled, and the port archived that outcome instead of
 * evidence. `code` is one of G1_FAILURE_CODES: EVIDENCE_ERROR (the replay or the evidence fold threw), REPLAY_INTERRUPTED (an
 * earlier replay of this proposal left artifacts but no evidence.json — a crash mid-replay; nothing is replayed again, so
 * SEALED is never read a second time). stepDay turns it into a G1 VETO with the code as reason; verify reads the same
 * marker back, so the verdict recomputes.
 */
export class G1EvidenceFailure extends Error {
  override name = "G1EvidenceFailure";
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export const EVIDENCE_ERROR = "EVIDENCE_ERROR", REPLAY_INTERRUPTED = "REPLAY_INTERRUPTED";
export const G1_FAILURE_CODES: ReadonlySet<string> = new Set([EVIDENCE_ERROR, REPLAY_INTERRUPTED]);

/** One neighbour per parameter step: integers ±1, other values ×0.9 and ×1.1; params in key order. */
export function neighborDefs(def: PlaybookDef): PlaybookDef[] {
  const out: PlaybookDef[] = [];
  for (const key of Object.keys(def.params).sort()) {
    const v = def.params[key]!;
    for (const x of Number.isInteger(v) ? [v - 1, v + 1] : [v * 0.9, v * 1.1]) {
      out.push({ ...structuredClone(def), params: { ...structuredClone(def.params), [key]: x } });
    }
  }
  return out;
}

/** What a grant authorises: the roles G1 reads (validation, historical sealed, forward sealed). */
export const GRANT_ROLES: readonly DataRole[] = ["VAL", "SEALED", "FORWARD_SEALED"];

/** Refuses a grant with no role, a repeated role, or any role the evolver may see (DEV, FORWARD_PUBLIC). */
export function assertHiddenGrant(g: HiddenReplayGranted): void {
  if (g.roles.length === 0) throw new GrantError(`grant ${g.grantId} names no role`);
  if (new Set(g.roles).size !== g.roles.length) throw new GrantError(`grant ${g.grantId} repeats a role`);
  const visible = g.roles.filter((r) => VISIBLE_ROLES.has(r));
  if (visible.length > 0) throw new GrantError(`grant ${g.grantId} names visible roles: ${visible.join(", ")}`);
}

/** The grant stepDay writes before a local or global G1 replay; hashes are deduplicated and sorted. */
export function grantFor(p: Proposal, hashes: string[], date: IsoDate): HiddenReplayGranted {
  const g: HiddenReplayGranted = {
    grantId: `${p.proposalId}|${date}`, proposalId: p.proposalId, playbookHashes: [...new Set(hashes)].sort(), roles: [...GRANT_ROLES], date,
  };
  assertHiddenGrant(g);
  return g;
}

const g1Stats = (ev: G1Evidence): GateVerdict["stats"] => {
  const c = ev.input.valCounts;
  return {
    valDays: c.days, valSignals: c.signals, valFilled: c.filled, valUnfillable: c.unfillable,
    sealedSegments: ev.input.sealed.length, neighbors: ev.input.neighborMeans.length,
  };
};

/**
 * Decision 4, G1 of an `ablate`: validation nonInferiority(old, new) must be NONINFERIOR and every sealed pair must have
 * z > −stateHarmZ. Reasons: VAL_PAUSED / VAL_TOO_SHORT / NOT_NONINFERIOR (the nonInferiority verdict PAUSED / INSUFFICIENT
 * / NOT_SHOWN), SEALED_MISSING, SEALED_HARM (a paused sealed pair counts as harm). A PASS carries g1Prediction so G2 has
 * the same prediction as any other WITH_REPLAY proposal. The non-inferiority alpha is corrected for the scope's trial count
 * as G1's is (§11.5): alphaUsed = nonInferiority.alpha / trialIndex.
 */
export function runG1Ablate(p: Proposal, ev: G1Evidence, stats: StatsConfig, date: IsoDate): GateVerdict {
  const { input } = ev;
  if (!Number.isFinite(input.trialIndex) || input.trialIndex < 1) throw new RangeError(`runG1Ablate: trialIndex must be ≥ 1, got ${input.trialIndex}`);
  // §11.5 trial correction, exactly as g1Decide applies it to G1 (alpha / trialIndex).
  const alphaUsed = stats.nonInferiority.alpha / input.trialIndex;
  const ni = nonInferiority(input.val.incumbent, input.val.challenger, { ...stats.nonInferiority, alpha: alphaUsed });
  const reasons: string[] = [];
  if (ni.verdict === "PAUSED") reasons.push("VAL_PAUSED");
  else if (ni.verdict === "INSUFFICIENT") reasons.push("VAL_TOO_SHORT");
  else if (ni.verdict === "NOT_SHOWN") reasons.push("NOT_NONINFERIOR");
  if (input.sealed.length === 0) reasons.push("SEALED_MISSING");
  else if (input.sealed.some((s) => {
    const a = alignPaired(s.challenger, s.incumbent, stats.g1.maxExcludedRatio);
    return a.paused || !(seqStat(a.diffs, stats.g1.nwLag).z > -stats.g1.stateHarmZ);
  })) reasons.push("SEALED_HARM");
  const pass = reasons.length === 0;
  return {
    proposalId: p.proposalId, gate: "G1", date, outcome: pass ? "PASS" : "VETO", reasons, stats: { ...g1Stats(ev), niUpper: ni.upper },
    alphaUsed, trialIndex: input.trialIndex, prediction: pass ? g1Prediction(input, stats.g1) : null,
  };
}

export function runG1(p: Proposal, ev: G1Evidence, stats: StatsConfig, date: IsoDate): GateVerdict {
  const d = g1Decide(ev.input, stats.g1);
  return {
    proposalId: p.proposalId, gate: "G1", date, outcome: d.verdict, reasons: d.reasons, stats: g1Stats(ev),
    alphaUsed: d.alphaUsed, trialIndex: ev.input.trialIndex, prediction: d.verdict === "PASS" ? d.prediction : null,
  };
}

/** Signal range of a role: its first day to `maxHoldDays` trading days before its last day, so every hold ends inside it. */
export interface RoleRange { start: IsoDate; end: IsoDate; last: IsoDate }
export function roleRange(days: readonly IsoDate[], split: Split, role: DataRole, maxHoldDays: number): RoleRange | null {
  const first = days.findIndex((d) => split.roleOf(d) === role);
  if (first < 0) return null;
  let last = first;
  for (let i = first; i < days.length && split.roleOf(days[i]!) === role; i++) last = i;
  const end = last - maxHoldDays;
  return end < first ? null : { start: days[first]!, end: days[end]!, last: days[last]! };
}

const asDaily = (s: PlaybookDayScore): DailyScore =>
  ({ date: s.decisionDate, score: s.status === "SCORED" ? s.score : null, complete: s.status === "SCORED" });
const againstZero = (days: readonly DailyScore[]): Pair =>
  ({ challenger: days, incumbent: days.map((d) => ({ date: d.date, score: 0, complete: true })) });

interface ReplayRead { days: PlaybookDayScore[]; records: LedgerRecord[] }

const EVIDENCE_FILE = "evidence.json", FAILURE_FILE = "failure.json";
const g1Dir = (workDir: string, proposalId: string): string => join(workDir, "g1", proposalId);
/** Where a replay writes its ledgers; renamed to g1Dir together with evidence.json (or failure.json) in one step. */
const g1Staging = (workDir: string, proposalId: string): string => join(workDir, "g1", `${proposalId}.staging`);

/**
 * The archived evidence of a proposal (`<workDir>/g1/<proposalId>/evidence.json`), or null if there is none. Every
 * replay ledger it names must still end at its recorded head; otherwise G1ArchiveError (an unreadable evidence file too).
 * An archived failure (`failure.json`, final review C1/C2) throws its G1EvidenceFailure.
 */
export function readG1Archive(workDir: string, proposalId: string): G1Evidence | null {
  const dir = g1Dir(workDir, proposalId), path = join(dir, EVIDENCE_FILE), failurePath = join(dir, FAILURE_FILE);
  if (existsSync(failurePath)) {
    let f: { proposalId?: unknown; code?: unknown };
    try {
      f = JSON.parse(readFileSync(failurePath, "utf8")) as typeof f;
    } catch {
      throw new G1ArchiveError(`${failurePath}: unreadable`);
    }
    if (f.proposalId !== proposalId || typeof f.code !== "string" || !G1_FAILURE_CODES.has(f.code)) throw new G1ArchiveError(`${failurePath}: not a failure marker of ${proposalId}`);
    throw new G1EvidenceFailure(f.code, `proposal ${proposalId}: archived G1 failure ${f.code}`);
  }
  if (!existsSync(path)) return null;
  let a: Pick<G1Evidence, "input" | "sealedAccess" | "heads"> & { files: string[] };
  try {
    a = JSON.parse(readFileSync(path, "utf8")) as typeof a;
  } catch {
    throw new G1ArchiveError(`${path}: unreadable`);
  }
  if (typeof a !== "object" || a === null || !Array.isArray(a.files) || typeof a.heads !== "object" || a.heads === null || typeof a.sealedAccess !== "object" || a.sealedAccess === null) {
    throw new G1ArchiveError(`${path}: malformed`);
  }
  const ledgers: string[] = [];
  if (canonicalJson([...a.files].sort()) !== canonicalJson(Object.keys(a.heads).sort())) throw new G1ArchiveError(`${path}: files and heads disagree`);
  for (const file of a.files) {
    const head = a.heads[file]!, ledgerPath = join(dir, file);
    if (!existsSync(ledgerPath)) throw new G1ArchiveError(`${ledgerPath}: archived replay ledger missing`);
    let last: string;
    try {
      last = readLedger(ledgerPath).at(-1)?.hash ?? "";
    } catch {
      throw new G1ArchiveError(`${ledgerPath}: unreadable replay ledger`);
    }
    if (last !== head) throw new G1ArchiveError(`${ledgerPath}: does not end at the recorded head ${head}`);
    ledgers.push(ledgerPath);
  }
  if (a.sealedAccess.proposalId !== proposalId) throw new G1ArchiveError(`${path}: archived for ${a.sealedAccess.proposalId}`);
  return { input: a.input, sealedAccess: a.sealedAccess, heads: a.heads, ledgers };
}

/**
 * Errors that never become an archived failure while nothing has been written: the port refused before reading anything
 * (a missing lock or grant, a store that does not reach back, a second sealed read). The caller fixes the setup and reruns.
 */
const isSetupError = (e: unknown): boolean =>
  e instanceof StoreCoverageError || e instanceof UnfrozenPlaybooksError || e instanceof GrantError || e instanceof SealedReuseError;

type PortCommon = { ruler: RulerV1; lock: PlaybookLock; workDir: string; forwardSealedMinDays: number };
/**
 * `labelerFor` labels with given state rules (global evidence needs the incumbent's and the proposed rules); it defaults to
 * the E1 labeler on the store. Activation evidence keeps using `labeler`.
 */
type StoreAndLabeler = { store: DailyStore; labeler: StateLabeler; labelerFor?: (rules: StateRules) => StateLabeler };
type Computed = Omit<G1Evidence, "heads">;

function refuseReuse(p: Proposal, records: readonly LedgerRecord[]): void {
  if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
    throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
  }
}

/** The grant must be well formed, this proposal's, and already on the ledger (stepDay writes it before the replay). */
function checkGrant(p: Proposal, grant: HiddenReplayGranted, records: readonly LedgerRecord[]): void {
  assertHiddenGrant(grant);
  if (grant.proposalId !== p.proposalId) throw new GrantError(`grant ${grant.grantId} belongs to ${grant.proposalId}, not ${p.proposalId}`);
  const written = records.some((r) => r.type === "HiddenReplayGranted" && canonicalJson(r.payload) === canonicalJson(grant));
  if (!written) throw new GrantError(`grant ${grant.grantId} is not on the ledger; write HiddenReplayGranted before the replay`);
}

/**
 * Sealed data is read once per proposal. The first call replays and archives the evidence with the heads of its replay
 * ledgers; any later call (a retry after a crash, or a recomputation) returns the archive and replays nothing. `load`
 * defers opening the store until a replay is really needed; it must reach back over the VAL and SEALED segments.
 */
export function storeReplayEvidence(i: PortCommon & (StoreAndLabeler | { load: () => StoreAndLabeler })): ReplayEvidencePort {
  let port: ComputingPort | null = null;
  const replaying = () => (port ??= replayingPort({ ...i, ...("load" in i ? i.load() : { store: i.store, labeler: i.labeler, labelerFor: i.labelerFor }) }));
  /**
   * Final review C2: a replay writes its ledgers into `<proposalId>.staging`; evidence.json is written there last and the
   * directory is renamed to `<proposalId>` in one step, so an archive is either complete or absent. Leftovers without an
   * archive (a staging directory, or a pre-fix directory without evidence.json) mean an earlier replay was interrupted after
   * it may have read SEALED: the outcome is archived as REPLAY_INTERRUPTED and nothing is replayed (fail closed). A replay
   * or fold that throws after writing anything, or with anything but a setup error, is archived as EVIDENCE_ERROR (C1).
   */
  const archived = (p: Proposal, records: readonly LedgerRecord[], compute: () => Computed): G1Evidence => {
    refuseReuse(p, records);
    const found = readG1Archive(i.workDir, p.proposalId);
    if (found !== null) return found;
    const final = g1Dir(i.workDir, p.proposalId), staging = g1Staging(i.workDir, p.proposalId);
    const fail = (code: string, why: string): never => {
      const marker = canonicalJson({ proposalId: p.proposalId, code });
      if (existsSync(final)) {
        writeFileSync(join(final, `${FAILURE_FILE}.tmp`), marker);
        renameSync(join(final, `${FAILURE_FILE}.tmp`), join(final, FAILURE_FILE));
      } else {
        mkdirSync(staging, { recursive: true });
        writeFileSync(join(staging, FAILURE_FILE), marker);
        renameSync(staging, final);
      }
      throw new G1EvidenceFailure(code, `proposal ${p.proposalId}: ${why}`);
    };
    if (existsSync(staging) || existsSync(final)) fail(REPLAY_INTERRUPTED, "an earlier G1 replay left artifacts without evidence.json");
    let ev: Computed;
    try {
      ev = compute();
    } catch (e) {
      const wrote = existsSync(staging) && readdirSync(staging).length > 0;
      if (!wrote && isSetupError(e)) {
        rmSync(staging, { recursive: true, force: true });
        throw e;
      }
      return fail(EVIDENCE_ERROR, `the G1 evidence threw ${(e as Error)?.name ?? "an error"}`);
    }
    const heads: Record<string, string> = {};
    for (const path of ev.ledgers) heads[basename(path)] = readLedger(path).at(-1)?.hash ?? "";
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, EVIDENCE_FILE), canonicalJson({ input: ev.input, sealedAccess: ev.sealedAccess, heads, files: ev.ledgers.map((l) => basename(l)) }));
    renameSync(staging, final);
    return { ...ev, ledgers: ev.ledgers.map((l) => join(final, basename(l))), heads };
  };
  return {
    activationEvidence: (p, def, records, trialIndex) => archived(p, records, () => replaying().activationEvidence(p, def, records, trialIndex)),
    localEvidence: (p, oldDef, newDef, records, trialIndex, grant) => {
      checkGrant(p, grant, records);
      return archived(p, records, () => replaying().localEvidence(p, oldDef, newDef, records, trialIndex, grant));
    },
    globalEvidence: (p, version, defs, records, trialIndex, grant) => {
      checkGrant(p, grant, records);
      return archived(p, records, () => replaying().globalEvidence(p, version, defs, records, trialIndex, grant));
    },
    // No replay ledger: the evidence is a fold of the evolution ledger and the recordings; archived without heads.
    agentEvidence: (p, records, grant, compute) => {
      checkGrant(p, grant, records);
      return archived(p, records, () => { const { heads: _, ...ev } = compute(); return ev; });
    },
  };
}

type Arm = { scores: DailyScore[]; selected: string[] };
const byDate = (a: { decisionDate: IsoDate }, b: { decisionDate: IsoDate }): number =>
  (a.decisionDate < b.decisionDate ? -1 : a.decisionDate > b.decisionDate ? 1 : 0);
const zerosOn = (days: readonly DailyScore[]): DailyScore[] => days.map((d) => ({ date: d.date, score: 0, complete: true }));
const usable = (days: readonly DailyScore[]): number[] => days.flatMap((d) => (d.complete && d.score !== null ? [d.score] : []));
/** The pair restricted to the days both sides have. */
const common = (challenger: readonly DailyScore[], incumbent: readonly DailyScore[]): Pair => {
  const a = new Set(challenger.map((d) => d.date)), b = new Set(incumbent.map((d) => d.date));
  return { challenger: challenger.filter((d) => b.has(d.date)), incumbent: incumbent.filter((d) => a.has(d.date)) };
};

/** The port before archiving: each method replays and returns the evidence without heads. */
type Replayed = Exclude<keyof ReplayEvidencePort, "agentEvidence">;
type ComputingPort = { [K in Replayed]: (...a: Parameters<ReplayEvidencePort[K]>) => Computed };

function replayingPort(i: PortCommon & StoreAndLabeler): ComputingPort {
  const { store, ruler, lock, labeler } = i;
  const labelerFor = i.labelerFor ?? ((rules: StateRules) => createStateLabeler(store, rules));
  const calendar = store.tradingDays();
  const split = buildSplit(calendar, ruler.split);

  const checkLocked = (c: CompiledPlaybook): void => {
    if (lock == null) throw new UnfrozenPlaybooksError(`hidden roles need a playbook lock; no lock given for ${c.playbookId}`);
    if (!lock.playbooks.some((x) => x.playbookId === c.playbookId && x.playbookHash === c.playbookHash)) {
      throw new UnfrozenPlaybooksError(`playbook not frozen by the lock: ${c.playbookId}`);
    }
  };
  /** Checked before anything is written; the driver checks the same again. */
  const checkGranted = (defs: readonly CompiledPlaybook[], grant: HiddenReplayGranted): void => {
    const missing = defs.filter((c) => !grant.playbookHashes.includes(c.playbookHash));
    if (missing.length > 0) throw new UnfrozenPlaybooksError(`grant ${grant.grantId} does not cover: ${missing.map((c) => c.playbookId).join(", ")}`);
  };

  /** VAL and SEALED signal ranges; refuses a store that does not reach back over them. */
  const ranges = (): { valRange: RoleRange | null; sealedRange: RoleRange | null } => {
    const valRange = roleRange(calendar, split, "VAL", ruler.maxHoldDays);
    const sealedRange = roleRange(calendar, split, "SEALED", ruler.maxHoldDays);
    for (const r of [valRange, sealedRange]) {
      if (r !== null && r.start < store.firstDate) {
        throw new StoreCoverageError(`the store starts on ${store.firstDate} but G1 must replay from ${r.start}; load it from the split's history start`);
      }
    }
    return { valRange, sealedRange };
  };

  /** One replay ledger `<workDir>/g1/<proposalId>.staging/<name>.jsonl` of `defs` over `range` (none for an empty range or no defs). */
  const replayer = (p: Proposal, ledgers: string[], auth: { grant: HiddenReplayGranted } | "lock") =>
    (name: string, defs: readonly CompiledPlaybook[], profile: SlippageProfile, range: RoleRange | null, stateLabeler: StateLabeler = labeler): ReplayRead => {
      if (range === null || defs.length === 0) return { days: [], records: [] };
      const dir = g1Staging(i.workDir, p.proposalId); // renamed into place by `archived` with evidence.json
      mkdirSync(dir, { recursive: true });
      const ledgerPath = join(dir, `${name}.jsonl`);
      runReplay({
        store, ruler, sources: defs.map((c) => toSignalSource(c)), start: range.start, end: range.end, profile, ledgerPath, allowHiddenRoles: true,
        stateLabeler, ...(auth === "lock" ? { lock } : { lock: null, hiddenRoleGrant: { grantId: auth.grant.grantId, playbookHashes: auth.grant.playbookHashes } }),
      });
      ledgers.push(ledgerPath);
      const recs = readLedger(ledgerPath);
      return { days: recs.flatMap((r) => (r.type === "PlaybookDayScored" ? [r.payload] : [])), records: recs };
    };
  const daysOf = (r: ReplayRead, hash: string): PlaybookDayScore[] => r.days.filter((d) => d.playbookHash === hash).sort(byDate);
  const labelsOf = (r: ReplayRead): Map<IsoDate, MarketState> => {
    const labels = new Map<IsoDate, MarketState>();
    for (const x of r.records) if (x.type === "MarketStateLabeled") labels.set(x.payload.date, x.payload.state);
    return labels;
  };
  const stateOn = (labels: ReadonlyMap<IsoDate, MarketState>, D: IsoDate): MarketState => labels.get(store.prevTradingDay(D) as IsoDate) ?? "UNKNOWN";
  /** Per-state pairs over the validation days, grouped by the signal day's label. */
  const byStateOf = (val: Pair, labels: ReadonlyMap<IsoDate, MarketState>): G1Input["byState"] => {
    const groups = new Map<MarketState, Set<IsoDate>>();
    for (const d of val.challenger) {
      const s = stateOn(labels, d.date);
      const set = groups.get(s);
      if (set === undefined) groups.set(s, new Set([d.date])); else set.add(d.date);
    }
    return [...groups.keys()].sort().map((state) => {
      const days = groups.get(state)!;
      return { state, challenger: val.challenger.filter((d) => days.has(d.date)), incumbent: val.incumbent.filter((d) => days.has(d.date)) };
    });
  };
  const outcomesOf = (r: ReplayRead): { outcomes: Map<string, Outcome>; violations: (hashes: ReadonlySet<string>) => number } => {
    const outcomes = new Map<string, Outcome>();
    const rejected: string[] = [];
    for (const x of r.records) {
      if (x.type === "OutcomeSettled") outcomes.set(x.payload.signalId, x.payload);
      else if (x.type === "SignalRejected" && x.payload.reason === "INVALID_EXIT") rejected.push(x.payload.playbookHash);
    }
    return { outcomes, violations: (hashes) => rejected.filter((h) => hashes.has(h)).length };
  };
  const exposureOf = (selected: readonly string[], outcomes: ReadonlyMap<string, Outcome>): ExposureCounts & { signals: number } => {
    const picked = selected.map((id) => outcomes.get(id));
    const filled = picked.filter((o) => o?.status === "FILLED");
    return {
      signals: picked.length, filled: filled.length, unfillable: picked.filter((o) => o?.status === "UNFILLABLE").length,
      exitBlocked: filled.filter((o) => o!.blockedDays > 0).length,
    };
  };
  /** Forward sealed base-profile day scores of `hash` decided before the proposal was submitted. */
  const forwardDays = (records: readonly LedgerRecord[], hash: string, before: IsoDate): DailyScore[] => records
    .flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.playbookHash === hash && r.payload.profile === "base"
      && r.payload.decisionDate < before && split.roleOf(r.payload.decisionDate) === "FORWARD_SEALED" ? [r.payload] : []))
    .sort(byDate).map(asDaily);

  /**
   * Hidden-data note: neighbour hashes are not in the lock or the grant, yet they are emitted over the VAL range here
   * (E3 precedent). They touch VAL only, never SEALED or FORWARD_SEALED, and are scored in memory without a ledger.
   *
   * A neighbour's day scores, derived from a definition and scored in memory over the validation range (no ledger). Without
   * `incumbent`: the mean of its scored days (E3, against cash); with it: the mean of neighbour − incumbent on the days both
   * scored (a local change, whose incumbent is the old definition).
   */
  const neighborMean = (c: CompiledPlaybook, range: RoleRange, incumbent?: ReadonlyMap<IsoDate, number>): number | null => {
    const source = toSignalSource(c);
    const signalDays = calendar.filter((d) => d >= range.start && d <= range.end && d <= store.lastDate);
    const signals = signalDays.flatMap((t) => {
      const l = labeler.label(t);
      return emitDay({ store, ruler, sources: [source], date: t, tag: { state: l.state, ruleVersion: l.ruleVersion }, env: "replay" }).signals;
    });
    const settled = settlePending(signals, { store, ruler, rulerHash: rulerHash(ruler), profile: "base" });
    const outcomes = new Map<string, Outcome>(settled.outcomes.map((o) => [o.signalId, o]));
    const decisionDays = [...new Set(signalDays.map((t) => store.nextTradingDay(t)).filter((d): d is IsoDate => d !== null && d <= store.lastDate))];
    const pairs = decisionDays.map((decisionDate) => ({ playbookId: c.playbookId, playbookHash: c.playbookHash, decisionDate }));
    const scores = scoreDecisionDays(pairs, signals, outcomes, ruler.slotsPerPlaybook).flatMap((r) => {
      if (r.day.status !== "SCORED") return [];
      if (incumbent === undefined) return [r.day.score as number];
      const base = incumbent.get(r.decisionDate);
      return base === undefined ? [] : [(r.day.score as number) - base];
    });
    return scores.length === 0 ? null : scores.reduce((s, x) => s + x, 0) / scores.length;
  };

  return {
    activationEvidence(p, def, records, trialIndex) {
      refuseReuse(p, records);
      if (p.newDef.kind !== "playbook" || p.newDef.playbookId !== def.playbookId || p.newDef.playbookHash !== def.playbookHash) {
        throw new Error(`proposal ${p.proposalId} does not activate ${def.playbookId}@${def.playbookHash}`);
      }
      checkLocked(def);
      const { valRange, sealedRange } = ranges();
      const ledgers: string[] = [];
      const replay = replayer(p, ledgers, "lock");
      const valBase = replay("val-base", [def], "base", valRange);
      const valCons = replay("val-conservative", [def], "conservative", valRange);
      const sealedBase = replay("sealed-base", [def], "base", sealedRange);

      // Sealed pairs: the historical SEALED segment, then the forward sealed days before registration (enough of them only).
      const roles: SealedAccessed["roles"] = [], sealedRanges: SealedAccessed["ranges"] = [], sealed: Pair[] = [];
      if (sealedRange !== null) {
        roles.push("SEALED");
        sealedRanges.push([sealedRange.start, sealedRange.last]);
        const days = daysOf(sealedBase, def.playbookHash);
        if (days.length > 0) sealed.push(againstZero(days.map(asDaily)));
      }
      const forward = forwardDays(records, def.playbookHash, p.submittedOn);
      if (forward.length > 0 && forward.length >= i.forwardSealedMinDays) {
        roles.push("FORWARD_SEALED");
        sealedRanges.push([forward[0]!.date, forward.at(-1)!.date]);
        sealed.push(againstZero(forward));
      }

      // Validation: base and conservative pairs, per-state pairs, screens and counts of the selected signals.
      const baseDays = daysOf(valBase, def.playbookHash);
      const val = againstZero(baseDays.map(asDaily));
      const { outcomes, violations } = outcomesOf(valBase);
      const exposure = exposureOf(baseDays.flatMap((s) => s.selected), outcomes);
      const screens = screenAbsolute({
        violations: violations(new Set([def.playbookHash])), scores: usable(val.challenger),
        exposure: { filled: exposure.filled, unfillable: exposure.unfillable, exitBlocked: exposure.exitBlocked },
      }, ruler.stats.screens);
      const neighborMeans = valRange === null ? [] : neighborDefs(def.def)
        .map((n) => neighborMean(compilePlaybook(n, ruler), valRange))
        .filter((m): m is number => m !== null);

      return {
        input: {
          val, valConservative: againstZero(daysOf(valCons, def.playbookHash).map(asDaily)), sealed, trialIndex, neighborMeans,
          byState: byStateOf(val, labelsOf(valBase)), screens,
          valCounts: { days: baseDays.length, signals: exposure.signals, filled: exposure.filled, unfillable: exposure.unfillable },
        },
        sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles, ranges: sealedRanges, date: store.lastDate },
        ledgers,
      };
    },

    localEvidence(p, oldDef, newDef, records, trialIndex, grant) {
      refuseReuse(p, records);
      const nd = p.newDef;
      if (nd.kind !== "playbook" || p.scope !== `${LOCAL_PREFIX}${oldDef.playbookId}` || newDef.playbookId !== oldDef.playbookId) {
        throw new Error(`proposal ${p.proposalId} is not a change of ${oldDef.playbookId}`);
      }
      const retire = nd.status === "retired";
      if (retire ? newDef.playbookHash !== oldDef.playbookHash : nd.playbookHash !== newDef.playbookHash || newDef.playbookHash === oldDef.playbookHash) {
        throw new Error(`proposal ${p.proposalId} does not turn ${oldDef.playbookHash} into ${newDef.playbookHash}`);
      }
      checkGranted(retire ? [oldDef] : [oldDef, newDef], grant);
      const { valRange, sealedRange } = ranges();
      const ledgers: string[] = [];
      const replay = replayer(p, ledgers, { grant });
      // A retirement replays the old definition only: the new side holds nothing and scores 0 on the same days.
      const side = (role: "val" | "sealed", profile: SlippageProfile, range: RoleRange | null) => {
        const old = replay(`${role}-${profile}-old`, [oldDef], profile, range);
        const neu = retire ? null : replay(`${role}-${profile}-new`, [newDef], profile, range);
        const incumbent = daysOf(old, oldDef.playbookHash).map(asDaily);
        return { old, neu, pair: { challenger: neu === null ? zerosOn(incumbent) : daysOf(neu, newDef.playbookHash).map(asDaily), incumbent } };
      };
      const valBase = side("val", "base", valRange);
      const valCons = side("val", "conservative", valRange);
      const sealedBase = side("sealed", "base", sealedRange);

      const roles: SealedAccessed["roles"] = [], sealedRanges: SealedAccessed["ranges"] = [], sealed: Pair[] = [];
      if (sealedRange !== null) {
        roles.push("SEALED");
        sealedRanges.push([sealedRange.start, sealedRange.last]);
        if (sealedBase.pair.incumbent.length > 0 || sealedBase.pair.challenger.length > 0) sealed.push(sealedBase.pair);
      }
      // Forward sealed days before registration, on the days both definitions were scored (a new definition starts emitting
      // when it is submitted, so in practice only a retirement has them).
      const fwdOld = forwardDays(records, oldDef.playbookHash, p.submittedOn);
      const forward = common(retire ? zerosOn(fwdOld) : forwardDays(records, newDef.playbookHash, p.submittedOn), fwdOld);
      if (forward.incumbent.length > 0 && forward.incumbent.length >= i.forwardSealedMinDays) {
        roles.push("FORWARD_SEALED");
        sealedRanges.push([forward.incumbent[0]!.date, forward.incumbent.at(-1)!.date]);
        sealed.push(forward);
      }

      const val = valBase.pair;
      const oldBase = daysOf(valBase.old, oldDef.playbookHash);
      const newBase = valBase.neu === null ? [] : daysOf(valBase.neu, newDef.playbookHash);
      const oldOut = outcomesOf(valBase.old), newOut = valBase.neu === null ? null : outcomesOf(valBase.neu);
      const incumbentExposure = exposureOf(oldBase.flatMap((s) => s.selected), oldOut.outcomes);
      const challengerExposure = newOut === null ? exposureOf([], new Map()) : exposureOf(newBase.flatMap((s) => s.selected), newOut.outcomes);
      const strip = (e: ExposureCounts & { signals: number }): ExposureCounts => ({ filled: e.filled, unfillable: e.unfillable, exitBlocked: e.exitBlocked });
      const screens = screenRelative({
        violations: newOut === null ? 0 : newOut.violations(new Set([newDef.playbookHash])),
        challenger: usable(val.challenger), incumbent: usable(val.incumbent),
        challengerExposure: strip(challengerExposure), incumbentExposure: strip(incumbentExposure),
      }, ruler.stats.screens);
      // Neighbours of the new definition, each against the old one.
      const oldScores = new Map(val.incumbent.flatMap((d) => (d.complete && d.score !== null ? [[d.date, d.score] as const] : [])));
      const neighborMeans = valRange === null || retire ? [] : neighborDefs(newDef.def)
        .map((n) => neighborMean(compilePlaybook(n, ruler), valRange, oldScores))
        .filter((m): m is number => m !== null);

      return {
        input: {
          val, valConservative: valCons.pair, sealed, trialIndex, neighborMeans, byState: byStateOf(val, labelsOf(valBase.old)), screens,
          valCounts: { days: val.challenger.length, signals: challengerExposure.signals, filled: challengerExposure.filled, unfillable: challengerExposure.unfillable },
        },
        sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles, ranges: sealedRanges, date: store.lastDate },
        ledgers,
      };
    },

    globalEvidence(p, version, defs, records, trialIndex, grant) {
      refuseReuse(p, records);
      if (p.operator !== "state_rule_patch" && p.operator !== "allocation_config_patch") {
        throw new Error(`proposal ${p.proposalId}: ${p.operator} is not a global change`);
      }
      const applied = applyOperator(p, version, defs, ruler);
      if (canonicalJson(applied.newDef) !== canonicalJson(p.newDef) || applied.stored === null) {
        throw new Error(`proposal ${p.proposalId}: newDef does not match the diff applied to version ${version.versionId}`);
      }
      const active = Object.values(version.scopes)
        .filter((d): d is Extract<ScopeDef, { kind: "playbook" }> => d.kind === "playbook" && d.status === "active")
        .sort((a, b) => (a.playbookId < b.playbookId ? -1 : a.playbookId > b.playbookId ? 1 : 0))
        .map((s) => defs.playbook(s.playbookHash));
      checkGranted(active, grant);
      const rulesScope = version.scopes.state_rules, allocScope = version.scopes.allocation_config;
      if (rulesScope?.kind !== "state_rules" || allocScope?.kind !== "allocation_config") throw new Error(`version ${version.versionId} lacks a global scope`);
      const { valRange, sealedRange } = ranges();
      const ledgers: string[] = [];
      const replay = replayer(p, ledgers, { grant });
      const oldLabeler = labelerFor(defs.stateRules(rulesScope.ruleVersion));
      const newLabeler = p.operator === "state_rule_patch" ? labelerFor(applied.stored.body as StateRules) : oldLabeler;

      // Every active playbook in one ledger per segment and profile, labelled by the incumbent rules.
      const valBase = replay("val-base", active, "base", valRange, oldLabeler);
      const valCons = replay("val-conservative", active, "conservative", valRange, oldLabeler);
      const sealedBase = replay("sealed-base", active, "base", sealedRange, oldLabeler);

      // Decision 3. state_rule_patch: the incumbent's last applied table, rows by the old and by the new label.
      // allocation_config_patch: tables replayed day by day from an empty table, with the old and with the new config.
      const lastApplied = records.findLast((r) => r.type === "AllocationFrozen");
      const applied0: AllocationState = lastApplied?.type === "AllocationFrozen" ? lastApplied.payload.applied : EMPTY_ALLOCATION;
      const oldConfig = defs.allocationConfig(allocScope.configHash);
      const allowed: Record<string, MarketState[]> = {};
      for (const c of active) allowed[c.playbookId] = [...c.def.allowedStates];
      /** Tables by effective day: the one for nextTradingDay(t) uses the outcomes known at the close of t. */
      const replayTables = (read: ReplayRead, config: AllocationConfig): Map<IsoDate, AllocationState> => {
        const signals = read.records.filter((r) => r.type === "SignalEmitted");
        const filled = read.records.flatMap((r) => (r.type === "OutcomeSettled" && r.payload.status === "FILLED" ? [r] : []));
        const knownOn = (o: Outcome): IsoDate | null => o.touchedDates?.[1] ?? o.exit?.date ?? null;
        const out = new Map<IsoDate, AllocationState>();
        let table: AllocationState = EMPTY_ALLOCATION;
        for (const t of [...labelsOf(read).keys()].sort()) {
          const known = filled.filter((r) => { const k = knownOn(r.payload); return k !== null && k <= t; });
          const evidence = allocationEvidence([...signals, ...known], version, defs, new Map());
          table = nextAllocation(table, cellPosteriors(evidence, config), allowed, config);
          const D = store.nextTradingDay(t);
          if (D !== null) out.set(D, table);
        }
        return out;
      };
      type TableFor = (D: IsoDate) => AllocationState;
      const tablesFor = (read: ReplayRead): { incumbent: TableFor; challenger: TableFor } => {
        if (p.operator === "state_rule_patch") return { incumbent: () => applied0, challenger: () => applied0 };
        const before = replayTables(read, oldConfig), after = replayTables(read, applied.stored!.body as AllocationConfig);
        return { incumbent: (D) => before.get(D) ?? EMPTY_ALLOCATION, challenger: (D) => after.get(D) ?? EMPTY_ALLOCATION };
      };
      const newLabel = (D: IsoDate): MarketState => newLabeler.label(store.prevTradingDay(D) as IsoDate).state;
      /** Arm day scores over the decision days of `read`; a day with an unscored component is left out (as in the forward arms). */
      const armOf = (read: ReplayRead, tableFor: TableFor, stateFor: (D: IsoDate) => MarketState): Arm => {
        const days = new Map(read.days.map((d) => [`${d.playbookHash}|${d.decisionDate}`, d]));
        const scores: DailyScore[] = [], selected: string[] = [];
        for (const D of [...new Set(read.days.map((d) => d.decisionDate))].sort()) {
          const table = tableFor(D), state = stateFor(D);
          const components: { playbookId: string; share: number; day: PlaybookDayResult }[] = [];
          let ready = true;
          for (const c of active) {
            const share = sharesFor(table, c.playbookId, state);
            if (!(share > 0)) continue;
            const day = days.get(`${c.playbookHash}|${D}`);
            if (day === undefined) { ready = false; break; }
            components.push({ playbookId: c.playbookId, share, day: { status: day.status, score: day.score, selected: day.selected } });
          }
          if (!ready) continue;
          const result = armDayScore(components);
          if (result.status === "PENDING") continue;
          scores.push({ date: D, score: result.score, complete: result.status === "SCORED" });
          for (const c of components) selected.push(...c.day.selected);
        }
        return { scores, selected };
      };
      const arms = (read: ReplayRead, tablesFrom: ReplayRead = read) => {
        const labels = labelsOf(read), t = tablesFor(tablesFrom);
        return { incumbent: armOf(read, t.incumbent, (D) => stateOn(labels, D)), challenger: armOf(read, t.challenger, newLabel) };
      };
      const pairOf = (a: { incumbent: Arm; challenger: Arm }): Pair => ({ challenger: a.challenger.scores, incumbent: a.incumbent.scores });

      const valArms = arms(valBase);
      const val = pairOf(valArms);
      const sealed: Pair[] = [], roles: SealedAccessed["roles"] = [], sealedRanges: SealedAccessed["ranges"] = [];
      if (sealedRange !== null) {
        roles.push("SEALED");
        sealedRanges.push([sealedRange.start, sealedRange.last]);
        const pair = pairOf(arms(sealedBase));
        if (pair.challenger.length > 0 || pair.incumbent.length > 0) sealed.push(pair);
      }
      const { outcomes, violations } = outcomesOf(valBase);
      const challengerExposure = exposureOf(valArms.challenger.selected, outcomes), incumbentExposure = exposureOf(valArms.incumbent.selected, outcomes);
      const strip = (e: ExposureCounts & { signals: number }): ExposureCounts => ({ filled: e.filled, unfillable: e.unfillable, exitBlocked: e.exitBlocked });
      const screens = screenRelative({
        violations: violations(new Set(active.map((c) => c.playbookHash))), challenger: usable(val.challenger), incumbent: usable(val.incumbent),
        challengerExposure: strip(challengerExposure), incumbentExposure: strip(incumbentExposure),
      }, ruler.stats.screens);

      return {
        input: {
          val, valConservative: pairOf(arms(valCons, valBase)), sealed, trialIndex, neighborMeans: [], byState: byStateOf(val, labelsOf(valBase)), screens,
          valCounts: { days: val.challenger.length, signals: challengerExposure.signals, filled: challengerExposure.filled, unfillable: challengerExposure.unfillable },
        },
        sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles, ranges: sealedRanges, date: store.lastDate },
        ledgers,
      };
    },
  };
}

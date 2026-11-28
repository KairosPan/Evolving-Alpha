// One trading day of the forward shadow runner (design §11–§13, plan Task 12). stepDay is pure: given every earlier
// record and the day's ports it returns the events of that day's segment in a fixed order. The runner only writes them;
// verifyEvolution recomputes every segment from genesis with the same function.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES } from "#data/split.ts";
import { armDayScore } from "#evaluation/day-score.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { StateRules } from "#features/state-rules.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { GENESIS_HASH, chainHash, validateEvent } from "#ledger/ledger.ts";
import { LedgerValidationError } from "#ledger/schemas.ts";
import type {
  ArmDayScore, ArmRegistered, DefinitionStored, GateVerdict, HiddenReplayGranted, LedgerEvent, LedgerRecord, MarketState, Operator, Outcome, PlaybookDayScore,
  Proposal, ProposalDraft, ProposalSource, ScopeDef, Signal, VersionRegistered,
} from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { Registry } from "#playbooks/registry.ts";
import { toRegistrations } from "#playbooks/registry.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID, cashArm, literalArm, referenceArmRegistration } from "#replay/arms.ts";
import { activationScan, isWeeklyDay } from "#evolution/activation-scan.ts";
import {
  ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, RULE_ARM_ID, STATIC_ARM_ID, devReplayPriors, dynamicArmScores, freezeAllocation,
} from "#evolution/allocation-layer.ts";
import { riskPolicyOf } from "#evolution/config.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { challengerArmScores, challengerTables } from "#evolution/challenger-arms.ts";
import { buildInstruction, instructionHash } from "#evolution/execution-port.ts";
import type { ExecutionPort } from "#evolution/execution-port.ts";
import type { FactsSource } from "#evolution/facts.ts";
import { foldPending } from "#evolution/facts.ts";
import { advanceGates, foldInFlight } from "#evolution/gates.ts";
import type { InFlight } from "#evolution/gates.ts";
import { foldAllocationMode, foldFreezes, runMonitors } from "#evolution/monitor-wiring.ts";
import { buildProposal, expectedDaysOf, g0Decide } from "#evolution/proposals.ts";
import { applyOperator } from "#evolution/operators.ts";
import { EVIDENCE_FAILURE_NOTICE, errorName, evidenceReason, isEvidenceError } from "#evolution/evidence-errors.ts";
import { G1EvidenceFailure, SealedReuseError, grantFor, runG1, runG1Ablate } from "#evolution/replay-evidence.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { proposalLambda } from "#evolution/testability.ts";
import { trialIndex } from "#evolution/trials.ts";
import { LOCAL_PREFIX, VersionError, foldVersions, genesisVersion, isGlobalScope } from "#evolution/versions.ts";
import { labelsAsOfDay, labelsFor } from "#evolution/labels.ts";
import { recomputeInFlight, relabelEvents, rulerRevisionRecomputed } from "#evolution/recompute.ts";
import type { VersionIndex } from "#evolution/versions.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { buildWeeklyReport, isoWeekOf, renderWeeklyReport, reportPath } from "#evolution/weekly-report.ts";
import { agentPhaseNeeded, proposedAgentConfig } from "#evolution/agent-phase.ts";
import type { AgentPort } from "#evolution/agent-port.ts";
import { AWAITING_RECORDINGS, agentG1Evidence, agentInvalidations, archiveWaiting, isAgentProposal, ledgeredArchivePort } from "#evolution/agent-gates.ts";
import { AGENT_EVIDENCE_INVALIDATED, agentChallengerArmScores } from "#evolution/agent-scoring.ts";
import {
  PROPOSER_DRAFT_REJECTED, PROPOSER_NO_RECORDING, PROPOSER_RECORDING_CORRUPT, PROPOSER_REFUSALS, PROPOSER_TRIGGERED, ProposerError, checkRecording, ingestDrafts, llmRunEvent, proposerInputFor, triggerNoticeText,
} from "#evolution/proposer.ts";
import type { ProposerSetup, Recording } from "#evolution/proposer.ts";
import { buildArchive, searchArchive } from "#evolution/archive.ts";
import { RULER_REVISION, assertDevCaliber, assertSingleCaliber, calibrated, checkRulerInForce, devLedgerHeadInForce, revisionEvents } from "#evolution/revision.ts";
import type { RevisionSource } from "#evolution/revision.ts";
import { REVIVAL_NOT_EXPRESSIBLE, SCAN_SOURCE, isMonthlyDay, revivalScan, subtractionScan } from "#evolution/scans.ts";

export interface Ports {
  facts: FactsSource; replay: ReplayEvidencePort; execution: ExecutionPort; split: Split;
  nextTradingDay: (d: IsoDate) => IsoDate; prevTradingDay: (d: IsoDate) => IsoDate | null;
  decisionDayIndex: (d: IsoDate) => number; devLedger: readonly LedgerRecord[]; datasetHash: string;
  /**
   * Signals a compiled definition emits on the given (visible) signal days, for the testability λ of a proposal that changes
   * a playbook definition. Optional: stepDay throws if such a proposal reaches G0 without it.
   */
  visibleSignals?: (def: CompiledPlaybook, signalDays: readonly IsoDate[]) => readonly Signal[];
  /** Archived G1 evidence by proposal (verify reads it instead of replaying sealed data). Not used by stepDay. */
  g1Archive?: (proposalId: string) => G1Evidence | null;
  /**
   * A labeler over the day's store with the given state rules, for the challenger arm of a state_rule_patch (E4 Task 6).
   * Optional: stepDay throws if such a proposal needs a label without it.
   */
  labelerFor?: (rules: StateRules) => StateLabeler;
  /**
   * The LLM proposer's recordings (E4 Task 11). Optional: without it stepDay runs no proposer step at all. stepDay only
   * looks recordings up; it never starts a run.
   */
  proposer?: ProposerSetup;
  /**
   * E5 Task 9: the namespace's agent recordings (<namespace>/llm), for the G1 of an agent-scope proposal. stepDay reads only
   * those the ledger names (ledgeredArchivePort). Required once such a proposal is in G1.
   */
  agents?: AgentPort;
  /** E5 Task 9: outcomes of the given signals settled under the conservative profile (agent G1's conservative cost). */
  conservativeOutcomes?: (signals: readonly Signal[]) => ReadonlyMap<string, Outcome>;
  /**
   * §8.7: settles and scores the forward history again under the day's ruler (revision.ts). Required only on the first runner
   * day after a RulerRevised that changes r1.
   */
  revision?: RevisionSource;
}

/**
 * The weekly report text as of the end of `date`'s segment minus the WeeklyReportWritten event itself: `records` is every
 * record before that event. The runner writes this text to `<namespace>/reports/<isoWeek>.md`; stepDay records its sha256.
 */
export function weeklyReportText(records: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, ports: Ports): string {
  // §8.7: the report reads the caliber of the ruler the day ran under (a no-op on stepDay's own view).
  return renderWeeklyReport(buildWeeklyReport(calibrated(records, config.rulerHash), isoWeekOf(date), { ruler: config.ruler, stats: config.ruler.stats, split: ports.split, prevTradingDay: ports.prevTradingDay }));
}

export { EVIDENCE_FAILURE_NOTICE };
export const DEV_LEDGER_NOTICE = "DEV_LEDGER", G1_EVIDENCE_NOTICE = "G1_EVIDENCE";
/** The notice that opens a human proposal's manual segment (`propose`, E4 Task 13); text: canonicalJson({ by, proposalId }). */
export const HUMAN_PROPOSAL = "HUMAN_PROPOSAL";

/** G1 routes by operator (E4 Task 5): a playbook-scope change is local evidence, a state-rule or allocation change global. */
const LOCAL_G1: ReadonlySet<Operator> = new Set<Operator>([
  "param_patch", "predicate_add", "predicate_remove", "allowed_states_patch", "exit_policy_patch", "playbook_retire", "ablate",
]);
const GLOBAL_G1: ReadonlySet<Operator> = new Set<Operator>(["state_rule_patch", "allocation_config_patch"]);

/** Head of a development ledger as the genesis records it; "none" without one. */
export function devLedgerHead(devLedger: readonly LedgerRecord[]): string {
  return devLedger.at(-1)?.hash ?? "none";
}

/** The development-ledger head pinned by the genesis segment. */
export function pinnedDevLedgerHead(records: readonly LedgerRecord[]): string {
  const n = records.find((r) => r.type === "Notice" && r.payload.code === DEV_LEDGER_NOTICE);
  if (n?.type !== "Notice") throw new StepDayError("the genesis segment pins no development ledger");
  return n.payload.text;
}

export class StepDayError extends Error {}

/** The r1-e4 and r1-e5 hashes every evolution SegmentStarted binds (final review I2; r1-e5 null while unsigned). */
export function addendaHashes(config: Pick<EvolutionConfig, "addendum4Hash" | "addendum5Hash">): { addendum4Hash: string; addendum5Hash: string | null } {
  return { addendum4Hash: config.addendum4Hash, addendum5Hash: config.addendum5Hash };
}


const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Calendar months from the genesis month to the month of `date` (0 in the genesis month): the subtraction scan's turn. */
export function monthOrdinal(genesisDate: IsoDate, date: IsoDate): number {
  const m = (d: IsoDate): number => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
  return m(date) - m(genesisDate);
}

/** State rules a genesis can store by version (the body is needed for DefinitionStored). */
const KNOWN_STATE_RULES: readonly StateRules[] = [STATE_RULES_V1];

/**
 * The genesis segment: SegmentStarted, DefinitionStored + PlaybookRegistered per playbook of the batch, the state rules and
 * the allocation config as DefinitionStored, VersionRegistered{GENESIS} and every ArmRegistered. Every compiled playbook
 * is a `shadow` scope; the agent scope is null. Not in the plan's signature: `datasetHash` names the store as of the init
 * day, and `devLedgerHead` pins the development ledger (a Notice right after SegmentStarted) that every later day must use.
 * The SegmentStarted date is `effectiveDate`, the init day. `stateRules` (E4 Task 7) gives the body of rules outside the
 * known set (a ledger that starts on promoted rules); its version must be `stateRuleVersion`.
 */
export function genesisEvents(i: {
  registry: Registry; lock: PlaybookLock; config: EvolutionConfig; effectiveDate: IsoDate; stateRuleVersion: string; datasetHash: string;
  devLedgerHead: string; stateRules?: StateRules;
}): LedgerEvent[] {
  const { registry, lock, config, effectiveDate } = i;
  if (lock.batchId !== registry.batchId || lock.batchHash !== registry.batchHash) throw new StepDayError(`lock ${lock.batchId} does not belong to batch ${registry.batchId}`);
  if (lock.stateRulesVersion !== i.stateRuleVersion) throw new StepDayError(`lock state rules ${lock.stateRulesVersion} differ from ${i.stateRuleVersion}`);
  const rules = [...(i.stateRules === undefined ? [] : [i.stateRules]), ...KNOWN_STATE_RULES].find((r) => stateRulesVersion(r) === i.stateRuleVersion);
  if (rules === undefined) throw new StepDayError(`unknown state rules version ${i.stateRuleVersion}`);
  const locked = new Map(lock.playbooks.map((p) => [p.playbookId, p.playbookHash]));

  const events: LedgerEvent[] = [{
    type: "SegmentStarted",
    payload: {
      date: effectiveDate, rulerHash: config.rulerHash, addendumHash: config.addendumHash, ...addendaHashes(config), datasetHash: i.datasetHash,
      stateRuleVersion: i.stateRuleVersion, env: "shadow",
    },
  }, { type: "Notice", payload: { date: effectiveDate, level: "INFO", code: DEV_LEDGER_NOTICE, text: i.devLedgerHead } }];
  const scopes: Record<string, ScopeDef> = {};
  const registrations = toRegistrations(registry);
  registry.entries.forEach((e, k) => {
    const reg = registrations[k]!;
    if (locked.get(reg.playbookId) !== reg.playbookHash) throw new StepDayError(`playbook ${reg.playbookId} is not frozen by the lock`);
    events.push({ type: "DefinitionStored", payload: { defHash: reg.playbookHash, kind: "playbook", body: structuredClone(e.def) } });
    events.push({ type: "PlaybookRegistered", payload: reg });
    if (e.compiled !== null) scopes[`${LOCAL_PREFIX}${reg.playbookId}`] = { kind: "playbook", playbookId: reg.playbookId, playbookHash: reg.playbookHash, status: "shadow" };
  });
  const allocHash = defHashOf("allocation_config", config.allocation);
  events.push({ type: "DefinitionStored", payload: { defHash: defHashOf("state_rules", rules), kind: "state_rules", body: structuredClone(rules) } });
  events.push({ type: "DefinitionStored", payload: { defHash: allocHash, kind: "allocation_config", body: structuredClone(config.allocation) } });
  scopes.state_rules = { kind: "state_rules", ruleVersion: i.stateRuleVersion };
  scopes.allocation_config = { kind: "allocation_config", configHash: allocHash };
  scopes.agent = { kind: "agent", configHash: null };
  events.push({ type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: config.rulerHash, riskPolicyVersion: config.addendum.riskPolicyVersion, effectiveDate }) });
  const arms: ArmRegistered[] = [
    cashArm().registration, literalArm(registry).registration, referenceArmRegistration(config.ruler.referenceHoldDays),
    { armId: INCUMBENT_ARM_ID, kind: "INCUMBENT", shares: [], holdDays: null },
    { armId: ADAPTIVE_ARM_ID, kind: "ADAPTIVE", shares: [], holdDays: null },
    { armId: STATIC_ARM_ID, kind: "STATIC", shares: [], holdDays: null },
  ];
  for (const a of arms) events.push({ type: "ArmRegistered", payload: a });
  return events;
}

/**
 * The new playbook definition of a proposal. A definition the ledger does not store yet (a proposal's body is stored only
 * once it is promoted) is rebuilt by applying the proposal's diff to its base version; the result must have the proposal's
 * hash. A retirement keeps the current definition.
 */
export function proposalPlaybook(p: Proposal, versions: VersionIndex, defs: DefinitionLibrary, ruler: EvolutionConfig["ruler"]): CompiledPlaybook {
  const nd = p.newDef;
  if (nd.kind !== "playbook") throw new StepDayError(`proposal ${p.proposalId} does not change a playbook`);
  if (defs.has(nd.playbookHash)) return defs.playbook(nd.playbookHash);
  const base = versions.versions.find((v) => v.versionId === p.baseVersionId);
  if (base === undefined) throw new StepDayError(`proposal ${p.proposalId}: base version ${p.baseVersionId} is not on the ledger`);
  const applied = applyOperator(p, base, defs, ruler);
  if (applied.stored === null || applied.newDef.kind !== "playbook" || applied.newDef.playbookHash !== nd.playbookHash) {
    throw new StepDayError(`proposal ${p.proposalId}: its diff does not rebuild ${nd.playbookHash}`);
  }
  const c = compilePlaybook(applied.stored.body as PlaybookDef, ruler);
  if (c.playbookHash !== nd.playbookHash) throw new StepDayError(`proposal ${p.proposalId}: the rebuilt definition hashes to ${c.playbookHash}`);
  return c;
}

/**
 * Definitions that emit signals on a day (Task 4): every playbook scope of the version in force, whatever its status,
 * plus the new definition of each in-flight playbook proposal; deduplicated and ordered by playbookHash. `resolve` gives
 * the definition of a proposal's new hash when `defs` does not store it (default: `defs`, which throws). `replaced` (E4
 * Task 6) gives the definition a local proposal in OBSERVATION replaced; it keeps emitting so the observation period can
 * pair new against old (stored, so `defs` resolves it).
 */
export function emittingDefinitions(version: VersionRegistered, inflight: readonly InFlight[], defs: DefinitionLibrary,
  resolve: (p: Proposal) => CompiledPlaybook = (p) => defs.playbook((p.newDef as Extract<ScopeDef, { kind: "playbook" }>).playbookHash),
  replaced?: (p: Proposal) => string | null, former: readonly string[] = []): CompiledPlaybook[] {
  const out = new Map<string, () => CompiledPlaybook>();
  for (const d of Object.values(version.scopes)) if (d.kind === "playbook") out.set(d.playbookHash, () => defs.playbook(d.playbookHash));
  for (const f of inflight) {
    const nd = f.proposal.newDef;
    if (f.phase !== "DONE" && nd.kind === "playbook" && !out.has(nd.playbookHash)) out.set(nd.playbookHash, () => resolve(f.proposal));
    const old = f.phase === "OBSERVATION" && replaced !== undefined ? replaced(f.proposal) : null;
    if (old !== null && !out.has(old)) out.set(old, () => defs.playbook(old));
  }
  // Decision 13 (E4 Task 13): a definition a scope held earlier keeps settling in shadow after its proposal is DONE, so
  // the revival scan can see it recover. Every such definition is stored (genesis or promotion).
  for (const h of former) if (!out.has(h)) out.set(h, () => defs.playbook(h));
  return [...out.keys()].sort(cmp).map((h) => out.get(h)!());
}

/**
 * Playbook hashes held by any scope in a version registered up to `inForce` (ledger order) that `inForce` no longer holds:
 * replaced or rolled-back definitions, which keep shadow-emitting (decision 13). Sorted.
 */
export function formerDefinitions(versions: VersionIndex, inForce: VersionRegistered): string[] {
  const at = versions.versions.findIndex((v) => v.versionId === inForce.versionId);
  const held = new Set<string>();
  for (const v of at < 0 ? [] : versions.versions.slice(0, at + 1)) for (const d of Object.values(v.scopes)) if (d.kind === "playbook") held.add(d.playbookHash);
  for (const d of Object.values(inForce.scopes)) if (d.kind === "playbook") held.delete(d.playbookHash);
  return [...held].sort(cmp);
}

/** Records as the writer will chain them after `prior` (same seq, prevHash and hash), so in-day folds see real hashes. */
class DayChain {
  readonly records: LedgerRecord[];
  readonly events: LedgerEvent[] = [];
  #head: string;
  #seq: number;
  /** `tip`: the last record of the whole ledger, when `prior` is a filtered view of it (§8.7 caliber view). */
  constructor(prior: readonly LedgerRecord[], tip: LedgerRecord | undefined = prior[prior.length - 1]) {
    this.records = [...prior];
    const last = tip;
    this.#head = last?.hash ?? GENESIS_HASH;
    this.#seq = last?.seq ?? 0;
  }
  get head(): string {
    return this.#head;
  }
  push(...events: LedgerEvent[]): void {
    for (const e of events) {
      validateEvent(e);
      const seq = this.#seq + 1;
      const hash = chainHash(this.#head, seq, e);
      this.records.push({ type: e.type, payload: structuredClone(e.payload), seq, prevHash: this.#head, hash } as LedgerRecord);
      this.events.push(e);
      this.#seq = seq;
      this.#head = hash;
    }
  }
}

function playbookHashes(version: VersionRegistered): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of Object.values(version.scopes)) if (d.kind === "playbook") out.set(d.playbookId, d.playbookHash);
  return out;
}

/**
 * Cash and literal arm day scores for every decision day D ≤ date whose previous trading day was a runner day (has a
 * MarketStateLabeled) and that the arm has not been scored for. Cash scores 0 without components; the literal arm takes its
 * registered shares in the state of prevTradingDay(D) and the day score of the genesis hash of each playbook, and waits until
 * every component with a positive share is scored. Only registered arms are scored.
 */
function fixedArmScores(records: readonly LedgerRecord[], newDays: readonly PlaybookDayScore[], labels: ReadonlyMap<IsoDate, MarketState>,
  date: IsoDate, ports: Ports, profile: EvolutionConfig["profile"]): ArmDayScore[] {
  const registered = new Map<string, ArmRegistered>();
  const done = new Set<string>();
  const days = new Map<string, PlaybookDayScore>();
  for (const r of records) {
    if (r.type === "ArmRegistered") registered.set(r.payload.armId, r.payload);
    else if (r.type === "ArmDayScored") done.add(`${r.payload.armId}|${r.payload.decisionDate}`);
    else if (r.type === "PlaybookDayScored") days.set(`${r.payload.playbookHash}|${r.payload.decisionDate}`, r.payload);
  }
  for (const d of newDays) days.set(`${d.playbookHash}|${d.decisionDate}`, d);
  const versions = foldVersions(records);
  const out: ArmDayScore[] = [];
  for (const t of [...labels.keys()].sort(cmp)) {
    const D = ports.nextTradingDay(t);
    if (D > date) continue;
    const state = labels.get(t)!;
    if (registered.get(CASH_ARM_ID)?.kind === "CASH" && !done.has(`${CASH_ARM_ID}|${D}`)) {
      out.push({ armId: CASH_ARM_ID, decisionDate: D, profile, state, status: "SCORED", score: 0, components: [] });
    }
    const literal = registered.get(LITERAL_ARM_ID);
    if (literal?.kind !== "LITERAL" || done.has(`${LITERAL_ARM_ID}|${D}`)) continue;
    // Final review I1: the literal arm is the north-star control (§13.1), so it scores the genesis definitions (version 0),
    // which keep shadow-emitting after any promotion (decision 13), never the evolved hash in force on t.
    const hashes = playbookHashes(versions.versions[0]!);
    const components: { playbookId: string; share: number; day: PlaybookDayScore }[] = [];
    let ready = true;
    for (const row of literal.shares.filter((s) => s.state === state && s.share > 0)) {
      const hash = hashes.get(row.playbookId);
      if (hash === undefined) throw new StepDayError(`literal arm: ${row.playbookId} has no playbook scope on ${t}`);
      const day = days.get(`${hash}|${D}`);
      if (day === undefined) { ready = false; break; }
      components.push({ playbookId: row.playbookId, share: row.share, day });
    }
    if (!ready) continue;
    const result = armDayScore(components);
    if (result.status === "PENDING") throw new StepDayError(`literal arm on ${D} is pending although every component is scored`);
    out.push({
      armId: LITERAL_ARM_ID, decisionDate: D, profile, state, status: result.status, score: result.score,
      components: components.map((c) => ({ playbookId: c.playbookId, share: c.share, score: c.day.score })),
    });
  }
  return out;
}

/**
 * The DefinitionStored a promotion of `p` must write: its diff applied to its base version (stored body, hash checked),
 * or null when the new definition is already stored or the change only sets a status (activate, retire).
 */
export function promotedDefinition(p: Proposal, versions: VersionIndex, defs: DefinitionLibrary, ruler: EvolutionConfig["ruler"]): DefinitionStored | null {
  const base = versions.versions.find((v) => v.versionId === p.baseVersionId);
  if (base === undefined) throw new StepDayError(`proposal ${p.proposalId}: base version ${p.baseVersionId} is not on the ledger`);
  const applied = applyOperator(p, base, defs, ruler);
  if (canonicalJson(applied.newDef) !== canonicalJson(p.newDef)) throw new StepDayError(`proposal ${p.proposalId}: its diff no longer rebuilds its new definition`);
  if (applied.stored === null || defs.has(applied.stored.defHash)) return null;
  return structuredClone(applied.stored);
}

/**
 * State rules by version for a challenger labeler: stored, or the new rules of an in-flight state_rule_patch, rebuilt from
 * its diff on its base version (a proposal's body is stored only once promoted).
 */
function stateRulesFor(ruleVersion: string, records: readonly LedgerRecord[], inflight: readonly InFlight[], versions: VersionIndex,
  defs: DefinitionLibrary, ruler: EvolutionConfig["ruler"]): StateRules {
  for (const r of records) {
    if (r.type === "DefinitionStored" && r.payload.kind === "state_rules" && stateRulesVersion(r.payload.body as StateRules) === ruleVersion) return r.payload.body as StateRules;
  }
  const f = inflight.find((x) => x.proposal.newDef.kind === "state_rules" && x.proposal.newDef.ruleVersion === ruleVersion);
  const base = f === undefined ? undefined : versions.versions.find((v) => v.versionId === f.proposal.baseVersionId);
  if (f === undefined || base === undefined) throw new StepDayError(`state rules ${ruleVersion} are neither stored nor proposed in flight`);
  const body = applyOperator(f.proposal, base, defs, ruler).stored?.body as StateRules | undefined;
  if (body === undefined || stateRulesVersion(body) !== ruleVersion) throw new StepDayError(`proposal ${f.proposal.proposalId}: its diff does not rebuild state rules ${ruleVersion}`);
  return body;
}

/**
 * Testability λ of a proposal in G0 over the visible days of the development ledger plus `records` (testability.ts).
 * Signal days come from SignalEmitted, else the calendar; a definition the ledgers do not hold is emitted by
 * `ports.visibleSignals`.
 */
export function g0Lambda(q: Proposal, i: { version: VersionRegistered; defs: DefinitionLibrary; ruler: EvolutionConfig["ruler"]; records: readonly LedgerRecord[]; ports: Ports }): number {
  const { ports } = i, records = [...ports.devLedger, ...i.records];
  const signalDay = new Map<IsoDate, IsoDate>();
  for (const r of records) if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) signalDay.set(r.payload.decisionDate, r.payload.signalDate);
  return proposalLambda(q, {
    version: i.version, defs: i.defs, ruler: i.ruler, records, split: ports.split,
    signalDayOf: (d) => signalDay.get(d) ?? ports.prevTradingDay(d),
    signalsOf: (def, days) => {
      if (ports.visibleSignals === undefined) throw new StepDayError(`proposal ${q.proposalId}: no visibleSignals port to estimate testability`);
      return ports.visibleSignals(def, days);
    },
  });
}

/**
 * One trading day, events in this fixed order:
 * 1. SegmentStarted. Then (E4 Task 7, recompute.ts) a MarketStateLabeled under the rules in force for every earlier runner
 *    day not yet labelled with them (after a state_rules promotion or rollback), and an EvidenceRecomputed per in-flight
 *    local or agent-scope proposal for each global Promotion or Rollback taking effect since the last runner day, then an
 *    AGENT_EVIDENCE_INVALIDATED notice per agent-scope proposal with invalidated days (E5 Task 9, agentInvalidations).
 * 2. MarketStateLabeled (the rules in force label the day, through `ports.labelerFor` when given); SignalEmitted,
 *    SignalRejected; OutcomeSettled; PlaybookDayScored; ArmDayScored of the reference pool, cash and literal arms, then
 *    the three dynamic arms (only registered arms), then the challenger arm of each global proposal in G2 / OBSERVATION
 *    (challenger-arms.ts), then that of each agent-scope proposal in G2 / OBSERVATION (agent-scoring.ts, E5 Task 9). Arms
 *    read each signal day with the rules in force on it; the allocation tables and the challenger series read the labels
 *    of the rules in force today.
 * 3. runMonitors (each action right after its MonitorChecked).
 * 4. advanceGates, with freeze flags from foldFreezes after step 3.
 * 5. Unless the slow loop is frozen: G0 for proposals in G0, G1 for proposals in G1 (a NO_REPLAY proposal never has one:
 *    its G0 PASS goes straight to G2; HiddenReplayGranted for a local or
 *    global change, SealedAccessed, GateVerdict — runG1Ablate for an ablate, runG1 otherwise — then a G1_EVIDENCE Notice
 *    with the replay-ledger heads; a local change whose scope definition moved since p.baseVersionId gets G1 VETO
 *    BASE_MOVED instead; an agent-scope change (E5 Task 9, decision 6) gets G1 CONTINUE AWAITING_RECORDINGS, trial index
 *    null, while archive reviews are missing, then the grant, agentG1Evidence through `ports.replay.agentEvidence` and
 *    runG1 / runG1Ablate like the rest), and
 *    on the weekly day the activation scan (ProposalSubmitted, then its G0); then (5a, E4 Task 13) on the weekly day the
 *    revival scan (its REVIVAL_NOT_EXPRESSIBLE notices, each text once per ledger, then its drafts) and on the last trading
 *    day of the month the subtraction scan (monthOrdinal: months since the genesis month), each draft built with its
 *    SCAN_SOURCE and sent through G0; then the LLM proposer step (5b, only with `ports.proposer`). With GATES frozen, G0/G1
 *    write PAUSED and neither the scans nor the proposer run.
 * 6. AllocationFrozen, effective nextTradingDay(date); then a ChallengerTableFrozen for each allocation_config_patch in
 *    G2 / OBSERVATION. On the last trading day of the ISO week, WeeklyReportWritten (the sha256 of weeklyReportText).
 * 7. ExecutionRef for the day's budget instruction — unless the day needs an agent phase (agentPhaseNeeded: the agent layer
 *    is on today or an agent-scope proposal is in G1/G2; E5 decision 2): then the agent segment (stepAgentPhase) writes the
 *    final instruction and its ExecutionRef.
 * Throws if `date` is not after the last runner day in `prior`.
 */
export function stepDay(ledger: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, ports: Ports): LedgerEvent[] {
  // §8.7: the config must run the ruler chain the ledger has in force (a pending RulerRevised's `to` from its effective day);
  // every fold below reads only the scoring records of that chain's r1 (revision.ts).
  const revision = checkRulerInForce(ledger, date, config);
  const prior = calibrated(ledger, config.rulerHash);
  const lastStarted = prior.findLast((r) => r.type === "SegmentStarted");
  if (lastStarted === undefined) throw new StepDayError("stepDay needs the genesis segment first");
  if (lastStarted.type === "SegmentStarted" && lastStarted.payload.date >= date) {
    throw new StepDayError(`stepDay: ${date} is not after the last segment ${lastStarted.payload.date}`);
  }
  const genesisDate = (prior.find((r) => r.type === "SegmentStarted") as Extract<LedgerRecord, { type: "SegmentStarted" }>).payload.date;
  // The development ledger in force: the genesis pin, or the DEV replay a RulerRevised pinned (§8.7 fix I1); after an r1
  // revision it must be of the day's caliber (from the genesis on), since priors, scans and λ concatenate it with the forward view.
  const pinned = devLedgerHeadInForce(ledger, DEV_LEDGER_NOTICE), given = devLedgerHead(ports.devLedger);
  if (pinned !== given) throw new StepDayError(`the development ledger ends at ${given}, the ledger pins ${pinned}`);
  assertDevCaliber(ports.devLedger, config.rulerHash);
  const stats = config.ruler.stats;
  let defs = foldDefinitions(prior, config.ruler);
  const priorVersions = foldVersions(prior);
  const today = priorVersions.at(date);
  const stateScope = today.scopes.state_rules;
  if (stateScope === undefined || stateScope.kind !== "state_rules") throw new VersionError(`no state_rules scope in force on ${date}`);
  const chain = new DayChain(prior, ledger[ledger.length - 1]);
  // The lane of agent-scope proposals (E5 decision 5): with a signed r1-e5, builders and G0 decide it on the ledger, the
  // split and the addendum; without one it is NO_REPLAY on both sides.
  const agentLane = (): { agent?: { split: Split; addendum5: NonNullable<EvolutionConfig["addendum5"]> } } =>
    (config.addendum5 === null ? {} : { agent: { split: ports.split, addendum5: config.addendum5 } });
  const agentContext = (): { agent?: { records: readonly LedgerRecord[]; split: Split; addendum5: NonNullable<EvolutionConfig["addendum5"]> } } =>
    (config.addendum5 === null ? {} : { agent: { records: chain.records, split: ports.split, addendum5: config.addendum5 } });

  // 1.
  chain.push({
    type: "SegmentStarted",
    payload: { date, rulerHash: config.rulerHash, addendumHash: config.addendumHash, ...addendaHashes(config), datasetHash: ports.datasetHash, stateRuleVersion: stateScope.ruleVersion, env: "shadow" },
  });
  const inflightBefore = foldInFlight(prior);
  const labelers = new Map<string, StateLabeler>();
  const labelerFor = (ruleVersion: string): StateLabeler => {
    let l = labelers.get(ruleVersion);
    if (l === undefined) {
      if (ports.labelerFor === undefined) throw new StepDayError(`no labelerFor port to label with state rules ${ruleVersion}`);
      l = ports.labelerFor(stateRulesFor(ruleVersion, prior, inflightBefore, priorVersions, defs, config.ruler));
      labelers.set(ruleVersion, l);
    }
    return l;
  };
  // 1b. Relabel and recompute after a global change (E4 Task 7): the rules in force label every earlier runner day, then
  // each global Promotion / Rollback that took effect since the last runner day recomputes the in-flight local evidence.
  const inForce = stateScope.ruleVersion, lastRunnerDay = lastStarted.payload.date;
  const labelledDays = new Set(prior.flatMap((r) => (r.type === "MarketStateLabeled" ? [r.payload.date] : [])));
  if (labelsFor(prior, inForce).size < labelledDays.size) {
    chain.push(...relabelEvents(prior, inForce, labelerFor(inForce), lastRunnerDay).map((payload): LedgerEvent => ({ type: "MarketStateLabeled", payload })));
  }
  const k = config.ruler.slotsPerPlaybook;
  for (const r of prior) {
    if ((r.type === "Promotion" || r.type === "Rollback") && isGlobalScope(r.payload.scope) && r.payload.effectiveDate > lastRunnerDay && r.payload.effectiveDate <= date) {
      // E5 Task 9: the decision days of an in-flight agent-scope proposal whose batch changed without a recording, computed
      // once, counted in its EvidenceRecomputed and listed after them (agentPair reads them as incomplete).
      const invalid = agentInvalidations(chain.records, r.payload, k);
      chain.push(...recomputeInFlight(chain.records, r.payload, date, k, invalid).map((payload): LedgerEvent => ({ type: "EvidenceRecomputed", payload })));
      for (const x of invalid) {
        if (x.invalidDays.length > 0) chain.push({ type: "Notice", payload: { date, level: "INFO", code: AGENT_EVIDENCE_INVALIDATED, text: canonicalJson(x) } });
      }
    }
  }
  // 1c. §8.7: the first segment after a RulerRevised that changes r1 recomputes every forward settlement and day score under
  // it (revision records; the old ones stay on the ledger, outside this view). One that changes only addenda writes the notice.
  const rulerRevised = revision !== null && lastStarted.payload.rulerHash !== config.rulerHash;
  if (revision !== null) {
    if (rulerRevised) {
      if (ports.revision === undefined) throw new StepDayError(`${date}: the ruler revision to ${config.rulerHash} needs the revision port`);
      chain.push(...revisionEvents(ledger, date, config, revision, ports.revision));
    } else {
      chain.push({ type: "Notice", payload: { date, level: "INFO", code: RULER_REVISION, text: canonicalJson({ from: revision.from.rulerHash, to: revision.to.rulerHash, signals: 0, outcomes: 0, playbookDays: 0, referenceDays: 0 }) } });
    }
  }
  // The records as of the end of step 1: prior, plus any relabel and revision records (folds of step 2 read these).
  const settledSoFar = [...chain.records];

  // 2. Facts. The previous day's emitting set is the one of the runner day before (only if it was a runner day).
  const resolve = (p: Proposal): CompiledPlaybook => proposalPlaybook(p, priorVersions, defs, config.ruler);
  const replaced = (p: Proposal): string | null => {
    const b = priorVersions.versions.find((v) => v.versionId === p.baseVersionId)?.scopes[p.scope];
    return b?.kind === "playbook" ? b.playbookHash : null;
  };
  const emitting = emittingDefinitions(today, inflightBefore, defs, resolve, replaced, formerDefinitions(priorVersions, today));
  const prevDay = ports.prevTradingDay(date);
  let prevEmitting: CompiledPlaybook[] = [];
  if (prevDay !== null && prior.some((r) => r.type === "MarketStateLabeled" && r.payload.date === prevDay)) {
    // The first SegmentStarted of prevDay: its main segment (an agent segment of the same date follows it, E5 Task 7).
    const at = prior.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === prevDay);
    const prevVersion = priorVersions.at(prevDay);
    prevEmitting = emittingDefinitions(prevVersion, foldInFlight(prior.slice(0, at)), defs, resolve, replaced, formerDefinitions(priorVersions, prevVersion));
  }
  // The rules in force label the day (the facts source's own labeler when no labelerFor port is given).
  const facts = ports.facts.factsFor(date, emitting, foldPending(settledSoFar, ports.nextTradingDay), prevEmitting, ports.labelerFor === undefined ? undefined : labelerFor(inForce));
  if (facts.label.ruleVersion !== stateScope.ruleVersion) {
    throw new StepDayError(`the labeler uses ${facts.label.ruleVersion}, the version in force has ${stateScope.ruleVersion}`);
  }
  chain.push({ type: "MarketStateLabeled", payload: { date, state: facts.label.state, candidate: facts.label.candidate, ruleVersion: facts.label.ruleVersion } });
  chain.push(...facts.signals.map((payload): LedgerEvent => ({ type: "SignalEmitted", payload })));
  chain.push(...facts.rejected.map((payload): LedgerEvent => ({ type: "SignalRejected", payload })));
  chain.push(...facts.outcomes.map((payload): LedgerEvent => ({ type: "OutcomeSettled", payload })));
  chain.push(...facts.playbookDays.map((payload): LedgerEvent => ({ type: "PlaybookDayScored", payload })));

  const registered = new Set(prior.flatMap((r) => (r.type === "ArmRegistered" ? [r.payload.armId] : [])));
  // Reference days: only decision dates after the genesis (nothing before it is written, nothing after it ages out).
  if (registered.has(REFERENCE_ARM_ID)) chain.push(...facts.referenceDays.filter((d) => d.decisionDate > genesisDate).map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
  // Arms read each signal day t with the rules in force on t (what was executed); without today's.
  const labels: Map<IsoDate, MarketState> = labelsAsOfDay(chain.records, foldVersions(chain.records));
  labels.delete(date);
  chain.push(...fixedArmScores(settledSoFar, facts.playbookDays, labels, date, ports, config.profile).map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
  labels.set(date, facts.label.state);
  const dynamic = dynamicArmScores(settledSoFar, facts.playbookDays, labels, priorVersions, ports.prevTradingDay, config.profile,
    { k: config.ruler.slotsPerPlaybook, newOutcomes: facts.outcomes });
  // arm:rule (E5 Task 6) needs no registration: dynamicArmScores writes it only on agent-on days unless it is registered.
  chain.push(...dynamic.filter((a) => registered.has(a.armId) || a.armId === RULE_ARM_ID).map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
  // Challenger arms of global proposals in G2 / OBSERVATION (own arm ids; nothing live reads them).
  // Final review C1: a challenger arm that cannot be scored (a bad definition throws while it labels or scores) is not
  // scored today; advanceGates ends that proposal (G2 REJECT / OBSERVATION ROLLBACK, EVIDENCE_ERROR) instead of the day.
  const evidenceFailed = new Set<string>();
  const armsOf = (f: InFlight, score: () => ArmDayScore[]): void => {
    try {
      chain.push(...score().map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
    } catch (e) {
      if (!isEvidenceError(e)) throw e;
      evidenceFailed.add(f.proposal.proposalId);
    }
  };
  for (const f of inflightBefore) {
    armsOf(f, () => challengerArmScores(chain.records, f, [], labelerFor, ports.prevTradingDay, config.profile));
  }
  // E5 Task 9: the arm of each agent-scope proposal in G2 / OBSERVATION (the challenger's, or in OBSERVATION the replaced
  // configuration's), scored like arm:incumbent; nothing live reads it.
  for (const f of inflightBefore) {
    if (!isAgentProposal(f.proposal) || (f.phase !== "G2" && f.phase !== "OBSERVATION")) continue;
    armsOf(f, () => agentChallengerArmScores(chain.records, f.proposal.proposalId, facts.playbookDays, labels, priorVersions, ports.prevTradingDay, config.profile,
      { k, newOutcomes: facts.outcomes }));
  }

  // 2b. §8.7: each in-flight proposal with forward evidence continues on the revision (its arms were rescored above).
  if (rulerRevised) chain.push(...rulerRevisionRecomputed(chain.records, date, foldVersions(chain.records).at(date).versionId, inForce).map((payload): LedgerEvent => ({ type: "EvidenceRecomputed", payload })));

  // 3.
  // §8.7 fix I2: on the effective day of an r1 revision, a trigger on a decision day scored before the revision is
  // historical (Notice only); only days first scored from today act.
  const historical = rulerRevised
    ? new Set(ledger.flatMap((r) => (r.type === "ArmDayScored" || r.type === "PlaybookDayScored" ? [r.payload.decisionDate] : [])))
    : undefined;
  chain.push(...runMonitors({
    records: chain.records, versions: foldVersions(chain.records), stats, date, nextTradingDay: ports.nextTradingDay,
    prevTradingDay: ports.prevTradingDay, port: ports.execution, decisionDayIndex: ports.decisionDayIndex,
    ...(historical === undefined ? {} : { historical }),
  }));

  // 4.
  const freezes = foldFreezes(chain.records);
  chain.push(...advanceGates({
    records: chain.records, versions: foldVersions(chain.records), stats, date, nextTradingDay: ports.nextTradingDay,
    gatesPaused: freezes.gates, promotionsPaused: freezes.promotions, slowLoopFrozen: freezes.slowLoop,
    definitionFor: (p) => promotedDefinition(p, priorVersions, defs, config.ruler),
    agentConfigFor: (p) => proposedAgentConfig(p, priorVersions, defs, config.ruler),
    evidenceFailed,
  }));
  // A promotion stored its new definition: later steps (G0, the allocation tables, tomorrow's emitters) resolve it.
  defs = foldDefinitions(chain.records, config.ruler);

  // 5.
  if (!freezes.slowLoop) {
    const allocHashOf = (v: VersionRegistered): string => {
      const s = v.scopes.allocation_config;
      if (s === undefined || s.kind !== "allocation_config") throw new VersionError("no allocation_config scope");
      return s.configHash;
    };
    const g0 = (p: Proposal): void => {
      if (freezes.gates) {
        chain.push({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G0", date, outcome: "PAUSED", reasons: ["GATES_PAUSED"], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } });
        return;
      }
      const version = foldVersions(chain.records).current();
      const verdict = g0Decide(p, {
        version, defs, records: chain.records, stats, ruler: config.ruler, riskPolicy: riskPolicyOf(config.addendum.riskPolicyVersion),
        addendum4: config.addendum4, decisionDayIndex: ports.decisionDayIndex, ...agentLane(),
        agentUnsigned: config.addendum5 === null,
        testability: (q) => ({ expectedDays: expectedDaysOf(g0Lambda(q, { version, defs, ruler: config.ruler, records: chain.records, ports }), q.preregistration) }),
      });
      chain.push({ type: "GateVerdict", payload: verdict });
    };
    // Phases as of the start of this step: a proposal that passes G0 today waits for tomorrow's G1.
    const phases = foldInFlight(chain.records);
    for (const f of phases) if (f.phase === "G0") g0(f.proposal);
    for (const f of phases) {
      if (f.phase !== "G1") continue;
      const p = f.proposal;
      if (freezes.gates) {
        chain.push({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G1", date, outcome: "PAUSED", reasons: ["GATES_PAUSED"], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } });
        continue;
      }
      // Route by operator. Local and global replays read hidden roles under a HiddenReplayGranted written first; an
      // activation replays under the freeze lock (E3).
      const version = foldVersions(chain.records).current(), tIndex = trialIndex(chain.records, p.scope);
      let granted = false;
      const grant = (hashes: string[]): HiddenReplayGranted => {
        const g = grantFor(p, hashes, date); // grantFor refuses any visible role
        chain.push({ type: "HiddenReplayGranted", payload: g });
        granted = true;
        return g;
      };
      // A local change is judged against the definition it was written for: if the scope's definition in the version in
      // force differs from the one in p.baseVersionId, G1 vetoes with BASE_MOVED (terminal; nothing hidden is read).
      if (LOCAL_G1.has(p.operator) && !isAgentProposal(p)) {
        const base = foldVersions(chain.records).versions.find((v) => v.versionId === p.baseVersionId)?.scopes[p.scope];
        const cur = version.scopes[p.scope];
        if (base?.kind !== "playbook" || cur?.kind !== "playbook" || base.playbookHash !== cur.playbookHash) {
          chain.push({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G1", date, outcome: "VETO", reasons: ["BASE_MOVED"], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } });
          continue;
        }
      }
      let ev: G1Evidence;
      // Final review C1/C2: evidence that cannot be assembled for this proposal (the port archived a G1EvidenceFailure, or
      // the rebuild / replay / fold threw a data-shaped error) vetoes this proposal with a whitelisted reason and a notice,
      // instead of throwing every day. Ledger, archive and wiring errors stay loud.
      try {
        if (isAgentProposal(p)) {
          // E5 Task 9, decision 6: an agent-scope change replays the challenger over the clean sealed archive. While archive
          // reviews are missing (agent-g1 records them), CONTINUE AWAITING_RECORDINGS: no grant, no sealed read, no trial.
          if (ports.agents === undefined || ports.conservativeOutcomes === undefined) throw new StepDayError(`proposal ${p.proposalId}: an agent G1 needs the agents and conservativeOutcomes ports`);
          const cfg = proposedAgentConfig(p, foldVersions(chain.records), defs, config.ruler);
          const agents = ledgeredArchivePort(chain.records, ports.agents), conservative = ports.conservativeOutcomes;
          const waiting = archiveWaiting(chain.records, p, cfg, agents, ports.split);
          if (waiting > 0) {
            chain.push({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G1", date, outcome: "CONTINUE", reasons: [AWAITING_RECORDINGS], stats: { waiting }, alphaUsed: null, trialIndex: null, prediction: null } });
            continue;
          }
          const active = Object.values(version.scopes).flatMap((d) => (d.kind === "playbook" && d.status === "active" ? [d.playbookHash] : []));
          const g = grant(active);
          const records = chain.records;
          const compute = (): G1Evidence => {
            const r = agentG1Evidence(records, p, cfg, agents, ports.split, tIndex, conservative, { k, stats });
            if ("waiting" in r) throw new StepDayError(`proposal ${p.proposalId}: ${r.waiting} archive reviews went missing`);
            return r;
          };
          if (ports.replay.agentEvidence !== undefined) ev = ports.replay.agentEvidence(p, records, g, compute);
          else {
            if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
            ev = compute();
          }
        } else if (p.operator === "playbook_activate") {
          if (p.newDef.kind !== "playbook") throw new StepDayError(`proposal ${p.proposalId}: an activation must name a playbook`);
          ev = ports.replay.activationEvidence(p, defs.playbook(p.newDef.playbookHash), chain.records, tIndex);
        } else if (LOCAL_G1.has(p.operator)) {
          const cur = version.scopes[p.scope];
          if (cur === undefined || cur.kind !== "playbook") throw new StepDayError(`proposal ${p.proposalId}: ${p.scope} is not a playbook scope`);
          const oldDef = defs.playbook(cur.playbookHash);
          const newDef = p.newDef.kind === "playbook" && p.newDef.status === "retired" ? oldDef : proposalPlaybook(p, foldVersions(chain.records), defs, config.ruler);
          const g = grant([oldDef.playbookHash, newDef.playbookHash]);
          ev = ports.replay.localEvidence(p, oldDef, newDef, chain.records, tIndex, g);
        } else if (GLOBAL_G1.has(p.operator)) {
          const active = Object.values(version.scopes).flatMap((d) => (d.kind === "playbook" && d.status === "active" ? [d.playbookHash] : []));
          const g = grant(active);
          ev = ports.replay.globalEvidence(p, version, defs, chain.records, tIndex, g);
        } else {
          throw new StepDayError(`proposal ${p.proposalId}: no G1 for operator ${p.operator}`);
        }
      } catch (e) {
        if (!isEvidenceError(e)) throw e;
        const reason = evidenceReason(e);
        // A trial when hidden data may have been read (a grant was written, or the port archived a failure).
        const trial = granted || e instanceof G1EvidenceFailure ? tIndex : null;
        chain.push({ type: "GateVerdict", payload: { proposalId: p.proposalId, gate: "G1", date, outcome: "VETO", reasons: [reason], stats: {}, alphaUsed: null, trialIndex: trial, prediction: null } });
        chain.push({ type: "Notice", payload: { date, level: "WARN", code: EVIDENCE_FAILURE_NOTICE, text: canonicalJson({ proposalId: p.proposalId, gate: "G1", reason, error: errorName(e) }) } });
        continue;
      }
      if (ev.sealedAccess.date !== date) {
        throw new StepDayError(`proposal ${p.proposalId}: sealed access dated ${ev.sealedAccess.date}, G1 runs on ${date}`);
      }
      chain.push({ type: "SealedAccessed", payload: ev.sealedAccess });
      const verdict: GateVerdict = p.operator === "ablate" ? runG1Ablate(p, ev, stats, date) : runG1(p, ev, stats, date);
      chain.push({ type: "GateVerdict", payload: verdict });
      // The replay ledgers behind the sealed read and the evidence hash, so the archive can be checked and reused.
      chain.push({
        type: "Notice",
        payload: {
          date, level: "INFO", code: G1_EVIDENCE_NOTICE,
          text: canonicalJson({ proposalId: p.proposalId, heads: ev.heads, evidence: sha256Hex(canonicalJson({ input: ev.input, sealedAccess: ev.sealedAccess })) }),
        },
      });
    }
    if (!freezes.gates && isWeeklyDay(date, ports.nextTradingDay(date))) {
      const version = foldVersions(chain.records).current();
      const proposals = activationScan({
        devLedger: ports.devLedger, records: chain.records, split: ports.split, version, defs, inflight: foldInFlight(chain.records),
        addendum: config.addendum, allocation: defs.allocationConfig(allocHashOf(version)), stats, date,
      });
      for (const p of proposals) {
        chain.push({ type: "ProposalSubmitted", payload: { proposal: p } });
        g0(p);
      }
    }
    // 5a. The scans' drafts (E4 Task 13), each built against the version as of its submission and sent through G0.
    const submitDrafts = (drafts: readonly ProposalDraft[], source: ProposalSource): void => {
      for (const d of drafts) {
        const p = buildProposal(d, { source, submittedOn: date, version: foldVersions(chain.records).current(), defs, ruler: config.ruler, stats, ...agentContext() });
        chain.push({ type: "ProposalSubmitted", payload: { proposal: p } });
        g0(p);
      }
    };
    if (!freezes.gates && isWeeklyDay(date, ports.nextTradingDay(date))) {
      const version = foldVersions(chain.records).current();
      const revival = revivalScan({
        records: chain.records, devLedger: ports.devLedger, split: ports.split, version, defs, inflight: foldInFlight(chain.records),
        addendum: config.addendum, allocation: defs.allocationConfig(allocHashOf(version)), date,
      });
      // A REVIVAL_NOT_EXPRESSIBLE notice is written once per text (scope and hashes), not every week.
      const noted = new Set(chain.records.flatMap((r) => (r.type === "Notice" && r.payload.code === REVIVAL_NOT_EXPRESSIBLE ? [r.payload.text] : [])));
      for (const n of revival.notices) {
        if (n.code === REVIVAL_NOT_EXPRESSIBLE && noted.has(n.text)) continue;
        noted.add(n.text);
        chain.push({ type: "Notice", payload: n });
      }
      submitDrafts(revival.drafts, SCAN_SOURCE.revival);
    }
    if (!freezes.gates && isMonthlyDay(date, ports.nextTradingDay(date))) {
      submitDrafts(subtractionScan({
        version: foldVersions(chain.records).current(), defs, inflight: foldInFlight(chain.records), date, monthOrdinal: monthOrdinal(genesisDate, date),
        ruler: config.ruler, stats,
      }), SCAN_SOURCE.subtraction);
    }
    // 5b. The LLM proposer, after the scans: on the weekly day or an event trigger (proposer.ts, decision 9), look the
    // input's recording up. Found: LlmRunRecorded, a PROPOSER_DRAFT_REJECTED notice per rejected draft, then each proposal
    // as ProposalSubmitted + its G0. Not found: PROPOSER_NO_RECORDING (text: the input hash), then the runner's refusal
    // notice if `ports.proposer.refusal` names one (same text). Not while gates are paused.
    if (!freezes.gates && ports.proposer !== undefined) {
      const version = foldVersions(chain.records).current();
      const found = proposerInputFor({
        records: chain.records, devLedger: ports.devLedger, split: ports.split, version, defs, allocation: defs.allocationConfig(allocHashOf(version)),
        stats, date, weekly: isWeeklyDay(date, ports.nextTradingDay(date)), decisionDayIndex: ports.decisionDayIndex, addendum4: config.addendum4,
        presetHash: ports.proposer.presetHash, requestedModel: ports.proposer.requestedModel,
        // The proposer's archive: PROPOSER hits only (stripped, date-checked against the split).
        archive: () => searchArchive(buildArchive(chain.records, 0), {}, "PROPOSER", { decisionDayIndex: ports.decisionDayIndex, today: date, split: ports.split }),
      });
      if (found !== null) {
        const { input, inputHash } = found;
        chain.push({ type: "Notice", payload: { date, level: "INFO", code: PROPOSER_TRIGGERED, text: triggerNoticeText(input.view, input.triggers, inputHash) } });
        // Final review I4: a corrupt recording is a refusal of the day (PROPOSER_RECORDING_CORRUPT), not a wedge.
        let rec: Recording | null = null, corrupt = false;
        try {
          rec = ports.proposer.port.lookup(inputHash, input);
          if (rec !== null) {
            checkRecording(rec, inputHash);
            validateEvent({ type: "LlmRunRecorded", payload: llmRunEvent(rec, date, inputHash) });
          }
        } catch (e) {
          if (!(e instanceof ProposerError || e instanceof LedgerValidationError || e instanceof TypeError)) throw e;
          rec = null;
          corrupt = true;
        }
        if (rec === null) {
          chain.push({ type: "Notice", payload: { date, level: "INFO", code: PROPOSER_NO_RECORDING, text: inputHash } });
          // Why the runner made no run (E4 Task 13): a refusal the CLI met before any model call, or a corrupt recording.
          const why = corrupt ? PROPOSER_RECORDING_CORRUPT : ports.proposer.refusal?.(inputHash) ?? null;
          if (why !== null) {
            if (!PROPOSER_REFUSALS.has(why)) throw new StepDayError(`unknown proposer refusal ${why}`);
            chain.push({ type: "Notice", payload: { date, level: "WARN", code: why, text: inputHash } });
          }
        } else {
          chain.push({ type: "LlmRunRecorded", payload: llmRunEvent(rec, date, inputHash) });
          const { proposals, rejected } = ingestDrafts(rec, { submittedOn: date, version, defs, ruler: config.ruler, stats, split: ports.split, ...agentContext() });
          for (const x of rejected) chain.push({ type: "Notice", payload: { date, level: "WARN", code: PROPOSER_DRAFT_REJECTED, text: canonicalJson(x) } });
          for (const p of proposals) {
            chain.push({ type: "ProposalSubmitted", payload: { proposal: p } });
            g0(p);
          }
        }
      }
    }
  }

  // 6.
  const effectiveDate = ports.nextTradingDay(date);
  const next = foldVersions(chain.records).current();
  const allocScope = next.scopes.allocation_config;
  if (allocScope === undefined || allocScope.kind !== "allocation_config") throw new VersionError("no allocation_config scope");
  const after = foldFreezes(chain.records);
  const replayPriors = devReplayPriors(ports.devLedger);
  // Allocation cells group signals by the labels of the rules in force today (relabelled when they changed).
  const inForceLabels = labelsFor(chain.records, inForce);
  const frozen = freezeAllocation({
    records: chain.records, version: next, defs, config: defs.allocationConfig(allocScope.configHash), configHash: allocScope.configHash,
    mode: after.allocation ? "FROZEN" : foldAllocationMode(chain.records), effectiveDate, basis: { segment: date, head: chain.head },
    replayPriors, labels: inForceLabels,
  });
  chain.push({ type: "AllocationFrozen", payload: frozen });
  // 6b. A challenger table per allocation_config_patch in G2 / OBSERVATION, after the live table.
  for (const f of foldInFlight(chain.records)) {
    const table = challengerTables(chain.records, f, { version: next, defs, effectiveDate, replayPriors, labels: inForceLabels });
    if (table !== null) chain.push({ type: "ChallengerTableFrozen", payload: table });
  }

  // 6c. On the last trading day of the ISO week: the weekly report's hash (the runner writes the file).
  if (isWeeklyDay(date, ports.nextTradingDay(date))) {
    const isoWeek = isoWeekOf(date);
    chain.push({ type: "WeeklyReportWritten", payload: { isoWeek, sha256: sha256Hex(weeklyReportText(chain.records, date, config, ports)), path: reportPath(isoWeek) } });
  }

  // 7. With an agent phase the agent segment writes the final instruction and its ExecutionRef.
  if (!agentPhaseNeeded(chain.records, date)) {
    const instruction = buildInstruction(frozen, facts.signals, config.ruler.slotsPerPlaybook, facts.label.state, playbookHashes(next));
    const receipt = ports.execution.submitDailyBudget(instruction);
    chain.push({ type: "ExecutionRef", payload: { date, port: receipt.port, receipt: receipt.receipt, instructionHash: instructionHash(instruction) } });
  }
  assertSingleCaliber(chain.records, config.rulerHash);
  return chain.events;
}

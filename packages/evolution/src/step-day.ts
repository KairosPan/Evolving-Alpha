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
import { GENESIS_HASH, chainHash, validateEvent } from "#ledger/ledger.ts";
import type {
  ArmDayScore, ArmRegistered, LedgerEvent, LedgerRecord, MarketState, PlaybookDayScore, Proposal, ScopeDef, Signal, VersionRegistered,
} from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { Registry } from "#playbooks/registry.ts";
import { toRegistrations } from "#playbooks/registry.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID, REFERENCE_ARM_ID, cashArm, literalArm, referenceArmRegistration } from "#replay/arms.ts";
import { activationScan, isWeeklyDay } from "#evolution/activation-scan.ts";
import {
  ADAPTIVE_ARM_ID, INCUMBENT_ARM_ID, STATIC_ARM_ID, devReplayPriors, dynamicArmScores, freezeAllocation,
} from "#evolution/allocation-layer.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { buildInstruction, instructionHash } from "#evolution/execution-port.ts";
import type { ExecutionPort } from "#evolution/execution-port.ts";
import type { FactsSource } from "#evolution/facts.ts";
import { foldPending } from "#evolution/facts.ts";
import { advanceGates, foldInFlight } from "#evolution/gates.ts";
import type { InFlight } from "#evolution/gates.ts";
import { foldAllocationMode, foldFreezes, runMonitors } from "#evolution/monitor-wiring.ts";
import { expectedDaysOf, g0Decide } from "#evolution/proposals.ts";
import { runG1 } from "#evolution/replay-evidence.ts";
import type { G1Evidence, ReplayEvidencePort } from "#evolution/replay-evidence.ts";
import { proposalLambda } from "#evolution/testability.ts";
import { trialIndex } from "#evolution/trials.ts";
import { LOCAL_PREFIX, VersionError, foldVersions, genesisVersion } from "#evolution/versions.ts";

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
}

export const DEV_LEDGER_NOTICE = "DEV_LEDGER", G1_EVIDENCE_NOTICE = "G1_EVIDENCE", G1_NOT_AVAILABLE_NOTICE = "G1_NOT_AVAILABLE";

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

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** State rules a genesis can store by version (the body is needed for DefinitionStored). */
const KNOWN_STATE_RULES: readonly StateRules[] = [STATE_RULES_V1];

/**
 * The genesis segment: SegmentStarted, DefinitionStored + PlaybookRegistered per playbook of the batch, the state rules and
 * the allocation config as DefinitionStored, VersionRegistered{GENESIS} and every ArmRegistered. Every compiled playbook
 * is a `shadow` scope; the agent scope is null. Not in the plan's signature: `datasetHash` names the store as of the init
 * day, and `devLedgerHead` pins the development ledger (a Notice right after SegmentStarted) that every later day must use.
 * The SegmentStarted date is `effectiveDate`, the init day.
 */
export function genesisEvents(i: {
  registry: Registry; lock: PlaybookLock; config: EvolutionConfig; effectiveDate: IsoDate; stateRuleVersion: string; datasetHash: string;
  devLedgerHead: string;
}): LedgerEvent[] {
  const { registry, lock, config, effectiveDate } = i;
  if (lock.batchId !== registry.batchId || lock.batchHash !== registry.batchHash) throw new StepDayError(`lock ${lock.batchId} does not belong to batch ${registry.batchId}`);
  if (lock.stateRulesVersion !== i.stateRuleVersion) throw new StepDayError(`lock state rules ${lock.stateRulesVersion} differ from ${i.stateRuleVersion}`);
  const rules = KNOWN_STATE_RULES.find((r) => stateRulesVersion(r) === i.stateRuleVersion);
  if (rules === undefined) throw new StepDayError(`unknown state rules version ${i.stateRuleVersion}`);
  const locked = new Map(lock.playbooks.map((p) => [p.playbookId, p.playbookHash]));

  const events: LedgerEvent[] = [{
    type: "SegmentStarted",
    payload: {
      date: effectiveDate, rulerHash: config.rulerHash, addendumHash: config.addendumHash, datasetHash: i.datasetHash,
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
 * Definitions that emit signals on a day (Task 4): every playbook scope of the version in force, whatever its status,
 * plus the new definition of each in-flight playbook proposal; deduplicated and ordered by playbookHash.
 */
export function emittingDefinitions(version: VersionRegistered, inflight: readonly InFlight[], defs: DefinitionLibrary): CompiledPlaybook[] {
  const hashes = new Set<string>();
  for (const d of Object.values(version.scopes)) if (d.kind === "playbook") hashes.add(d.playbookHash);
  for (const f of inflight) if (f.phase !== "DONE" && f.proposal.newDef.kind === "playbook") hashes.add(f.proposal.newDef.playbookHash);
  return [...hashes].sort(cmp).map((h) => defs.playbook(h));
}

/** Records as the writer will chain them after `prior` (same seq, prevHash and hash), so in-day folds see real hashes. */
class DayChain {
  readonly records: LedgerRecord[];
  readonly events: LedgerEvent[] = [];
  #head: string;
  #seq: number;
  constructor(prior: readonly LedgerRecord[]) {
    this.records = [...prior];
    const last = prior[prior.length - 1];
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
 * registered shares in the state of prevTradingDay(D) and the day score of the hash in force that day, and waits until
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
    const hashes = playbookHashes(versions.at(t));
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

/** λ: selected signals per visible base-profile decision day of this hash (dev ledger and evolution ledger). */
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
 * 1. SegmentStarted.
 * 2. MarketStateLabeled; SignalEmitted, SignalRejected; OutcomeSettled; PlaybookDayScored; ArmDayScored of the reference
 *    pool, cash and literal arms, then the three dynamic arms (only registered arms).
 * 3. runMonitors (each action right after its MonitorChecked).
 * 4. advanceGates, with freeze flags from foldFreezes after step 3.
 * 5. Unless the slow loop is frozen: G0 for proposals in G0, G1 (SealedAccessed, GateVerdict, then a G1_EVIDENCE Notice
 *    with the replay-ledger heads) for proposals in G1, and
 *    on the weekly day the activation scan (ProposalSubmitted, then its G0). With GATES frozen, G0/G1 write PAUSED and no
 *    scan runs.
 * 6. AllocationFrozen, effective nextTradingDay(date).
 * 7. ExecutionRef for the day's budget instruction.
 * Throws if `date` is not after the last runner day in `prior`.
 */
export function stepDay(prior: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, ports: Ports): LedgerEvent[] {
  const lastStarted = prior.findLast((r) => r.type === "SegmentStarted");
  if (lastStarted === undefined) throw new StepDayError("stepDay needs the genesis segment first");
  if (lastStarted.type === "SegmentStarted" && lastStarted.payload.date >= date) {
    throw new StepDayError(`stepDay: ${date} is not after the last segment ${lastStarted.payload.date}`);
  }
  const genesisDate = (prior.find((r) => r.type === "SegmentStarted") as Extract<LedgerRecord, { type: "SegmentStarted" }>).payload.date;
  const pinned = pinnedDevLedgerHead(prior), given = devLedgerHead(ports.devLedger);
  if (pinned !== given) throw new StepDayError(`the development ledger ends at ${given}, the genesis pinned ${pinned}`);
  const stats = config.ruler.stats;
  const defs = foldDefinitions(prior, config.ruler);
  const priorVersions = foldVersions(prior);
  const today = priorVersions.at(date);
  const stateScope = today.scopes.state_rules;
  if (stateScope === undefined || stateScope.kind !== "state_rules") throw new VersionError(`no state_rules scope in force on ${date}`);
  const chain = new DayChain(prior);

  // 1.
  chain.push({
    type: "SegmentStarted",
    payload: { date, rulerHash: config.rulerHash, addendumHash: config.addendumHash, datasetHash: ports.datasetHash, stateRuleVersion: stateScope.ruleVersion, env: "shadow" },
  });

  // 2. Facts. The previous day's emitting set is the one of the runner day before (only if it was a runner day).
  const inflightBefore = foldInFlight(prior);
  const emitting = emittingDefinitions(today, inflightBefore, defs);
  const prevDay = ports.prevTradingDay(date);
  let prevEmitting: CompiledPlaybook[] = [];
  if (prevDay !== null && prior.some((r) => r.type === "MarketStateLabeled" && r.payload.date === prevDay)) {
    const at = prior.findLastIndex((r) => r.type === "SegmentStarted" && r.payload.date === prevDay);
    prevEmitting = emittingDefinitions(priorVersions.at(prevDay), foldInFlight(prior.slice(0, at)), defs);
  }
  const facts = ports.facts.factsFor(date, emitting, foldPending(prior, ports.nextTradingDay), prevEmitting);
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
  const labels = new Map<IsoDate, MarketState>();
  for (const r of prior) if (r.type === "MarketStateLabeled") labels.set(r.payload.date, r.payload.state);
  chain.push(...fixedArmScores(prior, facts.playbookDays, labels, date, ports, config.profile).map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));
  labels.set(date, facts.label.state);
  const dynamic = dynamicArmScores(prior, facts.playbookDays, labels, priorVersions, ports.prevTradingDay, config.profile);
  chain.push(...dynamic.filter((a) => registered.has(a.armId)).map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })));

  // 3.
  chain.push(...runMonitors({
    records: chain.records, versions: foldVersions(chain.records), stats, date, nextTradingDay: ports.nextTradingDay,
    port: ports.execution, decisionDayIndex: ports.decisionDayIndex,
  }));

  // 4.
  const freezes = foldFreezes(chain.records);
  chain.push(...advanceGates({
    records: chain.records, versions: foldVersions(chain.records), stats, date, nextTradingDay: ports.nextTradingDay,
    gatesPaused: freezes.gates, promotionsPaused: freezes.promotions, slowLoopFrozen: freezes.slowLoop,
  }));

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
      chain.push({
        type: "GateVerdict",
        payload: g0Decide(p, {
          version, defs, records: chain.records, stats, ruler: config.ruler, addendum4: config.addendum4, decisionDayIndex: ports.decisionDayIndex,
          testability: (q) => ({ expectedDays: expectedDaysOf(g0Lambda(q, { version, defs, ruler: config.ruler, records: chain.records, ports }), q.preregistration) }),
        }),
      });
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
      // G1 evidence exists only for activations until the G1 work for the other operators lands (E4 Tasks 5/6): any other
      // proposal that passed G0 is held in phase G1 with no verdict, and is never sent into activationEvidence. The first
      // day it waits, a G1_NOT_AVAILABLE Notice (text = proposalId) makes the hold visible.
      if (p.operator !== "playbook_activate") {
        const noted = chain.records.some((r) => r.type === "Notice" && r.payload.code === G1_NOT_AVAILABLE_NOTICE && r.payload.text === p.proposalId);
        if (!noted) chain.push({ type: "Notice", payload: { date, level: "INFO", code: G1_NOT_AVAILABLE_NOTICE, text: p.proposalId } });
        continue;
      }
      if (p.newDef.kind !== "playbook") throw new StepDayError(`proposal ${p.proposalId}: E3 only runs G1 for playbook activations`);
      const ev = ports.replay.activationEvidence(p, defs.playbook(p.newDef.playbookHash), chain.records, trialIndex(chain.records, p.scope));
      if (ev.sealedAccess.date !== date) {
        throw new StepDayError(`proposal ${p.proposalId}: sealed access dated ${ev.sealedAccess.date}, G1 runs on ${date}`);
      }
      chain.push({ type: "SealedAccessed", payload: ev.sealedAccess });
      chain.push({ type: "GateVerdict", payload: runG1(p, ev, stats, date) });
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
  }

  // 6.
  const effectiveDate = ports.nextTradingDay(date);
  const next = foldVersions(chain.records).current();
  const allocScope = next.scopes.allocation_config;
  if (allocScope === undefined || allocScope.kind !== "allocation_config") throw new VersionError("no allocation_config scope");
  const after = foldFreezes(chain.records);
  const frozen = freezeAllocation({
    records: chain.records, version: next, defs, config: defs.allocationConfig(allocScope.configHash), configHash: allocScope.configHash,
    mode: after.allocation ? "FROZEN" : foldAllocationMode(chain.records), effectiveDate, basis: { segment: date, head: chain.head },
    replayPriors: devReplayPriors(ports.devLedger),
  });
  chain.push({ type: "AllocationFrozen", payload: frozen });

  // 7.
  const instruction = buildInstruction(frozen, facts.signals, config.ruler.slotsPerPlaybook, facts.label.state, playbookHashes(next));
  const receipt = ports.execution.submitDailyBudget(instruction);
  chain.push({ type: "ExecutionRef", payload: { date, port: receipt.port, receipt: receipt.receipt, instructionHash: instructionHash(instruction) } });
  return chain.events;
}

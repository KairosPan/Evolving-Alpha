// The agent phase of a runner day (E5 plan Task 7, decisions 2–4). After the main segment of day t (stepDay, which froze
// the allocation table effective nextTradingDay(t)), stepAgentPhase writes the agent segment `<t>.agent.jsonl`: it freezes
// and archives the snapshot of t's review batch, reads the recorded reviews of the incumbent agent (the one in force on t)
// and of every agent challenger in G2, and hands the final budget instruction — the rule's entries the incumbent confirmed,
// none when it is unavailable (VETO_ALL) — to the execution port. Like stepDay it only reads recordings: real calls happen
// in the CLI before it runs, so verify recomputes the segment offline. Spend decisions follow the signed budget order.
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { GENESIS_HASH, LedgerValidationError, chainHash, validateEvent } from "#ledger/ledger.ts";
import type { AgentConfig, AgentUnavailable, LedgerEvent, LedgerRecord, LlmRunRecorded, Proposal, VersionRegistered } from "#ledger/types.ts";
import { promptChars } from "#evolution/agent-config.ts";
import { AgentPortError, agentRecordingPath, observeModelIdentity, validateReviews } from "#evolution/agent-port.ts";
import type { AgentPort, AgentRecording } from "#evolution/agent-port.ts";
import { archiveSnapshot, buildSnapshot, reviewBatch, snapshotHash } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { agentConfigHashOf } from "#evolution/allocation-layer.ts";
import { agentPromotion } from "#evolution/agent-scoring.ts";
import type { E4Addendum, E5Addendum, EvolutionConfig } from "#evolution/config.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { buildInstruction, instructionHash } from "#evolution/execution-port.ts";
import type { BudgetInstruction, ExecutionPort } from "#evolution/execution-port.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { canSpend, costOf } from "#evolution/llm-budget.ts";
import { applyOperator } from "#evolution/operators.ts";
import { foldVersions } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";
import { calibrated, chainAdmits, chainOf, rulerInForce } from "#evolution/revision.ts";

export class AgentPhaseError extends Error {
  override name = "AgentPhaseError";
}

/**
 * Archived snapshots live in `<namespace>/agent-snapshots/<snapshotHash>.json`; AgentSnapshotArchived.path is that path
 * relative to the namespace directory (never absolute), so `snapshotsDir` must be a directory named AGENT_SNAPSHOT_DIR.
 */
export const AGENT_SNAPSHOT_DIR = "agent-snapshots";
/** Agent recordings live under `<namespace>/llm/agent/<configHash>/<snapshotHash>/` (agentRecordingsPort over `<namespace>/llm`). */
export const AGENT_LLM_DIR = "llm";
/** The WARN notice of an unavailable agent; text: canonicalJson({ agentConfigHash, role, proposalId, reason, detail }). */
export const AGENT_UNAVAILABLE = "AGENT_UNAVAILABLE";
/** The reviewer's per-step output cap (apps/research-worker/reviewer/cordis.patch.yml maxTokens). */
export const REVIEWER_MAX_OUTPUT_TOKENS = 8192;

export type AgentRole = "INCUMBENT" | "CHALLENGER";
/** One agent of a day: its configuration hash, role and (challengers) proposal. */
export interface AgentWho { agentConfigHash: string; role: AgentRole; proposalId: string | null }
/**
 * Why the runner made no run for an agent it has no recording of (the runner's circumstance on the day, not data): no key,
 * no price or no room in the budget, a worker that refused, crashed or left no usable recording. `detail` is a fixed code
 * (never stderr or a key). verify reads it back from the segment it recomputes.
 */
export interface AgentSkip { reason: "NO_CREDENTIAL" | "BUDGET" | "ERROR"; detail: string | null }

export interface AgentPhasePorts {
  store: DailyStore; agents: AgentPort; snapshotsDir: string; execution: ExecutionPort; nextTradingDay: (d: IsoDate) => IsoDate;
  /** Not in the plan's interface: the runner's refusal for an agent without a recording (see AgentSkip); absent = none. */
  skipped?: (who: AgentWho) => AgentSkip | null;
  /**
   * Not in the plan's interface: how the snapshot reaches the archive. Default (daily): archiveSnapshot(snapshotsDir, s),
   * which writes it once and refuses a forged file. verify passes a read-only check instead (it never writes files).
   */
  archive?: (snapshot: AgentSnapshot) => { snapshotHash: string };
}

/** One agent the day's budget order funds: the incumbent, or an agent challenger's forward review. */
export interface AgentJob extends AgentWho { kind: "INCUMBENT" | "CHALLENGER_FORWARD"; config: AgentConfig }
/** What the agent phase of a day reviews: the snapshot of the batch and the agents in budget order. */
export interface AgentWork { snapshot: AgentSnapshot; snapshotHash: string; jobs: AgentJob[] }

const isAgentScope = (p: Proposal): boolean => p.scope === "agent" && p.newDef.kind === "agent";

/**
 * Decision 2: the day needs an agent phase (and its main segment leaves the ExecutionRef to it) when the agent layer is on
 * on `date` (a non-null agent configuration in the version in force that day: the incumbent of decision day
 * nextTradingDay(date)) or an agent-scope proposal is in G1 or G2.
 */
export function agentPhaseNeeded(records: readonly LedgerRecord[], date: IsoDate): boolean {
  if (agentConfigHashOf(foldVersions(records).at(date)) !== null) return true;
  return foldInFlight(records).some((f) => isAgentScope(f.proposal) && (f.phase === "G1" || f.phase === "G2"));
}

/** The signed E5 addendum; the agent phase never runs without it. */
function addendum5Of(config: EvolutionConfig): E5Addendum {
  if (config.addendum5 === null) throw new AgentPhaseError("the agent phase needs the signed r1-e5 addendum (rulers/r1-e5.json and its signature)");
  if (config.addendum5.unavailablePolicy !== "VETO_ALL") throw new AgentPhaseError(`unknown unavailable policy ${String(config.addendum5.unavailablePolicy)}`);
  return config.addendum5;
}

/**
 * The records must end with `date`'s main runner segment, written without an ExecutionRef because its agent phase is needed;
 * never the genesis date (it has no frozen table: reviewBatch would throw). Returns the index of that segment's
 * SegmentStarted.
 */
function mainSegmentStart(records: readonly LedgerRecord[], date: IsoDate): number {
  const first = records.find((r) => r.type === "SegmentStarted");
  if (first?.type !== "SegmentStarted") throw new AgentPhaseError("the agent phase needs the genesis segment first");
  if (first.payload.date === date) throw new AgentPhaseError(`${date} is the genesis date: it has no agent phase`);
  const at = records.findLastIndex((r) => r.type === "SegmentStarted");
  const last = records[at]!;
  if (last.type !== "SegmentStarted" || last.payload.date !== date) {
    throw new AgentPhaseError(`the agent phase of ${date} must follow its main segment; the last segment is of ${last.type === "SegmentStarted" ? last.payload.date : "?"}`);
  }
  if (records.findIndex((r) => r.type === "SegmentStarted" && r.payload.date === date) !== at) throw new AgentPhaseError(`the agent phase of ${date} has already run`);
  if (records.slice(at).some((r) => r.type === "ExecutionRef")) throw new AgentPhaseError(`the main segment of ${date} wrote its ExecutionRef: the day has no agent phase`);
  if (!agentPhaseNeeded(records, date)) throw new AgentPhaseError(`${date} needs no agent phase`);
  return at;
}

/**
 * The configuration an agent-scope proposal puts forward: stored (it was promoted earlier), else rebuilt from its diff on
 * its base version (a proposal's body is stored only once it is promoted); the rebuilt hash must be the proposal's.
 */
export function proposedAgentConfig(p: Proposal, versions: VersionIndex, defs: DefinitionLibrary, ruler: EvolutionConfig["ruler"]): AgentConfig {
  const nd = p.newDef;
  if (nd.kind !== "agent" || nd.configHash === null) throw new AgentPhaseError(`proposal ${p.proposalId} does not put forward an agent configuration`);
  if (defs.has(nd.configHash)) return defs.agentConfig(nd.configHash);
  const base = versions.versions.find((v) => v.versionId === p.baseVersionId);
  if (base === undefined) throw new AgentPhaseError(`proposal ${p.proposalId}: base version ${p.baseVersionId} is not on the ledger`);
  const applied = applyOperator(p, base, defs, ruler);
  if (applied.stored?.kind !== "agent" || applied.stored.defHash !== nd.configHash) throw new AgentPhaseError(`proposal ${p.proposalId}: its diff does not rebuild ${nd.configHash}`);
  return applied.stored.body as AgentConfig;
}

/**
 * The day's agent work: the frozen snapshot of `date`'s review batch (decision 1; built, not archived) and the agents to
 * review it, in the signed budget order (decision 4): the incumbent (when the layer is on) and, for each agent-scope
 * proposal in G2 (submission order), its forward review — in OBSERVATION, the replaced configuration's review once the new
 * one is in force (none when the layer was off before). Archive replay reviews (CHALLENGER_ARCHIVE) are not daily work: the
 * `agent-g1` command makes them.
 */
export function agentWork(ledger: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, store: DailyStore): AgentWork {
  const a5 = addendum5Of(config);
  const records = calibrated(ledger, config.rulerHash); // §8.7: one caliber
  mainSegmentStart(records, date);
  const versions = foldVersions(records), defs = foldDefinitions(records, config.ruler);
  const batch = reviewBatch(records, date, config.ruler.slotsPerPlaybook);
  const snapshot = buildSnapshot(store, date, batch, defs, records);
  const jobs: AgentJob[] = [];
  const incumbent = agentConfigHashOf(versions.at(date));
  if (incumbent !== null) jobs.push({ kind: "INCUMBENT", agentConfigHash: incumbent, role: "INCUMBENT", proposalId: null, config: defs.agentConfig(incumbent) });
  for (const f of foldInFlight(records)) {
    if (!isAgentScope(f.proposal)) continue;
    if (f.phase === "G2") {
      const cfg = proposedAgentConfig(f.proposal, versions, defs, config.ruler);
      jobs.push({ kind: "CHALLENGER_FORWARD", agentConfigHash: (f.proposal.newDef as { configHash: string }).configHash, role: "CHALLENGER", proposalId: f.proposal.proposalId, config: cfg });
    } else if (f.phase === "OBSERVATION") {
      // E5 Task 9: in observation the replaced configuration keeps reviewing (CHALLENGER, under the proposal's id) once the
      // new one is in force, so the pair is new against previous; with the layer off before, the rule arm needs no review.
      const promo = agentPromotion(records, f.proposal.proposalId);
      if (promo !== null && promo.replaced !== null && promo.effectiveDate <= date) {
        jobs.push({ kind: "CHALLENGER_FORWARD", agentConfigHash: promo.replaced, role: "CHALLENGER", proposalId: f.proposal.proposalId, config: defs.agentConfig(promo.replaced) });
      }
    }
  }
  const rank = (k: AgentJob["kind"]): number => {
    const i = a5.budgetOrder.indexOf(k);
    if (i < 0) throw new AgentPhaseError(`the budget order of r1-e5 has no ${k}`);
    return i;
  };
  return { snapshot, snapshotHash: snapshotHash(snapshot), jobs: jobs.map((j, i) => ({ j, i })).sort((a, b) => rank(a.j.kind) - rank(b.j.kind) || a.i - b.i).map((x) => x.j) };
}

/**
 * Upper bound of one reviewer run's cost: every step reads at most the whole snapshot and prompt (one token per character)
 * and writes at most REVIEWER_MAX_OUTPUT_TOKENS. An empty batch never starts the harness and costs 0. Null without a price.
 */
export function reviewCeiling(snapshot: AgentSnapshot, cfg: AgentConfig, prices: E4Addendum["llm"]["prices"]): number | null {
  if (snapshot.items.length === 0) return 0;
  const chars = Array.from(canonicalJson(snapshot)).length + promptChars(cfg);
  return costOf({ inputTokens: cfg.maxSteps * chars, outputTokens: cfg.maxSteps * REVIEWER_MAX_OUTPUT_TOKENS, cacheReadTokens: 0, reasoningTokens: 0 }, cfg.requestedModel, prices);
}

/**
 * The spend `before` (a later budgetOrder entry, e.g. the proposer, whose run happens earlier in the day) must leave to the
 * agent work ahead of it: the ceilings of the jobs ranked before it that have no recording yet. A job without a price cannot
 * run and reserves nothing.
 */
export function reservedAhead(work: AgentWork, before: E5Addendum["budgetOrder"][number], addendum5: E5Addendum,
  prices: E4Addendum["llm"]["prices"], recorded: (who: AgentWho) => boolean): number {
  const limit = addendum5.budgetOrder.indexOf(before);
  let sum = 0;
  for (const j of work.jobs) {
    if (limit >= 0 && addendum5.budgetOrder.indexOf(j.kind) > limit) continue;
    if (recorded(j)) continue;
    sum += reviewCeiling(work.snapshot, j.config, prices) ?? 0;
  }
  return sum;
}

function playbookHashes(version: VersionRegistered): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of Object.values(version.scopes)) if (d.kind === "playbook") out.set(d.playbookId, d.playbookHash);
  return out;
}

/**
 * The rule's instruction for the day, exactly as stepDay builds it: the table frozen in `date`'s main segment, the
 * segment's signals, `date`'s label and the playbook hashes of the version current after the segment.
 */
function ruleInstruction(records: readonly LedgerRecord[], start: number, date: IsoDate, k: number): BudgetInstruction {
  const seg = records.slice(start);
  const frozen = seg.findLast((r) => r.type === "AllocationFrozen" && r.payload.basis.segment === date);
  const label = seg.findLast((r) => r.type === "MarketStateLabeled" && r.payload.date === date);
  if (frozen?.type !== "AllocationFrozen" || label?.type !== "MarketStateLabeled") throw new AgentPhaseError(`the main segment of ${date} has no frozen table or label`);
  const signals = seg.flatMap((r) => (r.type === "SignalEmitted" ? [r.payload] : []));
  return buildInstruction(frozen.payload, signals, k, label.payload.state, playbookHashes(foldVersions(records).current()));
}

/** Records as the writer will chain them after `prior`, so in-segment folds (spend, model identity) see them. */
class Chain {
  readonly records: LedgerRecord[];
  readonly events: LedgerEvent[] = [];
  #head: string;
  #seq: number;
  constructor(prior: readonly LedgerRecord[], last: LedgerRecord | undefined = prior[prior.length - 1]) {
    this.records = [...prior];
    this.#head = last?.hash ?? GENESIS_HASH;
    this.#seq = last?.seq ?? 0;
  }
  push(e: LedgerEvent): void {
    validateEvent(e);
    const seq = this.#seq + 1, hash = chainHash(this.#head, seq, e);
    this.records.push({ type: e.type, payload: structuredClone(e.payload), seq, prevHash: this.#head, hash } as LedgerRecord);
    this.events.push(e);
    this.#seq = seq;
    this.#head = hash;
  }
}

/** decisionId = sha256Hex(signalId|agentConfigHash|snapshotHash), first 24 hex (plan Task 1). */
export function decisionIdOf(signalId: string, agentConfigHash: string, snapshotHash: string): string {
  return sha256Hex(`${signalId}|${agentConfigHash}|${snapshotHash}`).slice(0, 24);
}

/**
 * The agent segment of `date`, events in this fixed order:
 * 1. SegmentStarted (the store's dataset hash, the state rules in force on `date`).
 * 2. AgentSnapshotArchived: `date`'s review batch frozen through asOf(store, date) and archived content-addressed under
 *    `snapshotsDir` (path relative to the namespace), with its decision date (the join key of every review).
 * 3. Per agent, in the signed budget order (the incumbent first, then each G2 agent challenger's forward review):
 *    - a recording found: LlmRunRecorded (its path under llm/agent/…; written for every recording of this agent and
 *      snapshot, valid or not, since a run was spent); then, if the run submitted reviews that cover the batch exactly,
 *      ModelIdentityObserved (when the response model is new or changed) and one AgentReviewed per batch signal (batch order,
 *      configHash of the agent: for the incumbent, the one in force on `date`); otherwise AgentUnavailable{ERROR} (the run
 *      ended in ERROR) or {NO_SUBMISSION} (its reviews do not cover the batch);
 *    - a recording that cannot be read (AgentPortError) or is not this agent's run: AgentUnavailable{ERROR}, no run;
 *    - no recording: the runner's refusal (`ports.skipped`: NO_CREDENTIAL, BUDGET, ERROR) if any; else, for a challenger,
 *      BUDGET when the day's spend so far (this segment included) plus its run ceiling would not fit the daily budget or
 *      the model has no price; else NO_RECORDING.
 *    An unavailable incumbent, and a challenger that failed (ERROR, NO_SUBMISSION, NO_CREDENTIAL), also get a WARN
 *    AGENT_UNAVAILABLE notice (text: agentConfigHash, role, proposalId, reason, detail).
 * 4. ExecutionRef of the final budget instruction submitted to `ports.execution`: the rule's instruction for the day with
 *    only the entries the incumbent confirmed; every entry when the layer is off; no entry when the incumbent is
 *    unavailable (r1-e5 unavailablePolicy VETO_ALL, decision 3).
 * Throws (AgentPhaseError) unless `prior` ends with `date`'s main segment written without an ExecutionRef, `date` is not the
 * genesis date and r1-e5 is signed. AgentSnapshotError (a forged archive file, a frozen table missing) is never caught.
 */
export function stepAgentPhase(ledger: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, ports: AgentPhasePorts): LedgerEvent[] {
  // §8.7: the agent segment runs the chain of its main segment and reads one caliber, like stepDay.
  const prior = calibrated(ledger, config.rulerHash);
  const work = agentWork(prior, date, config, ports.store);
  const ruler = rulerInForce(ledger).chain;
  if (ruler !== null && !chainAdmits(ruler, chainOf(config))) throw new AgentPhaseError(`${date}: the agent phase runs another ruler chain than its main segment`);
  const start = mainSegmentStart(prior, date);
  const { snapshot } = work;
  const stateScope = foldVersions(prior).at(date).scopes.state_rules;
  if (stateScope?.kind !== "state_rules") throw new AgentPhaseError(`no state_rules scope in force on ${date}`);
  const chain = new Chain(prior, ledger[ledger.length - 1]);

  // 1.
  chain.push({
    type: "SegmentStarted",
    payload: {
      date, rulerHash: config.rulerHash, addendumHash: config.addendumHash, addendum4Hash: config.addendum4Hash, addendum5Hash: config.addendum5Hash,
      datasetHash: ports.store.datasetHash, stateRuleVersion: stateScope.ruleVersion, env: "shadow",
    },
  });

  // 2.
  const dirName = ports.snapshotsDir.split(/[\\/]/).filter((x) => x !== "").at(-1);
  if (dirName !== AGENT_SNAPSHOT_DIR) throw new AgentPhaseError(`snapshotsDir must be <namespace>/${AGENT_SNAPSHOT_DIR}, got ${ports.snapshotsDir}`);
  const archived = ports.archive !== undefined ? ports.archive(snapshot) : archiveSnapshot(ports.snapshotsDir, snapshot);
  if (archived.snapshotHash !== work.snapshotHash) throw new AgentPhaseError(`snapshot of ${date} archived as ${archived.snapshotHash}, built as ${work.snapshotHash}`);
  const hash = work.snapshotHash;
  chain.push({
    type: "AgentSnapshotArchived",
    payload: { date, decisionDate: snapshot.decisionDate, snapshotHash: hash, path: `${AGENT_SNAPSHOT_DIR}/${hash}.json`, signalIds: snapshot.items.map((i) => i.signalId) },
  });

  // 3.
  const { prices, dailyBudgetCny } = config.addendum4.llm;
  const unavailable = (job: AgentJob, reason: AgentUnavailable["reason"], detail: string | null): "UNAVAILABLE" => {
    chain.push({ type: "AgentUnavailable", payload: { date, agentConfigHash: job.agentConfigHash, role: job.role, proposalId: job.proposalId, reason } });
    if (job.role === "INCUMBENT" || reason === "ERROR" || reason === "NO_SUBMISSION" || reason === "NO_CREDENTIAL") {
      chain.push({
        type: "Notice",
        payload: { date, level: "WARN", code: AGENT_UNAVAILABLE, text: canonicalJson({ agentConfigHash: job.agentConfigHash, role: job.role, proposalId: job.proposalId, reason, detail }) },
      });
    }
    return "UNAVAILABLE";
  };
  const review = (job: AgentJob): ReadonlySet<string> | "UNAVAILABLE" => {
    let rec: AgentRecording | null;
    try {
      rec = ports.agents.lookup(job.agentConfigHash, hash);
    } catch (e) {
      if (!(e instanceof AgentPortError)) throw e;
      return unavailable(job, "ERROR", e.message);
    }
    if (rec === null) {
      const skip = ports.skipped?.(job) ?? null;
      if (skip !== null) return unavailable(job, skip.reason, skip.detail);
      if (job.role === "CHALLENGER") {
        const ceiling = reviewCeiling(snapshot, job.config, prices);
        if (ceiling === null || !canSpend(chain.records, date, ceiling, dailyBudgetCny)) return unavailable(job, "BUDGET", ceiling === null ? "LLM_NO_PRICE" : null);
      }
      return unavailable(job, "NO_RECORDING", null);
    }
    const run = rec.run as Partial<AgentRecording["run"]> | undefined;
    const foreign = rec.agentConfigHash !== job.agentConfigHash || rec.snapshotHash !== hash ? "it is filed under another agent or snapshot"
      : run?.role !== "AGENT" ? `its run is a ${String(run?.role)} run`
        : run.inputHash !== hash ? `its run names input ${String(run.inputHash)}`
          : run.requestedModel !== job.config.requestedModel ? `its run requested ${String(run.requestedModel)}, the configuration names ${job.config.requestedModel}`
            : null;
    if (foreign !== null) return unavailable(job, "ERROR", `recording ${job.agentConfigHash}/${hash}: ${foreign}`);
    const event: LedgerEvent = { type: "LlmRunRecorded", payload: { ...structuredClone(rec.run), date, recording: `${AGENT_LLM_DIR}/${agentRecordingPath(job.agentConfigHash, hash)}` } as LlmRunRecorded };
    try {
      validateEvent(event);
    } catch (e) {
      if (!(e instanceof LedgerValidationError)) throw e;
      return unavailable(job, "ERROR", `recording ${job.agentConfigHash}/${hash}: run.json is not an LLM run (${e.message.split("\n")[0]})`);
    }
    chain.push(event);
    if (rec.run.outcome === "ERROR") return unavailable(job, "ERROR", "the run ended in ERROR");
    const ok = validateReviews(rec, snapshot);
    if (!ok.ok) return unavailable(job, "NO_SUBMISSION", ok.reason);
    const seen = observeModelIdentity(chain.records, rec, date);
    if (seen !== null) chain.push({ type: "ModelIdentityObserved", payload: seen });
    const responseModel = (rec.run.responseModels ?? []).find((m) => typeof m === "string" && m !== "") ?? null;
    const byId = new Map(rec.reviews.map((r) => [r.signalId, r]));
    const approved = new Set<string>();
    for (const item of snapshot.items) {
      const r = byId.get(item.signalId)!;
      if (r.action === "CONFIRM") approved.add(item.signalId);
      chain.push({
        type: "AgentReviewed",
        payload: {
          signalId: item.signalId, decisionId: decisionIdOf(item.signalId, job.agentConfigHash, hash), action: r.action, reason: r.reason,
          agentConfigHash: job.agentConfigHash, role: job.role, proposalId: job.proposalId, snapshotHash: hash, runId: rec.run.runId,
          requestedModel: rec.run.requestedModel, responseModel,
        },
      });
    }
    return approved;
  };
  // null: the agent layer is off on `date` (no incumbent: the rule arm's entries all pass).
  let incumbent: ReadonlySet<string> | "UNAVAILABLE" | null = null;
  for (const job of work.jobs) {
    const result = review(job);
    if (job.role === "INCUMBENT") incumbent = result;
  }

  // 4.
  const rule = ruleInstruction(prior, start, date, config.ruler.slotsPerPlaybook);
  const approved = incumbent;
  const entries = approved === null ? rule.entries : approved === "UNAVAILABLE" ? [] : rule.entries.filter((e) => approved.has(e.signalId));
  const instruction: BudgetInstruction = { ...rule, entries };
  const receipt = ports.execution.submitDailyBudget(instruction);
  chain.push({ type: "ExecutionRef", payload: { date, port: receipt.port, receipt: receipt.receipt, instructionHash: instructionHash(instruction) } });
  return chain.events;
}

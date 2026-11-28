// Proposals and the static gate G0 (E4 plan Task 3): every operator of design §11.2 is checked statically here.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { Split } from "#data/split.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { shareCapAboveBound } from "#evaluation/screens.ts";
import type { AccountRiskPolicy } from "#evaluation/screens.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type {
  AgentConfig, GateVerdict, LedgerRecord, Operator, Preregistration, Proposal, ProposalDraft, ProposalSource, ScopeDef, ScopeId, VersionRegistered,
} from "#ledger/types.ts";
import { AVAILABLE_TIERS } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { agentChannel, promptChars } from "#evolution/agent-config.ts";
import { complexityOf, leafCount } from "#evolution/catalog.ts";
import type { E4Addendum, E5Addendum } from "#evolution/config.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { OperatorError, applyOperator } from "#evolution/operators.ts";
import type { Applied } from "#evolution/operators.ts";
import { VersionError } from "#evolution/versions.ts";
import { inCooldown, isDuplicate, trialsThisQuarter } from "#evolution/trials.ts";

export function proposalIdOf(p: Omit<Proposal, "proposalId">): string {
  return `p-${sha256Hex(canonicalJson(p)).slice(0, 12)}`;
}

export function activationProposal(i: {
  scope: ScopeId; version: VersionRegistered; submittedOn: IsoDate; source: ProposalSource; basis: Proposal["basis"]; stats: StatsConfig;
}): Proposal {
  const cur = i.version.scopes[i.scope];
  if (cur === undefined || cur.kind !== "playbook") throw new VersionError(`${i.scope} is not a playbook scope of version ${i.version.versionId}`);
  const channel = channelOf(i.source, "playbook_activate"), g2 = laneOf(i.stats, channel);
  const body: Omit<Proposal, "proposalId"> = {
    scope: i.scope, operator: "playbook_activate",
    diff: { status: { from: cur.status, to: "active" } },
    hypothesis: { text: `activating ${cur.playbookId} improves the daily score`, direction: "UP", magnitude: null, states: [] },
    basis: structuredClone(i.basis),
    preregistration: { minDays: g2.minDays, minDiffSignals: g2.minDiffSignals, maxDays: g2.maxDays },
    source: i.source, submittedOn: i.submittedOn, baseVersionId: i.version.versionId,
    newDef: { ...cur, status: "active" }, channel,
  };
  return { proposalId: proposalIdOf(body), ...body };
}

/** expectedDays = max(minDays, ceil(minDiffSignals / lambda)); lambda = 0 (no differing signals ever) is untestable. */
export function expectedDaysOf(lambda: number, prereg: Preregistration): number | null {
  if (!(lambda > 0)) return null;
  return Math.max(prereg.minDays, Math.ceil(prereg.minDiffSignals / lambda));
}

/** What the lane of an agent-scope proposal is decided on (E5 decision 5): the ledger, the split and the signed E5 addendum. */
export interface AgentLaneContext { records: readonly LedgerRecord[]; split: Split; addendum5: E5Addendum }

/**
 * The lane input of a proposal on the agent scope: the configuration it would put in force (null when the operator does not
 * apply), the context (absent when the caller has none) and the submission day. Snapshots archived on or after that day are
 * ignored, so the proposal's builder and a later G0 see the same archive.
 */
export interface AgentLane { cfg: AgentConfig | null; context: AgentLaneContext | undefined; submittedOn: IsoDate }

/**
 * `HUMAN` proposals are never replayed. An agent-scope proposal (`agent_patch`, or `ablate` of a prompt section; pass
 * `agent` for every proposal on scope `agent`) takes agentChannel's lane, and NO_REPLAY when there is no configuration or no
 * context to decide it on. The rest replay.
 */
export function channelOf(source: ProposalSource, operator: Operator, agent: AgentLane | null = null): Proposal["channel"] {
  if (source === "HUMAN") return "NO_REPLAY";
  if (operator !== "agent_patch" && agent === null) return "WITH_REPLAY";
  if (agent === null || agent.cfg === null || agent.context === undefined) return "NO_REPLAY";
  const { records, split, addendum5 } = agent.context, before = agent.submittedOn;
  const archived = records.filter((r) => r.type !== "AgentSnapshotArchived" || r.payload.date < before);
  return agentChannel(archived, agent.cfg, split, addendum5);
}

const agentLane = (scope: ScopeId, applied: Applied | null, context: AgentLaneContext | undefined, submittedOn: IsoDate): AgentLane | null =>
  scope !== "agent" ? null
    : { cfg: applied?.stored?.kind === "agent" ? (applied.stored.body as AgentConfig) : null, context, submittedOn };

const laneOf = (stats: StatsConfig, channel: Proposal["channel"]) => (channel === "NO_REPLAY" ? stats.g2NoReplay : stats.g2WithReplay);

/**
 * Completes a draft against the current version. When the operator does not apply, `newDef` stays the scope's current
 * definition and G0 vetoes the proposal with `OPERATOR:<message>`, so the failure is on the ledger. Throws only when the
 * scope does not exist in the version (there is no definition to fill `newDef` with).
 */
export function buildProposal(d: ProposalDraft, i: {
  source: ProposalSource; submittedOn: IsoDate; version: VersionRegistered; defs: DefinitionLibrary; ruler: RulerV1; stats: StatsConfig;
  agent?: AgentLaneContext;
}): Proposal {
  const cur = i.version.scopes[d.scope];
  if (cur === undefined) throw new VersionError(`${d.scope} is not a scope of version ${i.version.versionId}`);
  let newDef: ScopeDef = structuredClone(cur), applied: Applied | null = null;
  try {
    applied = applyOperator(d, i.version, i.defs, i.ruler);
    newDef = applied.newDef;
  } catch (e) {
    if (!(e instanceof OperatorError)) throw e;
  }
  const channel = channelOf(i.source, d.operator, agentLane(d.scope, applied, i.agent, i.submittedOn)), lane = laneOf(i.stats, channel);
  const preregistration: Preregistration = d.preregistration === undefined
    ? { minDays: lane.minDays, minDiffSignals: lane.minDiffSignals, maxDays: lane.maxDays }
    : { ...d.preregistration };
  const body: Omit<Proposal, "proposalId"> = {
    scope: d.scope, operator: d.operator, diff: structuredClone(d.diff), hypothesis: structuredClone(d.hypothesis),
    basis: structuredClone(d.basis), preregistration, source: i.source, submittedOn: i.submittedOn, baseVersionId: i.version.versionId,
    newDef, channel,
  };
  return { proposalId: proposalIdOf(body), ...body };
}

export interface G0Context {
  version: VersionRegistered; defs: DefinitionLibrary; records: readonly LedgerRecord[]; stats: StatsConfig; ruler: RulerV1;
  /**
   * The risk policy r1-e3 names (riskPolicyOf(addendum.riskPolicyVersion)). Spec revision 2026-11-28: an
   * allocation_config_patch whose shareCap exceeds stats.screens.playbookWeightCap ÷ grossExposureCap is TOUCHES_L0.
   */
  riskPolicy: Pick<AccountRiskPolicy, "grossExposureCap">;
  decisionDayIndex: (d: IsoDate) => number; testability: (p: Proposal) => { expectedDays: number | null };
  /** The split and the E5 addendum for the lane of agent-scope proposals (with `records`); without them that lane is NO_REPLAY. */
  agent?: Omit<AgentLaneContext, "records">;
  /**
   * Final review I3: true while r1-e5 is not signed. An agent-scope proposal is then vetoed AGENT_ADDENDUM_UNSIGNED, since
   * its G1/G2 days need an agent phase the runner refuses without r1-e5 (it would halt every later day). stepDay passes it.
   */
  agentUnsigned?: boolean;
}

/** The G0 veto of an agent-scope proposal while r1-e5 is unsigned (final review I3). */
export const AGENT_ADDENDUM_UNSIGNED = "AGENT_ADDENDUM_UNSIGNED";

const TERMINAL = (gate: string, outcome: string): boolean =>
  (gate === "G1" && outcome === "VETO") || (gate === "G2" && (outcome === "PROMOTE" || outcome === "REJECT" || outcome === "INSUFFICIENT"));

function inFlight(records: readonly LedgerRecord[], p: Proposal): boolean {
  const scopeOf = new Map<string, ScopeId>(), passed = new Set<string>(), done = new Set<string>();
  for (const r of records) {
    if (r.type === "ProposalSubmitted") scopeOf.set(r.payload.proposal.proposalId, r.payload.proposal.scope);
    else if (r.type === "GateVerdict") {
      if (r.payload.gate === "G0" && r.payload.outcome === "PASS") passed.add(r.payload.proposalId);
      if (TERMINAL(r.payload.gate, r.payload.outcome)) done.add(r.payload.proposalId);
    }
  }
  for (const id of passed) if (id !== p.proposalId && !done.has(id) && scopeOf.get(id) === p.scope) return true;
  return false;
}

function contractOk(p: Proposal): boolean {
  try {
    validateEvent({ type: "ProposalSubmitted", payload: { proposal: p } });
    return true;
  } catch {
    return false;
  }
}

const isStr = (x: unknown): x is string => typeof x === "string";
const isNum = (x: unknown): boolean => typeof x === "number" && Number.isFinite(x);

/** The fields the diff-independent checks read, well typed even though the full contract failed. */
function envelopeOk(p: Proposal): boolean {
  const q = p as unknown as Record<string, unknown>, pre = q.preregistration as Record<string, unknown> | null, basis = q.basis as Record<string, unknown> | null;
  return isStr(q.proposalId) && isStr(q.scope) && isStr(q.operator) && isStr(q.submittedOn)
    && (q.channel === "WITH_REPLAY" || q.channel === "NO_REPLAY")
    && typeof pre === "object" && pre !== null && isNum(pre.minDays) && isNum(pre.minDiffSignals) && isNum(pre.maxDays)
    && typeof basis === "object" && basis !== null && Array.isArray(basis.ledgerRefs) && basis.ledgerRefs.every(isStr);
}

/** The four scope classes a proposal may address. */
const SCOPE_CLASS = /^(playbook:.+|state_rules|allocation_config|agent)$/;

/**
 * Ruler (r1) and risk-policy field names a diff may never carry, at any depth. `id` and `maxHoldDays` are left out on
 * purpose: state rules carry an `id` and `exit.maxHoldDays` is a playbook field (bounded by the ruler in applyOperator).
 */
export const L0_KEYS: ReadonlySet<string> = new Set([
  "slotsPerPlaybook", "slippageBps", "orderNotionalCny", "referenceHoldDays", "incompleteDayMaxRatio", "split", "bootstrap",
  "costTableId", "parentId", "splitHash", "stats", "calibrationReportSha256", "rulerHash",
  "riskPolicyVersion", "dailyLossGate", "drawdownGate", "grossExposureCap",
  // The account-level absolute screen of the 2026-11-28 spec revision (r1 stats.screens).
  "accountTailMin", "accountMaxDrawdown", "playbookWeightCap",
]);

function touchesL0(x: unknown): boolean {
  if (Array.isArray(x)) return x.some(touchesL0);
  if (typeof x !== "object" || x === null) return false;
  return Object.entries(x).some(([k, v]) => L0_KEYS.has(k) || touchesL0(v));
}

/**
 * The shareCap an allocation_config_patch would put in force: the applied configuration's, or (when the operator did not
 * apply) a numeric shareCap in its diff; null for any other proposal.
 */
function proposedShareCap(p: Proposal, applied: Applied | null): number | null {
  if (applied !== null && applied.stored?.kind === "allocation_config") return (applied.stored.body as AllocationConfig).shareCap;
  if (p.operator !== "allocation_config_patch") return null;
  const d = p.diff as unknown;
  const config = typeof d === "object" && d !== null ? (d as Record<string, unknown>).config : undefined;
  const x = typeof config === "object" && config !== null ? (config as Record<string, unknown>).shareCap : undefined;
  return typeof x === "number" ? x : null;
}

/** The playbook body behind an applied playbook definition: the new body if the operator stored one, else the library's. */
function bodyOf(a: Applied, nd: Extract<ScopeDef, { kind: "playbook" }>, defs: DefinitionLibrary): PlaybookDef {
  return a.stored !== null ? (a.stored.body as PlaybookDef) : defs.playbook(nd.playbookHash).def;
}

/**
 * The static gate. VETO reasons, all collected in this order: CONTRACT; CHANNEL (channel is not channelOf(source,
 * operator, agent lane)); OPERATOR:<message> (applyOperator fails, or the
 * proposal's newDef is not what the diff yields on the current version); TOUCHES_L0 (a scope outside the four classes, an
 * L0 key anywhere in the diff, or an allocation shareCap above playbookWeightCap ÷ grossExposureCap); AGENT_ADDENDUM_UNSIGNED (scope agent
 * while ctx.agentUnsigned); DATA_TIER; COMPLEXITY_BUDGET;
 * PREREG_LOOSER; IN_FLIGHT; DUPLICATE; COOLDOWN. When CONTRACT fails, the checks that need a valid diff (OPERATOR,
 * DATA_TIER, COMPLEXITY_BUDGET, DUPLICATE) are skipped; TOUCHES_L0, PREREG_LOOSER, IN_FLIGHT and COOLDOWN still run if
 * the fields they read are well typed (CHANNEL too), otherwise the verdict is CONTRACT alone. COMPLEXITY_BUDGET covers the
 * playbook leaves and active count and, for a new agent configuration, promptChars above maxPromptChars. Without a veto,
 * BACKLOG for TRIAL_BUDGET, then UNTESTABLE (expected days above the preregistered maxDays, itself capped by the lane: 60
 * WITH_REPLAY, 120 NO_REPLAY); otherwise PASS.
 */
export function g0Decide(p: Proposal, ctx: G0Context & { addendum4: E4Addendum }): GateVerdict {
  const make = (outcome: GateVerdict["outcome"], reasons: string[], expectedDays: number | null = null): GateVerdict => ({
    proposalId: p.proposalId, gate: "G0", date: p.submittedOn, outcome, reasons,
    stats: expectedDays === null ? {} : { expectedDays }, alphaUsed: null, trialIndex: null, prediction: null,
  });
  const reasons: string[] = [];
  const contract = contractOk(p);
  if (!contract) {
    reasons.push("CONTRACT");
    if (!envelopeOk(p)) return make("VETO", reasons);
  }

  let applied: Applied | null = null, operatorError: string | null = null;
  if (contract) {
    try {
      applied = applyOperator(p, ctx.version, ctx.defs, ctx.ruler);
    } catch (e) {
      if (!(e instanceof OperatorError)) throw e;
      operatorError = e.message;
    }
  }
  const agentInput = agentLane(p.scope, applied, ctx.agent === undefined ? undefined : { ...ctx.agent, records: ctx.records }, p.submittedOn);
  if (p.channel !== channelOf(p.source, p.operator, agentInput)) reasons.push("CHANNEL");
  if (contract) {
    if (operatorError !== null) reasons.push(`OPERATOR:${operatorError}`);
    if (applied !== null && canonicalJson(applied.newDef) !== canonicalJson(p.newDef)) {
      reasons.push(`OPERATOR:newDef does not match the diff applied to version ${ctx.version.versionId}`);
      applied = null;
    }
  }
  // Spec §10.4 / §11.3 (revision 2026-11-28): the allocation shareCap is bounded by the ruler, playbookWeightCap ÷ grossExposureCap.
  const shareCap = proposedShareCap(p, applied);
  const aboveL0 = shareCap !== null && shareCapAboveBound(shareCap, ctx.stats.screens, ctx.riskPolicy);
  if (!SCOPE_CLASS.test(p.scope) || touchesL0(p.diff) || aboveL0) reasons.push("TOUCHES_L0");
  if (ctx.agentUnsigned === true && p.scope === "agent") reasons.push(AGENT_ADDENDUM_UNSIGNED);
  if (applied !== null && applied.newDef.kind === "playbook") {
    const nd = applied.newDef, body = bodyOf(applied, nd, ctx.defs), budget = ctx.addendum4.complexity;
    // Retiring needs no data; anything that keeps the playbook running does.
    if (nd.status !== "retired" && !AVAILABLE_TIERS.has(body.dataTier)) reasons.push("DATA_TIER");
    const cur = ctx.version.scopes[p.scope] as Extract<ScopeDef, { kind: "playbook" }>;
    const leaves = leafCount(body.when), before = leafCount(ctx.defs.playbook(cur.playbookHash).def.when);
    const tooManyLeaves = leaves > budget.maxLeavesPerPlaybook && leaves > before;
    const tooManyActive = nd.status === "active" && cur.status !== "active"
      && complexityOf(ctx.version, ctx.defs).activePlaybooks + 1 > budget.maxActivePlaybooks;
    if (tooManyLeaves || tooManyActive) reasons.push("COMPLEXITY_BUDGET");
  }
  if (applied !== null && applied.stored?.kind === "agent" && promptChars(applied.stored.body as AgentConfig) > ctx.addendum4.complexity.maxPromptChars) {
    reasons.push("COMPLEXITY_BUDGET");
  }
  const lane = laneOf(ctx.stats, p.channel), pre = p.preregistration;
  if (pre.minDays < lane.minDays || pre.minDiffSignals < lane.minDiffSignals || pre.maxDays > lane.maxDays) reasons.push("PREREG_LOOSER");
  if (inFlight(ctx.records, p)) reasons.push("IN_FLIGHT");
  if (applied !== null && isDuplicate(ctx.records, p, p.submittedOn, ctx.addendum4.duplicateWindowDays, ctx.decisionDayIndex)) reasons.push("DUPLICATE");
  if (inCooldown(ctx.records, p, p.submittedOn, ctx.stats.trials.cooldownDays, ctx.decisionDayIndex)) reasons.push("COOLDOWN");
  if (reasons.length > 0) return make("VETO", reasons);

  if (trialsThisQuarter(ctx.records, p.scope, p.submittedOn) >= ctx.stats.trials.quarterlyBudget) return make("BACKLOG", ["TRIAL_BUDGET"]);
  const { expectedDays } = ctx.testability(p);
  if (expectedDays === null || expectedDays > Math.min(pre.maxDays, lane.maxDays)) return make("BACKLOG", ["UNTESTABLE"], expectedDays);
  return make("PASS", [], expectedDays);
}

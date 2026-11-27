// Activation proposals and the static gate G0. E3 only lets `playbook_activate` through; the other operators arrive in E4.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type { GateVerdict, LedgerRecord, Preregistration, Proposal, ProposalSource, ScopeId, VersionRegistered } from "#ledger/types.ts";
import { AVAILABLE_TIERS } from "#playbooks/registry.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { LOCAL_PREFIX, VersionError } from "#evolution/versions.ts";
import { inCooldown, trialsThisQuarter } from "#evolution/trials.ts";

export function proposalIdOf(p: Omit<Proposal, "proposalId">): string {
  return `p-${sha256Hex(canonicalJson(p)).slice(0, 12)}`;
}

export function activationProposal(i: {
  scope: ScopeId; version: VersionRegistered; submittedOn: IsoDate; source: ProposalSource; basis: Proposal["basis"]; stats: StatsConfig;
}): Proposal {
  const cur = i.version.scopes[i.scope];
  if (cur === undefined || cur.kind !== "playbook") throw new VersionError(`${i.scope} is not a playbook scope of version ${i.version.versionId}`);
  const g2 = i.stats.g2WithReplay;
  const body: Omit<Proposal, "proposalId"> = {
    scope: i.scope, operator: "playbook_activate",
    diff: { status: { from: cur.status, to: "active" } },
    hypothesis: { text: `activating ${cur.playbookId} improves the daily score`, direction: "UP", magnitude: null, states: [] },
    basis: structuredClone(i.basis),
    preregistration: { minDays: g2.minDays, minDiffSignals: g2.minDiffSignals, maxDays: g2.maxDays },
    source: i.source, submittedOn: i.submittedOn, baseVersionId: i.version.versionId,
    newDef: { ...cur, status: "active" }, channel: "WITH_REPLAY",
  };
  return { proposalId: proposalIdOf(body), ...body };
}

/** expectedDays = max(minDays, ceil(minDiffSignals / lambda)); lambda = 0 (no differing signals ever) is untestable. */
export function expectedDaysOf(lambda: number, prereg: Preregistration): number | null {
  if (!(lambda > 0)) return null;
  return Math.max(prereg.minDays, Math.ceil(prereg.minDiffSignals / lambda));
}

export interface G0Context {
  version: VersionRegistered; defs: DefinitionLibrary; records: readonly LedgerRecord[]; stats: StatsConfig;
  decisionDayIndex: (d: IsoDate) => number; testability: (p: Proposal) => { expectedDays: number | null };
}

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

export function g0Decide(p: Proposal, ctx: G0Context): GateVerdict {
  const make = (outcome: GateVerdict["outcome"], reasons: string[], expectedDays: number | null = null): GateVerdict => ({
    proposalId: p.proposalId, gate: "G0", date: p.submittedOn, outcome, reasons,
    stats: expectedDays === null ? {} : { expectedDays }, alphaUsed: null, trialIndex: null, prediction: null,
  });
  if (!contractOk(p)) return make("VETO", ["CONTRACT"]);
  if (p.operator !== "playbook_activate") return make("VETO", ["OPERATOR_NOT_ENABLED"]);

  const reasons: string[] = [];
  const cur = ctx.version.scopes[p.scope];
  if (!p.scope.startsWith(LOCAL_PREFIX) || cur === undefined || cur.kind !== "playbook" || cur.status !== "shadow") reasons.push("NOT_SHADOW");
  if (cur !== undefined && cur.kind === "playbook") {
    let tier: string | null = null;
    try {
      tier = ctx.defs.playbook(cur.playbookHash).def.dataTier;
    } catch (e) {
      if (!(e instanceof VersionError)) throw e;
    }
    if (tier === null || !AVAILABLE_TIERS.has(tier as "D")) reasons.push("DATA_TIER");
  }
  const g2 = ctx.stats.g2WithReplay, pre = p.preregistration;
  if (pre.minDays < g2.minDays || pre.minDiffSignals < g2.minDiffSignals || pre.maxDays > g2.maxDays) reasons.push("PREREG_LOOSER");
  if (inFlight(ctx.records, p)) reasons.push("IN_FLIGHT");
  if (inCooldown(ctx.records, p, p.submittedOn, ctx.stats.trials.cooldownDays, ctx.decisionDayIndex)) reasons.push("COOLDOWN");
  if (reasons.length > 0) return make("VETO", reasons);

  if (trialsThisQuarter(ctx.records, p.scope, p.submittedOn) >= ctx.stats.trials.quarterlyBudget) return make("BACKLOG", ["TRIAL_BUDGET"]);
  const { expectedDays } = ctx.testability(p);
  if (expectedDays === null || expectedDays > pre.maxDays) return make("BACKLOG", ["UNTESTABLE"], expectedDays);
  return make("PASS", [], expectedDays);
}

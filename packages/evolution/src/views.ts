// The proposer's only window on the ledger (design §11.5, E4 global constraints). Every number here comes from outcomes
// that visibleFilled / visibleAggregate admitted (visible roles only: DEV, FORWARD_PUBLIC) or from non-data events
// (versions, definitions, proposals, gate verdict outcomes and reason codes); the forward ledger's state labels of the rules
// in force only re-key the state of an outcome already admitted (E4 Task 7). Gate statistics never pass (decision 8), and
// archive entries carry an age in decision days instead of a date. Before returning, buildVisibleView scans its own
// canonical JSON for dates and refuses (ViewLeakError) any date whose role is not visible.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { VISIBLE_ROLES } from "#data/split.ts";
import type { DataRole, Split } from "#data/split.ts";
import { cellPosteriors } from "#evaluation/allocation.ts";
import type { AllocationConfig, CellEvidence, CellPosterior } from "#evaluation/allocation.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { visibleAggregate, visibleFilled } from "#evaluation/visible-aggregate.ts";
import type {
  GateName, GateOutcome, LedgerRecord, MarketState, Operator, Proposal, ProposalSource, ScopeDef, ScopeId, ScopeStatus, Signal,
  VersionRegistered,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { CATALOG } from "#evolution/catalog.ts";
import type { E4Addendum } from "#evolution/config.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { labelsFor } from "#evolution/labels.ts";
import { trialsThisQuarter } from "#evolution/trials.ts";

export interface LossCluster { playbookId: string; state: MarketState; tag: string; count: number; meanR: number }
export interface NicheCell { state: MarketState; family: string; bestPlaybookId: string | null; pPositive: number | null; mean: number | null }
export interface ArchiveHit { scope: ScopeId; operator: Operator; diff: unknown; hypothesis: string; source: ProposalSource;
  reached: GateName; outcome: GateOutcome; reasons: string[]; ageDecisionDays: number }
export interface VisibleView {
  asOfAge: 0; playbooks: { playbookId: string; family: string; status: ScopeStatus; dormant: boolean; allowedStates: MarketState[];
    def: PlaybookDef; byState: Partial<Record<MarketState, { signals: number; filled: number; meanR: number | null; topTags: string[] }>> }[];
  lossClusters: LossCluster[]; niche: NicheCell[]; recentProposals: ArchiveHit[]; trialBudget: { scope: ScopeId; used: number; budget: number }[];
}
/** Only FILLED outcomes of visible roles; array order is signalDate ascending, then signalId (time order). */
export interface VisibleOutcome { playbookId: string; family: string; state: MarketState; tags: string[]; r: number }

export class ViewLeakError extends Error {}

type PlaybookScope = Extract<ScopeDef, { kind: "playbook" }>;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const P_TOL = 1e-12, MEAN_TOL = 1e-12;
const TOP_TAGS = 3;

function playbookScopes(version: VersionRegistered): PlaybookScope[] {
  return Object.values(version.scopes)
    .filter((d): d is PlaybookScope => d.kind === "playbook")
    .sort((a, b) => cmp(a.playbookId, b.playbookId));
}

/**
 * Visible FILLED outcomes of both ledgers, in time order. Admission is visibleFilled's (strictest role over touchedDates);
 * the signal record is read only to label an admitted outcome with its playbookId and state. `labels` (E4 Task 7: the
 * labels of the state rules in force) replace the state of an admitted outcome by its signal day's label, if any. The family comes from the
 * playbook definitions in either ledger (DefinitionStored, PlaybookRegistered); an outcome of a hash with no definition
 * (e.g. the reference pool) is not a playbook result and is left out.
 */
export function visibleOutcomes(records: readonly LedgerRecord[], devLedger: readonly LedgerRecord[], split: Split,
  labels?: ReadonlyMap<IsoDate, MarketState>): VisibleOutcome[] {
  const all = [...devLedger, ...records];
  const family = new Map<string, string>(), signals = new Map<string, Signal>();
  for (const r of all) {
    if (r.type === "DefinitionStored" && r.payload.kind === "playbook") family.set(r.payload.defHash, (r.payload.body as PlaybookDef).family);
    else if (r.type === "PlaybookRegistered") family.set(r.payload.playbookHash, r.payload.family);
    else if (r.type === "SignalEmitted") signals.set(r.payload.signalId, r.payload);
  }
  const rows = [...visibleFilled(all, split).values()].flat()
    .sort((a, b) => cmp(a.signalDate, b.signalDate) || cmp(a.signalId, b.signalId));
  const out: VisibleOutcome[] = [];
  for (const f of rows) {
    const fam = family.get(f.playbookHash), s = signals.get(f.signalId);
    if (fam === undefined || s === undefined) continue;
    out.push({ playbookId: s.playbookId, family: fam, state: labels?.get(s.signalDate) ?? s.state.state, tags: [...f.tags], r: f.r });
  }
  return out;
}

/**
 * E4 decision 9: per playbook × state × tag, the most recent `minCount` outcomes average `maxMean` or worse.
 * `count` is every visible outcome of that cell and tag; `meanR` is the mean of the most recent `minCount`.
 * Sorted by playbookId, state, tag.
 */
export function lossClusters(outcomes: readonly VisibleOutcome[], cfg: { minCount: number; maxMean: number }): LossCluster[] {
  const groups = new Map<string, { playbookId: string; state: MarketState; tag: string; rs: number[] }>();
  for (const o of outcomes) {
    for (const tag of new Set(o.tags)) {
      const key = JSON.stringify([o.playbookId, o.state, tag]);
      let g = groups.get(key);
      if (g === undefined) groups.set(key, (g = { playbookId: o.playbookId, state: o.state, tag, rs: [] }));
      g.rs.push(o.r);
    }
  }
  const out: LossCluster[] = [];
  for (const g of groups.values()) {
    if (g.rs.length < cfg.minCount) continue;
    const recent = g.rs.slice(-cfg.minCount);
    const meanR = recent.reduce((a, b) => a + b, 0) / recent.length;
    if (meanR <= cfg.maxMean + MEAN_TOL) out.push({ playbookId: g.playbookId, state: g.state, tag: g.tag, count: g.rs.length, meanR });
  }
  return out.sort((a, b) => cmp(a.playbookId, b.playbookId) || cmp(a.state, b.state) || cmp(a.tag, b.tag));
}

/**
 * Posteriors (E2 cellPosteriors) on visible outcomes only, one cell per active playbook × allowed state, returns in time
 * order with their rank as seq. Keys are `${playbookId}|${state}`.
 */
function visiblePosteriors(outcomes: readonly VisibleOutcome[], version: VersionRegistered, defs: DefinitionLibrary,
  allocation: AllocationConfig): Map<string, CellPosterior> {
  const cells = new Map<string, CellEvidence & { returns: number[]; seqs: number[] }>();
  for (const s of playbookScopes(version)) {
    if (s.status !== "active") continue;
    const d = defs.playbook(s.playbookHash).def;
    for (const state of d.allowedStates) cells.set(`${s.playbookId}|${state}`, { playbookId: s.playbookId, family: d.family, state, returns: [], seqs: [] });
  }
  // Keyed by playbookId, not hash: outcomes of old hashes and of challenger hashes of the same playbook merge into one cell.
  outcomes.forEach((o, i) => {
    const c = cells.get(`${o.playbookId}|${o.state}`);
    if (c === undefined) return;
    c.returns.push(o.r);
    c.seqs.push(i);
  });
  return cellPosteriors([...cells.values()], allocation);
}

/**
 * Rows: every market state; columns: every family among the version's playbooks. A cell holds the best visible posterior
 * (highest pPositive, then mean, then playbookId) among the active playbooks of that family allowing that state, or nulls.
 */
export function visibleNiche(outcomes: readonly VisibleOutcome[], version: VersionRegistered, defs: DefinitionLibrary,
  allocation: AllocationConfig): NicheCell[] {
  const post = visiblePosteriors(outcomes, version, defs, allocation);
  const scopes = playbookScopes(version).map((s) => ({ scope: s, def: defs.playbook(s.playbookHash).def }));
  const families = [...new Set(scopes.map((s) => s.def.family))].sort(cmp);
  const out: NicheCell[] = [];
  for (const state of CATALOG.marketStates) {
    for (const family of families) {
      let best: { id: string; p: CellPosterior } | null = null;
      for (const { scope, def } of scopes) {
        if (scope.status !== "active" || def.family !== family || !def.allowedStates.includes(state)) continue;
        const p = post.get(`${scope.playbookId}|${state}`)!;
        if (best === null || p.pPositive > best.p.pPositive || (p.pPositive === best.p.pPositive && p.mean > best.p.mean)) best = { id: scope.playbookId, p };
      }
      out.push({ state, family, bestPlaybookId: best?.id ?? null, pPositive: best?.p.pPositive ?? null, mean: best?.p.mean ?? null });
    }
  }
  return out;
}

const REASON_CODE = /^[A-Z][A-Z0-9_]*(:[A-Z0-9_]+)?$/, REASON_PREFIX = /^[A-Z][A-Z0-9_]*(?=:)/;

/**
 * Reason codes reach the proposer only in code shape (`CODE` or `CODE:QUALIFIER`, upper case; digits allowed after the
 * code's first letter and in the qualifier, e.g. TOUCHES_L0), so no gate can slip a statistic in through a reason.
 * `OPERATOR:<message>` carries free text and is cut to `OPERATOR`; any other non-conforming reason is cut to its code prefix if it has one, else `REDACTED`.
 */
export function sanitizeReason(reason: string): string {
  if (reason.startsWith("OPERATOR:")) return "OPERATOR";
  if (REASON_CODE.test(reason)) return reason;
  return REASON_PREFIX.exec(reason)?.[0] ?? "REDACTED";
}

/**
 * Decision 8: operator, diff, hypothesis, gate reached, outcome and reason codes (sanitized) only; statistics and anything
 * else dropped.
 */
export function stripForProposer(hit: ArchiveHit & { stats?: unknown }): ArchiveHit {
  return {
    scope: hit.scope, operator: hit.operator, diff: structuredClone(hit.diff), hypothesis: hit.hypothesis, source: hit.source,
    reached: hit.reached, outcome: hit.outcome, reasons: hit.reasons.map(sanitizeReason), ageDecisionDays: hit.ageDecisionDays,
  };
}

const ISO_DATE = /(?=(\d{4}-\d{2}-\d{2}))/g;

/**
 * Every substring shaped like an ISO-8601 extended calendar date, `dddd-dd-dd` (ASCII digits), wherever it occurs: whole
 * string values, keys, inside longer strings (ids such as `ref:strong-portfolio:2025-03-05:sh600010`), and overlapping
 * occurrences. No validity filter: `2025-13-45` is reported too, so the self-check refuses it (it has no role).
 * Not matched: the basic form `dddddddd` (hex hashes would read as dates) and unpadded forms such as `2025-3-8`.
 * Unique, in order of first appearance.
 */
export function datesIn(json: string): IsoDate[] {
  const seen = new Set<IsoDate>();
  for (const m of json.matchAll(ISO_DATE)) seen.add(m[1]!);
  return [...seen];
}

function assertVisible(view: VisibleView, split: Split): void {
  for (const d of datesIn(canonicalJson(view))) {
    let role: DataRole;
    try {
      role = split.roleOf(d);
    } catch {
      throw new ViewLeakError(`proposer view contains ${d}, which has no data role`);
    }
    if (!VISIBLE_ROLES.has(role)) throw new ViewLeakError(`proposer view contains ${d} (role ${role})`);
  }
}

/** Proposals of `records` submitted fewer than `windowDays` decision days ago, with their latest verdict; youngest first. */
function recentProposals(records: readonly LedgerRecord[], today: IsoDate, windowDays: number,
  decisionDayIndex: (d: IsoDate) => number): ArchiveHit[] {
  const proposals: Proposal[] = [];
  const last = new Map<string, { gate: GateName; outcome: GateOutcome; reasons: string[] }>();
  for (const r of records) {
    if (r.type === "ProposalSubmitted") proposals.push(r.payload.proposal);
    else if (r.type === "GateVerdict") last.set(r.payload.proposalId, r.payload);
  }
  const now = decisionDayIndex(today);
  const hits: ArchiveHit[] = [];
  for (const p of proposals) {
    const v = last.get(p.proposalId);
    if (v === undefined) continue; // not yet decided at any gate
    // An age is not a date: ages of submissions made in FORWARD_SEALED weeks (or any hidden-role day) are deliberately allowed.
    const age = now - decisionDayIndex(p.submittedOn);
    if (age < 0 || age >= windowDays) continue;
    hits.push(stripForProposer({
      scope: p.scope, operator: p.operator, diff: p.diff, hypothesis: p.hypothesis.text, source: p.source,
      reached: v.gate, outcome: v.outcome, reasons: v.reasons, ageDecisionDays: age,
    }));
  }
  return hits.sort((a, b) => a.ageDecisionDays - b.ageDecisionDays);
}

/**
 * The proposer's view. `stats` supplies the quarterly trial budget (the same one G0 checks). `dormant` ("off in every
 * state") is judged on visible evidence: an active playbook every allowed state of which has a visible posterior at or
 * below the allocation's offThreshold. No evidence (p ≈ 0.5) or the hysteresis band is not dormant. (The applied
 * allocation table reads every role, so it is not consulted.) byState is keyed by playbookId, so old-hash and challenger
 * outcomes of the same playbook merge.
 */
export function buildVisibleView(i: { records: readonly LedgerRecord[]; devLedger: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; allocation: AllocationConfig; stats: StatsConfig; today: IsoDate; decisionDayIndex: (d: IsoDate) => number;
  addendum4: E4Addendum }): VisibleView {
  // States by the labels of the version's state rules (forward days relabelled after a state_rules change, E4 Task 7); a
  // version without a state_rules scope keeps the signals' own states.
  const rules = i.version.scopes.state_rules;
  const labels = rules?.kind === "state_rules" ? labelsFor(i.records, rules.ruleVersion) : undefined;
  const outcomes = visibleOutcomes(i.records, i.devLedger, i.split, labels);
  const post = visiblePosteriors(outcomes, i.version, i.defs, i.allocation);
  const agg = visibleAggregate([...i.devLedger, ...i.records], i.split, labels).byPlaybookState;
  const playbooks = playbookScopes(i.version).map((s) => {
    const def = structuredClone(i.defs.playbook(s.playbookHash).def);
    const byState: VisibleView["playbooks"][number]["byState"] = {};
    for (const state of CATALOG.marketStates) {
      // visibleAggregate keys by playbookId: outcomes of old and challenger hashes of this playbook are counted here too.
      const c = agg[`${s.playbookId}|${state}`];
      if (c === undefined) continue;
      const topTags = Object.entries(c.tags).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, TOP_TAGS).map(([t]) => t);
      byState[state] = { signals: c.signals, filled: c.filled, meanR: c.filled > 0 ? c.sumR / c.filled : null, topTags };
    }
    const dormant = s.status === "active" && def.allowedStates.length > 0
      && def.allowedStates.every((st) => post.get(`${s.playbookId}|${st}`)!.pPositive <= i.allocation.offThreshold + P_TOL);
    return { playbookId: s.playbookId, family: def.family, status: s.status, dormant, allowedStates: [...def.allowedStates], def, byState };
  });
  const view: VisibleView = {
    asOfAge: 0,
    playbooks,
    lossClusters: lossClusters(outcomes, i.addendum4.proposer.lossCluster),
    niche: visibleNiche(outcomes, i.version, i.defs, i.allocation),
    recentProposals: recentProposals(i.records, i.today, i.addendum4.duplicateWindowDays, i.decisionDayIndex),
    trialBudget: Object.keys(i.version.scopes).sort(cmp)
      .map((scope) => ({ scope, used: trialsThisQuarter(i.records, scope, i.today), budget: i.stats.trials.quarterlyBudget })),
  };
  assertVisible(view, i.split);
  return view;
}

// G2 forward evidence for every kind of proposal (E4 Task 6). An activation is its playbook against cash (E3); a local
// change is the new playbook hash against the old one on the days the playbook allows; a global change is a challenger
// arm against arm:incumbent. A challenger arm has its own id (arm:challenger:<proposalId>) and its own allocation tables
// (ChallengerTableFrozen): it never feeds the live allocation, the monitors or the budget instruction, which read only
// their own arm ids and AllocationFrozen. Statistics stay in E2 (the gates call g2Decide / nonInferiority on these series).
import type { IsoDate } from "#data/types.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationConfig, AllocationState } from "#evaluation/allocation.ts";
import { armDayScore } from "#evaluation/day-score.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenAbsolute, screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts, ScreenResult } from "#evaluation/screens.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import type {
  ArmDayScore, ChallengerTableFrozen, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, ScopeDef, SlippageProfile, VersionRegistered,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { EMPTY_ALLOCATION, INCUMBENT_ARM_ID, allocationEvidence, sharesFor } from "#evolution/allocation-layer.ts";
import { defHashOf } from "#evolution/definitions.ts";
import { labelsAsOfDay, labelsFor, ruleVersionInForce } from "#evolution/labels.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import type { InFlight } from "#evolution/gates.ts";
import { LOCAL_PREFIX, foldVersions } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

export class ChallengerError extends Error {}

export interface G2Series { challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number; observed: { signalsPerDay: number; fillRate: number } }

export function challengerArmId(proposalId: string): string {
  return `arm:challenger:${proposalId}`;
}

type Kind = "ACTIVATION" | "LOCAL" | "GLOBAL";
type PlaybookScope = Extract<ScopeDef, { kind: "playbook" }>;

/** How a proposal's forward evidence is formed. Agent-scope proposals have none here (agent-scoring.ts / agent-gates.ts, E5 Task 9). */
export function seriesKind(p: Proposal): Kind {
  if (p.operator === "playbook_activate") return "ACTIVATION";
  if (p.operator === "state_rule_patch" || p.operator === "allocation_config_patch") return "GLOBAL";
  if (p.newDef.kind === "playbook") return "LOCAL";
  throw new ChallengerError(`proposal ${p.proposalId}: no G2 evidence for ${p.operator}`);
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const shadowing = (f: InFlight): boolean => f.phase === "G2" || f.phase === "OBSERVATION";

/**
 * The verdict that put a proposal into G2: its G1 PASS, or the G0 PASS of a NO_REPLAY proposal (which skips G1). `index`
 * is the record index (G2 slots go by it), `date` the verdict day; null if the proposal never entered G2.
 */
export function g2Entry(records: readonly LedgerRecord[], proposalId: string): { index: number; date: IsoDate } | null {
  let noReplay = false;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.type === "ProposalSubmitted" && r.payload.proposal.proposalId === proposalId) noReplay = r.payload.proposal.channel === "NO_REPLAY";
    else if (r.type === "GateVerdict" && r.payload.proposalId === proposalId && r.payload.outcome === "PASS"
      && (r.payload.gate === "G1" || (r.payload.gate === "G0" && noReplay))) return { index: i, date: r.payload.date };
  }
  return null;
}

/** The definition a promoted proposal replaced: `previous[scope]` of the version its Promotion registered. */
function replacedDef(records: readonly LedgerRecord[], p: Proposal): ScopeDef {
  const promo = records.findLast((r) => r.type === "Promotion" && r.payload.proposalId === p.proposalId);
  if (promo?.type !== "Promotion") throw new ChallengerError(`proposal ${p.proposalId} has no Promotion`);
  const v = records.find((r) => r.type === "VersionRegistered" && r.payload.versionId === promo.payload.toVersionId);
  const d = v?.type === "VersionRegistered" ? v.payload.previous[p.scope] : undefined;
  if (d === undefined || d === null) throw new ChallengerError(`proposal ${p.proposalId}: the promoted version records no previous ${p.scope}`);
  return d;
}

/** The scope definition of the proposal's base version (what a local change is judged against). */
function baseDef(versions: VersionIndex, p: Proposal): ScopeDef {
  const d = versions.versions.find((v) => v.versionId === p.baseVersionId)?.scopes[p.scope];
  if (d === undefined) throw new ChallengerError(`proposal ${p.proposalId}: base version ${p.baseVersionId} has no ${p.scope}`);
  return d;
}

/** Allowed states of a stored playbook definition (read from its DefinitionStored body); null if it is not stored. */
function storedAllowedStates(records: readonly LedgerRecord[], hash: string): MarketState[] | null {
  const d = records.find((r) => r.type === "DefinitionStored" && r.payload.kind === "playbook" && r.payload.defHash === hash);
  return d?.type === "DefinitionStored" ? (d.payload.body as PlaybookDef).allowedStates : null;
}

/**
 * States a local pair counts (ruling, fix round 1): the union of the old and the new definition's allowedStates, so an
 * allowed_states_patch that adds a state shows its gain there. The new definition's states are read from its body when
 * stored, else derived from the diff (only allowed_states_patch changes allowedStates: old ∪ diff.add).
 */
function countedStates(records: readonly LedgerRecord[], p: Proposal, oldHash: string, newHash: string): Set<MarketState> {
  const old = storedAllowedStates(records, oldHash);
  if (old === null) throw new ChallengerError(`playbook definition ${oldHash} is not stored`);
  const neu = storedAllowedStates(records, newHash)
    ?? (p.operator === "allowed_states_patch" ? [...old, ...((p.diff as { add?: MarketState[] }).add ?? [])] : old);
  return new Set([...old, ...neu]);
}

/**
 * Signal-day labels of one rule version (default: the version in force on the current runner day; E4 Task 7 relabels
 * every earlier runner day with it on its effective day). `dates` ascending.
 */
function signalLabels(records: readonly LedgerRecord[], versions: VersionIndex, ruleVersion: string = ruleVersionInForce(records, versions)): { labels: Map<IsoDate, MarketState>; dates: IsoDate[] } {
  const labels = labelsFor(records, ruleVersion);
  return { labels, dates: [...labels.keys()].sort(cmp) };
}

/** The last labelled (runner) day before decision day D: its signal day. */
function signalDay(dates: readonly IsoDate[], D: IsoDate): IsoDate | null {
  let lo = 0, hi = dates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid]! < D) lo = mid + 1; else hi = mid;
  }
  return lo === 0 ? null : dates[lo - 1]!;
}

interface Detail {
  series: G2Series;
  /** Selected signal ids of each side, for the screens' exposure counts. */
  challengerSelected: string[]; incumbentSelected: string[];
  violations: number; outcomes: Map<string, Outcome>;
}

function outcomesOf(records: readonly LedgerRecord[]): Map<string, Outcome> {
  const out = new Map<string, Outcome>();
  for (const r of records) if (r.type === "OutcomeSettled" && r.payload.profile === "base") out.set(r.payload.signalId, r.payload);
  return out;
}

function exposure(selected: readonly string[], outcomes: ReadonlyMap<string, Outcome>): ExposureCounts {
  const picked = selected.map((id) => outcomes.get(id));
  const filled = picked.filter((o) => o?.status === "FILLED");
  return { filled: filled.length, unfillable: picked.filter((o) => o?.status === "UNFILLABLE").length, exitBlocked: filled.filter((o) => o!.blockedDays > 0).length };
}

function observedOf(selected: readonly string[], days: number, outcomes: ReadonlyMap<string, Outcome>): G2Series["observed"] {
  const e = exposure(selected, outcomes);
  return { signalsPerDay: days > 0 ? selected.length / days : 0, fillRate: e.filled + e.unfillable > 0 ? e.filled / (e.filled + e.unfillable) : 0 };
}

const asDaily = (d: PlaybookDayScore): DailyScore => ({ date: d.decisionDate, score: d.score, complete: d.status === "SCORED" });

function invalidExits(records: readonly LedgerRecord[], hashes: ReadonlySet<string>, after: IsoDate): number {
  // Signals of day `after` decide on the next day, so they belong to the forward window.
  return records.filter((r) => r.type === "SignalRejected" && r.payload.reason === "INVALID_EXIT" && hashes.has(r.payload.playbookHash)
    && r.payload.signalDate >= after).length;
}

/** Base-profile day scores of `hash` with decisionDate > after, by decision date. */
function playbookDays(records: readonly LedgerRecord[], hash: string, after: IsoDate): Map<IsoDate, PlaybookDayScore> {
  const out = new Map<IsoDate, PlaybookDayScore>();
  for (const r of records) {
    if (r.type === "PlaybookDayScored" && r.payload.playbookHash === hash && r.payload.profile === "base" && r.payload.decisionDate > after) {
      out.set(r.payload.decisionDate, r.payload);
    }
  }
  return out;
}

/** E3 activation: the playbook's day scores against 0 on the same dates; diffSignals = its selected signals. */
function activationDetail(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): Detail {
  const nd = f.proposal.newDef as PlaybookScope;
  const days = [...playbookDays(records, nd.playbookHash, after).values()].sort((a, b) => cmp(a.decisionDate, b.decisionDate));
  const outcomes = outcomesOf(records);
  const selected = days.flatMap((d) => d.selected);
  return {
    series: {
      challenger: days.map(asDaily), incumbent: days.map((d) => ({ date: d.decisionDate, score: 0, complete: true })),
      diffSignals: selected.length, observed: observedOf(selected, days.length, outcomes),
    },
    challengerSelected: selected, incumbentSelected: [], violations: invalidExits(records, new Set([nd.playbookHash]), after), outcomes,
  };
}

/**
 * Local: the new hash's day scores against the old hash's (the base version's definition), on the decision days both
 * sides scored whose signal-day label (rule version in force, or `ruleVersion`) the old or the new definition allows. A
 * retirement scores the new side 0 on the old side's days. diffSignals sums, over those days, the symmetric difference of
 * the two sides' selected codes.
 */
function localDetail(f: InFlight, records: readonly LedgerRecord[], after: IsoDate, ruleVersion?: string): Detail {
  const p = f.proposal, nd = p.newDef as PlaybookScope;
  const versions = foldVersions(records);
  const base = baseDef(versions, p);
  if (base.kind !== "playbook") throw new ChallengerError(`proposal ${p.proposalId}: ${p.scope} is not a playbook scope`);
  const retire = nd.status === "retired";
  const allowed = countedStates(records, p, base.playbookHash, nd.playbookHash);
  const { labels, dates } = signalLabels(records, versions, ruleVersion);
  const old = playbookDays(records, base.playbookHash, after);
  const neu = retire ? null : playbookDays(records, nd.playbookHash, after);
  const codeOf = new Map<string, string>();
  for (const r of records) if (r.type === "SignalEmitted") codeOf.set(r.payload.signalId, r.payload.code);
  const codes = (ids: readonly string[]): Set<string> => new Set(ids.map((id) => codeOf.get(id) ?? id));

  const challenger: DailyScore[] = [], incumbent: DailyScore[] = [], challengerSelected: string[] = [], incumbentSelected: string[] = [];
  let diffSignals = 0;
  for (const D of [...old.keys()].sort(cmp)) {
    const o = old.get(D)!;
    const c = neu === null ? null : neu.get(D);
    if (c === undefined) continue;
    const t = signalDay(dates, D);
    if (t === null || !allowed.has(labels.get(t)!)) continue;
    incumbent.push(asDaily(o));
    challenger.push(c === null ? { date: D, score: 0, complete: true } : asDaily(c));
    const a = codes(c?.selected ?? []), b = codes(o.selected);
    diffSignals += [...a].filter((x) => !b.has(x)).length + [...b].filter((x) => !a.has(x)).length;
    challengerSelected.push(...(c?.selected ?? []));
    incumbentSelected.push(...o.selected);
  }
  const outcomes = outcomesOf(records);
  return {
    series: { challenger, incumbent, diffSignals, observed: observedOf(challengerSelected, challenger.length, outcomes) },
    challengerSelected, incumbentSelected, violations: retire ? 0 : invalidExits(records, new Set([nd.playbookHash]), after), outcomes,
  };
}

/**
 * Global: arm:challenger:<id> against arm:incumbent on the days both arms scored after `after`. From the promotion on
 * (observation) the challenger arm shadows the replaced definition, so the sides swap: arm:incumbent is the new definition
 * and the challenger arm the previous one. diffSignals counts the selected signals of every playbook whose share differs
 * between the two arms that day.
 */
function globalDetail(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): Detail {
  const p = f.proposal, armC = challengerArmId(p.proposalId);
  const swapped = f.promotedOn !== null && after >= f.promotedOn;
  const arms = new Map<string, Map<IsoDate, ArmDayScore>>([[armC, new Map()], [INCUMBENT_ARM_ID, new Map()]]);
  for (const r of records) {
    if (r.type === "ArmDayScored" && r.payload.profile === "base" && r.payload.decisionDate > after) arms.get(r.payload.armId)?.set(r.payload.decisionDate, r.payload);
  }
  const ch = arms.get(swapped ? INCUMBENT_ARM_ID : armC)!, inc = arms.get(swapped ? armC : INCUMBENT_ARM_ID)!;
  const versions = foldVersions(records);
  const { dates } = signalLabels(records, versions);
  const dayScores = new Map<string, PlaybookDayScore>();
  for (const r of records) if (r.type === "PlaybookDayScored" && r.payload.profile === "base") dayScores.set(`${r.payload.playbookHash}|${r.payload.decisionDate}`, r.payload);
  const selectedOf = (playbookId: string, D: IsoDate): string[] => {
    const t = signalDay(dates, D);
    const scope = t === null ? undefined : versions.at(t).scopes[`${LOCAL_PREFIX}${playbookId}`];
    return scope?.kind === "playbook" ? dayScores.get(`${scope.playbookHash}|${D}`)?.selected ?? [] : [];
  };

  const challenger: DailyScore[] = [], incumbent: DailyScore[] = [], challengerSelected: string[] = [], incumbentSelected: string[] = [];
  let diffSignals = 0;
  for (const D of [...ch.keys()].filter((d) => inc.has(d)).sort(cmp)) {
    const a = ch.get(D)!, b = inc.get(D)!;
    challenger.push({ date: D, score: a.score, complete: a.status === "SCORED" });
    incumbent.push({ date: D, score: b.score, complete: b.status === "SCORED" });
    const shareA = new Map(a.components.map((c) => [c.playbookId, c.share])), shareB = new Map(b.components.map((c) => [c.playbookId, c.share]));
    for (const id of [...new Set([...shareA.keys(), ...shareB.keys()])].sort(cmp)) {
      if ((shareA.get(id) ?? 0) !== (shareB.get(id) ?? 0)) diffSignals += selectedOf(id, D).length;
    }
    for (const c of a.components) if (c.share > 0) challengerSelected.push(...selectedOf(c.playbookId, D));
    for (const c of b.components) if (c.share > 0) incumbentSelected.push(...selectedOf(c.playbookId, D));
  }
  const outcomes = outcomesOf(records);
  const active = new Set(Object.values(versions.current().scopes).flatMap((d) => (d.kind === "playbook" && d.status === "active" ? [d.playbookHash] : [])));
  return {
    series: { challenger, incumbent, diffSignals, observed: observedOf(challengerSelected, challenger.length, outcomes) },
    challengerSelected, incumbentSelected, violations: invalidExits(records, active, after), outcomes,
  };
}

function detail(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): Detail {
  switch (seriesKind(f.proposal)) {
    case "ACTIVATION": return activationDetail(f, records, after);
    case "LOCAL": return localDetail(f, records, after);
    case "GLOBAL": return globalDetail(f, records, after);
  }
}

/** The forward pair of a proposal after `after` (registration for G2, the promotion day for the observation period). */
export function challengerSeries(f: InFlight, records: readonly LedgerRecord[], after: IsoDate): G2Series {
  return detail(f, records, after).series;
}

/**
 * The decision days of a local or activation proposal's pair after `after` with the signal-day labels of `ruleVersion`
 * (E4 Task 7: the days before and after a relabel). An activation's days do not depend on labels.
 */
export function countedDays(f: InFlight, records: readonly LedgerRecord[], after: IsoDate, ruleVersion: string): IsoDate[] {
  const kind = seriesKind(f.proposal);
  if (kind === "GLOBAL") throw new ChallengerError(`proposal ${f.proposal.proposalId}: a global pair is its own challenger arm`);
  const d = kind === "LOCAL" ? localDetail(f, records, after, ruleVersion) : activationDetail(f, records, after);
  return d.series.challenger.map((x) => x.date);
}

/**
 * Screens of the forward pair: absolute for an activation (against cash, as in E3), relative for a local or global change
 * (as their G1 is). Thresholds from `stats.screens`.
 */
export function g2Screens(f: InFlight, records: readonly LedgerRecord[], after: IsoDate, stats: StatsConfig): ScreenResult {
  const d = detail(f, records, after);
  const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));
  if (seriesKind(f.proposal) === "ACTIVATION") {
    return screenAbsolute({ violations: d.violations, scores: usable(d.series.challenger), exposure: exposure(d.challengerSelected, d.outcomes) }, stats.screens);
  }
  return screenRelative({
    violations: d.violations, challenger: usable(d.series.challenger), incumbent: usable(d.series.incumbent),
    challengerExposure: exposure(d.challengerSelected, d.outcomes), incumbentExposure: exposure(d.incumbentSelected, d.outcomes),
  }, stats.screens);
}

/**
 * The allocation config an allocation_config_patch proposes: stored, or its diff applied to the base version's config. The
 * result must hash to the proposal's configHash.
 */
function proposedConfig(p: Proposal, records: readonly LedgerRecord[], defs: DefinitionLibrary): AllocationConfig {
  const nd = p.newDef;
  if (nd.kind !== "allocation_config") throw new ChallengerError(`proposal ${p.proposalId} does not change the allocation config`);
  if (defs.has(nd.configHash)) return defs.allocationConfig(nd.configHash);
  const base = baseDef(foldVersions(records), p);
  if (base.kind !== "allocation_config") throw new ChallengerError(`proposal ${p.proposalId}: base ${p.scope} is not an allocation config`);
  const patch = (p.diff as { config?: Partial<AllocationConfig> }).config ?? {};
  const body: AllocationConfig = { ...defs.allocationConfig(base.configHash), ...patch };
  if (defHashOf("allocation_config", body) !== nd.configHash) throw new ChallengerError(`proposal ${p.proposalId}: its diff does not rebuild ${nd.configHash}`);
  return body;
}

/**
 * Spec revision 2026-11-28 (review I1): the allocation config an in-flight allocation_config_patch could still put in
 * force — the proposed config while in G1 or G2 (by promotion), the replaced config while in OBSERVATION with the promoted
 * config still in force (by rollback). Null for any other proposal or phase. `revise-ruler` checks it against a lowered
 * shareCap bound; promotion and rollback themselves are never blocked.
 */
export function pendingAllocationConfig(records: readonly LedgerRecord[], f: InFlight, defs: DefinitionLibrary): AllocationConfig | null {
  const p = f.proposal;
  if (p.operator !== "allocation_config_patch" || p.newDef.kind !== "allocation_config") return null;
  if (f.phase === "G1" || f.phase === "G2") return proposedConfig(p, records, defs);
  if (f.phase !== "OBSERVATION") return null;
  const inForce = foldVersions(records).current().scopes[p.scope];
  if (inForce?.kind !== "allocation_config" || inForce.configHash !== p.newDef.configHash) return null; // a rollback restores nothing
  const was = replacedDef(records, p);
  if (was.kind !== "allocation_config") throw new ChallengerError(`proposal ${p.proposalId}: replaced ${p.scope} is not an allocation config`);
  return defs.allocationConfig(was.configHash);
}

/**
 * The challenger's allocation table effective `effectiveDate`, continued day by day: an allocation_config_patch in G2 with
 * the proposed config, in OBSERVATION with the replaced one (the side not in force). The previous table is the proposal's
 * last ChallengerTableFrozen of the same phase; the first one of a phase continues from the incumbent's adaptive table
 * before `effectiveDate`, so both start alike and differ only by config. In OBSERVATION (design §11.4: the new definition
 * against the previous one) that is the replaced config's own live trajectory, not the challenger's G2 trajectory (E4
 * Task 7). Evidence and allowed cells are the version's (`version`), with `replayPriors` (the development-ledger priors the
 * live table uses, so the two tables differ only by config) and `labels` (the in-force labels, as the live table).
 * Departure from the plan's signature: `replayPriors`, `labels` added; `basis` dropped (ChallengerTableFrozen carries none).
 * Null for any other proposal.
 */
export function challengerTables(records: readonly LedgerRecord[], f: InFlight, ctx: {
  version: VersionRegistered; defs: DefinitionLibrary; effectiveDate: IsoDate; replayPriors: ReadonlyMap<string, { mean: number; n: number }>;
  labels?: ReadonlyMap<IsoDate, MarketState>;
}): ChallengerTableFrozen | null {
  const p = f.proposal;
  if (p.operator !== "allocation_config_patch" || !shadowing(f)) return null;
  let config: AllocationConfig;
  if (f.phase === "OBSERVATION") {
    const was = replacedDef(records, p);
    if (was.kind !== "allocation_config") throw new ChallengerError(`proposal ${p.proposalId}: replaced ${p.scope} is not an allocation config`);
    config = ctx.defs.allocationConfig(was.configHash);
  } else {
    config = proposedConfig(p, records, ctx.defs);
  }
  // Tables of the observation period take effect after the promotion day; the G2 ones on or before it.
  const observing = f.phase === "OBSERVATION";
  const last = records.findLast((r) => r.type === "ChallengerTableFrozen" && r.payload.proposalId === p.proposalId
    && (!observing || r.payload.effectiveDate > f.promotedOn!));
  const live = records.findLast((r) => r.type === "AllocationFrozen" && r.payload.effectiveDate < ctx.effectiveDate);
  const prev: AllocationState = last?.type === "ChallengerTableFrozen" ? last.payload.table : live?.type === "AllocationFrozen" ? live.payload.adaptive : EMPTY_ALLOCATION;
  const allowed: Record<string, MarketState[]> = {};
  for (const d of Object.values(ctx.version.scopes)) if (d.kind === "playbook" && d.status === "active") allowed[d.playbookId] = [...ctx.defs.playbook(d.playbookHash).def.allowedStates];
  const evidence = allocationEvidence(records, ctx.version, ctx.defs, ctx.replayPriors, ctx.labels);
  const table = nextAllocation(prev, cellPosteriors(evidence, config), allowed, config);
  return { proposalId: p.proposalId, effectiveDate: ctx.effectiveDate, table: structuredClone(table) };
}

/**
 * Day scores of a global proposal's challenger arm (G2 and OBSERVATION only) for every decision day D it has a table for
 * and has not been scored for. allocation_config_patch: the proposal's ChallengerTableFrozen of D, rows by the incumbent's
 * label of prevTradingDay(D). state_rule_patch: the incumbent's applied table of D (from the day after the proposal entered
 * G2), rows by the label of prevTradingDay(D) under the proposed rules — the replaced rules once promoted (D after the
 * promotion day). Components and readiness as in dynamicArmScores: a playbook with share > 0, the day score of the hash in
 * force on prevTradingDay(D); a day waits until every component is scored. `labelerFor` gives a labeler by rule version.
 * `profile` (not in the plan's signature) is the run's profile, as for dynamicArmScores.
 */
export function challengerArmScores(records: readonly LedgerRecord[], f: InFlight, newDays: readonly PlaybookDayScore[],
  labelerFor: (ruleVersion: string) => StateLabeler, prevTradingDay: (d: IsoDate) => IsoDate | null, profile: SlippageProfile = "base"): ArmDayScore[] {
  const p = f.proposal;
  // An agent-scope proposal has no series kind (agent-scoring.ts scores its arm); shadowing first for the rest.
  if (!shadowing(f) || p.newDef.kind === "agent" || seriesKind(p) !== "GLOBAL") return [];
  const armId = challengerArmId(p.proposalId);
  const done = new Set<IsoDate>();
  const days = new Map<string, PlaybookDayScore>();
  const tables = new Map<IsoDate, AllocationState>();
  const entry = g2Entry(records, p.proposalId);
  for (const r of records) {
    if (r.type === "ArmDayScored" && r.payload.armId === armId) done.add(r.payload.decisionDate);
    else if (r.type === "PlaybookDayScored") days.set(`${r.payload.playbookHash}|${r.payload.decisionDate}`, r.payload);
    else if (p.operator === "allocation_config_patch" && r.type === "ChallengerTableFrozen" && r.payload.proposalId === p.proposalId) tables.set(r.payload.effectiveDate, r.payload.table);
    else if (p.operator === "state_rule_patch" && r.type === "AllocationFrozen" && entry !== null && r.payload.effectiveDate > entry.date) tables.set(r.payload.effectiveDate, r.payload.applied);
  }
  for (const d of newDays) days.set(`${d.playbookHash}|${d.decisionDate}`, d);
  const versions = foldVersions(records);
  let replaced: string | null = null;
  const ruleVersionOn = (D: IsoDate): string => {
    if (f.promotedOn !== null && D > f.promotedOn) {
      replaced ??= (() => { const d = replacedDef(records, p); if (d.kind !== "state_rules") throw new ChallengerError(`proposal ${p.proposalId}: replaced rules missing`); return d.ruleVersion; })();
      return replaced;
    }
    return (p.newDef as Extract<ScopeDef, { kind: "state_rules" }>).ruleVersion;
  };
  /** The incumbent's label of t: the one of the rule version in force on t (as the live arms take it). */
  const asOfDay = labelsAsOfDay(records, versions);
  const incumbentLabel = (t: IsoDate): MarketState | undefined => asOfDay.get(t);

  const out: ArmDayScore[] = [];
  for (const D of [...tables.keys()].sort(cmp)) {
    if (done.has(D)) continue;
    const t = prevTradingDay(D);
    if (t === null) throw new ChallengerError(`challenger arm: no trading day before ${D}`);
    const state = p.operator === "state_rule_patch" ? labelerFor(ruleVersionOn(D)).label(t).state : incumbentLabel(t);
    if (state === undefined) throw new ChallengerError(`challenger arm: no market state label for ${t}`);
    const table = tables.get(D)!;
    const emitting = versions.at(t);
    const components: { playbookId: string; share: number; day: PlaybookDayScore }[] = [];
    let ready = true;
    for (const playbookId of Object.keys(table.shares).sort(cmp)) {
      const share = sharesFor(table, playbookId, state);
      if (!(share > 0)) continue;
      const scope = emitting.scopes[`${LOCAL_PREFIX}${playbookId}`];
      if (scope === undefined || scope.kind !== "playbook") throw new ChallengerError(`challenger arm: ${playbookId} has no playbook scope on ${t}`);
      const day = days.get(`${scope.playbookHash}|${D}`);
      if (day === undefined) { ready = false; break; }
      if (day.profile !== profile) throw new ChallengerError(`challenger arm: day score of ${playbookId} on ${D} is profile ${day.profile}, expected ${profile}`);
      components.push({ playbookId, share, day });
    }
    if (!ready) continue;
    const result = armDayScore(components);
    if (result.status === "PENDING") throw new ChallengerError(`challenger arm on ${D} is pending although every component is scored`);
    out.push({
      armId, decisionDate: D, profile, state, status: result.status, score: result.score,
      components: components.map((c) => ({ playbookId: c.playbookId, share: c.share, score: c.day.score })),
    });
  }
  return out;
}

// The never-delete archive (E4 Task 9, design §11.5, decisions 8 and 13). Nothing is removed: a proposal, its verdicts, the
// versions it produced and every playbook hash ever seen stay, and a change shows up only as a new status in a hash's
// history (a replaced hash ends as "retired"; it is not erased).
//
// Two audiences. `buildArchive`, `fullNiche` and `searchArchive(..., "HUMAN")` read ALL data roles and are for people and
// the weekly report. The proposer gets only `searchArchive(..., "PROPOSER")`, which returns what `stripForProposer`
// (views.ts) produces: no statistics, no dates (an age in decision days), whitelisted reason codes, and no number that comes
// from a hidden role. Nothing in views.ts imports this file, so the all-roles functions are not reachable from the proposer's view.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type {
  GateName, GateOutcome, GateVerdict, LedgerRecord, MarketState, Operator, Outcome, Proposal, ScopeId, ScopeStatus, Signal,
  VersionRegistered,
} from "#ledger/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { labelsAsOfDay, labelsFor, ruleVersionOf } from "#evolution/labels.ts";
import { foldVersions } from "#evolution/versions.ts";
import { ViewLeakError, assertVisible, stripForProposer, visibleNiche } from "#evolution/views.ts";
import type { ArchiveHit, NicheCell, VisibleOutcome } from "#evolution/views.ts";

export interface ArchiveEntry {
  proposal: Proposal; verdicts: GateVerdict[]; promotedVersionId: string | null; rolledBack: boolean; finalOutcome: GateOutcome | null;
}
export interface DefinitionRecord {
  playbookHash: string; playbookId: string; family: string; statusHistory: { date: IsoDate; status: ScopeStatus | "challenger" }[];
  byState: Partial<Record<MarketState, { all: { n: number; meanR: number | null }; recent: { n: number; meanR: number | null } }>>;
}
export interface ArchiveIndex { entries: ArchiveEntry[]; definitions: DefinitionRecord[]; versions: VersionRegistered[] }

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
/** Outcomes that ended a challenger's life without a promotion (it stays in the archive, as "retired"). */
const REJECTED: ReadonlySet<GateOutcome> = new Set(["REJECT", "INSUFFICIENT"]);

interface FilledRow { signal: Signal; r: number; state: MarketState }

/** FILLED outcomes with a finite r over ALL roles, signalDate then signalId order; a repeated signalId counts once. */
function filledRows(records: readonly LedgerRecord[], labels: ReadonlyMap<IsoDate, MarketState>): FilledRow[] {
  const signals = new Map<string, Signal>(), outcomes = new Map<string, Outcome>();
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.set(r.payload.signalId, r.payload);
    else if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
  }
  const rows: FilledRow[] = [];
  for (const s of signals.values()) {
    const o = outcomes.get(s.signalId);
    if (o === undefined || o.status !== "FILLED" || o.r === null || !Number.isFinite(o.r)) continue;
    rows.push({ signal: s, r: o.r, state: labels.get(s.signalDate) ?? s.state.state });
  }
  return rows.sort((a, b) => cmp(a.signal.signalDate, b.signal.signalDate) || cmp(a.signal.signalId, b.signal.signalId));
}

/**
 * The whole archive over every record (all data roles): one entry per submitted proposal, one record per playbook hash ever
 * seen, the versions. `recentN` is the number of latest results behind each `recent` column. A proposal's finalOutcome is
 * ROLLBACK once its promotion was rolled back, else the outcome of its last verdict (null before any verdict).
 */
export function buildArchive(records: readonly LedgerRecord[], recentN: number): ArchiveIndex {
  const proposals: Proposal[] = [], verdicts = new Map<string, GateVerdict[]>(), versions: VersionRegistered[] = [];
  const promoted = new Map<string, string>(), rolled = new Set<string>();
  const family = new Map<string, string>(), idOf = new Map<string, string>();
  for (const r of records) {
    switch (r.type) {
      case "ProposalSubmitted": proposals.push(r.payload.proposal); break;
      case "GateVerdict": (verdicts.get(r.payload.proposalId) ?? verdicts.set(r.payload.proposalId, []).get(r.payload.proposalId)!).push(r.payload); break;
      case "VersionRegistered": versions.push(structuredClone(r.payload)); break;
      case "Promotion": promoted.set(r.payload.proposalId, r.payload.toVersionId); break;
      case "Rollback": if (r.payload.proposalId !== null) rolled.add(r.payload.proposalId); break;
      case "DefinitionStored":
        if (r.payload.kind === "playbook") {
          const d = r.payload.body as PlaybookDef;
          family.set(r.payload.defHash, d.family);
          idOf.set(r.payload.defHash, d.id);
        }
        break;
      case "PlaybookRegistered": family.set(r.payload.playbookHash, r.payload.family); idOf.set(r.payload.playbookHash, r.payload.playbookId); break;
      default: break;
    }
  }
  const entries: ArchiveEntry[] = proposals.map((proposal) => {
    const vs = [...(verdicts.get(proposal.proposalId) ?? [])];
    const rolledBack = rolled.has(proposal.proposalId);
    return {
      proposal: structuredClone(proposal), verdicts: structuredClone(vs), promotedVersionId: promoted.get(proposal.proposalId) ?? null,
      rolledBack, finalOutcome: rolledBack ? "ROLLBACK" : (vs[vs.length - 1]?.outcome ?? null),
    };
  });

  // Status history per playbook hash: the status each version gives a hash, "retired" when a version drops a hash that was
  // not retired (decision 13: the replaced hash stays, ends retired), and "challenger" from the G1 pass of a proposal that
  // brings a hash no incumbent scope has.
  const history = new Map<string, { date: IsoDate; status: ScopeStatus | "challenger"; order: number }[]>();
  const last = new Map<string, ScopeStatus | "challenger">();
  const push = (hash: string, date: IsoDate, status: ScopeStatus | "challenger"): void => {
    if (last.get(hash) === status) return;
    last.set(hash, status);
    const h = history.get(hash) ?? [];
    h.push({ date, status, order: h.length });
    history.set(hash, h);
  };
  const versionById = new Map(versions.map((v) => [v.versionId, v]));
  const everInScope = new Set<string>();
  for (const v of versions) {
    const present = new Map<string, ScopeStatus>();
    for (const sc of Object.values(v.scopes)) if (sc.kind === "playbook") { present.set(sc.playbookHash, sc.status); idOf.set(sc.playbookHash, sc.playbookId); }
    for (const [hash, status] of present) { everInScope.add(hash); push(hash, v.effectiveDate, status); }
    for (const [hash, status] of last) if (status !== "retired" && status !== "challenger" && !present.has(hash)) push(hash, v.effectiveDate, "retired");
  }
  const challengers: { hash: string; from: IsoDate; to: IsoDate | null }[] = [];
  for (const e of entries) {
    const nd = e.proposal.newDef;
    if (nd.kind !== "playbook") continue;
    const base = versionById.get(e.proposal.baseVersionId)?.scopes[e.proposal.scope];
    if (base?.kind === "playbook" && base.playbookHash === nd.playbookHash) continue; // activate / retire: same hash
    const g1 = e.verdicts.find((v) => v.gate === "G1" && v.outcome === "PASS");
    if (g1 === undefined) continue;
    idOf.set(nd.playbookHash, nd.playbookId);
    const end = e.verdicts[e.verdicts.length - 1]!;
    challengers.push({ hash: nd.playbookHash, from: g1.date, to: e.finalOutcome !== null && REJECTED.has(e.finalOutcome) && !everInScope.has(nd.playbookHash) ? end.date : null });
  }
  for (const c of challengers) {
    const h = history.get(c.hash) ?? [];
    const at = h.findIndex((x) => x.date >= c.from); // before the first status of that date: the challenger came first
    h.splice(at < 0 ? h.length : at, 0, { date: c.from, status: "challenger", order: -1 });
    if (c.to !== null) h.push({ date: c.to, status: "retired", order: h.length });
    history.set(c.hash, h);
  }

  const first = versions[0]?.effectiveDate;
  const labels = first === undefined ? new Map<IsoDate, MarketState>() : labelsAsOfDay(records, foldVersions(records));
  const rows = filledRows(records, labels);
  const hashes = new Set<string>([...history.keys(), ...family.keys()]);
  const definitions: DefinitionRecord[] = [...hashes].sort(cmp).map((playbookHash) => {
    const byState: DefinitionRecord["byState"] = {};
    const mine = rows.filter((x) => x.signal.playbookHash === playbookHash);
    for (const state of new Set(mine.map((x) => x.state))) {
      const rs = mine.filter((x) => x.state === state).map((x) => x.r);
      const recent = recentN > 0 ? rs.slice(-recentN) : [];
      byState[state] = { all: { n: rs.length, meanR: mean(rs) }, recent: { n: recent.length, meanR: mean(recent) } };
    }
    return {
      playbookHash, playbookId: idOf.get(playbookHash) ?? "", family: family.get(playbookHash) ?? "",
      statusHistory: (history.get(playbookHash) ?? []).sort((a, b) => cmp(a.date, b.date) || a.order - b.order).map(({ date, status }) => ({ date, status })),
      byState,
    };
  });
  return { entries, definitions, versions };
}

export interface ArchiveQuery { scope?: ScopeId; operator?: Operator; outcome?: GateOutcome; text?: string; limit?: number }
export interface ArchiveSearchContext { decisionDayIndex: (d: IsoDate) => number; today: IsoDate }
/** The proposer's search needs the split: every result is date-checked against it (fail closed). */
export interface ProposerSearchContext extends ArchiveSearchContext { split: Split }
const DEFAULT_LIMIT = 20;

/** The hit of a decided entry as of `today`: only verdicts dated on or before it count (no lookahead); null when none. */
function toHit(e: ArchiveEntry, age: number, today: IsoDate): ArchiveHit | null {
  const v = e.verdicts.filter((x) => x.date <= today).at(-1);
  if (v === undefined) return null; // not decided at any gate yet: nothing for a proposer to learn from
  const p = e.proposal;
  return stripForProposer({
    scope: p.scope, operator: p.operator, diff: p.diff, hypothesis: p.hypothesis.text, source: p.source,
    reached: v.gate as GateName, outcome: v.outcome, reasons: v.reasons, ageDecisionDays: age,
  });
}

/**
 * Filters by scope, operator, final outcome and `text` (case-insensitive substring of the hypothesis text or of the reason
 * codes), youngest first (`ageDecisionDays` ascending, ties by proposalId), at most `limit` (default 20).
 * HUMAN gets the entries whole. PROPOSER gets, per decided entry, only `stripForProposer` of its last verdict dated on or
 * before `today`; `outcome` and `text` are matched against that hit alone (what the proposer receives), so no filter can
 * reveal a hidden reason or a later verdict; entries submitted after `today` are dropped. The result is date-checked
 * against `ctx.split` (assertVisible, as buildVisibleView does); a PROPOSER search without a split throws.
 */
export function searchArchive(index: ArchiveIndex, q: ArchiveQuery, audience: "HUMAN", ctx: ArchiveSearchContext): ArchiveEntry[];
export function searchArchive(index: ArchiveIndex, q: ArchiveQuery, audience: "PROPOSER", ctx: ProposerSearchContext): ArchiveHit[];
export function searchArchive(index: ArchiveIndex, q: ArchiveQuery, audience: "HUMAN" | "PROPOSER", ctx: ProposerSearchContext | ArchiveSearchContext): (ArchiveEntry | ArchiveHit)[];
export function searchArchive(index: ArchiveIndex, q: ArchiveQuery, audience: "HUMAN" | "PROPOSER", ctx: ProposerSearchContext | ArchiveSearchContext): (ArchiveEntry | ArchiveHit)[] {
  const split = "split" in ctx ? ctx.split : undefined;
  if (audience === "PROPOSER" && split === undefined) throw new ViewLeakError("a PROPOSER archive search needs the split to check its result");
  const now = ctx.decisionDayIndex(ctx.today), needle = q.text?.toLowerCase();
  const matches = (strings: string[]): boolean => needle === undefined || strings.some((s) => s.toLowerCase().includes(needle));
  const rows = index.entries.flatMap((e): { e: ArchiveEntry; age: number; hit: ArchiveHit | null }[] => {
    const p = e.proposal;
    if ((q.scope !== undefined && p.scope !== q.scope) || (q.operator !== undefined && p.operator !== q.operator)) return [];
    const age = now - ctx.decisionDayIndex(p.submittedOn);
    if (audience === "HUMAN") {
      if (q.outcome !== undefined && e.finalOutcome !== q.outcome) return [];
      return matches([p.hypothesis.text, ...e.verdicts.flatMap((v) => v.reasons)]) ? [{ e, age, hit: null }] : [];
    }
    if (age < 0) return []; // submitted after today
    const hit = toHit(e, age, ctx.today);
    if (hit === null || (q.outcome !== undefined && hit.outcome !== q.outcome) || !matches([hit.hypothesis, ...hit.reasons])) return [];
    return [{ e, age, hit }];
  });
  rows.sort((a, b) => a.age - b.age || cmp(a.e.proposal.proposalId, b.e.proposal.proposalId));
  const top = rows.slice(0, q.limit ?? DEFAULT_LIMIT);
  if (audience === "HUMAN") return top.map((r) => r.e);
  const hits = top.map((r) => r.hit!);
  assertVisible(hits, split!);
  return hits;
}

declare const ALL_ROLES: unique symbol;
/** A niche cell computed from every data role. Marked so it is not mistaken for a `visibleNiche` cell; weekly report and humans only. */
export type FullNicheCell = NicheCell & { readonly [ALL_ROLES]: true };

/**
 * HUMANS AND THE WEEKLY REPORT ONLY. The niche map on the posteriors of ALL roles (hidden VAL, SEALED, FORWARD_SEALED
 * included), by E2 cellPosteriors through visibleNiche's own cell logic. It reveals hidden results: never pass it, or
 * anything derived from it, to the proposer; the proposer's map is `visibleNiche` (views.ts). States come from the labels of
 * the version's rules (labelsFor), else the signals' own.
 */
export function fullNiche(records: readonly LedgerRecord[], version: VersionRegistered, defs: DefinitionLibrary,
  allocation: AllocationConfig): FullNicheCell[] {
  const rules = version.scopes.state_rules;
  const labels = rules?.kind === "state_rules" ? labelsFor(records, ruleVersionOf(version)) : new Map<IsoDate, MarketState>();
  const family = new Map<string, string>();
  for (const r of records) {
    if (r.type === "DefinitionStored" && r.payload.kind === "playbook") family.set(r.payload.defHash, (r.payload.body as PlaybookDef).family);
    else if (r.type === "PlaybookRegistered") family.set(r.payload.playbookHash, r.payload.family);
  }
  const outcomes: VisibleOutcome[] = [];
  for (const x of filledRows(records, labels)) {
    const fam = family.get(x.signal.playbookHash);
    if (fam !== undefined) outcomes.push({ playbookId: x.signal.playbookId, family: fam, state: x.state, tags: [], r: x.r });
  }
  return visibleNiche(outcomes, version, defs, allocation) as FullNicheCell[];
}

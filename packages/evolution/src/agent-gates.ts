// The gates of an agent-scope proposal (E5 plan Task 9; agent_patch and ablate{prompt_section}). G1 (the WITH_REPLAY lane,
// decision 6) replays the challenger configuration over the clean forward-sealed archive only: every snapshot of a clean
// sealed week needs a recorded challenger review (made by `evolution agent-g1 --live`, possibly over several days); with
// all of them recorded the weeks split two to one into val and sealed, the challenger arm against the incumbent arm as it
// was recorded (the rule arm on days the layer was off), the conservative cost the same reviews settled conservatively, no
// neighbour test. G2 is agent-scoring.ts's agentPair (gates.ts routes it). Recomputation (design §11.4): after a global
// promotion or rollback the deterministic part is refolded on the new incumbent (the batches under the labels now in force);
// a day whose batch changed and has no recording is invalid — a new model call would be a new experiment, never part of a
// recomputation. Nothing here calls a model; recordings are read through an AgentPort.
import type { IsoDate } from "#data/types.ts";
import { armDayScore, playbookDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts } from "#evaluation/screens.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { AllocationState } from "#evaluation/allocation.ts";
import type { AgentConfig, AgentSnapshotArchived, LedgerRecord, MarketState, Outcome, Promotion, Proposal, Rollback, Signal } from "#ledger/types.ts";
import { AgentPortError, agentRecordingPath, validateReviews } from "#evolution/agent-port.ts";
import type { AgentPort } from "#evolution/agent-port.ts";
import { cleanSealedWeeks, reviewBatch } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot, CleanWeek } from "#evolution/agent-snapshot.ts";
import { agentStance } from "#evolution/agent-approvals.ts";
import { agentPromotion } from "#evolution/agent-scoring.ts";
import { agentConfigHashOf, sharesFor } from "#evolution/allocation-layer.ts";
import { g2Entry } from "#evolution/challenger-arms.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { labelsFor, ruleVersionInForce, ruleVersionOf } from "#evolution/labels.ts";
import type { G1Evidence } from "#evolution/replay-evidence.ts";
import { LOCAL_PREFIX, foldVersions } from "#evolution/versions.ts";

export { cleanSealedWeeks };
export type { CleanWeek };

export class AgentGateError extends Error {
  override name = "AgentGateError";
}

/** The G1 CONTINUE reason while archive reviews are missing (trialIndex null: not a trial). */
export const AWAITING_RECORDINGS = "AWAITING_RECORDINGS";
/**
 * `agent-g1 --live` writes its runs as a manual segment of the last runner day: this INFO notice first (text:
 * canonicalJson({ proposalId })), then an LlmRunRecorded per stored recording and an AGENT_ARCHIVE_UNAVAILABLE WARN notice
 * per run that left none (text: canonicalJson({ proposalId, agentConfigHash, snapshotHash, detail })).
 */
export const AGENT_ARCHIVE_REVIEWS = "AGENT_ARCHIVE_REVIEWS", AGENT_ARCHIVE_UNAVAILABLE = "AGENT_ARCHIVE_UNAVAILABLE";
/** Agent recordings' LlmRunRecorded.recording is `<AGENT_LLM_DIR>/agent/<configHash>/<snapshotHash>` (agent-phase.ts). */
const LLM_DIR = "llm";

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const isAgentProposal = (p: Proposal): boolean => p.scope === "agent" && p.newDef.kind === "agent";

function proposedHash(p: Proposal): string {
  if (p.newDef.kind !== "agent" || p.newDef.configHash === null) throw new AgentGateError(`proposal ${p.proposalId} does not put forward an agent configuration`);
  return p.newDef.configHash;
}

/** The archive as the proposal's lane saw it: snapshots of signal days before its submission (as channelOf). */
function archiveBefore(records: readonly LedgerRecord[], p: Proposal): LedgerRecord[] {
  return records.filter((r) => r.type !== "AgentSnapshotArchived" || r.payload.date < p.submittedOn);
}

function snapshotsByHash(records: readonly LedgerRecord[]): Map<string, AgentSnapshotArchived> {
  const out = new Map<string, AgentSnapshotArchived>();
  for (const r of records) if (r.type === "AgentSnapshotArchived") out.set(r.payload.snapshotHash, r.payload);
  return out;
}

/**
 * The archived snapshots the challenger must review for G1: every snapshot of the clean sealed weeks (cleanSealedWeeks over
 * the archive before the proposal's submission, the one its lane was decided on) whose batch is not empty — an empty batch
 * approves nothing, whoever reviews it. In week and date order; `date` is the snapshot's (review) date.
 */
export function archiveReplayPlan(records: readonly LedgerRecord[], p: Proposal, cfg: AgentConfig, split: { roleOf(d: IsoDate): string }): { snapshotHash: string; date: IsoDate }[] {
  const archive = archiveBefore(records, p), snaps = snapshotsByHash(archive);
  return cleanSealedWeeks(archive, cfg, split).flatMap((w) => w.snapshotHashes.flatMap((h) => {
    const s = snaps.get(h)!;
    return s.signalIds.length === 0 ? [] : [{ snapshotHash: h, date: s.date }];
  }));
}

/**
 * The recordings G1 may read in stepDay: only those the ledger knows. A recording is visible once an LlmRunRecorded names it
 * (agent-g1's manual segment, or a daily agent segment); a run agent-g1 recorded as unavailable reads as an AgentPortError
 * (an unavailable day, never "waiting" again); a ledgered recording that is gone is an AgentPortError too. So a later
 * recording never changes what an earlier day saw (verify determinism), and the ledger decides when G1 stops waiting.
 */
export function ledgeredArchivePort(records: readonly LedgerRecord[], port: AgentPort): AgentPort {
  const recorded = new Set<string>(), unavailable = new Set<string>();
  for (const r of records) {
    if (r.type === "LlmRunRecorded" && r.payload.role === "AGENT") recorded.add(r.payload.recording);
    else if (r.type === "Notice" && r.payload.code === AGENT_ARCHIVE_UNAVAILABLE) {
      const n = JSON.parse(r.payload.text) as { agentConfigHash: string; snapshotHash: string };
      unavailable.add(`${n.agentConfigHash}/${n.snapshotHash}`);
    }
  }
  return {
    lookup(agentConfigHash, snapshotHash) {
      if (unavailable.has(`${agentConfigHash}/${snapshotHash}`)) throw new AgentPortError(`recording ${agentConfigHash}/${snapshotHash}: the runner recorded the review as unavailable`);
      if (!recorded.has(`${LLM_DIR}/${agentRecordingPath(agentConfigHash, snapshotHash)}`)) return null;
      const found = port.lookup(agentConfigHash, snapshotHash);
      if (found === null) throw new AgentPortError(`recording ${agentConfigHash}/${snapshotHash}: on the ledger but missing`);
      return found;
    },
  };
}

/** What an archived day of one side scores: its day score and the signals it traded. */
interface ArmDay { score: DailyScore; traded: string[] }

/** Whether `snap`'s batch is still the one decision 1 gives under `labels` (the rules in force): else it has no recording. */
function batchUnchanged(records: readonly LedgerRecord[], snap: AgentSnapshotArchived, k: number, labels: ReadonlyMap<IsoDate, MarketState>): boolean {
  const now = reviewBatch(records, snap.date, k, labels).map((s) => s.signalId);
  return now.length === snap.signalIds.length && new Set([...now, ...snap.signalIds]).size === now.length;
}

/**
 * Archived-day arm scores, the forward runner's way (tableArmScores): the applied table effective on the decision day, rows
 * by the signal day's label (of the rules in force now), components every playbook with share > 0 and the day score of the
 * hash in force on the signal day, rescored with the side's approvals (null: no filter). A pending day, a missing table
 * or label, or picks outside the batch, is incomplete.
 */
function archiveScorer(records: readonly LedgerRecord[], k: number) {
  const versions = foldVersions(records);
  const labels = labelsFor(records, ruleVersionInForce(records, versions));
  const tables = new Map<IsoDate, AllocationState>();
  const signals = new Map<string, Signal[]>();
  const base = new Map<string, Outcome>();
  for (const r of records) {
    if (r.type === "AllocationFrozen") tables.set(r.payload.effectiveDate, r.payload.applied);
    else if (r.type === "SignalEmitted") {
      const key = `${r.payload.playbookHash}|${r.payload.signalDate}`;
      signals.set(key, [...(signals.get(key) ?? []), r.payload]);
    } else if (r.type === "OutcomeSettled" && r.payload.profile === "base") base.set(r.payload.signalId, r.payload);
  }
  /** The components' signals of an archived day (whatever the approvals), for the conservative settlement. */
  const componentSignals = (snap: AgentSnapshotArchived): Signal[] => {
    const table = tables.get(snap.decisionDate), state = labels.get(snap.date);
    if (table === undefined || state === undefined) return [];
    const emitting = versions.at(snap.date);
    return Object.keys(table.shares).sort(cmp).flatMap((id) => {
      const scope = emitting.scopes[`${LOCAL_PREFIX}${id}`];
      return sharesFor(table, id, state) > 0 && scope?.kind === "playbook" ? signals.get(`${scope.playbookHash}|${snap.date}`) ?? [] : [];
    });
  };
  const score = (snap: AgentSnapshotArchived, approved: ReadonlySet<string> | null, outcomes: ReadonlyMap<string, Outcome>): ArmDay => {
    const D = snap.decisionDate, none: ArmDay = { score: { date: D, score: null, complete: false }, traded: [] };
    const table = tables.get(D), state = labels.get(snap.date);
    if (table === undefined || state === undefined) return none;
    const batch = new Set(snap.signalIds), emitting = versions.at(snap.date);
    const components: { playbookId: string; share: number; day: PlaybookDayResult }[] = [];
    for (const id of Object.keys(table.shares).sort(cmp)) {
      const share = sharesFor(table, id, state);
      if (!(share > 0)) continue;
      const scope = emitting.scopes[`${LOCAL_PREFIX}${id}`];
      if (scope?.kind !== "playbook") return none;
      const day = playbookDayScore(signals.get(`${scope.playbookHash}|${snap.date}`) ?? [], outcomes, k, approved);
      if (day.selected.some((s) => !batch.has(s))) return none;
      components.push({ playbookId: id, share, day });
    }
    const r = armDayScore(components);
    if (r.status === "PENDING") return none;
    const traded = components.flatMap((c) => c.day.selected.filter((s) => approved === null || approved.has(s)));
    return { score: { date: D, score: r.score, complete: r.status === "SCORED" }, traded };
  };
  return { labels, base, score, componentSignals, versions };
}

/** The challenger's confirmed signals on an archived snapshot from its recording; null when it has no usable recording. */
function challengerApprovals(rec: ReturnType<AgentPort["lookup"]>, hash: string, snap: AgentSnapshotArchived, cfg: AgentConfig): ReadonlySet<string> | null {
  if (rec === null || rec.agentConfigHash !== hash || rec.snapshotHash !== snap.snapshotHash) return null;
  if (rec.run?.role !== "AGENT" || rec.run.inputHash !== snap.snapshotHash || rec.run.requestedModel !== cfg.requestedModel) return null;
  // validateReviews reads only the batch's signal ids from the snapshot.
  const ok = validateReviews(rec, { items: snap.signalIds.map((signalId) => ({ signalId })) } as unknown as AgentSnapshot);
  if (!ok.ok) return null;
  return new Set(rec.reviews.filter((r) => r.action === "CONFIRM").map((r) => r.signalId));
}

type Looked = ReturnType<AgentPort["lookup"]> | "UNAVAILABLE";

function lookupPlan(records: readonly LedgerRecord[], p: Proposal, cfg: AgentConfig, agents: AgentPort, split: { roleOf(d: IsoDate): string }): { waiting: number; recs: Map<string, Looked> } {
  const hash = proposedHash(p), recs = new Map<string, Looked>();
  let waiting = 0;
  for (const x of archiveReplayPlan(records, p, cfg, split)) {
    try {
      const rec = agents.lookup(hash, x.snapshotHash);
      if (rec === null) waiting += 1;
      recs.set(x.snapshotHash, rec);
    } catch (e) {
      if (!(e instanceof AgentPortError)) throw e;
      recs.set(x.snapshotHash, "UNAVAILABLE");
    }
  }
  return { waiting, recs };
}

/**
 * Planned snapshots (archiveReplayPlan) without a challenger recording in `agents` (lookup null). Reads only the archive's
 * snapshot list and the recordings, no outcome: stepDay asks it before writing a grant.
 */
export function archiveWaiting(records: readonly LedgerRecord[], p: Proposal, cfg: AgentConfig, agents: AgentPort, split: { roleOf(d: IsoDate): string }): number {
  return lookupPlan(records, p, cfg, agents, split).waiting;
}

/**
 * Decision 6, G1 of an agent-scope proposal (WITH_REPLAY). `{ waiting }` while some planned snapshot (archiveReplayPlan) has
 * no recording in `agents` (lookup null; an unreadable recording is an unavailable day, not waiting). Otherwise the clean
 * sealed weeks of the plan split by week order, the first ⌊2n/3⌋ val and the rest sealed (one sealed pair). Per archived day:
 * the challenger arm (its recorded reviews) against the incumbent arm (the incumbent in force that day, its recorded
 * reviews; no filter when the layer was off: the rule arm). A day is incomplete when either side has no usable stance, or
 * its batch is not the one the rules in force now give (recomputation). valConservative: the same reviews with the
 * components' signals settled by `rescoreConservative`. byState: val days by the signal day's label. Screens relative; no
 * neighbour test. sealedAccess: FORWARD_SEALED, the val and sealed decision-date ranges, dated the last runner day of
 * `records`. `o` (not in the plan's signature): the run's slots per playbook and the stats (screen thresholds).
 */
export function agentG1Evidence(records: readonly LedgerRecord[], p: Proposal, cfg: AgentConfig, agents: AgentPort, split: { roleOf(d: IsoDate): string },
  trialIndex: number, rescoreConservative: (signals: readonly Signal[]) => ReadonlyMap<string, Outcome>, o: { k: number; stats: StatsConfig }): G1Evidence | { waiting: number } {
  const hash = proposedHash(p), { k } = o;
  const { waiting, recs } = lookupPlan(records, p, cfg, agents, split);
  if (waiting > 0) return { waiting };

  const started = records.findLast((r) => r.type === "SegmentStarted");
  if (started?.type !== "SegmentStarted") throw new AgentGateError("agent G1 needs the runner day's SegmentStarted");
  const archive = archiveBefore(records, p), snaps = snapshotsByHash(archive);
  const weeks = cleanSealedWeeks(archive, cfg, split);
  const nVal = Math.floor((weeks.length * 2) / 3);
  const sc = archiveScorer(records, k);
  const days = (ws: readonly CleanWeek[]): AgentSnapshotArchived[] => ws.flatMap((w) => w.snapshotHashes.map((h) => snaps.get(h)!));
  const valSnaps = days(weeks.slice(0, nVal)), sealedSnaps = days(weeks.slice(nVal));

  /** Both sides' approvals of a day (null = no filter), or null when the day is incomplete. */
  const sides = (snap: AgentSnapshotArchived): { c: ReadonlySet<string>; i: ReadonlySet<string> | null } | null => {
    if (!batchUnchanged(records, snap, k, sc.labels)) return null;
    let c: ReadonlySet<string> | null;
    if (snap.signalIds.length === 0) c = new Set();
    else {
      const rec = recs.get(snap.snapshotHash);
      c = rec === undefined || rec === "UNAVAILABLE" ? null : challengerApprovals(rec, hash, snap, cfg);
    }
    if (c === null) return null;
    const incHash = agentConfigHashOf(sc.versions.at(snap.date));
    if (incHash === null) return { c, i: null };
    const st = agentStance(records, snap.decisionDate, incHash, "INCUMBENT", null);
    return st === null || st === "UNAVAILABLE" ? null : { c, i: st.approved };
  };
  const pairOf = (list: readonly AgentSnapshotArchived[], outcomes: (snap: AgentSnapshotArchived) => ReadonlyMap<string, Outcome>) => {
    const challenger: DailyScore[] = [], incumbent: DailyScore[] = [], tradedC: string[] = [], tradedI: string[] = [];
    for (const snap of list) {
      const s = sides(snap);
      if (s === null) {
        challenger.push({ date: snap.decisionDate, score: null, complete: false });
        incumbent.push({ date: snap.decisionDate, score: null, complete: false });
        continue;
      }
      const o = outcomes(snap), a = sc.score(snap, s.c, o), b = sc.score(snap, s.i, o);
      challenger.push(a.score);
      incumbent.push(b.score);
      if (a.score.complete && b.score.complete) {
        tradedC.push(...a.traded);
        tradedI.push(...b.traded);
      }
    }
    return { pair: { challenger, incumbent } as Pair, tradedC, tradedI };
  };
  const val = pairOf(valSnaps, () => sc.base);
  const conservative = rescoreConservative(valSnaps.flatMap((s) => sc.componentSignals(s)));
  const valCons = pairOf(valSnaps, () => conservative);
  const sealed = pairOf(sealedSnaps, () => sc.base);

  const exposure = (ids: readonly string[]): ExposureCounts => {
    const picked = ids.map((id) => sc.base.get(id));
    const filled = picked.filter((o) => o?.status === "FILLED");
    return { filled: filled.length, unfillable: picked.filter((o) => o?.status === "UNFILLABLE").length, exitBlocked: filled.filter((o) => o!.blockedDays > 0).length };
  };
  const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));
  const ce = exposure(val.tradedC), ie = exposure(val.tradedI);
  const screens = screenRelative({ violations: 0, challenger: usable(val.pair.challenger), incumbent: usable(val.pair.incumbent), challengerExposure: ce, incumbentExposure: ie }, o.stats.screens);
  const stateOf = new Map(valSnaps.map((s) => [s.decisionDate, sc.labels.get(s.date) ?? "UNKNOWN"] as const));
  const byState: G1Input["byState"] = [...new Set(stateOf.values())].sort(cmp).map((state) => ({
    state, challenger: val.pair.challenger.filter((d) => stateOf.get(d.date) === state), incumbent: val.pair.incumbent.filter((d) => stateOf.get(d.date) === state),
  }));
  const range = (list: readonly AgentSnapshotArchived[]): [IsoDate, IsoDate][] => (list.length === 0 ? [] : [[list[0]!.decisionDate, list[list.length - 1]!.decisionDate]]);
  return {
    input: {
      val: val.pair, valConservative: valCons.pair, sealed: sealedSnaps.length === 0 ? [] : [sealed.pair], trialIndex, neighborMeans: [], byState, screens,
      valCounts: { days: val.pair.challenger.length, signals: val.tradedC.length, filled: ce.filled, unfillable: ce.unfillable },
    },
    sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles: ["FORWARD_SEALED"], ranges: [...range(valSnaps), ...range(sealedSnaps)], date: started.payload.date },
    ledgers: [], heads: {},
  };
}

/**
 * Recomputation after a global Promotion or Rollback `cause` (design §11.4), for every in-flight agent-scope proposal with
 * forward evidence (G2: decision days after it entered G2; OBSERVATION: signal days from the promotion's effective date).
 * `records` must hold the relabels of the version the cause put in force. A day is invalid when its review batch under the
 * labels of that version's rules (decision 1) differs from the archived snapshot's and some side of its pair (the
 * challenger, and the incumbent when the layer is on) has no review of every signal of the new batch on that day. Days whose
 * batch did not change keep their recordings and values. `k` (not in the plan's signature) is the run's slots per playbook.
 * In-flight G1 proposals need no entry: agentG1Evidence checks every archived batch against the rules in force.
 */
export function agentInvalidations(records: readonly LedgerRecord[], cause: Promotion | Rollback, k: number): { proposalId: string; invalidDays: IsoDate[] }[] {
  const versions = foldVersions(records);
  const to = versions.versions.find((v) => v.versionId === cause.toVersionId);
  if (to === undefined) throw new AgentGateError(`version ${cause.toVersionId} is not on the ledger`);
  const labels = labelsFor(records, ruleVersionOf(to));
  const snaps = records.flatMap((r) => (r.type === "AgentSnapshotArchived" ? [r.payload] : []));
  return foldInFlight(records).flatMap((f) => {
    const p = f.proposal;
    if (!isAgentProposal(p) || (f.phase !== "G2" && f.phase !== "OBSERVATION")) return [];
    const id = p.proposalId, hash = proposedHash(p);
    const promo = f.phase === "OBSERVATION" ? agentPromotion(records, id) : null;
    const entry = g2Entry(records, id);
    const inWindow = (s: AgentSnapshotArchived): boolean => (promo !== null ? s.date >= promo.effectiveDate : entry !== null && s.decisionDate > entry.date);
    /** Every signal of `want` has a review of (hash, role, proposalId) on `date`. */
    const covered = (date: IsoDate, h: string, role: "INCUMBENT" | "CHALLENGER", pid: string | null, want: readonly string[]): boolean => {
      const onDay = new Set(snaps.filter((s) => s.date === date).map((s) => s.snapshotHash)), seen = new Set<string>();
      for (const r of records) {
        if (r.type === "AgentReviewed" && onDay.has(r.payload.snapshotHash) && r.payload.agentConfigHash === h && r.payload.role === role && r.payload.proposalId === pid) seen.add(r.payload.signalId);
      }
      return want.every((s) => seen.has(s));
    };
    const invalidDays: IsoDate[] = [];
    for (const s of snaps) {
      if (!inWindow(s) || !labels.has(s.date)) continue;
      const now = reviewBatch(records, s.date, k, labels).map((x) => x.signalId);
      if (now.length === s.signalIds.length && new Set([...now, ...s.signalIds]).size === now.length) continue;
      const inc = agentConfigHashOf(versions.at(s.date));
      const need: [string, "INCUMBENT" | "CHALLENGER", string | null][] = promo !== null
        ? [...(inc === null ? [] : [[inc, "INCUMBENT", null] as [string, "INCUMBENT", null]]), ...(promo.replaced === null ? [] : [[promo.replaced, "CHALLENGER", id] as [string, "CHALLENGER", string]])]
        : [[hash, "CHALLENGER", id], ...(inc === null ? [] : [[inc, "INCUMBENT", null] as [string, "INCUMBENT", null]])];
      if (!need.every(([h, role, pid]) => covered(s.date, h, role, pid, now))) invalidDays.push(s.decisionDate);
    }
    return [{ proposalId: id, invalidDays: [...new Set(invalidDays)].sort(cmp) }];
  });
}

// G1 for activation proposals (plan decision 5). The port replays the playbook over the hidden VAL and SEALED segments
// (allowHiddenRoles with the freeze lock; never without it) and assembles g1Decide's input. Sealed data is read once per
// proposal: a proposal with a SealedAccessed record is refused, and the returned `sealedAccess` is what the caller
// appends (Task 12: SealedAccessed before GateVerdict). The statistics are E2's g1Decide and screenAbsolute only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import type { DailyStore } from "#data/store.ts";
import { buildSplit } from "#data/split.ts";
import type { DataRole, Split } from "#data/split.ts";
import { g1Decide } from "#evaluation/decide.ts";
import type { G1Input, Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { rulerHash } from "#evaluation/ruler.ts";
import { screenAbsolute } from "#evaluation/screens.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { GateVerdict, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Proposal, SealedAccessed, SlippageProfile } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { emitDay, runReplay, scoreDecisionDays, settlePending, UnfrozenPlaybooksError } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";

/** `heads`: last record hash of each replay ledger, by file name; the archive and the evolution ledger record them. */
export interface G1Evidence { input: G1Input; sealedAccess: SealedAccessed; ledgers: string[]; heads: Record<string, string> }
export interface ReplayEvidencePort {
  activationEvidence(p: Proposal, def: CompiledPlaybook, records: readonly LedgerRecord[], trialIndex: number): G1Evidence;
}
export class SealedReuseError extends Error {}
/** The store given to the port does not reach back to the hidden segments it must replay. */
export class StoreCoverageError extends Error {}
/** An archived G1 evidence whose replay ledgers no longer match the recorded heads. */
export class G1ArchiveError extends Error {}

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

export function runG1(p: Proposal, ev: G1Evidence, stats: StatsConfig, date: IsoDate): GateVerdict {
  const d = g1Decide(ev.input, stats.g1);
  const c = ev.input.valCounts;
  return {
    proposalId: p.proposalId, gate: "G1", date, outcome: d.verdict, reasons: d.reasons,
    stats: {
      valDays: c.days, valSignals: c.signals, valFilled: c.filled, valUnfillable: c.unfillable,
      sealedSegments: ev.input.sealed.length, neighbors: ev.input.neighborMeans.length,
    },
    alphaUsed: d.alphaUsed, trialIndex: ev.input.trialIndex, prediction: d.verdict === "PASS" ? d.prediction : null,
  };
}

/** Signal range of a role: its first day to `maxHoldDays` trading days before its last day, so every hold ends inside it. */
interface RoleRange { start: IsoDate; end: IsoDate; last: IsoDate }
function roleRange(days: readonly IsoDate[], split: Split, role: DataRole, maxHoldDays: number): RoleRange | null {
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

const EVIDENCE_FILE = "evidence.json";
const g1Dir = (workDir: string, proposalId: string): string => join(workDir, "g1", proposalId);

/**
 * The archived evidence of a proposal (`<workDir>/g1/<proposalId>/evidence.json`), or null if there is none. Every
 * replay ledger it names must still end at its recorded head; otherwise G1ArchiveError.
 */
export function readG1Archive(workDir: string, proposalId: string): G1Evidence | null {
  const dir = g1Dir(workDir, proposalId), path = join(dir, EVIDENCE_FILE);
  if (!existsSync(path)) return null;
  const a = JSON.parse(readFileSync(path, "utf8")) as Pick<G1Evidence, "input" | "sealedAccess" | "heads"> & { files: string[] };
  const ledgers: string[] = [];
  if (canonicalJson([...a.files].sort()) !== canonicalJson(Object.keys(a.heads).sort())) throw new G1ArchiveError(`${path}: files and heads disagree`);
  for (const file of a.files) {
    const head = a.heads[file]!, ledgerPath = join(dir, file);
    if (!existsSync(ledgerPath)) throw new G1ArchiveError(`${ledgerPath}: archived replay ledger missing`);
    if ((readLedger(ledgerPath).at(-1)?.hash ?? "") !== head) throw new G1ArchiveError(`${ledgerPath}: does not end at the recorded head ${head}`);
    ledgers.push(ledgerPath);
  }
  if (a.sealedAccess.proposalId !== proposalId) throw new G1ArchiveError(`${path}: archived for ${a.sealedAccess.proposalId}`);
  return { input: a.input, sealedAccess: a.sealedAccess, heads: a.heads, ledgers };
}

type PortCommon = { ruler: RulerV1; lock: PlaybookLock; workDir: string; forwardSealedMinDays: number };
type StoreAndLabeler = { store: DailyStore; labeler: StateLabeler };

/**
 * Sealed data is read once per proposal. The first call replays and archives the evidence with the heads of its replay
 * ledgers; any later call (a retry after a crash, or a recomputation) returns the archive and replays nothing. `load`
 * defers opening the store until a replay is really needed; it must reach back over the VAL and SEALED segments.
 */
export function storeReplayEvidence(i: PortCommon & (StoreAndLabeler | { load: () => StoreAndLabeler })): ReplayEvidencePort {
  let port: ReturnType<typeof replayingPort> | null = null;
  return {
    activationEvidence(p, def, records, trialIndex) {
      if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
        throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
      }
      const archived = readG1Archive(i.workDir, p.proposalId);
      if (archived !== null) return archived;
      port ??= replayingPort({ ...i, ...("load" in i ? i.load() : { store: i.store, labeler: i.labeler }) });
      const ev = port.activationEvidence(p, def, records, trialIndex);
      const heads: Record<string, string> = {};
      for (const path of ev.ledgers) heads[basename(path)] = readLedger(path).at(-1)?.hash ?? "";
      const dir = g1Dir(i.workDir, p.proposalId);
      mkdirSync(dir, { recursive: true });
      const tmp = join(dir, `${EVIDENCE_FILE}.tmp`);
      writeFileSync(tmp, canonicalJson({ input: ev.input, sealedAccess: ev.sealedAccess, heads, files: ev.ledgers.map((l) => basename(l)) }));
      renameSync(tmp, join(dir, EVIDENCE_FILE));
      return { ...ev, heads };
    },
  };
}

function replayingPort(i: PortCommon & StoreAndLabeler): { activationEvidence: (...a: Parameters<ReplayEvidencePort["activationEvidence"]>) => Omit<G1Evidence, "heads"> } {
  const { store, ruler, lock, labeler } = i;
  const calendar = store.tradingDays();
  const split = buildSplit(calendar, ruler.split);

  const checkLocked = (c: CompiledPlaybook): void => {
    if (lock == null) throw new UnfrozenPlaybooksError(`hidden roles need a playbook lock; no lock given for ${c.playbookId}`);
    if (!lock.playbooks.some((x) => x.playbookId === c.playbookId && x.playbookHash === c.playbookHash)) {
      throw new UnfrozenPlaybooksError(`playbook not frozen by the lock: ${c.playbookId}`);
    }
  };

  /** Neighbours are derived from the frozen definition and scored in memory over the validation range (no ledger). */
  const neighborMean = (c: CompiledPlaybook, range: RoleRange): number | null => {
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
    const scores = scoreDecisionDays(pairs, signals, outcomes, ruler.slotsPerPlaybook).flatMap((r) => (r.day.status === "SCORED" ? [r.day.score as number] : []));
    return scores.length === 0 ? null : scores.reduce((s, x) => s + x, 0) / scores.length;
  };

  return {
    activationEvidence(p, def, records, trialIndex) {
      if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
        throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
      }
      if (p.newDef.kind !== "playbook" || p.newDef.playbookId !== def.playbookId || p.newDef.playbookHash !== def.playbookHash) {
        throw new Error(`proposal ${p.proposalId} does not activate ${def.playbookId}@${def.playbookHash}`);
      }
      checkLocked(def);

      const valRange = roleRange(calendar, split, "VAL", ruler.maxHoldDays);
      const sealedRange = roleRange(calendar, split, "SEALED", ruler.maxHoldDays);
      for (const r of [valRange, sealedRange]) {
        if (r !== null && r.start < store.firstDate) {
          throw new StoreCoverageError(`the store starts on ${store.firstDate} but G1 must replay from ${r.start}; load it from the split's history start`);
        }
      }
      const dir = join(i.workDir, "g1", p.proposalId);
      const ledgers: string[] = [];
      const replay = (role: "val" | "sealed", profile: SlippageProfile, range: RoleRange | null): ReplayRead => {
        if (range === null) return { days: [], records: [] };
        mkdirSync(dir, { recursive: true });
        const ledgerPath = join(dir, `${role}-${profile}.jsonl`);
        runReplay({
          store, ruler, sources: [toSignalSource(def)], start: range.start, end: range.end, profile, ledgerPath,
          allowHiddenRoles: true, lock, stateLabeler: labeler,
        });
        ledgers.push(ledgerPath);
        const recs = readLedger(ledgerPath);
        return { days: recs.flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.playbookHash === def.playbookHash ? [r.payload] : [])), records: recs };
      };

      const valBase = replay("val", "base", valRange);
      const valCons = replay("val", "conservative", valRange);
      const sealedBase = replay("sealed", "base", sealedRange);

      // Sealed pairs: the historical SEALED segment, then the forward sealed days before registration (enough of them only).
      const roles: SealedAccessed["roles"] = [], ranges: SealedAccessed["ranges"] = [], sealed: Pair[] = [];
      if (sealedRange !== null) {
        roles.push("SEALED");
        ranges.push([sealedRange.start, sealedRange.last]);
        if (sealedBase.days.length > 0) sealed.push(againstZero(sealedBase.days.map(asDaily)));
      }
      const forward = records
        .flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.playbookHash === def.playbookHash && r.payload.profile === "base"
          && r.payload.decisionDate < p.submittedOn && split.roleOf(r.payload.decisionDate) === "FORWARD_SEALED" ? [r.payload] : []))
        .sort((a, b) => (a.decisionDate < b.decisionDate ? -1 : a.decisionDate > b.decisionDate ? 1 : 0));
      if (forward.length > 0 && forward.length >= i.forwardSealedMinDays) {
        roles.push("FORWARD_SEALED");
        ranges.push([forward[0]!.decisionDate, forward.at(-1)!.decisionDate]);
        sealed.push(againstZero(forward.map(asDaily)));
      }

      // Validation: base and conservative pairs, per-state pairs, screens and counts of the selected signals.
      const val = valBase.days.map(asDaily);
      const labels = new Map<IsoDate, MarketState>();
      for (const r of valBase.records) if (r.type === "MarketStateLabeled") labels.set(r.payload.date, r.payload.state);
      const groups = new Map<MarketState, DailyScore[]>();
      valBase.days.forEach((s, k) => {
        const state = labels.get(store.prevTradingDay(s.decisionDate) as IsoDate) ?? "UNKNOWN";
        const list = groups.get(state);
        if (list === undefined) groups.set(state, [val[k]!]); else list.push(val[k]!);
      });
      const byState = [...groups.keys()].sort().map((state) => ({ state, ...againstZero(groups.get(state)!) }));

      const outcomes = new Map<string, Outcome>();
      let violations = 0;
      for (const r of valBase.records) {
        if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
        else if (r.type === "SignalRejected" && r.payload.reason === "INVALID_EXIT") violations++;
      }
      const selected = valBase.days.flatMap((s) => s.selected).map((id) => outcomes.get(id));
      const filled = selected.filter((o) => o?.status === "FILLED");
      const unfillable = selected.filter((o) => o?.status === "UNFILLABLE").length;
      const screens = screenAbsolute({
        violations,
        scores: val.flatMap((d) => (d.complete && d.score !== null ? [d.score] : [])),
        exposure: { filled: filled.length, unfillable, exitBlocked: filled.filter((o) => o!.blockedDays > 0).length },
      }, ruler.stats.screens);

      const neighborMeans = valRange === null ? [] : neighborDefs(def.def)
        .map((n) => neighborMean(compilePlaybook(n, ruler), valRange))
        .filter((m): m is number => m !== null);

      return {
        input: {
          val: againstZero(val), valConservative: againstZero(valCons.days.map(asDaily)), sealed, trialIndex, neighborMeans, byState, screens,
          valCounts: { days: valBase.days.length, signals: selected.length, filled: filled.length, unfillable },
        },
        sealedAccess: { proposalId: p.proposalId, scope: p.scope, roles, ranges, date: store.lastDate },
        ledgers,
      };
    },
  };
}

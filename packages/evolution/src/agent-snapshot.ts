// Review batches, frozen agent snapshots and the contamination rule (E5 plan Task 3). The decision agent reviews only the
// signals that would trade (decision 1); what it sees is frozen into a content-addressed snapshot read only through
// asOf(store, date), so it cannot see past the signal day; and only snapshots after the model's training cutoff (or, with
// no known cutoff, archived since go-live) count as evidence for a configuration (decision 7, design §14).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { asOf } from "#data/as-of-view.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import { marketDay } from "#features/market.ts";
import type { MarketDayFeatures } from "#features/market.ts";
import type { AgentConfig, AllocationFrozen, EntrySpec, ExitPolicy, LedgerRecord, MarketState, Signal } from "#ledger/types.ts";
import { sharesFor } from "#evolution/allocation-layer.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { labelsAsOfDay } from "#evolution/labels.ts";
import { foldVersions } from "#evolution/versions.ts";

export class AgentSnapshotError extends Error {
  override name = "AgentSnapshotError";
}

/** Bars per review item: the last rows up to and including the signal day. */
export const REVIEW_BARS = 20;

export interface ReviewItem { signalId: string; playbookId: string; code: Code; priority: number; entry: EntrySpec; exit: ExitPolicy; bars: DailyBar[] }
export interface AgentSnapshot {
  schema: "agent-snapshot/1"; date: IsoDate; decisionDate: IsoDate; state: MarketState; market: MarketDayFeatures;
  items: ReviewItem[]; playbookSpecs: { playbookId: string; title: string; notes: string; sources: string[] }[];
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The table frozen in `date`'s segment: effective on the next trading day, the one `date`'s signals are decided on. */
function frozenFor(records: readonly LedgerRecord[], date: IsoDate): AllocationFrozen {
  const r = records.findLast((x) => x.type === "AllocationFrozen" && x.payload.basis.segment === date);
  if (r?.type !== "AllocationFrozen") throw new AgentSnapshotError(`no allocation table was frozen in the segment of ${date}`);
  return r.payload;
}

/** The label of `date` under the state rules in force that day (what the runner executed with). */
function labelOf(records: readonly LedgerRecord[], date: IsoDate): MarketState {
  const state = labelsAsOfDay(records).get(date);
  if (state === undefined) throw new AgentSnapshotError(`${date} has no label of the rules in force`);
  return state;
}

/**
 * Decision 1: the signals of `date` that would trade. The table is the applied table frozen in `date`'s segment (effective
 * the next trading day); the state is `date`'s label under the rules in force that day. Per playbook with a positive share
 * in that state, E0's top-K (playbookDayScore's selection), playbooks in id order. Only signals of the playbook hash the
 * table's version holds: an in-flight challenger shares its incumbent's playbookId and is never reviewed. Mirrors
 * buildInstruction's entries; a vetoed slot is not refilled.
 */
export function reviewBatch(records: readonly LedgerRecord[], date: IsoDate, k: number, labels?: ReadonlyMap<IsoDate, MarketState>): Signal[] {
  if (!Number.isInteger(k) || k <= 0) throw new AgentSnapshotError(`reviewBatch: k must be a positive integer, got ${k}`);
  // `labels` (E5 Task 9, not in the plan's signature): the batch under other labels, e.g. those of the rules in force after
  // a state_rules change (recomputation, design §11.4). Default: the label of the rules in force on `date`.
  const given = labels?.get(date);
  if (labels !== undefined && given === undefined) throw new AgentSnapshotError(`${date} has no label in the given labels`);
  const frozen = frozenFor(records, date), state = given ?? labelOf(records, date);
  const version = foldVersions(records).versions.find((v) => v.versionId === frozen.versionId);
  if (version === undefined) throw new AgentSnapshotError(`the table of ${date} names unknown version ${frozen.versionId}`);
  const hashes = new Map<string, string>();
  for (const d of Object.values(version.scopes)) if (d.kind === "playbook") hashes.set(d.playbookId, d.playbookHash);
  const byPlaybook = new Map<string, Signal[]>();
  for (const r of records) {
    if (r.type !== "SignalEmitted" || r.payload.signalDate !== date || hashes.get(r.payload.playbookId) !== r.payload.playbookHash) continue;
    byPlaybook.set(r.payload.playbookId, [...(byPlaybook.get(r.payload.playbookId) ?? []), r.payload]);
  }
  const out: Signal[] = [];
  for (const playbookId of [...byPlaybook.keys()].sort(cmp)) {
    if (!(sharesFor(frozen.applied, playbookId, state) > 0)) continue;
    const signals = byPlaybook.get(playbookId)!, byId = new Map(signals.map((s) => [s.signalId, s]));
    // Outcomes are irrelevant here: only the top-K selection is used.
    for (const id of playbookDayScore(signals, new Map(), k).selected) out.push(byId.get(id)!);
  }
  return out;
}

/**
 * What the agent sees for `date`'s batch. Market data only through asOf(store, date) (a later day throws
 * FutureDataAccessError); today's bars and market features are visible, nothing after. Playbook specs hold only the
 * definition's title, notes and sources, never results. An empty batch still yields a snapshot, so the archive is daily.
 */
export function buildSnapshot(store: DailyStore, date: IsoDate, batch: readonly Signal[], defs: DefinitionLibrary,
  records: readonly LedgerRecord[]): AgentSnapshot {
  const other = batch.find((s) => s.signalDate !== date);
  if (other !== undefined) throw new AgentSnapshotError(`signal ${other.signalId} is of ${other.signalDate}, not ${date}`);
  const view = asOf(store, date);
  const items = batch.map((s): ReviewItem => ({
    signalId: s.signalId, playbookId: s.playbookId, code: s.code, priority: s.priority,
    entry: structuredClone(s.entry), exit: structuredClone(s.exit), bars: view.history(s.code, REVIEW_BARS),
  }));
  const hashes = new Map<string, string>();
  for (const s of batch) hashes.set(`${s.playbookId}\u0000${s.playbookHash}`, s.playbookHash);
  const playbookSpecs = [...hashes.entries()].sort(([a], [b]) => cmp(a, b)).map(([, hash]) => {
    const d = defs.playbook(hash).def;
    return { playbookId: d.id, title: d.title, notes: d.notes, sources: [...d.sources] };
  });
  return {
    schema: "agent-snapshot/1", date, decisionDate: frozenFor(records, date).effectiveDate, state: labelOf(records, date),
    market: marketDay(view, date), items, playbookSpecs,
  };
}

export function snapshotHash(s: AgentSnapshot): string {
  return sha256Hex(canonicalJson(s));
}

/**
 * Writes `s` to `<dir>/<snapshotHash>.json` (canonical JSON) via a temporary file and a rename. An existing file with the
 * same content is left alone; one with other content is refused (the archive is append-only and content-addressed).
 */
export function archiveSnapshot(dir: string, s: AgentSnapshot): { path: string; snapshotHash: string } {
  const text = canonicalJson(s), hash = sha256Hex(text), path = join(dir, `${hash}.json`);
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") !== text) throw new AgentSnapshotError(`archived snapshot ${path} differs from its content hash`);
    return { path, snapshotHash: hash };
  }
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return { path, snapshotHash: hash };
}

/** Decision 7: with a known model cutoff, a day after it; with none, a day on or after go-live. */
export function isClean(date: IsoDate, cfg: AgentConfig, goLive: IsoDate): boolean {
  return cfg.modelCutoff !== null ? date > cfg.modelCutoff : date >= goLive;
}

/** ISO-8601 week key (week of the Thursday, Monday start, UTC), e.g. "2027-W05". */
export function isoWeekKey(date: IsoDate): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new AgentSnapshotError(`invalid date ${date}`);
  const thursday = t + (4 - (new Date(t).getUTCDay() || 7)) * 86_400_000, year = new Date(thursday).getUTCFullYear();
  return `${year}-W${String(Math.floor((thursday - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1).padStart(2, "0")}`;
}

/** One clean forward-sealed week: its decision dates and the snapshots archived for them (same order, by decision date). */
export interface CleanWeek { isoWeek: string; dates: IsoDate[]; snapshotHashes: string[] }

/**
 * Decisions 5–7, the single source of the archive's cleanliness: the AgentSnapshotArchived records grouped by the ISO week
 * of their decision date, forward-sealed decision dates only. A week is clean for `cfg` when every snapshot archived in it
 * is (isClean on the snapshot's signal date: after the model cutoff, or on/after go-live without one). Clean weeks in week
 * order; `dates` are decision dates. An empty archive has no week.
 */
export function cleanSealedWeeks(records: readonly LedgerRecord[], cfg: AgentConfig, split: { roleOf(d: IsoDate): string }): CleanWeek[] {
  const snaps = records.flatMap((r) => (r.type === "AgentSnapshotArchived" ? [r.payload] : []));
  if (snaps.length === 0) return [];
  const goLive = goLiveDate(records);
  const weeks = new Map<string, { clean: boolean; days: Map<IsoDate, string> }>();
  for (const s of snaps) {
    if (split.roleOf(s.decisionDate) !== "FORWARD_SEALED") continue;
    const key = isoWeekKey(s.decisionDate), w = weeks.get(key) ?? { clean: true, days: new Map() };
    w.clean &&= isClean(s.date, cfg, goLive);
    w.days.set(s.decisionDate, s.snapshotHash);
    weeks.set(key, w);
  }
  return [...weeks.entries()].filter(([, w]) => w.clean).sort(([a], [b]) => cmp(a, b)).map(([isoWeek, w]) => {
    const dates = [...w.days.keys()].sort(cmp);
    return { isoWeek, dates, snapshotHashes: dates.map((d) => w.days.get(d)!) };
  });
}

/** The date of the first AgentSnapshotArchived. Throws when the archive is empty (the agent layer never went live). */
export function goLiveDate(records: readonly LedgerRecord[]): IsoDate {
  const first = records.find((r) => r.type === "AgentSnapshotArchived");
  if (first?.type !== "AgentSnapshotArchived") throw new AgentSnapshotError("no agent snapshot has been archived: the agent layer is not live");
  return first.payload.date;
}

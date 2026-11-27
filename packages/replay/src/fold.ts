import type { Ruler } from "#evaluation/ruler.ts";
import { rulerHash } from "#evaluation/ruler.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { DailyStore } from "#data/store.ts";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { asOf } from "#data/as-of-view.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import { armDayScore } from "#evaluation/day-score.ts";
import type { ArmDayScore, ArmRegistered, LedgerRecord, MarketState, Outcome, PlaybookDayScore, Signal } from "#ledger/types.ts";
import { REFERENCE_PLAYBOOK_ID } from "#replay/arms.ts";
import { baselineReturn, strongPortfolio } from "#replay/reference-pool.ts";

/** Recomputes every PlaybookDayScored from the signals and outcomes in the ledger and compares exactly. */
export function verifyFold(records: readonly LedgerRecord[], ruler: Ruler): { ok: boolean; mismatches: string[] } {
  const mismatches: string[] = [];
  const first = records[0];
  if (first?.type !== "RunStarted") mismatches.push("first record is not RunStarted");
  else if (first.payload.rulerHash !== rulerHash(ruler)) mismatches.push("RunStarted.rulerHash differs from the supplied ruler");

  const outcomes = new Map<string, Outcome>();
  const signals = new Map<string, Signal[]>(); // `${playbookId}|${decisionDate}`
  for (const r of records) {
    if (r.type === "OutcomeSettled") outcomes.set(r.payload.signalId, r.payload);
    else if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) {
      const key = `${r.payload.playbookId}|${r.payload.decisionDate}`;
      signals.set(key, [...(signals.get(key) ?? []), r.payload]);
    }
  }
  // Every (source, decision day) that is not pending must have exactly one record.
  const recorded = new Map<string, number>();
  const days = new Set<string>();
  for (const r of records) {
    if (r.type === "PlaybookDayScored") {
      const k = `${r.payload.playbookId}|${r.payload.decisionDate}`;
      recorded.set(k, (recorded.get(k) ?? 0) + 1);
      days.add(r.payload.decisionDate);
    } else if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) days.add(r.payload.decisionDate);
  }
  const playbooks = first?.type === "RunStarted" ? first.payload.sources.map((s) => s.playbookId) : [];
  const expected = new Set<string>();
  for (const id of playbooks) {
    for (const d of days) {
      const k = `${id}|${d}`;
      if (playbookDayScore(signals.get(k) ?? [], outcomes, ruler.slotsPerPlaybook).status !== "PENDING") expected.add(k);
    }
  }
  for (const k of expected) if (recorded.get(k) !== 1) mismatches.push(`${k}: expected one PlaybookDayScored, found ${recorded.get(k) ?? 0}`);
  for (const k of recorded.keys()) if (!expected.has(k)) mismatches.push(`${k}: unexpected PlaybookDayScored`);

  for (const r of records) {
    if (r.type !== "PlaybookDayScored") continue;
    const p = r.payload;
    const label = `seq ${r.seq} ${p.playbookId} ${p.decisionDate}`;
    const day = playbookDayScore(signals.get(`${p.playbookId}|${p.decisionDate}`) ?? [], outcomes, ruler.slotsPerPlaybook);
    if (day.status !== p.status) mismatches.push(`${label}: status ${p.status} recorded, ${day.status} recomputed`);
    if (day.score !== p.score) mismatches.push(`${label}: score ${p.score} recorded, ${day.score} recomputed`);
    if (day.selected.join(",") !== p.selected.join(",")) mismatches.push(`${label}: selected signals differ`);
  }
  mismatches.push(...verifyShareArms(records));
  return { ok: mismatches.length === 0, mismatches };
}

/** State the driver gave arm scores for decision day `D`: the label of the latest labelled day before it. */
function stateBefore(labels: readonly [IsoDate, MarketState][], D: IsoDate): MarketState {
  let state: MarketState = "UNKNOWN";
  for (const [date, s] of labels) {
    if (date >= D) break;
    state = s;
  }
  return state;
}

function labelsOf(records: readonly LedgerRecord[]): [IsoDate, MarketState][] {
  return records.flatMap((r): [IsoDate, MarketState][] => (r.type === "MarketStateLabeled" ? [[r.payload.date, r.payload.state]] : []))
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}

function decisionDaysOf(records: readonly LedgerRecord[]): IsoDate[] {
  const days = new Set<IsoDate>();
  for (const r of records) {
    if (r.type === "PlaybookDayScored") days.add(r.payload.decisionDate);
    else if (r.type === "SignalEmitted" && r.payload.decisionDate !== null) days.add(r.payload.decisionDate);
  }
  return [...days].sort();
}

/** CASH and LITERAL arms: recompute every ArmDayScored from ArmRegistered.shares, the state labels and the playbook day scores. */
function verifyShareArms(records: readonly LedgerRecord[]): string[] {
  const out: string[] = [];
  const first = records[0];
  const playbooks = first?.type === "RunStarted" ? first.payload.sources.map((s) => s.playbookId) : [];
  const arms = records.flatMap((r) => (r.type === "ArmRegistered" && (r.payload.kind === "CASH" || r.payload.kind === "LITERAL") ? [r.payload] : []));
  if (arms.length === 0) return out;
  const labels = labelsOf(records);
  const days = decisionDaysOf(records);
  const dayScores = new Map<string, PlaybookDayScore>();
  const armScores = new Map<string, ArmDayScore[]>();
  for (const r of records) {
    if (r.type === "PlaybookDayScored") dayScores.set(`${r.payload.playbookId}|${r.payload.decisionDate}`, r.payload);
    else if (r.type === "ArmDayScored") armScores.set(`${r.payload.armId}|${r.payload.decisionDate}`, [...(armScores.get(`${r.payload.armId}|${r.payload.decisionDate}`) ?? []), r.payload]);
  }
  for (const arm of arms) {
    const shareOf = (id: string, state: MarketState): number => arm.shares.find((x) => x.playbookId === id && x.state === state)?.share ?? 0;
    for (const D of days) {
      const label = `${arm.armId} ${D}`;
      const state = stateBefore(labels, D);
      const components = playbooks.map((id) => {
        const p = dayScores.get(`${id}|${D}`);
        const day: PlaybookDayResult = p === undefined ? { status: "PENDING", score: null, selected: [] } : { status: p.status, score: p.score, selected: p.selected };
        return { playbookId: id, share: shareOf(id, state), day };
      });
      let expected: { status: string; score: number | null };
      try {
        expected = armDayScore(components);
      } catch (e) {
        out.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const found = armScores.get(`${arm.armId}|${D}`) ?? [];
      if (expected.status === "PENDING") {
        if (found.length > 0) out.push(`${label}: ArmDayScored recorded although a component is pending`);
        continue;
      }
      if (found.length !== 1) {
        out.push(`${label}: expected one ArmDayScored, found ${found.length}`);
        continue;
      }
      const rec = found[0] as ArmDayScore;
      if (rec.state !== state) out.push(`${label}: state ${rec.state} recorded, ${state} expected`);
      if (rec.status !== expected.status) out.push(`${label}: status ${rec.status} recorded, ${expected.status} recomputed`);
      if (rec.score !== expected.score) out.push(`${label}: score ${rec.score} recorded, ${expected.score} recomputed`);
      const comps = components.map((c) => ({ playbookId: c.playbookId, share: c.share, score: c.day.score }));
      if (canonicalJson(rec.components) !== canonicalJson(comps)) out.push(`${label}: components differ from the recomputed ones`);
    }
  }
  for (const [key, recs] of armScores) {
    const [armId, D] = key.split("|") as [string, IsoDate];
    if (arms.some((a) => a.armId === armId) && !days.includes(D)) out.push(`${armId} ${D}: unexpected ArmDayScored (${recs.length})`);
  }
  return out;
}

/** The reference-pool arm(s): recompute each day's strong-portfolio return from the store and compare exactly. */
export function verifyReferenceArm(records: readonly LedgerRecord[], store: DailyStore, ruler: Ruler): { ok: boolean; mismatches: string[] } {
  const out: string[] = [];
  const first = records[0];
  const arms: ArmRegistered[] = records.flatMap((r) => (r.type === "ArmRegistered" && r.payload.kind === "REFERENCE_POOL" ? [r.payload] : []));
  if (arms.length === 0 || first?.type !== "RunStarted") return { ok: true, mismatches: out };
  const { profile, start, end } = first.payload;
  const labels = labelsOf(records);
  // Decision days follow from the store and the run range alone, so they exist even when no playbook ran.
  const days = [...new Set(store.tradingDays().filter((d) => d >= start && d <= end && d <= store.lastDate)
    .map((t) => store.nextTradingDay(t)).filter((d): d is IsoDate => d !== null && d <= store.lastDate))];
  for (const arm of arms) {
    const holdDays = arm.holdDays ?? ruler.referenceHoldDays;
    const ctx = { store, ruler, rulerHash: rulerHash(ruler), profile };
    const found = new Map<IsoDate, ArmDayScore[]>();
    for (const r of records) {
      if (r.type === "ArmDayScored" && r.payload.armId === arm.armId) found.set(r.payload.decisionDate, [...(found.get(r.payload.decisionDate) ?? []), r.payload]);
    }
    for (const D of days) {
      const label = `${arm.armId} ${D}`;
      const t = store.prevTradingDay(D) as IsoDate;
      const base = baselineReturn(strongPortfolio(asOf(store, t)), t, holdDays, ctx);
      const recs = found.get(D) ?? [];
      if (base.status === "PENDING") {
        if (recs.length > 0) out.push(`${label}: ArmDayScored recorded although the baseline is pending`);
        continue;
      }
      if (recs.length !== 1) {
        out.push(`${label}: expected one ArmDayScored, found ${recs.length}`);
        continue;
      }
      const rec = recs[0] as ArmDayScore;
      const scored = base.status === "SCORED";
      const status = scored ? "SCORED" : "INCOMPLETE";
      const score = scored ? base.b : null;
      const state = stateBefore(labels, D);
      if (rec.state !== state) out.push(`${label}: state ${rec.state} recorded, ${state} expected`);
      if (rec.status !== status) out.push(`${label}: status ${rec.status} recorded, ${status} recomputed`);
      if (rec.score !== score) out.push(`${label}: score ${rec.score} recorded, ${score} recomputed`);
      if (canonicalJson(rec.components) !== canonicalJson([{ playbookId: REFERENCE_PLAYBOOK_ID, share: 1, score }])) out.push(`${label}: components differ from the recomputed ones`);
    }
    for (const D of found.keys()) if (!days.includes(D)) out.push(`${arm.armId} ${D}: unexpected ArmDayScored`);
  }
  return { ok: out.length === 0, mismatches: out };
}

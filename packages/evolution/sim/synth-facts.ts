// Synthetic runner ports for the E3 drill (plan Task 13). A SynthWorld (E2 generateWorld) is turned into the E0 facts the
// daily runner consumes: a world signal of day d is emitted on day d − 1, decided on day d with a one-day hold, and settled
// that same day. Synthetic playbook ids are the PlaybookDef ids. G1 evidence comes from the E2 day scores of the historical
// VAL and SEALED days. All data here is synthetic.
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { Pair } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenAbsolute } from "#evaluation/screens.ts";
import type { ScreenConfig } from "#evaluation/screens.ts";
import { loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import { dayScores } from "#evaluation/synth.ts";
import type { SynthConfig, SynthSignal, SynthWorld } from "#evaluation/synth.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { Env, Outcome, PlaybookDayScore, SealedAccessed, Signal, SlippageProfile } from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { FactsSource } from "#evolution/facts.ts";
import { SealedReuseError } from "#evolution/replay-evidence.ts";
import type { ReplayEvidencePort } from "#evolution/replay-evidence.ts";

export class SynthFactsError extends Error {}

/** Ruler hash and profile written into synthetic outcomes; the drill passes its config's values. */
export interface SynthOutcomeTags { rulerHash: string; profile: SlippageProfile; env: Env }
const DEFAULT_TAGS: SynthOutcomeTags = { rulerHash: "synth", profile: "base", env: "shadow" };

const RULE_VERSION = stateRulesVersion(STATE_RULES_V1);

/** World signals by `${playbookId}|${day}`, and every signal by id. */
interface WorldIndex { byDay: Map<string, SynthSignal[]>; byId: Map<string, SynthSignal>; dayOf: Map<IsoDate, number> }

function indexWorld(world: SynthWorld): WorldIndex {
  const byDay = new Map<string, SynthSignal[]>(), byId = new Map<string, SynthSignal>();
  for (const s of world.signals) {
    const key = `${s.playbookId}|${s.day}`;
    const list = byDay.get(key);
    if (list === undefined) byDay.set(key, [s]); else list.push(s);
    byId.set(s.signalId, s);
  }
  return { byDay, byId, dayOf: new Map(world.dates.map((d, k) => [d, k])) };
}

/** The E0 signal of a world signal of day ≥ 1: emitted the day before, decided on its own day, held one day. */
export function synthSignal(world: SynthWorld, s: SynthSignal, playbookHash: string, env: Env): Signal {
  if (s.day < 1) throw new SynthFactsError(`signal ${s.signalId} of day 0 has no signal day`);
  return {
    signalId: s.signalId, playbookId: s.playbookId, playbookHash, code: s.signalId, signalDate: world.dates[s.day - 1]!,
    decisionDate: s.date, priority: s.priority, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null }, state: { state: world.states[s.day - 1]!, ruleVersion: RULE_VERSION },
    snapshotId: `synth:${world.dates[s.day - 1]!}`, env,
  };
}

export function synthOutcome(s: SynthSignal, tags: Pick<SynthOutcomeTags, "rulerHash" | "profile">): Outcome {
  return {
    signalId: s.signalId, rulerHash: tags.rulerHash, profile: tags.profile, status: s.status, fillModel: null, entry: null, exit: null,
    blockedDays: 0, corporateActionFactor: 1, r: s.r, b: null, a: null, tags: [], touchedDates: null,
  };
}

/**
 * Facts of one day D (index t in the world): the state of day t; signals of the emitting definitions for day t + 1; the
 * outcomes of pending signals decided on D; day scores (E2 playbookDayScore, k = cfg.k) of every playbook with a pending
 * signal decided on D or that emitted the day before. No rejections and no reference-pool days.
 */
export function synthFactsSource(world: SynthWorld, cfg: SynthConfig, tags: SynthOutcomeTags = DEFAULT_TAGS): FactsSource {
  const ix = indexWorld(world);
  return {
    factsFor(date, emitting, pending, prevEmitting) {
      const t = ix.dayOf.get(date);
      if (t === undefined) throw new SynthFactsError(`${date} is not a day of the synthetic world`);
      const state = world.states[t]!;
      const label = { date, state, candidate: state, ruleVersion: RULE_VERSION };

      const signals: Signal[] = [];
      for (const c of [...emitting].sort((a, b) => (a.playbookHash < b.playbookHash ? -1 : a.playbookHash > b.playbookHash ? 1 : 0))) {
        for (const s of ix.byDay.get(`${c.playbookId}|${t + 1}`) ?? []) signals.push(synthSignal(world, s, c.playbookHash, tags.env));
      }

      const decided = pending.signals.filter((s) => s.decisionDate === date);
      const outcomes: Outcome[] = [];
      const known = new Map(pending.outcomes);
      for (const s of decided) {
        if (known.has(s.signalId)) continue;
        const w = ix.byId.get(s.signalId);
        if (w === undefined) throw new SynthFactsError(`pending signal ${s.signalId} is not in the synthetic world`);
        const o = synthOutcome(w, tags);
        outcomes.push(o);
        known.set(s.signalId, o);
      }

      const owed = new Map<string, { playbookId: string; signals: Signal[] }>();
      for (const s of decided) {
        const e = owed.get(s.playbookHash) ?? { playbookId: s.playbookId, signals: [] };
        e.signals.push(s);
        owed.set(s.playbookHash, e);
      }
      if (t > 0) for (const c of prevEmitting) if (!owed.has(c.playbookHash)) owed.set(c.playbookHash, { playbookId: c.playbookId, signals: [] });
      const playbookDays: PlaybookDayScore[] = [];
      for (const hash of [...owed.keys()].sort()) {
        if (pending.scoredDays.has(`${hash}|${date}`)) continue;
        const { playbookId, signals: sigs } = owed.get(hash)!;
        const d = playbookDayScore(sigs, known, cfg.k);
        if (d.status === "PENDING") continue;
        playbookDays.push({ playbookId, playbookHash: hash, decisionDate: date, profile: tags.profile, status: d.status, score: d.score, selected: d.selected });
      }
      return { date, label, signals, rejected: [], outcomes, playbookDays, referenceDays: [] };
    },
  };
}

const againstZero = (days: readonly DailyScore[]): Pair =>
  ({ challenger: [...days], incumbent: days.map((d) => ({ date: d.date, score: 0, complete: true })) });

/**
 * G1 evidence from the synthetic history. `valDays` and `sealedDays` are inclusive world-day ranges. The validation and
 * sealed series are E2 dayScores of the proposal's playbook against 0; screens are E2 screenAbsolute over the validation
 * scores and the selected signals' fills. Not in the plan's signature: `screens` (defaults to the calibrated r1 screens).
 * The synthetic world has no parameter neighbours, no conservative cost profile and no forward sealed days, so
 * neighborMeans is empty and the conservative series equals the base one. Sealed data is read once per proposal; the
 * access is dated on the runner day of the records. `heads` hash the two series so an archive can be checked.
 */
export function synthReplayEvidence(world: SynthWorld, cfg: SynthConfig, valDays: [number, number], sealedDays: [number, number],
  screens: ScreenConfig = loadCalibratedOrInitial().stats.screens): ReplayEvidencePort {
  const ix = indexWorld(world);
  const range = (series: readonly DailyScore[], [a, b]: [number, number]) => series.slice(a, b + 1);
  return {
    activationEvidence(p, def: CompiledPlaybook, records, trialIndex) {
      if (records.some((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId)) {
        throw new SealedReuseError(`proposal ${p.proposalId} already read sealed data`);
      }
      if (p.newDef.kind !== "playbook" || p.newDef.playbookHash !== def.playbookHash) {
        throw new SynthFactsError(`proposal ${p.proposalId} does not activate ${def.playbookId}`);
      }
      const started = records.findLast((r) => r.type === "SegmentStarted");
      if (started?.type !== "SegmentStarted") throw new SynthFactsError("G1 needs the runner day's SegmentStarted");
      const all = dayScores(world, def.playbookId, cfg.k);
      const val = range(all, valDays), sealed = range(all, sealedDays);

      // Counts and screens over the selected signals of the validation days.
      let signals = 0, filled = 0, unfillable = 0;
      for (let d = Math.max(1, valDays[0]); d <= valDays[1]; d++) {
        const sigs = (ix.byDay.get(`${def.playbookId}|${d}`) ?? []).map((s) => synthSignal(world, s, def.playbookHash, "replay"));
        const outcomes = new Map(sigs.map((s) => [s.signalId, synthOutcome(ix.byId.get(s.signalId)!, DEFAULT_TAGS)]));
        for (const id of playbookDayScore(sigs, outcomes, cfg.k).selected) {
          signals++;
          const st = outcomes.get(id)!.status;
          if (st === "FILLED") filled++;
          else if (st === "UNFILLABLE") unfillable++;
        }
      }
      const valPair = againstZero(val);
      // Per-state pairs: a decision day takes the state of its signal day (the day before), as the replay port does.
      const stateOf = (k: number) => world.states[Math.max(0, valDays[0] + k - 1)]!;
      const byState = [...new Set(val.map((_, k) => stateOf(k)))].sort()
        .map((state) => ({ state, ...againstZero(val.filter((_, k) => stateOf(k) === state)) }));
      const sealedAccess: SealedAccessed = {
        proposalId: p.proposalId, scope: p.scope, roles: ["SEALED"], ranges: [[world.dates[sealedDays[0]]!, world.dates[sealedDays[1]]!]],
        date: started.payload.date,
      };
      const input = {
        val: valPair, valConservative: againstZero(val), sealed: [againstZero(sealed)], trialIndex, neighborMeans: [], byState,
        screens: screenAbsolute({
          violations: 0, scores: val.flatMap((d) => (d.complete && d.score !== null ? [d.score] : [])), exposure: { filled, unfillable, exitBlocked: 0 },
        }, screens),
        valCounts: { days: val.filter((d) => d.complete).length, signals, filled, unfillable },
      };
      const heads = { "synth-val": sha256Hex(canonicalJson(val)), "synth-sealed": sha256Hex(canonicalJson(sealed)) };
      return { input, sealedAccess, ledgers: [], heads };
    },
    // The synthetic world models activations only; local and global evidence join with the E4 drill (Task 13).
    localEvidence(p) {
      throw new SynthFactsError(`proposal ${p.proposalId}: the synthetic world has no local G1 evidence`);
    },
    globalEvidence(p) {
      throw new SynthFactsError(`proposal ${p.proposalId}: the synthetic world has no global G1 evidence`);
    },
  };
}

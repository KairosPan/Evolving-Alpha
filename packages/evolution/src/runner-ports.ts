// The ports of one runner day over a D1 store directory: what the CLI's daily and verify commands use.
import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { VISIBLE_ROLES, buildSplit } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { MARKET_FEATURE_LOOKBACK_DAYS, MarketFeatureCache } from "#features/market.ts";
import { STATE_RULES_V1 } from "#features/state-rules.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import type { StateRules } from "#features/state-rules.ts";
import type { LedgerRecord, VersionRegistered } from "#ledger/types.ts";
import { emitDay, settlePending } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import { storeFactsSource } from "#evolution/facts.ts";
import { readG1Archive, roleRange, storeReplayEvidence } from "#evolution/replay-evidence.ts";
import { sensitivityDiagnostics } from "#evolution/scans.ts";
import type { SensitivityRow } from "#evolution/scans.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import type { Ports } from "#evolution/step-day.ts";
import type { ProposerSetup } from "#evolution/proposer.ts";
import { agentRecordingsPort } from "#evolution/agent-port.ts";
import { storeRevisionSource } from "#evolution/revision.ts";
import { join } from "node:path";

/** Calendar days of history loaded before the run day (state-label warm-up and pending settlements). */
export const LOOKBACK_DAYS = 400;

export class RunnerPortsError extends Error {}

export function daysBefore(date: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * `store` with datasetHash replaced by its hash as of `date` (store.datasetHashAsOf), so the signals' snapshot ids and the
 * segment's datasetHash do not change when later capture extends the calendar or the securities file.
 */
export function pinStore(store: DailyStore, date: IsoDate): DailyStore {
  if (store.datasetHashAsOf === undefined) throw new RunnerPortsError("the store cannot hash itself as of a date");
  const datasetHash = store.datasetHashAsOf(date);
  return {
    datasetHash, firstDate: store.firstDate, lastDate: store.lastDate, certified: store.certified,
    tradingDays: () => store.tradingDays(),
    nextTradingDay: (d) => store.nextTradingDay(d),
    prevTradingDay: (d) => store.prevTradingDay(d),
    bar: (code, d) => store.bar(code, d),
    barsBetween: (code, from, to) => store.barsBetween(code, from, to),
    lastBarBefore: (code, d) => store.lastBarBefore(code, d),
    lastBars: (code, to, n) => store.lastBars(code, to, n),
    codesOn: (d) => store.codesOn(d),
    security: (code) => store.security(code),
    availability: (d) => store.availability(d),
    datasetHashAsOf: (d) => store.datasetHashAsOf!(d),
  };
}

/**
 * Ports of day D. Facts read the store as it was on D (day files from D − LOOKBACK_DAYS to D). G1 replays need the
 * hidden VAL and SEALED segments, years earlier: their store is loaded from the split's history start, and only when a
 * proposal is in G1 without an archived evidence. Reference-pool days stop at the genesis day.
 */
export function runnerPorts(i: {
  storeDir: string; date: IsoDate; config: EvolutionConfig; lock: PlaybookLock; devLedger: readonly LedgerRecord[]; workDir: string; genesisDate: IsoDate;
  /** The namespace's proposer recordings and pinned preset/model (E4 Task 13); without it stepDay runs no proposer step. */
  proposer?: ProposerSetup;
}): Ports {
  // E5 Task 9: agent recordings live under <workDir>/llm (agent-phase.ts AGENT_LLM_DIR); stepDay reads only ledgered ones.
  const { storeDir, date: D, config } = i;
  const s = pinStore(loadStore(storeDir, { from: daysBefore(D, LOOKBACK_DAYS), to: D }), D);
  if (s.lastDate !== D) throw new RunnerPortsError(`the store has no day file for ${D}; its last day is ${s.lastDate}`);
  // loadStore always reads d1/calendar.csv whole, so this is the full trading calendar back to the split's history start,
  // not the facts window: the one split every consumer (λ, scans, visibleSignals) shares.
  const calendar = s.tradingDays();
  const split = buildSplit(calendar, config.ruler.split);
  const index = new Map(calendar.map((d, k) => [d, k]));
  // One market-feature cache for every labeler over the facts store: stepDay labels with the rules in force (labelerFor),
  // relabels history after a state_rules change and labels challenger arms with other rules, all from the same features.
  const features = new MarketFeatureCache(s);
  // The full history (from the split's start) is opened only when a G1 replay or a testability estimate needs it.
  let full: { store: DailyStore; labeler: ReturnType<typeof createStateLabeler> } | null = null;
  const loadFull = () => {
    if (full === null) {
      const store = pinStore(loadStore(storeDir, { from: config.ruler.split.historyStart, to: D }), D);
      full = { store, labeler: createStateLabeler(store) };
    }
    return full;
  };
  // The facts store starts LOOKBACK_DAYS before D. A day is labelled over it only when its warm-up window and every window
  // day's own feature lookback (MARKET_FEATURE_LOOKBACK_DAYS, e.g. a board streak) lie inside it; otherwise (an old runner
  // day relabelled after a state_rules change) over the full history, so its label is the one it had on its own day.
  const firstFacts = calendar.findIndex((d) => d >= s.firstDate);
  let fullFeatures: MarketFeatureCache | null = null;
  const labelerFor = (rules: StateRules): StateLabeler => {
    const near = createStateLabeler(s, rules, features);
    let far: StateLabeler | null = null;
    return {
      ruleVersion: near.ruleVersion,
      label(d) {
        const k = index.get(d);
        if (k !== undefined && k - firstFacts >= rules.warmupDays + MARKET_FEATURE_LOOKBACK_DAYS) return near.label(d);
        if (far === null) {
          const { store } = loadFull();
          far = createStateLabeler(store, rules, (fullFeatures ??= new MarketFeatureCache(store)));
        }
        return far.label(d);
      },
    };
  };
  return {
    facts: storeFactsSource({
      store: s, ruler: config.ruler, rulerHash: config.rulerHash, profile: config.profile, labeler: createStateLabeler(s, STATE_RULES_V1, features), env: "shadow",
      referenceAfter: i.genesisDate,
    }),
    replay: storeReplayEvidence({
      ruler: config.ruler, lock: i.lock, workDir: i.workDir, forwardSealedMinDays: config.addendum.forwardSealedMinDays,
      load: loadFull,
    }),
    visibleSignals: (def, signalDays) => {
      const { store } = loadFull();
      const source = toSignalSource(def);
      return signalDays.flatMap((t) => {
        if (!VISIBLE_ROLES.has(split.roleOf(t))) throw new RunnerPortsError(`testability may not emit on ${t}, a ${split.roleOf(t)} day`);
        return emitDay({ store, ruler: config.ruler, sources: [source], date: t, tag: { state: "UNKNOWN", ruleVersion: "none" }, env: "replay" }).signals;
      });
    },
    g1Archive: (proposalId) => readG1Archive(i.workDir, proposalId),
    // The rules in force label the day and, after a state_rules change, relabel earlier runner days; a state_rule_patch's
    // challenger arm labels recent days with other rules. All over the facts store (LOOKBACK_DAYS covers the warm-up).
    labelerFor,
    execution: SHADOW_EXECUTION, split,
    nextTradingDay: (d) => {
      const n = s.nextTradingDay(d);
      if (n === null) throw new RunnerPortsError(`the calendar has no trading day after ${d}; extend d1/calendar.csv`);
      return n;
    },
    prevTradingDay: (d) => s.prevTradingDay(d),
    decisionDayIndex: (d) => {
      const k = index.get(d);
      if (k === undefined) throw new RunnerPortsError(`${d} is not in the calendar`);
      return k;
    },
    devLedger: i.devLedger, datasetHash: s.datasetHash,
    agents: agentRecordingsPort(join(i.workDir, "llm")),
    // An agent G1's conservative cost: the archived days' signals settled under the conservative profile over the FULL
    // history (lazy, from the split's start, as of D): the archive can be older than the facts window (LOOKBACK_DAYS),
    // whose start would leave early signals pending (fix round 1, I1; E3 T12 C1). verify builds the same ports.
    conservativeOutcomes: (signals) => new Map(settlePending(signals, { store: loadFull().store, ruler: config.ruler, rulerHash: config.rulerHash, profile: "conservative" })
      .outcomes.map((o) => [o.signalId, o] as const)),
    // §8.7: a ruler revision settles every forward signal again over the FULL history as of D (lazy, like the above), so
    // no signal older than the facts window is left pending.
    revision: { revise: (req) => storeRevisionSource({ store: loadFull().store, ruler: config.ruler, rulerHash: config.rulerHash, profile: config.profile }).revise(req) },
    ...(i.proposer === undefined ? {} : { proposer: i.proposer }),
  };
}

/**
 * The DEV-only sensitivity rows for the weekly diagnostic file (never hashed, never in the ledger). The full-history store
 * is stamped with its dataset hash as of the last DEV replay day instead of the run day, so the replay cache (keyed on the
 * dataset hash, definition and DEV range) is reused from week to week and changes only if DEV data is backfilled. Throws
 * on any problem; the caller (bestEffortSensitivity) turns that into a note.
 */
export function sensitivityRows(i: { storeDir: string; date: IsoDate; config: EvolutionConfig; workDir: string; version: VersionRegistered; defs: DefinitionLibrary }): SensitivityRow[] {
  const { ruler } = i.config;
  const store = loadStore(i.storeDir, { from: ruler.split.historyStart, to: i.date });
  if (store.datasetHashAsOf === undefined) throw new RunnerPortsError("the store cannot hash itself as of a date");
  const calendar = store.tradingDays();
  const range = roleRange(calendar, buildSplit(calendar, ruler.split), "DEV", ruler.maxHoldDays);
  if (range === null) return [];
  const stable: DailyStore = { ...store, datasetHash: store.datasetHashAsOf(range.end) };
  return sensitivityDiagnostics({ store: stable, ruler, version: i.version, defs: i.defs, workDir: i.workDir });
}

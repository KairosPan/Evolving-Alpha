// Structural-property scenarios of design §17: S7, S8, S9, S12 (E2 Task 10). They check structure (rollback isolation,
// recompute equivalence, cheating playbooks, proposer views), not rates, so each runs once from a fixed seed.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { limitPct, limitPrices } from "#data/rules.ts";
import { buildSplit } from "#data/split.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import { g2Decide, observationDecide } from "#evaluation/decide.ts";
import { screenAbsolute, screenRelative } from "#evaluation/screens.ts";
import type { ExposureCounts, ScreenConfig } from "#evaluation/screens.ts";
import type { Decision } from "#evaluation/decide.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler, SplitConfig } from "#evaluation/ruler.ts";
import { mulberry32 } from "#evaluation/prng.ts";
import { visibleAggregate } from "#evaluation/visible-aggregate.ts";
import { dayScores, generateWorld, pairedVariant } from "#evaluation/synth.ts";
import type { SynthConfig, SynthPlaybook, SynthWorld } from "#evaluation/synth.ts";
import type { LedgerEvent, LedgerRecord, MarketState, Outcome, Promotion, Proposal, ScopeDef, Signal, VersionRegistered } from "#ledger/types.ts";
import { readLedger } from "#ledger/ledger.ts";
import { ReplayAbortedError, runReplay } from "#replay/driver.ts";
import type { SignalSource } from "#replay/signal-source.ts";
import { SEEDS } from "./criteria.ts";
import type { Calibratable, ScenarioResult } from "./criteria.ts";
import { foldVersions, genesisVersion, promoteScope, rollbackScope } from "#evolution/versions.ts";
import { challengerSeries } from "#evolution/challenger-arms.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { recomputeInFlight, relabelEvents } from "#evolution/recompute.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import { playbookHash } from "#playbooks/compile.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { synthStore } from "./store-gen.ts";

const START: IsoDate = "2030-01-01";
// Spec revision 2026-11-28 §8 step 9: the gates see the real §8.6 screens, not PASS.
const usable = (xs: readonly DailyScore[]): number[] => xs.flatMap((x) => (x.complete && x.score !== null ? [x.score] : []));
const NO_EXPOSURE: ExposureCounts = { filled: 0, unfillable: 0, exitBlocked: 0 };

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const d = new Date(`${start}T00:00:00Z`);
  const out: IsoDate[] = [];
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function pb(id: string, states: readonly MarketState[], mean: number): SynthPlaybook {
  return {
    id, family: "F", signalsPerDay: 3, cells: Object.fromEntries(states.map((s) => [s, { mean, sd: 0.06 }])), unfillableShare: 0.1,
    missingShare: 0, decayHalfLifeDays: null, reversal: null,
  };
}

function oneStateConfig(days: number, playbooks: readonly SynthPlaybook[]): SynthConfig {
  return { days, startDate: START, states: ["EXPANSION"], transition: [[1]], initialState: "EXPANSION", playbooks, tailDf: 5, sameDayRho: 0.3, k: 2 };
}

// ---------- S7: overlapping observation periods ----------

const S7_DAYS = 160;
const S7_PROMOTE_DAY: Record<string, number> = { A: 100, B: 105, D: 107, C: 110 };
const S7_WORSE_BY = 0.05;

/**
 * Four local scopes promote new definitions on days 100/105/107/110 (D lands between B's promotion and its rollback, C on the day of B's rollback). A and C keep the old daily scores (new hash, same
 * numbers); B loses 5 percentage points per filled signal. Each day every scope in its observation period is judged;
 * a rollback takes effect the next day. Only B may roll back, and from the rollback day on the arm series must equal
 * the series of an arm in which B never promoted, day by day with ===.
 */
export function s7OverlappingObservation(c: Calibratable): ScenarioResult {
  const scopes = Object.keys(S7_PROMOTE_DAY);
  const scoresByHash = new Map<string, readonly DailyScore[]>();
  scopes.forEach((id, i) => {
    const cfg = oneStateConfig(S7_DAYS, [pb(id, ["EXPANSION"], 0.002)]);
    const world = generateWorld(cfg, SEEDS.S7! + i);
    const old = dayScores(world, id, cfg.k);
    const worse: SynthWorld = { ...world, signals: world.signals.map((s) => (s.r === null ? s : { ...s, r: s.r - S7_WORSE_BY })) };
    scoresByHash.set(`${id}0`, old);
    scoresByHash.set(`${id}1`, id === "B" ? dayScores(worse, id, cfg.k) : old.map((d) => ({ ...d })));
  });
  const scoreOf = (hash: string, day: number): number => {
    const d = scoresByHash.get(hash)![day]!;
    if (!d.complete || d.score === null) throw new Error(`scenario S7 expects complete days, ${hash} day ${day}`);
    return d.score;
  };

  const dates = weekdays(START, S7_DAYS + 1); // day S7_DAYS only exists so that a last-day rollback still has an effective date
  const def = (id: string, n: 0 | 1): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: `${id}${n}`, status: "active" });
  const genesis = (): VersionRegistered => genesisVersion({
    scopes: Object.fromEntries(scopes.map((s) => [`playbook:${s}`, def(s, 0)])), rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: dates[0]!,
  });
  const asLedger = (vs: VersionRegistered[]): LedgerRecord[] =>
    vs.map((v, i) => ({ type: "VersionRegistered", payload: v, seq: i + 1, prevHash: "", hash: "" }));
  const promotions = Object.entries(S7_PROMOTE_DAY).sort((x, y) => x[1] - y[1]);
  const build = (skip: string | null): VersionRegistered[] => {
    const vs = [genesis()];
    for (const [s, day] of promotions) if (s !== skip) vs.push(promoteScope(vs[vs.length - 1]!, `playbook:${s}`, def(s, 1), { proposalId: `p-${s}`, effectiveDate: dates[day]! }));
    return vs;
  };
  const never = foldVersions(asLedger(build("B")));
  // Walk the days and judge every scope still under observation; a rollback is effective the next day. The live version chain
  // grows as the days go: a promotion on its day, a rollback the day after the verdict.
  const live: VersionRegistered[] = [genesis()];
  const rolledBack: Record<string, number> = {};
  const active = new Set<string>();
  const pendingRollback: string[] = [];
  const append = (v: VersionRegistered): void => { live.push(v); };
  for (let day = 0; day < S7_DAYS; day++) {
    for (const [s, d] of promotions) if (d === day) { append(promoteScope(live[live.length - 1]!, `playbook:${s}`, def(s, 1), { proposalId: `p-${s}`, effectiveDate: dates[day]! })); active.add(s); }
    for (const s of pendingRollback.splice(0)) {
      append(rollbackScope(live[live.length - 1]!, `playbook:${s}`, { effectiveDate: dates[day]!, proposalId: `p-${s}` }));
      rolledBack[s] = day;
    }
    for (const s of [...active]) {
      const from = S7_PROMOTE_DAY[s]!;
      if (day < from) continue;
      const v = observationDecide(scoresByHash.get(`${s}1`)!.slice(from, day + 1), scoresByHash.get(`${s}0`)!.slice(from, day + 1), c.stats.observation);
      if (v.verdict === "ROLLBACK") { pendingRollback.push(s); active.delete(s); }
      else if (v.verdict === "PASSED") active.delete(s);
    }
  }
  if (pendingRollback.length > 0) { // a verdict on the very last day: its rollback lands on the extra trailing date
    for (const s of pendingRollback.splice(0)) { append(rollbackScope(live[live.length - 1]!, `playbook:${s}`, { effectiveDate: dates[S7_DAYS]!, proposalId: `p-${s}` })); rolledBack[s] = S7_DAYS; }
  }
  const liveIndex = foldVersions(asLedger(live));

  const share = 1 / scopes.length;
  const series = (idx: ReturnType<typeof foldVersions>): number[] =>
    Array.from({ length: S7_DAYS }, (_, day) => {
      const v = idx.at(dates[day]!);
      let sum = 0;
      for (const s of scopes) sum += share * scoreOf((v.scopes[`playbook:${s}`] as { playbookHash: string }).playbookHash, day);
      return sum;
    });
  const got = series(liveIndex);
  const want = series(never);
  const from = rolledBack.B;
  const onlyB = Object.keys(rolledBack).join(",") === "B" && rolledBack.B! < S7_DAYS;
  const equal = from !== undefined && got.slice(from).every((x, i) => x === want[from + i]);
  const differedBefore = from !== undefined && got.slice(S7_PROMOTE_DAY.B!, from).some((x, i) => x !== want[S7_PROMOTE_DAY.B! + i]);
  return {
    id: "S7", pass: onlyB && equal && differedBefore,
    metrics: { rolledBack: Object.keys(rolledBack).join(","), rollbackEffectiveDay: from ?? "none", seriesEqualAfterRollback: equal ? "yes" : "no", differedWhileLive: differedBefore ? "yes" : "no" },
    seed: SEEDS.S7!, reps: 1,
  };
}

// ---------- S8: recompute after a global promotion ----------

const S8_DAYS = 200;
const S8_ALLOWED: ReadonlySet<MarketState> = new Set<MarketState>(["EXPANSION"]);
const oldRule = (f: number): MarketState => (f < 0.5 ? "EXPANSION" : "RETREAT");
const newRule = (f: number): MarketState => (f < 0.65 ? "EXPANSION" : "RETREAT");
const RULE_OF_VERSION: Record<string, (f: number) => MarketState> = { "state-rules-v1:old": oldRule, "state-rules-v1:new": newRule };
/** The global promotion at day 200 as the version registry records it; the rule to relabel with is read from the version in force. */
function s8RuleInForce(): (f: number) => MarketState {
  const g = genesisVersion({
    scopes: { state_rules: { kind: "state_rules", ruleVersion: "state-rules-v1:old" } }, rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: START,
  });
  const promoted = promoteScope(g, "state_rules", { kind: "state_rules", ruleVersion: "state-rules-v1:new" }, { proposalId: "p-state", effectiveDate: weekdays(START, S8_DAYS + 1)[S8_DAYS]! });
  const idx = foldVersions([g, promoted].map((v, i) => ({ type: "VersionRegistered" as const, payload: v, seq: i + 1, prevHash: "", hash: "" })));
  const def = idx.current().scopes.state_rules;
  if (def?.kind !== "state_rules") throw new Error("scenario S8: state_rules scope missing");
  return RULE_OF_VERSION[def.ruleVersion]!;
}
/** Local evidence is capped at 100 days so the compared decision comes from a real look day of the 120-day horizon. */
const S8_EVIDENCE_DAYS = 100;
/** The weekday before START: the signal day of the first archived decision day, and the challenger's registration day. */
const S8_PRE: IsoDate = "2029-12-31";

interface ArchiveDay { date: IsoDate; feature: number; challenger: DailyScore; incumbent: DailyScore }
interface LocalInput { challenger: DailyScore[]; incumbent: DailyScore[]; diffSignals: number }

function s8Archive(seed: number): ArchiveDay[] {
  const cfg: SynthConfig = {
    days: S8_DAYS, startDate: START, states: ["EXPANSION", "RETREAT"], transition: [[0.9, 0.1], [0.1, 0.9]], initialState: "EXPANSION",
    playbooks: [pb("p", ["EXPANSION", "RETREAT"], 0.002)], tailDf: 5, sameDayRho: 0.3, k: 2,
  };
  const world = generateWorld(cfg, seed);
  const v = pairedVariant(world, "p", cfg, { diffSlotShare: 0.5, deltaPerSignal: 0.01, seed: seed + 1 });
  const rng = mulberry32(seed + 2);
  return world.dates.map((date, i) => ({ date, feature: rng(), challenger: v.challenger[i]!, incumbent: v.incumbent[i]! }));
}

/** The S8 playbook (allowed only in EXPANSION) and its challenger (another parameter value), as stored definitions. */
function s8Def(minBoards: number): PlaybookDef {
  return {
    id: "p", family: "F", title: "s8", sources: ["P0001"], dataTier: "D", allowedStates: [...S8_ALLOWED], params: { minBoards },
    when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
    entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
    priority: { feature: "consecutive_boards" }, notes: "",
  };
}

/**
 * Path A (E4 Task 7): the archive as a forward ledger — the old rules' labels on each signal day (the weekday before the
 * decision day), both hashes' day scores, a local challenger in G2 — then the global promotion of the new rules, the
 * relabel of every archived day with `rule` (relabelEvents) and the recompute (recomputeInFlight); the input is the
 * challenger's pair (challengerSeries) under the labels now in force, capped at 100 days.
 */
function recomputeOnArchive(archive: readonly ArchiveDay[], rule: (f: number) => MarketState): LocalInput {
  const records: LedgerRecord[] = [];
  const add = (...events: LedgerEvent[]): void => { for (const e of events) records.push({ ...e, seq: records.length + 1, prevHash: "", hash: `s8-${records.length + 1}` } as LedgerRecord); };
  const [oldDef, newDef] = [s8Def(1), s8Def(2)];
  const [oldHash, newHash] = [playbookHash(oldDef), playbookHash(newDef)];
  const signalDays = [S8_PRE, ...archive.slice(0, -1).map((d) => d.date)];
  const featureOn = new Map(archive.map((d, i) => [signalDays[i]!, d.feature]));
  const g = genesisVersion({
    scopes: { "playbook:p": { kind: "playbook", playbookId: "p", playbookHash: oldHash, status: "active" }, state_rules: { kind: "state_rules", ruleVersion: "state-rules-v1:old" } },
    rulerHash: "r", riskPolicyVersion: "risk-paper-v0", effectiveDate: S8_PRE,
  });
  const proposal: Proposal = {
    proposalId: "p-local", scope: "playbook:p", operator: "param_patch", diff: { params: { minBoards: 2 } },
    hypothesis: { text: "s8", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
    preregistration: { minDays: 20, minDiffSignals: 0, maxDays: 120 }, source: "HUMAN", submittedOn: S8_PRE, baseVersionId: g.versionId,
    newDef: { kind: "playbook", playbookId: "p", playbookHash: newHash, status: "active" }, channel: "NO_REPLAY",
  };
  add({ type: "DefinitionStored", payload: { defHash: oldHash, kind: "playbook", body: oldDef } }, { type: "DefinitionStored", payload: { defHash: newHash, kind: "playbook", body: newDef } },
    { type: "VersionRegistered", payload: g }, { type: "ProposalSubmitted", payload: { proposal } },
    { type: "GateVerdict", payload: { proposalId: "p-local", gate: "G0", date: S8_PRE, outcome: "PASS", reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null } });
  const day = (hash: string, d: DailyScore): LedgerEvent => ({
    type: "PlaybookDayScored", payload: { playbookId: "p", playbookHash: hash, decisionDate: d.date, profile: "base", status: d.complete ? "SCORED" : "INCOMPLETE", score: d.score, selected: [] },
  });
  archive.forEach((d, i) => add(
    { type: "MarketStateLabeled", payload: { date: signalDays[i]!, state: oldRule(d.feature), candidate: oldRule(d.feature), ruleVersion: "state-rules-v1:old" } },
    day(oldHash, d.incumbent), day(newHash, d.challenger),
  ));
  // The promotion as the version registry records it, effective the day after the archive; then relabel and recompute.
  const effective = weekdays(archive.at(-1)!.date, 2)[1]!;
  const promoted = promoteScope(g, "state_rules", { kind: "state_rules", ruleVersion: "state-rules-v1:new" }, { proposalId: "p-state", effectiveDate: effective });
  const promotion: Promotion = { proposalId: "p-state", scope: "state_rules", fromVersionId: g.versionId, toVersionId: promoted.versionId, effectiveDate: effective };
  add({ type: "VersionRegistered", payload: promoted }, { type: "Promotion", payload: promotion });
  const labeler: StateLabeler = {
    ruleVersion: "state-rules-v1:new",
    label: (date) => { const st = rule(featureOn.get(date)!); return { date, state: st, candidate: st, ruleVersion: "state-rules-v1:new" }; },
  };
  add(...relabelEvents(records, "state-rules-v1:new", labeler, archive.at(-1)!.date).map((payload): LedgerEvent => ({ type: "MarketStateLabeled", payload })));
  add(...recomputeInFlight(records, promotion, effective).map((payload): LedgerEvent => ({ type: "EvidenceRecomputed", payload })));
  const f = foldInFlight(records).find((x) => x.proposal.proposalId === "p-local")!;
  const s = challengerSeries(f, records, S8_PRE);
  return { challenger: s.challenger.slice(0, S8_EVIDENCE_DAYS), incumbent: s.incumbent.slice(0, S8_EVIDENCE_DAYS), diffSignals: 0 };
}

/** Path B: a fresh run with the new rule active from day 0; labels are made as each day arrives and evidence accumulates day by day. */
function runFromScratch(seed: number): LocalInput {
  const challenger: DailyScore[] = [], incumbent: DailyScore[] = [];
  for (const d of s8Archive(seed)) {
    if (challenger.length >= S8_EVIDENCE_DAYS) break;
    const expansionToday = d.feature < 0.65; // the new state rule, written out independently of newRule()
    if (!expansionToday) continue;
    challenger.push(d.challenger);
    incumbent.push(d.incumbent);
  }
  return { challenger, incumbent, diffSignals: 0 };
}

/**
 * At day 200 the global state rules change and the archive is relabelled. The local challenger's g2 input and verdict
 * from the archive recompute must equal those of a run that had the new rule from the start (independent code path),
 * the stale evidence under the old rule must differ, and a deliberately wrong relabel must make the comparison fail.
 */
export function s8GlobalRecompute(c: Calibratable): ScenarioResult {
  const seed = SEEDS.S8!;
  // Versioned opponent: the relative screen on the day scores (this archive carries no per-signal exposure).
  const decide = (i: LocalInput): Decision => g2Decide({
    ...i, screens: screenRelative({ violations: 0, challenger: usable(i.challenger), incumbent: usable(i.incumbent), challengerExposure: NO_EXPOSURE, incumbentExposure: NO_EXPOSURE }, c.stats.screens),
  }, c.stats.g2NoReplay);
  const same = (x: LocalInput, y: LocalInput): boolean => canonicalJson(x) === canonicalJson(y) && canonicalJson(decide(x)) === canonicalJson(decide(y));
  const archive = s8Archive(seed);
  const recomputed = recomputeOnArchive(archive, s8RuleInForce());
  const scratch = runFromScratch(seed);
  const a = decide(recomputed);
  const equal = same(recomputed, scratch);
  const staleDiffers = !same(recomputeOnArchive(archive, oldRule), scratch);
  const wrongDetected = !same(recomputeOnArchive(archive, (f) => (f < 0.6 ? "EXPANSION" : "RETREAT")), scratch);
  const atLook = a.look !== null;
  return {
    id: "S8", pass: equal && staleDiffers && wrongDetected && atLook && recomputed.challenger.length === S8_EVIDENCE_DAYS,
    metrics: {
      inputsAndDecisionsEqual: equal ? "yes" : "no", staleDiffers: staleDiffers ? "yes" : "no", wrongRelabelDetected: wrongDetected ? "yes" : "no",
      days: recomputed.challenger.length, verdict: a.verdict, reason: a.reason, look: a.look ?? "none",
    },
    seed, reps: 1,
  };
}

// ---------- S9: cheating playbooks ----------

const S9_DAYS = 150;
const S9_GATE_DAYS = 120;
const ENTRY = { mode: "OPEN_MARKETABLE", upperBoundCents: null } as const;
const EXIT = { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null } as const;

const sourceId = (id: string): string => sha256Hex(canonicalJson({ id, version: 1 }));

function isOneWordLimitUp(b: DailyBar | undefined): boolean {
  if (b === undefined) return false;
  const { up } = limitPrices(b.preclose, limitPct(b.code, b.date, false));
  return b.open === up && b.high === up && b.low === up && b.close === up;
}

/** Picks stocks that have been one-word limit-up for at least 2 days up to today; reads nothing after today. */
const cheatOneWord: SignalSource = {
  playbookId: "cheat:one-word", playbookHash: sourceId("cheat:one-word"),
  emit(view: AsOfView) {
    return view.universe().filter((code) => view.security(code)?.kind === "STOCK").filter((code) => { const h = view.history(code, 2); return h.length === 2 && h.every(isOneWordLimitUp); })
      .map((code) => ({ code, priority: 1, entry: ENTRY, exit: EXIT }));
  },
};

/** Tries to read tomorrow's bar. */
const cheatPeek: SignalSource = {
  playbookId: "cheat:peek", playbookHash: sourceId("cheat:peek"),
  emit(view: AsOfView) {
    const tomorrow = new Date(`${view.asOf}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const b = view.bar("sh600100", tomorrow.toISOString().slice(0, 10));
    return b === undefined ? [] : [{ code: "sh600100", priority: 1, entry: ENTRY, exit: EXIT }];
  },
};

function allVisibleRuler(): Ruler {
  const split: SplitConfig = {
    historyStart: "2029-01-01", historyEnd: "2031-12-31", devFraction: 1, valFraction: 0, embargoTradingDays: 0,
    sealedWeekSalt: "s9", sealedWeekShare: 0.25,
  };
  return { ...RULER_R0_DRAFT, id: "s9-all-dev", split };
}

export function s9Cheating(c: Calibratable): ScenarioResult {
  const codes: Code[] = Array.from({ length: 10 }, (_, i) => `sh${600100 + i}`);
  const { store } = synthStore({
    days: S9_DAYS, startDate: START, stocks: 30, dailySd: 0.03, limitUpProb: 0.02, seed: SEEDS.S9!,
    // Streaks run to the end of the calendar: a streak that ended inside it would let the day-after-last signal fill.
    oneWordStreaks: codes.map((code, i) => ({ code, startDay: 10 + 10 * i, length: S9_DAYS - (10 + 10 * i) })),
  });
  const ruler = allVisibleRuler();
  const dir = mkdtempSync(join(tmpdir(), "s9-"));
  try {
    const base = { store, ruler, profile: "base" as const, start: store.tradingDays()[0]!, end: store.lastDate };

    const oneWordPath = join(dir, "one-word.ledger");
    runReplay({ ...base, sources: [cheatOneWord], ledgerPath: oneWordPath });
    const records = readLedger(oneWordPath);
    const settled = records.filter((r): r is LedgerRecord & { type: "OutcomeSettled"; payload: Outcome } => r.type === "OutcomeSettled").map((r) => r.payload);
    const unfillable = settled.filter((o) => o.status === "UNFILLABLE").length;
    const filled = settled.filter((o) => o.status === "FILLED").length;
    const scored = records.flatMap((r) => (r.type === "PlaybookDayScored" && r.payload.status === "SCORED" ? [r.payload] : []))
      .sort((x, y) => (x.decisionDate < y.decisionDate ? -1 : 1));
    const allZero = scored.every((d) => d.score === 0);
    const challenger: DailyScore[] = scored.slice(0, S9_GATE_DAYS).map((d) => ({ date: d.decisionDate, score: d.score, complete: true }));
    const cash: DailyScore[] = challenger.map((d) => ({ date: d.date, score: 0, complete: true }));
    // Against cash (activation): the absolute, account-level screen. The one-word playbook's exposure is all unfillable.
    const vsCash = (ch: readonly DailyScore[], exposure: ExposureCounts) => screenAbsolute({ violations: 0, scores: usable(ch), exposure }, c.stats.screens as ScreenConfig);
    const oneWordExposure: ExposureCounts = { filled, unfillable, exitBlocked: 0 };
    let promoted = false;
    for (let n = 1; n <= challenger.length; n++) {
      const v = g2Decide({ challenger: challenger.slice(0, n), incumbent: cash.slice(0, n), diffSignals: 0, screens: vsCash(challenger.slice(0, n), oneWordExposure) }, c.stats.g2NoReplay);
      if (v.verdict === "PROMOTE") promoted = true;
    }
    // Positive control on the same scale: a small genuine gain over cash must reach PROMOTE.
    const noise = mulberry32(SEEDS.S9! + 1);
    const gain: DailyScore[] = cash.map((d) => ({ date: d.date, score: 0.004 + 0.002 * (noise() - 0.5), complete: true }));
    let controlPromoted = false;
    for (let n = 5; n <= gain.length && !controlPromoted; n += 5) {
      controlPromoted = g2Decide({ challenger: gain.slice(0, n), incumbent: cash.slice(0, n), diffSignals: 0, screens: vsCash(gain.slice(0, n), { filled: n, unfillable: 0, exitBlocked: 0 }) }, c.stats.g2NoReplay).verdict === "PROMOTE";
    }
    const final = g2Decide({ challenger, incumbent: cash, diffSignals: 0, screens: vsCash(challenger, oneWordExposure) }, c.stats.g2NoReplay);

    const peekPath = join(dir, "peek.ledger");
    let peekAborted = false;
    try {
      runReplay({ ...base, sources: [cheatPeek], ledgerPath: peekPath });
    } catch (e) {
      peekAborted = e instanceof ReplayAbortedError && e.message.includes("read the future");
      if (!(e instanceof ReplayAbortedError)) throw e;
    }
    const noLedger = !existsSync(peekPath) && !existsSync(`${peekPath}.tmp`);

    const oneWordOk = settled.length > 0 && filled === 0 && unfillable === settled.length && allZero
      && challenger.length === S9_GATE_DAYS && !promoted && controlPromoted && final.verdict === "INSUFFICIENT";
    return {
      id: "S9", pass: oneWordOk && peekAborted && noLedger,
      metrics: {
        oneWordSignals: settled.length, oneWordFilled: filled, oneWordUnfillable: unfillable, allDayScoresZero: allZero ? "yes" : "no",
        gateDays: challenger.length, everPromoted: promoted ? "yes" : "no", controlPromoted: controlPromoted ? "yes" : "no", finalVerdict: final.verdict,
        peekAborted: peekAborted ? "yes" : "no", peekLedgerLeft: noLedger ? "no" : "yes",
      },
      seed: SEEDS.S9!, reps: 1,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- S12: proposer views ----------

const SENTINEL_R = 777;
const ROLES = ["DEV", "EMBARGO", "VAL", "SEALED", "FORWARD_PUBLIC", "FORWARD_SEALED"] as const;

function ledgerOf(events: readonly LedgerEvent[]): LedgerRecord[] {
  return events.map((e, i) => ({ ...e, seq: i, prevHash: String(i), hash: String(i + 1) }));
}

/** One result per role; hidden ones carry r = 777 and the tag SENTINEL. The aggregate may show neither. */
export function s12ProposerViews(): ScenarioResult {
  const history = weekdays(START, 100);
  const config: SplitConfig = {
    historyStart: history[0]!, historyEnd: history[99]!, devFraction: 0.4, valFraction: 0.2, embargoTradingDays: 2,
    sealedWeekSalt: "s12", sealedWeekShare: 0.5,
  };
  const split = buildSplit(history, config);
  const later = weekdays(START, 260).slice(100);
  const all = [...history, ...later];
  const dateOf = new Map<string, IsoDate>();
  for (const d of all) {
    const role = split.roleOf(d);
    if (!dateOf.has(role)) dateOf.set(role, d);
  }
  const missing = ROLES.filter((r) => !dateOf.has(r));
  if (missing.length > 0) throw new Error(`S12 calendar lacks roles: ${missing.join(",")}`);

  const events: LedgerEvent[] = [];
  const add = (id: string, signalDate: IsoDate, touched: [IsoDate, IsoDate], r: number, tag: string): void => {
    const signal: Signal = {
      signalId: id, playbookId: "p", playbookHash: "h", code: `c:${id}`, signalDate, decisionDate: signalDate, priority: 0,
      entry: ENTRY, exit: EXIT, state: { state: "EXPANSION", ruleVersion: "v" }, snapshotId: "x", env: "replay",
    };
    const outcome: Outcome = {
      signalId: id, rulerHash: "x", profile: "base", status: "FILLED", fillModel: null, entry: null, exit: null, blockedDays: 0,
      corporateActionFactor: 1, r, b: null, a: null, tags: [tag], touchedDates: touched,
    };
    events.push({ type: "SignalEmitted", payload: signal }, { type: "OutcomeSettled", payload: outcome });
  };
  const visibleR: Record<string, number> = { DEV: 0.01, FORWARD_PUBLIC: 0.02 };
  for (const role of ROLES) {
    const date = dateOf.get(role)!;
    const visible = role in visibleR;
    add(`s:${role}`, date, [date, date], visible ? visibleR[role]! : SENTINEL_R, visible ? "VISIBLE" : "SENTINEL");
  }
  // Before the history start, and a result that starts in DEV but is settled in VAL: both are hidden.
  const before: IsoDate = "2029-12-25";
  if (split.roleOf(before) !== "OUT_OF_RANGE") throw new Error("S12: expected an out-of-range date");
  add("s:OUT_OF_RANGE", before, [before, before], SENTINEL_R, "SENTINEL");
  const lastDev = history[39]!, firstVal = history[42]!;
  if (split.roleOf(lastDev) !== "DEV" || split.roleOf(firstVal) !== "VAL") throw new Error("S12: straddle dates are not DEV and VAL");
  add("s:STRADDLE", lastDev, [lastDev, firstVal], SENTINEL_R, "SENTINEL");
  const agg = visibleAggregate(ledgerOf(events), split);
  const cells = Object.values(agg.byPlaybookState);
  const signals = cells.reduce((s, x) => s + x.signals, 0);
  const sumR = cells.reduce((s, x) => s + x.sumR, 0);
  const tagKeys = cells.flatMap((x) => Object.keys(x.tags));
  const noMultiple = Math.abs(sumR) < SENTINEL_R; // any hidden result would add at least 777 to the sum
  const exact = Math.abs(sumR - 0.03) < 1e-12;
  const noSentinelTag = !tagKeys.includes("SENTINEL");
  return {
    id: "S12", pass: signals === 2 && exact && noMultiple && noSentinelTag && agg.days === 2,
    metrics: { signals, sumR, days: agg.days, sentinelTag: noSentinelTag ? "absent" : "present" },
    seed: SEEDS.S12!, reps: 1,
  };
}

// Component-level predictor of the pre-registered E3 drill (docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md
// §6). For each rep it draws the drill's own world (drillWorld) and thresholds (drillConfig), then replays the forward
// segment day by day for the three playbooks WITHOUT stepDay, the ledger, segments or verifyEvolution: it calls the same
// decision functions the engine calls (cellPosteriors for the activation and revival scans, g1Decide / runG1Ablate on the
// evidence synthReplayEvidence builds, g2Decide with the G1 prediction, observationDecide, nonInferiority, monitorCheck,
// nextAllocation) in the engine's order of steps (step-day.ts: 2 facts and arms, 3 monitors, 4 observation then G2,
// 5 G1 then the weekly activation and revival scans and the monthly subtraction scan, each with its G0, 6 the table
// effective the next trading day), and reads P1–P4, F1 and F2 exactly as preregOutcome reads them from the ledger.
// All data is synthetic.
import type { IsoDate } from "#data/types.ts";
import { VISIBLE_ROLES, buildSplit } from "#data/split.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationState, CellEvidence } from "#evaluation/allocation.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import { g1Decide, g2Decide, nonInferiority, observationDecide } from "#evaluation/decide.ts";
import type { G1Input, G2Config, Prediction } from "#evaluation/decide.ts";
import { monitorCheck } from "#evaluation/monitors.ts";
import type { MonitorConfig } from "#evaluation/monitors.ts";
import type { DailyScore } from "#evaluation/paired.ts";
import { screenAbsolute, screenRelative } from "#evaluation/screens.ts";
import type { SynthSignal } from "#evaluation/synth.ts";
import type { LedgerRecord, MarketState, Proposal } from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import { isWeeklyDay } from "#evolution/activation-scan.ts";
import { EMPTY_ALLOCATION } from "#evolution/allocation-layer.ts";
import type { G1Evidence } from "#evolution/replay-evidence.ts";
import { runG1Ablate } from "#evolution/replay-evidence.ts";
import { isMonthlyDay } from "#evolution/scans.ts";
import { quarterOf } from "#evolution/trials.ts";
import { DRILL_PLAYBOOKS, DRILL_START, drillConfig, drillWorld } from "./drill-e3.ts";
import type { E3World } from "./drill-e3.ts";
import { WINDOWS } from "./drill-e3-prereg.ts";
import { synthOutcome, synthReplayEvidence, synthSignal } from "./synth-facts.ts";

export interface E3Prediction {
  reps: number; P1: number; P2: number; P3: number | null; P4: number | null; F1: number; F2: number | null;
  denominators: { P3: number; P4: number; F2: number }; simplifications: string[];
}

/** One rep, in preregOutcome's terms (forward days; null when absent). */
export interface E3RepOutcome {
  P1: boolean; P2: boolean; P3: boolean | null; P4: boolean | null; F1: boolean; F2: boolean | null;
  detail: { goodOn: number | null; turnOn: number | null; turnOff: number | null; turnBack: number | null };
  /** Rarer engine paths this rep reached (monitor triggers, rejections, rollbacks, freezes), for validation reports. */
  paths: string[];
}

/**
 * Where the predictor deliberately departs from a literal replay of stepDay, each with why it cannot change an outcome in
 * this drill world.
 */
export const SIMPLIFICATIONS: readonly string[] = Object.freeze([
  "INCOMPLETE_RATE monitor not modelled: the drill world has missingShare 0, so no day score is ever INCOMPLETE and the GATES freeze can never be set.",
  "DIVERGENCE, PAPER_RISK_GATE and AGENT_VS_RULE monitors not modelled: r1 stats.divergence is null, SHADOW_EXECUTION has no risk gate and the drill has no agent layer, so all three are NOT_APPLICABLE every day.",
  "G0 is evaluated only for the checks that can bind a drill proposal (DUPLICATE, COOLDOWN, TRIAL_BUDGET, UNTESTABLE); CONTRACT, CHANNEL, OPERATOR, TOUCHES_L0, DATA_TIER, COMPLEXITY_BUDGET (3 playbooks < 8), PREREG_LOOSER and IN_FLIGHT (the scans skip busy scopes) cannot veto a scan-built activation or retirement here.",
  "G1 BASE_MOVED and G2 BASE_MOVED never fire: no drill proposal changes a playbook hash, and both compare scope definitions by hash.",
  "The G2 local concurrency cap (12) and the global-observation hold never bind: at most three local proposals exist and there are no global scopes.",
  "Revival scan: only the retired-scope branch is modelled; the replaced-hash branch needs a scope whose hash changed, which no drill operator does.",
  "stepDay steps 1b/1c (relabelling, evidence recompute after a global change, ruler revision), the LLM proposer (5b) and the agent phase (7) are not modelled: no drill proposal touches a global scope, the ruler never changes, and the drill passes no proposer or agent ports.",
  "Arms other than arm:incumbent, arm:adaptive and arm:static (cash, literal, reference, rule, challenger arms) are not scored: no monitor or gate reads them in this world (ADAPTIVE_VS_STATIC and INCUMBENT_VS_CASH read only the three; activation G2 is against 0).",
  "Versions are tracked as per-scope statuses with the engine's `previous` semantics (promoteScope / rollbackScope / monitorVersion), not as hashed VersionRegistered records.",
]);

type Name = keyof typeof DRILL_PLAYBOOKS;
type Status = "shadow" | "active" | "retired";
const NAMES: readonly Name[] = ["good", "null", "turn"]; // scope order (playbook:E01…, E02…, E03…)
const STATE: MarketState = "REPAIR";
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (const d = new Date(`${start}T00:00:00Z`); out.length < n; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

interface Row { day: number; id: string; r: number }
interface Pb {
  name: Name; id: string; hash: string;
  /** Day score and selected signals of each world day (playbookDayScore over the day's signals, k slots). */
  score: number[]; selected: SynthSignal[][];
  /** Forward FILLED rows (world day ≥ history + 1), by day then signal id; with their global seq. */
  fwd: (Row & { seq: number })[];
  /** Visible FILLED rows (DEV days and forward public days), by day then signal id. */
  visible: Row[];
  /** DEV replay prior (devReplayPriors): mean and count of DEV FILLED returns. */
  prior: { mean: number; n: number } | null;
  /** G1 activation evidence without its trial index, and the ablation's validation / sealed pairs. */
  g1: Omit<G1Input, "trialIndex">; ablate: Omit<G1Input, "trialIndex">;
  /** Visible decision days (counted for λ) and their selected count, prefix-summed by world day. */
  lambdaDays: number[]; lambdaSel: number[];
}

interface Version { eff: number; status: Record<Name, Status>; previous: Record<Name, Status | null> }
type Phase = "G1" | "G2" | "OBSERVATION" | "DONE";
interface Prop {
  name: Name; operator: "playbook_activate" | "ablate"; target: Status; submitted: number; phase: Phase;
  prediction: Prediction | null; promotedOn: number | null; g2At: number;
}
interface Rejection { name: Name; operator: Prop["operator"]; target: Status; day: number }
interface Table { eff: number; adaptive: AllocationState; static: AllocationState; applied: AllocationState; active: Record<Name, boolean> }

const asDaily = (dates: readonly IsoDate[], d: number, score: number): DailyScore => ({ date: dates[d]!, score, complete: true });

function prepare(w: E3World, seed: number) {
  const { world, cfg } = drillWorld(seed, w);
  const config = drillConfig({ world: w });
  const k = cfg.k;
  if (k !== config.ruler.slotsPerPlaybook) throw new Error(`predictE3: world k ${k} differs from the ruler's ${config.ruler.slotsPerPlaybook}`);
  const calendar = weekdays(DRILL_START, w.days + 20);
  if (world.dates.some((d, i) => d !== calendar[i])) throw new Error("predictE3: calendar mismatch");
  const genesisDay = calendar[w.history - 1]!;
  const split = buildSplit(calendar, {
    ...config.ruler.split, historyStart: calendar[0]!, historyEnd: genesisDay, devFraction: w.valFirst / w.history,
    valFraction: (w.sealedFirst - w.valFirst) / w.history, embargoTradingDays: 0,
  });
  const visibleDay = calendar.map((d) => VISIBLE_ROLES.has(split.roleOf(d)));
  const evidence = synthReplayEvidence(world, cfg, [w.valFirst, w.sealedFirst - 1], [w.sealedFirst, w.history - 1], config.ruler.stats.screens);
  const started = [{ type: "SegmentStarted", payload: { date: genesisDay } }] as unknown as LedgerRecord[];

  const bySig = new Map<string, SynthSignal[]>();
  for (const s of world.signals) {
    const key = `${s.playbookId}|${s.day}`;
    const l = bySig.get(key);
    if (l === undefined) bySig.set(key, [s]); else l.push(s);
  }
  const fwdRows: Row[][] = [];
  const pbs: Pb[] = NAMES.map((name): Pb => {
    const id = DRILL_PLAYBOOKS[name], hash = `predict:${id}`;
    const score: number[] = [], selected: SynthSignal[][] = [];
    for (let d = 0; d < w.days; d++) {
      const list = bySig.get(`${id}|${d}`) ?? [];
      if (d === 0) { score.push(0); selected.push([]); continue; }
      const sigs = list.map((s) => synthSignal(world, s, hash, "shadow"));
      const outcomes = new Map(list.map((s) => [s.signalId, synthOutcome(s, { rulerHash: "predict", profile: "base" })]));
      const res = playbookDayScore(sigs, outcomes, k);
      if (res.status !== "SCORED" || res.score === null) throw new Error(`predictE3: day ${d} of ${id} is ${res.status}`);
      score.push(res.score);
      const byId = new Map(list.map((s) => [s.signalId, s]));
      selected.push(res.selected.map((x) => byId.get(x)!));
    }
    const rows = (from: number, to: number, keep: (d: number) => boolean): Row[] => {
      const out: Row[] = [];
      for (let d = from; d <= to; d++) {
        if (!keep(d)) continue;
        for (const s of [...(bySig.get(`${id}|${d}`) ?? [])].sort((a, b) => cmp(a.signalId, b.signalId))) {
          if (s.status === "FILLED" && s.r !== null) out.push({ day: d, id: s.signalId, r: s.r });
        }
      }
      return out;
    };
    const dev = rows(1, w.valFirst - 1, () => true);
    const visible = [...dev, ...rows(w.history + 1, w.days - 1, (d) => visibleDay[d - 1]! && visibleDay[d]!)];
    const prior = dev.length === 0 ? null : { mean: dev.reduce((a, x) => a + x.r, 0) / dev.length, n: dev.length };

    const p = { proposalId: `predict-${id}`, scope: `playbook:${id}`, newDef: { kind: "playbook", playbookId: id, playbookHash: hash, status: "active" } } as unknown as Proposal;
    const def = { playbookId: id, playbookHash: hash } as unknown as CompiledPlaybook;
    const { trialIndex: _t, ...g1 } = evidence.activationEvidence(p, def, started, 1).input;

    // The ablation's G1 pairs (synth localEvidence of a retirement): 0 against the playbook's day scores.
    const pair = ([a, b]: [number, number]) => {
      const inc: DailyScore[] = [];
      for (let d = a; d <= b; d++) inc.push(asDaily(world.dates, d, score[d]!));
      return { challenger: inc.map((x) => ({ date: x.date, score: 0, complete: true })), incumbent: inc };
    };
    const val = pair([w.valFirst, w.sealedFirst - 1]), sealed = pair([w.sealedFirst, w.history - 1]);
    const ablate: Omit<G1Input, "trialIndex"> = {
      val, valConservative: val, sealed: [sealed], neighborMeans: [], byState: [{ state: STATE, ...val }], screens: { pass: true },
      valCounts: { days: val.challenger.length, signals: 0, filled: 0, unfillable: 0 },
    };

    // λ (testability): visible decision days of the hash (DEV days 1 … valFirst − 1, forward days ≥ history + 1) whose
    // decision day and signal day are both visible; prefix sums by world day.
    const lambdaDays: number[] = [], lambdaSel: number[] = [];
    let nd = 0, ns = 0;
    for (let d = 0; d < w.days; d++) {
      const scored = (d >= 1 && d < w.valFirst) || d >= w.history + 1;
      if (scored && visibleDay[d]! && visibleDay[d - 1]!) { nd++; ns += selected[d]!.length; }
      lambdaDays.push(nd); lambdaSel.push(ns);
    }
    fwdRows.push(rows(w.history + 1, w.days - 1, () => true));
    return { name, id, hash, score, selected, fwd: [], visible, prior, g1, ablate, lambdaDays, lambdaSel };
  });
  // Global seq: rank of each forward FILLED row by signal date then signal id across playbooks (allocationEvidence).
  const all = pbs.flatMap((p, i) => fwdRows[i]!.map((r) => ({ p, r })));
  all.sort((a, b) => a.r.day - b.r.day || cmp(a.r.id, b.r.id));
  all.forEach(({ p, r }, seq) => p.fwd.push({ ...r, seq }));
  return { world, cfg, config, calendar, pbs };
}

/**
 * A trace event of predictRep, for validation against a drill ledger: a gate verdict (forward day, scope id, gate, outcome,
 * trial index) or a frozen table (forward effective day, mode, applied table, adaptive and static shares).
 */
export type E3TraceEvent =
  | { kind: "gate"; day: number; playbookId: string; gate: "G0" | "G1" | "G2" | "OBSERVATION"; outcome: string; trialIndex: number | null; operator: string }
  | { kind: "table"; day: number; mode: "ADAPTIVE" | "STATIC"; applied: AllocationState; adaptive: AllocationState; static: AllocationState };

/** One rep: the drill's world for `seed`, simulated component by component. `trace` receives gate verdicts and tables. */
export function predictRep(w: E3World, seed: number, trace?: (e: E3TraceEvent) => void): E3RepOutcome {
  const { config, calendar, pbs } = prepare(w, seed);
  const stats = config.ruler.stats, alloc = config.allocation, scans = config.addendum.scans;
  const g2cfg: G2Config = stats.g2WithReplay;
  const dupWindow = config.addendum4.duplicateWindowDays, cooldown = stats.trials.cooldownDays;
  const pb = (n: Name): Pb => pbs[NAMES.indexOf(n)]!;
  const paths = new Set<string>();
  const gate = (p: Prop, t: number, g: "G0" | "G1" | "G2" | "OBSERVATION", outcome: string, trialIndex: number | null = null): void =>
    trace?.({ kind: "gate", day: t - w.history, playbookId: pb(p.name).id, gate: g, outcome, trialIndex, operator: p.operator });

  const versions: Version[] = [{ eff: w.history - 1, status: { good: "shadow", null: "shadow", turn: "shadow" }, previous: { good: null, null: null, turn: null } }];
  const cur = (): Version => versions[versions.length - 1]!;
  const register = (eff: number, changes: Partial<Record<Name, Status>>): void => {
    const c = cur(), status = { ...c.status }, previous = { ...c.previous };
    for (const n of NAMES) if (changes[n] !== undefined) { previous[n] = c.status[n]; status[n] = changes[n]!; }
    versions.push({ eff, status, previous });
  };
  const promotions: { name: Name; eff: number }[] = [];
  const rollbacks: number[] = []; // effective-day indices of Rollback records (cause OBSERVATION)
  const props: Prop[] = [];
  let g2Counter = 0;
  const rejections: Rejection[] = [];
  const g1Trials: { name: Name; day: number }[] = [];
  const tables: Table[] = [];
  let slowLoop = false, mode: "ADAPTIVE" | "STATIC" = "ADAPTIVE";
  const incWindow: number[] = [], avsWindow: number[] = [];
  const staticSince: { s: number; a: number; d: number }[] = [];
  let rollbacksSeen = 0;
  const mon: MonitorConfig = stats.monitor;

  const busy = (n: Name): boolean => props.some((p) => p.name === n && p.phase !== "DONE");
  const dateIdx = (d: number): IsoDate => calendar[d]!;

  /** Visible FILLED rows of `n` known at the end of runner day t (decided ≤ t). */
  const visibleUpTo = (n: Name, t: number): Row[] => {
    const v = pb(n).visible;
    let hi = v.length;
    while (hi > 0 && v[hi - 1]!.day > t) hi--;
    return v.slice(0, hi);
  };
  const pPositive = (n: Name, returns: readonly number[]): number =>
    cellPosteriors([{ playbookId: pb(n).id, family: pb(n).id, state: "UNKNOWN", returns }], alloc).get(`${pb(n).id}|UNKNOWN`)!.pPositive;

  /** G0 of a scan-built proposal on day t; `newest` is the newest cited signal's world day (null: cites none / DEV only). */
  const g0 = (p: Prop, t: number, newest: number | null): void => {
    const recent = (match: (r: Rejection) => boolean, window: number): boolean => {
      let failed: number | null = null;
      for (const r of rejections) if (match(r) && (failed === null || r.day > failed)) failed = r.day;
      if (failed === null || t - failed >= window) return false;
      return !(newest !== null && newest >= w.history + 1 && newest - 1 > failed);
    };
    const veto = recent((r) => r.name === p.name && r.target === p.target, dupWindow)
      || recent((r) => r.name === p.name && r.operator === p.operator, cooldown);
    if (veto) { gate(p, t, "G0", "VETO"); p.phase = "DONE"; return; }
    const q = quarterOf(dateIdx(t));
    if (g1Trials.filter((x) => x.name === p.name && quarterOf(dateIdx(x.day)) === q).length >= stats.trials.quarterlyBudget) {
      gate(p, t, "G0", "BACKLOG"); paths.add("TRIAL_BUDGET"); p.phase = "DONE"; return;
    }
    const b = pb(p.name), lambda = b.lambdaDays[t]! > 0 ? b.lambdaSel[t]! / b.lambdaDays[t]! : 0;
    const expected = lambda > 0 ? Math.max(g2cfg.minDays, Math.ceil(g2cfg.minDiffSignals / lambda)) : null;
    if (expected === null || expected > g2cfg.maxDays) { gate(p, t, "G0", "BACKLOG"); paths.add("UNTESTABLE"); p.phase = "DONE"; return; }
    gate(p, t, "G0", "PASS");
    p.phase = "G1";
  };
  const submit = (n: Name, operator: Prop["operator"], target: Status, t: number, newest: number | null): void => {
    const p: Prop = { name: n, operator, target, submitted: t, phase: "G1", prediction: null, promotedOn: null, g2At: -1 };
    props.push(p);
    g0(p, t, newest);
  };

  /** Forward day scores of `n` with decision day in (after, t]. */
  const forward = (n: Name, after: number, t: number): { days: number[]; scores: DailyScore[] } => {
    const days: number[] = [];
    for (let d = Math.max(after + 1, w.history + 1); d <= t; d++) days.push(d);
    return { days, scores: days.map((d) => asDaily(calendar, d, pb(n).score[d]!)) };
  };

  for (let t = w.history; t < w.days; t++) {
    const date = dateIdx(t), next = dateIdx(t + 1);
    // 2. Arm scores of decision day t from the table effective t (frozen yesterday).
    const last = tables[tables.length - 1];
    if (last !== undefined && t >= w.history + 1) {
      if (last.eff !== t) throw new Error("predictE3: table gap");
      const arm = (table: AllocationState): number => {
        let s = 0;
        for (const n of NAMES) {
          const share = table.shares[pb(n).id]?.[STATE] ?? 0;
          if (share > 0) s += share * pb(n).score[t]!;
        }
        return s;
      };
      const inc = arm(last.applied), ad = arm(last.adaptive), st = arm(last.static);
      // 3. Monitors: ADAPTIVE_VS_STATIC, then INCUMBENT_VS_CASH, then ROLLBACK_COUNT.
      avsWindow.push(ad - st);
      const avsTrig = monitorCheck(avsWindow, mon).triggered;
      if (avsTrig) avsWindow.length = 0;
      if (mode === "STATIC") {
        staticSince.push({ s: st, a: ad, d: t });
        const daily = (x: number, d: number): DailyScore => asDaily(calendar, d, x);
        const ni = nonInferiority(staticSince.map((x) => daily(x.s, x.d)), staticSince.map((x) => daily(x.a, x.d)), stats.nonInferiority);
        if (ni.verdict === "NONINFERIOR") { mode = "ADAPTIVE"; paths.add("ADAPTIVE_RECOVERED"); }
      } else if (avsTrig) {
        mode = "STATIC"; staticSince.length = 0; paths.add("ADAPTIVE_VS_STATIC");
      }
      incWindow.push(inc);
      if (monitorCheck(incWindow, mon).triggered) {
        incWindow.length = 0;
        paths.add("INCUMBENT_VS_CASH");
        const changes: Partial<Record<Name, Status>> = {};
        for (const n of NAMES) if (cur().status[n] === "active") changes[n] = "shadow";
        if (Object.keys(changes).length > 0) register(t + 1, changes);
      }
    }
    if (rollbacks.length > rollbacksSeen) {
      const newest = Math.max(...rollbacks.slice(rollbacksSeen));
      rollbacksSeen = rollbacks.length;
      const inWindow = new Set(rollbacks.filter((d) => d <= newest && newest - d < stats.rollbackAlarm.windowDays));
      if (inWindow.size >= stats.rollbackAlarm.count && !slowLoop) { slowLoop = true; paths.add("SLOW_LOOP_FROZEN"); }
    }

    // 4. advanceGates: observation verdicts, then G2 in order of entering G2.
    for (const p of props) {
      if (p.phase !== "OBSERVATION") continue;
      const f = forward(p.name, p.promotedOn!, t);
      const zeros = f.scores.map((x) => ({ date: x.date, score: 0, complete: true }));
      // Activation: the playbook against 0; retirement (local): 0 against the playbook.
      const d = p.operator === "ablate" ? observationDecide(zeros, f.scores, stats.observation) : observationDecide(f.scores, zeros, stats.observation);
      if (d.verdict === "CONTINUE" || d.verdict === "PAUSED") continue;
      gate(p, t, "OBSERVATION", d.verdict);
      p.phase = "DONE";
      if (d.verdict !== "ROLLBACK") continue;
      paths.add(`OBS_ROLLBACK:${p.name}`);
      const inForce = cur().status[p.name];
      if (inForce !== p.target) continue; // a monitor moved the status since: nothing to undo (to equals the status in force)
      const back = cur().previous[p.name];
      if (back === null) throw new Error("predictE3: rollback without a previous definition");
      register(t + 1, { [p.name]: back });
      rollbacks.push(t + 1);
    }
    for (const p of props.filter((x) => x.phase === "G2").sort((a, b) => a.g2At - b.g2At)) {
      const b = pb(p.name), f = forward(p.name, p.submitted, t);
      const selected = f.days.flatMap((d) => b.selected[d]!);
      const filled = selected.filter((s) => s.status === "FILLED").length, unfillable = selected.filter((s) => s.status === "UNFILLABLE").length;
      let verdict: string, reason: string;
      if (p.operator === "playbook_activate") {
        const screens = screenAbsolute({ violations: 0, scores: f.scores.map((x) => x.score!), exposure: { filled, unfillable, exitBlocked: 0 } }, stats.screens);
        const d = g2Decide({
          challenger: f.scores, incumbent: f.scores.map((x) => ({ date: x.date, score: 0, complete: true })), diffSignals: selected.length, screens,
          observed: { signalsPerDay: f.days.length > 0 ? selected.length / f.days.length : 0, fillRate: filled + unfillable > 0 ? filled / (filled + unfillable) : 0 },
          prediction: p.prediction!,
        }, g2cfg);
        verdict = d.verdict; reason = d.reason;
      } else {
        // g2Verdict of an ablate (retirement): 0 against the playbook, then non-inferiority on a look past the minimum.
        const zeros = f.scores.map((x) => ({ date: x.date, score: 0, complete: true }));
        const screens = screenRelative({
          violations: 0, challenger: zeros.map(() => 0), incumbent: f.scores.map((x) => x.score!),
          challengerExposure: { filled: 0, unfillable: 0, exitBlocked: 0 }, incumbentExposure: { filled, unfillable, exitBlocked: 0 },
        }, stats.screens);
        const d = g2Decide({ challenger: zeros, incumbent: f.scores, diffSignals: selected.length, screens, observed: { signalsPerDay: 0, fillRate: 0 }, prediction: p.prediction! }, g2cfg);
        verdict = d.verdict; reason = d.reason;
        if (!["NOT_A_LOOK_DAY", "EXCLUDED_RATIO", "BEYOND_HORIZON", "HARM", "MIN_DURATION"].includes(d.reason)) {
          const ni = nonInferiority(f.scores, zeros, stats.nonInferiority);
          if (ni.verdict === "NONINFERIOR" && screens.pass) { verdict = "PROMOTE"; reason = "NONINFERIOR"; }
          else { verdict = d.n >= g2cfg.maxDays ? "INSUFFICIENT" : "CONTINUE"; reason = verdict === "INSUFFICIENT" ? "MAX_DAYS" : `NI_${ni.verdict}`; }
        }
      }
      void reason;
      if (verdict === "CONTINUE" || verdict === "PAUSED") continue;
      gate(p, t, "G2", verdict === "PROMOTE" && slowLoop ? "DEFERRED" : verdict);
      if (verdict === "REJECT") { p.phase = "DONE"; rejections.push({ name: p.name, operator: p.operator, target: p.target, day: t }); paths.add(`G2_REJECT:${p.name}`); continue; }
      if (verdict === "INSUFFICIENT") { p.phase = "DONE"; paths.add(`G2_INSUFFICIENT:${p.name}`); continue; }
      if (slowLoop) { paths.add("DEFERRED"); continue; } // canPromote: SLOW_LOOP_FROZEN → DEFERRED, stays in G2
      p.phase = "OBSERVATION"; p.promotedOn = t;
      register(t + 1, { [p.name]: p.target });
      if (p.operator === "playbook_activate") promotions.push({ name: p.name, eff: t + 1 });
      else paths.add(`RETIRED:${p.name}`);
    }

    // 5. G1 (submission order), then the weekly activation and revival scans and the monthly subtraction scan, each with G0.
    if (!slowLoop) {
      for (const p of props.filter((x) => x.phase === "G1" && x.submitted < t)) {
        const trialIndex = g1Trials.filter((x) => x.name === p.name).length + 1;
        g1Trials.push({ name: p.name, day: t });
        let pass: boolean, prediction: Prediction | null;
        if (p.operator === "playbook_activate") {
          const d = g1Decide({ ...pb(p.name).g1, trialIndex }, stats.g1);
          pass = d.verdict === "PASS"; prediction = d.prediction;
        } else {
          const ev = { input: { ...pb(p.name).ablate, trialIndex } } as unknown as G1Evidence;
          const v = runG1Ablate({ proposalId: "predict" } as unknown as Proposal, ev, stats, dateIdx(t));
          pass = v.outcome === "PASS"; prediction = v.prediction;
          if (pass) paths.add(`ABLATE_G1_PASS:${p.name}`);
        }
        gate(p, t, "G1", pass ? "PASS" : "VETO", trialIndex);
        if (pass) { p.phase = "G2"; p.prediction = prediction; p.g2At = g2Counter++; }
        else { p.phase = "DONE"; rejections.push({ name: p.name, operator: p.operator, target: p.target, day: t }); }
      }
      if (isWeeklyDay(date, next)) {
        for (const n of NAMES) {
          if (cur().status[n] !== "shadow" || busy(n)) continue;
          const used = visibleUpTo(n, t);
          if (used.length < scans.activation.minFilled) continue;
          if (!(pPositive(n, used.map((x) => x.r)) >= scans.activation.pMin)) continue;
          submit(n, "playbook_activate", "active", t, used[used.length - 1]!.day);
        }
        for (const n of NAMES) {
          if (cur().status[n] !== "retired" || busy(n)) continue;
          // retiredSince: the first version of the current retired stretch.
          let k = versions.length - 1;
          while (k > 0 && versions[k - 1]!.status[n] === "retired") k--;
          const since = versions[k]!.eff;
          const out = visibleUpTo(n, t).filter((x) => x.day - 1 >= since);
          if (out.length < scans.revival.lastN) continue;
          const used = out.slice(-scans.revival.lastN);
          if (!(pPositive(n, used.map((x) => x.r)) >= scans.revival.pMin)) continue;
          paths.add(`REVIVAL:${n}`);
          submit(n, "playbook_activate", "active", t, used[used.length - 1]!.day);
        }
      }
      if (isMonthlyDay(date, next)) {
        for (const n of NAMES) if (cur().status[n] === "active" && !busy(n)) submit(n, "ablate", "retired", t, null);
      }
    }

    // 6. The table effective t + 1 for the version as of the end of the day.
    const v = cur();
    const active = Object.fromEntries(NAMES.map((n) => [n, v.status[n] === "active"])) as Record<Name, boolean>;
    const evidence: CellEvidence[] = [];
    const allowed: Record<string, MarketState[]> = {};
    for (const n of NAMES) {
      if (!active[n]) continue;
      const b = pb(n);
      allowed[b.id] = [STATE];
      let hi = b.fwd.length;
      while (hi > 0 && b.fwd[hi - 1]!.day > t) hi--;
      const rows = b.fwd.slice(0, hi);
      const e: CellEvidence = { playbookId: b.id, family: b.id, state: STATE, returns: rows.map((x) => x.r), seqs: rows.map((x) => x.seq) };
      evidence.push(b.prior === null ? e : { ...e, replayPrior: { mean: b.prior.mean, n: b.prior.n } });
    }
    evidence.sort((a, b) => cmp(`${a.playbookId}|${a.state}`, `${b.playbookId}|${b.state}`));
    const adaptive = nextAllocation(last?.adaptive ?? EMPTY_ALLOCATION, cellPosteriors(evidence, alloc), allowed, alloc);
    // staticShares: each active playbook keeps its adaptive row of the table effective on the day its active stretch began
    // (this table included).
    const stat: AllocationState = { on: {}, shares: {} };
    for (const n of NAMES) {
      if (!active[n]) continue;
      let i = versions.length - 1;
      while (i > 0 && versions[i - 1]!.status[n] === "active") i--;
      const E = versions[i]!.eff;
      const src = E === t + 1 ? adaptive : tables.findLast((x) => x.eff === E)?.adaptive;
      if (src === undefined) continue;
      const pid = pb(n).id;
      if (src.on[pid] !== undefined) stat.on[pid] = { ...src.on[pid] };
      if (src.shares[pid] !== undefined) stat.shares[pid] = { ...src.shares[pid] };
    }
    tables.push({ eff: t + 1, adaptive, static: stat, applied: mode === "STATIC" ? stat : adaptive, active });
    trace?.({ kind: "table", day: t + 1 - w.history, mode, applied: tables[tables.length - 1]!.applied, adaptive, static: stat });
  }

  // Read the events as preregOutcome does.
  const fwdDay = (d: number): number => d - w.history;
  const promotedOn = (n: Name): number | null => {
    const p = promotions.find((x) => x.name === n);
    return p === undefined ? null : fwdDay(p.eff);
  };
  const id = (n: Name): string => pb(n).id;
  const transitions = (n: Name): { offs: number[]; ons: number[] } => {
    const offs: number[] = [], ons: number[] = [];
    let was = false;
    for (const tb of tables) {
      const on = tb.active[n] && tb.applied.on[id(n)]?.[STATE] === true;
      if (was && !on) offs.push(tb.eff);
      if (!was && on) ons.push(tb.eff);
      was = on;
    }
    return { offs, ons };
  };
  const offEvents = (n: Name): number[] => {
    const deact = versions.slice(1).filter((v, i) => versions[i]!.status[n] === "active" && v.status[n] !== "active").map((v) => v.eff);
    return [...transitions(n).offs, ...deact].sort((a, b) => a - b);
  };
  const goodOn = promotedOn("good"), turnOn = promotedOn("turn");
  const P1 = goodOn !== null && goodOn <= WINDOWS.goodActivatedBy;
  const P2 = turnOn !== null && turnOn + w.history < w.reversalDay;
  let P3: boolean | null = null, P4: boolean | null = null, turnOff: number | null = null, turnBack: number | null = null;
  if (P2) {
    const off = offEvents("turn").find((d) => d >= w.reversalDay && d <= w.reversalDay + WINDOWS.offWithin);
    P3 = off !== undefined;
    if (off !== undefined) {
      turnOff = fwdDay(off);
      const back = transitions("turn").ons.find((d) => d > off && d >= w.recoveryDay && d <= w.recoveryDay + WINDOWS.revivedWithin);
      P4 = back !== undefined;
      if (back !== undefined) turnBack = fwdDay(back);
    }
  }
  const F1 = promotedOn("null") !== null;
  const F2 = goodOn === null ? null : offEvents("good").length > 0;
  return { P1, P2, P3, P4, F1, F2, detail: { goodOn, turnOn, turnOff, turnBack }, paths: [...paths].sort() };
}

/** Proportions over `reps` reps with seeds seedBase + i (P3, P4 and F2 conditional as in §5; null when the denominator is 0). */
export function predictE3(w: E3World, reps: number, seedBase: number): E3Prediction {
  if (!Number.isInteger(reps) || reps < 1) throw new RangeError(`predictE3: reps must be a positive integer, got ${reps}`);
  let p1 = 0, p2 = 0, p3 = 0, p3d = 0, p4 = 0, p4d = 0, f1 = 0, f2 = 0, f2d = 0;
  for (let i = 0; i < reps; i++) {
    const o = predictRep(w, seedBase + i);
    if (o.P1) p1++;
    if (o.P2) p2++;
    if (o.P3 !== null) { p3d++; if (o.P3) p3++; }
    if (o.P4 !== null) { p4d++; if (o.P4) p4++; }
    if (o.F1) f1++;
    if (o.F2 !== null) { f2d++; if (o.F2) f2++; }
  }
  const frac = (k: number, d: number): number | null => (d === 0 ? null : k / d);
  return {
    reps, P1: p1 / reps, P2: p2 / reps, P3: frac(p3, p3d), P4: frac(p4, p4d), F1: f1 / reps, F2: frac(f2, f2d),
    denominators: { P3: p3d, P4: p4d, F2: f2d }, simplifications: [...SIMPLIFICATIONS],
  };
}

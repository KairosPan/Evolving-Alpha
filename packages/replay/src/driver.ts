import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { asOf, FutureDataAccessError } from "#data/as-of-view.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { isEntryEligible } from "#data/rules.ts";
import { buildSplit, VISIBLE_ROLES } from "#data/split.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { rulerHash } from "#evaluation/ruler.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import { armDayScore, playbookDayScore } from "#evaluation/day-score.ts";
import { LedgerWriter } from "#ledger/ledger.ts";
import type { ArmRegistered, Env, LedgerEvent, LedgerRecord, MarketState, MarketStateLabeled, Outcome, PlaybookRegistered, Signal, SignalRejected, SlippageProfile } from "#ledger/types.ts";
import type { StateLabeler } from "#features/state-labeler.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import { REFERENCE_ARM_ID, REFERENCE_PLAYBOOK_ID, referenceArmRegistration } from "#replay/arms.ts";
import { verifyFold, verifyReferenceArm } from "#replay/fold.ts";
import type { Baseline } from "#replay/reference-pool.ts";
import { baselineReturn, strongPortfolio } from "#replay/reference-pool.ts";
import { exitPolicyProblem, settleSignal } from "#replay/settle.ts";
import type { SettleContext } from "#replay/settle.ts";
import type { ArmSpec, SignalDraft, SignalSource } from "#replay/signal-source.ts";

export interface ReplayOptions {
  store: DailyStore;
  ruler: Ruler;
  sources: readonly SignalSource[];
  arms?: readonly ArmSpec[];
  start: IsoDate;
  end: IsoDate;
  profile: SlippageProfile;
  ledgerPath: string;
  allowHiddenRoles?: boolean;
  env?: Env; // default "replay"
  stateLabeler?: StateLabeler; // without one every label is { "UNKNOWN", "none" }, as in E0
  registrations?: readonly PlaybookRegistered[];
  armRegistrations?: readonly ArmRegistered[]; // one per entry of `arms`, matched by armId
  referenceArm?: boolean;
  lock?: PlaybookLock | null;
  /**
   * A proposal's hidden-role grant (E4: the HiddenReplayGranted the caller wrote). Only read with allowHiddenRoles: then
   * every source must be in the lock, or every source must be in `playbookHashes`; there is no mixing.
   */
  hiddenRoleGrant?: { grantId: string; playbookHashes: readonly string[] };
}

export interface ReplaySummary {
  runId: string;
  ledgerPath: string;
  headHash: string;
  signals: number;
  rejected: number;
  settled: number;
  pending: number;
  dayScores: number; // PlaybookDayScored records written
}

export class ReplayAbortedError extends Error {}
export class HiddenRoleRangeError extends Error {}
export class UnfrozenPlaybooksError extends Error {}

const TERMINAL: ReadonlySet<Outcome["status"]> = new Set(["FILLED", "UNFILLABLE", "MISSING"]);
const byCode = (a: SignalDraft, b: SignalDraft): number => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);

export interface DayEmission {
  signals: Signal[];
  rejected: SignalRejected[];
  events: LedgerEvent[]; // SignalEmitted / SignalRejected in the order the driver writes them
}

/** One signal day: every source proposes, each draft is checked and becomes a Signal or a SignalRejected (E0 driver step 4). */
export function emitDay(i: {
  store: DailyStore; ruler: Ruler; sources: readonly SignalSource[]; date: IsoDate;
  tag: { state: MarketState; ruleVersion: string }; env: Env;
}): DayEmission {
  const { store, ruler, sources, date: t, tag, env } = i;
  const out: DayEmission = { signals: [], rejected: [], events: [] };
  const seen = new Set<string>(); // signalId carries the signal date, so duplicates can only occur within a day
  for (const source of sources) {
    const view = asOf(store, t);
    let drafts: SignalDraft[];
    try {
      drafts = source.emit(view);
    } catch (e) {
      if (e instanceof FutureDataAccessError) {
        throw new ReplayAbortedError(`source ${source.playbookId} read the future on ${t}: ${e.message}`);
      }
      throw e;
    }
    const decisionDate = store.nextTradingDay(t);
    for (const d of [...drafts].sort(byCode)) {
      const base = { playbookId: source.playbookId, playbookHash: source.playbookHash, code: d.code, signalDate: t };
      const eligibility = isEntryEligible({
        security: view.security(d.code),
        bar: view.bar(d.code),
        tradingDaysSinceListing: view.tradingDaysSinceListing(d.code),
        date: t,
      });
      const signalId = sha256Hex(`${source.playbookHash}|${d.code}|${t}`).slice(0, 24);
      const reason = !eligibility.ok ? eligibility.reason
        : exitPolicyProblem(d.exit, ruler) !== null ? "INVALID_EXIT"
        : !Number.isFinite(d.priority) ? "INVALID_PRIORITY"
        : seen.has(signalId) ? "DUPLICATE_SIGNAL"
        : null;
      if (reason !== null) {
        const r: SignalRejected = { ...base, reason };
        out.rejected.push(r);
        out.events.push({ type: "SignalRejected", payload: r });
        continue;
      }
      const signal: Signal = {
        signalId,
        ...base,
        decisionDate,
        priority: d.priority,
        entry: d.entry,
        exit: d.exit,
        state: tag,
        snapshotId: view.snapshotId,
        env,
      };
      seen.add(signalId);
      out.signals.push(signal);
      out.events.push({ type: "SignalEmitted", payload: signal });
    }
  }
  return out;
}

/**
 * Settles signals with E0's `settleSignal` and attaches the baseline `b` and `a = r - b` (E0 driver step 5).
 * Only terminal outcomes are returned. With `requireBaseline` a terminal outcome whose baseline is still PENDING
 * is held back too, because a ledger outcome is final and E0 settles it with the baseline that exists at the end.
 */
export function settlePending(
  signals: readonly Signal[],
  ctx: SettleContext,
  opts: { requireBaseline?: boolean; baselines?: Map<string, Baseline> } = {},
): { outcomes: Outcome[]; pending: number } {
  const baselines = opts.baselines ?? new Map<string, Baseline>();
  const outcomes: Outcome[] = [];
  let pending = 0;
  for (const signal of signals) {
    const o = settleSignal(signal, ctx);
    if (!TERMINAL.has(o.status)) {
      pending++;
      continue;
    }
    const key = `${signal.signalDate}|${signal.exit.maxHoldDays}`;
    let base = baselines.get(key);
    if (base === undefined) {
      base = baselineReturn(strongPortfolio(asOf(ctx.store, signal.signalDate)), signal.signalDate, signal.exit.maxHoldDays, ctx);
      baselines.set(key, base);
    }
    if (opts.requireBaseline === true && base.status === "PENDING") {
      pending++;
      continue;
    }
    const b = base.status === "SCORED" ? base.b : null;
    outcomes.push({ ...o, b, a: o.r !== null && b !== null ? o.r - b : null });
  }
  return { outcomes, pending };
}

export interface PlaybookDayKey { playbookId: string; playbookHash: string; decisionDate: IsoDate }

/** Day result for each requested (playbook, decision day) pair, in the order given (E0 driver step 6). Signals match by id, hash and decisionDate. */
export function scoreDecisionDays(
  pairs: readonly PlaybookDayKey[],
  signals: readonly Signal[],
  outcomes: ReadonlyMap<string, Outcome>,
  slots: number,
): (PlaybookDayKey & { day: PlaybookDayResult })[] {
  const grouped = new Map<string, Signal[]>();
  for (const s of signals) {
    if (s.decisionDate === null) continue;
    const key = `${s.playbookId}|${s.playbookHash}|${s.decisionDate}`;
    const list = grouped.get(key);
    if (list === undefined) grouped.set(key, [s]); else list.push(s);
  }
  return pairs.map((p) => ({ ...p, day: playbookDayScore(grouped.get(`${p.playbookId}|${p.playbookHash}|${p.decisionDate}`) ?? [], outcomes, slots) }));
}

/**
 * Hidden roles may only be replayed for sources whose (id, hash) the freeze lock lists, or whose hashes all appear in the
 * proposal's hidden-role grant; there is no exemption (design 11.5).
 */
function checkFrozen(opts: ReplayOptions): void {
  const locked = new Set((opts.lock?.playbooks ?? []).map((p) => `${p.playbookId}|${p.playbookHash}`));
  const real = opts.sources;
  if (real.length === 0) return;
  const grant = opts.hiddenRoleGrant;
  if (grant !== undefined) {
    const granted = new Set(grant.playbookHashes);
    if (real.every((s) => granted.has(s.playbookHash))) return;
    if (opts.lock == null) {
      const missing = real.filter((s) => !granted.has(s.playbookHash));
      throw new UnfrozenPlaybooksError(`grant ${grant.grantId} does not cover: ${missing.map((s) => s.playbookId).join(", ")}`);
    }
  }
  if (opts.lock == null) {
    throw new UnfrozenPlaybooksError(`hidden roles need a playbook lock; no lock given for: ${real.map((s) => s.playbookId).join(", ")}`);
  }
  const unfrozen = real.filter((s) => !locked.has(`${s.playbookId}|${s.playbookHash}`));
  if (unfrozen.length > 0) {
    const by = grant === undefined ? "the lock" : `the lock or grant ${grant.grantId}`;
    throw new UnfrozenPlaybooksError(`playbooks not frozen by ${by}: ${unfrozen.map((s) => s.playbookId).join(", ")}`);
  }
}

function checkRoles(opts: ReplayOptions, signalDays: readonly IsoDate[]): void {
  if (opts.allowHiddenRoles === true) {
    checkFrozen(opts);
    return;
  }
  const days = opts.store.tradingDays();
  const index = new Map(days.map((d, i) => [d, i]));
  const split = buildSplit(days, opts.ruler.split);
  for (const t of signalDays) {
    const i = index.get(t) as number;
    // Days past the calendar end are simply not checked.
    for (const d of days.slice(i, i + 1 + opts.ruler.maxHoldDays)) {
      const role = split.roleOf(d);
      if (!VISIBLE_ROLES.has(role)) {
        throw new HiddenRoleRangeError(`signal day ${t} reaches ${d}, which is ${role}; pass allowHiddenRoles to replay it anyway`);
      }
    }
  }
}

type RunIdInput = Pick<ReplayOptions, "store" | "ruler" | "sources" | "start" | "end" | "profile">
  & Partial<Pick<ReplayOptions, "env" | "stateLabeler" | "arms" | "registrations" | "referenceArm">>;

export function computeRunId(opts: RunIdInput): string {
  const sources = opts.sources.map((s) => ({ playbookId: s.playbookId, playbookHash: s.playbookHash }));
  return sha256Hex(
    canonicalJson({
      rulerHash: rulerHash(opts.ruler), datasetHash: opts.store.datasetHash, sources, start: opts.start, end: opts.end, profile: opts.profile,
      env: opts.env ?? "replay", stateRuleVersion: opts.stateLabeler?.ruleVersion ?? "none",
      armIds: (opts.arms ?? []).map((a) => a.armId), registrations: (opts.registrations ?? []).map((r) => r.playbookHash),
      referenceArm: opts.referenceArm === true,
    }),
  ).slice(0, 16);
}

export function runReplay(opts: ReplayOptions): ReplaySummary {
  const { store, ruler, sources, profile } = opts;
  const ids = new Set(sources.map((s) => s.playbookId));
  if (ids.size !== sources.length) throw new Error("two sources share a playbookId");
  const rHash = rulerHash(ruler);
  const sourceIds = sources.map((s) => ({ playbookId: s.playbookId, playbookHash: s.playbookHash }));
  const runId = computeRunId(opts);
  const env = opts.env ?? "replay";
  const labeler = opts.stateLabeler;
  const arms = opts.arms ?? [];
  const armRegistrations = opts.armRegistrations ?? [];
  const wanted = new Set(arms.map((a) => a.armId));
  if (wanted.size !== arms.length) throw new Error("two arms share an armId");
  if (arms.length > 0 && opts.armRegistrations === undefined) throw new Error("arms were given without armRegistrations");
  if (opts.armRegistrations !== undefined
    && (armRegistrations.length !== arms.length || armRegistrations.some((r) => !wanted.has(r.armId)) || new Set(armRegistrations.map((r) => r.armId)).size !== arms.length)) {
    throw new Error("armRegistrations do not match arms one to one by armId");
  }

  const signalDays = store.tradingDays().filter((d) => d >= opts.start && d <= opts.end && d <= store.lastDate);
  checkRoles(opts, signalDays);

  const writer = LedgerWriter.create(opts.ledgerPath);
  try {
    const records: LedgerRecord[] = [];
    const write = (event: LedgerEvent): void => {
      records.push(writer.append(event));
    };
    write({
      type: "RunStarted",
      payload: {
        runId, rulerId: ruler.id, rulerHash: rHash, datasetHash: store.datasetHash, dataCertified: store.certified,
        env, profile, start: opts.start, end: opts.end, sources: sourceIds,
      },
    });

    for (const r of opts.registrations ?? []) write({ type: "PlaybookRegistered", payload: r });
    if (opts.armRegistrations !== undefined) {
      for (const a of arms) write({ type: "ArmRegistered", payload: armRegistrations.find((r) => r.armId === a.armId) as ArmRegistered });
    }
    if (opts.referenceArm === true) write({ type: "ArmRegistered", payload: referenceArmRegistration(ruler.referenceHoldDays) });

    // Signals.
    const labels = new Map<IsoDate, MarketStateLabeled>();
    const emitted: Signal[] = [];
    let rejected = 0;
    for (const t of signalDays) {
      let tag: { state: MarketState; ruleVersion: string } = { state: "UNKNOWN", ruleVersion: "none" };
      if (labeler !== undefined) {
        const l = labeler.label(t);
        const labeled: MarketStateLabeled = { date: t, state: l.state, candidate: l.candidate, ruleVersion: l.ruleVersion };
        labels.set(t, labeled);
        write({ type: "MarketStateLabeled", payload: labeled });
        tag = { state: l.state, ruleVersion: l.ruleVersion };
      }
      const day = emitDay({ store, ruler, sources, date: t, tag, env });
      for (const e of day.events) write(e);
      emitted.push(...day.signals);
      rejected += day.rejected.length;
    }

    // Outcomes.
    const ctx: SettleContext = { store, ruler, rulerHash: rHash, profile };
    const settledBatch = settlePending(emitted, ctx);
    const pending = settledBatch.pending;
    const settled = new Map<string, Outcome>();
    for (const outcome of settledBatch.outcomes) {
      write({ type: "OutcomeSettled", payload: outcome });
      settled.set(outcome.signalId, outcome);
    }

    // Playbook day scores.
    const decisionDays = [...new Set(signalDays.map((t) => store.nextTradingDay(t)).filter((d): d is IsoDate => d !== null && d <= store.lastDate))];
    const dayResults = new Map<string, PlaybookDayResult>(); // `${playbookId}|${D}`
    let dayScores = 0;
    const pairs = sources.flatMap((s) => decisionDays.map((D) => ({ playbookId: s.playbookId, playbookHash: s.playbookHash, decisionDate: D })));
    for (const { playbookId, playbookHash, decisionDate: D, day } of scoreDecisionDays(pairs, emitted, settled, ruler.slotsPerPlaybook)) {
      dayResults.set(`${playbookId}|${D}`, day);
      if (day.status === "PENDING") continue;
      write({
        type: "PlaybookDayScored",
        payload: { playbookId, playbookHash, decisionDate: D, profile, status: day.status, score: day.score, selected: day.selected },
      });
      dayScores++;
    }

    // Arm day scores.
    const stateOn = (D: IsoDate): MarketState => labels.get(store.prevTradingDay(D) as IsoDate)?.state ?? "UNKNOWN";
    for (const arm of arms) {
      for (const D of decisionDays) {
        const state = stateOn(D);
        const components = sources.map((s) => ({
          playbookId: s.playbookId,
          share: arm.share(s.playbookId, state),
          day: dayResults.get(`${s.playbookId}|${D}`) as PlaybookDayResult,
        }));
        const result = armDayScore(components);
        if (result.status === "PENDING") continue;
        write({
          type: "ArmDayScored",
          payload: {
            armId: arm.armId, decisionDate: D, profile, state, status: result.status, score: result.score,
            components: components.map((c) => ({ playbookId: c.playbookId, share: c.share, score: c.day.score })),
          },
        });
      }
    }

    if (opts.referenceArm === true) {
      for (const D of decisionDays) {
        const t = store.prevTradingDay(D) as IsoDate;
        const base = baselineReturn(strongPortfolio(asOf(store, t)), t, ruler.referenceHoldDays, ctx);
        if (base.status === "PENDING") continue;
        const scored = base.status === "SCORED";
        write({
          type: "ArmDayScored",
          payload: {
            armId: REFERENCE_ARM_ID, decisionDate: D, profile, state: stateOn(D), status: scored ? "SCORED" : "INCOMPLETE",
            score: scored ? base.b : null,
            components: [{ playbookId: REFERENCE_PLAYBOOK_ID, share: 1, score: scored ? base.b : null }],
          },
        });
      }
    }

    write({ type: "RunCompleted", payload: { signals: emitted.length, rejected, settled: settled.size, pending, dayScores } });
    const fold = verifyFold(records, ruler);
    if (!fold.ok) throw new ReplayAbortedError(`fold verification failed: ${fold.mismatches.join("; ")}`);
    const refFold = verifyReferenceArm(records, store, ruler);
    if (!refFold.ok) throw new ReplayAbortedError(`reference arm verification failed: ${refFold.mismatches.join("; ")}`);
    const headHash = writer.head;
    writer.commit();
    return { runId, ledgerPath: opts.ledgerPath, headHash, signals: emitted.length, rejected, settled: settled.size, pending, dayScores };
  } catch (e) {
    writer.abort();
    throw e;
  }
}

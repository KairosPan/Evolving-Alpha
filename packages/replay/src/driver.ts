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
import type { LedgerEvent, LedgerRecord, MarketState, Outcome, Signal, SlippageProfile } from "#ledger/types.ts";
import { verifyFold } from "#replay/fold.ts";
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

const TERMINAL: ReadonlySet<Outcome["status"]> = new Set(["FILLED", "UNFILLABLE", "MISSING"]);
const byCode = (a: SignalDraft, b: SignalDraft): number => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);

function checkRoles(opts: ReplayOptions, signalDays: readonly IsoDate[]): void {
  if (opts.allowHiddenRoles === true) return;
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

export function computeRunId(opts: Pick<ReplayOptions, "store" | "ruler" | "sources" | "start" | "end" | "profile">): string {
  const sources = opts.sources.map((s) => ({ playbookId: s.playbookId, playbookHash: s.playbookHash }));
  return sha256Hex(
    canonicalJson({ rulerHash: rulerHash(opts.ruler), datasetHash: opts.store.datasetHash, sources, start: opts.start, end: opts.end, profile: opts.profile }),
  ).slice(0, 16);
}

export function runReplay(opts: ReplayOptions): ReplaySummary {
  const { store, ruler, sources, profile } = opts;
  const ids = new Set(sources.map((s) => s.playbookId));
  if (ids.size !== sources.length) throw new Error("two sources share a playbookId");
  const rHash = rulerHash(ruler);
  const sourceIds = sources.map((s) => ({ playbookId: s.playbookId, playbookHash: s.playbookHash }));
  const runId = computeRunId(opts);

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
        env: "replay", profile, start: opts.start, end: opts.end, sources: sourceIds,
      },
    });

    // Signals.
    const emitted: Signal[] = [];
    let rejected = 0;
    const seen = new Set<string>();
    for (const t of signalDays) {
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
            write({ type: "SignalRejected", payload: { ...base, reason } });
            rejected++;
            continue;
          }
          const signal: Signal = {
            signalId,
            ...base,
            decisionDate,
            priority: d.priority,
            entry: d.entry,
            exit: d.exit,
            state: { state: "UNKNOWN", ruleVersion: "none" },
            snapshotId: view.snapshotId,
            env: "replay",
          };
          seen.add(signalId);
          write({ type: "SignalEmitted", payload: signal });
          emitted.push(signal);
        }
      }
    }

    // Outcomes.
    const ctx: SettleContext = { store, ruler, rulerHash: rHash, profile };
    const baselines = new Map<string, number | null>();
    const settled = new Map<string, Outcome>();
    let pending = 0;
    for (const signal of emitted) {
      const o = settleSignal(signal, ctx);
      if (!TERMINAL.has(o.status)) {
        pending++;
        continue;
      }
      const key = `${signal.signalDate}|${signal.exit.maxHoldDays}`;
      if (!baselines.has(key)) {
        const base = baselineReturn(strongPortfolio(asOf(store, signal.signalDate)), signal.signalDate, signal.exit.maxHoldDays, ctx);
        baselines.set(key, base.status === "SCORED" ? base.b : null);
      }
      const b = baselines.get(key) ?? null;
      const outcome: Outcome = { ...o, b, a: o.r !== null && b !== null ? o.r - b : null };
      write({ type: "OutcomeSettled", payload: outcome });
      settled.set(signal.signalId, outcome);
    }

    // Playbook day scores.
    const decisionDays = [...new Set(signalDays.map((t) => store.nextTradingDay(t)).filter((d): d is IsoDate => d !== null && d <= store.lastDate))];
    const dayResults = new Map<string, PlaybookDayResult>(); // `${playbookId}|${D}`
    let dayScores = 0;
    for (const source of sources) {
      for (const D of decisionDays) {
        const day = playbookDayScore(
          emitted.filter((s) => s.playbookId === source.playbookId && s.decisionDate === D),
          settled,
          ruler.slotsPerPlaybook,
        );
        dayResults.set(`${source.playbookId}|${D}`, day);
        if (day.status === "PENDING") continue;
        write({
          type: "PlaybookDayScored",
          payload: {
            playbookId: source.playbookId, playbookHash: source.playbookHash, decisionDate: D, profile,
            status: day.status, score: day.score, selected: day.selected,
          },
        });
        dayScores++;
      }
    }

    // Arm day scores.
    const state: MarketState = "UNKNOWN";
    for (const arm of opts.arms ?? []) {
      for (const D of decisionDays) {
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

    write({ type: "RunCompleted", payload: { signals: emitted.length, rejected, settled: settled.size, pending, dayScores } });
    const fold = verifyFold(records, ruler);
    if (!fold.ok) throw new ReplayAbortedError(`fold verification failed: ${fold.mismatches.join("; ")}`);
    const headHash = writer.head;
    writer.commit();
    return { runId, ledgerPath: opts.ledgerPath, headHash, signals: emitted.length, rejected, settled: settled.size, pending, dayScores };
  } catch (e) {
    writer.abort();
    throw e;
  }
}

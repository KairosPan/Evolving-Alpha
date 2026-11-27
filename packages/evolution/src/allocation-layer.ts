// Allocation layer (design §10.3–§10.4, §13.1): wires the E2 reference estimator (cellPosteriors, nextAllocation) into one
// frozen allocation table per trading day and scores the three dynamic arms from those tables. No statistics here beyond
// the E2 functions; the layer reads every role of the evolution ledger (design §11.5).
import type { IsoDate } from "#data/types.ts";
import { cellPosteriors, nextAllocation } from "#evaluation/allocation.ts";
import type { AllocationConfig, AllocationState, CellEvidence } from "#evaluation/allocation.ts";
import { armDayScore, playbookDayScore } from "#evaluation/day-score.ts";
import type { PlaybookDayResult } from "#evaluation/day-score.ts";
import type {
  AllocationFrozen, ArmDayScore, LedgerRecord, MarketState, Outcome, PlaybookDayScore, ScopeDef, Signal, SlippageProfile, VersionRegistered,
} from "#ledger/types.ts";
import { agentStance } from "#evolution/agent-approvals.ts";
import type { AgentStance } from "#evolution/agent-approvals.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { LOCAL_PREFIX } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

export const INCUMBENT_ARM_ID = "arm:incumbent", ADAPTIVE_ARM_ID = "arm:adaptive", STATIC_ARM_ID = "arm:static";
/**
 * E5 Task 6: the applied table scored on every rule signal (no agent filter), the comparison arm of arm:incumbent. Defined
 * here with its peers; agent-scoring.ts re-exports it.
 */
export const RULE_ARM_ID = "arm:rule";

export const EMPTY_ALLOCATION: AllocationState = Object.freeze({ on: Object.freeze({}), shares: Object.freeze({}) });

const emptyTable = (): AllocationState => ({ on: {}, shares: {} });
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

type PlaybookScope = Extract<ScopeDef, { kind: "playbook" }>;

function activeScopes(version: VersionRegistered): PlaybookScope[] {
  return Object.values(version.scopes)
    .filter((d): d is PlaybookScope => d.kind === "playbook" && d.status === "active")
    .sort((a, b) => cmp(a.playbookId, b.playbookId));
}

interface FilledRow { signal: Signal; r: number }

/** FILLED outcomes joined to their signals, ordered by signalDate, then signalId. */
function filledRows(records: readonly LedgerRecord[]): FilledRow[] {
  const signals = new Map<string, Signal>();
  const rows: FilledRow[] = [];
  const outcomes: { signalId: string; r: number | null }[] = [];
  for (const rec of records) {
    if (rec.type === "SignalEmitted") signals.set(rec.payload.signalId, rec.payload);
    else if (rec.type === "OutcomeSettled" && rec.payload.status === "FILLED") outcomes.push(rec.payload);
  }
  for (const o of outcomes) {
    const signal = signals.get(o.signalId);
    if (signal === undefined) throw new Error(`allocation layer: FILLED outcome ${o.signalId} has no emitted signal`);
    if (o.r === null || !Number.isFinite(o.r)) throw new Error(`allocation layer: FILLED outcome ${o.signalId} has no finite r`);
    rows.push({ signal, r: o.r });
  }
  return rows.sort((a, b) => cmp(a.signal.signalDate, b.signal.signalDate) || cmp(a.signal.signalId, b.signal.signalId));
}

/**
 * One cell per active playbook × signal state with FILLED results of the playbook's current hash (every role), plus an
 * empty cell for each allowed state without results (nextAllocation needs a posterior for every allowed cell). Returns
 * are in signal order; `seqs` is the rank in that order across all cells, so upper-level pools merge in time order.
 * Cells are ordered by playbookId, then state. `replayPriors` is keyed `${playbookHash}|${state}`. `labels` (E4 Task 7:
 * the labels of the rule version in force, over a forward ledger) re-key a signal by its signal day's label, which must
 * exist; without `labels` (a replay ledger) a signal keeps the state it was emitted with.
 */
export function allocationEvidence(records: readonly LedgerRecord[], version: VersionRegistered, defs: DefinitionLibrary,
  replayPriors: ReadonlyMap<string, { mean: number; n: number }>, labels?: ReadonlyMap<IsoDate, MarketState>): CellEvidence[] {
  const scopes = activeScopes(version);
  const byHash = new Map(scopes.map((s) => [s.playbookHash, s]));
  const cells = new Map<string, { scope: PlaybookScope; state: MarketState; returns: number[]; seqs: number[] }>();
  const cell = (scope: PlaybookScope, state: MarketState) => {
    const key = `${scope.playbookId}|${state}`;
    let c = cells.get(key);
    if (c === undefined) {
      c = { scope, state, returns: [], seqs: [] };
      cells.set(key, c);
    }
    return c;
  };
  filledRows(records).forEach(({ signal, r }, seq) => {
    const scope = byHash.get(signal.playbookHash);
    if (scope === undefined || scope.playbookId !== signal.playbookId) return;
    let state = signal.state.state;
    if (labels !== undefined) {
      const l = labels.get(signal.signalDate);
      if (l === undefined) throw new Error(`allocation layer: signal ${signal.signalId} has no label of the rules in force on ${signal.signalDate}`);
      state = l;
    }
    const c = cell(scope, state);
    c.returns.push(r);
    c.seqs.push(seq);
  });
  for (const scope of scopes) for (const s of defs.playbook(scope.playbookHash).def.allowedStates) cell(scope, s);
  return [...cells.keys()].sort(cmp).map((key) => {
    const { scope, state, returns, seqs } = cells.get(key)!;
    const prior = replayPriors.get(`${scope.playbookHash}|${state}`);
    const e: CellEvidence = { playbookId: scope.playbookId, family: defs.playbook(scope.playbookHash).def.family, state, returns, seqs };
    return prior === undefined ? e : { ...e, replayPrior: { mean: prior.mean, n: prior.n } };
  });
}

/** The version chain ending at `version`, oldest first (walks parent links through the ledger's versions). */
function chainTo(records: readonly LedgerRecord[], version: VersionRegistered): VersionRegistered[] {
  const byId = new Map<string, VersionRegistered>();
  for (const r of records) if (r.type === "VersionRegistered") byId.set(r.payload.versionId, r.payload);
  const chain: VersionRegistered[] = [version];
  for (let v = version; v.parentId !== null;) {
    const parent = byId.get(v.parentId);
    if (parent === undefined) break;
    chain.unshift(parent);
    v = parent;
  }
  return chain;
}

/** Effective date of the version from which `scope` has been active without interruption up to the end of `chain`. */
function activationDate(chain: readonly VersionRegistered[], scope: string): IsoDate {
  const isActive = (v: VersionRegistered) => {
    const d = v.scopes[scope];
    return d !== undefined && d.kind === "playbook" && d.status === "active";
  };
  let i = chain.length - 1;
  while (i > 0 && isActive(chain[i - 1]!)) i--;
  return chain[i]!.effectiveDate;
}

function staticFrom(chain: readonly VersionRegistered[], tables: readonly Pick<AllocationFrozen, "effectiveDate" | "adaptive">[]): AllocationState {
  const out = emptyTable();
  for (const scope of activeScopes(chain[chain.length - 1]!)) {
    const E = activationDate(chain, `${LOCAL_PREFIX}${scope.playbookId}`);
    const table = tables.findLast((t) => t.effectiveDate === E);
    if (table === undefined) continue; // no table for the activation day: share 0
    const id = scope.playbookId;
    if (table.adaptive.on[id] !== undefined) out.on[id] = { ...table.adaptive.on[id] };
    if (table.adaptive.shares[id] !== undefined) out.shares[id] = { ...table.adaptive.shares[id] };
  }
  return out;
}

const frozenTables = (records: readonly LedgerRecord[]): AllocationFrozen[] =>
  records.flatMap((r) => (r.type === "AllocationFrozen" ? [r.payload] : []));

/**
 * Static arm (decision 4): each active playbook keeps, per state, its adaptive share from the frozen table whose
 * effectiveDate is the day its scope became active; 0 while no such table exists. Swap this function to change the rule.
 */
export function staticShares(records: readonly LedgerRecord[], version: VersionRegistered): AllocationState {
  return staticFrom(chainTo(records, version), frozenTables(records));
}

export function freezeAllocation(i: {
  records: readonly LedgerRecord[]; version: VersionRegistered; defs: DefinitionLibrary; config: AllocationConfig; configHash: string;
  mode: AllocationFrozen["mode"]; effectiveDate: IsoDate; basis: { segment: IsoDate; head: string };
  replayPriors: ReadonlyMap<string, { mean: number; n: number }>;
  /** The labels of the rule version in force (allocationEvidence). */
  labels?: ReadonlyMap<IsoDate, MarketState>;
}): AllocationFrozen {
  const tables = frozenTables(i.records);
  const last = tables[tables.length - 1];
  const allowed: Record<string, MarketState[]> = {};
  for (const s of activeScopes(i.version)) allowed[s.playbookId] = [...i.defs.playbook(s.playbookHash).def.allowedStates];
  const evidence = allocationEvidence(i.records, i.version, i.defs, i.replayPriors, i.labels);
  const adaptive = nextAllocation(last?.adaptive ?? EMPTY_ALLOCATION, cellPosteriors(evidence, i.config), allowed, i.config);
  // The table being frozen counts as the activation-day table when a playbook becomes active on its effective date.
  const stat = staticFrom(chainTo(i.records, i.version), [...tables, { effectiveDate: i.effectiveDate, adaptive }]);
  const applied = i.mode === "ADAPTIVE" ? adaptive : i.mode === "STATIC" ? stat : last === undefined ? emptyTable() : last.applied;
  return {
    effectiveDate: i.effectiveDate, versionId: i.version.versionId, mode: i.mode, adaptive: structuredClone(adaptive),
    static: structuredClone(stat), applied: structuredClone(applied), configHash: i.configHash, basis: { ...i.basis },
  };
}

export function sharesFor(state: AllocationState, playbookId: string, s: MarketState): number {
  return state.shares[playbookId]?.[s] ?? 0;
}

/** The agent configuration in force in `v` (null = the agent layer is off; an E3/E4 version has no agent scope). */
export function agentConfigHashOf(v: VersionRegistered): string | null {
  const s = v.scopes.agent;
  return s?.kind === "agent" ? s.configHash : null;
}

/** What agent-filtered arm days need beyond the ledger: the run's k and the outcomes settled today (not yet in `records`). */
export interface AgentScoring { k: number; newOutcomes: readonly Outcome[] }

/**
 * One arm scored from allocation tables. `approvals(D, emitting)` filters each component by the agent's stance
 * (playbookDayScore with the confirmed signals): null = no filter (the component's recorded day score), "UNAVAILABLE" = an
 * INCOMPLETE arm day.
 */
export interface TableArm {
  armId: string; tables: ReadonlyMap<IsoDate, AllocationState>;
  approvals: (D: IsoDate, emitting: VersionRegistered) => AgentStance | "UNAVAILABLE" | null;
  /** Whether the arm is scored on a decision day, by the version in force on its signal day (default: always). */
  scoredOn?: (emitting: VersionRegistered) => boolean;
}

/**
 * Day scores of `arms` for every decision day D with a table the arm has not been scored for. The state is the label of
 * prevTradingDay(D). A component is a playbook with share > 0 in that state; its day score is the one of the hash in force
 * on prevTradingDay(D) (the version that emitted D's signals). An arm day is written only once every component has a
 * SCORED or INCOMPLETE day score (from the ledger or `newDays`); with no component it scores 0. An agent-filtered
 * component is rescored from the emitted signals and settled outcomes (`agent` required); its selection must be the
 * recorded one. An "UNAVAILABLE" day is INCOMPLETE with null component scores, written when the unfiltered day would be;
 * so is a day where a scored pick lies outside the agent's review batch (fix round 1: on the day a playbook promotion takes
 * effect the batch holds the new hash's signals while the arm scores the old hash's picks — the agent never judged them,
 * so the day is excluded rather than scored as vetoes).
 */
export function tableArmScores(records: readonly LedgerRecord[], newDays: readonly PlaybookDayScore[], labels: ReadonlyMap<IsoDate, MarketState>,
  version: VersionIndex, prevTradingDay: (d: IsoDate) => IsoDate | null, profile: SlippageProfile, arms: readonly TableArm[],
  agent?: AgentScoring): ArmDayScore[] {
  const done = new Set<string>();
  const days = new Map<string, PlaybookDayScore>();
  for (const r of records) {
    if (r.type === "ArmDayScored") done.add(`${r.payload.armId}|${r.payload.decisionDate}`);
    else if (r.type === "PlaybookDayScored") days.set(`${r.payload.playbookHash}|${r.payload.decisionDate}`, r.payload);
  }
  for (const d of newDays) days.set(`${d.playbookHash}|${d.decisionDate}`, d);
  let index: { signals: Map<string, Signal[]>; outcomes: Map<string, Outcome> } | null = null;
  const signalIndex = () => {
    if (index !== null) return index;
    const signals = new Map<string, Signal[]>(), outcomes = new Map<string, Outcome>();
    for (const r of records) {
      if (r.type === "SignalEmitted") {
        const key = `${r.payload.playbookHash}|${r.payload.signalDate}`;
        signals.set(key, [...(signals.get(key) ?? []), r.payload]);
      } else if (r.type === "OutcomeSettled" && r.payload.profile === profile) outcomes.set(r.payload.signalId, r.payload);
    }
    for (const o of agent?.newOutcomes ?? []) if (o.profile === profile) outcomes.set(o.signalId, o);
    return (index = { signals, outcomes });
  };
  const out: ArmDayScore[] = [];
  const dates = [...new Set(arms.flatMap((a) => [...a.tables.keys()]))].sort(cmp);
  for (const D of dates) {
    let pending = arms.filter((a) => a.tables.has(D) && !done.has(`${a.armId}|${D}`));
    if (pending.length === 0) continue;
    const t = prevTradingDay(D);
    if (t === null) throw new Error(`dynamicArmScores: no trading day before ${D}`);
    const emitting = version.at(t);
    pending = pending.filter((a) => a.scoredOn === undefined || a.scoredOn(emitting));
    if (pending.length === 0) continue;
    const state = labels.get(t);
    if (state === undefined) throw new Error(`dynamicArmScores: no market state label for ${t}`);
    for (const arm of pending) {
      const table = arm.tables.get(D)!;
      const components: { playbookId: string; share: number; day: PlaybookDayScore }[] = [];
      let ready = true;
      for (const playbookId of Object.keys(table.shares).sort(cmp)) {
        const share = sharesFor(table, playbookId, state);
        if (!(share > 0)) continue;
        const scope = emitting.scopes[`${LOCAL_PREFIX}${playbookId}`];
        if (scope === undefined || scope.kind !== "playbook") throw new Error(`dynamicArmScores: ${playbookId} has no playbook scope on ${t}`);
        const day = days.get(`${scope.playbookHash}|${D}`);
        if (day === undefined) {
          ready = false;
          break;
        }
        if (day.profile !== profile) throw new Error(`dynamicArmScores: day score of ${playbookId} on ${D} is profile ${day.profile}, expected ${profile}`);
        components.push({ playbookId, share, day });
      }
      if (!ready) continue;
      const stance = arm.approvals(D, emitting);
      const incomplete = (): void => {
        out.push({
          armId: arm.armId, decisionDate: D, profile, state, status: "INCOMPLETE", score: null,
          components: components.map((c) => ({ playbookId: c.playbookId, share: c.share, score: null })),
        });
      };
      if (stance === "UNAVAILABLE") {
        incomplete();
        continue;
      }
      let scored: { playbookId: string; share: number; day: PlaybookDayResult }[] = components;
      if (stance !== null) {
        if (agent === undefined) throw new Error(`dynamicArmScores: ${arm.armId} on ${D} is agent-filtered but no agent scoring inputs were given`);
        if (components.some((c) => c.day.selected.some((id) => !stance.batch.has(id)))) {
          incomplete();
          continue;
        }
        const { signals, outcomes } = signalIndex();
        scored = components.map((c) => {
          const res = playbookDayScore(signals.get(`${c.day.playbookHash}|${t}`) ?? [], outcomes, agent.k, stance.approved);
          if (res.selected.join("\u0000") !== c.day.selected.join("\u0000")) {
            throw new Error(`dynamicArmScores: the signals of ${c.playbookId} on ${t} do not reproduce the selection of its day score of ${D}`);
          }
          return { playbookId: c.playbookId, share: c.share, day: res };
        });
      }
      const result = armDayScore(scored);
      if (result.status === "PENDING") throw new Error(`dynamicArmScores: ${arm.armId} on ${D} is pending although every component is scored`);
      out.push({
        armId: arm.armId, decisionDate: D, profile, state, status: result.status, score: result.score,
        components: scored.map((c) => ({ playbookId: c.playbookId, share: c.share, score: c.day.score })),
      });
    }
  }
  return out;
}

/**
 * Day scores of the dynamic arms for every decision day D with a frozen table (effectiveDate = D) that the arm has not been
 * scored for (tableArmScores). Call before today's table is frozen, so no table lies in the future.
 * `profile` (not in the plan's signature) is the evolution run's profile; component day scores must match it.
 * E5 Task 6: arm:rule scores the applied table on every rule signal: on every day once registered (kind RULE), else only on
 * the days the agent layer is on (the days the agent value-add compares), so a ledger whose agent layer was never on (every
 * E3/E4 ledger) has no arm:rule rows. arm:incumbent scores
 * it on the signals the incumbent agent confirmed — the agent of the version in force on prevTradingDay(D), the day its
 * batch was reviewed — when that version's agent configuration is not null; an UNAVAILABLE day, one without any trace
 * of the incumbent, or one whose picks lie outside the review batch, is INCOMPLETE (decision 3, fix round 1). With the agent layer off both arms are the same. `agent` (k and today's
 * settled outcomes) is required only for agent-filtered days.
 */
export function dynamicArmScores(records: readonly LedgerRecord[], newDays: readonly PlaybookDayScore[], labels: ReadonlyMap<IsoDate, MarketState>,
  version: VersionIndex, prevTradingDay: (d: IsoDate) => IsoDate | null, profile: SlippageProfile = "base", agent?: AgentScoring): ArmDayScore[] {
  const frozen = new Map<IsoDate, AllocationFrozen>();
  let rule = false;
  for (const r of records) {
    if (r.type === "AllocationFrozen") frozen.set(r.payload.effectiveDate, r.payload);
    else if (r.type === "ArmRegistered" && r.payload.armId === RULE_ARM_ID && r.payload.kind === "RULE") rule = true;
  }
  const tables = (pick: (f: AllocationFrozen) => AllocationState) => new Map([...frozen].map(([D, f]) => [D, pick(f)]));
  const unfiltered = () => null;
  const incumbent = (D: IsoDate, emitting: VersionRegistered) => {
    const hash = agentConfigHashOf(emitting);
    return hash === null ? null : agentStance(records, D, hash, "INCUMBENT", null) ?? "UNAVAILABLE";
  };
  const arms: TableArm[] = [
    { armId: INCUMBENT_ARM_ID, tables: tables((f) => f.applied), approvals: incumbent },
    { armId: ADAPTIVE_ARM_ID, tables: tables((f) => f.adaptive), approvals: unfiltered },
    { armId: STATIC_ARM_ID, tables: tables((f) => f.static), approvals: unfiltered },
    { armId: RULE_ARM_ID, tables: tables((f) => f.applied), approvals: unfiltered, scoredOn: rule ? undefined : (v: VersionRegistered) => agentConfigHashOf(v) !== null },
  ];
  return tableArmScores(records, newDays, labels, version, prevTradingDay, profile, arms, agent);
}

/**
 * Decision 13: replay priors from the E1 development ledger (DEV only): mean and count of FILLED returns per
 * `${playbookHash}|${signal state}`. cellPosteriors caps the count at priorWeightCapSignals. No ledger → no priors.
 */
export function devReplayPriors(devLedger: readonly LedgerRecord[] | null): Map<string, { mean: number; n: number }> {
  const sums = new Map<string, { sum: number; n: number }>();
  for (const { signal, r } of filledRows(devLedger ?? [])) {
    const key = `${signal.playbookHash}|${signal.state.state}`;
    const acc = sums.get(key) ?? { sum: 0, n: 0 };
    acc.sum += r;
    acc.n += 1;
    sums.set(key, acc);
  }
  return new Map([...sums].map(([k, { sum, n }]) => [k, { mean: sum / n, n }]));
}

/** Decision 3: an active playbook whose applied table is off in every state is reported as dormant. */
export function dormantPlaybooks(version: VersionRegistered, applied: AllocationState): string[] {
  return activeScopes(version)
    .map((s) => s.playbookId)
    .filter((id) => !Object.values(applied.on[id] ?? {}).some((v) => v === true));
}

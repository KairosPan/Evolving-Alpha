// Subtraction and revival scans (design §11.1; E4 plan decisions 5 and 6) and the DEV-only parameter sensitivity
// diagnostics. The scans return drafts only: the caller builds them with SCAN_SOURCE and sends them through G0–G2 like any
// other proposal. Revival reads visible outcomes only (visibleFilled: strictest role over the signal day and the days its
// result touched), and its thresholds come from the signed E3 addendum. The diagnostics replay neighbour definitions on the
// DEV segment without hidden roles, write only replay ledgers under `<workDir>/sensitivity`, and return rows that cannot be
// proposals (§11.1: a parameter neighbourhood never proposes its "best neighbour").
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { buildSplit } from "#data/split.ts";
import type { Split } from "#data/split.ts";
import { cellPosteriors } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { visibleFilled } from "#evaluation/visible-aggregate.ts";
import type { VisibleFilled } from "#evaluation/visible-aggregate.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { LedgerRecord, Notice, ProposalDraft, ProposalSource, ScopeDef, VersionRegistered } from "#ledger/types.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { computeRunId, runReplay } from "#replay/driver.ts";
import type { ReplayOptions } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import type { E3Addendum } from "#evolution/config.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import type { InFlight } from "#evolution/gates.ts";
import { diffDefs } from "#evolution/operators.ts";
import { neighborDefs, roleRange, StoreCoverageError } from "#evolution/replay-evidence.ts";

/** The `source` the caller passes to buildProposal for each scan's drafts. */
export const SCAN_SOURCE = { subtraction: "SUBTRACTION_SCAN", revival: "REVIVAL_SCAN" } as const satisfies Record<string, ProposalSource>;
export const REVIVAL_NOT_EXPRESSIBLE = "REVIVAL_NOT_EXPRESSIBLE";

type PlaybookScope = Extract<ScopeDef, { kind: "playbook" }>;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const BASIS_REFS = 5, BASIS_TAGS = 3;

/** True when the next trading day falls in another calendar month, i.e. `date` is the last trading day of its month. */
export function isMonthlyDay(date: IsoDate, nextTradingDay: IsoDate): boolean {
  if (!ISO.test(date) || !ISO.test(nextTradingDay)) throw new Error(`isMonthlyDay: invalid date ${date} or ${nextTradingDay}`);
  return date.slice(0, 7) !== nextTradingDay.slice(0, 7);
}

function playbookScopes(version: VersionRegistered): [string, PlaybookScope][] {
  return Object.entries(version.scopes)
    .filter((e): e is [string, PlaybookScope] => e[1].kind === "playbook")
    .sort((a, b) => cmp(a[0], b[0]));
}

const busyScopes = (inflight: readonly InFlight[]): Set<string> =>
  new Set(inflight.filter((f) => f.phase !== "DONE").map((f) => f.proposal.scope));

/** Top-level predicates of `when`: the operands of a top-level `all`, else the expression itself. */
const topLevelCount = (d: PlaybookDef): number => ("all" in d.when ? d.when.all.length : 1);

/**
 * Decision 5 (run on the monthly day): one draft per `active` playbook scope not in flight, an `ablate` judged for
 * non-inferiority (decision 4). It removes top-level predicate `monthOrdinal mod count`; a playbook with a single top-level
 * predicate is retired instead (ablate's playbook target, i.e. playbook_retire). The preregistration is left to
 * buildProposal (the WITH_REPLAY lane). While the agent layer is on (the agent scope holds a configuration) and that scope
 * is not in flight, one more draft ablates prompt section `monthOrdinal mod count` (E5 Task 2; none without sections); its
 * lane is the agent lane. `ruler` and `stats` are part of the plan's signature and not needed here.
 */
export function subtractionScan(i: { version: VersionRegistered; defs: DefinitionLibrary; inflight: readonly InFlight[]; date: IsoDate;
  monthOrdinal: number; ruler: RulerV1; stats: StatsConfig }): ProposalDraft[] {
  if (!Number.isInteger(i.monthOrdinal) || i.monthOrdinal < 0) throw new RangeError(`subtractionScan: monthOrdinal must be a non-negative integer, got ${i.monthOrdinal}`);
  const busy = busyScopes(i.inflight);
  const out: ProposalDraft[] = [];
  for (const [scope, s] of playbookScopes(i.version)) {
    if (s.status !== "active" || busy.has(scope)) continue;
    const n = topLevelCount(i.defs.playbook(s.playbookHash).def);
    const index = i.monthOrdinal % n;
    out.push({
      scope, operator: "ablate",
      diff: { target: n <= 1 ? { kind: "playbook" } : { kind: "predicate", index } },
      hypothesis: {
        text: n <= 1 ? `retiring ${s.playbookId} is not worse than keeping it`
          : `removing top-level predicate ${index} of ${s.playbookId} is not worse than keeping it`,
        direction: "NONINFERIOR", magnitude: null, states: [],
      },
      basis: { ledgerRefs: [], tags: [], passages: [] },
    });
  }
  const agent = i.version.scopes.agent;
  if (agent?.kind === "agent" && agent.configHash !== null && !busy.has("agent")) {
    const sections = i.defs.agentConfig(agent.configHash).sections;
    if (sections.length > 0) {
      const sectionId = sections[i.monthOrdinal % sections.length]!.id;
      out.push({
        scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId } },
        hypothesis: { text: `removing prompt section ${sectionId} is not worse than keeping it`, direction: "NONINFERIOR", magnitude: null, states: [] },
        basis: { ledgerRefs: [], tags: [], passages: [] },
      });
    }
  }
  return out;
}

/** The versions up to `version`, in ledger order (`version` appended when the records do not register it). */
function history(records: readonly LedgerRecord[], version: VersionRegistered): VersionRegistered[] {
  const all = records.flatMap((r) => (r.type === "VersionRegistered" ? [r.payload] : []));
  const at = all.findIndex((v) => v.versionId === version.versionId);
  return at < 0 ? [...all, version] : all.slice(0, at + 1);
}

const holds = (v: VersionRegistered, scope: string, hash: string, status?: PlaybookScope["status"]): boolean => {
  const d = v.scopes[scope];
  return d?.kind === "playbook" && d.playbookHash === hash && (status === undefined || d.status === status);
};

/** First day of the current uninterrupted stretch in which `scope` has been retired with its current hash. */
function retiredSince(h: readonly VersionRegistered[], scope: string, hash: string): IsoDate {
  let k = h.length - 1;
  while (k > 0 && holds(h[k - 1]!, scope, hash, "retired")) k--;
  return h[k]!.effectiveDate;
}

/** Hashes `scope` held in earlier versions but not now, each with the effective date of the version that last replaced it. */
function replacedHashes(h: readonly VersionRegistered[], scope: string, current: string): { hash: string; since: IsoDate }[] {
  const lastHeld = new Map<string, number>();
  h.forEach((v, k) => {
    const d = v.scopes[scope];
    if (d?.kind === "playbook") lastHeld.set(d.playbookHash, k);
  });
  return [...lastHeld].filter(([hash]) => hash !== current).map(([hash, k]) => ({ hash, since: h[k + 1]!.effectiveDate }));
}

interface Evidence { used: VisibleFilled[]; p: number }

function basisOf(used: readonly VisibleFilled[]): ProposalDraft["basis"] {
  const counts = new Map<string, number>();
  for (const u of used) for (const t of u.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  const tags = [...counts].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, BASIS_TAGS).map(([t]) => t);
  return { ledgerRefs: used.slice(-BASIS_REFS).map((u) => u.signalId), tags, passages: [] };
}

/**
 * Decision 6 (run on the weekly day). Evidence of a definition is its visible FILLED outcomes (visibleFilled over both
 * ledgers) signalled on or after the day it left service — retirement, or the version that replaced it — so a revival
 * rests on how the definition did while out of service (decision 13 keeps such definitions settling in shadow), never on
 * the record it was retired or replaced with. It qualifies when it has at least `addendum.scans.revival.lastN` such
 * outcomes and the posterior (E2 cellPosteriors) of the most recent `lastN` has P(E[r]>0) ≥ `pMin`.
 * - A `retired` scope that qualifies → `playbook_activate`.
 * - A shadow or active scope: each replaced hash that qualifies and is one operator away from the current definition
 *   (diffDefs) → a draft restoring it (the qualifying hash with the highest P; ties by hash); one that is not →
 *   Notice REVIVAL_NOT_EXPRESSIBLE.
 * Scopes with a proposal in flight are skipped. Drafts and notices are ordered by scope.
 */
export function revivalScan(i: { records: readonly LedgerRecord[]; devLedger: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; inflight: readonly InFlight[]; addendum: E3Addendum; allocation: AllocationConfig; date: IsoDate }): { drafts: ProposalDraft[]; notices: Notice[] } {
  const { lastN, pMin } = i.addendum.scans.revival;
  const busy = busyScopes(i.inflight);
  const filled = visibleFilled([...i.devLedger, ...i.records], i.split);
  const h = history(i.records, i.version);
  const evidence = (playbookId: string, hash: string, since: IsoDate): Evidence | null => {
    const out = (filled.get(hash) ?? []).filter((x) => x.signalDate >= since);
    if (out.length < lastN) return null;
    const used = out.slice(-lastN);
    const family = i.defs.playbook(hash).def.family;
    const cell = cellPosteriors([{ playbookId, family, state: "UNKNOWN", returns: used.map((x) => x.r) }], i.allocation).get(`${playbookId}|UNKNOWN`)!;
    return cell.pPositive >= pMin ? { used, p: cell.pPositive } : null;
  };

  const drafts: ProposalDraft[] = [], notices: Notice[] = [];
  for (const [scope, s] of playbookScopes(i.version)) {
    if (busy.has(scope)) continue;
    if (s.status === "retired") {
      const ev = evidence(s.playbookId, s.playbookHash, retiredSince(h, scope, s.playbookHash));
      if (ev === null) continue;
      drafts.push({
        scope, operator: "playbook_activate", diff: { status: { from: "retired", to: "active" } },
        hypothesis: { text: `reactivating ${s.playbookId} improves the daily score`, direction: "UP", magnitude: null, states: [] },
        basis: basisOf(ev.used),
      });
      continue;
    }
    const cur = i.defs.playbook(s.playbookHash).def;
    const qualifying = replacedHashes(h, scope, s.playbookHash)
      .flatMap(({ hash, since }) => {
        const ev = evidence(s.playbookId, hash, since);
        return ev === null ? [] : [{ hash, ev }];
      })
      .sort((a, b) => b.ev.p - a.ev.p || cmp(a.hash, b.hash));
    let restored = false;
    for (const q of qualifying) {
      const change = diffDefs(cur, i.defs.playbook(q.hash).def);
      if (change === null) {
        notices.push({
          date: i.date, level: "INFO", code: REVIVAL_NOT_EXPRESSIBLE,
          text: `${scope}: replaced definition ${q.hash} has revival evidence but no single operator turns ${s.playbookHash} back into it`,
        });
        continue;
      }
      if (restored) continue;
      restored = true;
      drafts.push({
        scope, operator: change.operator, diff: change.diff,
        hypothesis: { text: `restoring ${s.playbookId} to definition ${q.hash} improves the daily score`, direction: "UP", magnitude: null, states: [] },
        basis: basisOf(q.ev.used),
      });
    }
  }
  return { drafts, notices };
}

/** One row per neighbour definition (E3 neighborDefs: two per parameter). Never a proposal: it has no scope, operator or diff. */
export interface SensitivityRow { playbookId: string; param: string; value: number; devMeanDayScore: number | null }

/**
 * For every playbook scope that is not retired, each neighbour (neighborDefs: integers ±1, other values ×0.9 and ×1.1)
 * is replayed alone over the DEV signal range (first DEV day to maxHoldDays before the last, so every hold ends in DEV)
 * with allowHiddenRoles false: the driver refuses any signal day that reaches a hidden role. `devMeanDayScore` is the mean
 * of its SCORED base-profile day scores, null when it has none or does not compile. Replay ledgers go to
 * `<workDir>/sensitivity/<runId>.jsonl` and are reused when present (the run id covers ruler, dataset, definition and
 * range). Nothing else is written. For the weekly report only.
 */
export function sensitivityDiagnostics(i: { store: DailyStore; ruler: RulerV1; version: VersionRegistered; defs: DefinitionLibrary;
  workDir: string }): SensitivityRow[] {
  const calendar = i.store.tradingDays();
  const range = roleRange(calendar, buildSplit(calendar, i.ruler.split), "DEV", i.ruler.maxHoldDays);
  if (range === null) return [];
  if (range.start < i.store.firstDate) {
    throw new StoreCoverageError(`the store starts on ${i.store.firstDate} but the DEV segment starts on ${range.start}; load it from the split's history start`);
  }
  const dir = join(i.workDir, "sensitivity");
  const devMean = (n: PlaybookDef): number | null => {
    let compiled;
    try {
      compiled = compilePlaybook(n, i.ruler);
    } catch (e) {
      if (e instanceof PlaybookDefinitionError) return null;
      throw e;
    }
    const opts: Omit<ReplayOptions, "ledgerPath"> = {
      store: i.store, ruler: i.ruler, sources: [toSignalSource(compiled)], start: range.start, end: range.end, profile: "base", allowHiddenRoles: false,
    };
    const ledgerPath = join(dir, `${computeRunId(opts)}.jsonl`);
    if (!existsSync(ledgerPath)) {
      mkdirSync(dir, { recursive: true });
      runReplay({ ...opts, ledgerPath });
    }
    const scores = readLedger(ledgerPath).flatMap((r) =>
      (r.type === "PlaybookDayScored" && r.payload.status === "SCORED" && typeof r.payload.score === "number" ? [r.payload.score] : []));
    return scores.length === 0 ? null : scores.reduce((a, b) => a + b, 0) / scores.length;
  };

  const rows: SensitivityRow[] = [];
  const scopes = playbookScopes(i.version).filter(([, s]) => s.status !== "retired").sort((a, b) => cmp(a[1].playbookId, b[1].playbookId));
  for (const [, s] of scopes) {
    const base = i.defs.playbook(s.playbookHash).def;
    const keys = Object.keys(base.params).sort();
    const neighbours = neighborDefs(base);
    // neighborDefs yields two neighbours per parameter, parameters in key order.
    if (neighbours.length !== 2 * keys.length) throw new Error(`sensitivityDiagnostics: ${s.playbookId} has ${neighbours.length} neighbours for ${keys.length} params`);
    neighbours.forEach((n, j) => {
      const param = keys[j >> 1]!;
      rows.push({ playbookId: s.playbookId, param, value: n.params[param]!, devMeanDayScore: devMean(n) });
    });
  }
  return rows;
}

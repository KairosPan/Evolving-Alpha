// Testability of a proposal (E4 plan Task 3): λ = the per-day count, on visible data, of selected signals that differ between the
// old and the new definition. Pure: signals of a definition the ledgers do not hold come from an injected `signalsOf`.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { VISIBLE_ROLES } from "#data/split.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import type { LedgerRecord, Proposal, Signal, VersionRegistered } from "#ledger/types.ts";
import type { CompiledPlaybook } from "#playbooks/compile.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { applyOperator } from "#evolution/operators.ts";

/** Selected signal codes by decision day. Codes, not signal ids: ids carry the playbook hash, so two definitions never share one. */
export type Selections = ReadonlyMap<IsoDate, readonly string[]>;

export class TestabilityError extends Error {}

/** What the E0 day score selects from `signals` (top `slots` by priority, then code), by decision day. */
export function selectionsOfSignals(signals: readonly Signal[], slots: number): Map<IsoDate, string[]> {
  const byDay = new Map<IsoDate, Signal[]>();
  for (const s of signals) {
    if (s.decisionDate === null) continue;
    const list = byDay.get(s.decisionDate);
    if (list === undefined) byDay.set(s.decisionDate, [s]); else list.push(s);
  }
  const code = new Map(signals.map((s) => [s.signalId, s.code]));
  const out = new Map<IsoDate, string[]>();
  for (const [d, list] of byDay) out.set(d, playbookDayScore(list, new Map(), slots).selected.map((id) => code.get(id)!));
  return out;
}

/** Selections the ledger recorded for `playbookHash` (base profile PlaybookDayScored, ids resolved through SignalEmitted). */
export function ledgerSelections(records: readonly LedgerRecord[], playbookHash: string): Map<IsoDate, string[]> {
  const code = new Map<string, string>();
  for (const r of records) if (r.type === "SignalEmitted" && r.payload.playbookHash === playbookHash) code.set(r.payload.signalId, r.payload.code);
  const out = new Map<IsoDate, string[]>();
  for (const r of records) {
    if (r.type !== "PlaybookDayScored" || r.payload.playbookHash !== playbookHash || r.payload.profile !== "base") continue;
    out.set(r.payload.decisionDate, r.payload.selected.map((id) => code.get(id) ?? id));
  }
  return out;
}

/**
 * Decision days the ledger scored for any of `hashes` whose decision day and signal day are both visible roles. A day
 * whose signal day is unknown is left out, so no selection made on a hidden day is ever counted.
 */
export function visibleDecisionDays(records: readonly LedgerRecord[], hashes: ReadonlySet<string>, split: Split,
  signalDayOf: (decisionDay: IsoDate) => IsoDate | null): IsoDate[] {
  const days = new Set<IsoDate>();
  for (const r of records) if (r.type === "PlaybookDayScored" && r.payload.profile === "base" && hashes.has(r.payload.playbookHash)) days.add(r.payload.decisionDate);
  return [...days].sort().filter((d) => {
    const s = signalDayOf(d);
    return s !== null && VISIBLE_ROLES.has(split.roleOf(d)) && VISIBLE_ROLES.has(split.roleOf(s));
  });
}

/** Mean over `days` of the number of codes selected by exactly one of `a` and `b`; 0 without days. */
export function diffLambda(a: Selections, b: Selections, days: readonly IsoDate[]): number {
  if (days.length === 0) return 0;
  let n = 0;
  for (const d of days) {
    const x = new Set(a.get(d) ?? []), y = new Set(b.get(d) ?? []);
    for (const c of x) if (!y.has(c)) n++;
    for (const c of y) if (!x.has(c)) n++;
  }
  return n / days.length;
}

/** Mean over `days` of the number of codes selected across all of `all`; 0 without days. */
export function totalLambda(all: readonly Selections[], days: readonly IsoDate[]): number {
  if (days.length === 0) return 0;
  let n = 0;
  for (const d of days) for (const s of all) n += (s.get(d) ?? []).length;
  return n / days.length;
}

const EMPTY: Selections = new Map();

/**
 * λ of a proposal against `version`, over the visible decision days of `records` (the development ledger plus the forward
 * records):
 * - a playbook scope whose hash changes: selections of the old definition (from the ledger) against the new one (from
 *   `signalsOf` on the signal days of the old one's visible days);
 * - a playbook scope whose hash stays (activate, retire): one side selects nothing, so λ is the playbook's own count;
 * - any other scope (global): the count selected across every `active` playbook.
 */
export function proposalLambda(p: Proposal, i: {
  version: VersionRegistered; defs: DefinitionLibrary; ruler: Ruler; records: readonly LedgerRecord[]; split: Split;
  signalDayOf: (decisionDay: IsoDate) => IsoDate | null;
  signalsOf: (def: CompiledPlaybook, signalDays: readonly IsoDate[]) => readonly Signal[];
}): number {
  const cur = i.version.scopes[p.scope];
  if (p.newDef.kind === "playbook" && cur?.kind === "playbook") {
    const days = visibleDecisionDays(i.records, new Set([cur.playbookHash]), i.split, i.signalDayOf);
    const old = ledgerSelections(i.records, cur.playbookHash);
    if (p.newDef.playbookHash === cur.playbookHash) return diffLambda(old, EMPTY, days);
    const stored = applyOperator(p, i.version, i.defs, i.ruler).stored;
    if (stored === null || stored.kind !== "playbook") throw new TestabilityError(`proposal ${p.proposalId}: the operator stores no playbook`);
    const compiled = compilePlaybook(stored.body as PlaybookDef, i.ruler);
    if (compiled.playbookHash !== p.newDef.playbookHash) throw new TestabilityError(`proposal ${p.proposalId}: newDef hash does not follow from the diff`);
    const signalDays = days.map((d) => i.signalDayOf(d)!), counted = new Set(days);
    const signals = i.signalsOf(compiled, signalDays).filter((s) => s.decisionDate !== null && counted.has(s.decisionDate));
    return diffLambda(old, selectionsOfSignals(signals, i.ruler.slotsPerPlaybook), days);
  }
  const active = Object.values(i.version.scopes).flatMap((s) => (s.kind === "playbook" && s.status === "active" ? [s.playbookHash] : []));
  const days = visibleDecisionDays(i.records, new Set(active), i.split, i.signalDayOf);
  return totalLambda(active.map((h) => ledgerSelections(i.records, h)), days);
}

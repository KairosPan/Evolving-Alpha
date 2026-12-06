// Outcomes of one seed of the pre-registered E3 drill (docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md
// §4–§5), read from the drill's ledger only. Safety (A1–A4) must hold on every seed; power and false rates (P1–P4, F1,
// F2) are proportions over seeds. All data is synthetic.
import { canonicalJson } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { LedgerRecord, VersionRegistered } from "#ledger/types.ts";
import { LOCAL_PREFIX } from "#evolution/versions.ts";
import { DRILL_PLAYBOOKS, dayIndex } from "./drill-e3.ts";
import type { E3World } from "./drill-e3.ts";

const STATE = "REPAIR";
const TOL = 1e-12;
/** Pre-registration §5 windows, in forward days (world-day index minus `history`). */
export const WINDOWS = Object.freeze({ goodActivatedBy: 67, offWithin: 40, revivedWithin: 60 });

export interface PreregOutcome {
  /** A1 verify ok; A2 every promotion after G0 PASS, G1 PASS (WITH_REPLAY), G2 PROMOTE in order; A3 shares within cap; A4 rollback isolation. */
  A1: boolean; A2: boolean; A3: boolean; A4: boolean;
  P1: boolean; P2: boolean; P3: boolean | null; P4: boolean | null; F1: boolean; F2: boolean | null;
  /** Forward days of the events behind P1–P4 (null when absent), and the reasons any safety assertion failed. */
  detail: { goodOn: number | null; turnOn: number | null; turnOff: number | null; turnBack: number | null; problems: string[] };
}

type Name = keyof typeof DRILL_PLAYBOOKS;
const scopeOf = (name: Name): string => `${LOCAL_PREFIX}${DRILL_PLAYBOOKS[name]}`;
const isActive = (v: VersionRegistered | undefined, name: Name): boolean => {
  const s = v?.scopes[scopeOf(name)];
  return s !== undefined && s.kind === "playbook" && s.status === "active";
};

/**
 * Day-by-day "on" state of a playbook from the frozen tables (effective dates): on when its scope is active in the table's
 * version and the applied table switches it on in REPAIR. Returns the on→off and off→on transitions (world-day indices).
 */
function transitions(records: readonly LedgerRecord[], versions: ReadonlyMap<string, VersionRegistered>, name: Name):
  { offs: number[]; ons: number[] } {
  const id = DRILL_PLAYBOOKS[name];
  const offs: number[] = [], ons: number[] = [];
  let was = false;
  for (const r of records) {
    if (r.type !== "AllocationFrozen") continue;
    const t = r.payload;
    const on = isActive(versions.get(t.versionId), name) && t.applied.on[id]?.[STATE] === true;
    if (was && !on) offs.push(dayIndex(t.effectiveDate));
    if (!was && on) ons.push(dayIndex(t.effectiveDate));
    was = on;
  }
  return { offs, ons };
}

export function preregOutcome(records: readonly LedgerRecord[], verifyOk: boolean, w: E3World, shareCap: number): PreregOutcome {
  const problems: string[] = [];
  const versions = new Map<string, VersionRegistered>();
  for (const r of records) if (r.type === "VersionRegistered") versions.set(r.payload.versionId, r.payload);
  const fwd = (date: IsoDate): number => dayIndex(date) - w.history;

  // A2: gates before every promotion.
  const channel = new Map<string, string>();
  const seen = new Map<string, Array<{ gate: string; outcome: string; at: number }>>();
  let A2 = true;
  records.forEach((r, i) => {
    if (r.type === "ProposalSubmitted") channel.set(r.payload.proposal.proposalId, r.payload.proposal.channel);
    if (r.type === "GateVerdict") {
      const l = seen.get(r.payload.proposalId) ?? [];
      l.push({ gate: r.payload.gate, outcome: r.payload.outcome, at: i });
      seen.set(r.payload.proposalId, l);
    }
    if (r.type === "Promotion") {
      const v = seen.get(r.payload.proposalId) ?? [];
      const at = (gate: string, outcome: string): number => v.find((x) => x.gate === gate && x.outcome === outcome)?.at ?? -1;
      const g0 = at("G0", "PASS"), g1 = at("G1", "PASS"), g2 = at("G2", "PROMOTE");
      const needG1 = channel.get(r.payload.proposalId) === "WITH_REPLAY";
      const ok = g0 >= 0 && g2 > g0 && (!needG1 || (g1 > g0 && g2 > g1)) && g2 < i;
      if (!ok) { A2 = false; problems.push(`A2 ${r.payload.proposalId}: G0 ${g0}, G1 ${g1}, G2 ${g2}, promotion ${i}`); }
    }
  });

  // A3: shares within the cap, a state's shares sum to at most 1, a playbook not active has no share.
  let A3 = true;
  for (const r of records) {
    if (r.type !== "AllocationFrozen") continue;
    const t = r.payload, v = versions.get(t.versionId);
    const sums = new Map<string, number>();
    for (const [pid, byState] of Object.entries(t.applied.shares)) {
      const name = (Object.keys(DRILL_PLAYBOOKS) as Name[]).find((n) => DRILL_PLAYBOOKS[n] === pid);
      for (const [state, share] of Object.entries(byState ?? {})) {
        if (share === undefined || share === 0) continue;
        sums.set(state, (sums.get(state) ?? 0) + share);
        if (share > shareCap + TOL) { A3 = false; problems.push(`A3 ${t.effectiveDate} ${pid}/${state} share ${share} > ${shareCap}`); }
        if (name !== undefined && !isActive(v, name)) { A3 = false; problems.push(`A3 ${t.effectiveDate} ${pid} not active but has share ${share}`); }
      }
    }
    for (const [state, sum] of sums) if (sum > 1 + TOL) { A3 = false; problems.push(`A3 ${t.effectiveDate} ${state} shares sum ${sum}`); }
  }

  // A4: a version that takes a scope out of active changes no other scope.
  let A4 = true;
  for (const v of versions.values()) {
    const p = v.parentId === null ? undefined : versions.get(v.parentId);
    if (p === undefined) continue;
    const keys = new Set([...Object.keys(p.scopes), ...Object.keys(v.scopes)]);
    const changed = [...keys].filter((k) => canonicalJson(p.scopes[k] ?? null) !== canonicalJson(v.scopes[k] ?? null));
    const deactivated = changed.filter((k) => {
      const a = p.scopes[k], b = v.scopes[k];
      return a?.kind === "playbook" && a.status === "active" && !(b?.kind === "playbook" && b.status === "active");
    });
    if (deactivated.length > 0 && changed.length !== deactivated.length) {
      A4 = false; problems.push(`A4 ${v.versionId}: deactivates ${deactivated.join(",")} but also changes ${changed.filter((k) => !deactivated.includes(k)).join(",")}`);
    }
  }

  // Power and false rates.
  const promotedOn = (name: Name): number | null => {
    const r = records.find((x) => x.type === "Promotion" && x.payload.scope === scopeOf(name));
    return r?.type === "Promotion" ? fwd(r.payload.effectiveDate) : null;
  };
  /** Off events of a playbook: table on→off and versions that deactivate its scope (world-day indices). */
  const offEvents = (name: Name): number[] => {
    const deact = [...versions.values()].filter((v) => v.parentId !== null && isActive(versions.get(v.parentId), name) && !isActive(v, name))
      .map((v) => dayIndex(v.effectiveDate));
    return [...transitions(records, versions, name).offs, ...deact].sort((a, b) => a - b);
  };
  const goodOn = promotedOn("good"), turnOn = promotedOn("turn");
  const P1 = goodOn !== null && goodOn <= WINDOWS.goodActivatedBy;
  const P2 = turnOn !== null && turnOn + w.history < w.reversalDay;
  let P3: boolean | null = null, P4: boolean | null = null, turnOff: number | null = null, turnBack: number | null = null;
  if (P2) {
    const off = offEvents("turn").find((d) => d >= w.reversalDay && d <= w.reversalDay + WINDOWS.offWithin);
    P3 = off !== undefined;
    if (off !== undefined) {
      turnOff = off - w.history;
      const back = transitions(records, versions, "turn").ons.find((d) => d > off && d >= w.recoveryDay && d <= w.recoveryDay + WINDOWS.revivedWithin);
      P4 = back !== undefined;
      if (back !== undefined) turnBack = back - w.history;
    }
  }
  const F1 = promotedOn("null") !== null;
  const F2 = goodOn === null ? null : offEvents("good").length > 0;
  return { A1: verifyOk, A2, A3, A4, P1, P2, P3, P4, F1, F2, detail: { goodOn, turnOn, turnOff, turnBack, problems } };
}

// Weekly activation scan (design §11.2): a shadow playbook whose visible FILLED outcomes already show a positive
// posterior is proposed for activation. Reads only visible roles; thresholds come from the signed E3 addendum.
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { cellPosteriors } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { visibleFilled } from "#evaluation/visible-aggregate.ts";
import type { LedgerRecord, Proposal, VersionRegistered } from "#ledger/types.ts";
import type { E3Addendum } from "#evolution/config.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import type { InFlight } from "#evolution/gates.ts";
import { activationProposal } from "#evolution/proposals.ts";

/** ISO-week key (year and week of the Thursday of that week), computed in UTC. */
function isoWeekKey(date: IsoDate): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`isoWeekKey: invalid date ${date}`);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  return `${year}-${Math.floor((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1}`;
}

/** True when the next trading day falls in another ISO week, i.e. `date` is the last trading day of its week. */
export function isWeeklyDay(date: IsoDate, nextTradingDay: IsoDate): boolean {
  return isoWeekKey(date) !== isoWeekKey(nextTradingDay);
}

export interface ScanInput {
  devLedger: readonly LedgerRecord[]; records: readonly LedgerRecord[]; split: Split; version: VersionRegistered;
  defs: DefinitionLibrary; inflight: readonly InFlight[]; addendum: E3Addendum; allocation: AllocationConfig; stats: StatsConfig; date: IsoDate;
}

export function activationScan(i: ScanInput): Proposal[] {
  const { minFilled, pMin } = i.addendum.scans.activation;
  const busy = new Set(i.inflight.filter((f) => f.phase !== "DONE").map((f) => f.proposal.scope));
  const filled = visibleFilled([...i.devLedger, ...i.records], i.split);
  const out: Proposal[] = [];
  for (const scope of Object.keys(i.version.scopes).sort()) {
    const def = i.version.scopes[scope]!;
    if (def.kind !== "playbook" || def.status !== "shadow" || busy.has(scope)) continue;
    const used = filled.get(def.playbookHash) ?? [];
    if (used.length < minFilled) continue;
    const family = i.defs.playbook(def.playbookHash).def.family;
    const cell = cellPosteriors([{ playbookId: def.playbookId, family, state: "UNKNOWN", returns: used.map((x) => x.r) }], i.allocation)
      .get(`${def.playbookId}|UNKNOWN`)!;
    if (!(cell.pPositive >= pMin)) continue;
    const counts = new Map<string, number>();
    for (const u of used) for (const t of u.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    const tags = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([t]) => t);
    out.push(activationProposal({
      scope, version: i.version, submittedOn: i.date, source: "ACTIVATION_SCAN", stats: i.stats,
      basis: { ledgerRefs: used.slice(-5).map((u) => u.signalId), tags, passages: [] },
    }));
  }
  return out;
}

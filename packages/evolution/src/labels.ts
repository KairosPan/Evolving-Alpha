// Market-state labels by rule version (E4 Task 7). A forward day can carry several MarketStateLabeled, one per rule
// version it was labelled with (a state_rules promotion or rollback relabels history, keeping the old labels). Every
// consumer reads the labels of one version — the version in force — through this fold.
import type { IsoDate } from "#data/types.ts";
import type { LedgerRecord, MarketState, VersionRegistered } from "#ledger/types.ts";
import { VersionError, foldVersions } from "#evolution/versions.ts";
import type { VersionIndex } from "#evolution/versions.ts";

/** The labels written with `ruleVersion`, by date (the last one if a date has several). Dates of other versions are absent. */
export function labelsFor(records: readonly LedgerRecord[], ruleVersion: string): Map<IsoDate, MarketState> {
  const out = new Map<IsoDate, MarketState>();
  for (const r of records) if (r.type === "MarketStateLabeled" && r.payload.ruleVersion === ruleVersion) out.set(r.payload.date, r.payload.state);
  return out;
}

/**
 * Per labelled day t, the label of the rule version in force on t: what the runner executed with that day (arms read a
 * signal day this way, so a day scored on a state_rules change's effective day mirrors the instruction built the day
 * before). Days before the first version are absent.
 */
export function labelsAsOfDay(records: readonly LedgerRecord[], versions: VersionIndex = foldVersions(records)): Map<IsoDate, MarketState> {
  const first = versions.versions[0]?.effectiveDate;
  const out = new Map<IsoDate, MarketState>(), rule = new Map<IsoDate, string>();
  for (const r of records) {
    if (r.type !== "MarketStateLabeled" || first === undefined || r.payload.date < first) continue;
    let v = rule.get(r.payload.date);
    if (v === undefined) rule.set(r.payload.date, (v = ruleVersionOf(versions.at(r.payload.date))));
    if (r.payload.ruleVersion === v) out.set(r.payload.date, r.payload.state);
  }
  return out;
}

/** The state rule version of a version's state_rules scope. */
export function ruleVersionOf(version: VersionRegistered): string {
  const d = version.scopes.state_rules;
  if (d === undefined || d.kind !== "state_rules") throw new VersionError(`version ${version.versionId} has no state_rules scope`);
  return d.ruleVersion;
}

/**
 * The state rule version in force on the ledger's current runner day (its last SegmentStarted): a version registered for
 * a later effective date (a promotion written today) is not in force yet. Without a SegmentStarted (a bare fold), the
 * latest version's.
 */
export function ruleVersionInForce(records: readonly LedgerRecord[], versions: VersionIndex = foldVersions(records)): string {
  const started = records.findLast((r) => r.type === "SegmentStarted");
  return ruleVersionOf(started?.type === "SegmentStarted" ? versions.at(started.payload.date) : versions.current());
}

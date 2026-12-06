import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { LedgerRecord, ScopeDef, ScopeId, VersionRegistered } from "#ledger/types.ts";

export const LOCAL_PREFIX = "playbook:";

export class VersionError extends Error {}

/** state_rules, allocation_config and agent affect every playbook; playbook:<id> scopes are local. */
export function isGlobalScope(scope: ScopeId): boolean {
  return !scope.startsWith(LOCAL_PREFIX);
}

export function versionIdOf(v: Omit<VersionRegistered, "versionId">): string {
  return sha256Hex(canonicalJson(v)).slice(0, 16);
}

function seal(v: Omit<VersionRegistered, "versionId">): VersionRegistered {
  return { versionId: versionIdOf(v), ...v };
}

function checkDef(scope: ScopeId, def: ScopeDef): void {
  const ok = scope.startsWith(LOCAL_PREFIX)
    ? def.kind === "playbook" && def.playbookId === scope.slice(LOCAL_PREFIX.length)
    : def.kind === scope;
  if (!ok) throw new VersionError(`definition of kind ${def.kind} does not belong to scope ${scope}`);
}

function checkForward(cur: VersionRegistered, effectiveDate: IsoDate): void {
  if (effectiveDate < cur.effectiveDate) {
    throw new VersionError(`effectiveDate ${effectiveDate} must not be earlier than the current version's ${cur.effectiveDate}`);
  }
}

export function genesisVersion(i: {
  scopes: Record<ScopeId, ScopeDef>; rulerHash: string; riskPolicyVersion: string; effectiveDate: IsoDate;
}): VersionRegistered {
  const ids = Object.keys(i.scopes).sort();
  for (const id of ids) checkDef(id, i.scopes[id]!);
  return seal({
    ordinal: 0, parentId: null, scopes: structuredClone(i.scopes), previous: Object.fromEntries(ids.map((id) => [id, null])),
    changed: ids, reason: "GENESIS", proposalId: null, rulerHash: i.rulerHash, riskPolicyVersion: i.riskPolicyVersion,
    effectiveDate: i.effectiveDate,
  });
}

function child(cur: VersionRegistered, reason: VersionRegistered["reason"], proposalId: string | null, effectiveDate: IsoDate,
  next: Record<ScopeId, ScopeDef>, previous: Record<ScopeId, ScopeDef | null>, changed: ScopeId[]): VersionRegistered {
  return seal({
    ordinal: cur.ordinal + 1, parentId: cur.versionId, scopes: structuredClone(next), previous: structuredClone(previous),
    changed, reason, proposalId, rulerHash: cur.rulerHash, riskPolicyVersion: cur.riskPolicyVersion, effectiveDate,
  });
}

export function promoteScope(cur: VersionRegistered, scope: ScopeId, def: ScopeDef, i: { proposalId: string; effectiveDate: IsoDate }): VersionRegistered {
  checkForward(cur, i.effectiveDate);
  checkDef(scope, def);
  return child(cur, "PROMOTION", i.proposalId, i.effectiveDate,
    { ...cur.scopes, [scope]: def }, { ...cur.previous, [scope]: cur.scopes[scope] ?? null }, [scope]);
}

/**
 * Puts back the definition replaced last and keeps the removed one as `previous`. Calling it twice in a row re-installs the
 * removed definition, so callers must guard against rolling the same promotion back twice.
 */
export function rollbackScope(cur: VersionRegistered, scope: ScopeId, i: { effectiveDate: IsoDate; proposalId: string | null; to?: ScopeDef }): VersionRegistered {
  checkForward(cur, i.effectiveDate);
  // `to` (final review I5) names the definition to restore when `previous` is not it (a monitor changed the scope since).
  if (i.to !== undefined) checkDef(scope, i.to);
  const back = i.to ?? cur.previous[scope] ?? null;
  const removed = cur.scopes[scope];
  if (back === null || removed === undefined) throw new VersionError(`no previous definition for ${scope}`);
  return child(cur, "ROLLBACK", i.proposalId, i.effectiveDate, { ...cur.scopes, [scope]: back }, { ...cur.previous, [scope]: removed }, [scope]);
}

export function monitorVersion(cur: VersionRegistered, changes: Record<ScopeId, ScopeDef>, effectiveDate: IsoDate): VersionRegistered {
  checkForward(cur, effectiveDate);
  const ids = Object.keys(changes).sort();
  if (ids.length === 0) throw new VersionError("monitorVersion needs at least one changed scope");
  const previous = { ...cur.previous };
  for (const id of ids) {
    checkDef(id, changes[id]!);
    previous[id] = cur.scopes[id] ?? null;
  }
  return child(cur, "MONITOR", null, effectiveDate, { ...cur.scopes, ...changes }, previous, ids);
}

export interface VersionIndex {
  versions: readonly VersionRegistered[];
  at(date: IsoDate): VersionRegistered;
  current(): VersionRegistered;
  ordinalOf(versionId: string): number;
}

function deepFreeze<T>(o: T): T {
  if (typeof o === "object" && o !== null) {
    for (const x of Object.values(o)) deepFreeze(x);
    Object.freeze(o);
  }
  return o;
}

/**
 * Collects the VersionRegistered records of a ledger and checks the chain: contiguous ordinals, parent links, content ids,
 * non-decreasing dates (several versions may share a date; at(date) returns the last of them) and that a version differs
 * from its parent only in its `changed` scopes. The returned versions are frozen copies.
 */
export function foldVersions(records: readonly LedgerRecord[]): VersionIndex {
  const versions: VersionRegistered[] = [];
  for (const r of records) {
    if (r.type !== "VersionRegistered") continue;
    const v = deepFreeze(structuredClone(r.payload)), prev = versions[versions.length - 1];
    const { versionId: _id, ...body } = v;
    if (v.versionId !== versionIdOf(body)) throw new VersionError(`version ${v.versionId}: id does not match its content`);
    if (prev === undefined ? v.ordinal !== 0 || v.parentId !== null : v.ordinal !== prev.ordinal + 1 || v.parentId !== prev.versionId) {
      throw new VersionError(`version ${v.versionId}: broken chain at ordinal ${v.ordinal}`);
    }
    if (prev !== undefined) {
      if (v.effectiveDate < prev.effectiveDate) throw new VersionError(`version ${v.versionId}: effectiveDate moves backwards`);
      for (const id of new Set([...Object.keys(prev.scopes), ...Object.keys(v.scopes)])) {
        if (!v.changed.includes(id) && canonicalJson(prev.scopes[id] ?? null) !== canonicalJson(v.scopes[id] ?? null)) {
          throw new VersionError(`version ${v.versionId}: scope ${id} differs from its parent but is not listed as changed`);
        }
      }
    }
    versions.push(v);
  }
  const ordinals = new Map(versions.map((v) => [v.versionId, v.ordinal]));
  return {
    versions,
    at(date) {
      let found: VersionRegistered | undefined;
      for (const v of versions) if (v.effectiveDate <= date) found = v;
      if (found === undefined) throw new VersionError(`no version in force on ${date}`);
      return found;
    },
    current() {
      const v = versions[versions.length - 1];
      if (v === undefined) throw new VersionError("no versions registered");
      return v;
    },
    ordinalOf(versionId) {
      const o = ordinals.get(versionId);
      if (o === undefined) throw new VersionError(`unknown version ${versionId}`);
      return o;
    },
  };
}

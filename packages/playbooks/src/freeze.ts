import { existsSync, readFileSync } from "node:fs";
import type { IsoDate } from "#data/types.ts";
import { FEATURE_LIBRARY_VERSION } from "#features/stock.ts";
import { playbookHash } from "#playbooks/compile.ts";
import type { Registry } from "#playbooks/registry.ts";

export interface PlaybookLock {
  schema: "playbook-lock/1"; batchId: string; batchHash: string; featureLibrary: string; stateRulesVersion: string;
  playbooks: { playbookId: string; playbookHash: string }[]; confirmedBy: string; confirmedOn: IsoDate;
}

/** Pure: builds the lock value. Writing the lock file is the explicit freeze command's job, never done here. */
export function makeLock(reg: Registry, stateRulesVersion: string, confirmedBy: string, confirmedOn: IsoDate): PlaybookLock {
  return {
    schema: "playbook-lock/1", batchId: reg.batchId, batchHash: reg.batchHash, featureLibrary: FEATURE_LIBRARY_VERSION,
    stateRulesVersion,
    playbooks: reg.entries.map((e) => ({ playbookId: e.def.id, playbookHash: e.compiled?.playbookHash ?? playbookHash(e.def) })),
    confirmedBy, confirmedOn,
  };
}

/** Names the first field that differs, in the order batchId, batchHash, featureLibrary, stateRulesVersion, playbookHash:<id>. */
export function verifyLock(lock: PlaybookLock, reg: Registry, stateRulesVersion: string): { ok: true } | { ok: false; reason: string } {
  const now = makeLock(reg, stateRulesVersion, lock.confirmedBy, lock.confirmedOn);
  if (lock.batchId !== now.batchId) return { ok: false, reason: "batchId" };
  if (lock.batchHash !== now.batchHash) return { ok: false, reason: "batchHash" };
  if (lock.featureLibrary !== now.featureLibrary) return { ok: false, reason: "featureLibrary" };
  if (lock.stateRulesVersion !== now.stateRulesVersion) return { ok: false, reason: "stateRulesVersion" };
  const locked = new Map(lock.playbooks.map((p) => [p.playbookId, p.playbookHash]));
  for (const p of now.playbooks) {
    if (locked.get(p.playbookId) !== p.playbookHash) return { ok: false, reason: `playbookHash:${p.playbookId}` };
  }
  if (lock.playbooks.length !== now.playbooks.length) return { ok: false, reason: "playbooks" };
  return { ok: true };
}

/** Null when the lock file does not exist. */
export function readLock(path: string): PlaybookLock | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as PlaybookLock;
}

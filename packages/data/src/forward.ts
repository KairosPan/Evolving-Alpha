// Shared plumbing of the M/E forward archive (design §16): instants in Asia/Shanghai, write-once commits, the
// one-capture-at-a-time lock. No network here; network calls live only in packages/data/src/sources/.
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { DataContractError, isIsoDate } from "#data/format.ts";
import { sha256Hex } from "#data/hash.ts";

const CST_OFFSET_MS = 8 * 3600 * 1000; // China has no DST

/** A capture that must not proceed; `exitCode` 1 = refused or failed, 2 = usage / not configured. */
export class CaptureError extends Error {
  readonly exitCode: 1 | 2;
  constructor(message: string, exitCode: 1 | 2 = 1) {
    super(message);
    this.exitCode = exitCode;
    this.name = "CaptureError";
  }
}

const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms of an ISO instant that names its offset explicitly (no local-time guessing). */
export function instantMs(iso: string, what = "instant"): number {
  const ms = INSTANT_RE.test(iso) ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ms)) throw new DataContractError(`${what} "${iso}" is not an ISO instant with an explicit offset`);
  return ms;
}

/** Asia/Shanghai calendar date of an epoch-ms instant. */
export function cstDate(ms: number): IsoDate {
  return new Date(ms + CST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Epoch ms of `date` HH:MM:00 Asia/Shanghai. */
export function cstMs(date: IsoDate, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+08:00`);
}

export function assertDate(date: string | undefined, what = "--date"): IsoDate {
  if (date === undefined || !isIsoDate(date)) throw new CaptureError(`${what} must be a valid YYYY-MM-DD date, got "${date ?? ""}"`, 2);
  return date;
}

/** Path of a day file relative to the store: `<tierDir>/YYYY/YYYY-MM-DD.<ext>`. */
export function dayRel(tierDir: string, date: IsoDate, ext: string): string {
  return `${tierDir}/${date.slice(0, 4)}/${date}.${ext}`;
}

/** Writes `bytes` to `rel` without ever replacing an existing file: tmp file, then link (EEXIST if present), then unlink tmp. */
function linkNew(store: string, rel: string, bytes: string): void {
  const full = join(store, rel);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = `${full}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, bytes, { flag: "wx" });
  try {
    linkSync(tmp, full); // atomic, and unlike rename it refuses to clobber
  } finally {
    unlinkSync(tmp);
  }
}

/** Committed (manifest present) dates of a tier directory, ascending. */
export function archivedDates(store: string, tierDir: string): IsoDate[] {
  const root = join(store, tierDir);
  if (!existsSync(root)) return [];
  const out: IsoDate[] = [];
  for (const year of readdirSync(root)) {
    if (year.startsWith(".")) continue;
    for (const name of readdirSync(join(root, year))) {
      const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
      if (m) out.push(m[1] as IsoDate);
    }
  }
  return out.sort();
}

export type CommitStatus = "written" | "noop";

/**
 * Commits one day write-once. The data file goes first and the manifest last, so a manifest means a committed day.
 * - Neither file exists: write both.
 * - Both exist and the stored data bytes equal `data`: no-op (nothing is touched, the old manifest stays).
 * - Both exist and differ: refuse; an archived day is never replaced.
 * - Data file without manifest (an interrupted commit): finish it if the bytes are identical, otherwise refuse.
 * - Manifest without data file: refuse (the store is damaged; inspect by hand).
 */
export function commitDay(store: string, dataRel: string, manifestRel: string, data: string, manifest: string): CommitStatus {
  const hasData = existsSync(join(store, dataRel));
  const hasManifest = existsSync(join(store, manifestRel));
  const newSha = sha256Hex(data);
  if (hasManifest && !hasData) throw new CaptureError(`${manifestRel} exists but ${dataRel} does not; the store is damaged, inspect it by hand`);
  if (hasData) {
    const oldSha = sha256Hex(readFileSync(join(store, dataRel)));
    if (oldSha !== newSha) {
      throw new CaptureError(
        `${dataRel} is already archived with different content (stored sha256 ${oldSha}, new ${newSha}); archived days are write-once, nothing was changed`,
      );
    }
    if (hasManifest) return "noop";
    linkNew(store, manifestRel, manifest);
    return "written";
  }
  linkNew(store, dataRel, data);
  linkNew(store, manifestRel, manifest);
  return "written";
}

export const LOCK_NAME = ".capture.lock";

/**
 * Runs `fn` holding `<store>/.capture.lock`, created exclusively. Captures never run in parallel (a free source
 * blacklisted parallel sessions before); a second capture is refused, not queued. A lock left by a crash must be
 * removed by hand after checking no capture is running.
 */
export async function withCaptureLock<T>(store: string, what: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(store, { recursive: true });
  const path = join(store, LOCK_NAME);
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      let holder = "";
      try {
        holder = readFileSync(path, "utf8").trim();
      } catch {
        // unreadable lock: report it anyway
      }
      throw new CaptureError(
        `another capture holds ${path} (${holder || "no details"}); captures run one at a time. If none is running, delete the lock file by hand`,
      );
    }
    throw e;
  }
  try {
    writeSync(fd, `${what} pid=${process.pid} started=${new Date().toISOString()}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}

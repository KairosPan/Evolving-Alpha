// Capture of the M/E forward archive (design §16 "M 层和 E 层的前向归档也从接入之日开始"). One capture at a time,
// one request at a time, write-once per day. The CLIs in packages/data/scripts/ are thin wrappers around these.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Code, IsoDate } from "#data/types.ts";
import { DataContractError, formatManifestJson } from "#data/format.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { loadStore } from "#data/store.ts";
import { archivedDates, assertDate, CaptureError, commitDay, cstDate, cstMs, dayRel, withCaptureLock } from "#data/forward.ts";
import type { CommitStatus } from "#data/forward.ts";
import type { M1Manifest, MinuteBar, MissingCode, MissingKind } from "#data/m1.ts";
import { formatM1Csv, M1_DIR } from "#data/m1.ts";
import type { EManifest, EventRecord } from "#data/events.ts";
import { E_DIR, formatEventsJsonl, parseEventsJsonl } from "#data/events.ts";
import { SourceFormatError, SourceRequestError, SourceUnsupportedError } from "#data/sources/http.ts";
import type { EventSource, FetchOptions, MinuteSource } from "#data/sources/types.ts";

/** M capture of day D runs on D after this time (Asia/Shanghai): the close is 15:00, plus a margin for the last bar. */
export const M_CAPTURE_EARLIEST = "15:05";
export const DEFAULT_DELAY_MS = 300;
/** Abort the whole run, writing nothing, after this many codes in a row fail (source down, blocked, or a non-trading day). */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 20;
/** Commit only if at least this share of the requested codes was captured (UNSUPPORTED and NO_BARS codes excluded). */
export const DEFAULT_MIN_COVERAGE = 0.95;
/** A full session has 240-241 one-minute bars; a code with fewer than this is recorded as TRUNCATED, not archived. */
export const DEFAULT_MIN_BARS_PER_CODE = 235;

export interface CaptureDeps {
  now?: () => number; // epoch ms
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  fetch?: FetchOptions; // passed through to the adapter
}

export interface CaptureResult {
  status: CommitStatus;
  date: IsoDate;
  rows: number;
  dataPath: string;
  manifestPath: string;
  missing: MissingCode[];
  coverage: number | null; // M only
}

const CODE_RE = /^(sh|sz|bj)\d{6}$/;
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Stock codes of the latest D1 day file on or before `date` in the same store. */
export function universeFromD1(store: string, date: IsoDate): Code[] {
  const day = archivedDates(store, "d1/bars").filter((d) => d <= date).pop();
  if (day === undefined) throw new CaptureError(`--universe needs a D1 day file on or before ${date} under ${store}/d1/bars`, 2);
  const d1 = loadStore(store, { from: day, to: day });
  return d1.codesOn(day).filter((c) => d1.security(c)?.kind === "STOCK");
}

export function parseCodes(raw: string): Code[] {
  const codes = [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => s !== ""))].sort();
  if (codes.length === 0) throw new CaptureError("--codes is empty", 2);
  for (const c of codes) if (!CODE_RE.test(c)) throw new CaptureError(`--codes: invalid code "${c}" (expected sh|sz|bj + 6 digits)`, 2);
  return codes;
}

function missKind(e: unknown): MissingKind {
  if (e instanceof SourceUnsupportedError) return "UNSUPPORTED";
  if (e instanceof SourceFormatError || e instanceof DataContractError) return "PARSE_ERROR";
  if (e instanceof SourceRequestError) return "NETWORK";
  return "OTHER"; // an adapter bug or an unclassified failure: not claimed to be the network
}

function kindSummary(missing: readonly MissingCode[]): string {
  const n = new Map<MissingKind, number>();
  for (const m of missing) n.set(m.kind, (n.get(m.kind) ?? 0) + 1);
  return [...n].sort().map(([k, v]) => `${k} ${v}`).join(", ") || "none";
}

export interface CaptureMParams {
  store: string;
  date: string;
  codes: readonly Code[];
  source: MinuteSource;
  delayMs?: number;
  maxConsecutiveFailures?: number;
  minCoverage?: number;
  minBarsPerCode?: number;
}

export async function captureM(p: CaptureMParams, deps: CaptureDeps = {}): Promise<CaptureResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const log = deps.log ?? (() => {});
  const date = assertDate(p.date);
  const delayMs = p.delayMs ?? DEFAULT_DELAY_MS;
  const breakerN = p.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const minCoverage = p.minCoverage ?? DEFAULT_MIN_COVERAGE;
  const minBars = p.minBarsPerCode ?? DEFAULT_MIN_BARS_PER_CODE;
  if (!Number.isInteger(breakerN) || breakerN < 1) throw new CaptureError(`maxConsecutiveFailures must be a positive integer, got ${breakerN}`, 2);
  if (!(minCoverage >= 0 && minCoverage <= 1)) throw new CaptureError(`minCoverage must be in [0, 1], got ${minCoverage}`, 2);
  if (!Number.isInteger(minBars) || minBars < 1) throw new CaptureError(`minBarsPerCode must be a positive integer, got ${minBars}`, 2);
  const codes = [...new Set(p.codes)].sort();
  if (codes.length === 0) throw new CaptureError("no codes to capture", 2);

  // The session must be closed, and it must still be day D: the source serves only the latest bars, so after the
  // next session opens the "latest" bars are no longer D's. Checked at the start and again right before committing.
  const clockGuard = (stage: "start" | "commit"): void => {
    const t = now();
    if (cstDate(t) !== date) {
      throw new CaptureError(
        stage === "start"
          ? `M capture of ${date} must run on ${date} (Asia/Shanghai; it is ${cstDate(t)}): the source serves only the latest bars, so a past day would be archived incomplete`
          : `capture-m ${date}: the clock passed into ${cstDate(t)} before committing; the bars may already belong to the next session, so nothing was written`,
      );
    }
    if (t < cstMs(date, M_CAPTURE_EARLIEST)) {
      throw new CaptureError(`M capture of ${date} runs after ${M_CAPTURE_EARLIEST} Asia/Shanghai, when the session is closed; an open session would be archived incomplete`);
    }
  };
  clockGuard("start");

  const dataRel = dayRel(M1_DIR, date, "csv");
  const manifestRel = dayRel(M1_DIR, date, "json");

  return withCaptureLock(p.store, `capture-m ${date}`, async () => {
    const unsupported: MissingCode[] = codes
      .filter((c) => !p.source.supports(c))
      .map((code) => ({ code, kind: "UNSUPPORTED" as const, reason: `${p.source.name} does not serve this code` }));
    const eligible = codes.filter((c) => p.source.supports(c));
    if (eligible.length === 0) throw new CaptureError(`none of the ${codes.length} codes is served by ${p.source.name}`, 2);

    const got = new Map<Code, MinuteBar[]>();
    const missed = new Map<Code, MissingCode>();
    let consecutive = 0;
    let requests = 0;

    const fetchOne = async (code: Code, breaker: boolean): Promise<void> => {
      if (requests++ > 0 && delayMs > 0) await sleep(delayMs);
      let miss: MissingCode | null = null;
      try {
        const bars = await p.source.fetchDay(code, date, deps.fetch); // awaited: never two requests at once
        if (bars.some((b) => b.code !== code)) miss = { code, kind: "PARSE_ERROR", reason: "adapter returned a bar of another code" };
        else if (bars.length === 0) miss = { code, kind: "NO_BARS", reason: `no bars for ${date}` };
        else if (bars.length < minBars) miss = { code, kind: "TRUNCATED", reason: `${bars.length} bars, fewer than ${minBars}` };
        else got.set(code, bars);
      } catch (e) {
        miss = { code, kind: missKind(e), reason: e instanceof Error ? e.message : String(e) };
      }
      if (miss === null) {
        missed.delete(code);
        consecutive = 0;
        return;
      }
      missed.set(code, miss);
      if (miss.kind === "UNSUPPORTED" || !breaker) return;
      if (++consecutive >= breakerN) {
        throw new CaptureError(
          `capture-m ${date}: circuit breaker: ${consecutive} codes in a row failed (last ${code}: ${miss.kind} ${miss.reason}); the source looks down, blocked or it is not a trading day. Aborted, nothing written`,
        );
      }
    };

    for (let i = 0; i < eligible.length; i++) {
      await fetchOne(eligible[i] as Code, true);
      if ((i + 1) % 200 === 0) log(`capture-m ${date}: ${i + 1}/${eligible.length} codes, ${missed.size} missing`);
    }
    // Second pass: retry the misses that may be transient. NO_BARS (suspended) and PARSE_ERROR (deterministic) are not
    // retried. The breaker does not apply here: the list holds only failures, so a run of them says nothing about the
    // source; the coverage floor decides.
    const retry = [...missed.values()].filter((m) => m.kind === "NETWORK" || m.kind === "TRUNCATED" || m.kind === "OTHER").map((m) => m.code);
    if (retry.length > 0) {
      log(`capture-m ${date}: second pass over ${retry.length} codes`);
      for (const code of retry) await fetchOne(code, false);
    }

    const missing = [...unsupported, ...missed.values()].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    // Suspended codes (NO_BARS) had nothing to capture, so they do not lower coverage.
    const noBars = [...missed.values()].filter((m) => m.kind === "NO_BARS").length;
    const denominator = eligible.length - noBars;
    const coverage = denominator === 0 ? 0 : got.size / denominator;
    if (got.size === 0 || coverage < minCoverage) {
      throw new CaptureError(
        `capture-m ${date}: coverage ${(coverage * 100).toFixed(1)}% (${got.size}/${denominator} codes, UNSUPPORTED and NO_BARS excluded) is below the floor ${(minCoverage * 100).toFixed(1)}%; nothing written. Missing: ${kindSummary([...missed.values()])}`,
      );
    }
    const bars = [...got.values()].flat();
    const csv = formatM1Csv(bars);
    clockGuard("commit");
    const manifest: M1Manifest = {
      schema: "m1-day/1",
      date,
      rows: bars.length,
      sha256: sha256Hex(csv),
      codes_requested: codes.length,
      codes_captured: got.size,
      coverage,
      min_coverage: minCoverage,
      min_bars_per_code: minBars,
      missing,
      source: p.source.name,
      source_version: p.source.version,
      fetched_at: new Date(now()).toISOString(),
      availability_basis: "SOURCE_LABEL_RECEIVED_AFTER_CLOSE",
      available_at_rule: "label_plus_1min",
    };
    const status = commitDay(p.store, dataRel, manifestRel, csv, formatManifestJson(manifest));
    return { status, date, rows: bars.length, dataPath: dataRel, manifestPath: manifestRel, missing, coverage };
  });
}

export function noESourceMessage(requested: string | undefined, configured: readonly string[]): string {
  if (configured.length === 0) {
    return `no E source configured${requested ? ` (requested "${requested}")` : ""}: the E-tier vendor has not been chosen yet. Add an EventSource to packages/data/src/sources/registry.ts once the user picks one.`;
  }
  return requested
    ? `unknown E source "${requested}"; configured: ${configured.join(", ")}`
    : `no E source given; pass --source <name> (configured: ${configured.join(", ")})`;
}

function withoutFirstSeen(r: EventRecord): string {
  const { firstSeenAt: _drop, ...rest } = r;
  return canonicalJson(rest);
}

export async function captureE(
  p: { store: string; date: string; sourceName: string | undefined; sources: Readonly<Record<string, EventSource>> },
  deps: CaptureDeps = {},
): Promise<CaptureResult> {
  const now = deps.now ?? Date.now;
  const source = p.sourceName === undefined ? undefined : p.sources[p.sourceName];
  if (!source) throw new CaptureError(noESourceMessage(p.sourceName, Object.keys(p.sources)), 2);
  if (!p.store) throw new CaptureError("--store <dir> is required", 2);
  const date = assertDate(p.date);
  const startMs = now();
  if (cstDate(startMs) <= date) {
    throw new CaptureError(`E capture of ${date} runs after that day has ended (Asia/Shanghai; it is ${cstDate(startMs)}), so the day partition is complete`);
  }
  const dataRel = dayRel(E_DIR, date, "jsonl");
  const manifestRel = dayRel(E_DIR, date, "json");
  return withCaptureLock(p.store, `capture-e ${date}`, async () => {
    const raw = await source.fetchDay(date, deps.fetch);
    const fetchedAt = now();
    const receipt = new Date(fetchedAt).toISOString();
    // An already archived copy of the day keeps its (earlier) firstSeenAt for records that are otherwise unchanged,
    // so an identical re-capture stays a no-op and receipt time is never moved later.
    const earlier = new Map<string, EventRecord>();
    if (existsSync(join(p.store, dataRel))) {
      for (const r of parseEventsJsonl(readFileSync(join(p.store, dataRel), "utf8"), date, dataRel)) earlier.set(r.id, r);
    }
    const stamped = raw.map((r) => {
      if (r === null || typeof r !== "object" || Array.isArray(r)) return r;
      const rec = r as Record<string, unknown>;
      if (rec.source !== source.name) throw new CaptureError(`capture-e ${date}: a record carries source ${String(rec.source)}, expected ${source.name}; nothing written`);
      return { ...rec, firstSeenAt: rec.firstSeenAt ?? receipt };
    });
    let jsonl = formatEventsJsonl(stamped, date); // validates every record and the partition
    const records = parseEventsJsonl(jsonl, date, "capture");
    for (const r of records) {
      if (Date.parse(r.availableAt) > fetchedAt) throw new CaptureError(`capture-e ${date}: record ${r.id} availableAt ${r.availableAt} is in the future; nothing written`);
      if (Date.parse(r.firstSeenAt) > fetchedAt) throw new CaptureError(`capture-e ${date}: record ${r.id} firstSeenAt ${r.firstSeenAt} is in the future; nothing written`);
    }
    if (earlier.size > 0) {
      const merged = records.map((r) => {
        const old = earlier.get(r.id);
        return old && withoutFirstSeen(old) === withoutFirstSeen(r) && Date.parse(old.firstSeenAt) < Date.parse(r.firstSeenAt) ? { ...r, firstSeenAt: old.firstSeenAt } : r;
      });
      jsonl = formatEventsJsonl(merged, date);
    }
    const manifest: EManifest = {
      schema: "e-day/1",
      date,
      rows: records.length,
      sha256: sha256Hex(jsonl),
      source: source.name,
      source_version: source.version,
      fetched_at: receipt,
      availability_basis: "VENDOR_AVAILABLE_AT_CAPTURED_NEXT_DAY",
    };
    const status = commitDay(p.store, dataRel, manifestRel, jsonl, formatManifestJson(manifest));
    return { status, date, rows: records.length, dataPath: dataRel, manifestPath: manifestRel, missing: [], coverage: null };
  });
}

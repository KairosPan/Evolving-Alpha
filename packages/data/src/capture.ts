// Capture of the M/E forward archive (design §16 "M 层和 E 层的前向归档也从接入之日开始"). One capture at a time,
// one request at a time, write-once per day. The CLIs in packages/data/scripts/ are thin wrappers around these.
import type { Code, IsoDate } from "#data/types.ts";
import { formatManifestJson } from "#data/format.ts";
import { sha256Hex } from "#data/hash.ts";
import { loadStore } from "#data/store.ts";
import { archivedDates, assertDate, CaptureError, commitDay, cstDate, cstMs, dayRel, withCaptureLock } from "#data/forward.ts";
import type { CommitStatus } from "#data/forward.ts";
import type { M1Manifest, MinuteBar } from "#data/m1.ts";
import { formatM1Csv, M1_DIR } from "#data/m1.ts";
import type { EManifest } from "#data/events.ts";
import { E_DIR, formatEventsJsonl } from "#data/events.ts";
import type { EventSource, FetchOptions, MinuteSource } from "#data/sources/types.ts";

/** M capture of day D runs on D after this time (Asia/Shanghai): the close is 15:00, plus a margin for the last bar. */
export const M_CAPTURE_EARLIEST = "15:05";
export const DEFAULT_DELAY_MS = 300;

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
  missing: { code: Code; reason: string }[];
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

export async function captureM(
  p: { store: string; date: string; codes: readonly Code[]; source: MinuteSource; delayMs?: number },
  deps: CaptureDeps = {},
): Promise<CaptureResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const log = deps.log ?? (() => {});
  const date = assertDate(p.date);
  const codes = [...new Set(p.codes)].sort();
  if (codes.length === 0) throw new CaptureError("no codes to capture", 2);
  const startMs = now();
  if (cstDate(startMs) !== date) {
    throw new CaptureError(
      `M capture of ${date} must run on ${date} (Asia/Shanghai; it is ${cstDate(startMs)}): the source serves only the latest bars, so a past day would be archived incomplete`,
    );
  }
  if (startMs < cstMs(date, M_CAPTURE_EARLIEST)) {
    throw new CaptureError(`M capture of ${date} runs after ${M_CAPTURE_EARLIEST} Asia/Shanghai, when the session is closed; an open session would be archived incomplete`);
  }
  const dataRel = dayRel(M1_DIR, date, "csv");
  const manifestRel = dayRel(M1_DIR, date, "json");

  return withCaptureLock(p.store, `capture-m ${date}`, async () => {
    const bars: MinuteBar[] = [];
    const missing: { code: Code; reason: string }[] = [];
    let captured = 0;
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i] as Code;
      if (i > 0 && (p.delayMs ?? DEFAULT_DELAY_MS) > 0) await sleep(p.delayMs ?? DEFAULT_DELAY_MS);
      try {
        const got = await p.source.fetchDay(code, date, deps.fetch); // awaited: never two requests at once
        if (got.length === 0) {
          missing.push({ code, reason: `no bars for ${date}` });
        } else {
          for (const b of got) if (b.code !== code) throw new Error(`adapter returned a bar of ${b.code}`);
          bars.push(...got);
          captured++;
        }
      } catch (e) {
        missing.push({ code, reason: e instanceof Error ? e.message : String(e) });
      }
      if ((i + 1) % 200 === 0) log(`capture-m ${date}: ${i + 1}/${codes.length} codes, ${missing.length} missing`);
    }
    if (bars.length === 0) {
      throw new CaptureError(
        `capture-m ${date}: no bars from ${p.source.name} for any of ${codes.length} codes (not a trading day, or the source is unreachable); nothing written. First failure: ${missing[0]?.code} ${missing[0]?.reason}`,
      );
    }
    const csv = formatM1Csv(bars);
    const manifest: M1Manifest = {
      schema: "m1-day/1",
      date,
      rows: bars.length,
      sha256: sha256Hex(csv),
      codes_requested: codes.length,
      codes_captured: captured,
      missing,
      source: p.source.name,
      source_version: p.source.version,
      fetched_at: new Date(now()).toISOString(),
      availability_basis: "LIVE_RECEIPT",
      available_at_rule: "label_plus_1min",
    };
    const status = commitDay(p.store, dataRel, manifestRel, csv, formatManifestJson(manifest));
    return { status, date, rows: bars.length, dataPath: dataRel, manifestPath: manifestRel, missing };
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
    for (const r of raw) {
      const src = (r as { source?: unknown } | null)?.source;
      if (src !== source.name) throw new CaptureError(`capture-e ${date}: a record carries source ${String(src)}, expected ${source.name}; nothing written`);
    }
    const jsonl = formatEventsJsonl(raw, date); // validates every record and the partition
    const fetchedAt = now();
    for (const r of raw as { id: string; availableAt: string }[]) {
      if (Date.parse(r.availableAt) > fetchedAt) throw new CaptureError(`capture-e ${date}: record ${r.id} availableAt ${r.availableAt} is in the future; nothing written`);
    }
    const manifest: EManifest = {
      schema: "e-day/1",
      date,
      rows: raw.length,
      sha256: sha256Hex(jsonl),
      source: source.name,
      source_version: source.version,
      fetched_at: new Date(fetchedAt).toISOString(),
      availability_basis: "LIVE_RECEIPT",
    };
    const status = commitDay(p.store, dataRel, manifestRel, jsonl, formatManifestJson(manifest));
    return { status, date, rows: raw.length, dataPath: dataRel, manifestPath: manifestRel, missing: [] };
  });
}

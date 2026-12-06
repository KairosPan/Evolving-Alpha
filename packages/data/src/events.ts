// E tier (announcements and catalysts) of the forward archive, design §16. Layout, one file per day:
//   <store>/e/events/YYYY/YYYY-MM-DD.jsonl  one canonical-JSON record per line (contracts/e-event.schema.json)
//   <store>/e/events/YYYY/YYYY-MM-DD.json   manifest (contracts/e-day-manifest.schema.json), written last
// The partition is the Asia/Shanghai date of each record's availableAt; lines are sorted by availableAt, then id.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Code, IsoDate } from "#data/types.ts";
import { DataContractError } from "#data/format.ts";
import { FutureDataAccessError } from "#data/as-of-view.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { cstDate, dayRel, instantMs } from "#data/forward.ts";

export const E_DIR = "e/events";

export interface EventRecord {
  schema: "e-event/1";
  id: string; // unique within the source
  source: string;
  kind: string; // e.g. "announcement", "news"; the source's own vocabulary
  title?: string;
  text?: string; // the original text, or
  ref?: { uri: string; sha256?: string }; // a reference to the original (at least one of text / ref)
  codes: Code[];
  availableAt: string; // ISO instant with explicit offset: when the vendor says the event became public
  firstSeenAt: string; // ISO instant: when this archive first received it (receipt time)
  themeSnapshotVersion: string | null; // version of the theme-member snapshot the codes were mapped with; null = none
}

export interface EManifest {
  schema: "e-day/1";
  date: IsoDate;
  rows: number;
  sha256: string;
  source: string;
  source_version: string;
  fetched_at: string;
  availability_basis: "VENDOR_AVAILABLE_AT_CAPTURED_NEXT_DAY";
}

function compile(file: string) {
  return new Ajv2020({ allErrors: true }).compile(JSON.parse(readFileSync(new URL(`../../../contracts/${file}`, import.meta.url), "utf8")));
}
const validateRecord = compile("e-event.schema.json");
const validateManifest = compile("e-day-manifest.schema.json");

function schemaWhy(errors: { instancePath: string; message?: string }[] | null | undefined): string {
  return (errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
}

/** Validates one record against the contract and the day partition; returns it typed. */
export function checkEventRecord(obj: unknown, date: IsoDate, where: string): EventRecord {
  if (!validateRecord(obj)) throw new DataContractError(`${where}: record violates e-event schema: ${schemaWhy(validateRecord.errors)}`);
  const r = obj as EventRecord;
  const ms = instantMs(r.availableAt, `${where} availableAt`);
  if (cstDate(ms) !== date) throw new DataContractError(`${where}: availableAt ${r.availableAt} is not on ${date} (Asia/Shanghai)`);
  return r;
}

function cmpRecord(a: EventRecord, b: EventRecord): number {
  const d = instantMs(a.availableAt) - instantMs(b.availableAt);
  return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Canonical bytes of a day: validated, sorted by availableAt then id, ids unique. */
export function formatEventsJsonl(records: readonly unknown[], date: IsoDate): string {
  const checked = records.map((r, i) => checkEventRecord(r, date, `event[${i}]`)).sort(cmpRecord);
  const ids = new Set<string>();
  for (const r of checked) {
    if (ids.has(r.id)) throw new DataContractError(`event ${r.id}: duplicate id on ${date}`);
    ids.add(r.id);
  }
  return checked.map((r) => `${canonicalJson(r)}\n`).join("");
}

export function parseEventsJsonl(text: string, date: IsoDate, file: string): EventRecord[] {
  if (text.includes("\r")) throw new DataContractError(`${file}:1: carriage return found; lines must end with \\n`);
  if (text !== "" && !text.endsWith("\n")) throw new DataContractError(`${file}: missing trailing newline`);
  const lines = text === "" ? [] : text.slice(0, -1).split("\n");
  const out: EventRecord[] = [];
  lines.forEach((line, i) => {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      throw new DataContractError(`${file}:${i + 1}: invalid JSON (${(e as Error).message})`);
    }
    const r = checkEventRecord(obj, date, `${file}:${i + 1}`);
    if (canonicalJson(r) !== line) throw new DataContractError(`${file}:${i + 1}: line is not canonical JSON`);
    const prev = out[out.length - 1];
    if (prev && cmpRecord(prev, r) >= 0) throw new DataContractError(`${file}:${i + 1}: lines must be sorted by availableAt then id, ids unique`);
    out.push(r);
  });
  return out;
}

export function parseEManifest(text: string, file: string): EManifest {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new DataContractError(`${file}: invalid JSON (${(e as Error).message})`);
  }
  if (!validateManifest(obj)) throw new DataContractError(`${file}: manifest violates e-day schema: ${schemaWhy(validateManifest.errors)}`);
  return obj as EManifest;
}

export interface EDay {
  date: IsoDate;
  manifest: EManifest;
  records: EventRecord[];
}

/** Loads and validates one archived day; undefined if the day was not captured (no manifest). */
export function loadEventsDay(store: string, date: IsoDate): EDay | undefined {
  const dataRel = dayRel(E_DIR, date, "jsonl");
  const jsonRel = dayRel(E_DIR, date, "json");
  if (!existsSync(join(store, jsonRel))) return undefined;
  const manifest = parseEManifest(readFileSync(join(store, jsonRel), "utf8"), jsonRel);
  if (manifest.date !== date) throw new DataContractError(`${jsonRel}: manifest date ${manifest.date} does not match file date ${date}`);
  if (!existsSync(join(store, dataRel))) throw new DataContractError(`${dataRel}: file not found`);
  const bytes = readFileSync(join(store, dataRel));
  const digest = sha256Hex(bytes);
  if (digest !== manifest.sha256) throw new DataContractError(`${jsonRel}: sha256 ${manifest.sha256} does not match ${dataRel} (${digest})`);
  const records = parseEventsJsonl(bytes.toString("utf8"), date, dataRel);
  if (records.length !== manifest.rows) throw new DataContractError(`${jsonRel}: rows ${manifest.rows} does not match ${dataRel} (${records.length} rows)`);
  const fetchedMs = instantMs(manifest.fetched_at, `${jsonRel} fetched_at`);
  for (const r of records) {
    if (r.source !== manifest.source) throw new DataContractError(`${dataRel}: record ${r.id} source ${r.source} is not the manifest source ${manifest.source}`);
    if (instantMs(r.availableAt) > fetchedMs) throw new DataContractError(`${dataRel}: record ${r.id} availableAt ${r.availableAt} is after fetched_at ${manifest.fetched_at}`);
    if (instantMs(r.firstSeenAt, `${dataRel} ${r.id} firstSeenAt`) > fetchedMs) {
      throw new DataContractError(`${dataRel}: record ${r.id} firstSeenAt ${r.firstSeenAt} is after fetched_at ${manifest.fetched_at}`);
    }
  }
  return { date, manifest, records };
}

/** The instant a record becomes usable: the later of the vendor's availableAt and the archive's receipt (firstSeenAt). */
export function usableAtMs(r: EventRecord): number {
  return Math.max(instantMs(r.availableAt), instantMs(r.firstSeenAt));
}

export interface EventsAsOfView {
  readonly asOf: string;
  /**
   * Records of `date` (the availableAt partition) usable at asOf, i.e. max(availableAt, firstSeenAt) <= asOf; undefined
   * when the day was not archived. Throws for a later date.
   */
  events(date: IsoDate): EventRecord[] | undefined;
}

/**
 * A read-only window on the E archive that cannot see a record before max(availableAt, firstSeenAt). The vendor's
 * availableAt alone is never trusted: a record is not usable before the archive had it, certified source or not.
 */
export function eventsAsOf(store: string, asOf: string): EventsAsOfView {
  const asOfMs = instantMs(asOf, "asOf");
  const asOfDate = cstDate(asOfMs);
  return {
    asOf,
    events(date) {
      if (date > asOfDate) throw new FutureDataAccessError(`events of ${date} are after asOf ${asOf}`);
      return loadEventsDay(store, date)?.records.filter((r) => usableAtMs(r) <= asOfMs);
    },
  };
}

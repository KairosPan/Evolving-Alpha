import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import { LedgerValidationError, validateEvent } from "#ledger/schemas.ts";

export { LedgerValidationError, validateEvent };
export class LedgerIntegrityError extends Error {}
export class LedgerExistsError extends Error {}

export const GENESIS_HASH = "0".repeat(64);

function chainHash(prevHash: string, seq: number, event: LedgerEvent): string {
  return sha256Hex(prevHash + canonicalJson({ seq, type: event.type, payload: event.payload }));
}

export class LedgerWriter {
  readonly #path: string;
  readonly #fd: number;
  #seq: number;
  #head: string;
  #open = true;

  private constructor(path: string, fd: number, prevHash: string, firstSeq: number) {
    this.#path = path;
    this.#fd = fd;
    this.#head = prevHash;
    this.#seq = firstSeq - 1;
  }

  /**
   * Opens `path + ".tmp"` for writing; the ledger only appears at `path` on commit().
   * `opts` continues a chain from an earlier segment: the first record gets `prevHash` and `seq = firstSeq`.
   */
  static create(path: string, opts?: { prevHash: string; firstSeq: number }): LedgerWriter {
    if (existsSync(path)) throw new LedgerExistsError(`ledger already exists: ${path}`);
    const prevHash = opts?.prevHash ?? GENESIS_HASH, firstSeq = opts?.firstSeq ?? 1;
    if (!/^[0-9a-f]{64}$/.test(prevHash)) throw new Error(`invalid prevHash: ${prevHash}`);
    if (!Number.isInteger(firstSeq) || firstSeq < 1) throw new Error(`invalid firstSeq: ${firstSeq}`);
    return new LedgerWriter(path, openSync(path + ".tmp", "w"), prevHash, firstSeq);
  }

  get head(): string {
    return this.#head;
  }

  append(event: LedgerEvent): LedgerRecord {
    if (!this.#open) throw new Error("ledger writer is closed");
    validateEvent(event);
    const seq = this.#seq + 1;
    const hash = chainHash(this.#head, seq, event);
    const record = { type: event.type, payload: structuredClone(event.payload), seq, prevHash: this.#head, hash } as LedgerRecord;
    writeSync(this.#fd, canonicalJson(record) + "\n");
    this.#seq = seq;
    this.#head = hash;
    return record;
  }

  commit(): void {
    if (!this.#open) throw new Error("ledger writer is closed");
    if (existsSync(this.#path)) throw new LedgerExistsError(`ledger already exists: ${this.#path}`);
    fsyncSync(this.#fd);
    closeSync(this.#fd);
    this.#open = false;
    renameSync(this.#path + ".tmp", this.#path);
  }

  abort(): void {
    if (this.#open) {
      closeSync(this.#fd);
      this.#open = false;
    }
    rmSync(this.#path + ".tmp", { force: true });
  }
}

export function readLedger(path: string): LedgerRecord[] {
  return readChain(path, GENESIS_HASH, 1);
}

function readChain(path: string, startHash: string, firstSeq: number): LedgerRecord[] {
  const text = readFileSync(path, "utf8");
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new LedgerIntegrityError(`ledger ${path}: truncated final line`);
  const records: LedgerRecord[] = [];
  let prev = startHash;
  for (const [i, line] of text.slice(0, -1).split("\n").entries()) {
    const seq = firstSeq + i;
    const fail = (why: string): never => {
      throw new LedgerIntegrityError(`ledger ${path}: seq ${seq}: ${why}`);
    };
    let rec: LedgerRecord;
    try {
      rec = JSON.parse(line) as LedgerRecord;
    } catch {
      return fail("unparseable line");
    }
    if (rec === null || typeof rec !== "object") return fail("record is not an object");
    const keys = Object.keys(rec).sort().join(",");
    if (keys !== "hash,payload,prevHash,seq,type") return fail(`unexpected record keys: ${keys}`);
    if (rec.seq !== seq) return fail(`expected seq ${seq}, got ${rec.seq}`);
    if (rec.prevHash !== prev) return fail("prevHash does not match the previous record");
    if (rec.hash !== chainHash(prev, seq, rec)) return fail("hash mismatch");
    try {
      validateEvent({ type: rec.type, payload: rec.payload } as LedgerEvent);
    } catch (e) {
      if (e instanceof LedgerValidationError) return fail(e.message);
      throw e;
    }
    if (canonicalJson(rec) !== line) return fail("line is not canonical");
    records.push(rec);
    prev = rec.hash;
  }
  return records;
}

const SEGMENT_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function segmentPath(dir: string, date: IsoDate): string {
  return join(dir, `${date}.jsonl`);
}

/** Reads every `<date>.jsonl` segment of `dir` in date order as one chain; a broken link names the offending file. A missing directory reads as an empty ledger. */
export function readSegments(dir: string): { records: LedgerRecord[]; segments: { date: IsoDate; path: string; head: string }[] } {
  if (!existsSync(dir)) return { records: [], segments: [] };
  const files = readdirSync(dir).map((f) => SEGMENT_FILE.exec(f)).filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => (a[1]! < b[1]! ? -1 : 1));
  const records: LedgerRecord[] = [];
  const segments: { date: IsoDate; path: string; head: string }[] = [];
  let head = GENESIS_HASH, nextSeq = 1;
  for (const m of files) {
    const path = join(dir, m[0]);
    const recs = readChain(path, head, nextSeq);
    if (recs.length === 0) throw new LedgerIntegrityError(`ledger segment ${path}: empty segment`);
    head = recs[recs.length - 1]!.hash;
    nextSeq += recs.length;
    records.push(...recs);
    segments.push({ date: m[1]!, path, head });
  }
  return { records, segments };
}

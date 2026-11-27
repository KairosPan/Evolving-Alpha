import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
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
  #seq = 0;
  #head = GENESIS_HASH;
  #open = true;

  private constructor(path: string, fd: number) {
    this.#path = path;
    this.#fd = fd;
  }

  /** Opens `path + ".tmp"` for writing; the ledger only appears at `path` on commit(). */
  static create(path: string): LedgerWriter {
    if (existsSync(path)) throw new LedgerExistsError(`ledger already exists: ${path}`);
    return new LedgerWriter(path, openSync(path + ".tmp", "w"));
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
  const text = readFileSync(path, "utf8");
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new LedgerIntegrityError(`ledger ${path}: truncated final line`);
  const records: LedgerRecord[] = [];
  let prev = GENESIS_HASH;
  for (const [i, line] of text.slice(0, -1).split("\n").entries()) {
    const seq = i + 1;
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

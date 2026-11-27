// Full recomputation check (design §12): every runner segment is recomputed with stepDay from the records before it and
// the ports of its date, encoded as the ledger writer encodes it, and compared byte for byte with the file. The genesis
// segment and manual freeze segments are not recomputed; they are checked as links of the hash chain.
import { readFileSync } from "node:fs";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { GENESIS_HASH, LedgerIntegrityError, chainHash, readChain, segmentFiles } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { stepDay } from "#evolution/step-day.ts";
import type { Ports } from "#evolution/step-day.ts";

/** The records and file text the ledger writer produces for `events` continuing from `prevHash` at `firstSeq`. */
export function encodeSegment(events: readonly LedgerEvent[], prevHash: string, firstSeq: number): { records: LedgerRecord[]; text: string } {
  const records: LedgerRecord[] = [];
  let head = prevHash, seq = firstSeq;
  for (const e of events) {
    const hash = chainHash(head, seq, e);
    records.push({ type: e.type, payload: structuredClone(e.payload), seq, prevHash: head, hash } as LedgerRecord);
    head = hash;
    seq += 1;
  }
  return { records, text: records.map((r) => canonicalJson(r) + "\n").join("") };
}

/**
 * `dir` holds the segments (`<date>.jsonl`, `<date>.manual-<n>.jsonl`). The first segment is the genesis. firstMismatch is
 * the date of the first segment that differs from its recomputation or breaks the chain.
 */
export function verifyEvolution(dir: string, config: EvolutionConfig, ports: (date: IsoDate) => Ports): { ok: boolean; firstMismatch: IsoDate | null } {
  const records: LedgerRecord[] = [];
  let head = GENESIS_HASH, nextSeq = 1;
  const files = segmentFiles(dir);
  for (const [k, seg] of files.entries()) {
    if (k === 0 || seg.manual !== null) {
      let recs: LedgerRecord[];
      try {
        recs = readChain(seg.path, head, nextSeq);
      } catch (e) {
        if (e instanceof LedgerIntegrityError) return { ok: false, firstMismatch: seg.date };
        throw e;
      }
      if (recs.length === 0) return { ok: false, firstMismatch: seg.date };
      if (k === 0 && !recs.some((r) => r.type === "VersionRegistered" && r.payload.reason === "GENESIS")) return { ok: false, firstMismatch: seg.date };
      if (seg.manual !== null && recs.some((r) => r.type !== "EvolutionFrozen" || r.payload.cause !== "MANUAL")) return { ok: false, firstMismatch: seg.date };
      records.push(...recs);
    } else {
      const want = encodeSegment(stepDay(records, seg.date, config, ports(seg.date)), head, nextSeq);
      if (readFileSync(seg.path, "utf8") !== want.text) return { ok: false, firstMismatch: seg.date };
      records.push(...want.records);
    }
    head = records[records.length - 1]!.hash;
    nextSeq = records[records.length - 1]!.seq + 1;
  }
  return { ok: files.length > 0, firstMismatch: null };
}

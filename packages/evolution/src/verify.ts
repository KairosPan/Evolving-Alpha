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

export type MismatchReason = "DATA_DRIFT" | "LOGIC" | "CHAIN" | "G1_ARCHIVE";
export interface VerifyResult { ok: boolean; firstMismatch: IsoDate | null; reason: MismatchReason | null }

class NoSealedReplay extends Error {}

/** Proposals whose sealed access the segment text records. */
function sealedIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes(`"type":"SealedAccessed"`)) continue;
    const r = JSON.parse(line) as LedgerRecord;
    if (r.type === "SealedAccessed") out.add(r.payload.proposalId);
  }
  return out;
}

/**
 * `dir` holds the segments (`<date>.jsonl`, `<date>.manual-<n>.jsonl`). The first segment is the genesis. For a runner
 * segment, the recorded SegmentStarted.datasetHash is compared first with the ports' (a difference is DATA_DRIFT: the
 * store changed, not the logic), then the segment is recomputed and compared byte for byte (LOGIC). Sealed data is never
 * replayed: G1 evidence comes only from `ports.g1Archive`, checked by the recomputed G1_EVIDENCE notice; a missing
 * archive is G1_ARCHIVE. firstMismatch is the date of the first failing segment.
 */
export function verifyEvolution(dir: string, config: EvolutionConfig, ports: (date: IsoDate) => Ports): VerifyResult {
  const records: LedgerRecord[] = [];
  let head = GENESIS_HASH, nextSeq = 1;
  const files = segmentFiles(dir);
  const bad = (date: IsoDate, reason: MismatchReason): VerifyResult => ({ ok: false, firstMismatch: date, reason });
  for (const [k, seg] of files.entries()) {
    if (k === 0 || seg.manual !== null) {
      let recs: LedgerRecord[];
      try {
        recs = readChain(seg.path, head, nextSeq);
      } catch (e) {
        if (e instanceof LedgerIntegrityError) return bad(seg.date, "CHAIN");
        throw e;
      }
      if (recs.length === 0) return bad(seg.date, "CHAIN");
      if (k === 0 && !recs.some((r) => r.type === "VersionRegistered" && r.payload.reason === "GENESIS")) return bad(seg.date, "CHAIN");
      if (seg.manual !== null && recs.some((r) => r.type !== "EvolutionFrozen" || r.payload.cause !== "MANUAL" || r.payload.date !== seg.date)) {
        return bad(seg.date, "CHAIN");
      }
      records.push(...recs);
    } else {
      const text = readFileSync(seg.path, "utf8");
      let first: LedgerRecord;
      try {
        first = JSON.parse(text.slice(0, text.indexOf("\n"))) as LedgerRecord;
      } catch {
        return bad(seg.date, "CHAIN");
      }
      if (first.type !== "SegmentStarted" || first.payload.date !== seg.date) return bad(seg.date, "CHAIN");
      const p = ports(seg.date);
      if (p.datasetHash !== first.payload.datasetHash) return bad(seg.date, "DATA_DRIFT");
      let missingArchive = false;
      const archived = (proposal: { proposalId: string }) => {
        const ev = p.g1Archive?.(proposal.proposalId) ?? null;
        if (ev === null) {
          missingArchive = sealedIn(text).has(proposal.proposalId);
          throw new NoSealedReplay(proposal.proposalId);
        }
        return ev;
      };
      // Every kind of G1 evidence (activation, local, global) comes from the archive; nothing is replayed.
      const replay: Ports["replay"] = { activationEvidence: archived, localEvidence: archived, globalEvidence: archived };
      let events: LedgerEvent[];
      try {
        events = stepDay(records, seg.date, config, { ...p, replay });
      } catch (e) {
        if (e instanceof NoSealedReplay) return bad(seg.date, missingArchive ? "G1_ARCHIVE" : "LOGIC");
        throw e;
      }
      const want = encodeSegment(events, head, nextSeq);
      if (text !== want.text) return bad(seg.date, "LOGIC");
      records.push(...want.records);
    }
    head = records[records.length - 1]!.hash;
    nextSeq = records[records.length - 1]!.seq + 1;
  }
  return { ok: files.length > 0, firstMismatch: null, reason: null };
}

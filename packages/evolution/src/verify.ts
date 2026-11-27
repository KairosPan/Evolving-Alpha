// Full recomputation check (design §12): every runner segment is recomputed with stepDay from the records before it and
// the ports of its date, encoded as the ledger writer encodes it, and compared byte for byte with the file. The genesis
// segment and manual segments (freezes, human proposals) are not recomputed; they are checked as links of the hash chain.
import { readFileSync } from "node:fs";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { GENESIS_HASH, LedgerIntegrityError, chainHash, readChain, segmentFiles } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { HUMAN_PROPOSAL, stepDay } from "#evolution/step-day.ts";
import { PROPOSER_PIN, PROPOSER_REFUSALS, parsePin } from "#evolution/proposer.ts";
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

export type MismatchReason = "DATA_DRIFT" | "LOGIC" | "CHAIN" | "G1_ARCHIVE" | "LLM_RECORDING";
export interface VerifyResult { ok: boolean; firstMismatch: IsoDate | null; reason: MismatchReason | null }

class NoSealedReplay extends Error {}
class MissingRecording extends Error {}

/** Input hashes of the LLM runs the segment text records, and whether it holds any proposer notice or run. */
function llmRunsIn(text: string): { hashes: Set<string>; any: boolean } {
  const hashes = new Set<string>();
  let any = false;
  for (const line of text.split("\n")) {
    if (line.includes(`"type":"LlmRunRecorded"`)) {
      const r = JSON.parse(line) as LedgerRecord;
      if (r.type === "LlmRunRecorded") hashes.add(r.payload.inputHash);
      any = true;
    } else if (line.includes(`"type":"Notice"`) && line.includes(`"code":"PROPOSER_`)) {
      any = true;
    }
  }
  return { hashes, any };
}

/** The runner's refusal notices (PROPOSER_REFUSALS) the segment text records, by input hash. */
function refusalsIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line.includes(`"type":"Notice"`)) continue;
    const r = JSON.parse(line) as LedgerRecord;
    if (r.type === "Notice" && PROPOSER_REFUSALS.has(r.payload.code)) out.set(r.payload.text, r.payload.code);
  }
  return out;
}

/**
 * A manual segment holds only what was written between two runner days: manual freezes of its date, a proposer pin, or a
 * human proposal (a HUMAN_PROPOSAL notice naming who, then its ProposalSubmitted with source HUMAN, submitted for a later day).
 */
function manualOk(recs: readonly LedgerRecord[], date: IsoDate): boolean {
  if (recs.every((r) => r.type === "EvolutionFrozen" && r.payload.cause === "MANUAL" && r.payload.date === date)) return true;
  // A proposer pin (daily's first pin, or `repin`): one well-formed PROPOSER_PIN notice taking effect on a later day.
  const only = recs.length === 1 ? recs[0]! : null;
  if (only?.type === "Notice" && only.payload.code === PROPOSER_PIN && only.payload.date === date) {
    const pin = parsePin(only.payload.text);
    return pin !== null && pin.effectiveFrom > date;
  }
  const [n, sub, ...rest] = recs;
  return rest.length === 0 && n?.type === "Notice" && n.payload.code === HUMAN_PROPOSAL && n.payload.date === date
    && sub?.type === "ProposalSubmitted" && sub.payload.proposal.source === "HUMAN" && sub.payload.proposal.submittedOn > date;
}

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
 * `dir` holds the segments (`<date>.jsonl`, `<date>.agent.jsonl`, `<date>.manual-<n>.jsonl`); only the `<date>.jsonl` ones are replayed, the others are chain-read. The first segment is the genesis. For a runner
 * segment, the recorded SegmentStarted.datasetHash is compared first with the ports' (a difference is DATA_DRIFT: the
 * store changed, not the logic), then the segment is recomputed and compared byte for byte (LOGIC). Sealed data is never
 * replayed: G1 evidence comes only from `ports.g1Archive`, checked by the recomputed G1_EVIDENCE notice; a missing
 * archive is G1_ARCHIVE. LLM proposer runs come only from `ports.proposer`'s recordings: a segment that recorded a run whose
 * recording is gone, or any proposer event without a proposer port, is LLM_RECORDING. firstMismatch is the date of the
 * first failing segment. `ports` gets the records before the segment (e.g. for the proposer pin in force on its date).
 */
export function verifyEvolution(dir: string, config: EvolutionConfig, ports: (date: IsoDate, records: readonly LedgerRecord[]) => Ports): VerifyResult {
  const records: LedgerRecord[] = [];
  let head = GENESIS_HASH, nextSeq = 1;
  const files = segmentFiles(dir);
  const bad = (date: IsoDate, reason: MismatchReason): VerifyResult => ({ ok: false, firstMismatch: date, reason });
  for (const [k, seg] of files.entries()) {
    if (k === 0 || seg.kind !== "main") {
      let recs: LedgerRecord[];
      try {
        recs = readChain(seg.path, head, nextSeq);
      } catch (e) {
        if (e instanceof LedgerIntegrityError) return bad(seg.date, "CHAIN");
        throw e;
      }
      if (recs.length === 0) return bad(seg.date, "CHAIN");
      if (k === 0 && !recs.some((r) => r.type === "VersionRegistered" && r.payload.reason === "GENESIS")) return bad(seg.date, "CHAIN");
      if (seg.kind === "manual" && !manualOk(recs, seg.date)) return bad(seg.date, "CHAIN");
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
      // The ports of the day may depend on the ledger before it (the proposer pin in force).
      const p = ports(seg.date, records);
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
      // LLM recordings are read-only inputs: a day that recorded a run re-reads that recording (missing: LLM_RECORDING); a
      // day that found none finds none again, even if a recording of the same input was made later.
      const runs = llmRunsIn(text);
      if (runs.any && p.proposer === undefined) return bad(seg.date, "LLM_RECORDING");
      const proposerSetup = p.proposer;
      // A refusal is the runner's circumstance on the day (no key, no price, budget, worker refusal), not data: it is read
      // back from the segment, and stepDay accepts only the known codes, after a lookup that found nothing.
      const refused = refusalsIn(text);
      const proposer: Ports["proposer"] = proposerSetup === undefined ? undefined : {
        ...proposerSetup,
        refusal: (inputHash) => refused.get(inputHash) ?? null,
        port: {
          lookup(inputHash, input) {
            if (!runs.hashes.has(inputHash)) return null;
            const found = proposerSetup.port.lookup(inputHash, input);
            if (found === null) throw new MissingRecording(inputHash);
            return found;
          },
        },
      };
      let events: LedgerEvent[];
      try {
        events = stepDay(records, seg.date, config, { ...p, replay, proposer });
      } catch (e) {
        if (e instanceof NoSealedReplay) return bad(seg.date, missingArchive ? "G1_ARCHIVE" : "LOGIC");
        if (e instanceof MissingRecording) return bad(seg.date, "LLM_RECORDING");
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

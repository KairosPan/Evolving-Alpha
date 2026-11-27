// Full recomputation check (design §12): every runner segment is recomputed with stepDay from the records before it and
// the ports of its date, and every agent segment with stepAgentPhase (E5 Task 7), encoded as the ledger writer encodes it,
// and compared byte for byte with the file. The genesis segment and manual segments (freezes, human proposals, pins) are
// not recomputed; they are checked as links of the hash chain.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { GENESIS_HASH, LedgerIntegrityError, chainHash, readChain, segmentFiles } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord } from "#ledger/types.ts";
import type { EvolutionConfig } from "#evolution/config.ts";
import { HUMAN_PROPOSAL, stepDay } from "#evolution/step-day.ts";
import { AGENT_UNAVAILABLE, AgentPhaseError, agentPhaseNeeded, stepAgentPhase } from "#evolution/agent-phase.ts";
import type { AgentPhasePorts, AgentSkip, AgentWho } from "#evolution/agent-phase.ts";
import { AgentPortError } from "#evolution/agent-port.ts";
import { AgentSnapshotError, snapshotHash as hashOfSnapshot } from "#evolution/agent-snapshot.ts";
import type { AgentPort } from "#evolution/agent-port.ts";
import type { AgentSnapshot } from "#evolution/agent-snapshot.ts";
import { PROPOSER_PIN, PROPOSER_REFUSALS, parsePin } from "#evolution/proposer.ts";
import { AGENT_ARCHIVE_REVIEWS, AGENT_ARCHIVE_UNAVAILABLE } from "#evolution/agent-gates.ts";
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

export type MismatchReason = "DATA_DRIFT" | "LOGIC" | "CHAIN" | "G1_ARCHIVE" | "LLM_RECORDING" | "AGENT_RECORDING" | "AGENT_SNAPSHOT";
export interface VerifyResult { ok: boolean; firstMismatch: IsoDate | null; reason: MismatchReason | null }

class NoSealedReplay extends Error {}
class MissingRecording extends Error {}
class MissingAgentRecording extends Error {}
class BadAgentSnapshot extends Error {}

const whoKey = (w: AgentWho): string => `${w.role}|${w.agentConfigHash}|${w.proposalId ?? ""}`;

/**
 * What an agent segment's text says about its agents: the recording paths of the runs it recorded (LlmRunRecorded of role
 * AGENT), and, per agent, the runner's refusal (an AgentUnavailable whose reason is a circumstance — NO_CREDENTIAL, BUDGET,
 * ERROR — with the detail of its AGENT_UNAVAILABLE notice, if any).
 */
function agentSegmentFacts(text: string): { recordings: Set<string>; skips: Map<string, AgentSkip> } {
  const recordings = new Set<string>(), skips = new Map<string, AgentSkip>(), details = new Map<string, string | null>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const r = JSON.parse(line) as LedgerRecord;
    if (r.type === "LlmRunRecorded" && r.payload.role === "AGENT") recordings.add(r.payload.recording);
    else if (r.type === "AgentUnavailable" && (r.payload.reason === "NO_CREDENTIAL" || r.payload.reason === "BUDGET" || r.payload.reason === "ERROR")) {
      skips.set(whoKey(r.payload), { reason: r.payload.reason, detail: null });
    } else if (r.type === "Notice" && r.payload.code === AGENT_UNAVAILABLE) {
      const n = JSON.parse(r.payload.text) as AgentWho & { detail: string | null };
      details.set(whoKey(n), n.detail);
    }
  }
  for (const [k, s] of skips) s.detail = details.get(k) ?? null;
  return { recordings, skips };
}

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
 * An `agent-g1 --live` segment (E5 Task 9): an AGENT_ARCHIVE_REVIEWS notice of its date, then one or more archive runs of
 * that date — an LlmRunRecorded of role AGENT whose recording is under llm/agent/, or an AGENT_ARCHIVE_UNAVAILABLE notice.
 */
function archiveReviewsOk(recs: readonly LedgerRecord[], date: IsoDate): boolean {
  const [n, ...runs] = recs;
  return n?.type === "Notice" && n.payload.code === AGENT_ARCHIVE_REVIEWS && n.payload.date === date && runs.length > 0 && runs.every((r) =>
    (r.type === "LlmRunRecorded" && r.payload.role === "AGENT" && r.payload.date === date && r.payload.recording.startsWith("llm/agent/"))
    || (r.type === "Notice" && r.payload.code === AGENT_ARCHIVE_UNAVAILABLE && r.payload.level === "WARN" && r.payload.date === date));
}

/**
 * A manual segment holds only what was written between two runner days: manual freezes of its date, a proposer pin, a
 * human proposal (a HUMAN_PROPOSAL notice naming who, then its ProposalSubmitted with source HUMAN, submitted for a later
 * day), or the archive reviews of `agent-g1` (archiveReviewsOk).
 */
function manualOk(recs: readonly LedgerRecord[], date: IsoDate): boolean {
  if (archiveReviewsOk(recs, date)) return true;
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
 * `dir` holds the segments (`<date>.jsonl`, `<date>.agent.jsonl`, `<date>.manual-<n>.jsonl`); the `<date>.jsonl` and
 * `<date>.agent.jsonl` ones are replayed, the manual ones chain-read. The first segment is the genesis. For a runner
 * segment, the recorded SegmentStarted.datasetHash is compared first with the ports' (a difference is DATA_DRIFT: the
 * store changed, not the logic), then the segment is recomputed and compared byte for byte (LOGIC). Sealed data is never
 * replayed: G1 evidence comes only from `ports.g1Archive`, checked by the recomputed G1_EVIDENCE notice; a missing
 * archive is G1_ARCHIVE. LLM proposer runs come only from `ports.proposer`'s recordings: a segment that recorded a run whose
 * recording is gone, or any proposer event without a proposer port, is LLM_RECORDING. firstMismatch is the date of the
 * first failing segment. `ports` gets the records before the segment (e.g. for the proposer pin in force on its date).
 *
 * Agent segments (E5 Task 7): a runner segment whose day needs an agent phase must be followed by its agent segment, and an
 * agent segment must follow such a runner segment (LOGIC otherwise). The agent segment is recomputed with stepAgentPhase over
 * `agentPorts(date, records)` (its store's dataset hash first: DATA_DRIFT): the agent recordings are read only for the runs
 * the segment recorded — one that is now missing or unreadable is AGENT_RECORDING, never a crash — and an agent the day
 * found no recording for finds none again; the runner's refusals are read back from the segment. The snapshot is checked
 * read-only against its archived file (missing, forged or any AgentSnapshotError: AGENT_SNAPSHOT; nothing is written).
 * Without `agentPorts` an agent segment is AGENT_RECORDING.
 */
export function verifyEvolution(dir: string, config: EvolutionConfig, ports: (date: IsoDate, records: readonly LedgerRecord[]) => Ports,
  agentPorts?: (date: IsoDate, records: readonly LedgerRecord[]) => AgentPhasePorts): VerifyResult {
  const records: LedgerRecord[] = [];
  let head = GENESIS_HASH, nextSeq = 1;
  const files = segmentFiles(dir);
  const bad = (date: IsoDate, reason: MismatchReason): VerifyResult => ({ ok: false, firstMismatch: date, reason });
  // The date whose runner segment left its ExecutionRef to an agent segment that has not been read yet.
  let pendingAgent: IsoDate | null = null;
  for (const [k, seg] of files.entries()) {
    if (pendingAgent !== null && !(seg.kind === "agent" && seg.date === pendingAgent)) return bad(pendingAgent, "LOGIC");
    if (seg.kind === "agent") {
      if (pendingAgent !== seg.date) return bad(seg.date, "LOGIC");
      pendingAgent = null;
      const text = readFileSync(seg.path, "utf8");
      let first: LedgerRecord;
      try {
        first = JSON.parse(text.slice(0, text.indexOf("\n"))) as LedgerRecord;
      } catch {
        return bad(seg.date, "CHAIN");
      }
      if (first.type !== "SegmentStarted" || first.payload.date !== seg.date) return bad(seg.date, "CHAIN");
      if (agentPorts === undefined) return bad(seg.date, "AGENT_RECORDING");
      const p = agentPorts(seg.date, records);
      if (p.store.datasetHash !== first.payload.datasetHash) return bad(seg.date, "DATA_DRIFT");
      const facts = agentSegmentFacts(text);
      // Recordings are read-only inputs, read only where the segment recorded a run.
      const agents: AgentPort = {
        lookup(agentConfigHash, snapshotHash) {
          const recorded = [...facts.recordings].some((path) => path.endsWith(`/agent/${agentConfigHash}/${snapshotHash}`));
          if (!recorded) return null;
          let found;
          try {
            found = p.agents.lookup(agentConfigHash, snapshotHash);
          } catch (e) {
            if (e instanceof AgentPortError) throw new MissingAgentRecording(e.message);
            throw e;
          }
          if (found === null) throw new MissingAgentRecording(`${agentConfigHash}/${snapshotHash}`);
          return found;
        },
      };
      let events: LedgerEvent[];
      try {
        // Read-only archive check: the recomputed snapshot must be the archived file of its hash (missing or other content:
        // AGENT_SNAPSHOT). verify never writes or recreates a snapshot; only daily archives.
        const archive = (s: AgentSnapshot): { snapshotHash: string } => {
          const text = canonicalJson(s), h = hashOfSnapshot(s), file = join(p.snapshotsDir, `${h}.json`);
          if (!existsSync(file)) throw new BadAgentSnapshot(`archived snapshot ${file} is missing`);
          const got = readFileSync(file, "utf8");
          if (got !== text || sha256Hex(got) !== h) throw new BadAgentSnapshot(`archived snapshot ${file} differs from its content hash`);
          return { snapshotHash: h };
        };
        events = stepAgentPhase(records, seg.date, config, { ...p, agents, archive, skipped: (who) => facts.skips.get(whoKey(who)) ?? null });
      } catch (e) {
        if (e instanceof MissingAgentRecording) return bad(seg.date, "AGENT_RECORDING");
        // At the verify boundary a snapshot problem is reported, not thrown (the runtime path never catches it).
        if (e instanceof BadAgentSnapshot || e instanceof AgentSnapshotError) return bad(seg.date, "AGENT_SNAPSHOT");
        if (e instanceof AgentPhaseError) return bad(seg.date, "LOGIC");
        throw e;
      }
      const want = encodeSegment(events, head, nextSeq);
      if (text !== want.text) return bad(seg.date, "LOGIC");
      records.push(...want.records);
    } else if (k === 0 || seg.kind !== "main") {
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
      // agent-g1's runs: each recording it ledgered must still be there (read-only; the model is never called).
      const archiveRuns = seg.kind === "manual" ? recs.flatMap((r) => (r.type === "LlmRunRecorded" && r.payload.role === "AGENT" ? [r.payload.recording] : [])) : [];
      if (archiveRuns.length > 0) {
        if (agentPorts === undefined) return bad(seg.date, "AGENT_RECORDING");
        const port = agentPorts(seg.date, records).agents;
        for (const path of archiveRuns) {
          const [, , cfgHash, snapHash] = path.split("/");
          try {
            if (port.lookup(cfgHash ?? "", snapHash ?? "") === null) return bad(seg.date, "AGENT_RECORDING");
          } catch (e) {
            if (e instanceof AgentPortError) return bad(seg.date, "AGENT_RECORDING");
            throw e;
          }
        }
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
      // Every kind of G1 evidence (activation, local, global, agent) comes from the archive; nothing is replayed or recomputed.
      const replay: Ports["replay"] = { activationEvidence: archived, localEvidence: archived, globalEvidence: archived, agentEvidence: archived };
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
      // stepDay left the ExecutionRef to the agent phase: the agent segment of the same date must come next.
      if (agentPhaseNeeded(records, seg.date)) pendingAgent = seg.date;
    }
    head = records[records.length - 1]!.hash;
    nextSeq = records[records.length - 1]!.seq + 1;
  }
  if (pendingAgent !== null) return bad(pendingAgent, "LOGIC");
  return { ok: files.length > 0, firstMismatch: null, reason: null };
}

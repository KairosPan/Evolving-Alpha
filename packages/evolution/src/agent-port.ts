// The agent port (E5 plan Task 4): recorded reviews of a frozen snapshot, validated against the batch, plus the observation
// of the model identity the provider reports. Mirrors the E4 proposer recordings: read-only, content-addressed by
// (agentConfigHash, snapshotHash), corrupt files fail loudly and are never read as "no recording".
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { AgentAction, LedgerRecord, LlmRunRecorded, ModelIdentityObserved } from "#ledger/types.ts";
import { snapshotHash as hashOfSnapshot } from "#evolution/agent-snapshot.ts";
import type { AgentSnapshot, ReviewItem } from "#evolution/agent-snapshot.ts";

export class AgentPortError extends Error {
  override name = "AgentPortError";
}

export const AGENT_RECORDING_DIR = "agent";
export const MAX_REASON_CHARS = 200;

export interface AgentRecording {
  snapshotHash: string; agentConfigHash: string;
  reviews: { signalId: string; action: AgentAction; reason: string }[];
  run: Omit<LlmRunRecorded, "date" | "recording">;
}
export interface AgentPort { lookup(agentConfigHash: string, snapshotHash: string): AgentRecording | null }

const HASH = /^[0-9a-f]{64}$/;
const ACTIONS: readonly string[] = ["CONFIRM", "VETO"];

/** The recording's path relative to the namespace directory. */
export function agentRecordingPath(agentConfigHash: string, snapshotHash: string): string {
  return `${AGENT_RECORDING_DIR}/${agentConfigHash}/${snapshotHash}`;
}

/**
 * Recordings under `<dir>/agent/<configHash>/<snapshotHash>/{input.json, reviews.json, run.json}`; a missing directory is
 * null. input.json is the snapshot and must hash to the directory name; run.json must be an AGENT run. Read-only.
 */
export function agentRecordingsPort(dir: string): AgentPort {
  return {
    lookup(agentConfigHash, snapshotHash) {
      if (!HASH.test(agentConfigHash)) throw new AgentPortError(`not a config hash: ${agentConfigHash}`);
      if (!HASH.test(snapshotHash)) throw new AgentPortError(`not a snapshot hash: ${snapshotHash}`);
      const d = join(dir, AGENT_RECORDING_DIR, agentConfigHash, snapshotHash);
      if (!existsSync(d)) return null;
      const name = `recording ${agentConfigHash}/${snapshotHash}`;
      const read = (f: string): unknown => {
        try {
          return JSON.parse(readFileSync(join(d, f), "utf8"));
        } catch (e) {
          throw new AgentPortError(`${name}: ${f} unreadable (${(e as Error).message})`);
        }
      };
      const input = read("input.json"), reviews = read("reviews.json"), run = read("run.json");
      if (typeof input !== "object" || input === null) throw new AgentPortError(`${name}: input.json is not a snapshot`);
      if (hashOfSnapshot(input as AgentSnapshot) !== snapshotHash) throw new AgentPortError(`${name}: its input hashes to ${hashOfSnapshot(input as AgentSnapshot)}`);
      if (!Array.isArray(reviews)) throw new AgentPortError(`${name}: reviews.json is not an array`);
      if (typeof run !== "object" || run === null || Array.isArray(run)) throw new AgentPortError(`${name}: run.json is not an object`);
      const role = (run as { role?: unknown }).role;
      if (role !== "AGENT") throw new AgentPortError(`${name}: its run is a ${String(role)} run`);
      return { snapshotHash, agentConfigHash, reviews: reviews as AgentRecording["reviews"], run: run as AgentRecording["run"] };
    },
  };
}

/** Deterministic decisions from a function over the snapshots in `snapshots` (drills and tests); an unknown snapshot is null. */
export function scriptedAgentPort(decide: (cfgHash: string, s: AgentSnapshot, item: ReviewItem) => AgentAction,
  snapshots: ReadonlyMap<string, AgentSnapshot>): AgentPort {
  return {
    lookup(agentConfigHash, snapshotHash) {
      const s = snapshots.get(snapshotHash);
      if (s === undefined) return null;
      const reviews = s.items.map((item) => ({ signalId: item.signalId, action: decide(agentConfigHash, s, item), reason: "scripted" }));
      return {
        snapshotHash, agentConfigHash, reviews,
        run: {
          runId: `scripted-${agentConfigHash.slice(0, 12)}-${snapshotHash.slice(0, 12)}`, role: "AGENT", inputHash: snapshotHash,
          presetHash: "scripted", harnessVersion: "scripted", requestedModel: "scripted", responseModels: null,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0,
          outcome: "SUBMITTED", outputHash: sha256Hex(canonicalJson(reviews)),
        },
      };
    },
  };
}

/**
 * Reviews are untrusted model output. Valid only when the run submitted and the reviews cover the batch exactly: an array
 * of {signalId, action, reason} with every batch signalId once, none outside it, action in the enum, reason a string of at
 * most 200 characters. An invalid recording is treated as NO_SUBMISSION by the caller.
 */
export function validateReviews(rec: AgentRecording, s: AgentSnapshot): { ok: true } | { ok: false; reason: string } {
  if (rec.run?.outcome !== "SUBMITTED") return { ok: false, reason: `the run did not submit (${String(rec.run?.outcome)})` };
  if (!Array.isArray(rec.reviews)) return { ok: false, reason: "reviews is not an array" };
  const batch = new Set(s.items.map((i) => i.signalId)), seen = new Set<string>();
  for (const [n, r] of (rec.reviews as unknown[]).entries()) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return { ok: false, reason: `review ${n} is not an object` };
    const { signalId, action, reason } = r as Record<string, unknown>;
    if (typeof signalId !== "string") return { ok: false, reason: `review ${n} has no string signalId` };
    if (typeof action !== "string" || !ACTIONS.includes(action)) return { ok: false, reason: `review of ${signalId} has an unknown action` };
    if (typeof reason !== "string") return { ok: false, reason: `review of ${signalId} has no string reason` };
    if (Array.from(reason).length > MAX_REASON_CHARS) return { ok: false, reason: `review of ${signalId} has a reason over ${MAX_REASON_CHARS} characters` };
    if (!batch.has(signalId)) return { ok: false, reason: `review of ${signalId}, which is not in the batch` };
    if (seen.has(signalId)) return { ok: false, reason: `signal ${signalId} is reviewed more than once` };
    seen.add(signalId);
  }
  const missing = [...batch].find((id) => !seen.has(id));
  if (missing !== undefined) return { ok: false, reason: `signal ${missing} is not reviewed` };
  return { ok: true };
}

/**
 * An event when the configuration's response model is seen for the first time or differs from the last observation of the
 * same agentConfigHash (previous is then that observation). A null or empty responseModels never produces an event: the
 * limitation is recorded in the E4 addendum. With several response models, the first one that differs from the last
 * observation is reported.
 */
export function observeModelIdentity(records: readonly LedgerRecord[], rec: AgentRecording, date: IsoDate): ModelIdentityObserved | null {
  const models = (rec.run.responseModels ?? []).filter((m) => typeof m === "string" && m !== "");
  if (models.length === 0) return null;
  const last = records.findLast((r) => r.type === "ModelIdentityObserved" && r.payload.agentConfigHash === rec.agentConfigHash);
  const previous = last?.type === "ModelIdentityObserved" ? last.payload.responseModel : null;
  const seen = models.find((m) => m !== previous);
  if (seen === undefined) return null;
  return { agentConfigHash: rec.agentConfigHash, requestedModel: rec.run.requestedModel, responseModel: seen, date, previous };
}

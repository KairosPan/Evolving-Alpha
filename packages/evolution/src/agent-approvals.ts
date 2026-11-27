// What one decision agent confirmed for a decision day (E5 plan Task 6), read from that day's agent segment. A leaf module
// (ledger types only), so the allocation layer and agent scoring both read it without importing each other.
import type { IsoDate } from "#data/types.ts";
import type { AgentAction, LedgerRecord } from "#ledger/types.ts";

/** One agent's stance on a decision day's review batch: the confirmed signals and the batch it was shown. */
export interface AgentStance { approved: ReadonlySet<string>; batch: ReadonlySet<string> }

/**
 * The stance of one agent (configuration hash, role, proposal id) on decision day `decisionDate`: the AgentSnapshotArchived
 * whose decisionDate it is, its AgentReviewed rows by snapshotHash and the AgentUnavailable rows of its date.
 * - null: no agent run for that decision day, or a non-empty batch this agent left without any stance;
 * - "UNAVAILABLE": an AgentUnavailable of this agent that day (decision 3; wins over any review);
 * - otherwise the CONFIRMed signals of the batch, with the batch. A batch signal without a review counts as rejected
 *   (decisions 1 and 3); a review of a signal outside the batch is ignored; an empty batch approves nothing. Two stances of
 *   one agent on one signal throw.
 */
export function agentStance(records: readonly LedgerRecord[], decisionDate: IsoDate, agentConfigHash: string, role: "INCUMBENT" | "CHALLENGER",
  proposalId: string | null): AgentStance | "UNAVAILABLE" | null {
  const snap = records.findLast((r) => r.type === "AgentSnapshotArchived" && r.payload.decisionDate === decisionDate);
  if (snap?.type !== "AgentSnapshotArchived") return null;
  const { date, snapshotHash, signalIds } = snap.payload;
  const mine = (p: { agentConfigHash: string; role: string; proposalId: string | null }): boolean =>
    p.agentConfigHash === agentConfigHash && p.role === role && p.proposalId === proposalId;
  if (records.some((r) => r.type === "AgentUnavailable" && r.payload.date === date && mine(r.payload))) return "UNAVAILABLE";
  const batch = new Set(signalIds);
  if (batch.size === 0) return { approved: new Set(), batch };
  const stance = new Map<string, AgentAction>();
  for (const r of records) {
    if (r.type !== "AgentReviewed" || r.payload.snapshotHash !== snapshotHash || !mine(r.payload) || !batch.has(r.payload.signalId)) continue;
    if (stance.has(r.payload.signalId)) throw new Error(`approvalsFor: ${agentConfigHash} (${role}) reviewed ${r.payload.signalId} twice on ${date}`);
    stance.set(r.payload.signalId, r.payload.action);
  }
  if (stance.size === 0) return null;
  return { approved: new Set([...stance].filter(([, a]) => a === "CONFIRM").map(([id]) => id)), batch };
}

/** The plan's interface over agentStance: the confirmed signals only. */
export function approvalsFor(records: readonly LedgerRecord[], decisionDate: IsoDate, agentConfigHash: string, role: "INCUMBENT" | "CHALLENGER",
  proposalId: string | null): ReadonlySet<string> | "UNAVAILABLE" | null {
  const s = agentStance(records, decisionDate, agentConfigHash, role, proposalId);
  return s === null || s === "UNAVAILABLE" ? s : s.approved;
}

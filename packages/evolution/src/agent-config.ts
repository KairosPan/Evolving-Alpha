// The agent configuration as an evolvable global scope (E5 plan Task 2): its hash, the `agent_patch` merge, prompt-section
// ablation, the bounds every configuration must meet, and the lane (decision 5) a change to it is judged in. Pure; the
// contract (contracts/agent-config.schema.json, with its custom `uniqueBy` keyword) is checked only through
// validateAgentConfig.
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { Split } from "#data/split.ts";
import { LedgerValidationError, validateAgentConfig } from "#ledger/ledger.ts";
import type { AgentConfig, LedgerRecord } from "#ledger/types.ts";
import type { E5Addendum } from "#evolution/config.ts";
import { cleanSealedWeeks } from "#evolution/agent-snapshot.ts";
import { SUBSCRIPTION_MODEL } from "#evolution/llm-budget.ts";

export type { E5Addendum };

export class AgentConfigError extends Error {
  override name = "AgentConfigError";
}

/** The reviewer's whole tool surface (the worker's reviewer/tools.mjs registers no others). */
export const REVIEWER_TOOLS: readonly string[] = Object.freeze(["read_review_batch", "read_playbook_specs", "submit_reviews"]);

/**
 * Historical configurations must still validate for offline replay, including model-only changes in E5 drills.
 * The live CLI separately requires the isolated Codex worker's exact model and effort.
 */
export const SUPPORTED_MODELS: readonly string[] = Object.freeze([SUBSCRIPTION_MODEL, "deepseek-flash", "deepseek-v4-pro"]);

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  "schema", "systemPrompt", "sections", "tools", "requestedModel", "modelCutoff", "reasoningEffort", "maxSteps", "maxToolCalls",
]);

export function agentConfigHash(c: AgentConfig): string {
  return sha256Hex(canonicalJson(c));
}

const chars = (s: string): number => Array.from(s).length;

/** Characters (code points) of the system prompt and every section text. */
export function promptChars(c: AgentConfig): number {
  return c.sections.reduce((n, s) => n + chars(s.text), chars(c.systemPrompt));
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function contract(c: unknown): AgentConfig {
  try {
    validateAgentConfig(c);
  } catch (e) {
    if (e instanceof LedgerValidationError) throw new AgentConfigError(e.message);
    throw e;
  }
  return c;
}

/**
 * Shallow merge of `diff.config` onto `base` (a key given replaces the whole field, `sections` included), checked against
 * the contract. With `base` null (the layer is off) the diff must be a full configuration. Never mutates `base`.
 */
export function applyAgentPatch(base: AgentConfig | null, diff: { config: Partial<AgentConfig> }): AgentConfig {
  if (!isObj(diff) || !isObj(diff.config)) throw new AgentConfigError("agent_patch: diff.config must be an object");
  for (const k of Object.keys(diff.config)) if (!CONFIG_KEYS.has(k)) throw new AgentConfigError(`agent_patch: unknown key ${k}`);
  const next = structuredClone(base === null ? diff.config : { ...base, ...diff.config });
  return contract(next);
}

/** The contract plus the scope's bounds: tools ⊆ REVIEWER_TOOLS, requestedModel ∈ SUPPORTED_MODELS. */
export function assertAgentConfig(c: unknown): AgentConfig {
  const cfg = contract(c);
  const extra = cfg.tools.filter((t) => !REVIEWER_TOOLS.includes(t));
  if (extra.length > 0) throw new AgentConfigError(`agent config: tools ${extra.join(", ")} are not reviewer tools`);
  if (!SUPPORTED_MODELS.includes(cfg.requestedModel)) throw new AgentConfigError(`agent config: model ${cfg.requestedModel} is not supported`);
  if (cfg.requestedModel === SUBSCRIPTION_MODEL && cfg.reasoningEffort !== "ultra")
    throw new AgentConfigError(`agent config: ${SUBSCRIPTION_MODEL} requires reasoningEffort ultra`);
  return cfg;
}

/** `c` without section `sectionId`; the other sections keep their order. Throws when there is no such section. */
export function removeSection(c: AgentConfig, sectionId: string): AgentConfig {
  if (!c.sections.some((s) => s.id === sectionId)) throw new AgentConfigError(`agent config has no prompt section ${sectionId}`);
  const next = structuredClone(c);
  next.sections = next.sections.filter((s) => s.id !== sectionId);
  return next;
}

/**
 * Decision 5. The archive is the AgentSnapshotArchived records; the counted weeks are cleanSealedWeeks (agent-snapshot.ts,
 * the single source of decision 7's cleanliness: a forward-sealed week counts when every snapshot archived in it is clean);
 * their reviewed signals are the signal ids of the snapshots some agent actually reviewed on the snapshot's day (an
 * LlmRunRecorded of role AGENT, dated that day, whose input is the snapshot). A day on which every agent was unavailable
 * (AgentUnavailable, no run) reviewed nothing, so its signals do not count (final review minor). WITH_REPLAY when the counted
 * weeks and their distinct reviewed signals reach the signed minimums, NO_REPLAY otherwise.
 */
export function agentChannel(records: readonly LedgerRecord[], cfg: AgentConfig, split: Split, addendum5: E5Addendum): "WITH_REPLAY" | "NO_REPLAY" {
  const counted = cleanSealedWeeks(records, cfg, split);
  const reviewed = new Set(records.flatMap((r) => (r.type === "LlmRunRecorded" && r.payload.role === "AGENT" ? [`${r.payload.date}|${r.payload.inputHash}`] : [])));
  const signalsOf = new Map(records.flatMap((r) => (r.type === "AgentSnapshotArchived" && reviewed.has(`${r.payload.date}|${r.payload.snapshotHash}`)
    ? [[r.payload.snapshotHash, r.payload.signalIds] as const] : [])));
  const signals = new Set(counted.flatMap((w) => w.snapshotHashes.flatMap((h) => signalsOf.get(h) ?? []))).size;
  const { minCleanSealedWeeks, minReviewedSignals } = addendum5.archive;
  return counted.length >= minCleanSealedWeeks && signals >= minReviewedSignals ? "WITH_REPLAY" : "NO_REPLAY";
}

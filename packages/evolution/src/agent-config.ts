// The agent configuration as an evolvable global scope (E5 plan Task 2): its hash, the `agent_patch` merge, prompt-section
// ablation, the bounds every configuration must meet, and the lane (decision 5) a change to it is judged in. Pure; the
// contract (contracts/agent-config.schema.json, with its custom `uniqueBy` keyword) is checked only through
// validateAgentConfig.
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { LedgerValidationError, validateAgentConfig } from "#ledger/ledger.ts";
import type { AgentConfig, LedgerRecord } from "#ledger/types.ts";
import type { E5Addendum } from "#evolution/config.ts";

export type { E5Addendum };

export class AgentConfigError extends Error {
  override name = "AgentConfigError";
}

/** The reviewer's whole tool surface (the worker's reviewer/tools.mjs registers no others). */
export const REVIEWER_TOOLS: readonly string[] = Object.freeze(["read_review_batch", "read_playbook_specs", "submit_reviews"]);

/**
 * The models the worker accepts. Mirrors SUPPORTED_MODELS in apps/research-worker/lib/harness-run.mjs (a test compares the
 * two): that file is part of the proposer preset hash and the engine never imports harness code.
 */
export const SUPPORTED_MODELS: readonly string[] = Object.freeze(["deepseek-flash", "deepseek-v4-pro"]);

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
  return cfg;
}

/** `c` without section `sectionId`; the other sections keep their order. Throws when there is no such section. */
export function removeSection(c: AgentConfig, sectionId: string): AgentConfig {
  if (!c.sections.some((s) => s.id === sectionId)) throw new AgentConfigError(`agent config has no prompt section ${sectionId}`);
  const next = structuredClone(c);
  next.sections = next.sections.filter((s) => s.id !== sectionId);
  return next;
}

/** ISO-8601 week key (week of the Thursday, Monday start, UTC). */
function weekKey(date: IsoDate): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new AgentConfigError(`invalid date ${date}`);
  const thursday = t + (4 - (new Date(t).getUTCDay() || 7)) * 86_400_000, year = new Date(thursday).getUTCFullYear();
  return `${year}-W${String(Math.floor((thursday - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1).padStart(2, "0")}`;
}

/**
 * Decision 5. The archive is the AgentSnapshotArchived records; the system went live on the first one's date. A snapshot
 * is clean for `cfg` when its signal date is after the model cutoff, or, with no known cutoff, on or after go-live
 * (decision 7). A forward-sealed week (by the snapshot's decision date) counts when every snapshot archived in it is clean;
 * its reviewed signals are the snapshots' signal ids. WITH_REPLAY when the counted weeks and their distinct signals reach
 * the signed minimums, NO_REPLAY otherwise.
 */
export function agentChannel(records: readonly LedgerRecord[], cfg: AgentConfig, split: Split, addendum5: E5Addendum): "WITH_REPLAY" | "NO_REPLAY" {
  const snaps = records.flatMap((r) => (r.type === "AgentSnapshotArchived" ? [r.payload] : []));
  if (snaps.length === 0) return "NO_REPLAY";
  const goLive = snaps[0]!.date, cutoff = cfg.modelCutoff;
  const clean = (d: IsoDate): boolean => (cutoff !== null ? d > cutoff : d >= goLive);
  const weeks = new Map<string, { clean: boolean; signalIds: string[] }>();
  for (const s of snaps) {
    if (split.roleOf(s.decisionDate) !== "FORWARD_SEALED") continue;
    const key = weekKey(s.decisionDate), w = weeks.get(key) ?? { clean: true, signalIds: [] };
    w.clean &&= clean(s.date);
    w.signalIds.push(...s.signalIds);
    weeks.set(key, w);
  }
  const counted = [...weeks.values()].filter((w) => w.clean);
  const signals = new Set(counted.flatMap((w) => w.signalIds)).size;
  const { minCleanSealedWeeks, minReviewedSignals } = addendum5.archive;
  return counted.length >= minCleanSealedWeeks && signals >= minReviewedSignals ? "WITH_REPLAY" : "NO_REPLAY";
}

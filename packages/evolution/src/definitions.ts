import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import type { StateRules } from "#features/state-rules.ts";
import { stateRulesVersion } from "#features/state-rules.ts";
import type { AgentConfig, DefinitionStored, LedgerRecord } from "#ledger/types.ts";
import { compilePlaybook, playbookHash } from "#playbooks/compile.ts";
import type { CompiledPlaybook, PlaybookLimits } from "#playbooks/compile.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { VersionError } from "#evolution/versions.ts";

export function defHashOf(kind: DefinitionStored["kind"], body: unknown): string {
  return kind === "playbook" ? playbookHash(body as PlaybookDef) : sha256Hex(canonicalJson(body));
}

export interface DefinitionLibrary {
  playbook(hash: string): CompiledPlaybook;
  stateRules(version: string): StateRules;
  allocationConfig(hash: string): AllocationConfig;
  agentConfig(hash: string): AgentConfig;
  has(hash: string): boolean;
}

/**
 * Indexes the DefinitionStored records; a stored hash that does not match its body is rejected, a missing definition throws
 * VersionError. Playbooks compile against `limits` (the ruler in force); without one they compile against the draft ruler.
 */
export function foldDefinitions(records: readonly LedgerRecord[], limits?: PlaybookLimits): DefinitionLibrary {
  const byHash = new Map<string, DefinitionStored>();
  const stateByVersion = new Map<string, StateRules>();
  for (const r of records) {
    if (r.type !== "DefinitionStored") continue;
    const d = r.payload;
    if (defHashOf(d.kind, d.body) !== d.defHash) throw new VersionError(`definition ${d.defHash}: hash does not match its body`);
    byHash.set(d.defHash, d);
    if (d.kind === "state_rules") stateByVersion.set(stateRulesVersion(d.body as StateRules), d.body as StateRules);
  }
  const compiled = new Map<string, CompiledPlaybook>();
  const need = (hash: string, kind: DefinitionStored["kind"]): DefinitionStored => {
    const d = byHash.get(hash);
    if (d === undefined || d.kind !== kind) throw new VersionError(`missing ${kind} definition ${hash}`);
    return d;
  };
  return {
    playbook(hash) {
      let c = compiled.get(hash);
      if (c === undefined) {
        c = compilePlaybook(need(hash, "playbook").body as PlaybookDef, limits);
        compiled.set(hash, c);
      }
      return c;
    },
    stateRules(version) {
      const r = stateByVersion.get(version);
      if (r === undefined) throw new VersionError(`missing state_rules definition ${version}`);
      return r;
    },
    allocationConfig(hash) {
      return need(hash, "allocation_config").body as AllocationConfig;
    },
    agentConfig(hash) {
      return need(hash, "agent").body as AgentConfig;
    },
    has: (hash) => byHash.has(hash),
  };
}

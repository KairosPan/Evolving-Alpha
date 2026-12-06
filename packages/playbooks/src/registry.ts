import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { FEATURE_LIBRARY_VERSION } from "#features/stock.ts";
import type { DataTier, Lifecycle, PlaybookRegistered } from "#ledger/types.ts";
import { compilePlaybook, playbookHash as playbookHashOf } from "#playbooks/compile.ts";
import type { CompiledPlaybook, PlaybookLimits } from "#playbooks/compile.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";

/** Data tiers whose inputs exist today; every other tier stays in research. */
export const AVAILABLE_TIERS: ReadonlySet<DataTier> = new Set<DataTier>(["D"]);

export class LifecycleError extends Error {}

export interface RegistryEntry { def: PlaybookDef; compiled: CompiledPlaybook | null; lifecycle: Lifecycle }
export interface Registry { batchId: string; batchHash: string; entries: readonly RegistryEntry[] }

const DEFAULT_EXTRACTED = new URL("../../../references/lunhui/extracted.txt", import.meta.url);

const validateBatch = new Ajv2020({ allErrors: true }).compile(
  JSON.parse(readFileSync(new URL("../../../contracts/playbook.schema.json", import.meta.url), "utf8")),
);

export function batchHash(batch: PlaybookBatch): string {
  return sha256Hex(canonicalJson({ batch, featureLibrary: FEATURE_LIBRARY_VERSION }));
}

/** Source ids (e.g. "P0980") that do not open a line as "[P0980]" in the extracted text. */
export function missingCitations(batch: PlaybookBatch, extractedText: string): string[] {
  const present = new Set([...extractedText.matchAll(/^\[(P\d+)\]/gm)].map((m) => m[1]!));
  const missing = new Set<string>();
  for (const def of batch.playbooks) for (const s of def.sources) if (!present.has(s)) missing.add(s);
  return [...missing].sort();
}

/** Contract, uniqueness, citations and compilability; throws PlaybookDefinitionError on the first failing check. */
export function loadBatch(path: string, extractedPath?: string, limits?: PlaybookLimits): PlaybookBatch {
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!validateBatch(data)) {
    const detail = (validateBatch.errors ?? []).map((e) => `${e.instancePath === "" ? "/" : e.instancePath} ${e.message ?? "invalid"}`).join("; ");
    throw new PlaybookDefinitionError(`${path}: ${detail}`);
  }
  const batch = data as PlaybookBatch;
  const seen = new Set<string>();
  for (const def of batch.playbooks) {
    if (seen.has(def.id)) throw new PlaybookDefinitionError(`duplicate playbook id ${def.id}`);
    seen.add(def.id);
  }
  const missing = missingCitations(batch, readFileSync(extractedPath ?? DEFAULT_EXTRACTED, "utf8"));
  if (missing.length > 0) throw new PlaybookDefinitionError(`sources not found in the extracted text: ${missing.join(", ")}`);
  for (const def of batch.playbooks) compilePlaybook(def, limits);
  return batch;
}

export function buildRegistry(batch: PlaybookBatch, tiers: ReadonlySet<DataTier> = AVAILABLE_TIERS, limits?: PlaybookLimits): Registry {
  const entries = batch.playbooks.map((def): RegistryEntry =>
    tiers.has(def.dataTier)
      ? { def, compiled: compilePlaybook(def, limits), lifecycle: "shadow" }
      : { def, compiled: null, lifecycle: "research" });
  return { batchId: batch.batchId, batchHash: batchHash(batch), entries };
}

export const LIFECYCLE_TRANSITIONS: Readonly<Record<Lifecycle, readonly Lifecycle[]>> = {
  research: ["shadow", "retired"],
  shadow: ["active", "retired", "research"],
  active: ["dormant", "shadow", "retired"],
  dormant: ["active", "shadow", "retired"],
  retired: ["active", "shadow"],
};

export function assertTransition(from: Lifecycle, to: Lifecycle): void {
  if (!LIFECYCLE_TRANSITIONS[from].includes(to)) throw new LifecycleError(`illegal lifecycle transition ${from} -> ${to}`);
}

export function toRegistrations(reg: Registry): PlaybookRegistered[] {
  return reg.entries.map((e) => ({
    playbookId: e.def.id,
    playbookHash: e.compiled?.playbookHash ?? playbookHashOf(e.def),
    family: e.def.family, title: e.def.title, sources: [...e.def.sources], dataTier: e.def.dataTier,
    allowedStates: [...e.def.allowedStates], lifecycle: e.lifecycle, batchId: reg.batchId, batchHash: reg.batchHash,
  }));
}

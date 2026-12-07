// The one place the workbench loads the evolution engine. The engine is the
// TypeScript under ../packages, run as it is by Node 22.18 or later, and it
// needs the dependencies of the repository root (npm ci there). It is loaded on
// first use, so a workbench without them still starts and says what is missing.
// The workbench reads ledgers with these functions and writes only its own
// drill ledger; it never writes to the owner's evolution store.
import { join } from "node:path";

const MODULES = {
  ledger: "../packages/ledger/src/ledger.ts",
  versions: "../packages/evolution/src/versions.ts",
  definitions: "../packages/evolution/src/definitions.ts",
  labels: "../packages/evolution/src/labels.ts",
  allocation: "../packages/evolution/src/allocation-layer.ts",
  proposals: "../packages/evolution/src/proposals.ts",
  stateRules: "../packages/features/src/state-rules.ts",
  allocationConfig: "../packages/evaluation/src/allocation.ts",
  registry: "../packages/playbooks/src/registry.ts",
  compile: "../packages/playbooks/src/compile.ts",
  dayScore: "../packages/evaluation/src/day-score.ts",
  gates: "../packages/evolution/src/gates.ts",
  hash: "../packages/data/src/hash.ts",
};
const UNAVAILABLE =
  "引擎代码读不进来。先在仓库根目录运行 npm ci，并确认 Node 是 22.18 或更高的版本。";

let loaded;

/**
 * The engine functions the workbench uses, loaded once. Rejects with an Error
 * whose code is ENGINE_UNAVAILABLE when any module cannot be loaded; the next
 * call tries again. `importModule` is the loader (a test passes one that fails).
 */
export async function loadEngine(importModule) {
  if (importModule) return load(importModule);
  loaded ??= load((path) => import(path)).catch((error) => {
    loaded = undefined;
    throw error;
  });
  return loaded;
}

async function load(importModule) {
  let m;
  try {
    const names = Object.keys(MODULES);
    const modules = await Promise.all(names.map((name) => importModule(MODULES[name])));
    m = Object.fromEntries(names.map((name, i) => [name, modules[i]]));
  } catch (cause) {
    throw Object.assign(new Error(UNAVAILABLE, { cause }), { code: "ENGINE_UNAVAILABLE" });
  }
  return {
    LedgerWriter: m.ledger.LedgerWriter,
    readSegments: m.ledger.readSegments,
    segmentFiles: m.ledger.segmentFiles,
    segmentPath: m.ledger.segmentPath,
    foldVersions: m.versions.foldVersions,
    genesisVersion: m.versions.genesisVersion,
    promoteScope: m.versions.promoteScope,
    rollbackScope: m.versions.rollbackScope,
    foldDefinitions: m.definitions.foldDefinitions,
    defHashOf: m.definitions.defHashOf,
    labelsAsOfDay: m.labels.labelsAsOfDay,
    sharesFor: m.allocation.sharesFor,
    dormantPlaybooks: m.allocation.dormantPlaybooks,
    proposalIdOf: m.proposals.proposalIdOf,
    STATE_RULES_V1: m.stateRules.STATE_RULES_V1,
    stateRulesVersion: m.stateRules.stateRulesVersion,
    ALLOCATION_CONFIG_INITIAL: m.allocationConfig.ALLOCATION_CONFIG_INITIAL,
    buildRegistry: m.registry.buildRegistry,
    toRegistrations: m.registry.toRegistrations,
    playbookHash: m.compile.playbookHash,
    playbookDayScore: m.dayScore.playbookDayScore,
    armDayScore: m.dayScore.armDayScore,
    foldInFlight: m.gates.foldInFlight,
    canonicalJson: m.hash.canonicalJson,
    sha256Hex: m.hash.sha256Hex,
  };
}

/** Where a store keeps the segments of one evolution ledger. */
export function segmentsDir(store, namespace = "main") {
  return join(store, "evolution", namespace, "segments");
}

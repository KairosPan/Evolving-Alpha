// The only source of E3 thresholds: the signed ruler r1 plus the signed E3 addendum (appendix C scan thresholds, risk policy).
// Real runs refuse anything unsigned; testEvolutionConfig builds an unsigned candidate for tests only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { splitHash } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { STATS_R1_INITIAL, loadCalibratedOrInitial } from "#evaluation/stats-config.ts";
import { UnsignedRulerError, buildR1Candidate, loadSignedRuler, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import type { SlippageProfile } from "#ledger/types.ts";

export const RISK_POLICY_PAPER_V0 = { id: "risk-paper-v0", dailyLossGate: 0.01, drawdownGate: 0.05, grossExposureCap: 0.30 } as const;

export interface E3Addendum {
  id: "r1-e3"; parentRulerHash: string; riskPolicyVersion: string;
  scans: { activation: { minFilled: number; pMin: number }; revival: { lastN: number; pMin: number } };
  forwardSealedMinDays: number; minPriorDaysForObservation: number;
}

export class UnsignedAddendumError extends Error {}

export function e3AddendumInitial(parentRulerHash: string): E3Addendum {
  return {
    id: "r1-e3", parentRulerHash, riskPolicyVersion: RISK_POLICY_PAPER_V0.id,
    scans: { activation: { minFilled: 30, pMin: 0.6 }, revival: { lastN: 20, pMin: 0.6 } },
    forwardSealedMinDays: 5, minPriorDaysForObservation: 20,
  };
}

export function addendumHash(a: E3Addendum): string {
  return sha256Hex(canonicalJson(a));
}

/** `live`: loaded from the signed files (loadEvolutionConfig); `test`: built by testEvolutionConfig. Runners refuse `test`. */
export type ConfigMode = "live" | "test";

export interface EvolutionConfig {
  mode: ConfigMode; ruler: RulerV1; rulerHash: string; addendum: E3Addendum; addendumHash: string;
  allocation: AllocationConfig; profile: SlippageProfile; namespace: string; storeDir: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UnsignedAddendumError(`${path}: unreadable (${(e as Error).message})`);
  }
}

function loadSignedAddendum(dir: string, parentRulerHash: string): E3Addendum {
  const aPath = join(dir, "r1-e3.json"), sPath = join(dir, "r1-e3.signature.json");
  if (!existsSync(aPath)) throw new UnsignedAddendumError(`${aPath}: addendum file missing`);
  if (!existsSync(sPath)) throw new UnsignedAddendumError(`r1-e3 is not signed: ${sPath} missing`);
  const a = readJson(aPath), sig = readJson(sPath);
  if (!isObject(a) || a.id !== "r1-e3") throw new UnsignedAddendumError(`${aPath}: not an r1-e3 addendum`);
  if (!isObject(sig)) throw new UnsignedAddendumError(`${sPath}: expected an object`);
  if (typeof sig.signedBy !== "string" || sig.signedBy.trim() === "") throw new UnsignedAddendumError(`${sPath}: signedBy is empty`);
  const add = a as unknown as E3Addendum, hash = addendumHash(add);
  if (sig.addendumHash !== hash) throw new UnsignedAddendumError(`r1-e3 changed after signing: signature covers ${String(sig.addendumHash)}, file hashes to ${hash}`);
  if (sig.parentRulerHash !== parentRulerHash || add.parentRulerHash !== parentRulerHash) {
    throw new UnsignedAddendumError(`r1-e3 is bound to another ruler: expected ${parentRulerHash}`);
  }
  return add;
}

export function loadEvolutionConfig(i: { rulersDir: string; storeDir: string; namespace: string }): EvolutionConfig {
  const ruler = loadSignedRuler(i.rulersDir, "r1");
  const rulerHash = rulerV1Hash(ruler);
  const addendum = loadSignedAddendum(i.rulersDir, rulerHash);
  const cal = loadCalibratedOrInitial();
  if (!cal.calibrated) throw new UnsignedRulerError("allocation config is not calibrated (rulers/r1-stats.json missing)");
  return {
    mode: "live", ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), allocation: cal.allocation,
    profile: "base", namespace: i.namespace, storeDir: i.storeDir,
  };
}

/** Tests only: an unsigned candidate built from the initial statistics. Never use for a real run. */
export function testEvolutionConfig(over: Partial<EvolutionConfig> = {}): EvolutionConfig {
  const ruler = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL,
    certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
  });
  const rulerHash = rulerV1Hash(ruler), addendum = e3AddendumInitial(rulerHash);
  return {
    mode: "test", ruler, rulerHash, addendum, addendumHash: addendumHash(addendum),
    allocation: { ...ALLOCATION_CONFIG_INITIAL }, profile: "base", namespace: "test", storeDir: "test-store", ...over,
  };
}

export class TestConfigError extends Error {}

/** The daily runner and the other writing commands accept only a config loaded from the signed files. */
export function requireLiveConfig(c: EvolutionConfig): EvolutionConfig {
  if (c.mode !== "live") throw new TestConfigError(`refusing a ${String(c.mode)} config: real runs need the signed r1 and r1-e3 (loadEvolutionConfig)`);
  return c;
}

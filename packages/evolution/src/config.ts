// The only source of E3/E4/E5 thresholds: the signed ruler r1, the signed E3 addendum (appendix C scan thresholds, risk
// policy), the signed E4 addendum (complexity budget, duplicate window, proposer and LLM limits) and the signed E5 addendum
// (agent archive minimums, budget order, unavailable policy).
// Real runs refuse anything unsigned; testEvolutionConfig builds an unsigned candidate for tests only. r1-e5 is optional
// (E5 Task 7): without a signed r1-e5, addendum5 is null and every day whose agent phase is needed is refused (cli.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { splitHash } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import type { AllocationConfig } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { accountScreenProblem } from "#evaluation/screens.ts";
import type { AccountRiskPolicy, ScreenConfig } from "#evaluation/screens.ts";
import { STATS_R1_INITIAL, StatsConfigError, bootstrapProblem, loadCalibratedOrInitial, statsConfigProblem } from "#evaluation/stats-config.ts";
import { UnsignedRulerError, buildR1Candidate, loadSignedRuler, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import type { SlippageProfile } from "#ledger/types.ts";
import type { ComplexityBudget } from "#evolution/catalog.ts";

export const RISK_POLICY_PAPER_V0 = { id: "risk-paper-v0", dailyLossGate: 0.01, drawdownGate: 0.05, grossExposureCap: 0.30 } as const;

export type RiskPolicy = AccountRiskPolicy & { id: string };
/** Every risk policy an r1-e3 may name by its riskPolicyVersion. */
export const RISK_POLICIES: Readonly<Record<string, RiskPolicy>> = Object.freeze({ [RISK_POLICY_PAPER_V0.id]: RISK_POLICY_PAPER_V0 });

/** A riskPolicyVersion no policy is registered under, or r1 screens / allocation that disagree with the policy. */
export class RiskPolicyError extends Error {}

/** The risk policy an r1-e3 names; an unknown riskPolicyVersion is refused (never a default). */
export function riskPolicyOf(riskPolicyVersion: string): RiskPolicy {
  const p = Object.hasOwn(RISK_POLICIES, riskPolicyVersion) ? RISK_POLICIES[riskPolicyVersion] : undefined;
  if (p === undefined) throw new RiskPolicyError(`unknown riskPolicyVersion ${JSON.stringify(riskPolicyVersion)}`);
  return p;
}

/**
 * Spec revision 2026-11-28 (§8.6): r1's account-level screen must agree with the risk policy r1-e3 names —
 * accountTailMin = −0.9 × dailyLossGate, accountMaxDrawdown = 0.9 × drawdownGate, playbookWeightCap ≤ grossExposureCap —
 * and the allocation shareCap must not exceed playbookWeightCap ÷ grossExposureCap (tolerance 1e-12). Throws RiskPolicyError.
 */
export function assertScreensMatchRiskPolicy(screens: ScreenConfig, riskPolicyVersion: string, allocation: Pick<AllocationConfig, "shareCap"> | null): void {
  const problem = accountScreenProblem(screens, riskPolicyOf(riskPolicyVersion), allocation === null ? null : allocation.shareCap);
  if (problem !== null) throw new RiskPolicyError(`r1 screens vs risk policy ${riskPolicyVersion}: ${problem}`);
}

export interface E3Addendum {
  id: "r1-e3"; parentRulerHash: string; riskPolicyVersion: string;
  scans: { activation: { minFilled: number; pMin: number }; revival: { lastN: number; pMin: number } };
  forwardSealedMinDays: number; minPriorDaysForObservation: number;
}

export interface E4Addendum {
  id: "r1-e4"; parentAddendumHash: string; complexity: ComplexityBudget; duplicateWindowDays: number;
  llm: { dailyBudgetCny: number; prices: Record<string, { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number }> };
  proposer: { maxProposals: number; minDaysBetweenRuns: number; lossCluster: { minCount: number; maxMean: number } };
}

/**
 * E5 plan decisions 4 and 5 (signed with r1-e5): the archive an agent configuration needs before its G1 may trust a replay,
 * the order in which LLM work is funded, and what an unavailable incumbent reviewer means for the day's instruction.
 */
export interface E5Addendum {
  id: "r1-e5"; parentAddendumHash: string; archive: { minCleanSealedWeeks: number; minReviewedSignals: number };
  budgetOrder: ("INCUMBENT" | "CHALLENGER_FORWARD" | "CHALLENGER_ARCHIVE" | "PROPOSER")[]; unavailablePolicy: "VETO_ALL";
}

export class UnsignedAddendumError extends Error {}

export function e3AddendumInitial(parentRulerHash: string): E3Addendum {
  return {
    id: "r1-e3", parentRulerHash, riskPolicyVersion: RISK_POLICY_PAPER_V0.id,
    scans: { activation: { minFilled: 30, pMin: 0.6 }, revival: { lastN: 20, pMin: 0.6 } },
    forwardSealedMinDays: 5, minPriorDaysForObservation: 20,
  };
}

export function addendumHash(a: E3Addendum | E4Addendum | E5Addendum): string {
  return sha256Hex(canonicalJson(a));
}

/** E4 decisions 1, 7, 9, 10 and 11. Only historical API models require entries in the signed price table. */
export function e4AddendumInitial(parentAddendumHash: string): E4Addendum {
  return {
    id: "r1-e4", parentAddendumHash,
    complexity: { maxActivePlaybooks: 8, maxLeavesPerPlaybook: 10, maxPromptChars: 8_000 },
    duplicateWindowDays: 120,
    llm: { dailyBudgetCny: 10, prices: {} },
    proposer: { maxProposals: 5, minDaysBetweenRuns: 3, lossCluster: { minCount: 5, maxMean: -0.02 } },
  };
}

/** E5 plan decisions 4, 5 and 3 (VETO_ALL). */
export function e5AddendumInitial(parentAddendumHash: string): E5Addendum {
  return {
    id: "r1-e5", parentAddendumHash,
    archive: { minCleanSealedWeeks: 8, minReviewedSignals: 40 },
    budgetOrder: ["INCUMBENT", "CHALLENGER_FORWARD", "CHALLENGER_ARCHIVE", "PROPOSER"],
    unavailablePolicy: "VETO_ALL",
  };
}

/** `live`: loaded from the signed files (loadEvolutionConfig); `test`: built by testEvolutionConfig. Runners refuse `test`. */
export type ConfigMode = "live" | "test";

export interface EvolutionConfig {
  mode: ConfigMode; ruler: RulerV1; rulerHash: string; addendum: E3Addendum; addendumHash: string;
  addendum4: E4Addendum; addendum4Hash: string;
  /**
   * The signed E5 addendum, or null while r1-e5 is missing or unsigned (E5 Task 12 writes it, the user signs it). Null is
   * allowed for every day without an agent phase (agent layer off, no agent-scope proposal in G1/G2); the agent phase
   * itself (stepAgentPhase) and the daily runner refuse a day that needs one without it.
   */
  addendum5: E5Addendum | null; addendum5Hash: string | null;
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

/** Loads `<id>.json` and requires `<id>.signature.json` to cover its hash and bind it to `parentHash` under `parentKey`. */
function loadSignedAddendum<T extends E3Addendum | E4Addendum | E5Addendum>(dir: string, id: T["id"], parentKey: "parentRulerHash" | "parentAddendumHash",
  parentHash: string): T {
  const aPath = join(dir, `${id}.json`), sPath = join(dir, `${id}.signature.json`);
  if (!existsSync(aPath)) throw new UnsignedAddendumError(`${aPath}: addendum file missing`);
  if (!existsSync(sPath)) throw new UnsignedAddendumError(`${id} is not signed: ${sPath} missing`);
  const a = readJson(aPath), sig = readJson(sPath);
  if (!isObject(a) || a.id !== id) throw new UnsignedAddendumError(`${aPath}: not an ${id} addendum`);
  if (!isObject(sig)) throw new UnsignedAddendumError(`${sPath}: expected an object`);
  if (typeof sig.signedBy !== "string" || sig.signedBy.trim() === "") throw new UnsignedAddendumError(`${sPath}: signedBy is empty`);
  const add = a as unknown as T, hash = addendumHash(add);
  if (sig.addendumHash !== hash) throw new UnsignedAddendumError(`${id} changed after signing: signature covers ${String(sig.addendumHash)}, file hashes to ${hash}`);
  if (sig[parentKey] !== parentHash || (add as unknown as Record<string, unknown>)[parentKey] !== parentHash) {
    throw new UnsignedAddendumError(`${id} is bound to another parent: expected ${parentKey} ${parentHash}`);
  }
  return add;
}

export function loadEvolutionConfig(i: { rulersDir: string; storeDir: string; namespace: string }): EvolutionConfig {
  const ruler = loadSignedRuler(i.rulersDir, "r1");
  const rulerHash = rulerV1Hash(ruler);
  const addendum = loadSignedAddendum<E3Addendum>(i.rulersDir, "r1-e3", "parentRulerHash", rulerHash);
  const addendum4 = loadSignedAddendum<E4Addendum>(i.rulersDir, "r1-e4", "parentAddendumHash", addendumHash(addendum));
  // r1-e5 is optional: absent, or present without its signature file (written but not signed yet), is null. A signature
  // file that does not cover the addendum or its parent is an error, never a silent null.
  const e5Signed = existsSync(join(i.rulersDir, "r1-e5.json")) && existsSync(join(i.rulersDir, "r1-e5.signature.json"));
  const addendum5 = e5Signed ? loadSignedAddendum<E5Addendum>(i.rulersDir, "r1-e5", "parentAddendumHash", addendumHash(addendum4)) : null;
  // Decision 4: the incumbent always runs first; a signed order that puts anything before it is refused.
  if (addendum5 !== null && (!Array.isArray(addendum5.budgetOrder) || addendum5.budgetOrder[0] !== "INCUMBENT")) {
    throw new UnsignedAddendumError(`r1-e5: budgetOrder must start with INCUMBENT, got ${JSON.stringify(addendum5.budgetOrder)}`);
  }
  const cal = loadCalibratedOrInitial();
  if (!cal.calibrated) throw new UnsignedRulerError("allocation config is not calibrated (rulers/r1-stats.json missing)");
  // A typo in the signed r1 that would hang a loop (an interval or block length ≤ 0) is refused at load (final review minor).
  const problem = statsConfigProblem(ruler.stats) ?? bootstrapProblem(ruler.bootstrap);
  if (problem !== null) throw new StatsConfigError(`r1: ${problem}`);
  // Spec revision 2026-11-28: r1's account screen and the calibrated allocation agree with r1-e3's risk policy.
  assertScreensMatchRiskPolicy(ruler.stats.screens, addendum.riskPolicyVersion, cal.allocation);
  return {
    mode: "live", ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4),
    addendum5, addendum5Hash: addendum5 === null ? null : addendumHash(addendum5),
    allocation: cal.allocation,
    profile: "base", namespace: i.namespace, storeDir: i.storeDir,
  };
}

/** Tests only: an unsigned candidate built from the initial statistics. Never use for a real run. */
export function testEvolutionConfig(over: Partial<EvolutionConfig> = {}): EvolutionConfig {
  const ruler = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL,
    certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
  });
  const rulerHash = rulerV1Hash(ruler), addendum = e3AddendumInitial(rulerHash), addendum4 = e4AddendumInitial(addendumHash(addendum));
  const addendum5 = e5AddendumInitial(addendumHash(addendum4));
  return {
    mode: "test", ruler, rulerHash, addendum, addendumHash: addendumHash(addendum), addendum4, addendum4Hash: addendumHash(addendum4),
    addendum5, addendum5Hash: addendumHash(addendum5),
    allocation: { ...ALLOCATION_CONFIG_INITIAL }, profile: "base", namespace: "test", storeDir: "test-store", ...over,
  };
}

export class TestConfigError extends Error {}

/** The daily runner and the other writing commands accept only a config loaded from the signed files. */
export function requireLiveConfig(c: EvolutionConfig): EvolutionConfig {
  if (c.mode !== "live") throw new TestConfigError(`refusing a ${String(c.mode)} config: real runs need the signed r1, r1-e3 and r1-e4 (loadEvolutionConfig)`);
  return c;
}

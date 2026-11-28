// Ruler r1: r0-draft plus the calibrated statistics (L0). Building it needs the signed D-layer certification; using it
// for a decision needs the user's signature file (loadSignedRuler). Nothing here ever creates a signature.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { splitHash } from "#data/split.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { screenConfigProblem } from "#evaluation/screens.ts";
import { StatsConfigError } from "#evaluation/stats-config.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";

export interface RulerV1 extends Ruler { parentId: string; splitHash: string; stats: StatsConfig; calibrationReportSha256: string }

export class RulerFreezeError extends Error {}
export class UnsignedRulerError extends Error {}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export function buildR1Candidate(i: {
  base: Ruler; stats: StatsConfig; certification: { certified: boolean; split_hash: string } | null; calibrationReport: string;
}): RulerV1 {
  if (i.certification === null || i.certification.certified !== true) throw new RulerFreezeError("D 层数据认证签字先于 r1");
  // Spec revision 2026-11-28: an r1 candidate carries the account-level screen fields; they are never defaulted.
  const screens = screenConfigProblem(i.stats.screens);
  if (screens !== null) throw new RulerFreezeError(`r1 的统计参数不完整：${screens}`);
  const hash = splitHash(i.base.split);
  if (hash !== i.certification.split_hash) {
    throw new RulerFreezeError(`split 哈希与 D 层认证不一致：尺子 ${hash}，认证 ${i.certification.split_hash}`);
  }
  // structuredClone: the candidate must not share (and so freeze) the caller's base/stats objects.
  const r1: RulerV1 = {
    ...structuredClone(i.base), id: "r1", parentId: i.base.id, splitHash: hash,
    stats: structuredClone(i.stats), calibrationReportSha256: sha256Hex(i.calibrationReport),
  };
  return deepFreeze(r1);
}

export function rulerV1Hash(r: RulerV1): string {
  return sha256Hex(canonicalJson(r));
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UnsignedRulerError(`${path}: unreadable (${(e as Error).message})`);
  }
}

/** The only way E3 obtains the ruler for a decision: r1.json plus a signature naming exactly its hash and a signer. */
export function loadSignedRuler(dir: string, id: string): RulerV1 {
  const rulerPath = join(dir, `${id}.json`), sigPath = join(dir, `${id}.signature.json`);
  if (!existsSync(rulerPath)) throw new UnsignedRulerError(`${rulerPath}: ruler file missing`);
  if (!existsSync(sigPath)) throw new UnsignedRulerError(`${id} is not signed: ${sigPath} missing`);
  const ruler = readJson(rulerPath);
  if (!isObject(ruler) || ruler.id !== id) throw new UnsignedRulerError(`${rulerPath}: not a ruler with id ${id}`);
  const sig = readJson(sigPath);
  if (!isObject(sig)) throw new UnsignedRulerError(`${sigPath}: expected an object`);
  if (typeof sig.signedBy !== "string" || sig.signedBy.trim() === "") throw new UnsignedRulerError(`${sigPath}: signedBy is empty`);
  if (sig.ruler !== id) throw new UnsignedRulerError(`${sigPath}: signature is for ruler ${String(sig.ruler)}, not ${id}`);
  let hash: string;
  try {
    hash = rulerV1Hash(ruler as unknown as RulerV1);
  } catch (e) {
    throw new UnsignedRulerError(`${rulerPath}: cannot be hashed (${(e as Error).message})`);
  }
  if (sig.rulerHash !== hash) throw new UnsignedRulerError(`${id} changed after signing: signature covers ${String(sig.rulerHash)}, file hashes to ${hash}`);
  // Spec revision 2026-11-28: a signed ruler without the account-level screen fields (or with the retired ones) is refused.
  const screens = isObject(ruler.stats) ? screenConfigProblem(ruler.stats.screens) : "stats missing";
  if (screens !== null) throw new StatsConfigError(`${rulerPath}: ${screens}`);
  return deepFreeze(ruler as unknown as RulerV1);
}

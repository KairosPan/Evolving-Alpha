// Execution port (design §10, E3 Task 11): how the allocation layer's frozen table reaches an executor.
//
// M3 INTEGRATION CONTRACT (also in packages/README.md):
// - M3 implements `PaperExecutionPort` and receives a `BudgetInstruction` each day.
// - Lot size, per-stock, theme and gross exposure limits, daily-loss and drawdown gates are decided entirely by the risk
//   kernel; the allocation layer only supplies shares (design §3 non-goal "portfolio optimisation").
// - The drawdown high-water mark is keyed by `highWaterMarkKey` (account, ruler hash, risk policy version). The key holds
//   no strategy version and the interface has no reset method: promotions and rollbacks cannot reset the high-water mark;
//   a reset is a manual L0 action inside M3.
// - M3's orders and fills live in the execution ledger; the evolution ledger records only `ExecutionRef`.
// - Connecting M3 is an L0 change: the `stats.divergence` threshold is set in the same change and signed by the user.
import type { Code, IsoDate } from "#data/types.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { playbookDayScore } from "#evaluation/day-score.ts";
import type { AllocationFrozen, EntrySpec, ExitPolicy, MarketState, Signal } from "#ledger/types.ts";
import { sharesFor } from "#evolution/allocation-layer.ts";

export interface BudgetLine { playbookId: string; playbookHash: string; state: MarketState; share: number }
export interface ProposedEntry { signalId: string; playbookId: string; code: Code; entry: EntrySpec; exit: ExitPolicy; slotShare: number } // share / K
export interface BudgetInstruction { effectiveDate: IsoDate; versionId: string; mode: AllocationFrozen["mode"]; lines: BudgetLine[]; entries: ProposedEntry[] }
export interface ExecutionReceipt { port: "SHADOW" | "PAPER"; receipt: string }
export interface RiskGateStatus { tripped: boolean; reason: string | null; highWaterMarkKey: { accountId: string; rulerHash: string; riskPolicyVersion: string } }

export interface ExecutionPort {
  readonly kind: "SHADOW" | "PAPER";
  /** Idempotent: the same effectiveDate and instructionHash return the same receipt. */
  submitDailyBudget(i: BudgetInstruction): ExecutionReceipt;
  /** Shadow: null. */
  accountReturns(from: IsoDate, to: IsoDate): { date: IsoDate; r: number }[] | null;
  /** Shadow: null. */
  riskGate(): RiskGateStatus | null;
  /** Shadow: 0. */
  violations(date: IsoDate): number;
}

export function instructionHash(i: BudgetInstruction): string {
  return sha256Hex(canonicalJson(i));
}

export const SHADOW_EXECUTION: ExecutionPort = Object.freeze({
  kind: "SHADOW",
  submitDailyBudget: (i: BudgetInstruction): ExecutionReceipt => ({ port: "SHADOW", receipt: `shadow:${instructionHash(i)}` }),
  accountReturns: (): null => null,
  riskGate: (): null => null,
  violations: (): number => 0,
});

export class MissingPlaybookHashError extends Error {
  constructor(playbookId: string) {
    super(`buildInstruction: playbook ${playbookId} has a positive share but no playbook hash`);
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `lines`: rows of `applied` with share > 0 (playbookId order, then state order of the table). `entries`: today's signals of
 * every playbook whose share in `labelOfSignalDate` is > 0, chosen by E0's top-K rule (priority desc, code asc; reused from
 * `playbookDayScore`), each with slotShare = share / k. A signal whose hash is not the one `hashes` gives for its playbook (an
 * in-flight challenger, a replaced old definition) is ignored.
 * `hashes` (playbookId → playbookHash, from the version in force) is supplied by the caller; a line without one throws.
 */
export function buildInstruction(frozen: AllocationFrozen, todaysSignals: readonly Signal[], k: number, labelOfSignalDate: MarketState,
  hashes: ReadonlyMap<string, string>): BudgetInstruction {
  if (!Number.isInteger(k) || k <= 0) throw new Error(`buildInstruction: k must be a positive integer, got ${k}`);
  const lines: BudgetLine[] = [];
  for (const playbookId of Object.keys(frozen.applied.shares).sort(cmp)) {
    for (const state of Object.keys(frozen.applied.shares[playbookId]!).sort(cmp) as MarketState[]) {
      const share = sharesFor(frozen.applied, playbookId, state);
      if (!(share > 0)) continue;
      const playbookHash = hashes.get(playbookId);
      if (playbookHash === undefined || playbookHash === "") throw new MissingPlaybookHashError(playbookId);
      lines.push({ playbookId, playbookHash, state, share });
    }
  }
  const entries: ProposedEntry[] = [];
  const byPlaybook = new Map<string, Signal[]>();
  // Only signals of the hash in force: an unpromoted challenger shares its incumbent's playbookId but is never executed.
  for (const s of todaysSignals) {
    if (hashes.get(s.playbookId) !== s.playbookHash) continue;
    byPlaybook.set(s.playbookId, [...(byPlaybook.get(s.playbookId) ?? []), s]);
  }
  for (const playbookId of [...byPlaybook.keys()].sort(cmp)) {
    const share = sharesFor(frozen.applied, playbookId, labelOfSignalDate);
    if (!(share > 0)) continue;
    const signals = byPlaybook.get(playbookId)!;
    const byId = new Map(signals.map((s) => [s.signalId, s]));
    // The outcomes argument is irrelevant here: only `selected` (the top-K order) is used.
    for (const id of playbookDayScore(signals, new Map(), k).selected) {
      const s = byId.get(id)!;
      entries.push({ signalId: s.signalId, playbookId, code: s.code, entry: s.entry, exit: s.exit, slotShare: share / k });
    }
  }
  return { effectiveDate: frozen.effectiveDate, versionId: frozen.versionId, mode: frozen.mode, lines, entries };
}

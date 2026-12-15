// The LLM daily budget (E4 decision 11): the cost of a run from its usage and the signed price table, and the day's spend
// folded from LlmRunRecorded. Only the proposer spends it in E4; the CLI checks canSpend before a real call (Task 13).
import type { IsoDate } from "#data/types.ts";
import type { LedgerRecord, LlmUsage } from "#ledger/types.ts";
import type { E4Addendum } from "#evolution/config.ts";

const PER_MTOK = 1_000_000;
const COST_TOL = 1e-9;

// Stable ledger identity, kept independent of future CLI defaults so old runs replay at their original cost.
export const SUBSCRIPTION_MODEL = "gpt-6.3-astra";

/**
 * Incremental API spend in CNY. Codex uses a subscription, so its runs consume quota but add no project API cost.
 * Historical API models use the signed prices for input, output and cache-read tokens per million.
 * Reasoning tokens are not charged separately (taken to be part of the output count). Null when the model has no price
 * or a price or count is not a finite non-negative number.
 */
export function costOf(usage: LlmUsage, model: string, prices: E4Addendum["llm"]["prices"]): number | null {
  const p = model === SUBSCRIPTION_MODEL ? { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0 }
    : Object.hasOwn(prices, model) ? prices[model] : null;
  if (!p) return null;
  const parts: [number, number][] = [
    [usage.inputTokens, p.inputPerMTok], [usage.outputTokens, p.outputPerMTok], [usage.cacheReadTokens, p.cacheReadPerMTok],
  ];
  if (parts.some(([n, price]) => !(Number.isFinite(n) && n >= 0 && Number.isFinite(price) && price >= 0))) return null;
  return parts.reduce((s, [n, price]) => s + (n * price) / PER_MTOK, 0);
}

/**
 * CNY spent on `date` by every LLM run recorded that day (any role). A run of unknown cost (costCny null) makes the day's
 * spend unknown: +Infinity, so canSpend refuses any further run that day (fail closed).
 */
export function spentOn(records: readonly LedgerRecord[], date: IsoDate): number {
  let sum = 0;
  for (const r of records) {
    if (r.type !== "LlmRunRecorded" || r.payload.date !== date) continue;
    if (r.payload.costCny === null) return Number.POSITIVE_INFINITY;
    sum += r.payload.costCny;
  }
  return sum;
}

/** True when the day's spend plus `estimate` stays within `dailyBudgetCny`. */
export function canSpend(records: readonly LedgerRecord[], date: IsoDate, estimate: number, dailyBudgetCny: number): boolean {
  if (!Number.isFinite(estimate) || estimate < 0) return false;
  return spentOn(records, date) + estimate <= dailyBudgetCny + COST_TOL;
}

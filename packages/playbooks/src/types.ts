import type { Code } from "#data/types.ts";
import type { DataTier, EntrySpec, ExitPolicy, MarketState } from "#ledger/types.ts";

export type StockFeature =
  | "pct_change" | "is_limit_up_close" | "is_one_word_limit_up" | "is_broken_board" | "is_limit_down_close"
  | "consecutive_boards" | "max_boards_within" | "upper_shadow_pct" | "close_to_ma" | "drawdown_from_peak"
  | "rel_strength" | "amount";
export type MarketFeature =
  | "mkt_limit_up" | "mkt_limit_down" | "mkt_broken_rate" | "mkt_max_height" | "mkt_breadth" | "mkt_prev_strong_return";
export type FeatureName = StockFeature | MarketFeature;

export type Term = { feature: FeatureName; n?: number; lag?: number } | { const: number } | { param: string };
export type Expr =
  | { all: Expr[] }
  | { any: Expr[] }
  | { not: Expr }
  | { cmp: "gt" | "gte" | "lt" | "lte" | "eq"; left: Term; right: Term };

export interface PriceRule {
  base: "SIGNAL_CLOSE" | "SIGNAL_HIGH";
  bps: number;
}

export interface PlaybookDef {
  id: string;
  family: string;
  title: string;
  sources: string[];
  dataTier: DataTier;
  allowedStates: MarketState[];
  params: Record<string, number>;
  when: Expr;
  entry: { mode: "OPEN_MARKETABLE"; upperBound: PriceRule | null } | { mode: "PASSIVE_LIMIT"; limit: PriceRule };
  exit: ExitPolicy;
  priority: Term;
  notes: string;
}

export interface PlaybookBatch {
  schema: "playbook-batch/1";
  batchId: string;
  playbooks: PlaybookDef[];
}

/** Same shape as the replay driver's SignalDraft. */
export interface PlaybookDraft {
  code: Code;
  priority: number;
  entry: EntrySpec;
  exit: ExitPolicy;
}

export class PlaybookDefinitionError extends Error {}

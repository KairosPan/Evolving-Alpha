import type { Code, DailyBar, IsoDate, Security } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { storeFromBars } from "#data/store.ts";
import { RULER_R0_DRAFT, rulerHash } from "#evaluation/ruler.ts";
import type { Signal, SlippageProfile } from "#ledger/types.ts";
import type { SettleContext } from "#replay/settle.ts";
import { sec } from "../../data/test/helpers.ts";

export const DEFAULT_DAYS: IsoDate[] = [
  "2025-02-28", "2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07", "2025-03-10", "2025-03-11",
];

/** Synthetic store over `rows`; default calendar DEFAULT_DAYS, default security sh600010. */
export function scenario(rows: DailyBar[], opts: { securities?: Security[]; days?: IsoDate[] } = {}): DailyStore {
  return storeFromBars(rows, opts.securities ?? [sec("sh600010")], opts.days ?? DEFAULT_DAYS);
}

/** Signal decided on 2025-03-03 with an unbounded open buy and a one-day hold. */
export function sig(over: Partial<Signal> & { code?: Code } = {}): Signal {
  return {
    signalId: "s1",
    playbookId: "pb",
    playbookHash: "ph",
    code: "sh600010",
    signalDate: "2025-02-28",
    decisionDate: "2025-03-03",
    priority: 0,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
    exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" },
    snapshotId: "snap",
    env: "replay",
    ...over,
  };
}

export function ctx(store: DailyStore, profile: SlippageProfile = "base"): SettleContext {
  return { store, ruler: RULER_R0_DRAFT, rulerHash: rulerHash(RULER_R0_DRAFT), profile };
}

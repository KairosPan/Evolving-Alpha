// 工程演示，不是打法: this source only exists to exercise the replay driver end to end.
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { strongPortfolio } from "#replay/reference-pool.ts";
import type { SignalSource } from "#replay/signal-source.ts";

const ID = "demo:limit-up-follow";

const limitUpFollow: SignalSource = {
  playbookId: ID,
  playbookHash: sha256Hex(canonicalJson({ id: ID, version: 1 })),
  emit(view) {
    return strongPortfolio(view).map((code) => ({
      code,
      priority: view.bar(code)?.amount ?? 0,
      entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null },
      exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
    }));
  },
};

export const DEMO_SOURCES: ReadonlyMap<string, SignalSource> = new Map([[ID, limitUpFollow]]);

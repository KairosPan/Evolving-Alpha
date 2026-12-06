import type { AsOfView } from "#data/as-of-view.ts";
import type { Code } from "#data/types.ts";
import type { EntrySpec, ExitPolicy, MarketState } from "#ledger/types.ts";

export interface SignalDraft {
  code: Code;
  priority: number;
  entry: EntrySpec;
  exit: ExitPolicy;
}

/** A playbook as the driver sees it: given what is knowable on a day, propose signals. */
export interface SignalSource {
  readonly playbookId: string;
  readonly playbookHash: string;
  emit(view: AsOfView): SignalDraft[];
}

/** A combination of playbooks; `share` is the weight given to a playbook in a market state. */
export interface ArmSpec {
  readonly armId: string;
  share(playbookId: string, state: MarketState): number;
}

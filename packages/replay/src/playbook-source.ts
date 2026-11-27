import type { CompiledPlaybook } from "#playbooks/compile.ts";
import type { Registry } from "#playbooks/registry.ts";
import type { SignalSource } from "#replay/signal-source.ts";

export function toSignalSource(c: CompiledPlaybook): SignalSource {
  return { playbookId: c.playbookId, playbookHash: c.playbookHash, emit: (view) => c.emit(view) };
}

/** One source per compiled entry, in file order; research-tier entries (no compiled form) are skipped. */
export function registrySources(reg: Registry): SignalSource[] {
  return reg.entries.flatMap((e) => (e.compiled === null ? [] : [toSignalSource(e.compiled)]));
}

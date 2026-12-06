// §8.7 fix I1: the development ledger under a revised ruler. Allocation priors, the activation and revival scans, the
// proposer's view and the testability λ concatenate the pinned development (DEV) replay ledger with the forward records,
// so after an r1 revision the DEV ledger is replayed under the new r1 with the same run parameters (range, profile, env,
// sources, arms, state rules), and its head is pinned by the RulerRevised. DEV is visible data: the replay never needs
// hidden roles (runReplay refuses them without allowHiddenRoles, which is never passed here).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { loadStore } from "#data/store.ts";
import { parseCalendarCsv } from "#data/format.ts";
import { VISIBLE_ROLES, buildSplit } from "#data/split.ts";
import { createStateLabeler } from "#features/state-labeler.ts";
import { readLedger } from "#ledger/ledger.ts";
import type { ArmRegistered, LedgerRecord, PlaybookRegistered } from "#ledger/types.ts";
import type { PlaybookLock } from "#playbooks/freeze.ts";
import type { Registry } from "#playbooks/registry.ts";
import { cashArm, literalArm } from "#replay/arms.ts";
import type { RegisteredArm } from "#replay/arms.ts";
import { runReplay } from "#replay/driver.ts";
import { registrySources } from "#replay/playbook-source.ts";
import type { EvolutionConfig } from "#evolution/config.ts";

export class DevReplayError extends Error {}

/**
 * Replays the development ledger `old` under `ruler` into `ledgerPath` (which must not exist) and returns its records.
 * `registry` must hold exactly the sources `old` was run with; `store` must cover its range (with the warm-up before it).
 */
export function replayDevLedger(i: { old: readonly LedgerRecord[]; store: DailyStore; ruler: EvolutionConfig["ruler"]; registry: Registry; lock: PlaybookLock | null; ledgerPath: string }): LedgerRecord[] {
  const rs = i.old[0];
  if (rs?.type !== "RunStarted") throw new DevReplayError("the development ledger does not start with RunStarted");
  const run = rs.payload;
  const sources = registrySources(i.registry);
  const key = (xs: readonly { playbookId: string; playbookHash: string }[]): string => xs.map((s) => `${s.playbookId}|${s.playbookHash}`).sort().join(",");
  if (key(sources) !== key(run.sources)) throw new DevReplayError("the playbook batch does not hold the sources the development ledger was run with");
  const registrations = i.old.flatMap((r): PlaybookRegistered[] => (r.type === "PlaybookRegistered" ? [r.payload] : []));
  const armRegs = i.old.flatMap((r): ArmRegistered[] => (r.type === "ArmRegistered" ? [r.payload] : []));
  const arms: RegisteredArm[] = [];
  let referenceArm = false;
  for (const a of armRegs) {
    if (a.kind === "CASH") arms.push(cashArm());
    else if (a.kind === "LITERAL") arms.push(literalArm(i.registry));
    else if (a.kind === "REFERENCE_POOL") referenceArm = true;
    else throw new DevReplayError(`the development ledger registers an arm of kind ${a.kind}, which a DEV replay cannot rebuild`);
  }
  const label = i.old.find((r) => r.type === "MarketStateLabeled");
  const stateLabeler = label?.type === "MarketStateLabeled" ? createStateLabeler(i.store) : undefined;
  if (stateLabeler !== undefined && label?.type === "MarketStateLabeled" && stateLabeler.ruleVersion !== label.payload.ruleVersion) {
    throw new DevReplayError(`the development ledger was labelled with ${label.payload.ruleVersion}, not ${stateLabeler.ruleVersion}`);
  }
  runReplay({
    store: i.store, ruler: i.ruler, sources, start: run.start, end: run.end, profile: run.profile, env: run.env, ledgerPath: i.ledgerPath,
    ...(stateLabeler === undefined ? {} : { stateLabeler }), arms: arms.map((a) => a.spec), armRegistrations: arms.map((a) => a.registration),
    registrations, referenceArm, lock: i.lock,
  });
  return readLedger(i.ledgerPath);
}

/**
 * The last day a DEV replay of `[.., end]` may read (fix N1): the settlement horizon after `end` (maxHoldDays + 1 trading
 * days, so tail signals settle as in the original replay, which loaded through the store's last day), stopping before
 * the first day of a hidden role, so the replay stays on visible (DEV) data.
 */
export function devHorizon(calendar: readonly IsoDate[], ruler: EvolutionConfig["ruler"], end: IsoDate): IsoDate {
  const split = buildSplit(calendar, ruler.split);
  const at = calendar.indexOf(end);
  if (at < 0) throw new DevReplayError(`the development ledger ends on ${end}, which is not in the calendar`);
  let horizon = end;
  for (let k = at + 1; k <= at + ruler.maxHoldDays + 1 && k < calendar.length; k++) {
    if (!VISIBLE_ROLES.has(split.roleOf(calendar[k]!))) break;
    horizon = calendar[k]!;
  }
  return horizon;
}

/** replayDevLedger over the store directory, loaded from the warm-up before the run to its settlement horizon (devHorizon). */
export function replayDevLedgerFromStore(i: { storeDir: string; old: readonly LedgerRecord[]; ruler: EvolutionConfig["ruler"]; registry: Registry; lock: PlaybookLock | null;
  ledgerPath: string; lookbackDays: number }): LedgerRecord[] {
  const rs = i.old[0];
  if (rs?.type !== "RunStarted") throw new DevReplayError("the development ledger does not start with RunStarted");
  const calendar = parseCalendarCsv(readFileSync(join(i.storeDir, "d1/calendar.csv"), "utf8"), "d1/calendar.csv");
  const from = new Date(Date.parse(`${rs.payload.start}T00:00:00Z`) - i.lookbackDays * 86_400_000).toISOString().slice(0, 10);
  const store = loadStore(i.storeDir, { from, to: devHorizon(calendar, i.ruler, rs.payload.end) });
  return replayDevLedger({ old: i.old, store, ruler: i.ruler, registry: i.registry, lock: i.lock, ledgerPath: i.ledgerPath });
}

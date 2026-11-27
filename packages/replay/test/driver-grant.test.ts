// E4 Task 5: a proposal's HiddenReplayGranted authorises hidden-role replay of exactly the hashes it lists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { Ruler } from "#evaluation/ruler.ts";
import { readLedger } from "#ledger/ledger.ts";
import { compilePlaybook } from "#playbooks/compile.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import type { PlaybookDef } from "#playbooks/types.ts";
import { HiddenRoleRangeError, UnfrozenPlaybooksError, runReplay } from "#replay/driver.ts";
import type { ReplayOptions } from "#replay/driver.ts";
import { toSignalSource } from "#replay/playbook-source.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "./fixtures.ts";

// All data here is synthetic.
const A = "sh600010", B = "sh600011";
function weekdays(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const CALENDAR = weekdays("2025-02-26", "2025-12-31");
const DATA_DAYS = CALENDAR.filter((d) => d <= "2025-03-11");
function path(code: string, limitUpOn: IsoDate[]): DailyBar[] {
  let pc = 1000;
  return DATA_DAYS.map((d) => {
    const up = limitUpOn.includes(d);
    const c = up ? Math.floor((pc * 110 + 50) / 100) : Math.round(pc * 1.01);
    const b = bar(code, d, { o: up ? Math.round(pc * 1.05) : pc, h: c, l: Math.min(pc, c) - 5, c, pc });
    pc = c;
    return b;
  });
}
const store = scenario([...path(A, ["2025-03-03"]), ...path(B, ["2025-03-03", "2025-03-05"])], { securities: [sec(A), sec(B)], days: CALENDAR });
// History ends on 2025-03-05: the range below reaches the embargo and beyond, i.e. hidden roles.
const ruler: Ruler = { ...RULER_R0_DRAFT, split: { ...RULER_R0_DRAFT.split, historyStart: "2025-02-26", historyEnd: "2025-03-05", embargoTradingDays: 1 } };

const defD = (id: string, minBoards = 1): PlaybookDef => ({
  id, family: id.slice(0, 3), title: "t", sources: ["P0001"], dataTier: "D", allowedStates: ["REPAIR"], params: { minBoards },
  when: { cmp: "gte", left: { feature: "consecutive_boards" }, right: { param: "minBoards" } },
  entry: { mode: "OPEN_MARKETABLE", upperBound: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "consecutive_boards" }, notes: "",
});
const a = compilePlaybook(defD("R05-D-a")), b = compilePlaybook(defD("R06-D-b"));
const sources = [toSignalSource(a), toSignalSource(b)];
const dir = mkdtempSync(join(tmpdir(), "replay-grant-"));
let n = 0;
const tmpPath = () => join(dir, `ledger-${n++}.jsonl`);
const opts = (over: Partial<ReplayOptions>): ReplayOptions => ({
  store, ruler, sources, start: "2025-03-03", end: "2025-03-05", profile: "base", ledgerPath: tmpPath(), ...over,
});
const grant = (playbookHashes: string[]) => ({ grantId: "p1|2025-03-12", playbookHashes });

test("a grant listing every source hash authorises hidden roles without a lock", () => {
  const s = runReplay(opts({ allowHiddenRoles: true, lock: null, hiddenRoleGrant: grant([b.playbookHash, a.playbookHash]) }));
  assert.equal(readLedger(s.ledgerPath).at(-1)?.type, "RunCompleted");
});

test("a grant missing one source hash is refused before any file is written", () => {
  const p = tmpPath();
  assert.throws(() => runReplay(opts({ ledgerPath: p, allowHiddenRoles: true, lock: null, hiddenRoleGrant: grant([a.playbookHash]) })),
    (e: unknown) => e instanceof UnfrozenPlaybooksError && e.message.includes("R06-D-b"));
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
  // Sources split between the lock and the grant: neither covers all of them, so still refused.
  const reg = buildRegistry({ schema: "playbook-batch/1", batchId: "b", playbooks: [defD("R05-D-a")] });
  const lockA = makeLock(reg, "fixed-v1", "tester", "2025-01-01");
  const p2 = tmpPath();
  assert.throws(() => runReplay(opts({ ledgerPath: p2, allowHiddenRoles: true, lock: lockA, hiddenRoleGrant: grant([b.playbookHash]) })), UnfrozenPlaybooksError);
  assert.equal(existsSync(p2) || existsSync(p2 + ".tmp"), false);
  // An empty grant authorises nothing.
  assert.throws(() => runReplay(opts({ allowHiddenRoles: true, lock: null, hiddenRoleGrant: grant([]) })), UnfrozenPlaybooksError);
});

test("without allowHiddenRoles a grant has no effect", () => {
  const p = tmpPath();
  assert.throws(() => runReplay(opts({ ledgerPath: p, hiddenRoleGrant: grant([a.playbookHash, b.playbookHash]) })), HiddenRoleRangeError);
  assert.equal(existsSync(p) || existsSync(p + ".tmp"), false);
  // A visible range runs the same with or without the grant.
  const visible = { ruler: { ...ruler, split: { ...ruler.split, historyEnd: "2025-12-31" } }, start: "2025-03-03", end: "2025-03-05" } as const;
  const x = runReplay(opts({ ...visible, hiddenRoleGrant: grant([a.playbookHash, b.playbookHash]) }));
  const y = runReplay(opts({ ...visible }));
  assert.equal(x.headHash, y.headHash);
});

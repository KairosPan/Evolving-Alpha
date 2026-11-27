import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSplit } from "#data/split.ts";
import type { IsoDate } from "#data/types.ts";
import { buildDevReport, renderDevReport } from "#evaluation/dev-report.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { devRange, forwardRange } from "#replay/ranges.ts";
import type { LedgerEvent, LedgerRecord, MarketState, Outcome, Signal } from "#ledger/types.ts";

// All data here is synthetic. 100 weekdays; devFraction 0.6 / valFraction 0.25 / embargo 3:
// idx 0-59 DEV, 60-62 EMBARGO, 63-84 VAL, 85-87 EMBARGO, 88-99 SEALED; later dates are FORWARD_*.
function weekdays(from: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const DAYS = weekdays("2026-01-05", 100);
const config = { ...RULER_R0_DRAFT.split, historyStart: DAYS[0]!, historyEnd: DAYS[99]!, devFraction: 0.6, valFraction: 0.25, embargoTradingDays: 3 };
const split = buildSplit(DAYS, config);
const AFTER = weekdays("2026-05-26", 400).filter((d) => d > DAYS[99]!);
const PUBLIC = AFTER.find((d) => split.roleOf(d) === "FORWARD_PUBLIC")!;

function seal(events: LedgerEvent[]): LedgerRecord[] {
  return events.map((e, i) => ({ ...e, seq: i + 1, prevHash: "x", hash: "x" }) as LedgerRecord);
}
function signal(id: string, date: IsoDate, state: MarketState, playbookId = "R05-D-a"): LedgerEvent {
  const s: Signal = {
    signalId: id, playbookId, playbookHash: "ph", code: "sh600010", signalDate: date, decisionDate: date, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
    state: { state, ruleVersion: "v" }, snapshotId: "s", env: "replay",
  };
  return { type: "SignalEmitted", payload: s };
}
function outcome(id: string, status: Outcome["status"], date: IsoDate, r: number | null, a: number | null = r): LedgerEvent {
  return {
    type: "OutcomeSettled",
    payload: {
      signalId: id, rulerHash: "h", profile: "base", status, fillModel: null, entry: null, exit: null, blockedDays: 0,
      corporateActionFactor: 1, r, b: null, a, tags: [], touchedDates: [date, date],
    },
  };
}
function started(certified = true): LedgerEvent {
  return {
    type: "RunStarted",
    payload: {
      runId: "run1", rulerId: "r0-draft", rulerHash: "h", datasetHash: "d", dataCertified: certified, env: "replay",
      profile: "base", start: DAYS[0]!, end: DAYS[99]!, sources: [{ playbookId: "R05-D-a", playbookHash: "ph" }],
    },
  };
}
function armDay(armId: string, date: IsoDate, state: MarketState, status: "SCORED" | "INCOMPLETE", score: number | null): LedgerEvent {
  return { type: "ArmDayScored", payload: { armId, decisionDate: date, profile: "base", state, status, score, components: [] } };
}

function records(): LedgerRecord[] {
  const [d1, d2, d3, d4, d5] = [DAYS[10]!, DAYS[11]!, DAYS[12]!, DAYS[13]!, DAYS[14]!];
  return seal([
    started(),
    { type: "MarketStateLabeled", payload: { date: d1, state: "REPAIR", candidate: "REPAIR", ruleVersion: "v" } },
    { type: "MarketStateLabeled", payload: { date: d2, state: "REPAIR", candidate: "HOLD", ruleVersion: "v" } },
    { type: "MarketStateLabeled", payload: { date: d5, state: "RETREAT", candidate: "RETREAT", ruleVersion: "v" } },
    { type: "MarketStateLabeled", payload: { date: DAYS[70]!, state: "CHAOS", candidate: "CHAOS", ruleVersion: "v" } },
    { type: "PlaybookRegistered", payload: {
      playbookId: "R05-D-a", playbookHash: "ph", family: "R05", title: "t", sources: ["P0001"], dataTier: "D",
      allowedStates: ["REPAIR"], lifecycle: "shadow", batchId: "b", batchHash: "bh" } },
    { type: "ArmRegistered", payload: { armId: "arm:literal", kind: "LITERAL", shares: [], holdDays: null } },
    signal("a1", d1, "REPAIR"), outcome("a1", "FILLED", d1, 0.02),
    signal("a2", d2, "REPAIR"), outcome("a2", "FILLED", d2, 0.04),
    signal("a3", d3, "REPAIR"), outcome("a3", "UNFILLABLE", d3, null, null),
    signal("a4", d4, "REPAIR"), outcome("a4", "MISSING", d4, null, null),
    signal("a5", d5, "RETREAT"), outcome("a5", "FILLED", d5, -0.03),
    signal("f1", PUBLIC, "REPAIR"), outcome("f1", "FILLED", PUBLIC, 0.5),
    signal("v1", DAYS[70]!, "CHAOS"), outcome("v1", "FILLED", DAYS[70]!, 0.7),
    { type: "PlaybookDayScored", payload: { playbookId: "R05-D-a", playbookHash: "ph", decisionDate: d2, profile: "base", status: "SCORED", score: 0.02, selected: ["a2"] } },
    { type: "PlaybookDayScored", payload: { playbookId: "R05-D-a", playbookHash: "ph", decisionDate: d5, profile: "base", status: "INCOMPLETE", score: null, selected: [] } },
    { type: "PlaybookDayScored", payload: { playbookId: "R05-D-a", playbookHash: "ph", decisionDate: DAYS[70]!, profile: "base", status: "SCORED", score: 0.9, selected: [] } },
    armDay("arm:literal", d1, "REPAIR", "SCORED", 0.01),
    armDay("arm:literal", d2, "REPAIR", "SCORED", 0.03),
    armDay("arm:literal", d5, "RETREAT", "INCOMPLETE", null),
    armDay("arm:literal", DAYS[70]!, "CHAOS", "SCORED", 0.99),
  ]);
}

test("only DEV outcomes are counted, by state", () => {
  const r = buildDevReport(records(), split);
  const p = r.playbooks["R05-D-a"]!;
  assert.equal(p.lifecycle, "shadow");
  assert.equal(p.total.signals, 5);
  assert.equal(p.total.filled, 3);
  assert.equal(p.byState.REPAIR!.fillRate, 2 / 3);
  assert.equal(p.byState.REPAIR!.missingRate, 1 / 4);
  assert.ok(Math.abs(p.byState.REPAIR!.meanR! - 0.03) < 1e-15);
  assert.equal(p.byState.RETREAT!.meanR, -0.03);
  assert.equal(p.byState.CHAOS, undefined);
  assert.equal(r.hiddenSignals, 2);
  assert.deepEqual(r.stateDays, { REPAIR: 2, RETREAT: 1 });
  assert.equal(r.batchId, "b");
  assert.equal(r.batchHash, "bh");
  assert.equal(r.stateRuleVersion, "v");
});

test("playbook day scores are filtered by decision-day role and bucketed by the prior state label", () => {
  const p = buildDevReport(records(), split).playbooks["R05-D-a"]!;
  assert.equal(p.total.scoredDays, 1);
  assert.equal(p.total.incompleteDays, 1);
  assert.equal(p.total.meanDayScore, 0.02);
  // The state of a decision day is the latest label strictly before it: both d2 and d5 follow a REPAIR label.
  assert.equal(p.byState.REPAIR!.scoredDays, 1);
  assert.equal(p.byState.REPAIR!.incompleteDays, 1);
  assert.equal(p.byState.RETREAT!.scoredDays, 0);
});

test("arms are averaged over scored days and incomplete days are counted", () => {
  const a = buildDevReport(records(), split).arms["arm:literal"]!;
  assert.equal(a.total.scoredDays, 2);
  assert.equal(a.total.incompleteDays, 1);
  assert.ok(Math.abs(a.total.meanScore! - 0.02) < 1e-15);
  assert.equal(a.byState.REPAIR!.scoredDays, 2);
  assert.equal(a.byState.RETREAT!.incompleteDays, 1);
  assert.equal(a.byState.RETREAT!.meanScore, null);
  assert.equal(a.byState.CHAOS, undefined);
});

test("rendering states scope and never prints hidden roles", () => {
  const text = renderDevReport({ ...buildDevReport(records(), split), dataCertified: false });
  assert.match(text, /^工程报告：不作有效性声明\n探索性结果：历史数据尚未认证\n统计范围：DEV\n/);
  assert.doesNotMatch(text, /VAL|SEALED|FORWARD/);
  assert.match(text, /R05-D-a/);
  assert.match(text, /arm:literal/);
});

test("a forward report counts only FORWARD_PUBLIC", () => {
  const r = buildDevReport(records(), split, ["FORWARD_PUBLIC"]);
  assert.equal(r.playbooks["R05-D-a"]!.total.signals, 1);
  assert.equal(r.hiddenSignals, 6);
  assert.match(renderDevReport(r), /^工程报告：不作有效性声明\n统计范围：FORWARD_PUBLIC\n/);
});

test("dev and forward ranges", () => {
  assert.deepEqual(devRange(split, DAYS, 10, 5), { from: DAYS[10], to: DAYS[54] });
  assert.throws(() => devRange(split, DAYS, 60, 5), RangeError);
  const calendar = [...DAYS, ...AFTER.slice(0, 4)];
  assert.deepEqual(forwardRange(split, calendar, calendar[103]!), { from: calendar[100], to: calendar[103] });
  assert.equal(forwardRange(split, DAYS, DAYS[99]!), null);
});

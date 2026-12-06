import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSplit } from "#data/split.ts";
import type { IsoDate } from "#data/types.ts";
import { buildReport, renderReport } from "#evaluation/report.ts";
import type { ReplayReport } from "#evaluation/report.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import type { LedgerEvent, LedgerRecord, Outcome, Signal } from "#ledger/types.ts";

// All data here is synthetic. 20 weekdays from 2026-01-05 with devFraction 0.5 / valFraction 0.25 / embargo 1:
// idx 0-9 DEV, 10 EMBARGO, 11-14 VAL, 15 EMBARGO, 16-19 SEALED; later dates are FORWARD_*.
function weekdays(from: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const DAYS = weekdays("2026-01-05", 20);
const split = buildSplit(DAYS, {
  ...RULER_R0_DRAFT.split, historyStart: DAYS[0]!, historyEnd: DAYS[19]!, devFraction: 0.5, valFraction: 0.25, embargoTradingDays: 1,
});

function seal(events: LedgerEvent[]): LedgerRecord[] {
  return events.map((e, i) => ({ ...e, seq: i + 1, prevHash: "x", hash: "x" }) as LedgerRecord);
}
function started(certified = true): LedgerEvent {
  return {
    type: "RunStarted",
    payload: {
      runId: "run1", rulerId: "r0-draft", rulerHash: "h", datasetHash: "d", dataCertified: certified, env: "replay",
      profile: "base", start: DAYS[0]!, end: DAYS[19]!, sources: [{ playbookId: "pb", playbookHash: "ph" }],
    },
  };
}
function signal(id: string, date: IsoDate): LedgerEvent {
  const s: Signal = {
    signalId: id, playbookId: "pb", playbookHash: "ph", code: "sh600010", signalDate: date, decisionDate: date, priority: 1,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: null }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
    state: { state: "UNKNOWN", ruleVersion: "none" }, snapshotId: "s", env: "replay",
  };
  return { type: "SignalEmitted", payload: s };
}
function outcome(id: string, status: Outcome["status"], date: IsoDate, r: number | null, a: number | null): LedgerEvent {
  return {
    type: "OutcomeSettled",
    payload: {
      signalId: id, rulerHash: "h", profile: "base", status, fillModel: null, entry: null, exit: null, blockedDays: 0,
      corporateActionFactor: 1, r, b: null, a, tags: [], touchedDates: [date, date],
    },
  };
}

function minimalReport(): ReplayReport {
  return { runId: "r", rulerId: "r0-draft", profile: "base", dataCertified: true, byPlaybook: {}, rejected: 0, pending: 0, scoredDays: 0, incompleteDays: 0 };
}

function firstForward(role: "FORWARD_PUBLIC" | "FORWARD_SEALED"): IsoDate {
  const d = weekdays("2026-02-03", 200).find((x) => split.roleOf(x) === role);
  assert.ok(d !== undefined, `no ${role} date found`);
  return d;
}

test("hidden roles never appear in the report", () => {
  const events: LedgerEvent[] = [started()];
  const dates = [DAYS[2]!, DAYS[12]!, DAYS[17]!, firstForward("FORWARD_PUBLIC"), firstForward("FORWARD_SEALED")];
  assert.deepEqual(dates.map((d) => split.roleOf(d)), ["DEV", "VAL", "SEALED", "FORWARD_PUBLIC", "FORWARD_SEALED"]);
  dates.forEach((d, i) => {
    events.push(signal(`s${i}`, d), outcome(`s${i}`, "FILLED", d, 0.01, 0.005));
  });
  const rep = buildReport(seal(events), split);
  const pb = rep.byPlaybook["pb"]!;
  assert.deepEqual(Object.keys(pb.visible).sort(), ["DEV", "FORWARD_PUBLIC"]);
  assert.equal(pb.hiddenSignals, 3);
  assert.doesNotMatch(renderReport(rep), /VAL|SEALED|EMBARGO|OUT_OF_RANGE/);
});

test("totals count only visible-role records", () => {
  const rej = (date: IsoDate): LedgerEvent => ({
    type: "SignalRejected", payload: { playbookId: "pb", playbookHash: "ph", code: "sh600010", signalDate: date, reason: "X" },
  });
  const day = (date: IsoDate, status: "SCORED" | "INCOMPLETE"): LedgerEvent => ({
    type: "PlaybookDayScored",
    payload: { playbookId: "pb", playbookHash: "ph", decisionDate: date, profile: "base", status, score: status === "SCORED" ? 0 : null, selected: [] },
  });
  const rep = buildReport(seal([
    started(),
    rej(DAYS[1]!), rej(DAYS[12]!), rej(DAYS[17]!),
    day(DAYS[1]!, "SCORED"), day(DAYS[2]!, "INCOMPLETE"), day(DAYS[12]!, "SCORED"), day(DAYS[17]!, "INCOMPLETE"),
    signal("pv", DAYS[3]!), signal("ph", DAYS[13]!), // pending: one DEV, one VAL
  ]), split);
  assert.equal(rep.rejected, 1);
  assert.equal(rep.scoredDays, 1);
  assert.equal(rep.incompleteDays, 1);
  assert.equal(rep.pending, 1);
});

test("an uncertified store is labelled exploratory", () => {
  const text = renderReport({ ...minimalReport(), dataCertified: false });
  assert.match(text, /^工程报告：不作有效性声明\n探索性结果：历史数据尚未认证/);
  assert.doesNotMatch(renderReport(minimalReport()), /探索性/);
});

test("fill rate and means are computed from visible outcomes only", () => {
  const events: LedgerEvent[] = [
    started(),
    signal("a", DAYS[1]!), outcome("a", "FILLED", DAYS[1]!, 0.02, 0.01),
    signal("b", DAYS[2]!), outcome("b", "FILLED", DAYS[2]!, 0.04, 0.03),
    signal("c", DAYS[3]!), outcome("c", "UNFILLABLE", DAYS[3]!, null, null),
    signal("h", DAYS[12]!), outcome("h", "FILLED", DAYS[12]!, 0.5, 0.5), // VAL: must not leak into the means
    signal("p", DAYS[4]!), // pending, visible
  ];
  const rep = buildReport(seal(events), split);
  const dev = rep.byPlaybook["pb"]!.visible.DEV!;
  assert.equal(dev.signals, 4);
  assert.equal(dev.filled, 2);
  assert.equal(dev.unfillable, 1);
  assert.equal(dev.fillRate, 2 / 3);
  assert.ok(Math.abs(dev.meanR! - 0.03) < 1e-12);
  assert.ok(Math.abs(dev.meanA! - 0.02) < 1e-12);
  assert.equal(rep.pending, 1);
  assert.equal(rep.byPlaybook["pb"]!.hiddenSignals, 1);
});

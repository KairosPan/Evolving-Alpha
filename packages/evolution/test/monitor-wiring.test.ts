import { test } from "node:test";
import assert from "node:assert/strict";
import type { IsoDate } from "#data/types.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { validateEvent } from "#ledger/ledger.ts";
import type { LedgerEvent, LedgerRecord, MonitorChecked, MonitorId, ScopeDef, VersionRegistered } from "#ledger/types.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { SHADOW_EXECUTION } from "#evolution/execution-port.ts";
import type { ExecutionPort } from "#evolution/execution-port.ts";
import { foldVersions, genesisVersion } from "#evolution/versions.ts";
import { foldAllocationMode, foldFreezes, manualFreeze, runMonitors } from "#evolution/monitor-wiring.ts";

// All data here is synthetic. Statistics come from the unsigned test candidate (buildR1Candidate(STATS_R1_INITIAL)),
// whose monitor config is MONITOR_INITIAL; nothing below hardcodes a threshold.
const STATS: StatsConfig = testEvolutionConfig().ruler.stats;

const CAL: IsoDate[] = [];
for (let t = Date.parse("2026-01-05T00:00:00Z"); CAL.length < 300; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6 !== 0) CAL.push(d.toISOString().slice(0, 10));
}
const next = (d: IsoDate): IsoDate => CAL[CAL.indexOf(d) + 1]!;
const dayIndex = (d: IsoDate): number => {
  const i = CAL.indexOf(d);
  if (i < 0) throw new Error(`not a trading day: ${d}`);
  return i;
};

const pb = (id: string, status: "shadow" | "active" | "retired"): ScopeDef => ({ kind: "playbook", playbookId: id, playbookHash: `h-${id}`, status });

const genesis = (scopes: Record<string, ScopeDef>): VersionRegistered => genesisVersion({
  scopes: { allocation_config: { kind: "allocation_config", configHash: "c0" }, agent: { kind: "agent", configHash: null }, ...scopes },
  rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: CAL[0]!,
});

class World {
  records: LedgerRecord[] = [];
  private stats: StatsConfig;
  private port: ExecutionPort;
  constructor(g: VersionRegistered, stats: StatsConfig = STATS, port: ExecutionPort = SHADOW_EXECUTION) {
    this.stats = stats;
    this.port = port;
    this.add({ type: "VersionRegistered", payload: g });
  }
  add(e: LedgerEvent): void {
    validateEvent(e);
    const seq = this.records.length;
    this.records.push({ ...e, seq, prevHash: "p", hash: `h${seq}` } as LedgerRecord);
  }
  arm(armId: string, day: number, score: number | null): void {
    this.add({
      type: "ArmDayScored",
      payload: { armId, decisionDate: CAL[day]!, profile: "base", state: "UNKNOWN", status: score === null ? "INCOMPLETE" : "SCORED", score, components: [] },
    });
  }
  playbookDay(id: string, day: number, complete: boolean): void {
    this.add({
      type: "PlaybookDayScored",
      payload: { playbookId: id, playbookHash: `h-${id}`, decisionDate: CAL[day]!, profile: "base", status: complete ? "SCORED" : "INCOMPLETE", score: complete ? 0 : null, selected: [] },
    });
  }
  rollback(day: number): void {
    this.add({ type: "Rollback", payload: { scope: "playbook:A", fromVersionId: "v-from", toVersionId: "v-to", effectiveDate: next(CAL[day]!), cause: "OBSERVATION", proposalId: null } });
  }
  /** Runs the monitors for CAL[day], appends their events and returns them. */
  run(day: number): LedgerEvent[] {
    const out = runMonitors({
      records: this.records, versions: foldVersions(this.records), stats: this.stats, date: CAL[day]!,
      nextTradingDay: next, prevTradingDay: (d) => CAL[CAL.indexOf(d) - 1] ?? null, port: this.port, decisionDayIndex: dayIndex,
    });
    for (const e of out) this.add(e);
    return out;
  }
}

const check = (events: readonly LedgerEvent[], m: MonitorId): MonitorChecked => {
  const found = events.filter((e) => e.type === "MonitorChecked" && e.payload.monitor === m);
  assert.equal(found.length, 1, `exactly one MonitorChecked for ${m}`);
  return found[0]!.payload as MonitorChecked;
};
type PayloadOf = { [E in LedgerEvent as E["type"]]: E["payload"] };
const ofType = <T extends LedgerEvent["type"]>(events: readonly LedgerEvent[], type: T): PayloadOf[T][] =>
  events.filter((e) => e.type === type).map((e) => e.payload as unknown as PayloadOf[T]);

test("incumbent versus cash: twenty losing days send every active playbook back to shadow", () => {
  const g = genesis({ "playbook:A": pb("A", "active"), "playbook:B": pb("B", "active"), "playbook:C": pb("C", "shadow") });
  const w = new World(g);
  for (let day = 1; day <= 20; day++) {
    w.arm("arm:incumbent", day, -0.01);
    const out = w.run(day);
    const c = check(out, "INCUMBENT_VS_CASH");
    if (day < STATS.monitor.minDays) {
      assert.equal(c.status, "UNARMED", `day ${day}`);
      assert.equal(ofType(out, "VersionRegistered").length, 0);
      continue;
    }
    assert.equal(c.status, "TRIGGERED");
    // A constant −0.01 window has zero variance (z = −∞): stat is null and the action carries n, mean and the sign of z.
    assert.equal(c.stat, null);
    assert.match(c.action ?? "", new RegExp(`^ALL_ACTIVE_TO_SHADOW n=${STATS.monitor.minDays} mean=-0\\.01\\d* z=-inf$`));
    const [v] = ofType(out, "VersionRegistered");
    assert.ok(v);
    assert.equal(v.reason, "MONITOR");
    assert.equal(v.effectiveDate, next(CAL[20]!));
    assert.deepEqual(v.changed, ["playbook:A", "playbook:B"]);
    assert.deepEqual(v.scopes["playbook:A"], pb("A", "shadow"));
    assert.deepEqual(v.scopes["playbook:B"], pb("B", "shadow"));
    assert.deepEqual(v.scopes["playbook:C"], pb("C", "shadow"));
    assert.deepEqual(v.previous["playbook:A"], pb("A", "active"));
    assert.deepEqual(v.previous["playbook:B"], pb("B", "active"));
    const notices = ofType(out, "Notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.level, "WARN");
    // Action events follow their own MonitorChecked.
    const i = out.findIndex((e) => e.type === "MonitorChecked" && e.payload.monitor === "INCUMBENT_VS_CASH");
    assert.deepEqual(out.slice(i + 1, i + 3).map((e) => e.type), ["VersionRegistered", "Notice"]);
  }
  // The trigger is acted on once: the next day neither re-triggers nor writes another version.
  w.arm("arm:incumbent", 21, 0);
  const out = w.run(21);
  assert.notEqual(check(out, "INCUMBENT_VS_CASH").status, "TRIGGERED");
  assert.equal(ofType(out, "VersionRegistered").length, 0);
  assert.equal(foldVersions(w.records).current().reason, "MONITOR");
});

test("adaptive versus static switches to static and back after non-inferiority", () => {
  const w = new World(genesis({ "playbook:A": pb("A", "active") }));
  assert.equal(foldAllocationMode(w.records), "ADAPTIVE");
  for (let day = 1; day <= 20; day++) {
    w.arm("arm:adaptive", day, -0.01);
    w.arm("arm:static", day, 0);
    const out = w.run(day);
    if (day < 20) {
      assert.equal(foldAllocationMode(w.records), "ADAPTIVE", `day ${day}`);
      continue;
    }
    assert.equal(check(out, "ADAPTIVE_VS_STATIC").status, "TRIGGERED");
    assert.deepEqual(ofType(out, "Notice").map((n) => n.level), ["WARN"]);
  }
  assert.equal(foldAllocationMode(w.records), "STATIC");
  for (let day = 21; day <= 40; day++) {
    w.arm("arm:adaptive", day, 0.002);
    w.arm("arm:static", day, 0.002);
    const out = w.run(day);
    const c = check(out, "ADAPTIVE_VS_STATIC");
    if (day - 20 < STATS.nonInferiority.minDays) {
      assert.notEqual(c.status, "RECOVERED", `day ${day}`);
      assert.equal(foldAllocationMode(w.records), "STATIC", `day ${day}`);
      continue;
    }
    assert.equal(c.status, "RECOVERED");
  }
  assert.equal(foldAllocationMode(w.records), "ADAPTIVE");
  // The switch does not touch versions or freezes.
  assert.equal(foldVersions(w.records).versions.length, 1);
  assert.deepEqual(foldFreezes(w.records), { slowLoop: false, allocation: false, promotions: false, gates: false });
});

test("three rollbacks within 60 decision days freeze the slow loop until a human unfreezes it", () => {
  const w = new World(genesis({ "playbook:A": pb("A", "active") }));
  const frozenOn: number[] = [];
  for (let day = 1; day <= 200; day++) {
    if (day === 10 || day === 40 || day === 69) w.rollback(day);
    const out = w.run(day);
    const freezes = ofType(out, "EvolutionFrozen");
    if (freezes.length > 0) {
      frozenOn.push(day);
      assert.deepEqual(freezes, [{ kind: "SLOW_LOOP", on: true, cause: "ROLLBACK_COUNT", by: null, date: CAL[day]! }]);
      assert.equal(check(out, "ROLLBACK_COUNT").status, "TRIGGERED");
      assert.deepEqual(ofType(out, "Notice").map((n) => n.level), ["WARN"]);
    }
  }
  assert.deepEqual(frozenOn, [69]);
  assert.equal(foldFreezes(w.records).slowLoop, true);
  w.add(manualFreeze("SLOW_LOOP", false, "user", CAL[200]!));
  assert.equal(foldFreezes(w.records).slowLoop, false);

  // Seen a day late (the gates write today's rollback after the monitors run), the window is still anchored at the rollback.
  const late = new World(genesis({ "playbook:A": pb("A", "active") }));
  for (let day = 1; day <= 70; day++) {
    late.run(day);
    if (day === 10 || day === 40 || day === 69) late.rollback(day);
  }
  assert.equal(foldFreezes(late.records).slowLoop, true);

  // Three rollbacks spanning 60 decision days do not alarm.
  const spread = new World(genesis({ "playbook:A": pb("A", "active") }));
  for (let day = 1; day <= 80; day++) {
    if (day === 10 || day === 40 || day === 70) spread.rollback(day);
    spread.run(day);
  }
  assert.equal(foldFreezes(spread.records).slowLoop, false);
});

test("Review Focus 4: an incomplete-rate alarm pauses gates and recovers automatically", () => {
  const w = new World(genesis({ "playbook:A": pb("A", "shadow"), "playbook:R": pb("R", "retired") }));
  const events: { day: number; on: boolean }[] = [];
  for (let day = 1; day <= 60; day++) {
    w.playbookDay("A", day, !(day >= 38 && day <= 40));
    w.playbookDay("R", day, false); // a retired playbook's incomplete days do not count
    // Nor do those of another hash of A (an in-flight challenger or a replaced definition): only the hash in force counts.
    w.add({ type: "PlaybookDayScored", payload: { playbookId: "A", playbookHash: "h-A-challenger", decisionDate: CAL[day]!, profile: "base", status: "INCOMPLETE", score: null, selected: [] } });
    const out = w.run(day);
    for (const f of ofType(out, "EvolutionFrozen")) {
      assert.equal(f.kind, "GATES");
      assert.equal(f.cause, "INCOMPLETE_RATE");
      assert.equal(f.by, null);
      events.push({ day, on: f.on });
      assert.equal(check(out, "INCOMPLETE_RATE").status, f.on ? "TRIGGERED" : "RECOVERED");
    }
    if (day === 57) assert.equal(foldFreezes(w.records).gates, true);
  }
  // 3 of the last 20 decision days on day 40; on day 58 the window (39..58) holds 2 of 20, i.e. not above 10 %.
  assert.deepEqual(events, [{ day: 40, on: true }, { day: 58, on: false }]);
  assert.equal(foldFreezes(w.records).gates, false);
});

test("divergence, paper risk gate and agent monitors are not applicable in shadow", () => {
  const w = new World(genesis({ "playbook:A": pb("A", "active") }));
  assert.equal(STATS.divergence, null);
  const out = w.run(1);
  const order = out.filter((e) => e.type === "MonitorChecked").map((e) => (e.payload as MonitorChecked).monitor);
  assert.deepEqual(order, ["OBSERVATION", "AGENT_VS_RULE", "ADAPTIVE_VS_STATIC", "INCUMBENT_VS_CASH", "ROLLBACK_COUNT", "DIVERGENCE", "PAPER_RISK_GATE", "INCOMPLETE_RATE"]);
  assert.equal(check(out, "DIVERGENCE").status, "NOT_APPLICABLE");
  assert.equal(check(out, "PAPER_RISK_GATE").status, "NOT_APPLICABLE");
  assert.equal(check(out, "AGENT_VS_RULE").status, "NOT_APPLICABLE");
  assert.equal(out.length, 8);
});

test("a paper port arms divergence and the risk gate; divergence freezes promotions, the risk gate is only recorded", () => {
  const stats: StatsConfig = { ...STATS, divergence: { window: 20, tolerance: 0.05 } };
  let tripped = false;
  const paper: ExecutionPort = {
    kind: "PAPER",
    submitDailyBudget: () => ({ port: "PAPER", receipt: "x" }),
    accountReturns: (from, to) => CAL.filter((d) => d >= from && d <= to).map((date) => ({ date, r: 0 })),
    riskGate: () => ({ tripped, reason: tripped ? "DAILY_LOSS" : null, highWaterMarkKey: { accountId: "a", rulerHash: "r1", riskPolicyVersion: "risk-paper-v0" } }),
    violations: () => 0,
  };
  const w = new World(genesis({ "playbook:A": pb("A", "active") }), stats, paper);
  const frozen: number[] = [];
  for (let day = 1; day <= 22; day++) {
    w.arm("arm:incumbent", day, 0.005); // compounded ≈ +10.5 % over 20 days against a flat account
    tripped = day === 22;
    const out = w.run(day);
    const d = check(out, "DIVERGENCE");
    if (day < 20) assert.equal(d.status, "UNARMED", `day ${day}`);
    if (ofType(out, "EvolutionFrozen").some((f) => f.kind === "PROMOTIONS" && f.on && f.cause === "DIVERGENCE")) frozen.push(day);
    const r = check(out, "PAPER_RISK_GATE");
    assert.equal(r.status, day === 22 ? "TRIGGERED" : "ARMED");
  }
  assert.deepEqual(frozen, [20]);
  assert.equal(foldFreezes(w.records).promotions, true);
  // The tripped risk gate writes nothing besides its MonitorChecked: M3 enforces it.
  assert.equal(foldFreezes(w.records).slowLoop, false);
  w.add(manualFreeze("PROMOTIONS", false, "user", CAL[22]!));
  assert.equal(foldFreezes(w.records).promotions, false);
  // The divergence persists, but only days scored after the manual release count: no re-freeze until a full new window.
  tripped = false;
  const window = stats.divergence!.window;
  for (let day = 23; day <= 22 + window; day++) {
    w.arm("arm:incumbent", day, 0.005);
    const out = w.run(day);
    const full = day - 22 >= window;
    assert.equal(ofType(out, "EvolutionFrozen").some((f) => f.kind === "PROMOTIONS" && f.on), full, `day ${day}`);
    assert.equal(check(out, "DIVERGENCE").status, full ? "TRIGGERED" : "UNARMED", `day ${day}`);
  }
  assert.equal(foldFreezes(w.records).promotions, true);
});

test("manual freezes: the allocation emergency stop and an empty operator name", () => {
  const w = new World(genesis({}));
  w.add(manualFreeze("ALLOCATION", true, "user", CAL[3]!));
  assert.deepEqual(foldFreezes(w.records), { slowLoop: false, allocation: true, promotions: false, gates: false });
  assert.deepEqual(manualFreeze("SLOW_LOOP", true, "user", CAL[3]!), {
    type: "EvolutionFrozen", payload: { kind: "SLOW_LOOP", on: true, cause: "MANUAL", by: "user", date: CAL[3]! },
  });
  assert.throws(() => manualFreeze("SLOW_LOOP", true, " ", CAL[3]!), /by/);
});

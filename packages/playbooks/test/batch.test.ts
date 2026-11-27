import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { asOf } from "#data/as-of-view.ts";
import { boardOf, limitPrices } from "#data/rules.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { readLock, verifyLock } from "#playbooks/freeze.ts";
import { buildRegistry, loadBatch, missingCitations } from "#playbooks/registry.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

// Generic checks only: nothing here names or asserts a specific playbook, so the list can change in batch-1.json alone.
const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const BATCH_PATH = path("../data/batch-1.json");
const LOCK_PATH = path("../data/batch-1.lock.json");
const EXTRACTED_PATH = path("../../../references/lunhui/extracted.txt");
const batch = loadBatch(BATCH_PATH);

test("the batch file is valid, cited and compilable", () => {
  assert.equal(batch.schema, "playbook-batch/1");
  assert.ok(batch.playbooks.length >= 3 && batch.playbooks.length <= 5, String(batch.playbooks.length));
  assert.deepEqual(missingCitations(batch, readFileSync(EXTRACTED_PATH, "utf8")), []);
  for (const e of buildRegistry(batch).entries) {
    assert.equal(e.lifecycle, e.def.dataTier === "D" ? "shadow" : "research");
    assert.ok(e.def.exit.maxHoldDays >= 1 && e.def.exit.maxHoldDays <= RULER_R0_DRAFT.maxHoldDays, e.def.id);
  }
});

/** 70 weekdays from 2025-01-06 (holidays ignored: the calendar is synthetic). */
function weekdays(from: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); out.length < n; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10) as IsoDate);
  }
  return out;
}

/** Deterministic daily paths with limit-up streaks, broken boards, big down days, upper shadows and pullbacks. */
function syntheticStore() {
  const days = weekdays("2025-01-06", 70);
  const codes = [
    ...Array.from({ length: 24 }, (_, i) => `sh6000${String(10 + i)}`),
    ...Array.from({ length: 6 }, (_, i) => `sz0000${String(10 + i)}`),
    "sh688001", "sz300750", "sh600999",
  ];
  let seed = 20250106;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const rows: DailyBar[] = [];
  for (const code of codes) {
    const rw = code === "sh600999";
    const pct = boardOf(code) === "MAIN" ? (rw ? 5 : 10) : 20; // percent, as limitPrices expects
    let pc = 1000 + Math.floor(rnd() * 2000);
    let streak = 0;
    for (const date of days) {
      const { up, down } = limitPrices(pc, pct);
      const u = rnd();
      let o: number, h: number, l: number, c: number;
      if (streak > 0 || u < 0.12) {
        // limit-up day; sometimes one-word, sometimes broken (touches the limit, closes below)
        const kind = rnd();
        streak = streak > 0 && rnd() < 0.3 ? 0 : streak + 1;
        if (kind < 0.25) [o, h, l, c] = [up, up, up, up];
        else if (kind < 0.45) [o, h, l, c] = [pc, up, pc - 10, Math.round(pc * 1.03)];
        else [o, h, l, c] = [Math.round(pc * 1.02), up, Math.round(pc * 0.99), up];
      } else if (u < 0.22) {
        streak = 0;
        [o, h, l, c] = [Math.round(pc * 0.99), Math.round(pc * 1.0), down, Math.max(down, Math.round(pc * 0.93))];
      } else if (u < 0.32) {
        streak = 0;
        [o, h, l, c] = [pc, Math.min(up, Math.round(pc * 1.08)), Math.round(pc * 0.98), Math.round(pc * 1.01)];
      } else {
        streak = 0;
        const r = (rnd() - 0.5) * 0.08;
        c = Math.min(up, Math.max(down, Math.round(pc * (1 + r))));
        o = Math.min(up, Math.max(down, Math.round(pc * (1 + r / 2))));
        h = Math.min(up, Math.max(o, c) + Math.floor(rnd() * 20));
        l = Math.max(down, Math.min(o, c) - Math.floor(rnd() * 20));
      }
      h = Math.max(h, o, c);
      l = Math.min(l, o, c);
      rows.push(bar(code, date, { o, h, l, c, pc, rw }));
      pc = c;
    }
  }
  // One slow path: a six-board run, a month-long slide of about a third, then a flat base.
  let pc = 1000;
  days.forEach((date, i) => {
    const { up } = limitPrices(pc, 10);
    const c = i >= 10 && i < 16 ? up : i >= 16 && i < 36 ? Math.round(pc * 0.979) : Math.round(pc * (i % 2 === 0 ? 1.004 : 0.996));
    rows.push(bar("sh600100", date, { o: pc, h: c === up ? up : Math.max(pc, c) + 5, l: Math.min(pc, c) - 5, c, pc }));
    pc = c;
  });
  codes.push("sh600100");
  return { days, store: scenario(rows, { days, securities: codes.map((c) => sec(c)) }) };
}

test("every playbook emits deterministically on a synthetic store", () => {
  const { days, store } = syntheticStore();
  let total = 0;
  for (const e of buildRegistry(batch).entries) {
    if (e.lifecycle !== "shadow" || e.compiled === null) continue;
    for (const day of days) {
      const first = e.compiled.emit(asOf(store, day));
      const second = e.compiled.emit(asOf(store, day));
      assert.deepEqual(second, first, `${e.def.id} @ ${day}`);
      for (const d of first) {
        assert.equal(boardOf(d.code), "MAIN", `${e.def.id} @ ${day}: ${d.code}`);
        assert.notEqual(d.code, "sh600999", `${e.def.id} @ ${day}: risk-warned code emitted`);
        assert.ok(Number.isFinite(d.priority), `${e.def.id} @ ${day}: priority ${d.priority}`);
      }
      total += first.length;
    }
  }
  assert.ok(total > 0, "the synthetic store should trigger at least one draft across the batch");
});

test("the lock, if present, matches the batch", () => {
  const lock = readLock(LOCK_PATH);
  if (lock !== null) assert.deepEqual(verifyLock(lock, buildRegistry(batch), stateRulesVersion(STATE_RULES_V1)), { ok: true });
});

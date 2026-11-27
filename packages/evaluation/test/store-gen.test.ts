import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Code, DailyBar, IsoDate } from "#data/types.ts";
import { loadStore } from "#data/store.ts";
import { limitPct, limitPrices } from "#data/rules.ts";
import { settleSignal } from "#replay/settle.ts";
import type { Signal } from "#ledger/types.ts";
import { synthStore } from "../sim/store-gen.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { ctx, sig } from "../../replay/test/fixtures.ts";

const CFG = { days: 120, startDate: "2030-01-01", stocks: 30, dailySd: 0.03, limitUpProb: 0.03,
  oneWordStreaks: [{ code: "sh600100", startDay: 50, length: 4 }], seed: 3 };

function groupByDate(bars: DailyBar[]): Record<IsoDate, DailyBar[]> {
  const out: Record<IsoDate, DailyBar[]> = {};
  for (const b of bars) (out[b.date] ??= []).push(b);
  return out;
}
function sigAt(code: Code, signalDate: IsoDate, decisionDate: IsoDate): Signal {
  return sig({ code, signalDate, decisionDate });
}

test("a synthetic store passes the E0 loader", () => {
  const s = synthStore(CFG), dir = mkdtempSync(join(tmpdir(), "synth-"));
  writeStoreDir(dir, { calendar: s.tradingDays, securities: s.securities, days: groupByDate(s.bars) });
  assert.equal(loadStore(dir).datasetHash, loadStore(dir).datasetHash);
  assert.equal(loadStore(dir).lastDate, s.tradingDays.at(-1));
});

test("bars respect integer cents, OHLC relations, limit prices and the cost identity", () => {
  const s = synthStore(CFG);
  let limitUps = 0;
  for (const b of s.bars) {
    for (const v of [b.open, b.high, b.low, b.close, b.preclose, b.volume, b.amount]) assert.ok(Number.isSafeInteger(v));
    assert.ok(b.low >= 1 && b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close));
    assert.equal(b.amount, b.volume * b.close);
    assert.equal(b.riskWarning, false);
    if (b.code === "sh000001") continue;
    const { up, down } = limitPrices(b.preclose, limitPct(b.code, b.date, false));
    assert.ok(b.high <= up && b.low >= down);
    if (b.close === up) limitUps++;
  }
  assert.ok(limitUps > 0);
  assert.equal(s.store.bar("sh600100", s.tradingDays[0]!)!.preclose, 1000);
  assert.ok(s.securities.every((x) => x.listDate < "2030-01-01"));
});

test("one-word streak days are one-word limit-up and buying the next day is unfillable", () => {
  const s = synthStore(CFG), d = s.tradingDays;
  for (let i = 50; i < 54; i++) { const b = s.store.bar("sh600100", d[i]!)!; assert.ok(b.open === b.high && b.low === b.close && b.open === b.close); }
  const o = settleSignal(sigAt("sh600100", d[50]!, d[51]!), ctx(s.store));
  assert.equal(o.status, "UNFILLABLE");
});

test("same seed gives identical bars", () => { assert.deepEqual(synthStore(CFG).bars, synthStore(CFG).bars); });

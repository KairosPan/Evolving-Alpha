import test from "node:test";
import assert from "node:assert/strict";
import { buildSplit, isSealedWeek, splitHash, visibilityOf, VISIBLE_ROLES } from "#data/split.ts";
import type { IsoDate } from "#data/types.ts";

function isoOf(ms: number): IsoDate {
  return new Date(ms).toISOString().slice(0, 10);
}

// Synthetic: consecutive weekdays from 2020-01-02.
function weekdays(count: number): IsoDate[] {
  const out: IsoDate[] = [];
  let ms = Date.UTC(2020, 0, 2);
  while (out.length < count) {
    const dow = new Date(ms).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(isoOf(ms));
    ms += 86_400_000;
  }
  return out;
}

const days = weekdays(100);
const cfg = {
  historyStart: days[0]!,
  historyEnd: days[99]!,
  devFraction: 0.6,
  valFraction: 0.25,
  embargoTradingDays: 3,
  sealedWeekSalt: "t",
  sealedWeekShare: 0.25,
};

test("history is cut into dev, embargo, val, embargo, sealed", () => {
  const s = buildSplit(days, cfg);
  assert.equal(s.roleOf(days[59]!), "DEV");
  assert.equal(s.roleOf(days[60]!), "EMBARGO");
  assert.equal(s.roleOf(days[62]!), "EMBARGO");
  assert.equal(s.roleOf(days[63]!), "VAL");
  assert.equal(s.roleOf(days[84]!), "VAL");
  assert.equal(s.roleOf(days[85]!), "EMBARGO");
  assert.equal(s.roleOf(days[88]!), "SEALED");
  assert.equal(s.roleOf(days[99]!), "SEALED");
  assert.equal(s.roleOf("2019-12-31"), "OUT_OF_RANGE");
});

test("days after historyEnd follow sealed-week status", () => {
  const s = buildSplit(days, cfg);
  let sealed = 0;
  let pub = 0;
  for (let i = 1; i <= 60; i++) {
    const d = isoOf(Date.parse(`${days[99]!}T00:00:00Z`) + i * 86_400_000);
    const expected = isSealedWeek(d, "t", 0.25) ? "FORWARD_SEALED" : "FORWARD_PUBLIC";
    assert.equal(s.roleOf(d), expected);
    if (expected === "FORWARD_SEALED") sealed++; else pub++;
  }
  assert.ok(sealed > 0 && pub > 0);
});

test("sealed weeks are deterministic and about a quarter of all weeks", () => {
  assert.equal(isSealedWeek("2027-03-03", "lunhui-r0", 0.25), isSealedWeek("2027-03-05", "lunhui-r0", 0.25));
  const mondays: IsoDate[] = [];
  for (let i = 0; i < 520; i++) mondays.push(isoOf(Date.UTC(2027, 0, 4) + i * 7 * 86_400_000));
  const share = mondays.filter((d) => isSealedWeek(d, "lunhui-r0", 0.25)).length / 520;
  assert.ok(share > 0.18 && share < 0.32, String(share));
});

test("ISO week year handles year boundaries (2020-12-31 and 2021-01-01 are 2020-W53)", () => {
  assert.equal(isSealedWeek("2020-12-31", "x", 0.5), isSealedWeek("2021-01-03", "x", 0.5));
  assert.equal(isSealedWeek("2018-12-31", "x", 0.5), isSealedWeek("2019-01-06", "x", 0.5));
});

test("an outcome touching a sealed or embargo day is not visible", () => {
  const s = buildSplit(days, cfg);
  assert.equal(visibilityOf(s, [days[58]!, days[61]!]), "EMBARGO");
  assert.equal(visibilityOf(s, [days[10]!, days[12]!]), "DEV");
  assert.ok(!VISIBLE_ROLES.has(visibilityOf(s, [days[87]!, days[90]!])));
  assert.equal(visibilityOf(s, [days[10]!, days[70]!, days[95]!]), "SEALED");
  assert.equal(visibilityOf(s, [days[70]!, days[61]!]), "VAL");
  assert.equal(visibilityOf(s, [days[61]!, days[10]!]), "EMBARGO");
  assert.equal(visibilityOf(s, ["2019-12-31", days[61]!]), "OUT_OF_RANGE"); // tie -> first listed
});

test("splitHash is stable and sensitive to config", () => {
  assert.equal(splitHash(cfg), splitHash({ ...cfg }));
  assert.notEqual(splitHash(cfg), splitHash({ ...cfg, sealedWeekSalt: "u" }));
  assert.match(splitHash(cfg), /^[0-9a-f]{64}$/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { ROUND_TIMES, nextPlanTime } from "../plan-times.mjs";
import * as rounds from "../plan-rounds.mjs";

const at = (time) => new Date(`2026-12-21T${time}+08:00`);

test("the time an answer leaves the next plan round: its latest start, the auction round's opening, by Beijing's clock", () => {
  for (const [time, next] of [
    ["00:00:00", "09:08:00"], ["09:07:59", "09:08:00"], ["09:08:00", "09:25:35"],
    // While the auction round may still start, it is still the next.
    ["09:25:34", "09:25:35"], ["09:25:35", "09:25:35"], ["09:27:59", "09:25:35"], ["09:28:00", "12:45:00"],
    ["12:00:00", "12:45:00"], ["12:45:00", "21:30:00"], ["15:00:00", "21:30:00"], ["21:29:59", "21:30:00"],
  ]) assert.equal(nextPlanTime(at(time))?.getTime(), at(next).getTime(), time);
  assert.equal(nextPlanTime(at("21:30:00")), null);
  assert.equal(nextPlanTime(at("23:59:59")), null);
});

test("the plan rounds go by the same table", () => {
  assert.equal(rounds.ROUND_TIMES, ROUND_TIMES);
});

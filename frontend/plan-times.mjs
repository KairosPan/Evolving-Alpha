// When the four plan rounds may start and must be in, Beijing time. Kept apart
// from plan-rounds.mjs so that the lines model, which leaves the plan rounds
// their time, can read it without the rounds themselves.
import { beijing } from "./exchange-rules.mjs";

export const ROUND_TIMES = Object.freeze({
  close: Object.freeze({ from: "20:30:00", startBy: "21:30:00", deadline: "21:58:00", retry: true }),
  pre: Object.freeze({ from: "08:50:00", startBy: "09:08:00", deadline: "09:14:00", retry: true }),
  auction: Object.freeze({ from: "09:25:35", startBy: "09:28:00", deadline: "09:29:00", retry: false }),
  midday: Object.freeze({ from: "11:35:00", startBy: "12:45:00", deadline: "12:50:00", retry: true, effective: "13:00:00" }),
});

const STARTS = Object.values(ROUND_TIMES).map((times) => times.startBy).sort();

/** The latest start of the next plan round on Beijing's day of `at`, or null from the last one's on. */
export function nextStartBy(at) {
  const { date, clock } = beijing(at);
  const next = STARTS.find((startBy) => startBy > clock);
  return next === undefined ? null : new Date(`${date}T${next}+08:00`);
}

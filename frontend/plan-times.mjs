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

// Until when each round may start, and the time an answer leaves it. The auction
// round has under four minutes from its opening to its deadline: nothing may
// run into it. The others can wait until their latest start.
const LEFT_TO = Object.values(ROUND_TIMES).map((times) => ({ startBy: times.startBy, time: times === ROUND_TIMES.auction ? times.from : times.startBy }))
  .sort((a, b) => (a.startBy < b.startBy ? -1 : 1));

/**
 * The time an answer must leave the next plan round on Beijing's day of `at`:
 * its latest start, or the auction round's opening (past already while that
 * round may still start). Null from the last round's latest start on.
 */
export function nextPlanTime(at) {
  const { date, clock } = beijing(at);
  const next = LEFT_TO.find(({ startBy }) => startBy > clock);
  return next === undefined ? null : new Date(`${date}T${next.time}+08:00`);
}

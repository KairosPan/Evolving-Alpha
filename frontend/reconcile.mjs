// 纠错对不对: one decision day worked out twice, under the plan as frozen and
// under the owner's corrections. Pure functions, no I/O.
//
// It is the engine's own scoring (playbookDayScore, armDayScore) with one
// change: the engine takes one market state for the whole day, here each
// signal takes the row that was in force when buying it was decided.
//   - an opening buy (OPEN_MARKETABLE): the row in force at 9:30;
//   - a resting order (PASSIVE_LIMIT): the row in force when the price
//     touched the limit, as the workbench's own quote watch saw it. When the
//     row changed within the time the touch could have happened in, the
//     signal is uncertain: it keeps its place in the top k and counts 0 on
//     both sides.
// A selected signal contributes 1/k × its playbook's share in that row × its
// settled return; a signal not filled contributes 0 whatever the row. With
// the row unchanged all day the plan's side equals the engine's day score of
// the frozen table, and so does the corrected side.
// The number is a comparison for the owner. It is not the system's score.

const OPEN_TIME = "09:30:00";
const CLOSE_TIME = "15:00:00";

const atBeijing = (date, time) => Date.parse(`${date}T${time}+08:00`);

/**
 * The row in force at `time` (ms): the `to` of the last correction made at or
 * before it, else `base`. `to` null is a plan given up. Corrections in time order.
 */
export function modeAt(corrections, base, time) {
  let mode = base;
  for (const { at, to } of corrections) {
    if (Date.parse(at) > time) break;
    mode = to;
  }
  return mode;
}

// The row in force over the whole of (from, to], or undefined when it changed in between.
function constantOver(corrections, base, from, to) {
  const mode = modeAt(corrections, base, from);
  for (const { at, to: next } of corrections) {
    const time = Date.parse(at);
    if (time > from && time <= to && next !== mode) return undefined;
  }
  return mode;
}

/**
 * @param {object} day
 * @param {string} day.date the decision day
 * @param {string} day.base the plan's own mode for it
 * @param {number} day.k how many signals each playbook takes (the ruler's slotsPerPlaybook)
 * @param {(playbookId: string, mode: string|null) => number} day.shares the frozen table
 * @param {{signalId, playbookId, entry}[]} day.signals the day's signals of the definitions in force
 * @param {Map<string, {status, selected}>} day.days each playbook's day as the engine scored it
 * @param {Map<string, {status, r}>} day.outcomes settled outcomes by signal id
 * @param {{at: string, to: string|null}[]} day.corrections that day's corrections, in time order
 * @param {Map<string, {from: string|null, to: string}>} day.touches when the
 * workbench saw each resting order touched: not yet at `from`, touched by `to`
 * @returns {{date, status: "done"|"pending"|"incomplete", plan, corrected, uncertain, signals}}
 * `pending` until every playbook with signals that day has its day scored;
 * `incomplete` when the engine could not score one. The numbers are null then.
 */
export function reconcileDay({ date, base, k, shares, signals, days, outcomes, corrections, touches }) {
  const playbooks = [...new Set(signals.map((signal) => signal.playbookId))];
  const waiting = { date, plan: null, corrected: null, uncertain: 0, signals: [] };
  if (playbooks.some((playbookId) => !days.has(playbookId))) return { ...waiting, status: "pending" };
  if (playbooks.some((playbookId) => days.get(playbookId).status !== "SCORED")) return { ...waiting, status: "incomplete" };

  const open = atBeijing(date, OPEN_TIME), close = atBeijing(date, CLOSE_TIME);
  let plan = 0, corrected = 0, uncertain = 0;
  const rows = signals.map((signal) => {
    const picked = days.get(signal.playbookId).selected.includes(signal.signalId);
    const outcome = outcomes.get(signal.signalId);
    const r = picked && outcome?.status === "FILLED" && Number.isFinite(outcome.r) ? outcome.r : null;
    let mode;
    if (signal.entry?.mode === "PASSIVE_LIMIT") {
      const touch = touches.get(signal.signalId);
      const from = touch?.from ? Date.parse(touch.from) : open;
      const to = touch?.to ? Date.parse(touch.to) : close;
      mode = constantOver(corrections, base, Math.max(from, open), Math.min(Math.max(to, open), close));
    } else mode = modeAt(corrections, base, open);
    const unsure = r !== null && mode === undefined;
    if (unsure) uncertain += 1;
    const planPart = r === null || unsure ? 0 : (1 / k) * shares(signal.playbookId, base) * r;
    const correctedPart = r === null || unsure ? 0 : (1 / k) * shares(signal.playbookId, mode) * r;
    plan += planPart;
    corrected += correctedPart;
    return { signalId: signal.signalId, playbookId: signal.playbookId, picked, r, mode: mode === undefined ? "uncertain" : mode, plan: planPart, corrected: correctedPart };
  });
  return { date, status: "done", plan, corrected, uncertain, signals: rows };
}

/**
 * Over corrected days: how many are reconciled (`corrected`), and of those how
 * many came out better, the same or worse; the days still waiting or
 * incomplete are counted apart and in nothing else.
 */
export function summarize(days) {
  const done = days.filter((day) => day.status === "done");
  const diff = (day) => day.corrected - day.plan;
  return {
    corrected: done.length,
    better: done.filter((day) => diff(day) > 1e-12).length,
    same: done.filter((day) => Math.abs(diff(day)) <= 1e-12).length,
    worse: done.filter((day) => diff(day) < -1e-12).length,
    waiting: days.filter((day) => day.status === "pending").length,
    incomplete: days.filter((day) => day.status === "incomplete").length,
  };
}

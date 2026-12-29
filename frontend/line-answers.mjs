// The answers kept: "who leads" on one line, one a line a day unless a
// later one revises it, append-only (line-answers.jsonl). Loaded once; every
// append is pushed to the cache too.
//
// Record:
//   { v: 1, id, at, kind: "answer" | "answer.failed", lineId, lineName, day, run, themeIds,
//     answer?: Resolved (line-answer-contract.mjs, stored as it came),
//     facts?: { from, ignition, columns }, reason?,
//     asked?: when the model was asked (ISO; `at` is when the answer was kept),
//     revises?: the id of the day's answer it takes the place of, null when the day
//       had none. Only a line judged again has the key; others tell it by that. }
// A failed round is noted, but is never the day's answer. Lines the file cannot
// read are skipped and counted (`damaged`).
import { isRealDate } from "./line-naming.mjs";

export const ANSWERS_FILE = "line-answers.jsonl";

const KINDS = new Set(["answer", "answer.failed"]);
const ONE_A_DAY = "这条线这一天已经有答案了。";
const REVISED_SINCE = "这条线这一天又有了新的答案。";

const badId = (lineId) => typeof lineId !== "string" || lineId === "";
const badDay = (day) => typeof day !== "string" || !isRealDate(day);
function check(lineId, day) {
  if (badId(lineId)) throw new TypeError("线的编号要是非空的字符串。");
  if (badDay(day)) throw new TypeError("日期要是真实的 YYYY-MM-DD。");
}
const readable = (r) => KINDS.has(r.kind) && !badId(r.lineId) && !badDay(r.day);

/** @param {{ store: object, now: () => number|string|Date, newId: () => string }} deps */
export function createAnswerBook({ store, now, newId }) {
  const loaded = store.readLines(ANSWERS_FILE);
  const records = [];
  let damaged = loaded.damaged;
  for (const r of loaded.records) {
    if (readable(r)) records.push(r);
    else damaged += 1;
  }

  const answers = (lineId) => records.filter((r) => r.kind === "answer" && r.lineId === lineId);
  const append = (record) => {
    store.appendLine(ANSWERS_FILE, record);
    records.push(record);
    return record;
  };
  const stamp = () => new Date(now()).toISOString();

  // The order written is the order of a day's answers.
  const lastOfDay = (lineId, day) => answers(lineId).filter((r) => r.day === day).at(-1) ?? null;
  const has = (lineId, day) => lastOfDay(lineId, day) !== null;
  const lastDay = () => {
    let day = null;
    for (const r of records) if (day === null || r.day > day) day = r.day;
    return day;
  };

  return {
    /** How many lines of the file could not be read. */
    damaged: () => damaged,

    has(lineId, day) {
      check(lineId, day);
      return has(lineId, day);
    },

    /** The line's last answer of the day, or null. */
    lastOfDay(lineId, day) {
      check(lineId, day);
      return lastOfDay(lineId, day);
    },

    /** One a line a day; with `revises` (the id of the day's last answer, null when it has none) one more. */
    add({ lineId, lineName, day, run, themeIds, resolved, evidenceSummary, asked, revises }) {
      check(lineId, day);
      const last = lastOfDay(lineId, day);
      if (revises === undefined && last) throw new RangeError(ONE_A_DAY);
      if (revises !== undefined && revises !== (last ? last.id : null)) throw new RangeError(REVISED_SINCE);
      const { from, ignition, columns } = evidenceSummary ?? {};
      return append({
        v: 1, id: newId(), at: stamp(), kind: "answer", lineId, lineName, day, run: run ?? null,
        themeIds: themeIds ?? [], answer: resolved, facts: { from, ignition, columns },
        ...(asked === undefined ? {} : { asked }), ...(revises === undefined ? {} : { revises }),
      });
    },

    fail({ lineId, day, run, reason }) {
      check(lineId, day);
      return append({ v: 1, id: newId(), at: stamp(), kind: "answer.failed", lineId, lineName: null, day, run: run ?? null, themeIds: [], reason });
    },

    /** The newest answer of the line, only those of days before `before` when given. */
    latest(lineId, { before } = {}) {
      let best = null;
      for (const r of answers(lineId)) {
        if (before !== undefined && !(r.day < before)) continue;
        if (best === null || r.day >= best.day) best = r;
      }
      return best;
    },

    /** The answer kept under `id`, or null (a failed round is not one). */
    byId(id) {
      return records.find((r) => r.kind === "answer" && r.id === id) ?? null;
    },

    /** The newest day any round (an answer or a failure, of any line) was for; null when none. */
    lastDay,

    /**
     * Why the line's round failed on the last day a round ran for, when it
     * failed that day and has no answer of it; else null.
     */
    failedLastRound(lineId) {
      const day = lastDay();
      if (day === null) return null;
      const ofDay = records.filter((r) => r.day === day && r.lineId === lineId);
      if (ofDay.some((r) => r.kind === "answer")) return null;
      return ofDay.filter((r) => r.kind === "answer.failed").at(-1)?.reason ?? null;
    },

    /** The line's newest failed round, or null; there may be an answer since. */
    lastFailure(lineId) {
      return records.filter((r) => r.kind === "answer.failed" && r.lineId === lineId).at(-1) ?? null;
    },

    /** On how many different days the line's round failed after `since` (ISO) and after its last answer. */
    failedDays(lineId, since) {
      const from = answers(lineId).reduce((last, r) => (r.at > last ? r.at : last), since);
      return new Set(records.filter((r) => r.kind === "answer.failed" && r.lineId === lineId && r.at > from).map((r) => r.day)).size;
    },

    /** The records (answers and failed rounds) of a day, in the order written. */
    ofDay(day) {
      return records.filter((r) => r.day === day);
    },

    /** [{ day, identities: [{ symbol, name, identity, suffix, changedFrom }] }], oldest day first, the last answer of each day only. */
    history(lineId) {
      const days = [...new Map(answers(lineId).map((r) => [r.day, r])).values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      let before = new Map();
      return days.map((r) => {
        const stocks = r.answer?.stocks ?? [];
        const identities = stocks.map((s) => ({
          symbol: s.symbol, name: s.name, identity: s.identity, suffix: s.suffix ?? null,
          changedFrom: before.has(s.symbol) && before.get(s.symbol) !== s.identity ? before.get(s.symbol) : null,
        }));
        before = new Map(stocks.map((s) => [s.symbol, s.identity]));
        return { day: r.day, identities };
      });
    },
  };
}

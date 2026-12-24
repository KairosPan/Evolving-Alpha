// The owner's judged examples: "this stock is that identity on this line, and
// why", append-only (teachings.jsonl). Loaded once; every append is pushed to
// the cache too. A file that cannot be read throws at creation.
//
// Records:
//   { v: 1, kind: "example", id, opId, at, by, lineId, lineName, themeId, symbol, name, day,
//     identity, why, answerId, before: { identity, suffix } | null, evidenceFile | null }   id === opId
//   { v: 1, kind: "judged", id, at, exampleId, run, answerId, after: { identity, suffix } | null }
//   { v: 1, kind: "failed", id, at, day, exampleId, run | null, reason }
//   { v: 1, kind: "settled", id, at, exampleId, ... }   read, not used yet
//   { v: 1, kind: "void", id, at, targetId, why }
// Nothing says "waiting": an example's state is worked out from the records.
// Lines the file cannot read are skipped and counted (`damaged`).
import { isRealDate } from "./line-naming.mjs";

export const TEACHINGS_FILE = "teachings.jsonl";
/** How many examples of a line the model is shown. */
export const MAX_EXAMPLES = 12;
/** An example that failed on this many different days is not tried again by itself. */
export const GIVE_UP_DAYS = 3;

const isText = (value) => typeof value === "string" && value !== "";
const isDay = (value) => typeof value === "string" && isRealDate(value);

const READABLE = {
  example: (r) => [r.id, r.lineId, r.symbol, r.identity, r.why].every(isText) && isDay(r.day),
  judged: (r) => isText(r.exampleId),
  failed: (r) => isText(r.exampleId) && isDay(r.day) && isText(r.reason) && r.reason.trim() !== "",
  settled: (r) => isText(r.exampleId),
  void: (r) => isText(r.targetId),
};
const readable = (r) => Object.hasOwn(READABLE, r.kind) && READABLE[r.kind](r);

// What the owner said. The rest of an example is worked out by the server, and
// may come out differently when the same request is sent again.
const SAID = ["answerId", "themeId", "symbol", "identity", "why", "by"];
/** The same opId sent again with something else in it. */
export const conflict = () =>
  Object.assign(new Error("这个操作标识已经用过，内容不一样。"), { httpStatus: 409, code: "OPERATION_CONFLICT" });

/**
 * @param {{ store: object, now: () => number|string|Date, newId: () => string, lineOf?: (id: string) => string|null|undefined }} deps
 * `lineOf` gives the line a merged line went into (itself when not merged); it
 * is asked on every read, so examples follow a merge that comes later. A line
 * it does not know stands for itself.
 */
export function createTeachingBook({ store, now, newId, lineOf = (id) => id }) {
  const examples = new Map(); // id → example, in the order written
  const judged = new Map(); // example id → its newest "judged"
  const failures = new Map(); // example id → its "failed" records
  const voided = new Set();
  // Two lines it knows nothing of must not come out the same.
  const resolved = (id) => lineOf(id) ?? id;

  const keep = (r) => {
    if (r.kind === "example") examples.set(r.id, r);
    else if (r.kind === "judged") judged.set(r.exampleId, r);
    else if (r.kind === "failed") failures.set(r.exampleId, [...(failures.get(r.exampleId) ?? []), r]);
    else if (r.kind === "void") voided.add(r.targetId);
  };

  const loaded = store.readLines(TEACHINGS_FILE);
  let damaged = loaded.damaged;
  for (const r of loaded.records) {
    if (readable(r) && !(r.kind === "example" && examples.has(r.id))) keep(r);
    else damaged += 1;
  }

  const append = (record) => {
    if (!readable(record)) throw new TypeError("例子的记录不完整，没有写。");
    store.appendLine(TEACHINGS_FILE, record);
    keep(record);
    return record;
  };
  const stamp = () => new Date(now()).toISOString();
  const known = (id) => {
    if (!examples.has(id)) throw new RangeError("没有这条例子。");
  };

  // The newest example of each stock is picked before the voided ones are left
  // out: voiding it must not bring back the one it took the place of.
  const inUse = (lineId) => {
    const line = resolved(lineId);
    const newest = new Map();
    for (const r of [...examples.values()].reverse()) {
      if (resolved(r.lineId) === line && !newest.has(r.symbol)) newest.set(r.symbol, r);
    }
    return [...newest.values()].filter((r) => !voided.has(r.id));
  };

  const stateOf = (id) => {
    if (judged.has(id)) return "judged";
    // By day, not by try: one night with the lid closed can fail many times.
    const days = new Set((failures.get(id) ?? []).map((r) => r.day)).size;
    if (days === 0) return "waiting";
    return days < GIVE_UP_DAYS ? "failed" : "gaveUp";
  };

  return {
    /** How many lines of the file could not be read. */
    damaged: () => damaged,

    /** The example kept under `id`, voided or not; null when there is none. */
    byId: (id) => examples.get(id) ?? null,

    /** Whether the example under `id` was voided. */
    isVoid: (id) => voided.has(id),

    /** The line's examples not voided, one a stock, newest first. */
    inUse,

    /** Those in use still to be judged. */
    pending: (lineId) => inUse(lineId).filter((r) => ["waiting", "failed"].includes(stateOf(r.id))),

    /** Keep an example; the same opId again gives back the one kept. */
    add({ opId, by, lineId, lineName, themeId, symbol, name, day, identity, why, answerId, before, evidenceFile }) {
      const record = {
        v: 1, kind: "example", id: opId, opId, at: stamp(), by, lineId, lineName, themeId, symbol, name, day,
        identity, why, answerId, before: before ?? null, evidenceFile: evidenceFile ?? null,
      };
      const earlier = examples.get(opId);
      if (!earlier) return { record: append(record), duplicate: false };
      if (SAID.some((key) => earlier[key] !== record[key])) throw conflict();
      return { record: earlier, duplicate: true };
    },

    /** `after` is what the model's answer said of the stock; null when it did not name it. */
    judged({ exampleId, run, answerId, after }) {
      known(exampleId);
      return append({ v: 1, kind: "judged", id: newId(), at: stamp(), exampleId, run, answerId, after: after ?? null });
    },

    failed({ exampleId, day, run, reason }) {
      known(exampleId);
      return append({ v: 1, kind: "failed", id: newId(), at: stamp(), day, exampleId, run: run ?? null, reason });
    },

    /** False, and nothing written, when the example is already void or not there. */
    void({ targetId, why }) {
      if (!examples.has(targetId) || voided.has(targetId)) return false;
      append({ v: 1, kind: "void", id: newId(), at: stamp(), targetId, why });
      return true;
    },

    /** The line's examples in use as the page shows them, newest first. */
    view(lineId) {
      return inUse(lineId).map(({ id, symbol, name, day, at, by, identity, why, before }) => ({
        id, symbol, name, day, at, by, identity, why, before,
        after: judged.get(id)?.after ?? null,
        answerId: judged.get(id)?.answerId ?? null,
        state: stateOf(id),
        reason: failures.get(id)?.at(-1)?.reason ?? null,
      }));
    },
  };
}

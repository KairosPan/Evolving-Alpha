// The plans' ledger (design §7.4–§7.6): one record a line in paper-plans.jsonl,
// appended and never changed. What each target day's plans came to is the fold
// of those records in the order they were appended. The fold is pure; the
// file is read and written only by createPlanBook, through the store.
//
// Every record carries { v: 1, kind, id, at (ISO), date (the target trading
// day) }; an id counts once, the first time. The kinds and their own fields:
//   version   version, round, run, effectiveAt, plan                id `${date}:v${version}`
//             (versions of a day run 1, 2, 3, … with no gap)
//   round     round, try: 1|2, run, ok, code, why                   id `${date}:${round}:${try}`
//   entry     entryId, state, why, orderId?                         id `${date}:${entryId}:${seq}`
//             (state: waitingAuction|waiting|paused|placed|void|done; the latest record stands,
//             but void and done are final for the day: a record after them is refused)
//   review    entryId, holds, why                                   id `${date}:review:${entryId}`
//             (entryId null: the day's 09:25:30 review was done with nothing to review,
//             id `${date}:review` — preflight S13)
//   adopt     orderId, entryId, version, origin                     id `${date}:adopt:${orderId}:v${version}`
//             (origin: the order's own, under which its exits are registered — preflight S15)
//   drop      orderId, why                                          id `${date}:drop:${orderId}`
//   ownerVoid opId, entryId|null, version, symbols, why             id `owner:${opId}`
//             (the fold keeps { opId, entryId, version, why, at, symbols } of each)
//             (entryId null: the whole version; symbols: the voided buys' codes, taken from
//             that version's plan — the book fills them in, a record whose symbols differ is
//             refused; off for the rest of that day whatever version comes later — plan
//             rule 22, preflight S16; a hold cannot be voided, a skip voids no symbol)
//
// A record that cannot be folded (unknown kind, a bad field, a version out of
// turn) throws RangeError: the ledger cannot be read.

import { beijing } from "./exchange-rules.mjs";

export const PLANS_FILE = "paper-plans.jsonl";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// v<version>-b<n> a buy, -h<n> a hold, -s<n> a skip.
const ENTRY_ID = /^v([1-9]\d*)-([bhs])([1-9]\d*)$/;
const FINAL = new Set(["void", "done"]);
const KINDS = new Set(["version", "round", "entry", "review", "adopt", "drop", "ownerVoid"]);
const STATES = new Set(["waitingAuction", "waiting", "paused", "placed", "void", "done"]);

const nonEmpty = (s) => typeof s === "string" && s.length > 0;
const isTime = (s) => nonEmpty(s) && !Number.isNaN(Date.parse(s));
const broken = (record, why) => new RangeError(`plan ledger record ${JSON.stringify(record?.id)}: ${why}`);
const versionOf = (entryId) => Number(ENTRY_ID.exec(entryId)[1]);
const partOf = (entryId) => ENTRY_ID.exec(entryId)[2];
const beijingIso = (when) => {
  const { date, clock } = beijing(when);
  return `${date}T${clock}+08:00`;
};

function emptyDay() {
  return {
    versions: [],
    rounds: [],
    // entryId → { state, why, orderIds, at, seq }; state null for an entry known only from an adopt
    entries: new Map(),
    reviews: new Map(), // entryId → { holds, why }
    reviewedAt: null, // the time of the day's first review record
    owners: new Map(), // orderId → the entry it belongs to now
    adopted: new Map(), // orderId → { entryId, version, origin } of its latest adopt
    drops: new Map(), // orderId → why; never removed: the order goes when it is cancelled
    ownerVoids: [],
    voidedSymbols: new Set(),
  };
}

function emptyFold() {
  return { days: new Map(), ids: new Set() };
}

function checkShape(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw broken(record, "not a record");
  if (record.v !== 1) throw broken(record, `unknown version ${record.v}`);
  if (!KINDS.has(record.kind)) throw broken(record, `unknown kind ${JSON.stringify(record.kind)}`);
  if (!nonEmpty(record.id)) throw broken(record, "no id");
  if (!isTime(record.at)) throw broken(record, "no time");
  if (typeof record.date !== "string" || !DATE.test(record.date)) throw broken(record, "no target date");
  const { date } = record;
  const idIs = (id) => {
    if (record.id !== id) throw broken(record, `id should be ${JSON.stringify(id)}`);
  };
  const entryIdOk = (entryId) => {
    if (typeof entryId !== "string" || !ENTRY_ID.test(entryId)) throw broken(record, `entry id ${JSON.stringify(entryId)}`);
  };
  switch (record.kind) {
    case "version":
      if (!Number.isInteger(record.version) || record.version < 1) throw broken(record, "no version number");
      if (!isTime(record.effectiveAt)) throw broken(record, "no effective time");
      if (!record.plan || typeof record.plan !== "object") throw broken(record, "no plan");
      idIs(`${date}:v${record.version}`);
      break;
    case "round":
      if (!nonEmpty(record.round)) throw broken(record, "no round");
      if (record.try !== 1 && record.try !== 2) throw broken(record, `try ${JSON.stringify(record.try)}`);
      if (typeof record.ok !== "boolean") throw broken(record, "no outcome");
      idIs(`${date}:${record.round}:${record.try}`);
      break;
    case "entry":
      entryIdOk(record.entryId);
      if (!STATES.has(record.state)) throw broken(record, `state ${JSON.stringify(record.state)}`);
      if (record.orderId != null && !nonEmpty(record.orderId)) throw broken(record, "bad order id");
      if (!record.id.startsWith(`${date}:${record.entryId}:`)) throw broken(record, "id is not the entry's");
      break;
    case "review":
      if (typeof record.holds !== "boolean") throw broken(record, "no holds");
      if (record.entryId === null) idIs(`${date}:review`);
      else {
        entryIdOk(record.entryId);
        idIs(`${date}:review:${record.entryId}`);
      }
      break;
    case "adopt":
      if (!nonEmpty(record.orderId)) throw broken(record, "no order");
      entryIdOk(record.entryId);
      if (!Number.isInteger(record.version) || versionOf(record.entryId) !== record.version)
        throw broken(record, "the entry is not of that version");
      if (!nonEmpty(record.origin) || record.orderId.split(":")[1] !== record.origin)
        throw broken(record, "origin is not the order's own");
      idIs(`${date}:adopt:${record.orderId}:v${record.version}`);
      break;
    case "drop":
      if (!nonEmpty(record.orderId)) throw broken(record, "no order");
      idIs(`${date}:drop:${record.orderId}`);
      break;
    case "ownerVoid":
      if (!nonEmpty(record.opId)) throw broken(record, "no opId");
      if (!Number.isInteger(record.version) || record.version < 1) throw broken(record, "no version number");
      if (record.entryId !== null) {
        entryIdOk(record.entryId);
        if (versionOf(record.entryId) !== record.version) throw broken(record, "the entry is not of that version");
      }
      if (record.entryId !== null && partOf(record.entryId) === "h") throw broken(record, "a hold cannot be voided");
      if (record.symbols !== undefined && (!Array.isArray(record.symbols) || !record.symbols.every(nonEmpty)))
        throw broken(record, "bad symbols");
      idIs(`owner:${record.opId}`);
      break;
    default:
      break;
  }
}

// Whether `record` can be appended to the fold: false for an id already there;
// RangeError for one that cannot be folded.
function check(fold, record) {
  checkShape(record);
  if (fold.ids.has(record.id)) return false;
  const day = fold.days.get(record.date);
  const versions = day?.versions.length ?? 0;
  if (record.kind === "version" && record.version !== versions + 1)
    throw broken(record, `version ${record.version} after ${versions}`);
  if ((record.kind === "adopt" || record.kind === "ownerVoid") && record.version > versions)
    throw broken(record, `no version ${record.version} that day`);
  // Void and done are final for the day (plan rule 22): no entry record moves them on.
  if (record.kind === "entry") {
    const state = day?.entries.get(record.entryId)?.state;
    if (FINAL.has(state)) throw broken(record, `the entry is already ${state}`);
  }
  if (record.kind === "ownerVoid") {
    const derived = voidedBy(day, record);
    if (record.symbols !== undefined && [...record.symbols].sort().join() !== [...derived].sort().join())
      throw broken(record, `symbols are not the voided buys' (${derived.join(", ") || "none"})`);
  }
  return true;
}

// The buys an owner's void takes off, from the version's own plan: the entry's
// buy, every buy for a whole version, none for a skip. RangeError for a buy the
// plan does not have.
function buysVoidedBy(day, record) {
  const buys = day.versions[record.version - 1].plan.buys ?? [];
  if (record.entryId === null) return buys;
  if (partOf(record.entryId) === "s") return [];
  const id = record.entryId.slice(record.entryId.indexOf("-") + 1);
  const buy = buys.find((b) => b.id === id);
  if (!buy) throw broken(record, `version ${record.version} has no buy ${id}`);
  return [buy];
}

const voidedBy = (day, record) => [...new Set(buysVoidedBy(day, record).map((buy) => buy.symbol))];

function entryOf(day, entryId, at) {
  let entry = day.entries.get(entryId);
  if (!entry) {
    entry = { state: null, why: null, orderIds: [], at, seq: 0 };
    day.entries.set(entryId, entry);
  }
  return entry;
}

function moveOrder(day, orderId, entryId, at) {
  const from = day.owners.get(orderId);
  if (from === entryId) return;
  if (from !== undefined) {
    const old = day.entries.get(from);
    old.orderIds = old.orderIds.filter((id) => id !== orderId);
  }
  entryOf(day, entryId, at).orderIds.push(orderId);
  day.owners.set(orderId, entryId);
}

function voidEntry(day, entryId, why, at) {
  const entry = entryOf(day, entryId, at);
  if (FINAL.has(entry.state)) return; // a finished or voided entry stays as it is
  entry.state = "void";
  entry.why = why;
  entry.at = at;
}

function apply(fold, record) {
  fold.ids.add(record.id);
  if (!fold.days.has(record.date)) fold.days.set(record.date, emptyDay());
  const day = fold.days.get(record.date);
  switch (record.kind) {
    case "version":
      day.versions.push(record);
      break;
    case "round":
      day.rounds.push(record);
      break;
    case "entry": {
      const entry = entryOf(day, record.entryId, record.at);
      entry.state = record.state;
      entry.why = record.why ?? null;
      entry.at = record.at;
      entry.seq += 1;
      if (nonEmpty(record.orderId)) moveOrder(day, record.orderId, record.entryId, record.at);
      break;
    }
    case "review":
      if (day.reviewedAt === null) day.reviewedAt = record.at;
      if (record.entryId !== null) day.reviews.set(record.entryId, { holds: record.holds, why: record.why ?? null });
      break;
    case "adopt":
      moveOrder(day, record.orderId, record.entryId, record.at);
      day.adopted.set(record.orderId, { entryId: record.entryId, version: record.version, origin: record.origin });
      break;
    case "drop":
      day.drops.set(record.orderId, record.why ?? null);
      break;
    case "ownerVoid": {
      const { opId, entryId, version, why } = record;
      const buys = buysVoidedBy(day, record);
      day.ownerVoids.push({ opId, entryId, version, why, at: record.at, symbols: [...new Set(buys.map((buy) => buy.symbol))] });
      for (const buy of buys) day.voidedSymbols.add(buy.symbol);
      if (entryId !== null) voidEntry(day, entryId, why, record.at);
      else for (const buy of buys) voidEntry(day, `v${version}-${buy.id}`, why, record.at);
      break;
    }
    default:
      break;
  }
}

function foldInto(fold, records) {
  for (const record of records) if (check(fold, record)) apply(fold, record);
  return fold;
}

/**
 * Each target day's plans, folded from the records in the order they were
 * appended: Map<date, { versions, rounds, entries, reviews, reviewedAt, owners,
 * adopted, drops, ownerVoids, voidedSymbols }>. A repeated id is skipped (the
 * first stands); a record that cannot be folded throws RangeError.
 */
export function foldPlans(records) {
  return foldInto(emptyFold(), records).days;
}

/** The version in force at `at` (Date or ISO): the latest whose effectiveAt ≤ at; null when none. */
export function inForce(day, at) {
  const ms = at instanceof Date ? at.getTime() : Date.parse(at);
  let found = null;
  for (const version of day?.versions ?? []) if (Date.parse(version.effectiveAt) <= ms) found = version;
  return found;
}

/** The number the day's next version takes. */
export function nextVersion(day) {
  return (day?.versions.length ?? 0) + 1;
}

/** The earliest target day that has a version (for the trial days); null when none. */
export function firstPlanDate(folded) {
  let first = null;
  for (const [date, day] of folded) if (day.versions.length > 0 && (first === null || date < first)) first = date;
  return first;
}

/**
 * The plans' ledger on file. start() reads it; a file with damaged lines or
 * records that cannot be folded is unreadable: nothing is appended and error()
 * says why. append(record) writes and folds one record (false for an id
 * already there; a record without `at` takes the clock's).
 */
export function createPlanBook({ store, now = () => new Date() }) {
  let started = false;
  let fold = null; // null when the ledger cannot be read
  let error = null;

  const requireStarted = () => {
    if (!started) throw new Error("plan book not started");
  };

  return {
    start() {
      started = true;
      error = null;
      const { records, damaged } = store.readLines(PLANS_FILE);
      if (damaged > 0) {
        fold = null;
        error = `预案账本有 ${damaged} 行读不出来（写到一半断电或崩溃会留下这样的行）。不照预案下新单，也不自己修`;
        return;
      }
      try {
        fold = foldInto(emptyFold(), records);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        fold = null;
        error = `预案账本读不出来：${e.message}。不照预案下新单，也不自己修`;
      }
    },
    readable() {
      requireStarted();
      return fold !== null;
    },
    error() {
      requireStarted();
      return error;
    },
    /** The day's fold; an empty one when nothing was recorded for it. */
    day(date) {
      requireStarted();
      return fold?.days.get(date) ?? emptyDay();
    },
    all() {
      requireStarted();
      return fold?.days ?? new Map();
    },
    append(record) {
      requireStarted();
      if (!fold) throw new Error(error);
      let full = record && typeof record === "object" && record.at === undefined ? { ...record, at: beijingIso(now()) } : record;
      if (!check(fold, full)) return false;
      // The symbols an owner's void takes off are the plan's, not the caller's.
      if (full.kind === "ownerVoid" && full.symbols === undefined) full = { ...full, symbols: voidedBy(fold.days.get(full.date), full) };
      store.appendLine(PLANS_FILE, full);
      // The live fold keeps its own copy: the caller's object may change later.
      apply(fold, structuredClone(full));
      return true;
    },
  };
}

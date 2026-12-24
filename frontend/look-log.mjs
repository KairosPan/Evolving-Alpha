// The look log: every look at the market (at a key time, a catch-up, or the
// owner's 刷新) as one line in the file of its trading day,
// looks-YYYY-MM-DD.jsonl in the workbench's data directory. Lines are only
// ever added. What the mode tab says about the market without a ledger is
// worked out from these files alone, so a restart loses nothing: the mode a
// day closed with, the mode the next day opens with, and the day's list.
import { previousTradingDates } from "./market-calendar.mjs";

/** The key looks whose judgment sets the market's mode. */
export const KEY_BOARD = Object.freeze(["10:00", "11:30", "14:30", "15:00"]);
const KINDS = new Set(["auction", "board"]);
const TRIGGERS = new Set(["key", "manual"]);
const KEY_TIMES = new Set(["09:25", ...KEY_BOARD]);
const PREFIX = "looks-";
const FILE_RE = /^looks-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const realDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const isLook = (record, date) =>
  record?.v === 1 && record.date === date && KINDS.has(record.kind) && TRIGGERS.has(record.trigger) &&
  typeof record.id === "string" && typeof record.at === "string" &&
  (record.keyTime === null || KEY_TIMES.has(record.keyTime));

export const lookFile = (date) => `${PREFIX}${date}.jsonl`;

/** Adds one look to its day's file; a record that is not one is refused with a RangeError. */
export function appendLook(store, record) {
  if (!realDate(record?.date) || !isLook(record, record.date)) throw new RangeError("看盘记录的格式不对。");
  store.appendLine(lookFile(record.date), record);
}

/** A day's looks in the order they were written; lines that are not looks are counted. */
export function readLooks(store, date) {
  if (!realDate(date)) throw new RangeError("日期不对。");
  const { records, damaged } = store.readLines(lookFile(date));
  const looks = records.filter((record) => isLook(record, date));
  return { records: looks, damaged: damaged + records.length - looks.length };
}

/** The days that have looks, newest first. */
export function lookDates(store, limit = 20) {
  return store.names(PREFIX).map((name) => FILE_RE.exec(name)?.[1]).filter(Boolean).reverse().slice(0, limit);
}

const judging = (record) =>
  record.kind === "board" && record.trigger === "key" && KEY_BOARD.includes(record.keyTime) && record.complete === true && Boolean(record.judged?.mode);
const judgmentOf = (record) => ({
  mode: record.judged.mode, stage: record.judged.stage ?? null, because: record.judged.because ?? null,
  at: record.at, keyTime: record.keyTime, date: record.date,
});

/** The last complete key look of a day that judged a mode, as a judgment; null when there is none. */
export function closingOf(records) {
  const last = records.findLast(judging);
  return last ? judgmentOf(last) : null;
}

/**
 * A closed day's limit-up pool as its complete close look kept it: { total: the
 * source's own count, stocks: [{ symbol, name, streak, industry }] }; null
 * without one, and when it says it is not whole: some boards not counted, or the
 * pool cut off at one page. A record from before 2026-12-25 says neither.
 */
export function closePoolOf(records) {
  const close = records.findLast((record) => record.keyTime === "15:00" && record.complete === true && Array.isArray(record.members));
  const { count: total, streakGaps = 0, truncated = false } = close?.snapshot?.limitUp ?? {}, stocks = close?.members ?? [];
  const whole = Number.isSafeInteger(total) && streakGaps === 0 && truncated === false && stocks.length > 0 && stocks.every((stock) => typeof stock?.symbol === "string" && Number.isSafeInteger(stock.streak));
  return whole ? { total, stocks } : null;
}

/**
 * The mode a day opens with: the closing judgment of the nearest earlier
 * trading day that has one. A day that judged nothing (no records, or none
 * complete) changes nothing, so the search goes on back, at most `maxDays`.
 */
export function openingOf(store, date, { maxDays = 20 } = {}) {
  for (const day of previousTradingDates(date, maxDays)) {
    const closing = closingOf(readLooks(store, day).records);
    if (closing) return closing;
  }
  return null;
}

/** The market's mode on a day without a ledger: its own last judgment, else the one carried in. */
export function marketOn(store, date) {
  const own = closingOf(readLooks(store, date).records);
  if (own) return { ...own, carried: false };
  const opening = openingOf(store, date);
  return opening ? { ...opening, carried: true } : null;
}

/**
 * The day's list: one row per key time (its attempts folded in), one per
 * manual look, in the order they began. `changed` marks a key look whose mode
 * differs from the one in force before it (starting from `opening`).
 */
export function foldLooks(records, opening) {
  const rows = [];
  const byKey = new Map();
  for (const record of records) {
    const key = record.trigger === "key" ? `${record.kind}:${record.keyTime}` : null;
    let row = key ? byKey.get(key) : null;
    if (!row) {
      row = { id: record.id, keyTime: record.keyTime, trigger: record.trigger, kind: record.kind, at: record.at, doneAt: record.at, attempts: 0,
        complete: false, missing: [], stage: null, because: null, mode: null, changed: false, auction: null };
      rows.push(row);
      if (key) byKey.set(key, row);
    }
    row.attempts += 1;
    if (row.complete) continue; // a later attempt after a complete one changes nothing shown
    row.doneAt = record.at;
    row.complete = record.complete === true;
    row.missing = Array.isArray(record.missing) ? record.missing : [];
    row.auction = record.auction ?? null;
    if (record.judged && row.complete) Object.assign(row, { stage: record.judged.stage ?? null, because: record.judged.because ?? null, mode: record.judged.mode ?? null });
  }
  rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let inForce = opening?.mode ?? null;
  for (const row of rows) {
    if (row.trigger !== "key" || row.kind !== "board" || !row.complete || !row.mode || !KEY_BOARD.includes(row.keyTime)) continue;
    row.changed = inForce !== null && row.mode !== inForce;
    inForce = row.mode;
  }
  return rows;
}

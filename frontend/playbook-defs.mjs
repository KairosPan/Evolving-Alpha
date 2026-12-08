// The playbook definitions of the repo (packages/playbooks/data/batch-1.json):
// each playbook's title, the modes it may be played in, its conditions, the
// rank among a day's signals, its entry and exit rules and its own note, with
// its note against the book (playbook-book-notes.mjs). Read as plain JSON,
// without the engine or a ledger, so the mode tab can write out which
// playbooks a mode allows, and their rules, even when no ledger is set up.
// Whether one is in use, and with what budget, is the ledger's to say; this is
// only what the definitions allow.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MODES } from "./evolution-ledger.mjs";
import { BOOK_NOTES } from "./playbook-book-notes.mjs";

const BATCH = fileURLToPath(new URL("../packages/playbooks/data/batch-1.json", import.meta.url));
const UNREADABLE = "打法定义读不出来，这里不列打法。";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
// Optional parts may be missing, never of another kind.
const absentOr = (value, ok) => value === undefined || value === null || ok(value);
const isDef = (item) =>
  isObject(item) && isText(item.id) && isText(item.title) && Array.isArray(item.allowedStates) &&
  item.allowedStates.every((mode) => MODES.includes(mode)) && isObject(item.when) && isObject(item.entry) && isObject(item.exit) &&
  Number.isSafeInteger(item.exit.maxHoldDays) && absentOr(item.params, isObject) && absentOr(item.priority, isObject) &&
  absentOr(item.notes, (notes) => typeof notes === "string");

/**
 * { playbooks: [{ id, title, modes, when, params, priority, entry, exit, notes, book }], problem }:
 * the definitions in the file's order, those that are not one left out and
 * counted in `problem`. Missing optional parts read as nothing (`params` {},
 * `priority` null, `notes` ""); `book` is the note against the book, null for
 * a playbook it does not cover. Never throws: a file that cannot be read gives
 * none, and `problem` says so (null when every definition was read).
 */
export function readPlaybookDefs(path = BATCH) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { playbooks: [], problem: UNREADABLE };
  }
  if (!isObject(data) || !Array.isArray(data.playbooks)) return { playbooks: [], problem: UNREADABLE };
  const playbooks = data.playbooks.filter(isDef).map(({ id, title, allowedStates, when, params, priority, entry, exit, notes }) => ({
    id, title, modes: [...allowedStates], when, params: params ?? {}, priority: priority ?? null, entry, exit, notes: notes ?? "",
    book: Object.hasOwn(BOOK_NOTES, id) ? BOOK_NOTES[id] : null,
  }));
  const dropped = data.playbooks.length - playbooks.length;
  return { playbooks, problem: dropped ? `有 ${dropped} 条打法定义读不出来，下面只列读得出来的。` : null };
}

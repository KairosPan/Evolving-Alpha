// The lines ledger: append-only records of what was decided about the lines
// (named groups of limit-up stocks), and pure functions to fold the records
// into a state, plan a decision and plan an undo. No file access, no clock, no
// randomness: the caller passes record ids and times in `meta`.
//
// One record per JSONL line in lines.jsonl:
//   { v: 1, id, at, by: "rule"|"model"|"owner"|"session", run, why, evidence, day?, kind, ...decision fields, ...before }
// `by`: the rules, the model, the owner (on the page, or said by him and
// written down by a session), or an agent session on its own judgment. A
// session is an agent as the model is: the owner can undo what it did, and
// it cannot change what the owner fixed.
// `day` (YYYY-MM-DD, from meta.day) is the trading day the record is about,
// when that is not the Beijing date of `at` (a review the morning after).
// `origin` (from meta.origin, only when whole): what the decision came out
// of, { kind: "newWord", word, record } for a new word after the close
// (record: the new-words.jsonl run's id).
// `teach` (from meta.teach, a non-empty string): the owner's judged example
// (teachings.jsonl) the record was written for.
// The ten decision kinds and what their records add:
//   line.create   { line: { id, name, catalyst, events, links, pending } }
//   line.rename   { lineId, name, before: { name, pending } }
//   line.catalyst { lineId, lineName, catalyst, events, links, before: { catalyst, events, links } }
//   line.ignition { lineId, lineName, date, before: { date: string|null } }
//   line.merge    { from, into, fromName, intoName }
//   tag.bind      { tag, lineId, lineName, match?: "word", before: { lineId: string|null, lineName: string|null, generic: boolean, match?: "word" } }
//     match "word": the tag is a word (a new word after the close) bound by
//     the word: a limit-up is the line's when the word is found in its whole
//     reason (wordIn), not only when one of its tags is the word.
//   tag.generic   { tag, before: { lineId: string|null, lineName: string|null } }
//   theme.link    { themeId, themeName?, lineId, lineName, owner, before: { lineId, lineName, owner }|null, theme? }
//     theme: the whole theme as it stood when it was handed to the agent; the
//     fold takes it as what the agent last wrote, so the hand-edit check
//     starts from it. Who keeps a theme is fixed against the agent (model,
//     session) once the owner linked it himself or undid an agent's link or
//     change of it.
//   theme.unlink  { themeId, themeName?, lineId, lineName, before: { lineId, lineName, owner } }
//     the theme was deleted from the list (DELETE /api/themes/:id): it is no
//     longer linked to a line; the fold keeps it among the deleted themes
//     (`removed`: themeId -> { lineId, owner, by }) until it is linked again.
//     Not undone here: a deleted theme comes back by being put on the list.
//   theme.change  { themeId, themeName?, lineId, action, before, after }   (whole theme objects or null)
//     action: create, rename, members, append, retire (the rules); role (the
//     owner adopted an identity); ignition (an answer's ignition and catalysts);
//     edit (the list edited by hand, by the owner or a session; `lineId` null
//     when the theme is linked to no line, and undoing it makes no link)
// A folded line carries `ignition`: the date (YYYY-MM-DD) or null. Once a line
// has one, only the owner moves it; anyone else undoes it first.
// Line ids in records are the surviving line (merges followed). Only these
// fields are kept from a decision; `themeName` (a string) is the one optional
// field, on theme.* decisions, for describing them.
//
// An undo is refused while a later record still in effect touched the same
// thing: the tag, the line (a new line: anything later about it), the line's
// ignition (kept apart from its name and catalyst), or the theme.
// An undo:
//   { v: 1, id, at, by, run, why, evidence, kind: "undo", target: <record id> }
//
// Junk lines (non-objects, other versions, unknown kinds, repeated ids, undos
// of nothing) are skipped by the fold.

export const LEDGER_FILE = "lines.jsonl";
export const MAX_LINE_NAME = 12;
/**
 * What `why` holds on a model's record whose decision came without a reason
 * of its own: only which round of naming it was. Not a reason to show.
 */
export const ROUND_WHY = Object.freeze({ intraday: "盘中起名", close: "收盘后起名" });

const KINDS = new Set(["line.create", "line.rename", "line.catalyst", "line.ignition", "line.merge", "tag.bind", "tag.generic", "theme.link", "theme.unlink", "theme.change"]);
const BY = new Set(["rule", "model", "owner", "session"]);
const AGENTS = new Set(["model", "session"]);
const OWNERS = new Set(["agent", "owner"]);
const ACTIONS = new Set(["create", "rename", "members", "append", "retire", "role", "ignition", "edit"]);

const FIXED_TAG = "这个标签的归属你撤回过，agent 不能再改。";
const FIXED_MERGE = "这两条线你拆开过，agent 不能再并。";
const FIXED_THEME = "这个题材归谁管是你定的，agent 不能再改。";
const NO_LINE = "没有这条线。";
const BAD_NAME = `线的名字要有 1 到 ${MAX_LINE_NAME} 个字。`;
const NO_RECORD = "没有这条记录。";
const UNDONE = "这一条已经撤回过了。";
const UNREADABLE = "这个决定看不懂。";
const TAKEN = "这条线已经有了。";
const CHANGED_SINCE = "这一处之后又改过，先撤回后来的那条。";
const IGNITION_SET = "起爆日已经定了，要改先撤回。";
const SHORT_WORD = "按词归的词要英文至少 3 个字符、汉字至少 2 个字。";
const NO_UNDO_UNLINK = "删掉的题材要回来，在名单里重新加。";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// A real calendar day in YYYY-MM-DD.
function isDay(value) {
  if (typeof value !== "string" || !DAY_RE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value) => typeof value === "string" && value !== "";
const clone = (value) => (value === undefined ? null : structuredClone(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The key a tag is kept under: NFKC, no whitespace, lower case. */
export function tagKey(tag) {
  if (typeof tag !== "string") return "";
  return tag.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
}

const isLatin = (word) => /^[A-Za-z0-9-]+$/.test(word) && /[A-Za-z]/.test(word);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `word` is in `text`: English as a whole word (no letter or digit next to it; a hyphen is a break), Han by containing. Case is not minded. */
export function wordIn(word, text) {
  if (typeof word !== "string" || !word || typeof text !== "string") return false;
  const w = word.toUpperCase(), t = text.toUpperCase();
  if (isLatin(word)) return new RegExp(`(^|[^A-Z0-9])${escapeRe(w)}([^A-Z0-9]|$)`).test(t);
  return t.includes(w);
}

/** Whether a word may be bound by the word: English at least 3 characters without the hyphens, else at least 2. */
export function isMatchWord(word) {
  if (typeof word !== "string") return false;
  const trimmed = word.trim();
  if (isLatin(trimmed)) return trimmed.replace(/-/g, "").length >= 3;
  return [...trimmed].length >= 2;
}

const isOrigin = (o) => isObject(o) && o.kind === "newWord" && typeof o.word === "string" && o.word !== "" && typeof o.record === "string" && o.record !== "";

function cleanName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= MAX_LINE_NAME ? trimmed : null;
}
const cleanStrings = (value) => (Array.isArray(value) ? value.filter((s) => typeof s === "string") : []);
const cleanEvents = (value) => (Array.isArray(value) ? value : [])
  .filter((e) => isObject(e) && typeof e.date === "string" && typeof e.what === "string")
  .map((e) => ({ date: e.date, what: e.what, evidence: cleanStrings(e.evidence) }));
const cleanLinks = (value) => (Array.isArray(value) ? value : [])
  .filter((l) => isObject(l) && typeof l.label === "string" && typeof l.url === "string")
  .map((l) => ({ label: l.label, url: l.url }));

function emptyState() {
  return {
    lines: new Map(),
    tags: new Map(),
    generic: new Map(),
    fixed: new Set(),
    fixedMerges: new Set(),
    fixedThemes: new Set(),
    themes: new Map(),
    last: new Map(),
    removed: new Map(),
    undone: new Set(),
  };
}

const isRecord = (r) => isObject(r) && r.v === 1 && isId(r.id) && (KINDS.has(r.kind) || r.kind === "undo");

/** The line a line id stands for now: merges followed. Null when there is none. */
export function lineOf(state, lineId) {
  let line = state.lines.get(lineId);
  const seen = new Set();
  while (line && line.mergedInto !== null) {
    if (seen.has(line.id)) return null;
    seen.add(line.id);
    line = state.lines.get(line.mergedInto);
  }
  return line ?? null;
}

// Apply one decision record; false when it cannot apply (then it is skipped).
function applyForward(s, r) {
  switch (r.kind) {
    case "line.create": {
      const l = r.line;
      if (!isObject(l) || !isId(l.id) || typeof l.name !== "string" || s.lines.has(l.id)) return false;
      s.lines.set(l.id, {
        id: l.id, name: l.name, catalyst: typeof l.catalyst === "string" ? l.catalyst : "",
        events: cleanEvents(l.events), links: cleanLinks(l.links), pending: l.pending === true, ignition: null, mergedInto: null,
      });
      return true;
    }
    case "line.rename": {
      const line = s.lines.get(r.lineId);
      if (!line || typeof r.name !== "string") return false;
      line.name = r.name;
      line.pending = false;
      return true;
    }
    case "line.catalyst": {
      const line = s.lines.get(r.lineId);
      if (!line || typeof r.catalyst !== "string") return false;
      line.catalyst = r.catalyst;
      line.events = cleanEvents(r.events);
      line.links = cleanLinks(r.links);
      return true;
    }
    case "line.ignition": {
      const line = s.lines.get(r.lineId);
      if (!line || !isDay(r.date)) return false;
      line.ignition = r.date;
      return true;
    }
    case "line.merge": {
      const from = s.lines.get(r.from);
      if (!from || !s.lines.has(r.into) || r.from === r.into) return false;
      from.mergedInto = r.into;
      return true;
    }
    case "tag.bind": {
      const key = tagKey(r.tag);
      if (!key || !isId(r.lineId)) return false;
      s.generic.delete(key);
      s.tags.set(key, { tag: r.tag, lineId: r.lineId, ...(r.match === "word" ? { match: "word" } : {}) });
      return true;
    }
    case "tag.generic": {
      const key = tagKey(r.tag);
      if (!key) return false;
      s.tags.delete(key);
      s.generic.set(key, r.tag);
      return true;
    }
    case "theme.link": {
      if (!isId(r.themeId) || !isId(r.lineId) || !OWNERS.has(r.owner)) return false;
      s.themes.set(r.themeId, { lineId: r.lineId, owner: r.owner });
      s.removed.delete(r.themeId);
      if (r.owner === "agent" && isObject(r.theme)) s.last.set(r.themeId, clone(r.theme));
      if (r.by === "owner") s.fixedThemes.add(r.themeId);
      return true;
    }
    case "theme.unlink": {
      const now = isId(r.themeId) ? s.themes.get(r.themeId) : null;
      if (!now) return false;
      s.themes.delete(r.themeId);
      s.last.delete(r.themeId);
      s.removed.set(r.themeId, { lineId: isId(r.lineId) ? r.lineId : now.lineId, owner: now.owner, by: r.by });
      return true;
    }
    case "theme.change": {
      if (!isId(r.themeId) || !ACTIONS.has(r.action)) return false;
      if (r.action === "create" && !s.themes.has(r.themeId)) s.themes.set(r.themeId, { lineId: r.lineId ?? null, owner: "agent" });
      s.last.set(r.themeId, clone(r.after));
      return true;
    }
    default:
      return false;
  }
}

// Undo one applied decision record, from what the record kept of before.
function applyUndo(s, t) {
  const before = isObject(t.before) ? t.before : {};
  switch (t.kind) {
    case "line.create": {
      const id = t.line.id;
      s.lines.delete(id);
      for (const [key, bound] of s.tags) if (bound.lineId === id) s.tags.delete(key);
      for (const line of s.lines.values()) if (line.mergedInto === id) line.mergedInto = null;
      return;
    }
    case "line.rename": {
      const line = s.lines.get(t.lineId);
      if (line) { line.name = typeof before.name === "string" ? before.name : line.name; line.pending = before.pending === true; }
      return;
    }
    case "line.catalyst": {
      const line = s.lines.get(t.lineId);
      if (line) {
        line.catalyst = typeof before.catalyst === "string" ? before.catalyst : "";
        line.events = cleanEvents(before.events);
        line.links = cleanLinks(before.links);
      }
      return;
    }
    case "line.ignition": {
      const line = s.lines.get(t.lineId);
      if (line) line.ignition = isDay(before.date) ? before.date : null;
      return;
    }
    case "line.merge": {
      const from = s.lines.get(t.from);
      if (from && from.mergedInto === t.into) from.mergedInto = null;
      s.fixedMerges.add(`${t.from}>${t.into}`);
      return;
    }
    case "tag.bind":
    case "tag.generic": {
      const key = tagKey(t.tag);
      s.tags.delete(key);
      s.generic.delete(key);
      if (before.generic === true) s.generic.set(key, t.tag);
      else if (isId(before.lineId)) s.tags.set(key, { tag: t.tag, lineId: before.lineId, ...(before.match === "word" ? { match: "word" } : {}) });
      s.fixed.add(key);
      return;
    }
    case "theme.link": {
      if (isObject(t.before) && isId(before.lineId) && OWNERS.has(before.owner)) s.themes.set(t.themeId, { lineId: before.lineId, owner: before.owner });
      else s.themes.delete(t.themeId);
      if (AGENTS.has(t.by)) s.fixedThemes.add(t.themeId);
      return;
    }
    case "theme.change": {
      const now = s.themes.get(t.themeId);
      if (t.action === "edit" && !now) {
        s.last.set(t.themeId, clone(t.before));
        return;
      }
      // Undoing what the rules did hands the theme to the owner; undoing an
      // adoption, an answer's ignition or a hand edit leaves it with whoever kept it.
      const kept = (t.action === "role" || t.action === "ignition" || t.action === "edit") && now ? now.owner : "owner";
      s.themes.set(t.themeId, { lineId: now ? now.lineId : t.lineId ?? null, owner: kept });
      s.last.set(t.themeId, clone(t.before));
      if (kept === "owner") s.fixedThemes.add(t.themeId);
      return;
    }
  }
}

/** Fold the stored records into the ledger state. Never throws. */
export function foldLedger(records) {
  const s = emptyState();
  const seen = new Set();
  const applied = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    if (!isRecord(r) || seen.has(r.id)) continue;
    seen.add(r.id);
    if (r.kind === "undo") {
      const target = applied.get(r.target);
      if (!target || s.undone.has(target.id)) continue;
      applyUndo(s, target);
      s.undone.add(target.id);
    } else if (applyForward(s, r)) {
      applied.set(r.id, r);
    }
  }
  return s;
}

function baseOf(meta) {
  if (!isObject(meta) || !isId(meta.id) || typeof meta.at !== "string" || !BY.has(meta.by)) {
    throw new TypeError("line ledger meta needs id, at and by");
  }
  return {
    v: 1, id: meta.id, at: meta.at, by: meta.by, run: meta.run ?? null,
    why: typeof meta.why === "string" ? meta.why : "", evidence: cleanStrings(meta.evidence),
    ...(typeof meta.day === "string" && DAY_RE.test(meta.day) ? { day: meta.day } : {}),
    ...(isOrigin(meta.origin) ? { origin: { kind: meta.origin.kind, word: meta.origin.word, record: meta.origin.record } } : {}),
    ...(isId(meta.teach) ? { teach: meta.teach } : {}),
  };
}

const nameOf = (s, bound) => (bound ? lineOf(s, bound.lineId)?.name ?? null : null);

// The record fields for one decision by `by`, or { refused } / { noop }.
function plan(s, d, by) {
  const owner = by === "owner";
  switch (d.kind) {
    case "line.create": {
      const l = d.line;
      if (!isObject(l) || !isId(l.id)) return { refused: UNREADABLE };
      const name = cleanName(l.name);
      if (!name) return { refused: BAD_NAME };
      if (s.lines.has(l.id)) return { refused: TAKEN };
      return { fields: { line: {
        id: l.id, name, catalyst: typeof l.catalyst === "string" ? l.catalyst : "",
        events: cleanEvents(l.events), links: cleanLinks(l.links), pending: l.pending === true,
      } } };
    }
    case "line.rename": {
      const line = lineOf(s, d.lineId);
      if (!line) return { refused: NO_LINE };
      const name = cleanName(d.name);
      if (!name) return { refused: BAD_NAME };
      if (name === line.name && !line.pending) return { noop: true };
      return { fields: { lineId: line.id, name, before: { name: line.name, pending: line.pending } } };
    }
    case "line.catalyst": {
      const line = lineOf(s, d.lineId);
      if (!line) return { refused: NO_LINE };
      if (typeof d.catalyst !== "string") return { refused: UNREADABLE };
      const next = { catalyst: d.catalyst, events: cleanEvents(d.events), links: cleanLinks(d.links) };
      const before = { catalyst: line.catalyst, events: clone(line.events), links: clone(line.links) };
      if (same(next, before)) return { noop: true };
      return { fields: { lineId: line.id, lineName: line.name, ...next, before } };
    }
    case "line.ignition": {
      const line = lineOf(s, d.lineId);
      if (!line) return { refused: NO_LINE };
      if (!isDay(d.date)) return { refused: UNREADABLE };
      if (line.ignition === d.date) return { noop: true };
      if (line.ignition !== null && !owner) return { refused: IGNITION_SET };
      return { fields: { lineId: line.id, lineName: line.name, date: d.date, before: { date: line.ignition } } };
    }
    case "line.merge": {
      const from = lineOf(s, d.from);
      const into = lineOf(s, d.into);
      if (!from || !into) return { refused: NO_LINE };
      if (from.id === into.id) return { noop: true };
      if (!owner && (s.fixedMerges.has(`${from.id}>${into.id}`) || s.fixedMerges.has(`${into.id}>${from.id}`))) return { refused: FIXED_MERGE };
      return { fields: { from: from.id, into: into.id, fromName: from.name, intoName: into.name } };
    }
    case "tag.bind": {
      const key = tagKey(d.tag);
      if (!key) return { refused: UNREADABLE };
      if (d.match !== undefined && d.match !== "word") return { refused: UNREADABLE };
      const byWord = d.match === "word";
      if (byWord && !isMatchWord(d.tag)) return { refused: SHORT_WORD };
      if (!owner && s.fixed.has(key)) return { refused: FIXED_TAG };
      const line = lineOf(s, d.lineId);
      if (!line) return { refused: NO_LINE };
      const now = s.tags.get(key);
      // The same line: nothing to do, unless a plain bind is made a bind by the word (a plain one never undoes that).
      if (now && lineOf(s, now.lineId)?.id === line.id && (!byWord || now.match === "word")) return { noop: true };
      const before = { lineId: now ? now.lineId : null, lineName: nameOf(s, now), generic: s.generic.has(key), ...(now?.match === "word" ? { match: "word" } : {}) };
      return { fields: { tag: d.tag.trim(), lineId: line.id, lineName: line.name, ...(byWord ? { match: "word" } : {}), before } };
    }
    case "tag.generic": {
      const key = tagKey(d.tag);
      if (!key) return { refused: UNREADABLE };
      if (!owner && s.fixed.has(key)) return { refused: FIXED_TAG };
      if (s.generic.has(key)) return { noop: true };
      const now = s.tags.get(key);
      return { fields: { tag: d.tag.trim(), before: { lineId: now ? now.lineId : null, lineName: nameOf(s, now) } } };
    }
    case "theme.link": {
      if (!isId(d.themeId) || !OWNERS.has(d.owner)) return { refused: UNREADABLE };
      const line = lineOf(s, d.lineId);
      if (!line) return { refused: NO_LINE };
      const now = s.themes.get(d.themeId);
      // A link to a merged-away line is not the same: moving it onto the survivor is a change.
      if (now && now.owner === d.owner && now.lineId === line.id) return { noop: true };
      if (AGENTS.has(by) && s.fixedThemes.has(d.themeId) && now?.owner !== d.owner) return { refused: FIXED_THEME };
      const theme = d.owner === "agent" && isObject(d.theme) && d.theme.id === d.themeId ? { theme: clone(d.theme) } : {};
      return { fields: { themeId: d.themeId, lineId: line.id, lineName: line.name, owner: d.owner, before: now ? { lineId: now.lineId, lineName: nameOf(s, now), owner: now.owner } : null, ...theme } };
    }
    case "theme.unlink": {
      if (!isId(d.themeId)) return { refused: UNREADABLE };
      const now = s.themes.get(d.themeId);
      if (!now) return { noop: true };
      const line = lineOf(s, now.lineId);
      return { fields: { themeId: d.themeId, lineId: line ? line.id : now.lineId, lineName: nameOf(s, now), before: { lineId: now.lineId, lineName: nameOf(s, now), owner: now.owner } } };
    }
    case "theme.change": {
      if (!isId(d.themeId) || !ACTIONS.has(d.action) || !(d.lineId === null || d.lineId === undefined || isId(d.lineId))) return { refused: UNREADABLE };
      const isTheme = (v) => v === null || v === undefined || isObject(v);
      if (!isTheme(d.before) || !isTheme(d.after)) return { refused: UNREADABLE };
      return { fields: { themeId: d.themeId, lineId: d.lineId ?? null, action: d.action, before: clone(d.before), after: clone(d.after) } };
    }
    default:
      return { refused: UNREADABLE };
  }
}

/**
 * Plan one decision against the state: { record } to append, { noop: true }
 * when it changes nothing, or { refused } with the reason shown to people.
 * Decisions by the owner are not held back by what the owner undid before.
 * @throws {TypeError} when meta lacks id, at or a known `by`.
 */
export function planDecision(state, decision, meta) {
  const base = baseOf(meta);
  if (!isObject(decision) || !KINDS.has(decision.kind)) return { refused: UNREADABLE };
  const result = plan(state, decision, base.by);
  if (!result.fields) return result;
  const named = decision.kind.startsWith("theme.") && typeof decision.themeName === "string" ? { themeName: decision.themeName } : {};
  return { record: { ...result.fields, ...named, ...base, kind: decision.kind } };
}

// What a record changes: its tag, its line(s) or its theme.
function subjectsOf(r) {
  switch (r.kind) {
    case "line.create": return [`line:${r.line?.id}`];
    case "line.rename":
    case "line.catalyst": return [`line:${r.lineId}`];
    case "line.ignition": return [`ignition:${r.lineId}`];
    case "line.merge": return [`line:${r.from}`, `line:${r.into}`];
    case "tag.bind":
    case "tag.generic": return [`tag:${tagKey(r.tag)}`];
    case "theme.link":
    case "theme.unlink":
    case "theme.change": return [`theme:${r.themeId}`];
    default: return [];
  }
}
// Every line a record is about (what blocks undoing a new line).
function mentionsOf(r) {
  const ids = [r.line?.id, r.lineId, r.from, r.into].filter(isId);
  return ids.map((id) => `line:${id}`);
}

/**
 * Plan undoing the record `targetId`: { record } to append, or { refused }.
 * Refused when a later record still in effect changed the same tag, line or
 * theme (one pass over the records after the target).
 * @throws {TypeError} when meta lacks id, at or a known `by`.
 */
export function planUndo(state, records, targetId, meta) {
  const base = baseOf(meta);
  const list = Array.isArray(records) ? records : [];
  const at = list.findIndex((r) => isRecord(r) && r.id === targetId);
  if (at < 0) return { refused: NO_RECORD };
  const target = list[at];
  if (target.kind === "undo" || state.undone.has(target.id)) return { refused: UNDONE };
  if (target.kind === "theme.unlink") return { refused: NO_UNDO_UNLINK };
  const touched = subjectsOf(target);
  const seen = new Set(list.slice(0, at + 1).filter(isRecord).map((r) => r.id));
  for (const later of list.slice(at + 1)) {
    if (!isRecord(later) || seen.has(later.id)) continue;
    seen.add(later.id);
    if (later.kind === "undo" || state.undone.has(later.id)) continue;
    const theirs = target.kind === "line.create" ? mentionsOf(later) : subjectsOf(later);
    if (theirs.some((x) => touched.includes(x))) return { refused: CHANGED_SINCE };
  }
  return { record: { ...base, kind: "undo", target: target.id } };
}

// The identity word in a member's free-text role, and changing it without
// losing the note beside it. Pure.
import { IDENTITIES, SUFFIXES } from "./line-answer-contract.mjs";
import { SEPARATOR, shortRole } from "./role-tracks.mjs";

/** Roles a theme writes by itself; they are not the owner's identity (preflight S9). */
export const DEFAULT_ROLE_WORDS = new Set(["同题材观察", "同题材 / 行业观察", "领涨", "龙头"]);

const SEP = SEPARATOR.source;
// A suffix right after the identity, as a whole piece; a bracket around it goes too.
const OLD_SUFFIX = new RegExp(`^(?:[（(](?:${SUFFIXES.join("|")})[）)]|${SEP}+(?:${SUFFIXES.join("|")})(?=${SEP}|$))`);

/** The identity a role opens with, or null: a note, a default like 领涨, or 还看不出. */
export function identityOf(role) {
  const head = shortRole(role);
  return IDENTITIES.includes(head) && head !== "还看不出" ? head : null;
}

/**
 * `role` with its identity changed to `identity` (and `suffix`), the owner's
 * note kept. The old identity goes with the suffix right after it; a role that
 * is empty or a default is replaced whole; any other role is all note.
 */
export function withIdentity(role, identity, suffix = null) {
  const label = suffix ? `${identity}，${suffix}` : identity;
  const text = typeof role === "string" ? role.trim() : "";
  if (!text || DEFAULT_ROLE_WORDS.has(text)) return label;
  const head = shortRole(text);
  if (!IDENTITIES.includes(head)) return `${label}，${text}`;
  return label + text.slice(head.length).replace(OLD_SUFFIX, "");
}

// A day's limit-up pool grouped into lines by the stocks' limit-up reasons.
// Pure: the caller passes the pool, a reasons lookup and the ledger state.
import { tagKey, lineOf, wordIn } from "./line-ledger.mjs";
import { leaderOrder, rankIndustries } from "./strongest-service.mjs";
import { reasonTags } from "./ths-pool-provider.mjs";

// The naming bar (够起名的门槛): five limit-ups, or three led by a three-board
// stock. It was called the main line's until 2026-12-18; a line's stage (主线
// among them) is line-stages.mjs's now. The bar still says which candidates go
// to the namer and when a theme follows its line's limit-ups of the day.
export const NAMING_BAR = Object.freeze({ minLimitUps: 5, ladderLimitUps: 3, ladderStreak: 3 });

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const OTHER_INDUSTRY = "其他";

/** Whether a group is over the naming bar. */
export function meetsNamingBar(group, rules = NAMING_BAR) {
  return group.limitUpCount >= rules.minLimitUps ||
    (group.limitUpCount >= rules.ladderLimitUps && group.leader.streak >= rules.ladderStreak);
}

/**
 * The words bound by the word (a new word after the close), by the line they
 * stand for now (merges followed): Map<lineId, [{ key, word }]>.
 */
export function lineWordsOf(state) {
  const out = new Map();
  for (const [key, bound] of state.tags) {
    if (bound.match !== "word" || state.generic.has(key)) continue;
    const id = lineOf(state, bound.lineId)?.id;
    if (!id) continue;
    if (!out.has(id)) out.set(id, []);
    out.get(id).push({ key, word: bound.tag });
  }
  return out;
}
// The lines whose words bound by the word are found in a whole reason.
function linesByWord(byWord, text) {
  const ids = [];
  if (!text) return ids;
  for (const [id, words] of byWord) if (words.some(({ word }) => wordIn(word, text))) ids.push(id);
  return ids;
}

/** How many leading characters two unbound tags must share, all Han, to go to the namer as one group. */
export const FAMILY_HEAD = 4;
const HAN = /^\p{Script=Han}+$/u;

/** A tag's first FAMILY_HEAD characters (as tagKey has it) when all are Han; null otherwise ("端侧AI", "5G应用", a short tag). */
export function familyHead(tag) {
  const chars = [...tagKey(tag)];
  if (chars.length < FAMILY_HEAD) return null;
  const head = chars.slice(0, FAMILY_HEAD).join("");
  return HAN.test(head) ? head : null;
}

function byStrength(a, b) {
  return b.limitUpCount - a.limitUpCount || b.leader.streak - a.leader.streak || compareText(a.name, b.name);
}

/**
 * Group the pool by reasons: a stock goes into the line each of its tags is
 * bound to (merges followed), or into a candidate group named after an unbound
 * tag. Generic tags are skipped. A pool where no stock has any tag falls back
 * to industries, for show only.
 *
 * Families (`families`, on unless false): the candidates whose tags share
 * their first FAMILY_HEAD Han characters (familyHead) go as one candidate
 * (key "fam:<head>"), its members the stocks of all of them once each, named
 * after the tag with the most stocks (then by its text), all its tags in
 * `tags` (that one first). Bucketing by the head never chains. A candidate
 * whose head is that of a tag bound to a line carries `nearLine` ([{ lineId,
 * name }]): the namer judges whether it continues the line; it is not counted
 * for the line. A tag the owner undid (the ledger's `fixed`) is in neither.
 * Only the candidates are touched: the lines' groups, and what counts a
 * line's stocks anywhere else, are as without families. Nothing is written.
 * @returns {{ basis: "reason"|"industry", groups: object[], unlabelled: number }}
 */
export function groupByLines(stocks, reasonsOf, state, { families = true } = {}) {
  const tagged = stocks.map((stock) => ({ stock, tags: (reasonsOf(stock.symbol) ?? []).filter((t) => tagKey(t)) }));
  if (tagged.every((s) => s.tags.length === 0)) {
    const groups = rankIndustries(stocks)
      .filter((g) => g.industry !== OTHER_INDUSTRY)
      .map((g) => ({
        key: `industry:${g.industry}`, lineId: null, name: g.industry, tag: null, candidate: false,
        limitUpCount: g.limitUpCount, leader: g.leader, members: g.members,
      }));
    return { basis: "industry", groups, unlabelled: stocks.length };
  }
  const found = new Map();
  const byWord = lineWordsOf(state);
  let unlabelled = 0;
  const join = (id, target, tag, stock) => {
    let group = found.get(id);
    if (!group) {
      group = target
        ? { key: id, lineId: target.id, name: target.name, tag: null, candidate: false, members: [] }
        : { key: id, lineId: null, name: tag, tag, candidate: true, members: [] };
      found.set(id, group);
    }
    if (!group.members.includes(stock)) group.members.push(stock);
  };
  for (const { stock, tags } of tagged) {
    if (tags.length === 0) unlabelled += 1;
    for (const tag of tags) {
      const key = tagKey(tag);
      if (state.generic.has(key)) continue;
      const bound = state.tags.get(key);
      const target = bound ? lineOf(state, bound.lineId) : null;
      join(target ? `line:${target.id}` : `tag:${key}`, target, tag, stock);
    }
    // A word bound by the word, anywhere in the stock's whole reason.
    for (const id of linesByWord(byWord, tags.join("+"))) join(`line:${id}`, state.lines.get(id), null, stock);
  }
  const groups = (families ? familiesOf([...found.values()], state) : [...found.values()]).map((g) => {
    g.members.sort(leaderOrder);
    return { ...g, limitUpCount: g.members.length, leader: g.members[0] };
  }).sort(byStrength);
  return { basis: "reason", groups, unlabelled };
}

// The heads of the tags bound to live lines (not generic): Map<head, [{ lineId, name }]>.
function lineHeadsOf(state) {
  const out = new Map();
  for (const [key, bound] of state.tags) {
    if (state.generic.has(key) || state.fixed?.has(key)) continue;
    const head = familyHead(bound.tag);
    const target = head ? lineOf(state, bound.lineId) : null;
    if (!target) continue;
    const list = out.get(head) ?? [];
    if (!list.some((l) => l.lineId === target.id)) list.push({ lineId: target.id, name: target.name });
    out.set(head, list);
  }
  return out;
}

// The candidate groups bucketed by their tag's head (see groupByLines).
function familiesOf(groups, state) {
  const nearOf = lineHeadsOf(state);
  const buckets = new Map();
  const out = [];
  for (const g of groups) {
    const head = g.candidate && !state.fixed?.has(tagKey(g.tag)) ? familyHead(g.tag) : null;
    if (!head) { out.push(g); continue; }
    if (!buckets.has(head)) buckets.set(head, []);
    buckets.get(head).push(g);
  }
  for (const [head, list] of buckets) {
    const near = nearOf.get(head);
    const extra = near ? { nearLine: near.map((l) => ({ ...l })) } : {};
    if (list.length === 1) { out.push({ ...list[0], ...extra }); continue; }
    list.sort((a, b) => b.members.length - a.members.length || compareText(a.tag, b.tag));
    const members = [];
    for (const g of list) for (const m of g.members) if (!members.includes(m)) members.push(m);
    out.push({ key: `fam:${head}`, lineId: null, name: list[0].tag, tag: list[0].tag, tags: list.map((g) => g.tag), candidate: true, members, ...extra });
  }
  return out;
}

// A closed day's reason for one stock as tags: the day book keeps
// Tonghuashun's whole text ("a+b"); a list is taken as it is.
const tagsOfEntry = (entry) => (typeof entry?.r === "string" ? reasonTags(entry.r) : Array.isArray(entry?.r) ? entry.r : []);

/** How many limit-ups each line had on a closed day (a stock once per line). */
export function lineCounts(dayUp, state) {
  const counts = new Map();
  const byWord = lineWordsOf(state);
  for (const entry of Object.values(dayUp ?? {})) {
    const lines = new Set(linesByWord(byWord, typeof entry?.r === "string" ? entry.r : tagsOfEntry(entry).join("+")));
    for (const tag of tagsOfEntry(entry)) {
      const bound = state.tags.get(tagKey(tag));
      const target = bound && !state.generic.has(tagKey(tag)) ? lineOf(state, bound.lineId) : null;
      if (target) lines.add(target.id);
    }
    for (const id of lines) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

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

function byStrength(a, b) {
  return b.limitUpCount - a.limitUpCount || b.leader.streak - a.leader.streak || compareText(a.name, b.name);
}

/**
 * Group the pool by reasons: a stock goes into the line each of its tags is
 * bound to (merges followed), or into a candidate group named after an unbound
 * tag. Generic tags are skipped. A pool where no stock has any tag falls back
 * to industries, for show only.
 * @returns {{ basis: "reason"|"industry", groups: object[], unlabelled: number }}
 */
export function groupByLines(stocks, reasonsOf, state) {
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
  const groups = [...found.values()].map((g) => {
    g.members.sort(leaderOrder);
    return { ...g, limitUpCount: g.members.length, leader: g.members[0] };
  }).sort(byStrength);
  return { basis: "reason", groups, unlabelled };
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

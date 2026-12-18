// What the namer sees around a candidate besides its own members, and which
// candidates a round hands over. Pure: the caller passes the pool, a reasons
// lookup and the ledger state.
//
// A neighbour (相近标签) of a candidate is a tag of the day's limit-up pool
// bound to no line, not generic, not undone by the owner (the ledger's
// `fixed`) and not the candidate's own, that reads like one of the
// candidate's tags: the same two leading Han characters (unless they are one
// of the wide heads, STOP_HEADS), or one inside the other (the shorter two
// characters or more). The others (其余没归线的标签) are the rest of those
// tags, one list a round. The namer may bind both to a line; the rules bind
// nothing here.
import { tagKey, lineOf } from "./line-ledger.mjs";
import { leaderOrder } from "./strongest-service.mjs";

/** Two leading characters too wide to make tags neighbours by (being inside one another still does). The owner may change it. */
export const STOP_HEADS = Object.freeze(["汽车", "智能", "电子", "数据", "商业", "精密", "高速", "先进", "中国", "海外", "三季", "回购", "股份", "定增", "拟收", "控股", "国企", "重组", "分红"]);
export const MAX_NEIGHBORS = 8;
export const MAX_NEIGHBOR_STOCKS = 20;
// 60 in the design; 150 after the replay of 10-26..12-18 (scripts/replay-tag-families.mjs):
// a day leaves 80 to 320 other tags, most of one stock, and at 60 the one-stock
// ones were cut by their text (12-17's 智能音箱 and 消费电子 among them).
export const MAX_OTHERS = 150;
export const OTHER_NAMES = 3;
/** A candidate handed early on its neighbours' stocks must have this many of its own. */
export const OWN_MIN = 2;

const HAN = /^\p{Script=Han}+$/u;
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// The bigger first, then the one whose leader boarded more, then by the text.
const bySize = (a, b) => b.members.length - a.members.length || (b.members[0]?.streak ?? 0) - (a.members[0]?.streak ?? 0) || compareText(a.tag, b.tag);

/** The tags of a group: a family's all, else its one. */
export const tagsOfGroup = (group) => (Array.isArray(group?.tags) && group.tags.length ? group.tags : typeof group?.tag === "string" ? [group.tag] : []);

/** What marks a group handed over: its key and each of its tags. */
export const handKeysOf = (group) => [group.key, ...tagsOfGroup(group).map((tag) => `tag:${tagKey(tag)}`)];

/**
 * The day's tags bound to no line (a tag whose line is gone counts as
 * unbound, as in groupByLines), not generic, not undone by the owner:
 * Map<key, { tag, members }>, the members in leader order.
 */
export function unboundTagsOf(stocks, reasonsOf, state) {
  const out = new Map();
  for (const stock of Array.isArray(stocks) ? stocks : []) {
    for (const tag of reasonsOf(stock.symbol) ?? []) {
      const key = tagKey(tag);
      if (!key || state.generic.has(key) || state.fixed?.has(key)) continue;
      const bound = state.tags.get(key);
      if (bound && lineOf(state, bound.lineId)) continue;
      if (!out.has(key)) out.set(key, { tag, members: [] });
      const entry = out.get(key);
      if (!entry.members.includes(stock)) entry.members.push(stock);
    }
  }
  for (const entry of out.values()) entry.members.sort(leaderOrder);
  return out;
}

/** Whether two tags read alike (see the top of the file). */
export function isNeighbor(a, b) {
  const ka = [...tagKey(a)];
  const kb = [...tagKey(b)];
  if (!ka.length || !kb.length || ka.join("") === kb.join("")) return false;
  const head = ka.slice(0, 2).join("");
  if (ka.length >= 2 && kb.length >= 2 && head === kb.slice(0, 2).join("") && HAN.test(head) && !STOP_HEADS.includes(head)) return true;
  const [short, long] = ka.length <= kb.length ? [ka.join(""), kb.join("")] : [kb.join(""), ka.join("")];
  return [...short].length >= 2 && long.includes(short);
}

/**
 * The neighbours of a group's tags among `unbound` (keys in `exclude` left
 * out too): the bigger first, MAX_NEIGHBORS tags and MAX_NEIGHBOR_STOCKS
 * stocks at most (the last tag's stocks cut to what is left).
 */
export function neighborsOf(tags, unbound, exclude = new Set()) {
  const own = new Set(tags.map(tagKey));
  const found = [...unbound].filter(([key, entry]) => !own.has(key) && !exclude.has(key) && tags.some((tag) => isNeighbor(tag, entry.tag)))
    .map(([, entry]) => entry).sort(bySize);
  const out = [];
  let room = MAX_NEIGHBOR_STOCKS;
  for (const entry of found) {
    if (out.length === MAX_NEIGHBORS || room <= 0) break;
    const members = entry.members.slice(0, room);
    room -= members.length;
    out.push({ tag: entry.tag, members });
  }
  return out;
}

/** The unbound tags not in `used` (keys): the bigger first, MAX_OTHERS at most, each with OTHER_NAMES names at most. */
export function othersOf(unbound, used = new Set()) {
  return [...unbound].filter(([key]) => !used.has(key)).map(([, entry]) => entry).sort(bySize).slice(0, MAX_OTHERS)
    .map((entry) => ({ tag: entry.tag, count: entry.members.length, names: entry.members.slice(0, OTHER_NAMES).map((m) => m.name ?? m.symbol) }));
}

// A group of `members` as the bar reads it.
const asGroup = (members) => {
  const sorted = [...members].sort(leaderOrder);
  return { limitUpCount: sorted.length, leader: sorted[0] };
};
const byReach = (a, b) => b.reach - a.reach || b.group.limitUpCount - a.group.limitUpCount ||
  (b.group.leader?.streak ?? 0) - (a.group.leader?.streak ?? 0) || compareText(a.group.name, b.group.name);

/**
 * The candidates a round hands over, and the round's others.
 *
 * `enough(group)` is the round's bar. A candidate (`skip(group)` false) goes
 * when it is over the bar on its own; `wide`: also when it and its
 * neighbours' stocks (once each) are, with OWN_MIN of its own. The one
 * reaching more stocks is taken first; a tag taken as a neighbour is not
 * handed on its own the same round, unless it is over the bar on its own.
 * `wide`: each candidate handed carries `neighbors` (the other handed
 * candidates' tags left out) and `reach`, and one handed early `early: true`; `others` are the unbound tags in
 * neither a handed candidate nor a neighbour. Without `wide` the candidates
 * are the ones over the bar on their own, as they were, and no others.
 * @returns {{ candidates: object[], others: object[] }}
 */
export function pickRound({ groups, unbound, enough, wide = false, skip = () => false }) {
  const pool = groups.filter((g) => g.candidate && !skip(g));
  if (!wide) return { candidates: pool.filter((g) => enough(g)), others: [] };
  const seen = pool.map((group) => {
    const tags = tagsOfGroup(group);
    const neighbors = neighborsOf(tags, unbound);
    const members = [...group.members];
    for (const n of neighbors) for (const m of n.members) if (!members.some((x) => x.symbol === m.symbol)) members.push(m);
    const own = enough(group);
    const early = group.limitUpCount >= OWN_MIN && enough(asGroup(members));
    return { group, tags: tags.map(tagKey), neighbors, reach: members.length, own, go: own || early };
  }).filter((x) => x.go).sort(byReach);
  const taken = new Set();
  const picked = [];
  for (const x of seen) {
    if (!x.own && x.tags.some((key) => taken.has(key))) continue;
    picked.push(x);
    for (const n of x.neighbors) taken.add(tagKey(n.tag));
  }
  const handedKeys = new Set(picked.flatMap((x) => x.tags));
  const candidates = picked.map((x) => ({ ...x.group, neighbors: x.neighbors.filter((n) => !handedKeys.has(tagKey(n.tag))), reach: x.reach, ...(x.own ? {} : { early: true }) }));
  const used = new Set(handedKeys);
  for (const g of candidates) for (const n of g.neighbors) used.add(tagKey(n.tag));
  return { candidates, others: othersOf(unbound, used) };
}

/** LUNHUI_LINES_NEIGHBORS: unset, "" or "on" → true; "off" → false; anything else is refused. */
export function parseNeighborsSwitch(value) {
  if (value === undefined || value === null || value === "" || value === "on") return true;
  if (value === "off") return false;
  throw new RangeError("LUNHUI_LINES_NEIGHBORS 只能写 on 或 off。");
}

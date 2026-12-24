// 哪只涨停算这条线的、逐日数家数、这一轮从哪天起、这条线还活着没有。都是纯函数，不碰网络和文件。
import { reasonTags } from "./ths-pool-provider.mjs";
import { lineOf, tagKey, wordIn } from "./line-ledger.mjs";
import { NAMING_BAR } from "./line-groups.mjs";

// `words` (a theme's own, a line's name) count when found anywhere in the
// whole reason; `lineWords` (the line's words bound by the word, line-ledger
// match "word") as whole words (wordIn).
export function belongsTo({ tagKeys = new Set(), words = [], lineWords = [] } = {}) {
  const keys = tagKeys instanceof Set ? tagKeys : new Set(tagKeys);
  const list = (words || []).filter((w) => typeof w === "string" && w);
  const bound = (lineWords || []).filter((w) => typeof w === "string" && w);
  return (entry) => {
    const reason = entry && typeof entry.r === "string" ? entry.r : "";
    if (!reason || (keys.size === 0 && list.length === 0 && bound.length === 0)) return false;
    if (reasonTags(reason).some((tag) => keys.has(tagKey(tag)))) return true;
    if (bound.some((word) => wordIn(word, reason))) return true;
    return list.some((word) => reason.includes(word));
  };
}

export function countsOf({ dates, records, belongs }) {
  return dates.map((date) => {
    const record = records.get(date);
    if (!record || record.reasons !== true) {
      return { date, read: false, lineUp: null, firstBoards: null, marketUp: null, marketDown: null, symbols: [] };
    }
    const symbols = Object.keys(record.up || {}).filter((symbol) => belongs(record.up[symbol]));
    return {
      date,
      read: true,
      lineUp: symbols.length,
      firstBoards: symbols.filter((symbol) => record.up[symbol].s === 1).length,
      marketUp: record.totals?.up ?? null,
      marketDown: record.totals?.down ?? null,
      symbols,
    };
  });
}

export function roundStart(counts, options = {}) {
  const quietDays = options.quietDays ?? 5;
  let quiet = 0;
  let from = 0;
  for (let i = counts.length - 1; i >= 0; i -= 1) {
    if (!counts[i].read) continue;
    if (counts[i].lineUp === 0) {
      quiet += 1;
      if (quiet >= quietDays) { from = i + 1; break; }
    } else {
      quiet = 0;
    }
  }
  for (let i = from; i < counts.length; i += 1) {
    if (counts[i].read && counts[i].lineUp > 0) return counts[i].date;
  }
  return null;
}

// A live line (the answers' and the morning forecast's): three limit-ups on
// the last day read, or over the naming bar (line-groups.mjs) on one of the
// last five days read. Not a stage (line-stages.mjs): a line launched the day
// before is live, since whether it confirms is what is asked.
export function isLive(counts, options = {}) {
  const leaderStreakOf = options.leaderStreakOf || (() => 0);
  const read = counts.filter((c) => c.read);
  if (read.length === 0) return false;
  if (read[read.length - 1].lineUp >= 3) return true;
  return read.slice(-5).some((c) => c.lineUp >= NAMING_BAR.minLimitUps ||
    (c.lineUp >= NAMING_BAR.ladderLimitUps && leaderStreakOf(c.date) >= NAMING_BAR.ladderStreak));
}

// Each line's bound tags by the line they stand for now (merges followed): Map lineId → [{ key, tag, match? }]
// (match "word": bound by the word).
export function lineTagsOf(state) {
  const tagsOf = new Map();
  for (const [key, bound] of state.tags) {
    const id = lineOf(state, bound.lineId)?.id;
    if (!id) continue;
    if (!tagsOf.has(id)) tagsOf.set(id, []);
    tagsOf.get(id).push({ key, tag: bound.tag, ...(bound.match === "word" ? { match: "word" } : {}) });
  }
  return tagsOf;
}

export const MAX_LIVE_LINES = 8;
const LINE_RECENT_DAYS = 3;
const LINE_MAX_STOCKS = 20;

/**
 * The live lines (at most `limit`, 8 unless given, the most tagged limit-ups on the last day read
 * first): [{ lineId, lineName, themeIds, lineUp, words, stocks, tagKeys, tags }].
 * `tagKeys`/`tags`: the line's bound tags (keys, and as written). `words`:
 * the name, the bound tags and the names of what the line limited up in its
 * last 3 days read (20 stocks at most); `stocks`: Map symbol → name|null of
 * those. `themeIds`: the themes linked to the line (merges followed), in the
 * order of `themeLinks` (iterable of [themeId, { lineId }], the ledger's own
 * links by default). `records`: the kept day records by date; `dates` sorted.
 */
export function liveLinesOf({ state, records, dates, themeLinks = state.themes, limit = MAX_LIVE_LINES }) {
  const tagsOf = lineTagsOf(state);
  const themesOf = new Map();
  for (const [themeId, link] of themeLinks ?? []) {
    const id = link ? lineOf(state, link.lineId)?.id : null;
    if (!id) continue;
    if (!themesOf.has(id)) themesOf.set(id, []);
    if (!themesOf.get(id).includes(themeId)) themesOf.get(id).push(themeId);
  }
  const found = [];
  for (const line of state.lines.values()) {
    if (line.mergedInto !== null) continue;
    const tags = tagsOf.get(line.id) ?? [];
    const lineWords = tags.filter((item) => item.match === "word").map((item) => item.tag);
    const belongs = belongsTo({ tagKeys: new Set(tags.map((item) => item.key)), words: [line.name], lineWords });
    const counts = countsOf({ dates, records, belongs });
    const streakOf = (date) => {
      const entry = counts.find((item) => item.date === date);
      return Math.max(0, ...(entry?.symbols ?? []).map((symbol) => records.get(date)?.up?.[symbol]?.s ?? 0));
    };
    if (!isLive(counts, { leaderStreakOf: streakOf })) continue;
    const read = counts.filter((item) => item.read);
    const stocks = new Map();
    for (const day of read.slice(-LINE_RECENT_DAYS).reverse())
      for (const symbol of day.symbols) {
        if (stocks.size >= LINE_MAX_STOCKS) break;
        const name = records.get(day.date)?.up?.[symbol]?.n;
        if (!stocks.has(symbol)) stocks.set(symbol, typeof name === "string" && name ? name : null);
      }
    const words = [line.name, ...tags.map((item) => item.tag), ...[...stocks.values()].filter(Boolean)];
    found.push({ lineId: line.id, lineName: line.name, themeIds: themesOf.get(line.id) ?? [], lineUp: read.at(-1)?.lineUp ?? 0, words, stocks,
      tagKeys: tags.map((item) => item.key), tags: tags.map((item) => item.tag), lineWords });
  }
  return found.sort((a, b) => b.lineUp - a.lineUp).slice(0, limit);
}

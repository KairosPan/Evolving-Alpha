// The score of a line's day: who its members are, who its dragon is, how
// many limit-ups it had, and the fixed rubric that says whether the day went
// 走强, 分歧 or 走弱; then the hit rate of what was said. Pure: no file, no
// network, no clock (the calendar is the verified one, market-calendar.mjs).
//
// What is frozen before the open (stage 2C, the morning forecast) and judged
// by after the close:
// - `frozen`: which limit-ups are the line's, { tagKeys, words }: its bound
//   tags (keys, line-ledger.mjs tagKey), its name and the words of the
//   themes it is linked to (as the market tab counts a theme's limit-ups);
// - the members: the line's limit-ups of the three trading days before the
//   day, by their highest board, then the latest limit-up, then that day's
//   first seal; thirty at most. The day's own new limit-ups are not members:
//   they count in the day's limit-ups alone;
// - the dragon: the owner's 总龙, else the model's last 总龙, else the
//   round's highest board (the rules');
// - the limit-ups of the day before.
// The day's closes: the list's daily bars, and for a member off the list the
// close kept from the day's quotes (quote-days.mjs); one in neither is not
// known (dayCloses).
//
// A rubric has a version. A forecast is scored by the version it was shown
// when it was made; a changed rubric is a new version and old scores stay.
import { belongsTo, countsOf, roundStart } from "./line-days.mjs";
import { isKnownTradingDate, previousTradingDates } from "./market-calendar.mjs";

/**
 * The rubrics, by version. 走强: the members' average change at least `up`
 * (%) and no fewer limit-ups than the day before. 走弱: the average at most
 * `down`; or fewer limit-ups than `half` of the day before's with the dragon
 * closing down (a line without a dragon: the average alone), counted only
 * while the average is under `thinBelow` (null: always). The rest 分歧.
 *
 * v1 (the replay of 10-28..12-17, docs/superpowers/plans/2026-12-17-stage2c-replay-result.md):
 * the numbers stay; a day whose members rose by 走强's average is not 走弱
 * for fewer limit-ups alone (12-01, 量子科技: +7.4% on average was 走弱 under v0).
 */
export const RUBRICS = Object.freeze({
  v0: Object.freeze({ up: 2, down: -2, half: 0.5, thinBelow: null, name: "起步值", note: "流程设计的起步值，还没重放" }),
  v1: Object.freeze({ up: 2, down: -2, half: 0.5, thinBelow: 2, name: "重放后定",
    note: "12-18 在 10-28 到 12-17 的逐日记录和日线库上重放后定：数不动；成员平均涨了 2% 及以上的那天，不因为涨停家数减半、总龙收跌就判走弱" }),
});
export const CURRENT_RUBRIC = "v1";
export const MAX_MEMBERS = 30;
export const MEMBER_DAYS = 3;
export const MIN_QUOTED_SHARE = 0.5;
export const DIRECTIONS = Object.freeze(["走强", "分歧", "走弱"]);

// Averages are compared as they are; this only keeps float noise
// (1.9999999999999998) on the side of the edge it stands for.
const EPSILON = 1e-9;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const nameOf = (entry) => (typeof entry?.n === "string" && entry.n ? entry.n : null);
const boardOf = (entry) => (Number.isSafeInteger(entry?.s) && entry.s > 0 ? entry.s : 1);
const sealOf = (entry) => (Number.isSafeInteger(entry?.f) && entry.f >= 0 ? entry.f : null);
// Earlier seal first; a seal not known goes last.
const bySeal = (a, b) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : a - b);
const read = (record) => Boolean(record) && record.reasons === true;

/** Whether a limit-up (a day record's entry) is the line's by its frozen tags and words. */
export function belongsOf(frozen) {
  return belongsTo({ tagKeys: new Set(frozen?.tagKeys ?? []), words: frozen?.words ?? [] });
}

/**
 * How many boards in a row each limit-up of the day book stands on:
 * (date, symbol) -> number, or null when it did not seal that day. Counted
 * day by day over the kept records (a record without reasons still carries
 * its seals), chained only across a kept trading day before; never less than
 * the pool's own count. Tonghuashun's own count reads "7天6板" (a break in
 * the run) as 1, so the count alone understates a run that went on after it.
 */
export function runsOf(records) {
  const runs = new Map();
  for (const date of [...records.keys()].sort()) {
    const before = runs.get(previousTradingDates(date, 1)[0]) ?? null;
    const today = new Map();
    for (const [symbol, entry] of Object.entries(records.get(date)?.up ?? {}))
      today.set(symbol, Math.max(before?.has(symbol) ? before.get(symbol) + 1 : 1, boardOf(entry)));
    runs.set(date, today);
  }
  return (date, symbol) => runs.get(date)?.get(symbol) ?? null;
}

// The line's limit-ups of `dates` (oldest first), folded by stock: its top
// board (by `run`), its latest limit-up and that day's first seal, its latest name.
function foldUps(dates, records, belongs, run) {
  const seen = new Map();
  for (const date of dates) {
    const record = records.get(date);
    if (!read(record)) continue;
    for (const [symbol, entry] of Object.entries(record.up ?? {})) {
      if (!belongs(entry)) continue;
      const known = seen.get(symbol) ?? { symbol, name: null, top: 0, lastUp: null, firstSeal: null };
      known.top = Math.max(known.top, run(date, symbol) ?? boardOf(entry));
      known.lastUp = date;
      known.firstSeal = sealOf(entry);
      known.name = nameOf(entry) ?? known.name;
      seen.set(symbol, known);
    }
  }
  return [...seen.values()].sort((a, b) => b.top - a.top || (a.lastUp < b.lastUp ? 1 : a.lastUp > b.lastUp ? -1 : 0) || bySeal(a.firstSeal, b.firstSeal));
}

/**
 * The members a day is scored by: the line's limit-ups of the MEMBER_DAYS
 * trading days before `day`, highest board (runsOf) first, then the latest limit-up,
 * then that day's earliest first seal; MAX_MEMBERS at most. `read` and
 * `missing` are those days (oldest first) with and without a record that
 * carries reasons.
 */
export function membersBefore({ day, records, frozen, previousTradingDatesImpl = previousTradingDates }) {
  const dates = previousTradingDatesImpl(day, MEMBER_DAYS).slice().sort();
  const belongs = belongsOf(frozen);
  const members = foldUps(dates, records, belongs, runsOf(records)).slice(0, MAX_MEMBERS);
  return {
    members,
    read: dates.filter((date) => read(records.get(date))),
    missing: dates.filter((date) => !read(records.get(date))),
  };
}

/** The line's limit-ups on `date`; null when the day was not read (no record, or no reasons). */
export function lineUpOn({ date, records, frozen }) {
  const record = records.get(date);
  if (!read(record)) return null;
  const belongs = belongsOf(frozen);
  return Object.values(record.up ?? {}).filter((entry) => belongs(entry)).length;
}

/**
 * The rules' dragon before `day`: of the line's limit-ups in this round (from
 * roundStart over the kept days before `day`), the highest board (runsOf); a tie to
 * the latest limit-up, then to the earliest first seal there. Null when the
 * round has none.
 */
export function ruleDragon({ day, records, frozen }) {
  const dates = [...records.keys()].filter((date) => date < day).sort();
  const belongs = belongsOf(frozen);
  const start = roundStart(countsOf({ dates, records, belongs }));
  if (start === null) return null;
  const best = foldUps(dates.filter((date) => date >= start), records, belongs, runsOf(records))[0];
  return best ? { symbol: best.symbol, name: best.name } : null;
}

/** The dragon in the spec's order (owner, model, rule), with where it came from; null when none. */
export function dragonFor({ owner = null, model = null, rule = null } = {}) {
  for (const [by, dragon] of [["owner", owner], ["model", model], ["rule", rule]])
    if (dragon && typeof dragon.symbol === "string" && dragon.symbol) return { symbol: dragon.symbol, name: dragon.name ?? null, by };
  return null;
}

/**
 * The closes of `date` a line's day is scored by: Map symbol -> { change (%),
 * from: "bars" | "quotes" }. The list's daily bars first (`bars`: Map symbol
 * -> [{ date, close }], forward-adjusted; a change only against the bar of the
 * trading day before); then, for a stock they do not give, the close kept
 * from the day's quotes (`quotes`: Map symbol -> { change }, quote-days.mjs
 * closesOf). A stock in neither is left out: judge counts it as not quoted.
 */
export function dayCloses({ date, bars = new Map(), quotes = new Map() }) {
  const before = previousTradingDates(date, 1)[0] ?? null;
  const out = new Map();
  for (const [symbol, list] of bars) {
    if (!Array.isArray(list)) continue;
    const at = list.findIndex((item) => item?.date === date);
    const prior = at > 0 ? list[at - 1] : null;
    if (!prior || prior.date !== before || !(list[at].close > 0) || !(prior.close > 0)) continue;
    const change = (list[at].close / prior.close - 1) * 100;
    if (finite(change)) out.set(symbol, { change, from: "bars" });
  }
  for (const [symbol, close] of quotes)
    if (!out.has(symbol) && finite(close?.change)) out.set(symbol, { change: close.change, from: "quotes" });
  return out;
}

/**
 * The day as the rubric reads it: { actual, figures } or { unscored: reason }.
 * `closes`: Map symbol -> { change } (the day's close against the close
 * before, in %); a member not in it, or with a change that is not a number,
 * was not quoted. Fewer than half quoted, no members, or a day (or the day
 * before) not in the day book: not scored.
 * @throws {RangeError} for a rubric version that does not exist.
 */
export function judge({ rubric = CURRENT_RUBRIC, members, closes, lineUp, lineUpBefore, dragon }) {
  const rule = RUBRICS[rubric];
  if (!rule) throw new RangeError(`没有这一版判分口径：${rubric}`);
  if (lineUp === null || lineUp === undefined) return { unscored: "这一天还没进逐日记录" };
  if (lineUpBefore === null || lineUpBefore === undefined) return { unscored: "前一个交易日没进逐日记录，涨停家数比不了" };
  const list = Array.isArray(members) ? members : [];
  if (list.length === 0) return { unscored: "这条线前三个交易日没有涨停的成员" };
  const changes = list.map((member) => closes.get(member.symbol)?.change).filter(finite);
  if (changes.length < list.length * MIN_QUOTED_SHARE) return { unscored: `成员报到收盘价的不到一半（${changes.length}/${list.length}）` };
  const avg = changes.reduce((sum, change) => sum + change, 0) / changes.length;
  const dragonChange = dragon ? closes.get(dragon.symbol)?.change ?? null : null;
  const figures = { avg, quoted: changes.length, members: list.length, lineUp, lineUpBefore, dragonChange: finite(dragonChange) ? dragonChange : null };
  if (avg >= rule.up - EPSILON && lineUp >= lineUpBefore) return { actual: "走强", figures };
  const thinned = lineUp < lineUpBefore * rule.half && figures.dragonChange !== null && figures.dragonChange < 0 &&
    (rule.thinBelow === null || avg < rule.thinBelow - EPSILON);
  if (avg <= rule.down + EPSILON || thinned) return { actual: "走弱", figures };
  return { actual: "分歧", figures };
}

// The `days` trading days ending at `endDay` (itself when it is one), newest first.
function lastTradingDays(endDay, days) {
  return isKnownTradingDate(endDay) ? [endDay, ...previousTradingDates(endDay, days - 1)] : previousTradingDates(endDay, days);
}

/**
 * The hit rate of the last `days` trading days up to `endDay`, under one
 * rubric: { from, to, total, hits, byDirection, trial, other }. `scores`:
 * [{ day, rubric, direction, hit }] (unscored forecasts are not scores).
 * `trial` while fewer than thirty; `other` counts the window's scores under
 * other rubrics, which are left out.
 */
export function hitRate(scores, { endDay, days = 20, rubric = CURRENT_RUBRIC, tradingDaysImpl = lastTradingDays } = {}) {
  const window = tradingDaysImpl(endDay, days);
  const inWindow = new Set(window);
  const byDirection = Object.fromEntries(DIRECTIONS.map((direction) => [direction, { total: 0, hits: 0 }]));
  let total = 0;
  let hits = 0;
  let other = 0;
  for (const score of Array.isArray(scores) ? scores : []) {
    if (!inWindow.has(score?.day)) continue;
    if (score.rubric !== rubric) { other += 1; continue; }
    total += 1;
    if (score.hit === true) hits += 1;
    const bucket = byDirection[score.direction];
    if (bucket) { bucket.total += 1; if (score.hit === true) bucket.hits += 1; }
  }
  return { from: window.at(-1) ?? null, to: window[0] ?? null, total, hits, byDirection, trial: total < 30, other };
}

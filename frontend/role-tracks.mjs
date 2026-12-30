// Identities (身份), tracks (轨迹) and histories (来历) of a theme's stocks.
// Pure: no I/O, no clock. The owner (or a review) writes each stock's
// identity into its role; this module only shortens it for the label and lays
// out the market's evidence beside it: what each of the last trading days was
// for the stock (a board and its count, a 一字, a touch that did not hold, a
// close at the limit-down, or nothing), one line of today's facts, and the
// events the days add up to, each with the book's paragraph. It never decides
// or changes an identity.
//
// What the owner settled on 2026-12-15 (the gaps of the 怎么判 page):
// - a board on a day of more limit-downs than limit-ups is 大跌还能板: the
//   stock lived through the day, which is no evidence of a dragon, and the
//   day is not called 冰点;
// - a broken run is read by the market's stage of that day (the mode tab's
//   closing look): only in 退潮 does the book's "switch direction" (P0403)
//   apply; in 回踩 it is a pullback (P0431); the event says which it was;
// - the truest mark of a dragon is how far it has risen: every stock's gain
//   is counted from the close before the theme's ignition day (起爆日, kept
//   in the theme with what drove it; themes-service.mjs) to the day's close,
//   and the one of the list that has risen most is 涨幅第一 on the day it
//   takes that place (P1616). A theme without an ignition day has no gains.
//   The gain needs daily closes, so it is compared within the list;
// - who leads a day is told by height first, then by time (P1616): the
//   highest board of the theme's limit-ups is 身位最高, and among several at
//   one height the one that sealed first; an early seal at a lower height is
//   only 同身位最早. On a day of first boards alone the earliest is 最先上板;
// - who led, who cut in and who helped are compared among all of the
//   theme's limit-ups of the day, on and off the list, where the day's record
//   carries Tonghuashun's reasons and the theme has words to find them by
//   (outsideOf); the other days are compared within the list, and say so.
//
// Where a day's facts come from, best first:
// - today: the limit-up pool of the day (times, 炸板 count) and the quote
//   (last, open, high, low, previous close), so it moves with the session;
// - a past day: the day's record (Tonghuashun's limit-up, 炸板 and 跌停 pools
//   of that date, role-days.mjs) and the stock's daily close (sealed at the
//   close, or closed at the limit-down, read from the close alone).
// A day with neither is a gap. Board counts are counted here, day by day, as
// consecutive sealed closes: "6天4板" is a first board.
import { limitPercent, limitUpCents } from "./streak.mjs";

// The roles a theme's members get when nobody set one (themes-service.mjs).
export const DEFAULT_ROLES = Object.freeze(["龙头", "同题材观察"]);
// What makes a role's first piece an identity of the book (总龙, 补涨龙,
// 前龙头, 中军, 前排, 助攻, 跟风, 容量参照…), and not one of the notes the
// daily review writes into roles ("12-08 首板", "大飞机", "用户关注核心").
const IDENTITY_WORDS = ["龙", "中军", "前排", "后排", "助攻", "跟风", "容量", "补涨", "卡位", "套利", "活口", "淘汰"];
// The identities a "who leads" answer proposes (line-answer-contract.mjs
// IDENTITIES, less 还看不出, which is none): one the owner adopted is an
// identity of the book, unless it is the default role of its slot.
const ANSWER_IDENTITIES = new Set(["总龙", "前总龙", "龙头", "前龙头", "卡位", "补涨龙", "前补涨龙", "活口", "助攻", "跟风", "淘汰"]);
const MAX_SHORT = 6;
export const SEPARATOR = /[，,；;。.（(：:、\s/|]/;
// Days before the window read only to count a board run that began earlier.
const LEAD_DAYS = 25;
// Volume against the day before that counts as 放量.
const HEAVY_VOLUME = 2;
// A market day with at least this many limit-downs makes a lone promotion a 活口.
const MANY_DOWN = 10;

/** The paragraph of 《轮回》 each event points to. */
export const PARAGRAPHS = Object.freeze({
  firstUp: "P1614",
  highest: "P1616",
  gainTop: "P1616",
  sameHeightFirst: "P1615",
  turnover: "P0177",
  weakToStrong: "P0773",
  assist: "P1206",
  assisted: "P1206",
  cutIn: "P0803",
  cutOut: "P0687",
  broke: "P0403",
  pullback: "P0431",
  survivor: "P0083",
  weeded: "P1175",
  limitDown: "P1175",
  apart: "P1277",
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const number = (value) => (finite(value) ? value : null);
const cents = (price) => Math.round(price * 100);
const limitDownCents = (previous, pct) => Math.round((Math.round(previous * 100) * (100 - pct)) / 100);
const md = (date) => date.slice(5);
/** A pool time (HHMMSS as a number, 93448) as "09:34"; "" when there is none. */
export function hhmm(time) {
  if (!Number.isSafeInteger(time) || time < 0) return "";
  const text = String(time).padStart(6, "0");
  return `${text.slice(0, 2)}:${text.slice(2, 4)}`;
}
const signed = (value) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(Math.round(value * 10) / 10).toFixed(1)}%`;
const boards = (streak) => (streak === 1 ? "首板" : `${streak} 连板`);

/**
 * The label a role gives: its first piece, up to the first separator (a
 * comma, a bracket, a space…): "前龙头，被卡位" is 前龙头. A piece with a
 * digit or longer than six characters is a note, not a label: "".
 */
export function shortRole(role) {
  const text = typeof role === "string" ? role.trim() : "";
  const head = (text.split(SEPARATOR)[0] ?? "").trim();
  return head && !/\d/.test(head) && [...head].length <= MAX_SHORT ? head : "";
}

/**
 * Whether a label is an identity of the book, other than the defaults.
 * `slotDefault`, when known, is the role a member in that slot gets when
 * nobody set one (a theme's leaders: 龙头, or 领涨 in a theme the agent
 * keeps; its followers: 同题材观察): an answer's identity other than that
 * counts, so 龙头 adopted on a follower, or on a leader of the agent's theme, does.
 */
export const isIdentity = (short, slotDefault = undefined) => {
  if (short === "") return false;
  if (slotDefault !== undefined && ANSWER_IDENTITIES.has(short)) return short !== slotDefault;
  return !DEFAULT_ROLES.includes(short) && IDENTITY_WORDS.some((word) => short.includes(word));
};

/**
 * How a label looks: "solid" (总龙, and the plain 龙头 of a theme without
 * identities), "line" (any other identity with 龙 in it that is not a former
 * one, 前…: 补涨龙), or "plain".
 */
export function roleTone(short) {
  if (short === "总龙" || short === "龙头") return "solid";
  return short.includes("龙") && !short.startsWith("前") ? "line" : "plain";
}

/**
 * Whether any of a theme's members carries an identity of the book, not only
 * the defaults or notes. A member may say its slot's default (`slotDefault`).
 */
export const hasIdentities = (members) => members.some((member) => isIdentity(shortRole(member.role), member.slotDefault));

// The daily bars with a price, in their order.
const pricedBars = (bars) => bars.filter((bar) => typeof bar?.date === "string" && finite(bar.close) && bar.close > 0);

/**
 * The rise in % from the last close before `since` to `close`; null without
 * either. `bars`: the stock's daily bars, { date, close }, oldest first.
 */
export function gainSince({ bars = [], since = null, close = null }) {
  if (typeof since !== "string" || !finite(close)) return null;
  const base = pricedBars(bars).findLast((bar) => bar.date < since)?.close ?? null;
  return base === null ? null : (close / base - 1) * 100;
}

/**
 * One stock's days, oldest first, from LEAD_DAYS before the window to its
 * last date (today). Each: { date, known, sealed, streak, one, touched, down,
 * downIntraday, first, last, broken, change, volume, previousVolume, inWindow,
 * since, gain }: `gain` the rise in % from the close before `since` (the
 * theme's ignition day, an option) to this day's close (today: to the last
 * price); null without an ignition day, before it, or with no close before it.
 *
 * - `dates`: the window, oldest first; the last one is today.
 * - `bars`: the stock's daily bars, { date, close, volumeShares }, oldest first.
 * - `records`: Map date -> day record (role-days.mjs).
 * - `quote`: today's quote, or null. A cent of slack is left at both limits,
 *   for the rounding of forward-adjusted bars; with `exact: true` on the quote
 *   (a closed day's raw close) there is none.
 * - `poolEntry`: today's limit-up pool entry
 *   ({ streak, brokenCount, firstSealTime, lastSealTime, boardType }), or
 *   undefined when it is not sealed, or null when there is no pool for today.
 */
export function daysOf(symbol, { dates, bars = [], records = new Map(), quote = null, poolEntry = null, since = null }) {
  const today = dates.at(-1);
  const pct = limitPercent(symbol);
  const byDate = new Map();
  const usable = pricedBars(bars);
  usable.forEach((bar, i) => byDate.set(bar.date, { bar, previous: usable[i - 1] ?? null }));
  const window = new Set(dates);
  const before = usable.map((bar) => bar.date).filter((date) => date < dates[0]).slice(-LEAD_DAYS);
  const all = [...new Set([...before, ...dates])].sort();

  const days = [];
  for (const date of all) {
    const record = records.get(date) ?? null;
    const isToday = date === today;
    const live = Boolean(isToday && quote && finite(quote.last) && finite(quote.previousClose) && quote.last > 0 && quote.previousClose > 0);
    const slack = live && quote.exact === true ? 0 : 1;
    const daily = byDate.get(date);
    const close = live ? quote.last : daily?.bar.close ?? null;
    const previousClose = live ? quote.previousClose : daily?.previous?.close ?? null;
    const priced = finite(close) && finite(previousClose) && previousClose > 0;
    const up = priced ? limitUpCents(previousClose, pct) : null;
    const downAt = priced ? limitDownCents(previousClose, pct) : null;
    const entry = isToday && poolEntry !== null ? poolEntry : record?.up?.[symbol];
    const sealed = Boolean(entry) || (priced && cents(close) >= up - slack);
    const touched = !sealed && (Boolean(record?.broken?.includes(symbol)) || Boolean(live && finite(quote.high) && cents(quote.high) >= up - slack));
    const down = !sealed && (Boolean(record?.down?.includes(symbol)) || (priced && cents(close) <= downAt + slack));
    const downIntraday = !down && Boolean(live && finite(quote.low) && cents(quote.low) <= downAt + slack);
    const flat = (value) => finite(value) && cents(value) === up;
    const one = sealed && (entry?.boardType === "一字板" || entry?.t === "一字板" ||
      Boolean(live && flat(quote.open) && flat(quote.high) && flat(quote.low)));
    const volume = live ? (finite(quote.volumeShares) ? quote.volumeShares : null) : daily?.bar.volumeShares ?? null;
    days.push({
      date,
      inWindow: window.has(date),
      known: priced || Boolean(record) || Boolean(entry),
      sealed,
      one,
      touched,
      down,
      downIntraday,
      first: entry?.firstSealTime ?? entry?.f ?? null,
      last: entry?.lastSealTime ?? entry?.l ?? null,
      broken: entry ? (entry.brokenCount ?? entry.b ?? null) : null,
      sourceStreak: entry?.streak ?? entry?.s ?? null,
      boardType: typeof (entry?.boardType ?? entry?.t) === "string" ? entry.boardType ?? entry.t : null,
      change: priced ? (close / previousClose - 1) * 100 : null,
      close: finite(close) && close > 0 ? close : null,
      previousClose: finite(previousClose) && previousClose > 0 ? previousClose : null,
      turnover: number(entry?.turnoverPercent ?? entry?.o),
      seal: number(entry?.sealAmount ?? entry?.a),
      volume: finite(volume) ? volume : null,
      previousVolume: isToday && live ? usable.find((bar) => bar.date === dates.at(-2))?.volumeShares ?? null : daily?.previous?.volumeShares ?? null,
    });
  }
  // Consecutive sealed closes. The first day read takes the pool's own count,
  // and the day before it, not read, one board fewer (a stock just added to a
  // list has no daily closes yet: its fourth board had three before it).
  // And the gain since the theme's ignition day: from the close before it.
  days.forEach((day, i) => {
    const prior = days[i - 1];
    day.streak = !day.sealed ? 0 : prior ? (prior.sealed ? prior.streak + 1 : 1) : day.sourceStreak ?? 1;
    day.previousStreak = prior ? prior.streak : day.sealed ? day.streak - 1 : 0;
    day.previousLast = prior?.sealed ? prior.last : null;
    day.gain = since !== null && day.date >= since ? gainSince({ bars: usable, since, close: day.close }) : null;
    day.since = day.gain === null ? null : since;
  });
  return days.filter((day) => day.inWindow);
}

/** An event's Chinese name to its kind; the kind is what an id is built from. */
export const EVENT_KINDS = Object.freeze({
  涨幅第一: "gainTop", 身位最高: "highest", 同身位最早: "sameHeightFirst", 最先上板: "firstUp", 首板: "firstBoard",
  大跌还能板: "sealedInDrop", 换手回封: "turnover", 弱转强: "weakToStrong", 活口: "survivor", 卡位: "cutIn",
  被卡位: "cutOut", 助攻: "assist", 有助攻: "assisted", 被淘汰: "weeded", 断板: "broke", 跌停: "limitDown",
  盘中跌停: "limitDownIntraday", 分离: "apart",
});

/** A day as one cell of the track: { k: "up" | "one" | "touch" | "down" | "none" | "gap", n? }. */
export function cellOf(day) {
  if (day.sealed) return { k: day.one ? "one" : "up", n: day.streak };
  if (day.touched) return { k: "touch" };
  if (day.down) return { k: "down" };
  return { k: day.known ? "none" : "gap" };
}

/**
 * Today's facts in one line: a board today with its time and breaks (or 一字);
 * otherwise the latest fact: a broken run, a close or a dip to the
 * limit-down, a touch that did not hold, how long since the last board.
 * `live` while the session is open: a run is "not sealed yet", not broken.
 */
export function evidenceOf(days, { live = false } = {}) {
  const today = days.at(-1);
  if (!today?.known) return "";
  const yesterday = days.at(-2);
  if (today.sealed) {
    const head = boards(today.streak);
    if (today.one) return `${head}，今天一字`;
    const first = hhmm(today.first);
    if (!first) return head;
    return today.broken > 0 ? `${head}，${first} 首封，炸 ${today.broken} 次` : `${head}，${first} 封板`;
  }
  let runEnd = -1;
  for (let i = days.length - 2; i >= 0; i--) if (days[i].sealed) { runEnd = i; break; }
  const run = runEnd >= 0 ? days[runEnd] : null;
  // The first day after a run of two or more that did not seal.
  let breakDay = null;
  for (let i = 1; i < days.length; i++) if (!days[i].sealed && days[i - 1].streak >= 2) breakDay = days[i];
  if (today.down) return breakDay && breakDay !== today ? `${md(breakDay.date)} 断板，今天跌停` : "今天跌停";
  if (today.downIntraday) return run ? `${run.streak >= 2 ? boards(run.streak) : `${md(run.date)} 首板`}后，今天盘中跌停过` : "今天盘中跌停过";
  if (yesterday?.sealed) {
    if (live) return `${boards(yesterday.streak)}，今天还没封板`;
    return `${boards(yesterday.streak)}后今天${today.touched ? "炸板" : "断板"}`;
  }
  if (today.touched) return live ? "今天碰过板，还没封住" : "今天碰板没封住";
  if (run) return `${boards(run.streak)}后第 ${days.length - 1 - runEnd} 天`;
  return "";
}

/**
 * A theme's limit-ups off its list, by date: Map date -> [{ member: { symbol,
 * name, outside: true }, day }], for the dates whose record carries the
 * source's reasons (role-days.mjs). A stock is the theme's on a day when its
 * reason of that day has one of the theme's `words`, or when it was the
 * theme's the day before and sealed again. A day lists those that sealed
 * (their run counted over the records, day by day; the first record read
 * takes the pool's own count) and those of the day before that did not seal
 * again (touched: in the day's 炸板 pool). A theme without words, and a date
 * without reasons, have no entry: such a day is compared within the list.
 *
 * `listed`: the codes on the theme's list; `dates`: the window, oldest first;
 * `records`: Map date -> day record.
 */
export function outsideOf({ listed, words, dates, records }) {
  const out = new Map();
  const wanted = (Array.isArray(words) ? words : []).filter((word) => typeof word === "string" && word !== "");
  if (!wanted.length) return out;
  const isTheirs = (reason) => typeof reason === "string" && wanted.some((word) => reason.includes(word));
  let runs = null; // every code sealed the day before -> its run, or null when that day was not read
  let theirs = null; // the theme's off the list that sealed the day before -> { name, streak }
  for (const date of dates) {
    const record = records.get(date);
    if (!record) { runs = null; theirs = null; continue; }
    const nowRuns = new Map();
    for (const [symbol, entry] of Object.entries(record.up))
      nowRuns.set(symbol, runs ? (runs.get(symbol) ?? 0) + 1 : Number.isSafeInteger(entry?.s) && entry.s > 0 ? entry.s : 1);
    runs = nowRuns;
    if (record.reasons !== true) { theirs = null; continue; }
    const rows = [];
    const nowTheirs = new Map();
    for (const [symbol, entry] of Object.entries(record.up)) {
      if (listed.has(symbol) || !(isTheirs(entry?.r) || theirs?.has(symbol))) continue;
      const streak = nowRuns.get(symbol);
      const name = typeof entry?.n === "string" && entry.n ? entry.n : theirs?.get(symbol)?.name ?? symbol;
      nowTheirs.set(symbol, { name, streak });
      rows.push({
        member: { symbol, name, outside: true },
        day: {
          sealed: true, streak, previousStreak: streak - 1, one: entry?.t === "一字板", touched: false,
          first: Number.isSafeInteger(entry?.f) ? entry.f : null, last: Number.isSafeInteger(entry?.l) ? entry.l : null,
          broken: Number.isSafeInteger(entry?.b) ? entry.b : 0,
          boardType: typeof entry?.t === "string" ? entry.t : null,
        },
      });
    }
    for (const [symbol, { name, streak }] of theirs ?? []) {
      if (nowTheirs.has(symbol) || listed.has(symbol)) continue;
      rows.push({
        member: { symbol, name, outside: true },
        day: { sealed: false, streak: 0, previousStreak: streak, one: false, touched: record.broken.includes(symbol), first: null, last: null, broken: null, boardType: null },
      });
    }
    theirs = nowTheirs;
    out.set(date, rows);
  }
  return out;
}

/**
 * The events of a theme's members over the window, by member, each
 * { name, date, fact, para }: what the days make certain, alone or against
 * the theme's other limit-ups of the day.
 *
 * `members`: [{ symbol, name, short, days }] in the theme's order;
 * `records`: Map date -> day record, for the market's counts of a day;
 * `stages`: Map date -> the stage the mode tab closed that day with;
 * `outside`: Map date -> the theme's limit-ups off the list that day
 * (outsideOf); a date it does not have is compared within the list only.
 * The dragon (总龙) is the member whose identity is 总龙, if any; with
 * `dragonOf(date) -> symbol | null` it is that day's member of that symbol
 * instead (助攻, 有助攻 and 分离 are counted by it).
 */
export function eventsOf(members, { records = new Map(), live = false, stages = new Map(), outside = new Map(), dragonOf = null } = {}) {
  const out = new Map(members.map((member) => [member.symbol, []]));
  const add = (symbol, date, name, fact, key) => {
    const kind = EVENT_KINDS[name];
    if (!kind) throw new Error(`eventsOf: unknown event name ${name}`);
    const list = out.get(symbol);
    // A stock has one event of a kind a day.
    if (list.some((event) => event.date === date && event.kind === kind)) return;
    list.push({ name, kind, id: `${date}|${symbol}|${kind}`, date, fact, para: key ? PARAGRAPHS[key] : "" });
  };
  const owned = members.find((member) => member.short === "总龙") ?? null;
  const dragonOn = (date) => {
    if (typeof dragonOf !== "function") return owned;
    const symbol = dragonOf(date);
    return (symbol && members.find((member) => member.symbol === symbol)) ?? null;
  };
  const dates = members[0]?.days.map((day) => day.date) ?? [];
  const today = dates.at(-1);
  // Who of the list had risen most since the ignition day, the day before.
  let ahead = null;

  dates.forEach((date, at) => {
    const record = records.get(date);
    const totals = record?.totals ?? null;
    const on = members.map((member) => ({ member, day: member.days[at] })).filter(({ day }) => day?.date === date);
    // The theme's limit-ups off the list that day, and those of the day
    // before that did not seal again: they are compared with, never listed.
    const whole = outside.has(date);
    const off = whole ? outside.get(date) : [];
    const all = [...on, ...off];
    const scope = whole ? "同题材" : "名单里";
    const named = ({ member }) => (member.outside ? `${member.name}（名单外）` : member.name);
    const sealed = all.filter(({ day }) => day.sealed);
    const timed = (list) => list.filter(({ day }) => Number.isSafeInteger(day.first)).sort((a, b) => a.day.first - b.day.first);
    // The one that sealed strictly before the others: a tie (two 一字) has no first.
    const firstOf = (list) => (list.length >= 2 && list[0].day.first < list[1].day.first ? list[0].member : null);
    const promoted = sealed.filter(({ day }) => day.streak >= 2);
    // With the theme's limit-ups off the list counted in, how many are the list's.
    const ofList = (list) => (whole ? `（名单里 ${list.filter(({ member }) => !member.outside).length} 只）` : "");
    const settled = !(live && date === today);
    const dragon = dragonOn(date);
    // 涨幅第一: the member that has risen most since the ignition day, on
    // the day it takes that place (the first day told apart says who holds it).
    const risen = on.filter(({ day }) => finite(day.gain)).sort((a, b) => b.day.gain - a.day.gain);
    if (settled && risen.length >= 2 && risen[0].day.gain > risen[1].day.gain) {
      const { member, day } = risen[0];
      if (member !== ahead) {
        const passed = ahead && risen.find((row) => row.member === ahead);
        add(member.symbol, date, "涨幅第一", `${md(day.since)} 起爆以来 ${signed(day.gain)}，名单里最大${passed ? `；超过${ahead.name}（${signed(passed.day.gain)}）` : ""}`, "gainTop");
      }
      ahead = member;
    }
    // Who leads the day: height first, then time. Of the highest boards the
    // one alone, or the one that sealed first, is 身位最高 (最先上板 on a
    // day of first boards only); the first to seal at a lower height that
    // several share is 同身位最早. A tie in time leads nobody.
    const byHeight = new Map();
    for (const row of sealed) byHeight.set(row.day.streak, [...(byHeight.get(row.day.streak) ?? []), row]);
    const top = Math.max(0, ...byHeight.keys());
    const lead = new Map();
    for (const [streak, rows] of byHeight) {
      if (rows.length === 1) {
        if (streak === top && sealed.length >= 2)
          lead.set(rows[0].member, { name: "身位最高", tail: `${scope} ${sealed.length} 只涨停里身位最高${ofList(sealed)}`, key: "highest" });
        continue;
      }
      const first = firstOf(timed(rows));
      if (!first) continue;
      if (streak !== top) lead.set(first, { name: "同身位最早", tail: `${scope}同是${streak === 1 ? "首板" : ` ${streak} 板`}的 ${rows.length} 只里最早${ofList(rows)}`, key: "sameHeightFirst" });
      else if (streak === 1) lead.set(first, { name: "最先上板", tail: `${scope}首板 ${rows.length} 只里最早${ofList(rows)}`, key: "firstUp" });
      else lead.set(first, { name: "身位最高", tail: `${scope}身位最高的 ${rows.length} 只里最早封板${ofList(rows)}`, key: "highest" });
    }

    for (const { member, day } of on) {
      const { symbol } = member;
      const time = hhmm(day.first);
      const led = lead.get(member);
      if (led) {
        const head = day.streak === 1
          ? `首板${day.one ? "一字" : time ? ` ${time} 封板${day.broken > 0 ? `，炸 ${day.broken} 次` : "，一次封死"}` : ""}`
          : `${day.streak} 板${day.one ? "一字" : time ? ` ${time} 封板` : ""}`;
        add(symbol, date, led.name, `${head}；${led.tail}`, led.key);
      } else if (day.sealed && day.streak === 1) {
        if (day.one) add(symbol, date, "首板", "一字", null);
        else if (time) add(symbol, date, "首板", `${time} 封板${day.broken > 0 ? `，炸 ${day.broken} 次${hhmm(day.last) ? `，${hhmm(day.last)} 封住` : ""}` : ""}`, null);
        else add(symbol, date, "首板", "收在涨停", null);
      }
      if (day.sealed && totals && totals.down > totals.up)
        add(symbol, date, "大跌还能板", `全场 ${totals.up} 家涨停、${totals.down} 家跌停，它${day.one ? "一字" : time ? ` ${time} 封板` : "封板"}；只算活下来`, null);
      if (day.sealed && day.streak >= 2 && day.broken > 0 && settled && finite(day.volume) && finite(day.previousVolume) && day.previousVolume > 0 &&
          day.volume >= day.previousVolume * HEAVY_VOLUME)
        add(symbol, date, "换手回封", `${day.streak} 板炸 ${day.broken} 次${hhmm(day.last) ? `，${hhmm(day.last)} 封回` : ""}；量是前一天的 ${Math.round((day.volume / day.previousVolume) * 10) / 10} 倍`, "turnover");
      // A 一字 has no intraday to turn strong in.
      if (day.sealed && !day.one && day.streak >= 2 && Number.isSafeInteger(day.first) && Number.isSafeInteger(day.previousLast) && day.first < day.previousLast)
        add(symbol, date, "弱转强", `${day.streak} 板首封 ${time}，前一天最后封板是 ${hhmm(day.previousLast)}`, "weakToStrong");
      if (day.sealed && day.streak >= 2 && promoted.length === 1 && totals && totals.down >= MANY_DOWN &&
          all.some(({ member: other, day: d }) => other !== member && d.previousStreak >= 1 && !d.sealed))
        add(symbol, date, "活口", `${time ? `${time} 封板，` : ""}${scope}唯一晋级 ${day.streak} 板；全场 ${totals.down} 家跌停`, "survivor");
    }

    // 卡位: a member reaches three boards or more while one at least as high
    // the day before fails the same day. One without a board the day before
    // had no run to lose, whatever the cutter's count says.
    // A stock off the list can cut in on a member, or be cut out by one;
    // only members get the event.
    // The one cut out gets one event that names everyone who cut in that day.
    const cutBy = new Map();
    for (const one of promoted) {
      const { member, day } = one;
      if (day.streak < 3) continue;
      const beaten = all.filter(({ member: other, day: d }) => other !== member && !d.sealed && d.previousStreak >= 1 && d.previousStreak >= day.previousStreak);
      if (!beaten.length) continue;
      if (!member.outside)
        add(member.symbol, date, "卡位", `${day.streak} 板${hhmm(day.last) ? ` ${hhmm(day.last)} ` : ""}封住；${beaten.map(named).join("、")}同一天断板`, "cutIn");
      for (const loser of beaten) if (!loser.member.outside) cutBy.set(loser, [...(cutBy.get(loser) ?? []), one]);
    }
    for (const [{ member: other, day: d }, cutters] of cutBy)
      add(other.symbol, date, "被卡位", `${d.previousStreak} 连板后断板${d.touched ? "，碰过板没封住" : ""}；${cutters.map((one) => `${named(one)}封住 ${one.day.streak} 板`).join("、")}`, "cutOut");

    // 助攻: sealed while the dragon was broken open (after its first seal,
    // before its last).
    const dragonDay = dragon && on.find(({ member }) => member === dragon)?.day;
    if (dragonDay?.sealed && dragonDay.broken > 0 && Number.isSafeInteger(dragonDay.first) && Number.isSafeInteger(dragonDay.last)) {
      const helpers = sealed.filter(({ member, day }) => member !== dragon && Number.isSafeInteger(day.first) &&
        day.first > dragonDay.first && day.first < dragonDay.last);
      for (const { member, day } of helpers.filter(({ member }) => !member.outside))
        add(member.symbol, date, "助攻", `${hhmm(day.first)} 封板，在${dragon.name}封回（${hhmm(dragonDay.last)}）之前${day.broken > 0 ? `；自己也炸过 ${day.broken} 次` : ""}`, "assist");
      if (helpers.length)
        add(dragon.symbol, date, "有助攻", `炸 ${dragonDay.broken} 次；${helpers.map(named).join("、")}先封板，它 ${hhmm(dragonDay.last)} 才封回`, "assisted");
    }

    for (const { member, day } of on) {
      const { symbol } = member;
      // 去弱留强: of two or more at the same height the day before, all the
      // others sealed and this one touched the limit and fell back.
      const peers = on.filter(({ member: other, day: d }) => other !== member && day.previousStreak >= 1 && d.previousStreak === day.previousStreak);
      const weeded = !day.sealed && day.touched && peers.length >= 2 && peers.every(({ day: d }) => d.sealed);
      if (weeded) add(symbol, date, "被淘汰", `同批 ${peers.length + 1} 只 ${boards(day.previousStreak)}，只有它碰板没封住`, "weeded");
      const cut = out.get(symbol).some((event) => event.date === date && event.name === "被卡位");
      if (!day.sealed && day.previousStreak >= 2 && !cut && !weeded && settled) {
        const how = day.touched ? "碰过板没封住" : day.known && (records.has(date) || date === today) ? "全天没碰板" : "";
        // Pullback or retreat first: the book's "switch direction" is for 退潮 only.
        const stage = stages.get(date);
        const read = stage === "退潮" ? "；模式栏那天判退潮" : stage ? `；模式栏那天判${stage}，不是退潮` : "；那天的阶段没有记下来，先分回踩还是退潮";
        add(symbol, date, "断板", `${day.previousStreak} 连板后断板${how ? `，${how}` : ""}${finite(day.change) ? `，收 ${signed(day.change)}` : ""}${read}`,
          stage === "退潮" ? "broke" : stage === "回踩" ? "pullback" : null);
      }
      if (day.down && settled) add(symbol, date, "跌停", "收在跌停", "limitDown");
      else if (day.downIntraday) add(symbol, date, "盘中跌停", `最低到跌停价${finite(day.change) ? `，${live && date === today ? "现在" : "收"} ${signed(day.change)}` : ""}`, null);
      // 分离: a 龙, not on the day its own run broke, that rises while the rest
      // of the list has no board and mostly falls.
      if ((roleTone(member.short) !== "plain" || member === dragon) && !day.sealed && day.previousStreak === 0 && finite(day.change) && day.change > 0 && settled) {
        const others = on.filter(({ member: other }) => other !== member);
        const priced = others.filter(({ day: d }) => finite(d.change));
        const downs = others.filter(({ day: d }) => d.down).map(({ member: m }) => m.name);
        if (others.length >= 2 && !others.some(({ day: d }) => d.sealed) && priced.length >= 2 &&
            priced.filter(({ day: d }) => d.change < 0).length * 2 > priced.length)
          add(symbol, date, "分离", `名单里别的没有涨停${downs.length ? `、${downs.join("、")}跌停` : ""}，它收 ${signed(day.change)}`, "apart");
      }
    }
  });
  return out;
}

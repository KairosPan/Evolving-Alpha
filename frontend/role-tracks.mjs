// Identities (身份), tracks (轨迹) and histories (来历) of a theme's stocks.
// Pure: no I/O, no clock. The owner (or a review) writes each stock's
// identity into its role; this module only shortens it for the label and lays
// out the market's evidence beside it: what each of the last trading days was
// for the stock (a board and its count, a 一字, a touch that did not hold, a
// close at the limit-down, or nothing), one line of today's facts, and the
// events the days add up to, each with the book's paragraph. It never decides
// or changes an identity.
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
const IDENTITY_WORDS = ["龙", "中军", "前排", "后排", "助攻", "跟风", "容量", "补涨", "卡位", "套利"];
const MAX_SHORT = 6;
const SEPARATOR = /[，,；;。.（(：:、\s/|]/;
// Days before the window read only to count a board run that began earlier.
const LEAD_DAYS = 25;
// Volume against the day before that counts as 放量.
const HEAVY_VOLUME = 2;
// A market day with at least this many limit-downs makes a lone promotion a 活口.
const MANY_DOWN = 10;

/** The paragraph of 《轮回》 each event points to. */
export const PARAGRAPHS = Object.freeze({
  firstUp: "P1614",
  firstPromoted: "P1248",
  iceBoard: "P0174",
  turnover: "P0177",
  weakToStrong: "P0773",
  assist: "P1206",
  assisted: "P1206",
  cutIn: "P0803",
  cutOut: "P0687",
  broke: "P0403",
  survivor: "P0083",
  weeded: "P1175",
  limitDown: "P1175",
  apart: "P1277",
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);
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

/** Whether a label is an identity of the book, other than the defaults. */
export const isIdentity = (short) =>
  short !== "" && !DEFAULT_ROLES.includes(short) && IDENTITY_WORDS.some((word) => short.includes(word));

/**
 * How a label looks: "solid" (总龙, and the plain 龙头 of a theme without
 * identities), "line" (any other identity with 龙 in it that is not a former
 * one, 前…: 补涨龙), or "plain".
 */
export function roleTone(short) {
  if (short === "总龙" || short === "龙头") return "solid";
  return short.includes("龙") && !short.startsWith("前") ? "line" : "plain";
}

/** Whether any of a theme's members carries an identity of the book, not only the defaults or notes. */
export const hasIdentities = (members) => members.some((member) => isIdentity(shortRole(member.role)));

/**
 * One stock's days, oldest first, from LEAD_DAYS before the window to its
 * last date (today). Each: { date, known, sealed, streak, one, touched, down,
 * downIntraday, first, last, broken, change, volume, previousVolume, inWindow }.
 *
 * - `dates`: the window, oldest first; the last one is today.
 * - `bars`: the stock's daily bars, { date, close, volumeShares }, oldest first.
 * - `records`: Map date -> day record (role-days.mjs).
 * - `quote`: today's quote, or null; `poolEntry`: today's limit-up pool entry
 *   ({ streak, brokenCount, firstSealTime, lastSealTime, boardType }), or
 *   undefined when it is not sealed, or null when there is no pool for today.
 */
export function daysOf(symbol, { dates, bars = [], records = new Map(), quote = null, poolEntry = null }) {
  const today = dates.at(-1);
  const pct = limitPercent(symbol);
  const byDate = new Map();
  const usable = bars.filter((bar) => typeof bar?.date === "string" && finite(bar.close) && bar.close > 0);
  usable.forEach((bar, i) => byDate.set(bar.date, { bar, previous: usable[i - 1] ?? null }));
  const window = new Set(dates);
  const before = usable.map((bar) => bar.date).filter((date) => date < dates[0]).slice(-LEAD_DAYS);
  const all = [...new Set([...before, ...dates])].sort();

  const days = [];
  for (const date of all) {
    const record = records.get(date) ?? null;
    const isToday = date === today;
    const live = Boolean(isToday && quote && finite(quote.last) && finite(quote.previousClose) && quote.last > 0 && quote.previousClose > 0);
    const daily = byDate.get(date);
    const close = live ? quote.last : daily?.bar.close ?? null;
    const previousClose = live ? quote.previousClose : daily?.previous?.close ?? null;
    const priced = finite(close) && finite(previousClose) && previousClose > 0;
    const up = priced ? limitUpCents(previousClose, pct) : null;
    const downAt = priced ? limitDownCents(previousClose, pct) : null;
    const entry = isToday && poolEntry !== null ? poolEntry : record?.up?.[symbol];
    const sealed = Boolean(entry) || (priced && cents(close) >= up - 1);
    const touched = !sealed && (Boolean(record?.broken?.includes(symbol)) || Boolean(live && finite(quote.high) && cents(quote.high) >= up - 1));
    const down = !sealed && (Boolean(record?.down?.includes(symbol)) || (priced && cents(close) <= downAt + 1));
    const downIntraday = !down && Boolean(live && finite(quote.low) && cents(quote.low) <= downAt + 1);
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
      change: priced ? (close / previousClose - 1) * 100 : null,
      volume: finite(volume) ? volume : null,
      previousVolume: isToday && live ? usable.find((bar) => bar.date === dates.at(-2))?.volumeShares ?? null : daily?.previous?.volumeShares ?? null,
    });
  }
  // Consecutive sealed closes. The first day read takes the pool's own count.
  days.forEach((day, i) => {
    const prior = days[i - 1];
    day.streak = !day.sealed ? 0 : prior ? (prior.sealed ? prior.streak + 1 : 1) : day.sourceStreak ?? 1;
    day.previousStreak = prior?.streak ?? 0;
    day.previousLast = prior?.sealed ? prior.last : null;
  });
  return days.filter((day) => day.inWindow);
}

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
 * The events of a theme's members over the window, by member, each
 * { name, date, fact, para }: what the days make certain, alone or against
 * the other members of the list (never against stocks outside it).
 *
 * `members`: [{ symbol, name, short, days }] in the theme's order;
 * `records`: Map date -> day record, for the market's counts of a day.
 * The dragon (总龙) is the member whose identity is 总龙, if any.
 */
export function eventsOf(members, { records = new Map(), live = false } = {}) {
  const out = new Map(members.map((member) => [member.symbol, []]));
  const add = (symbol, date, name, fact, key) => out.get(symbol).push({ name, date, fact, para: key ? PARAGRAPHS[key] : "" });
  const dragon = members.find((member) => member.short === "总龙") ?? null;
  const dates = members[0]?.days.map((day) => day.date) ?? [];
  const today = dates.at(-1);

  dates.forEach((date, at) => {
    const record = records.get(date);
    const totals = record?.totals ?? null;
    const on = members.map((member) => ({ member, day: member.days[at] })).filter(({ day }) => day?.date === date);
    const sealed = on.filter(({ day }) => day.sealed);
    const timed = (list) => list.filter(({ day }) => Number.isSafeInteger(day.first)).sort((a, b) => a.day.first - b.day.first);
    // The one that sealed strictly before the others: a tie (two 一字) has no first.
    const firstOf = (list) => (list.length >= 2 && list[0].day.first < list[1].day.first ? list[0].member : null);
    const firstBoards = timed(sealed.filter(({ day }) => day.streak === 1));
    const promoted = sealed.filter(({ day }) => day.streak >= 2);
    const promotedTimed = timed(promoted);
    const settled = !(live && date === today);

    for (const { member, day } of on) {
      const { symbol } = member;
      const time = hhmm(day.first);
      if (day.sealed && day.streak === 1) {
        if (firstOf(firstBoards) === member)
          add(symbol, date, "最先上板", `首板 ${time} 封板${day.broken > 0 ? `，炸 ${day.broken} 次` : "，一次封死"}；名单里 ${sealed.length} 只涨停，它第一个`, "firstUp");
        else if (day.one) add(symbol, date, "首板", "一字", null);
        else if (time) add(symbol, date, "首板", `${time} 封板${day.broken > 0 ? `，炸 ${day.broken} 次${hhmm(day.last) ? `，${hhmm(day.last)} 封住` : ""}` : ""}`, null);
        else add(symbol, date, "首板", "收在涨停", null);
      }
      if (day.sealed && day.streak >= 2 && firstOf(promotedTimed) === member)
        add(symbol, date, "最先晋级", `${day.streak} 板 ${time} 封板；名单里晋级的 ${promoted.length} 只里第一个`, "firstPromoted");
      if (day.sealed && totals && totals.down > totals.up)
        add(symbol, date, "冰点板", `全场 ${totals.up} 家涨停、${totals.down} 家跌停，它${day.one ? "一字" : time ? ` ${time} 封板` : "封板"}`, "iceBoard");
      if (day.sealed && day.streak >= 2 && day.broken > 0 && settled && finite(day.volume) && finite(day.previousVolume) && day.previousVolume > 0 &&
          day.volume >= day.previousVolume * HEAVY_VOLUME)
        add(symbol, date, "换手回封", `${day.streak} 板炸 ${day.broken} 次${hhmm(day.last) ? `，${hhmm(day.last)} 封回` : ""}；量是前一天的 ${Math.round((day.volume / day.previousVolume) * 10) / 10} 倍`, "turnover");
      // A 一字 has no intraday to turn strong in.
      if (day.sealed && !day.one && day.streak >= 2 && Number.isSafeInteger(day.first) && Number.isSafeInteger(day.previousLast) && day.first < day.previousLast)
        add(symbol, date, "弱转强", `${day.streak} 板首封 ${time}，前一天最后封板是 ${hhmm(day.previousLast)}`, "weakToStrong");
      if (day.sealed && day.streak >= 2 && promoted.length === 1 && totals && totals.down >= MANY_DOWN &&
          on.some(({ member: other, day: d }) => other !== member && d.previousStreak >= 1 && !d.sealed))
        add(symbol, date, "活口", `${time ? `${time} 封板，` : ""}名单里唯一晋级 ${day.streak} 板；全场 ${totals.down} 家跌停`, "survivor");
    }

    // 卡位: a member reaches three boards or more while one at least as high
    // the day before fails the same day.
    for (const { member, day } of promoted) {
      if (day.streak < 3) continue;
      const beaten = on.filter(({ member: other, day: d }) => other !== member && !d.sealed && d.previousStreak >= day.previousStreak);
      if (!beaten.length) continue;
      add(member.symbol, date, "卡位", `${day.streak} 板${hhmm(day.last) ? ` ${hhmm(day.last)} ` : ""}封住；${beaten.map(({ member: m }) => m.name).join("、")}同一天断板`, "cutIn");
      for (const { member: other, day: d } of beaten)
        add(other.symbol, date, "被卡位", `${d.previousStreak} 连板后断板${d.touched ? "，碰过板没封住" : ""}；${member.name}封住 ${day.streak} 板`, "cutOut");
    }

    // 助攻: sealed while the dragon was broken open (after its first seal,
    // before its last).
    const dragonDay = dragon && on.find(({ member }) => member === dragon)?.day;
    if (dragonDay?.sealed && dragonDay.broken > 0 && Number.isSafeInteger(dragonDay.first) && Number.isSafeInteger(dragonDay.last)) {
      const helpers = sealed.filter(({ member, day }) => member !== dragon && Number.isSafeInteger(day.first) &&
        day.first > dragonDay.first && day.first < dragonDay.last);
      for (const { member, day } of helpers)
        add(member.symbol, date, "助攻", `${hhmm(day.first)} 封板，在${dragon.name}封回（${hhmm(dragonDay.last)}）之前${day.broken > 0 ? `；自己也炸过 ${day.broken} 次` : ""}`, "assist");
      if (helpers.length)
        add(dragon.symbol, date, "有助攻", `炸 ${dragonDay.broken} 次；${helpers.map(({ member }) => member.name).join("、")}先封板，它 ${hhmm(dragonDay.last)} 才封回`, "assisted");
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
        add(symbol, date, "断板", `${day.previousStreak} 连板后断板${how ? `，${how}` : ""}${finite(day.change) ? `，收 ${signed(day.change)}` : ""}`, "broke");
      }
      if (day.down && settled) add(symbol, date, "跌停", "收在跌停", "limitDown");
      else if (day.downIntraday) add(symbol, date, "盘中跌停", `最低到跌停价${finite(day.change) ? `，${live && date === today ? "现在" : "收"} ${signed(day.change)}` : ""}`, null);
      // 分离: a 龙, not on the day its own run broke, that rises while the rest
      // of the list has no board and mostly falls.
      if (roleTone(member.short) !== "plain" && !day.sealed && day.previousStreak === 0 && finite(day.change) && day.change > 0 && settled) {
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

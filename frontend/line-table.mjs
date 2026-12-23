// The day-by-day board table of a theme: which stocks are its columns, what each
// day was for each of them, and the alerts of the session. Pure functions.
import { isIdentity, roleTone } from "./role-tracks.mjs";

export const MAX_COLUMNS = 8;
export const MAX_ROWS = 40;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const BOARD_TYPES = Object.freeze({ T字板: "T字", 换手板: "换手" });

/** The stocks that are the table's columns, in the theme's order; `dragon`, the lead's code, is always one. */
export function columnsOf(members, events = new Map(), dragon = null) {
  const wanted = (member) => isIdentity(member.short) || member.short === "龙头" || member.short === "领涨" ||
    (dragon !== null && member.symbol === dragon) ||
    (events.get(member.symbol) ?? []).some((event) => event.kind === "highest" || event.kind === "gainTop");
  const picked = members.filter(wanted).slice(0, MAX_COLUMNS);
  return picked.length ? picked : members.slice(0, 3);
}

/** One cell: what the day was for one stock. */
export function cellOfTable(day) {
  if (day.sealed) {
    return {
      k: "up", streak: day.streak, first: day.first ?? null, last: day.last ?? null, broken: day.broken ?? null,
      type: day.one ? "一字" : BOARD_TYPES[day.boardType] ?? null, turnover: day.turnover ?? null, seal: day.seal ?? null,
    };
  }
  if (day.touched) return { k: "touch", change: day.change };
  if (day.down) return { k: "down", change: day.change };
  if (!day.known) return { k: "gap" };
  const times = finite(day.volume) && finite(day.previousVolume) && day.previousVolume > 0 ? Math.round((day.volume / day.previousVolume) * 10) / 10 : null;
  return { k: "none", change: day.change, volumeTimes: times };
}

/** The table: one row a day from `from` to today (forty at most), one cell a column. */
export function tableOf({ columns, records = new Map(), from = null, dates }) {
  const start = from ?? dates[0];
  const rows = dates.filter((date) => date >= start).slice(-MAX_ROWS);
  const byDate = columns.map((column) => new Map(column.days.map((day) => [day.date, day])));
  const last = rows.at(-1);
  return {
    from: start,
    rows: rows.map((date) => {
      const totals = records.get(date)?.totals;
      return {
        date,
        marketUp: finite(totals?.up) ? totals.up : null,
        marketDown: finite(totals?.down) ? totals.down : null,
        cells: columns.map((_, i) => (byDate[i].has(date) ? cellOfTable(byDate[i].get(date)) : { k: "gap" })),
      };
    }),
    gains: columns.map((column, i) => {
      const gain = byDate[i].get(last)?.gain;
      return finite(gain) ? { symbol: column.symbol, percent: gain } : null;
    }),
  };
}

const lastTwo = (member) => [member.days.at(-2) ?? null, member.days.at(-1) ?? null];

// `which` picks a member's day: 0 the day before the last, 1 the last, or a function of the member.
const dayPick = (which) => (typeof which === "function" ? which : (member) => lastTwo(member)[which]);

// The member on top by `gain` on one day; null unless there are two
// with a gain and the first is strictly ahead.
function gainTopOf(members, which) {
  const pick = dayPick(which);
  const ranked = members.map((member) => ({ member, gain: pick(member)?.gain })).filter((x) => finite(x.gain)).sort((a, b) => b.gain - a.gain);
  return ranked.length >= 2 && ranked[0].gain > ranked[1].gain ? ranked[0].member : null;
}

// The only sealed member with the most boards on one day; null on a tie.
function highestOf(members, which) {
  const pick = dayPick(which);
  const sealed = members.map((member) => ({ member, streak: pick(member)?.sealed ? pick(member).streak : null })).filter((x) => finite(x.streak));
  const top = Math.max(...sealed.map((x) => x.streak));
  const tops = sealed.filter((x) => x.streak === top);
  return tops.length === 1 ? tops[0].member : null;
}

// A core is told of at the limit-down whatever the owner calls it (the owner,
// 2026-12-23: 大业股份 and 宇树科技, 淘汰 and still the theme's cores). Not the
// labels outside who leads (中军, 容量参照), nor the agent's own 领涨.
const watchedCore = ({ core, short }) => core === true && short !== "领涨" && !/中军|容量/.test(short);

/** The alerts of the session; none when today's quotes are not today's. */
export function alertsOf({ members, live, fresh }) {
  if (!fresh) return [];
  const alerts = [];
  for (const member of members) {
    const dragon = roleTone(member.short) !== "plain";
    if (!dragon && !watchedCore(member)) continue;
    const [yesterday, today] = lastTwo(member);
    if (!yesterday || !today) continue;
    const label = member.short ? `${member.name}（${member.short}）` : member.name;
    if (today.down || today.downIntraday) {
      alerts.push({ kind: "dragonDown", text: `${label}${today.down ? "今天跌停。" : "今天盘中跌停过。"}` });
    } else if (dragon && yesterday.sealed && !today.sealed) {
      alerts.push({ kind: "dragonBroke", text: live ? `${label}昨天 ${yesterday.streak} 板，今天还没封板。` : `${label}今天断板。` });
    }
  }
  const before = gainTopOf(members, 0);
  const now = gainTopOf(members, 1);
  if (before && now && before.symbol !== now.symbol) {
    alerts.push({ kind: "gainTopChanged", text: `起爆以来涨幅第一从${before.name}换成了${now.name}。` });
  }
  const highestBefore = highestOf(members, 0);
  const highestNow = highestOf(members, 1);
  if (highestBefore && highestNow && highestBefore.symbol !== highestNow.symbol && !lastTwo(highestBefore)[1]?.sealed) {
    alerts.push({ kind: "highestChanged", text: `身位最高从${highestBefore.name}换成了${highestNow.name}。` });
  }
  return alerts;
}

// The identities whose fall says the last conclusion no longer holds: a 龙 of
// now (总龙, 龙头, 补涨龙), not a former one.
const isDragonIdentity = (identity) => typeof identity === "string" && identity.includes("龙") && !identity.startsWith("前");
const RERUN = "结论收盘后重出。";

/**
 * The alerts of the session against the line's last conclusion. `answer`: the
 * conclusion as the board shows it ({ day, stocks: [{ symbol, name, identity }] });
 * `members`: the theme's members with their days, today the last. Three kinds:
 * a stock the conclusion calls a 龙 broke its run or hit the limit-down today;
 * the first by gain since the ignition day is another than on the conclusion's
 * day; the highest board is another. None when today's facts are not today's,
 * or the conclusion is of today already.
 */
export function conclusionAlertsOf({ answer, members, live, fresh }) {
  if (!fresh || !answer || typeof answer.day !== "string" || !Array.isArray(answer.stocks)) return [];
  const today = members.map((member) => member.days.at(-1)?.date).filter((date) => typeof date === "string").sort().at(-1);
  if (!today || answer.day >= today) return [];
  const said = `${answer.day.slice(5)} 的结论里`;
  const alerts = [];
  const bySymbol = new Map(members.map((member) => [member.symbol, member]));
  for (const stock of answer.stocks) {
    if (!isDragonIdentity(stock?.identity)) continue;
    const member = bySymbol.get(stock.symbol);
    if (!member) continue;
    const [yesterday, now] = lastTwo(member);
    if (now?.date !== today) continue;
    const name = member.name ?? stock.name;
    let fact = null;
    if (now.down) fact = "今天它跌停。";
    else if (now.downIntraday) fact = "今天它盘中跌停过。";
    else if (yesterday?.sealed && !now.sealed) fact = live ? "今天它还没封板。" : "今天它断板。";
    if (fact) alerts.push({ kind: "conclusionDragon", symbol: member.symbol, text: `${said}${name}是${stock.identity}；${fact}${RERUN}` });
  }
  const onDay = (member) => member.days.find((day) => day.date === answer.day) ?? null;
  const onToday = (member) => (member.days.at(-1)?.date === today ? member.days.at(-1) : null);
  const gainBefore = gainTopOf(members, onDay);
  const gainNow = gainTopOf(members, onToday);
  if (gainBefore && gainNow && gainBefore.symbol !== gainNow.symbol) {
    alerts.push({ kind: "conclusionGainTop", text: `${said}起爆以来涨幅第一是${gainBefore.name}；今天换成了${gainNow.name}。${RERUN}` });
  }
  const highestBefore = highestOf(members, onDay);
  const highestNow = highestOf(members, onToday);
  if (highestBefore && highestNow && highestBefore.symbol !== highestNow.symbol && !onToday(highestBefore)?.sealed) {
    alerts.push({ kind: "conclusionHighest", text: `${said}身位最高是${highestBefore.name}；今天换成了${highestNow.name}。${RERUN}` });
  }
  return alerts;
}

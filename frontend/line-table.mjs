// The day-by-day board table of a theme: which stocks are its columns, what each
// day was for each of them, and the alerts of the session. Pure functions.
import { isIdentity, roleTone } from "./role-tracks.mjs";

export const MAX_COLUMNS = 8;
export const MAX_ROWS = 40;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const BOARD_TYPES = Object.freeze({ T字板: "T字", 换手板: "换手" });

/** The stocks that are the table's columns, in the theme's order. */
export function columnsOf(members, events = new Map()) {
  const wanted = (member) => isIdentity(member.short) || member.short === "龙头" || member.short === "领涨" ||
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

// The member on top by `gain` on one of the two days; null unless there are two
// with a gain and the first is strictly ahead.
function gainTopOf(members, which) {
  const ranked = members.map((member) => ({ member, gain: lastTwo(member)[which]?.gain })).filter((x) => finite(x.gain)).sort((a, b) => b.gain - a.gain);
  return ranked.length >= 2 && ranked[0].gain > ranked[1].gain ? ranked[0].member : null;
}

// The only sealed member with the most boards on one day; null on a tie.
function highestOf(members, which) {
  const sealed = members.map((member) => ({ member, streak: lastTwo(member)[which]?.sealed ? lastTwo(member)[which].streak : null })).filter((x) => finite(x.streak));
  const top = Math.max(...sealed.map((x) => x.streak));
  const tops = sealed.filter((x) => x.streak === top);
  return tops.length === 1 ? tops[0].member : null;
}

/** The alerts of the session; none when today's quotes are not today's. */
export function alertsOf({ members, live, fresh }) {
  if (!fresh) return [];
  const alerts = [];
  for (const member of members) {
    if (roleTone(member.short) === "plain") continue;
    const [yesterday, today] = lastTwo(member);
    if (!yesterday || !today) continue;
    const label = `${member.name}（${member.short}）`;
    if (today.down || today.downIntraday) {
      alerts.push({ kind: "dragonDown", text: `${label}${today.down ? "今天跌停。" : "今天盘中跌停过。"}` });
    } else if (yesterday.sealed && !today.sealed) {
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

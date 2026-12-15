// 哪只涨停算这条线的、逐日数家数、这一轮从哪天起、这条线还活着没有。都是纯函数，不碰网络和文件。
import { reasonTags } from "./ths-pool-provider.mjs";
import { tagKey } from "./line-ledger.mjs";

export function belongsTo({ tagKeys = new Set(), words = [] } = {}) {
  const keys = tagKeys instanceof Set ? tagKeys : new Set(tagKeys);
  const list = (words || []).filter((w) => typeof w === "string" && w);
  return (entry) => {
    const reason = entry && typeof entry.r === "string" ? entry.r : "";
    if (!reason || (keys.size === 0 && list.length === 0)) return false;
    if (reasonTags(reason).some((tag) => keys.has(tagKey(tag)))) return true;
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

export function isLive(counts, options = {}) {
  const leaderStreakOf = options.leaderStreakOf || (() => 0);
  const read = counts.filter((c) => c.read);
  if (read.length === 0) return false;
  if (read[read.length - 1].lineUp >= 3) return true;
  return read.slice(-5).some((c) => c.lineUp >= 5 || (c.lineUp >= 3 && leaderStreakOf(c.date) >= 3));
}

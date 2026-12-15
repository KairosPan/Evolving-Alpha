// 起爆日的候选日：只看这条线自己每天涨停几家，不看任何价格。纯函数。
import { roundStart } from "./line-days.mjs";

export const IGNITION_RULES = Object.freeze({ minUp: 3, jump: 2, max: 3, broadTimes: 2, broadShare: 0.01 });

const usable = (n) => Number.isFinite(n) && n > 0;

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function ignitionCandidates(counts, rules = IGNITION_RULES) {
  const start = roundStart(counts);
  if (start === null) return [];
  const round = counts.slice(counts.findIndex((c) => c.date === start)).filter((c) => c.read);
  const mid = median(round.map((c) => c.marketUp).filter(usable));
  const found = [];
  let seenFirst = false;
  for (let i = 0; i < round.length; i += 1) {
    const day = round[i];
    if (!(day.lineUp >= rules.minUp)) continue;
    let why = null;
    if (!seenFirst) {
      why = "first";
      seenFirst = true;
    } else if (i > 0 && day.lineUp > rules.jump * round[i - 1].lineUp) {
      why = "jump";
    }
    if (!why) continue;
    const broad = usable(day.marketUp) && mid !== null
      && day.marketUp >= rules.broadTimes * mid
      && day.lineUp / day.marketUp < rules.broadShare;
    found.push({ date: day.date, lineUp: day.lineUp, firstBoards: day.firstBoards, marketUp: day.marketUp, broad, why });
    if (found.length >= rules.max) break;
  }
  return found;
}

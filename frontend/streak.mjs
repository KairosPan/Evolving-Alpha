// Limit-up streak wording from daily closes. Pure: no I/O, no clock.

export function limitPercent(symbol, name) {
  if (name.includes("ST")) return 5;
  if (symbol.startsWith("sh68") || symbol.startsWith("sz30")) return 20;
  return 10;
}

export function limitUpCents(prevClose, pct) {
  return Math.round((Math.round(prevClose * 100) * (100 + pct)) / 100);
}

const isUsableBar = (bar) => Number.isFinite(bar?.close) && bar.close > 0;

// closes: [{ date, close }] ascending by date, taken in the order given.
// Returns "" for anything it cannot use instead of throwing.
export function streakText(closes, stock) {
  const symbol = stock?.symbol;
  const name = stock?.name;
  if (typeof symbol !== "string" || symbol === "" || typeof name !== "string") return "";
  if (!Array.isArray(closes) || closes.length < 2) return "";
  for (const bar of closes) {
    if (!isUsableBar(bar)) return "";
  }

  const pct = limitPercent(symbol, name);
  // A day is limit-up when its close in cents is at least the limit price less
  // one cent, since forward-adjusted prices carry rounding.
  const isLimitUp = (i) =>
    Math.round(closes[i].close * 100) >= limitUpCents(closes[i - 1].close, pct) - 1;
  const streakEndingAt = (end) => {
    let days = 0;
    for (let i = end; i >= 1 && isLimitUp(i); i -= 1) days += 1;
    return days;
  };

  const last = closes.length - 1;
  const s = streakEndingAt(last);
  if (s === 1) return "首板";
  if (s >= 2) return `${s} 连板`;
  const p = streakEndingAt(last - 1);
  if (p < 2) return "";
  return closes[last].close >= closes[last - 1].close ? `${p} 连板后开板` : `${p} 连板后断板`;
}

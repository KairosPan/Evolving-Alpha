// When the workbench looks at the market by itself (the owner's table of
// 2026-12-08): the auction at 9:25, then 10:00, 11:30, 14:30 and the close.
// Pure: given the time and the looks already written, it says which key look
// is due. Times are Beijing's; the host's zone plays no part.
import { getMarketSession, previousTradingDates } from "./market-calendar.mjs";

// `fireAt` is when the look is taken (a little after the table's time where
// the figures need a moment to settle); `until` is when retrying it stops.
// The close's look can still be caught up after that, until the next
// trading day's 9:15, when the data day moves on.
export const KEY_LOOKS = Object.freeze([
  { keyTime: "09:25", fireAt: "09:25:30", kind: "auction", until: "15:00:00" },
  { keyTime: "10:00", fireAt: "10:00:00", kind: "board", until: "11:30:30" },
  { keyTime: "11:30", fireAt: "11:30:30", kind: "board", until: "14:30:00" },
  { keyTime: "14:30", fireAt: "14:30:00", kind: "board", until: "15:05:00" },
  { keyTime: "15:00", fireAt: "15:05:00", kind: "board", until: "17:05:00" },
].map(Object.freeze));
export const RETRY_MS = 600_000;
const NEXT_OPEN = "09:15:00";

const CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const byKey = new Map(KEY_LOOKS.map((key) => [key.keyTime, key]));
const DAY_MS = 86_400_000, BEIJING_MS = 8 * 3_600_000;
const clockMs = (clock) => clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000;

/**
 * Milliseconds from `at` to the next key look's `fireAt`, after `at` itself (the day's
 * first again past its last; trading day or not). Beijing keeps no summer time.
 */
export function msToNextKeyLook(at) {
  const now = (at.getTime() + BEIJING_MS) % DAY_MS;
  return Math.min(...KEY_LOOKS.map(({ fireAt }) => (clockMs(fireAt) - now - 1 + DAY_MS) % DAY_MS + 1));
}
const isTradingDay = (session) => !["weekend", "holiday", "unknown"].includes(session.status);

// Whether the key look `keyTime` of `date` should be taken now, and which attempt it is.
function check(date, keyTime, at, records, resumedAt, retryMs, retrying) {
  const own = records(date).filter((record) => record.trigger === "key" && record.keyTime === keyTime);
  if (own.some((record) => record.complete === true)) return null;
  const attempt = own.length + 1;
  if (!own.length) return attempt;
  const last = Math.max(...own.map((record) => Date.parse(record.at)).filter(Number.isFinite));
  if (last < resumedAt.getTime()) return attempt;
  return retrying && last <= at.getTime() - retryMs ? attempt : null;
}

/**
 * The key looks due at `at`: at most the auction look and one board look,
 * the auction first. `records(date)` gives the looks of a day; `resumedAt`
 * is when the service started (or woke): a look last tried before it may be
 * tried again at once. A look is due when it has no complete record and has
 * not been tried, or was last tried `retryMs` ago inside its retry window.
 * Only the board look whose window holds `at` is considered: after a gap the
 * earlier ones are not taken.
 */
export function dueLooks({ at, records, resumedAt, retryMs = RETRY_MS }) {
  const session = getMarketSession(at);
  if (!session.date || session.status === "unknown") return [];
  const clock = CLOCK.format(at);
  const today = session.date;
  const trading = isTradingDay(session);
  const due = [];

  const auction = byKey.get("09:25");
  if (trading && clock >= auction.fireAt && clock < auction.until) {
    const attempt = check(today, "09:25", at, records, resumedAt, retryMs, true);
    if (attempt) due.push({ date: today, keyTime: "09:25", kind: "auction", attempt });
  }

  // The board look whose window holds the time.
  let board = null;
  if (trading && clock >= NEXT_OPEN && clock < byKey.get("10:00").fireAt) board = null;
  else if (trading && clock >= byKey.get("10:00").fireAt) {
    const key = ["10:00", "11:30", "14:30", "15:00"].map((id) => byKey.get(id)).findLast((item) => clock >= item.fireAt);
    board = { date: today, key, retrying: clock < key.until };
  } else {
    // Before 9:15 on a trading day, or any time on a day off: the last trading day's close.
    const last = previousTradingDates(today, 1)[0];
    if (last) board = { date: last, key: byKey.get("15:00"), retrying: false };
  }
  if (board) {
    const attempt = check(board.date, board.key.keyTime, at, records, resumedAt, retryMs, board.retrying);
    if (attempt) due.push({ date: board.date, keyTime: board.key.keyTime, kind: "board", attempt });
  }
  return due;
}

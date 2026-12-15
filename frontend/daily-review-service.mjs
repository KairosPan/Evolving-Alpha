// The daily review (收盘复盘). Once after each trading day's close the service
// reads that day's limit-up pool, picks the industries that were the day's
// main lines, follows the ones the theme list does not hold yet (the theme the
// page's 关注 button makes), and keeps a plain-language review in
// reviews.jsonl. It only ever adds a theme: it never changes or removes one,
// and when the list cannot take a new theme it stops adding and says so.
//
// What it cannot do: the grouping is the pool's own industry label, not a
// hand-made theme, and no news is read. Every review says both.
import { isSectorStockSymbol } from "./core-sector-service.mjs";
import { fetchLimitUpPool } from "./limit-up-provider.mjs";
import { getMarketSession } from "./market-calendar.mjs";
import { rankIndustries } from "./strongest-service.mjs";
import { noRoomReason } from "./themes-service.mjs";

const FILE = "reviews.jsonl";
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const POOL_PAGE = "https://quote.eastmoney.com/ztb/detail";
// The second source's page (source-fallback.mjs), when the pool came from it.
const THS_POOL_PAGE = "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html";
// The pool's group for stocks it gives no industry: not a direction.
const UNLABELLED = "其他";
// As the page's 关注 button: the name is cut to 12 characters, and one theme
// takes the leader and up to 12 more.
const MAX_THEME_NAME = 12;
const MAX_FOLLOWERS = 12;
const DEFAULT_TIME = Object.freeze({ hour: 7, minute: 30 });

/**
 * What makes an industry a main line of the day, and how much one review may
 * add. An industry counts with `minLimitUps` limit-ups, or with
 * `ladderLimitUps` of them led by a stock on a streak of `ladderStreak` or
 * more. At most `maxNewPerDay` themes are added a day, strongest first. How
 * many themes and series the list can hold is the themes service's own limit.
 */
export const REVIEW_RULES = Object.freeze({ minLimitUps: 5, ladderLimitUps: 3, ladderStreak: 3, maxNewPerDay: 2 });

const NO_CALENDAR = "交易日历缺失，不知道该复盘哪一天。";
const POOL_DOWN = "涨停池暂时拿不到。";
const POOL_EMPTY = "涨停池是空的，先不当成这一天的结果。";
const poolBehind = (got) => `涨停池自己的日期还停在 ${got}，要复盘的这一天它还没有。`;
const notThatDay = (current) => `涨停池给回来的和它 ${current} 当天的一样，不像是要复盘的这一天的，没有记。`;
const THEMES_UNREADABLE = "题材名单读不出来，复盘没有做。";
const THEME_NOT_SAVED = "题材没存上，复盘没有做完。";
const NOT_SAVED = "复盘没存上。";
const FAILED = "复盘出错了，这一次没有做成。";
const NO_CHART_CODES = "这个行业涨停的股票，工作台都画不了日线。";
const HELD = "前面已经放不下，这个没有再试。";
const NOTE = "这段复盘只看了涨停池：分组是行情源给的行业，不是概念题材；消息面没有查，催化要另外核对。只描述行情，不是买卖建议。";

// A reason this module words itself; any other failure is reported as FAILED.
class ReviewError extends Error {}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/**
 * LUNHUI_REVIEW_TIME: when the review runs, as HH:MM on this computer's
 * clock. Nothing set is 07:30; "off" (null here) switches the timer off.
 */
export function parseReviewTime(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_TIME;
  if (value === "off") return null;
  const match = typeof value === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value) : null;
  if (!match) throw new RangeError("LUNHUI_REVIEW_TIME 要写成 HH:MM（本机时间，例如 07:30），或者 off。");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

const validTime = (time) =>
  time === null || (isObject(time) && Number.isInteger(time.hour) && time.hour >= 0 && time.hour <= 23 &&
    Number.isInteger(time.minute) && time.minute >= 0 && time.minute <= 59);
const timeText = ({ hour, minute }) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

// The wall clock of a time zone. A wall time is coded as the UTC instant that
// reads the same, to the minute, so days and minutes are plain arithmetic.
function wallClock(timeZone) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone, calendar: "gregory", numberingSystem: "latn",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const wall = (ms) => {
    const part = Object.fromEntries(format.formatToParts(new Date(ms)).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
  };
  // The instant the zone's clock shows `wallMs`. Each pass corrects by the
  // zone's offset at the guess; the second settles a daylight-saving change.
  const instant = (wallMs) => {
    let guess = wallMs;
    for (let pass = 0; pass < 3; pass++) guess += wallMs - wall(guess);
    return guess;
  };
  // The first time at or after `ms` that the zone's clock shows hour:minute.
  const next = (ms, { hour, minute }) => {
    const midnight = Math.floor(wall(ms) / DAY_MS) * DAY_MS;
    const today = instant(midnight + (hour * 60 + minute) * MINUTE_MS);
    return today >= ms ? today : instant(midnight + DAY_MS + (hour * 60 + minute) * MINUTE_MS);
  };
  return { next };
}

// A pool name without the spaces the source pads short names with; the code
// stands in when there is no name.
const nameOf = ({ symbol, name }) => (isText(name) ? name.replace(/\s+/g, "") : symbol);
const brief = (stock) => ({ symbol: stock.symbol, name: nameOf(stock), streak: stock.streak });
const themeName = (industry) => [...industry].slice(0, MAX_THEME_NAME).join("");
const streakWords = (streak) => (streak === 1 ? "首板" : `${streak} 连板`);
const withStreak = (stock) => `${stock.name}（${streakWords(stock.streak)}）`;

/** Whether an industry group of the limit-up ranking is a main line of the day. */
export function isMainLine(group, rules = REVIEW_RULES) {
  return group.industry !== UNLABELLED &&
    (group.limitUpCount >= rules.minLimitUps ||
      (group.limitUpCount >= rules.ladderLimitUps && group.leader.streak >= rules.ladderStreak));
}

const ruleWords = (rules) =>
  `一个行业涨停满 ${rules.minLimitUps} 家，或满 ${rules.ladderLimitUps} 家且领涨股至少 ${rules.ladderStreak} 连板`;

// The pool as the provider parses it, asked for `date`; anything else is a
// reason not to review. The source serves the day it is asked for (a past one
// too) but does not say which day a pool is for: `quoteDate` is its own
// trading day at the time. So the day cannot be checked line by line; what can
// be refused is a source whose own day is still before the one reviewed.
function checkedPool(pool, date) {
  if (!isObject(pool) || !Array.isArray(pool.stocks)) throw new ReviewError(POOL_DOWN);
  // What the source answers for a day it holds nothing for.
  if (!pool.stocks.length) throw new ReviewError(POOL_EMPTY);
  if (validDate(pool.quoteDate) && pool.quoteDate < date) throw new ReviewError(poolBehind(pool.quoteDate));
  const seen = new Set();
  const stocks = pool.stocks.map((stock) => {
    if (!isObject(stock) || typeof stock.symbol !== "string" || seen.has(stock.symbol) ||
        !Number.isSafeInteger(stock.streak) || stock.streak < 1 || !isText(stock.industry))
      throw new ReviewError(POOL_DOWN);
    seen.add(stock.symbol);
    return {
      symbol: stock.symbol,
      name: isText(stock.name) ? stock.name : null,
      streak: stock.streak,
      firstSealTime: finite(stock.firstSealTime) ? stock.firstSealTime : null,
      industry: stock.industry,
    };
  });
  const received = Number.isSafeInteger(pool.received) && pool.received >= stocks.length ? pool.received : stocks.length;
  return {
    stocks,
    received,
    total: Number.isSafeInteger(pool.total) && pool.total >= received ? pool.total : received,
    truncated: pool.truncated === true,
    quoteDate: validDate(pool.quoteDate) ? pool.quoteDate : null,
    source: pool.source === "ths" ? "ths" : "eastmoney",
  };
}

// Whether `pool`, asked for an earlier day, is really the pool of the source's
// own day `current`. A stock that hit the limit on two trading days in a row
// is one further along its streak on the second, so the pools of two days in
// a row share no stock with the same streak; a source that ignored the day it
// was asked for returns (nearly) the same stocks with the same streaks twice.
function sameAsCurrent(pool, current) {
  if (!isObject(current) || !Array.isArray(current.stocks)) return false;
  const now = new Set(current.stocks.filter(isObject).map((stock) => `${stock.symbol}:${stock.streak}`));
  const shared = pool.stocks.filter((stock) => now.has(`${stock.symbol}:${stock.streak}`)).length;
  return shared >= 3 || shared * 2 >= pool.stocks.length;
}

// The theme that already holds a line: one named as the 关注 button would
// name it, or the one sharing the most of its limit-ups, when that is the
// line's leader or at least two stocks.
function holderOf(group, themes) {
  const named = themes.find((theme) => theme.name === themeName(group.industry));
  if (named) return { theme: named, shared: [] };
  let best = null;
  for (const theme of themes) {
    const codes = new Set([...theme.cores, ...theme.followers].map((member) => member.symbol));
    const shared = group.members.filter((member) => codes.has(member.symbol));
    const holds = shared.length >= 2 || shared.some((member) => member.symbol === group.leader.symbol);
    if (holds && (!best || shared.length > best.shared.length)) best = { theme, shared };
  }
  return best && { theme: best.theme, shared: best.shared.map(nameOf) };
}

// Beijing's clock at an instant, as HH:MM, and the instant a trading day closes.
const beijingClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const beijingTime = (ms) => beijingClock.format(new Date(ms));
const closeOf = (date) => Date.parse(`${date}T15:00:00+08:00`);

// The theme the 关注 button makes of a group, marked as added by the review
// (`live`: by a look during the session). Only codes the board can chart go
// in; null when the group has none.
function themeFor(group, date, id, live = false, source = "eastmoney") {
  const members = group.members.filter((member) => isSectorStockSymbol(member.symbol))
    .map((member) => (isText(member.name) ? { symbol: member.symbol, name: nameOf(member) } : { symbol: member.symbol }));
  if (!members.length) return null;
  return {
    id,
    name: themeName(group.industry),
    description: live
      ? `${date} 盘中自动加的：这个行业当时涨停 ${group.limitUpCount} 家，领涨 ${withStreak(brief(group.leader))}。`
      : `${date} 收盘后自动加的：这个行业当天涨停 ${group.limitUpCount} 家，领涨 ${withStreak(brief(group.leader))}。`,
    index: null,
    // 领涨, not 龙头: 龙头 is the owner's to give (settled 2026-12-15).
    cores: [{ ...members[0], role: "领涨" }],
    followers: members.slice(1, 1 + MAX_FOLLOWERS),
    universeNote: "名单是当天涨停池里这个行业的股票；行业分组是行情源给的，不是人工定的题材。",
    sources: [source === "ths" ? { label: `同花顺涨停池（${date}）`, url: THS_POOL_PAGE } : { label: `东方财富涨停池（${date}）`, url: POOL_PAGE }],
  };
}

// `closed`: the words are for a look at the closed market, where a line
// found wanting waits for the day's review, not for another look.
function lineSentence(line, rules, closed = false) {
  if (line.outcome === "added") return `名单里没有，已加成题材"${line.themeName}"。`;
  if (line.outcome === "listed")
    return line.shared.length
      ? `已在名单里：题材"${line.themeName}"里有 ${line.shared.join("、")}。`
      : `已在名单里（题材"${line.themeName}"）。`;
  if (line.outcome === "capped") return `名单里没有；一天最多自动加 ${rules.maxNewPerDay} 个，这个没加。`;
  if (line.outcome === "held") return `名单里没有；${HELD}`;
  if (line.outcome === "waiting") return closed ? "名单里没有；等收盘复盘时加。" : "名单里没有；下一次检查还够线就加。";
  return `名单里没有，但没加进去：${line.reason}`;
}

function headlineOf(lines, closed = false) {
  const of = (outcome) => lines.filter((line) => line.outcome === outcome);
  const added = of("added"), left = [...of("refused"), ...of("held")], waiting = of("waiting");
  if (added.length)
    return `加了 ${added.length} 个题材：${added.map((line) => line.themeName).join("、")}` +
      (left.length ? `；${left.map((line) => line.industry).join("、")} 没放下` : "");
  if (left.length) return `有新主线没加进去：${left.map((line) => line.industry).join("、")}`;
  if (waiting.length)
    return `有新主线：${waiting.map((line) => line.industry).join("、")}，${closed ? "等收盘复盘时加" : "下一次检查还够线就加"}`;
  if (lines.length) return `没有新主线，主线已在名单里：${[...new Set(lines.map((line) => line.themeName))].join("、")}`;
  return "没有新主线";
}

// The review in plain words, one fact a line: the day's review after the
// close, or (`record.live`) the same look at the pool as it stood at
// `record.at` during the session. It describes the market and what the list
// got; it gives no advice.
function reviewText(record, rules) {
  const day = record.live && !record.closed ? "现在" : "当天";
  const out = [record.live
    ? `${record.date} ${record.closed ? "收盘" : "盘中"}（${beijingTime(Date.parse(record.at))}）`
    : `${record.date} 收盘复盘`, ""];
  if (record.total === 0) return [...out, record.closed ? "当天没有涨停的。" : "现在还没有涨停的。", "", NOTE].join("\n");
  const top = record.ladder.filter((stock) => stock.streak === record.topStreak).map((stock) => stock.name);
  out.push(`涨停 ${record.total} 家，` + (record.topStreak > 1 ? `最高 ${record.topStreak} 连板（${top.join("、")}）。` : "没有连板的。") +
    (record.truncated ? `涨停的太多，这里只看了前 ${record.received} 只。` : ""));
  out.push("");
  if (record.lines.length) {
    out.push(`${day}的主线（${ruleWords(rules)}）：`);
    record.lines.forEach((line, i) => {
      out.push(`${i + 1}. ${line.industry}：涨停 ${line.limitUpCount} 家，领涨 ${withStreak(line.leader)}。${lineSentence(line, rules, record.closed === true)}`);
      out.push(`   相关个股：${line.members.map(withStreak).join("、")}。`);
    });
  } else {
    const first = record.strongest[0];
    out.push(`${day}没有新主线。` + (first
      ? `涨停最多的行业是 ${first.industry}：${first.limitUpCount} 家，领涨 ${withStreak(first.leader)}。算主线的线是：${ruleWords(rules)}。`
      : "涨停的股票都没有行业分组。"));
  }
  if (record.themes.length) {
    out.push("", "名单里的题材：");
    for (const theme of record.themes)
      out.push(`- ${theme.name}：${theme.size} 只里` + (theme.limitUps.length
        ? `涨停 ${theme.limitUps.length} 只：${theme.limitUps.map(withStreak).join("、")}。`
        : "没有涨停的。"));
  }
  if (record.topStreak > 1) {
    const rungs = new Map();
    for (const stock of record.ladder) rungs.set(stock.streak, [...(rungs.get(stock.streak) ?? []), stock.name]);
    out.push("", `连板：${[...rungs].map(([streak, names]) => `${streak} 连板 ${names.join("、")}`).join("；")}。`);
  }
  out.push("", NOTE);
  return out.join("\n");
}

// A saved line this version can show.
const isRecord = (value) => isObject(value) && value.v === 1 && validDate(value.date) && isText(value.headline) && isText(value.text);

/**
 * @param {object} options
 * @param {{ readLines: Function, appendLine: Function }} options.store the workbench data store
 * @param {{ list: Function, upsert: Function }} options.themes the themes service
 * @param {{ hour: number, minute: number }|null} [options.time] when the review
 * runs on the wall clock of `timeZone`; null switches the timer off (run() still works)
 * @param {string} [options.timeZone] an IANA zone; this computer's own unless given
 *
 * status() → { review, pending, schedule }: `review` is the latest one saved
 * (null before the first). `pending` is null once the latest completed
 * trading day is reviewed; until then it is { date, dueAt, message, retrying }:
 * `dueAt` is when the timer will review it (null while the timer is off),
 * `message` the reason the last try failed (null before a try), `retrying`
 * whether the timer will try again. Without a calendar `date` is null and
 * `message` says so. `schedule` is { time, timeZone }, or null when off.
 * tick() reviews when a day is due, and run() now whatever the hour; both
 * resolve to status() and never reject.
 */
export function createDailyReviewService({
  store,
  themes,
  fetchPoolImpl = fetchLimitUpPool,
  getMarketSessionImpl = getMarketSession,
  now = () => new Date(),
  time = DEFAULT_TIME,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  rules = REVIEW_RULES,
  // The close must be this old, as for the sector board's daily bars.
  settleMs = 300_000,
  // After a failed try the pool is left alone this long, and a day is given
  // up after `maxAttempts` tries; a run() asked for by hand waits `manualGapMs`.
  retryMs = 600_000,
  maxAttempts = 6,
  manualGapMs = 60_000,
  // During the session the pool is looked at this often, through `strongest`:
  // the service behind the page's 今天最强的, so the two share one request
  // window and the source is asked no more often than that page asks it.
  // Without `strongest` there are no looks during the session.
  strongest = null,
  liveMs = 180_000,
  tickMs = MINUTE_MS,
  log = (line) => console.log(line),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  if (!validTime(time) || ![settleMs, retryMs, manualGapMs].every((ms) => finite(ms) && ms >= 0) ||
      ![tickMs, liveMs].every((ms) => finite(ms) && ms > 0) || !Number.isInteger(maxAttempts) || maxAttempts < 1 ||
      (strongest !== null && typeof strongest?.snapshot !== "function"))
    throw new RangeError("Invalid daily review options");
  const zone = wallClock(timeZone); // throws on a zone the runtime does not know
  let records = null; // date -> saved review, read once
  let latest = null;
  let attempt = { date: null, day: null, count: 0, lastAt: -Infinity, error: null };
  let running = null;
  let timer = null;
  // The latest look at a session day's pool (never saved), the industries it
  // found wanting, when the pool was last asked for a look, and how many looks
  // were tried after the close of `late.day`.
  let live = null;
  let wanting = new Set();
  let lookedAt = -Infinity;
  let late = { day: null, count: 0 };

  function clock() {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new RangeError("Invalid clock");
    return value.getTime();
  }
  // The latest trading day whose close is at least `settleMs` old, or null
  // where the calendar does not reach.
  function targetDate(at) {
    const session = getMarketSessionImpl(new Date(at - settleMs));
    if (!validDate(session?.date)) return null;
    const date = session.status === "postmarket"
      ? session.expectedQuoteDate
      : getMarketSessionImpl(new Date(Date.parse(`${session.date}T00:00:00+08:00`) - 1))?.expectedQuoteDate;
    return validDate(date) ? date : null;
  }
  // When the review of `date` is due: the first `time` on the zone's clock
  // after that day's close has settled.
  const dueAt = (date) => zone.next(closeOf(date) + settleMs, time);
  // The saved reviews, by day; a day saved twice counts once, the later line.
  function reload() {
    const read = new Map();
    for (const record of store.readLines(FILE).records) if (isRecord(record)) read.set(record.date, record);
    records = read;
    latest = [...read.values()].sort((a, b) => compareText(a.date, b.date)).at(-1) ?? null;
  }
  function load() {
    if (!records) reload();
  }

  // What the pool of `date` shows, and what the list gets for it. `live` is
  // null for the day's review after the close; for a look during the session
  // it is { confirmed, saved }: the industries the look before this one
  // already found wanting, and a list that gets the names of the themes this
  // look saves. A line is added in a session only at its second look in a
  // row, so one that flashes past at the open takes no room.
  async function build(date, pool, at, live = null) {
    let listed;
    try { listed = themes.list(); } catch { throw new ReviewError(THEMES_UNREADABLE); }
    const groups = rankIndustries(pool.stocks);
    // Themes this day's review added carry the day in their id; the rest of
    // the id is the line's place in the ranking.
    const prefix = `auto-${date.replaceAll("-", "")}-`;
    const taken = new Set(listed.map((theme) => theme.id));
    const codesOf = (theme) => [...theme.cores, ...theme.followers].map((member) => member.symbol);
    const current = [...listed]; // the list as it grows in this run
    const lines = [];
    // The day's allowance counts every theme the day has added so far, whether
    // or not its industry is still a main line now (a pool shrinks as seals
    // break). `queued` counts the lines a look found wanting for the first
    // time: they take up the allowance like the ones added, so a line past it
    // is not told it will be added next.
    let added = listed.filter((theme) => theme.id.startsWith(prefix)).length, queued = 0, stopped = false;
    for (const [rank, group] of groups.entries()) {
      if (!isMainLine(group, rules)) continue;
      const line = { industry: group.industry, limitUpCount: group.limitUpCount, leader: brief(group.leader), members: group.members.map(brief) };
      // A review cut off after adding a theme finds it again here, by day and
      // name, instead of adding a second.
      const earlier = listed.find((theme) => theme.id.startsWith(prefix) && theme.name === themeName(group.industry));
      const holder = earlier ? null : holderOf(group, listed);
      // Never an id the list already has: saving under one would replace that theme.
      let id = `${prefix}${String(rank + 1).padStart(2, "0")}`;
      for (let n = 2; taken.has(id); n++) id = `${prefix}${String(rank + 1).padStart(2, "0")}-${n}`;
      if (earlier) {
        Object.assign(line, { outcome: "added", themeId: earlier.id, themeName: earlier.name });
      } else if (holder) {
        Object.assign(line, { outcome: "listed", themeId: holder.theme.id, themeName: holder.theme.name, shared: holder.shared });
      } else if (stopped) {
        line.outcome = "held";
      } else if (added + queued >= rules.maxNewPerDay) {
        line.outcome = "capped";
      } else {
        const input = themeFor(group, date, id, live !== null, pool.source);
        let saved = null;
        // No room in the list (its own limits and words, asked before trying,
        // so a look during the session says so at once), or the list refuses
        // the theme when it is saved (a RangeError). Stop and report: nothing is
        // trimmed or removed to make room, and no later line is tried.
        let reason = input ? noRoomReason(current, input) : NO_CHART_CODES;
        if (input && reason !== null) {
          stopped = true;
        } else if (input && (!live || live.confirmed.has(group.industry))) {
          try {
            saved = await themes.upsert(input);
          } catch (error) {
            if (!(error instanceof RangeError)) throw new ReviewError(THEME_NOT_SAVED);
            reason = error.message;
            stopped = true;
          }
        }
        if (saved) {
          added += 1;
          taken.add(id);
          current.push(saved);
          live?.saved.push(saved.name);
          Object.assign(line, { outcome: "added", themeId: id, themeName: saved.name });
        } else if (reason !== null) {
          Object.assign(line, { outcome: "refused", reason });
        } else {
          // During the session: found wanting for the first time, to be added at the next look.
          queued += 1;
          line.outcome = "waiting";
        }
      }
      lines.push(line);
    }
    const ladder = pool.stocks.filter((stock) => stock.streak > 1)
      .sort((a, b) => b.streak - a.streak || (a.firstSealTime ?? Infinity) - (b.firstSealTime ?? Infinity) || compareText(a.symbol, b.symbol))
      .map((stock) => ({ ...brief(stock), industry: stock.industry }));
    const bySymbol = new Map(pool.stocks.map((stock) => [stock.symbol, stock]));
    const record = {
      v: 1,
      date,
      // A look during the session says when the pool stood so (`at`) and
      // whether the market had closed by then; only the day's review is ever
      // saved, with the time it was made.
      ...(live ? { live: true, at: new Date(at).toISOString(), closed: at >= closeOf(date) } : { reviewedAt: new Date(at).toISOString() }),
      total: pool.total,
      received: pool.received,
      truncated: pool.truncated,
      topStreak: Math.max(...pool.stocks.map((stock) => stock.streak)),
      headline: headlineOf(lines, live !== null && at >= closeOf(date)),
      lines,
      strongest: groups.filter((group) => group.industry !== UNLABELLED).slice(0, 5)
        .map((group) => ({ industry: group.industry, limitUpCount: group.limitUpCount, leader: brief(group.leader) })),
      // The themes the list held before this review, and their limit-ups of the day.
      themes: listed.filter((theme) => !lines.some((line) => line.outcome === "added" && line.themeId === theme.id)).map((theme) => {
        const members = [...new Set(codesOf(theme))];
        return { id: theme.id, name: theme.name, size: members.length,
          limitUps: members.filter((symbol) => bySymbol.has(symbol)).map((symbol) => brief(bySymbol.get(symbol))).sort((a, b) => b.streak - a.streak) };
      }),
      ladder,
    };
    record.text = reviewText(record, rules);
    return record;
  }

  async function review(manual) {
    const at = clock();
    const date = targetDate(at);
    if (!date) return;
    load();
    if (records.has(date)) return;
    // The timer's tries are counted per day of trying (Beijing's calendar): a
    // day still not reviewed the next morning, after a weekend say, gets a fresh count.
    const today = getMarketSessionImpl(new Date(at))?.date ?? null;
    if (attempt.date !== date) attempt = { date, day: today, count: 0, lastAt: -Infinity, error: null };
    else if (attempt.day !== today) Object.assign(attempt, { day: today, count: 0 });
    // The timer's tries are spaced and counted; one asked for by hand is not
    // counted, and only waits out the last try.
    if (manual ? at - attempt.lastAt < manualGapMs : attempt.count >= maxAttempts || at - attempt.lastAt < retryMs) return;
    // Another workbench on the same data may have reviewed the day since the
    // file was read: then the pool is not asked for at all.
    reload();
    if (records.has(date)) return;
    if (!manual) attempt.count += 1;
    attempt.lastAt = at;
    try {
      const ask = async (day) => {
        try { return await fetchPoolImpl(day.replaceAll("-", "")); } catch { throw new ReviewError(POOL_DOWN); }
      };
      const pool = checkedPool(await ask(date), date);
      // The source has moved on to a later day (a review made up after the
      // next session opened). It does not say which day a pool is for, so its
      // own day's pool is asked for as well: the two must differ.
      if (pool.quoteDate && pool.quoteDate > date && sameAsCurrent(pool, await ask(pool.quoteDate)))
        throw new ReviewError(notThatDay(pool.quoteDate));
      const record = await build(date, pool, clock());
      try {
        // Looked at once more, so two workbenches that reviewed side by side
        // leave one line for the day (not a lock: at the same instant both write).
        reload();
        if (!records.has(date)) {
          store.appendLine(FILE, record);
          records.set(date, record);
          if (!latest || record.date >= latest.date) latest = record;
        }
      } catch { throw new ReviewError(NOT_SAVED); }
      attempt.error = null;
      // The day has its review: the looks made during its session are done with.
      if (live?.date === date) {
        live = null;
        wanting = new Set();
      }
      log(`收盘复盘 ${date}：${records.get(date).headline}`);
    } catch (error) {
      attempt.error = error instanceof ReviewError ? error.message : FAILED;
      if (!(error instanceof ReviewError)) console.error(error);
      log(`收盘复盘 ${date} 没做成：${attempt.error}`);
    }
  }
  // One piece of work at a time (a review or a look), each in its turn: what
  // is asked for while another is running waits for it and then runs, so
  // nothing is skipped. A review that finds the day done, or tried a moment
  // ago, returns at once, so asking twice does not ask the source twice.
  const exclusive = (work) => {
    const turn = (running ?? Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    running = settled;
    settled.then(() => { if (running === settled) running = null; });
    return turn;
  };
  const reviewOnce = (manual) => exclusive(() => review(manual));

  // ---- during the session ----

  // One look at today's pool as the page's 今天最强的 has it: the same picture
  // as the day's review, of the pool as it stands. A pool that could not be
  // read afresh leaves the last look as it is.
  async function look(today) {
    const snap = await strongest.snapshot();
    if (!isObject(snap) || snap.date !== today || !Array.isArray(snap.groups) || !Number.isFinite(Date.parse(snap.receivedAt))) return;
    // A source still on an earlier day has not begun today: whatever it
    // answers is not today's pool, and must not be looked at as if it were.
    if (validDate(snap.sourceDate) && snap.sourceDate < today) return;
    const at = Date.parse(snap.receivedAt);
    // The same pool as the last look (the page's service had nothing newer):
    // it is not a second look, so nothing is confirmed by it.
    if (live?.date === today && Date.parse(live.at) === at) return;
    // What yesterday's last look found wanting confirms nothing today.
    if (live?.date !== today) wanting = new Set();
    if (snap.state === "empty") {
      const record = { v: 1, date: today, live: true, at: new Date(at).toISOString(), closed: at >= closeOf(today), total: 0, received: 0, truncated: false,
        topStreak: 0, headline: "还没有涨停的", lines: [], strongest: [], themes: [], ladder: [] };
      record.text = reviewText(record, rules);
      live = record;
      wanting = new Set();
      return;
    }
    if (snap.state !== "ok") return;
    const pool = checkedPool({
      stocks: snap.groups.flatMap((group) => (Array.isArray(group?.members) ? group.members : [])),
      total: snap.total, truncated: snap.truncated, quoteDate: today, source: snap.source,
    }, today);
    const saved = [];
    const record = await build(today, pool, at, { confirmed: wanting, saved });
    wanting = new Set(record.lines.filter((line) => line.outcome === "waiting").map((line) => line.industry));
    if (saved.length) log(`盘中 ${beijingTime(at)}：加了题材 ${saved.join("、")}`);
    live = record;
  }
  // Looks while the market trades (from 09:30, not in the opening auction),
  // every `liveMs` (by hand: after `manualGapMs`). Shut for lunch, what is
  // shown stays. After the close the pool is looked at until one look is of
  // the closed market, `maxAttempts` times at most, so the day's last state
  // is what shows until its review.
  async function lookStep(manual) {
    if (!strongest) return;
    const at = clock();
    const session = getMarketSessionImpl(new Date(at));
    const today = session?.expectedQuoteDate;
    if (!validDate(today) || session.date !== today) return; // not a trading day, or before its opening auction
    load();
    if (records.has(today)) return; // the day's review is made: that is what shows
    // Continuous trading only: in the opening auction nothing has traded yet.
    const trading = session.isOpen === true && session.status !== "auction";
    if (!trading) {
      if (session.status !== "postmarket" || (live?.date === today && live.closed === true)) return;
      if (late.day !== today) late = { day: today, count: 0 };
      if (!manual && late.count >= maxAttempts) return;
    }
    if (at - lookedAt < (manual ? manualGapMs : liveMs)) return;
    lookedAt = at;
    if (!trading && !manual) late.count += 1;
    try {
      await look(today);
    } catch (error) {
      // The look is an extra: what was shown before stays.
      if (!(error instanceof ReviewError)) console.error(error);
    }
  }
  // The look to show: today's, until the day has its review.
  const liveShown = () => (live && !records.has(live.date) && (!latest || live.date > latest.date) ? structuredClone(live) : null);

  function pendingAt(at) {
    const date = targetDate(at);
    if (!date) return { date: null, dueAt: null, message: NO_CALENDAR, retrying: false };
    if (records.has(date)) return null;
    const failed = attempt.date === date && attempt.error !== null;
    return {
      date,
      dueAt: time ? new Date(dueAt(date)).toISOString() : null,
      message: failed ? attempt.error : null,
      retrying: failed && time !== null && attempt.count < maxAttempts,
    };
  }
  function status() {
    load();
    return {
      review: latest ? structuredClone(latest) : null,
      live: liveShown(),
      pending: pendingAt(clock()),
      schedule: time ? { time: timeText(time), timeZone } : null,
    };
  }
  /**
   * One day's review for the 复盘 tab: { date, review, live }, `review` the
   * day's saved one (null when it has none), `live` today's latest look while
   * the day has no review yet (null otherwise). A date that is not a real day
   * is refused with a RangeError.
   */
  function reviewOf(date) {
    if (!validDate(date)) throw new RangeError("日期不对。");
    load();
    const shown = liveShown();
    return { date, review: records.has(date) ? structuredClone(records.get(date)) : null, live: shown?.date === date ? shown : null };
  }
  // What tick() and run() answer when even status() fails (the file cannot be read).
  const unreadable = () => ({ review: null, live: null, pending: { date: null, dueAt: null, message: FAILED, retrying: false }, schedule: null });
  async function settle(work) {
    try {
      await work();
      return status();
    } catch (error) {
      console.error(error);
      return unreadable();
    }
  }

  // The timer's call: reviews the latest completed trading day once its time
  // has come, then looks at today's pool when the session is open and a look is due.
  const tick = () => settle(async () => {
    if (!time) return;
    const at = clock();
    const date = targetDate(at);
    load();
    if (date && !records.has(date) && at >= dueAt(date)) await reviewOnce(false);
    await exclusive(() => lookStep(false));
  });

  return {
    status,
    reviewOf,
    tick,
    // Asked for by hand: reviews the latest completed trading day now, whatever
    // the hour, and looks at today's pool if its session has begun.
    run: () => settle(async () => {
      await reviewOnce(true);
      await exclusive(() => lookStep(true));
    }),
    // Starts the timer (nothing when it is off). Its first look comes one
    // interval after the start: a day missed while the service was down is
    // reviewed then, and a service restarted over and over asks for nothing.
    start() {
      if (timer || !time) return;
      timer = setIntervalImpl(tick, tickMs);
      timer?.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  };
}

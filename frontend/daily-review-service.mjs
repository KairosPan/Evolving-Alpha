// The daily review (收盘复盘). Once after each trading day's close the service
// reads that day's limit-up pool, hands it to the lines service
// (line-service.mjs), which groups it into lines by the stocks' limit-up
// reasons and moves the theme list by its own rules, and keeps a
// plain-language review of the day's lines, each by its stage (line-stages.mjs:
// 主线, 支线, 确认, 启动), in reviews.jsonl. This service
// never writes the theme list itself. When no stock of the pool has a reason,
// the lines are the pool's industries, for show only, and the list is left alone.
//
// After the day's review is saved, the lines service gets the closed day
// (closeDay), so the day's unnamed candidates can be named. The model's answer
// comes after the review is in the file, and the file is not rewritten: each
// time a review is shown, the lines service reads its candidates again
// (recheck), and the headline and the text follow what became of them.
import { fetchLimitUpPool } from "./limit-up-provider.mjs";
import { NAMING_BAR } from "./line-groups.mjs";
import { STAGE_RULES, TIER_ORDER, stageHeadline, stageRuleWords, stageSaid } from "./line-stages.mjs";
import { themesSharingLines } from "./line-themes.mjs";
import { getMarketSession } from "./market-calendar.mjs";
import { rankIndustries } from "./strongest-service.mjs";

const FILE = "reviews.jsonl";
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
// The pool's group for stocks it gives no industry: not a direction.
const UNLABELLED = "其他";
const DEFAULT_TIME = Object.freeze({ hour: 7, minute: 30 });

/**
 * What the review's lines are staged by: the lines' own rules (line-stages.mjs).
 * A review by industry (no reasons) lists the industries over the naming bar
 * (line-groups.mjs) instead, unstaged.
 */
export const REVIEW_RULES = STAGE_RULES;

const NO_CALENDAR = "交易日历缺失，不知道该复盘哪一天。";
const POOL_DOWN = "涨停池暂时拿不到。";
const POOL_EMPTY = "涨停池是空的，先不当成这一天的结果。";
const poolBehind = (got) => `涨停池自己的日期还停在 ${got}，要复盘的这一天它还没有。`;
const notThatDay = (current) => `涨停池给回来的和它 ${current} 当天的一样，不像是要复盘的这一天的，没有记。`;
const THEMES_UNREADABLE = "题材名单读不出来，复盘没有做。";
const NOT_SAVED = "复盘没存上。";
const FAILED = "复盘出错了，这一次没有做成。";
// The closing words, by what the lines were grouped by.
const NOTES = Object.freeze({
  reason: "这段复盘按同花顺的涨停原因把股票归到线上；线的名字和催化是模型读消息栏认的，可能有错，每次改动都记在“agent 改了什么”里。只描述行情，不是买卖建议。",
  industry: "涨停原因暂时拿不到，这次是按行业分的，没有动名单。只描述行情，不是买卖建议。",
});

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
const streakWords = (streak) => (streak === 1 ? "首板" : `${streak} 连板`);
const withStreak = (stock) => `${stock.name}（${streakWords(stock.streak)}）`;

// The naming bar in words, for a review by industry.
const barWords = (bar = NAMING_BAR) => `涨停满 ${bar.minLimitUps} 家，或满 ${bar.ladderLimitUps} 家且领涨股至少 ${bar.ladderStreak} 连板`;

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
        !Number.isSafeInteger(stock.streak) || stock.streak < 1 || !isText(stock.industry) ||
        !(stock.reasons === undefined || (Array.isArray(stock.reasons) && stock.reasons.every((tag) => typeof tag === "string"))))
      throw new ReviewError(POOL_DOWN);
    seen.add(stock.symbol);
    return {
      symbol: stock.symbol,
      name: isText(stock.name) ? stock.name : null,
      streak: stock.streak,
      firstSealTime: finite(stock.firstSealTime) ? stock.firstSealTime : null,
      industry: stock.industry,
      // The limit-up reasons the pool gives the stock (Tonghuashun's), if any.
      reasons: stock.reasons ? [...stock.reasons] : [],
    };
  });
  const received = Number.isSafeInteger(pool.received) && pool.received >= stocks.length ? pool.received : stocks.length;
  return {
    stocks,
    received,
    total: Number.isSafeInteger(pool.total) && pool.total >= received ? pool.total : received,
    truncated: pool.truncated === true,
    quoteDate: validDate(pool.quoteDate) ? pool.quoteDate : null,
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

// Beijing's clock at an instant, as HH:MM, and the instant a trading day closes.
const beijingClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const beijingTime = (ms) => beijingClock.format(new Date(ms));
const closeOf = (date) => Date.parse(`${date}T15:00:00+08:00`);

// The owner's themes sharing one line (the agent's are folded into one by the rules): “甲”和“乙”.
function togetherOf(line) {
  const names = (Array.isArray(line.together) ? line.together : []).filter((name) => typeof name === "string" && name).map((name) => `“${name}”`);
  return names.length < 2 ? "" : `${names.slice(0, -1).join("、")}和${names.at(-1)}挂在同一条线上，可以并成一份。`;
}

// What the list got of a line, in words.
function lineSentence(line) {
  if (line.outcome === "added") return `名单里没有，已加成题材“${line.themeName}”。`;
  if (line.outcome === "listed") return `已在名单里（题材“${line.themeName}”）。${togetherOf(line)}`;
  if (line.outcome === "candidate") return `还没认：这是按涨停原因${(familyOf(line) ?? [line.tag ?? line.name]).map((tag) => `“${tag}”`).join("")}聚的，等模型起名。`;
  if (line.outcome === "named") return `模型认成了“${line.lineName}”这条线，名单里没有它的题材。`;
  if (line.outcome === "generic") return `模型看过，“${line.tag ?? line.name}”这个标签太泛，不成线。`;
  if (line.outcome === "fixed") return `“${line.tag ?? line.name}”的归属你撤回过，agent 不能再改，所以没有归到线上。`;
  if (line.outcome === "noRoom") return `没放进名单：${line.reason}`;
  return "";
}

// The headline: the day's stages (the main line with its dragon, then the
// branch lines, the lines confirming and the lines launched), then what the
// list got, the first that holds: themes added, candidates waiting for a
// name, candidates left without a line by the owner's undo (nobody will name
// them), candidates the model named onto a line the list has no theme of,
// lines the list had no room for, candidates named onto a listed line since,
// candidates whose tag the model found too wide. A review by industry names
// its industries over the naming bar. A review saved before the stages (no
// line of it carries one) says no stage.
function headlineOf(lines, basis) {
  const of = (outcome) => lines.filter((line) => line.outcome === outcome);
  const names = (list) => [...new Set(list)].join("、");
  if (basis === "industry") return lines.length ? `按行业看：${names(lines.map((line) => line.name))}` : "按行业看，没有够门槛的行业";
  const staged = lines.some((line) => line && "stage" in line);
  const stages = staged ? stageHeadline(lines.filter((line) => line.stage).map((line) => ({ ...line.stage, name: line.name }))) : null;
  const added = of("added"), candidates = of("candidate"), fixed = of("fixed"), named = of("named"), noRoom = of("noRoom"), generic = of("generic");
  const listed = of("listed").filter((line) => !line.stage);
  const list = added.length ? `加了 ${added.length} 个题材：${names(added.map((line) => line.themeName))}`
    : candidates.length ? `有新题材等模型认：${names(candidates.map((line) => line.name))}`
      : fixed.length ? `有标签你撤回过，没有归到线上：${names(fixed.map((line) => line.name))}`
        : named.length ? `模型认了线：${names(named.map((line) => line.lineName))}，名单里没有它的题材`
          : noRoom.length ? `有线没放进名单：${names(noRoom.map((line) => line.name))}`
            : listed.length ? `已在名单里：${names(listed.map((line) => line.themeName))}`
              : generic.length ? `标签太泛，不成线：${names(generic.map((line) => line.name))}` : null;
  return [stages, list].filter(Boolean).join("；") || "没有主线";
}

// The lines a review keeps, in the order it shows them: the lines whose stage
// is said (the main line, the branch lines, then 确认, 启动, and the days
// without a tier that are written out: the wave broke, yesterday's main or
// branch line not enough today, five or more without a new wave), each
// tier's highest dragon first, then the lines over the naming bar without a
// stage (candidates; industries in a review by industry).
function shownLines(found) {
  const rank = (line) => (line.stage ? TIER_ORDER.indexOf(line.stage.tier) : TIER_ORDER.length);
  return found
    .filter((line) => (line.stage ? stageSaid(line.stage) : line.nameable === true))
    .map((line, i) => ({ line, i }))
    .sort((a, b) => rank(a.line) - rank(b.line) ||
      (b.line.stage?.leader?.boards ?? 0) - (a.line.stage?.leader?.boards ?? 0) || (b.line.stage?.limitUps ?? 0) - (a.line.stage?.limitUps ?? 0) || a.i - b.i)
    .map(({ line }) => line);
}

// A line as the review keeps it: the stocks cut to name and streak (a
// staged line's on its own count of boards), `industry` (the line's name)
// for the pages and readers of the older shape, and its stage (null for a
// candidate or an industry; the page shows its `label`).
// A family's tags (line-groups.mjs: unbound tags whose first four Han
// characters agree, gathered for the namer), or null for a group of one tag.
const familyOf = (line) => (Array.isArray(line?.tags) && line.tags.length > 1 && line.tags.every(isText) ? line.tags : null);
// A line's name as the text says it: a family's other tags after it.
const nameWords = (line) => {
  const tags = familyOf(line);
  return tags ? [line.name, ...tags.filter((tag) => tag !== line.name)].join(" · ") : line.name;
};

const keptLine = (line) => ({
  key: line.key,
  lineId: line.lineId ?? null,
  name: line.name,
  industry: line.name,
  tag: line.tag ?? null,
  ...(familyOf(line) ? { tags: [...familyOf(line)] } : {}),
  candidate: line.candidate === true,
  limitUpCount: line.limitUpCount,
  leader: line.leader ? brief(line.leader) : null,
  members: line.members.map(brief),
  outcome: line.outcome,
  themeId: line.themeId ?? null,
  themeName: line.themeName ?? null,
  reason: line.reason ?? null,
  stage: line.stage ?? null,
  // The owner's themes sharing the line, when there are two or more (the page says they can be one).
  ...(Array.isArray(line.together) && line.together.length > 1 ? { together: line.together } : {}),
});

// The review in plain words, one fact a line: the day's review after the
// close, or (`record.live`) the same look at the pool as it stood at
// `record.at` during the session. `top` is the day's strongest group, for a
// day without a line to list. It describes the market and what the list got;
// it gives no advice.
function reviewText(record, top = null) {
  const day = record.live && !record.closed ? "现在" : "当天";
  const note = NOTES[record.basis] ?? NOTES.reason;
  const out = [record.live
    ? `${record.date} ${record.closed ? "收盘" : "盘中"}（${beijingTime(Date.parse(record.at))}）`
    : `${record.date} 收盘复盘`, ""];
  if (record.total === 0) return [...out, record.closed ? "当天没有涨停的。" : "现在还没有涨停的。", "", note].join("\n");
  const topNames = record.ladder.filter((stock) => stock.streak === record.topStreak).map((stock) => stock.name);
  out.push(`涨停 ${record.total} 家，` + (record.topStreak > 1 ? `最高 ${record.topStreak} 连板（${topNames.join("、")}）。` : "没有连板的。") +
    (record.truncated ? `涨停的太多，这里只看了前 ${record.received} 只。` : ""));
  out.push("");
  const industry = record.basis === "industry";
  if (record.lines.length) {
    // A review saved before the stages (no line carries one) lists its lines unstaged.
    const staged = record.lines.some((line) => "stage" in line);
    out.push(industry ? `${day}按行业看，够门槛的（${barWords()}）：` : staged ? `${day}的线（${stageRuleWords()}）：` : `${day}的线：`);
    record.lines.forEach((line, i) => {
      out.push(`${i + 1}. ${nameWords(line)}：` + (line.stage ? line.stage.sentence : `涨停 ${line.limitUpCount} 家，领涨 ${withStreak(line.leader)}。`) + lineSentence(line));
      if (line.members.length) out.push(`   相关个股：${line.members.map(withStreak).join("、")}。`);
    });
  } else if (industry) {
    out.push(`${day}按行业看，没有够门槛的行业。` + (top
      ? `涨停最多的行业是 ${top.name}：${top.limitUpCount} 家，领涨 ${withStreak(brief(top.leader))}。门槛是：${barWords()}。`
      : "涨停的股票都没有行业分组。"));
  } else {
    out.push(`${day}没有主线，也没有在确认、启动的线。` + (top
      ? `涨停最多的线是 ${top.name}：${top.limitUpCount} 家，领涨 ${withStreak(brief(top.leader))}。`
      : "涨停的股票都没有归到哪条线上。"));
  }
  if (record.themes.length) {
    out.push("", "名单里的题材：");
    for (const theme of record.themes)
      out.push(`- ${theme.name}：${theme.size} 只里` + (theme.limitUps.length
        ? `涨停 ${theme.limitUps.length} 只：${theme.limitUps.map(withStreak).join("、")}。`
        : "没有涨停的。") + (Array.isArray(theme.sameLine) && theme.sameLine.length ? `和${theme.sameLine.map((name) => `“${name}”`).join("、")}挂在同一条线上，可以并成一份。` : ""));
  }
  if (record.topStreak > 1) {
    const rungs = new Map();
    for (const stock of record.ladder) rungs.set(stock.streak, [...(rungs.get(stock.streak) ?? []), stock.name]);
    out.push("", `连板：${[...rungs].map(([streak, names]) => `${streak} 连板 ${names.join("、")}`).join("；")}。`);
  }
  out.push("", note);
  return out.join("\n");
}

// A saved line this version can show.
const isRecord = (value) => isObject(value) && value.v === 1 && validDate(value.date) && isText(value.headline) && isText(value.text);

/**
 * @param {object} options
 * @param {{ readLines: Function, appendLine: Function }} options.store the workbench data store
 * @param {{ list: Function }} options.themes the themes service, read only
 * @param {{ look: Function, closeDay: Function }} options.lines the lines
 * service (line-service.mjs): it groups the pool and moves the theme list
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
  lines,
  // The close must be this old, as for the sector board's daily bars.
  settleMs = 300_000,
  // After a failed try the pool is left alone this long, and a day is given
  // up after `maxAttempts` tries; a run() asked for by hand waits `manualGapMs`.
  retryMs = 600_000,
  maxAttempts = 6,
  manualGapMs = 60_000,
  // During the session the pool is looked at this often, through `strongest`:
  // the service behind the page's 最强行业, so the two share one request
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
      (strongest !== null && typeof strongest?.snapshot !== "function") ||
      typeof lines?.look !== "function" || typeof lines?.closeDay !== "function")
    throw new RangeError("Invalid daily review options");
  const zone = wallClock(timeZone); // throws on a zone the runtime does not know
  let records = null; // date -> saved review, read once
  let latest = null;
  let attempt = { date: null, day: null, count: 0, lastAt: -Infinity, error: null };
  let running = null;
  let timer = null;
  // The latest look at a session day's pool (never saved), when the pool was
  // last asked for a look, and how many looks were tried after the close of `late.day`.
  let live = null;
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

  // What the pool of `date` shows, and what the list got for it: the lines
  // service groups the pool and moves the list. `isLive`: a look during the
  // session, not the day's review.
  async function build(date, pool, at, isLive = false) {
    let listed;
    try { listed = themes.list(); } catch { throw new ReviewError(THEMES_UNREADABLE); }
    const looked = await lines.look({ date, stocks: pool.stocks, at: new Date(at).toISOString() });
    const found = Array.isArray(looked?.lines) ? looked.lines : [];
    const kept = shownLines(found).map(keptLine);
    const codesOf = (theme) => [...theme.cores, ...theme.followers].map((member) => member.symbol);
    const ladder = pool.stocks.filter((stock) => stock.streak > 1)
      .sort((a, b) => b.streak - a.streak || (a.firstSealTime ?? Infinity) - (b.firstSealTime ?? Infinity) || compareText(a.symbol, b.symbol))
      .map((stock) => ({ ...brief(stock), industry: stock.industry }));
    const bySymbol = new Map(pool.stocks.map((stock) => [stock.symbol, stock]));
    // The themes on the list after the look that share a line (the agent's are folded at the look): theme id -> the others' names.
    const sameLine = new Map();
    try {
      if (typeof lines.state === "function")
        for (const list of themesSharingLines({ state: lines.state(), themes: themes.list() }).values())
          for (const { theme } of list) sameLine.set(theme.id, list.filter((e) => e.theme.id !== theme.id).map((e) => e.theme.name));
    } catch { /* not said */ }
    const record = {
      v: 1,
      date,
      // A look during the session says when the pool stood so (`at`) and
      // whether the market had closed by then; only the day's review is ever
      // saved, with the time it was made.
      ...(isLive ? { live: true, at: new Date(at).toISOString(), closed: at >= closeOf(date) } : { reviewedAt: new Date(at).toISOString() }),
      // During the session, the lines service's hint of Tonghuashun's new words (only shown).
      ...(isLive && Array.isArray(looked?.newWords) && looked.newWords.length ? { newWords: looked.newWords } : {}),
      total: pool.total,
      received: pool.received,
      truncated: pool.truncated,
      topStreak: Math.max(...pool.stocks.map((stock) => stock.streak)),
      // Only a look that says it grouped by reason is taken as one.
      basis: looked?.basis === "reason" ? "reason" : "industry",
      unlabelled: Number.isSafeInteger(looked?.unlabelled) ? looked.unlabelled : 0,
      headline: null,
      lines: kept,
      strongest: rankIndustries(pool.stocks).filter((group) => group.industry !== UNLABELLED).slice(0, 5)
        .map((group) => ({ industry: group.industry, limitUpCount: group.limitUpCount, leader: brief(group.leader) })),
      // The themes the list held before this review, and their limit-ups of the day.
      themes: listed.filter((theme) => !kept.some((line) => line.outcome === "added" && line.themeId === theme.id)).map((theme) => {
        const members = [...new Set(codesOf(theme))];
        return { id: theme.id, name: theme.name, size: members.length,
          limitUps: members.filter((symbol) => bySymbol.has(symbol)).map((symbol) => brief(bySymbol.get(symbol))).sort((a, b) => b.streak - a.streak),
          ...(sameLine.has(theme.id) ? { sameLine: sameLine.get(theme.id) } : {}) };
      }),
      ladder,
    };
    record.headline = headlineOf(kept, record.basis);
    record.text = reviewText(record, found[0] ?? null);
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
      let saved = false;
      try {
        // Looked at once more, so two workbenches that reviewed side by side
        // leave one line for the day (not a lock: at the same instant both write).
        reload();
        if (!records.has(date)) {
          store.appendLine(FILE, record);
          saved = true;
          records.set(date, record);
          if (!latest || record.date >= latest.date) latest = record;
        }
      } catch { throw new ReviewError(NOT_SAVED); }
      attempt.error = null;
      // The day has its review: the looks made during its session are done with.
      if (live?.date === date) live = null;
      log(`收盘复盘 ${date}：${records.get(date).headline}`);
      // The closed day goes to the lines service once, by the service that saved its review.
      if (saved) {
        try {
          await lines.closeDay({ date, stocks: pool.stocks, at: record.reviewedAt });
        } catch (error) {
          log(`收盘复盘 ${date}：收盘后的线没交出去：${error?.message ?? error}`);
        }
      }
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

  // One look at today's pool as the page's 最强行业 has it: the same picture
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
    // it is not a second look.
    if (live?.date === today && Date.parse(live.at) === at) return;
    if (snap.state === "empty") {
      const record = { v: 1, date: today, live: true, at: new Date(at).toISOString(), closed: at >= closeOf(today), total: 0, received: 0, truncated: false,
        topStreak: 0, basis: "reason", unlabelled: 0, headline: "还没有涨停的", lines: [], strongest: [], themes: [], ladder: [] };
      record.text = reviewText(record);
      live = record;
      return;
    }
    if (snap.state !== "ok") return;
    const pool = checkedPool({
      stocks: snap.groups.flatMap((group) => (Array.isArray(group?.members) ? group.members : [])),
      total: snap.total, truncated: snap.truncated, quoteDate: today,
    }, today);
    const record = await build(today, pool, at, true);
    const added = record.lines.filter((line) => line.outcome === "added").map((line) => line.themeName);
    if (added.length) log(`盘中 ${beijingTime(at)}：加了题材 ${added.join("、")}`);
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
  // A review (or a look) as it reads now. It was made before the model
  // answered: the lines service says what became of its candidates since, and
  // the headline and the text follow. Nothing is saved; a lines service that
  // cannot read them again, or fails to, leaves the review as it was made.
  function current(record) {
    if (!record || !Array.isArray(record.lines) || typeof lines.recheck !== "function") return record;
    let shown;
    try { shown = lines.recheck(record.lines); } catch { return record; }
    if (!Array.isArray(shown) || shown.length !== record.lines.length || shown.every((line, i) => line === record.lines[i])) return record;
    const next = { ...record, lines: shown, headline: headlineOf(shown, record.basis) };
    next.text = reviewText(next);
    return next;
  }
  // The look to show: today's, until the day has its review.
  const liveShown = () => (live && !records.has(live.date) && (!latest || live.date > latest.date) ? current(structuredClone(live)) : null);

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
      review: latest ? current(structuredClone(latest)) : null,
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
    return { date, review: records.has(date) ? current(structuredClone(records.get(date))) : null, live: shown?.date === date ? shown : null };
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
    // When the timer reviews `date` (ms), for the new words' fetch before it; null with the timer off.
    dueAt: (date) => (time && validDate(date) ? dueAt(date) : null),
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

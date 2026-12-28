// The market page: where the money is, who leads, how the leader is doing
// today. It shows the board the server builds (themes, their leaders, the
// owner's own stocks), the day's strongest industries from the limit-up pool,
// and the selected leader's daily candles. Board data stays on this page:
// other modules get the watchlist codes only (the watchlist editor gets names).
import { createCoreSectorUI } from "./core-sector-ui.js";
import { INDICES, INDEX_NAMES } from "./market-defaults.js";
import { esc, readJson, writeJson } from "./page-io.js";
import { icon } from "./shell-ui.js";
import { createWatchEditor } from "./watch-editor.js";

const HISTORY_TTL_MS = 300000;
const HISTORY_RETRY_MS = 60000;
// The daily review changes once a day: with no day waiting for its review, it is read again after this long.
const REVIEW_TTL_MS = 300000;
// The board waits for the holdings, the quotes and up to 8 s of sector data.
const BOARD_TIMEOUT_MS = 20000;
const MAX_THEME_NAME = 12;
const MAX_FOLLOWERS = 20;
// The codes a theme's stock can show its daily K for: the main board, and
// ChiNext and STAR (the server reads those only for a stock on a theme's list).
const CHARTED = /^(sh60\d{4}|sh688\d{3}|sz00\d{4}|sz30\d{4})$/;
const MINUS = "−";
const VIEWS = [["mine", "我关注的"], ["top", "最强行业"]];
const STALE_QUOTES = "行情暂时拿不到，下面是上一次的数据。";
const NO_QUOTES = "行情暂时拿不到。";
const NO_CALENDAR = "交易日历还没补到这一天，价格日期没法核对。";
// What the daily bars give the board: the sector index's change, and each
// leader's streak wording and strength against the sector. The followers and
// the up/down count come from the quotes.
const NO_SECTORS = "板块日线暂时拿不到，板块指数的涨跌、龙头的连板和强弱先不显示。";
const STALE_SECTORS = "板块日线有一部分不是最新的，板块指数的涨跌、龙头的连板和强弱可能还是上一个交易日的。";
// Sector states that need no sentence; any other one (stale, or one this page
// does not know) may be missing followers' changes, breadth and 比板块强/弱.
const SECTORS_IN_FULL = new Set(["fresh", "cached"]);
const NO_THEMES = '还没有题材。加一个题材，或者去"最强行业"里点关注。';
const POOL_DOWN = "涨停池暂时拿不到。";
const ROLE_NOTE = "事件是行情算出来的，身份是你定的。P 号是《轮回》原文的段落。";
const TRACK_NOTE = "题材和身份是你自己定的名单。没分身份的题材，你定的标龙头，自动复盘加的标领涨。轨迹是近 11 个交易日，今天那一格盘中跟着涨停池更新。名字下面的“起爆以来”，从题材起爆日的前一天收盘算到现在，全题材一个起点；起爆日是配着当天的驱动定的，没定起爆日的题材不比涨幅。";
// What a theme's events were compared among (the board's `compare`).
const NO_WORDS = "这个题材没设涨停原因的关键词，先后只在名单里比。";
const ALL_LIST = "这几天还没有涨停原因，先后只在名单里比。";
const ALL_THEME = "先后比的是当天同题材的全部涨停，按同花顺的涨停原因找。";
// The ids the daily review gives the themes it adds.
// Themes the agent made: the old daily review's (auto-日期-序号) and a line's (line-线的编号).
const AUTO_THEME_RE = /^(?:auto-\d{8}-|line-)/;
// "先不动" on a 断板 question holds for the day it was asked on.
const ASKED_KEY = "lunhui.market.roleAsked";
const COLLAPSED_KEY = "lunhui.market.collapsedThemes";
const CHEVRON = '<svg class="role-more" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l3 3 3-3"></path></svg>';
const NOT_SAVED = "没保存上，稍后再试。";
// A theme without its ignition day: the days its own limit-ups stood out (Task 10, the owner's canvas).
const NO_IGNITION = "起爆日还没定。";
const CANDIDATES_LEAD = "下面是这条线自己涨停家数冒头的日子，只数家数，不看 K 线涨了多少。";
const CANDIDATE_WHY = { first: "第一次满 3 家", jump: "比前一天翻倍还多" };
const MAX_HEADLINES = 5;
const MAX_DRIVER = 160;
// The day-by-day table: among whom its 先后 were compared, as the board did (its `compare`).
const LIST_SCOPE = "先后只在名单里比";
const THEME_SCOPE = "先后在同题材当天全部涨停里比";
const TABLE_NOTE = "今天那一行盘中跟着涨停池更新，前面的日子收盘后定下来。";
// The model's answer on a theme (stage 2B, the owner's sketch MainAnswer of 2026-12-15).
const IDENTITY_NOTE = "实线是你定的，虚线是模型提的；依据是规则算出的事件，段落号跟着事件走";
// The identities the owner can settle one of, as the model's answer words them (line-answer-contract.mjs, without 还看不出).
const IDENTITY_WORDS = ["总龙", "前总龙", "龙头", "前龙头", "卡位", "补涨龙", "前补涨龙", "活口", "助攻", "跟风", "淘汰"];
const TAUGHT_WAITS = "已经定下。下一次收盘后那一轮一起判。";
const MODEL_OFF = "已经定下。模型关着，这次没判。";
const KEPT = "名单改好了 · 原因存下了 · ";
const ADOPT_NOTE = "采纳只换这一只的身份，名单里别的不动；可以在复盘栏撤回。";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const cls = (name) => (name ? ` class="${name}"` : "");
// Half away from zero after dropping binary noise.
const round = (value, digits) => (Math.sign(value) * Math.round(Number((Math.abs(value) * 10 ** digits).toPrecision(12)))) / 10 ** digits;
const tone = (value, digits = 1) => (!finite(value) ? "" : round(value, digits) > 0 ? "up" : round(value, digits) < 0 ? "down" : "");
function pct(value, digits = 1) {
  if (!finite(value)) return "—";
  const r = round(value, digits);
  return `${r > 0 ? "+" : r < 0 ? MINUS : ""}${Math.abs(r).toFixed(digits)}%`;
}
const price = (value) => (finite(value) ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
const count = (value) => (finite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—");
// Beijing time of an ISO instant, hours and minutes, with seconds if asked.
function clock(iso, seconds = false) {
  const date = new Date(iso ?? "");
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23" }).format(date);
}

// Beijing month and day of an ISO instant, "12-23"; "" for none.
function beijingDay(iso) {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) ? new Date(at + 8 * 3600000).toISOString().slice(5, 10) : "";
}

const breadthText = (b) => {
  if (!b) return "";
  const missing = b.total - b.up - b.down - b.flat;
  return `样本 ${b.total} 只：${b.up} 涨 ${b.down} 跌${missing > 0 ? `，${missing} 只没数据` : ""}`;
};
const streakWords = ({ streak, brokenCount }) => `${streak === 1 ? "首板" : `${streak} 连板`}${brokenCount > 0 ? `，炸过 ${brokenCount} 次` : ""}`;
const themeName = (industry) => [...industry].slice(0, MAX_THEME_NAME).join("");
// A quote that is neither live nor an ordinary close says so beside its
// change; the session itself is said once, on the freshness line.
const QUIET_QUALITIES = new Set(["current", "close"]);
const flag = (row) => (row.quality && !QUIET_QUALITIES.has(row.quality) && isText(row.qualityLabel) ? `<span class="wb-flag">${esc(row.qualityLabel)}</span>` : "");
const shownChange = (row) => (finite(row.last) ? row.changePercent : null);
const validBar = (bar) => typeof bar?.date === "string" && ["open", "high", "low", "close"].every((key) => finite(bar[key]) && bar[key] > 0);
const isBoard = (data) => Array.isArray(data?.indices) && Array.isArray(data.themes) && Array.isArray(data.others) &&
  data.themes.every((theme) => Array.isArray(theme?.leaders) && Array.isArray(theme.yours) && Array.isArray(theme.followers));
const isPool = (data) => typeof data?.state === "string" && Array.isArray(data.groups) &&
  data.groups.every((group) => isText(group?.industry) && group.leader && Array.isArray(group.members));

// A theme's rows: its members as the board lists them (every member, by
// identity, or the leaders and the follower the rules take as the lead), or,
// from a board without them, its leaders labelled 龙头.
const rowsOf = (theme) => (Array.isArray(theme?.members) ? theme.members
  : list(theme?.leaders).map((leader) => ({
    ...leader, ...(AUTO_THEME_RE.test(String(theme?.id)) ? { short: "领涨", tone: "plain" } : { short: "龙头", tone: "solid" }),
    leader: true, cells: [], evidence: leader.streakText ?? "", events: [],
  })));
// The themes strongest first, by the board's `strength`: today's limit-ups on
// the list, then the highest streak among them, then the list's average
// change. A theme without one of these numbers comes after those with it;
// themes the numbers cannot tell apart keep the board's order.
const STRENGTH_KEYS = ["limitUps", "topStreak", "averageChange"];
export function byStrength(items) {
  const compare = (a, b) => {
    for (const key of STRENGTH_KEYS) {
      const x = a.strength?.[key], y = b.strength?.[key];
      if (finite(x) && finite(y) && x !== y) return y - x;
      if (finite(x) !== finite(y)) return finite(x) ? -1 : 1;
    }
    return 0;
  };
  return [...items].sort(compare);
}
const STRENGTH_NOTE = "题材按强度排：先比今天名单里涨停几只，再比其中最高几板，再比名单里个股的平均涨幅。盘中跟着行情变。";
const TONES = new Set(["solid", "line", "plain"]);
// A seal time the pool gives as a number, 93400 for 09:34:00; "" for anything else.
function hhmm(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 235959) return "";
  const text = String(value).padStart(6, "0");
  return `${text.slice(0, 2)}:${text.slice(2, 4)}`;
}
const toned = (value) => `<span${cls(tone(value))}>${pct(value)}</span>`;
// One cell of the day-by-day table: "5板 09:34 炸6 13:43" (first seal, times
// broken, last seal), "首板 09:32 一次封死", "2板 一字", with the turnover on a
// second line; "炸板 +3.1%"; "跌停"; the change alone, with "量 2.5 倍" when the
// volume was twice the day before or more; nothing for a day it does not know.
function tableCell(cell) {
  if (cell?.k === "up") {
    const parts = [Number.isSafeInteger(cell.streak) && cell.streak > 0 ? (cell.streak === 1 ? "首板" : `${cell.streak}板`) : "涨停"];
    if (cell.type === "一字") parts.push("一字");
    else {
      if (hhmm(cell.first)) parts.push(hhmm(cell.first));
      if (Number.isSafeInteger(cell.broken) && cell.broken > 0) parts.push(`炸${cell.broken}`, ...(hhmm(cell.last) ? [hhmm(cell.last)] : []));
      else if (cell.broken === 0) parts.push("一次封死");
    }
    const turnover = finite(cell.turnover) ? `<small>换手 ${round(cell.turnover, 1).toFixed(1)}%</small>` : "";
    return `<span class="up lad-sealed">${esc(parts.join(" "))}</span>${turnover}`;
  }
  if (cell?.k === "touch") return `炸板${finite(cell.change) ? ` ${toned(cell.change)}` : ""}`;
  if (cell?.k === "down") return '<span class="down lad-sealed">跌停</span>';
  if (cell?.k === "none" && finite(cell.change))
    return `${toned(cell.change)}${finite(cell.volumeTimes) && cell.volumeTimes >= 2 ? `<small> 量 ${round(cell.volumeTimes, 1).toFixed(1)} 倍</small>` : ""}`;
  return "";
}
// The day's limit-ups and limit-downs across the market: "62 / 4".
function marketCell(up, down) {
  if (!finite(up) && !finite(down)) return "";
  const one = (value, look) => (finite(value) ? `<span${cls(value > 0 ? look : "")}>${count(value)}</span>` : "<span>—</span>");
  return `${one(up, "up")} / ${one(down, "down")}`;
}
const md = (date) => (typeof date === "string" ? date.slice(5) : "");
const boardWords = (n) => (n === 1 ? "首板" : `${n} 板`);
const CELL_WORDS = { up: (c) => boardWords(c.n), one: (c) => `${boardWords(c.n)}（一字）`, touch: () => "碰过板没封住", down: () => "跌停" };
// One day of a track: the board count (red; dark red for 一字), an empty red
// box for a touch that did not hold, 跌 on green for a close at the
// limit-down, a grey dot for no board, nothing for a day without data.
function cell(day, last) {
  const at = last ? " is-today" : "";
  if (day?.k === "up" || day?.k === "one") return `<span class="cell is-${day.k}${at}">${Number.isSafeInteger(day.n) ? day.n : ""}</span>`;
  if (day?.k === "touch" || day?.k === "gap") return `<span class="cell is-${day.k}${at}"></span>`;
  if (day?.k === "down") return `<span class="cell is-down${at}">跌</span>`;
  return `<span class="cell is-none${at}"></span>`;
}
function track(row, dates) {
  const days = list(row.cells);
  if (!days.length || days.length !== dates.length) return '<div class="track"></div>';
  const said = days.map((day, i) => (Object.hasOwn(CELL_WORDS, day?.k ?? "") ? `${md(dates[i])} ${CELL_WORDS[day.k](day)}` : "")).filter(Boolean);
  const label = `近 ${days.length} 个交易日：${said.length ? said.join("，") : "没有涨停、炸板或跌停"}。`;
  return `<div class="track" role="img" aria-label="${esc(label)}">${days.map((day, i) => cell(day, i === days.length - 1)).join("")}</div>`;
}
const LEGEND = '<div class="track-legend"><span><span class="cell is-up">3</span>第几板，连着算</span><span><span class="cell is-one">2</span>一字板</span>' +
  '<span><span class="cell is-touch"></span>碰过板没封住</span><span><span class="cell is-down">跌</span>跌停</span><span><span class="cell is-none"></span>没板</span></div>';

// Compute moving averages before slicing, so the left of a short range
// uses the preceding closes too. Never extend a line into missing history.
const periods = [5, 10];
const chartWidth = 524, plotWidth = 464;
const average = (all, i, n) => i + 1 < n ? null :
  all.slice(i + 1 - n, i + 1).reduce((sum, bar) => sum + bar.close, 0) / n;
const barText = (bar) => `${bar.date}  开 ${price(bar.open)}  高 ${price(bar.high)}  低 ${price(bar.low)}  收 ${price(bar.close)}  量 ${count(bar.volumeShares)} 股`;

function candles(name, all, range) {
  const bars = range ? all.slice(-range) : all;
  const averages = periods.map((n) => bars.map((_, i) => average(all, all.length - bars.length + i, n)));
  const lines = averages.flat().filter(finite);
  const min = Math.min(...bars.map((bar) => bar.low), ...lines);
  const max = Math.max(...bars.map((bar) => bar.high), ...lines);
  const volume = Math.max(0, ...bars.map((bar) => bar.volumeShares).filter(finite));
  const span = Math.max(max - min, max * 0.005, 0.01), lo = min - span * 0.06, hi = max + span * 0.06;
  const right = plotWidth, top = 14, bottom = 216, base = volume ? 282 : bottom;
  const step = right / bars.length, width = Math.min(20, step * .68);
  const x = (i) => step * (i + .5);
  const y = (v) => top + ((hi - v) / (hi - lo)) * (bottom - top);
  const at = (v) => v.toFixed(1);
  const grid = Array.from({ length: 5 }, (_, i) => {
    const value = lo + (hi - lo) * i / 4, yy = y(value);
    return `<line x1="0" x2="${right}" y1="${at(yy)}" y2="${at(yy)}"/><text x="522" y="${at(yy + 4)}" text-anchor="end">${price(value)}</text>`;
  }).join("");
  const days = bars.map((bar, i) => {
    const cx = at(x(i)), left = at(x(i) - width / 2);
    const height = volume && finite(bar.volumeShares) ? 53 * bar.volumeShares / volume : 0;
    return `<g class="${bar.close >= bar.open ? "up" : "down"}"><title>${esc(barText(bar))}</title>` +
      `<line x1="${cx}" x2="${cx}" y1="${at(y(bar.high))}" y2="${at(y(bar.low))}"/>` +
      `<rect x="${left}" y="${at(Math.min(y(bar.open), y(bar.close)))}" width="${at(width)}" height="${at(Math.max(1, Math.abs(y(bar.open) - y(bar.close))))}"/>` +
      (height > 0 ? `<rect opacity=".65" x="${left}" y="${at(base - height)}" width="${at(width)}" height="${at(height)}"/>` : "") + "</g>";
  }).join("");
  const curves = averages.map((values, k) => {
    const points = values.map((v, i) => finite(v) ? `${at(x(i))},${at(y(v))}` : "").join(" ").trim();
    return points ? `<polyline class="ma-${periods[k]}" points="${points}"/>` : "";
  }).join("");
  const ticks = Math.min(5, bars.length);
  const dates = Array.from({ length: ticks }, (_, j) => {
    const i = Math.round(j * (bars.length - 1) / Math.max(ticks - 1, 1));
    return `<text x="${j === 0 ? 0 : j === ticks - 1 ? right : at(x(i))}" y="${base + 22}" text-anchor="${j === 0 ? "start" : j === ticks - 1 ? "end" : "middle"}">${esc(md(bars[i].date))}</text>`;
  }).join("");
  const axis = volume ? `<line x1="0" x2="${right}" y1="${base}" y2="${base}"/><text x="522" y="${base - 20}" text-anchor="end">成交量</text>` : "";
  return `<svg class="wb-candles" viewBox="0 0 ${chartWidth} ${base + 28}" role="img" aria-label="${esc(name)}近 ${bars.length} 个交易日的日 K 线，${esc(bars[0].date)} 至 ${esc(bars.at(-1).date)}">` +
    `${grid}${days}${curves}${dates}${axis}<line class="chart-guide" y1="${top}" y2="${base}" hidden/></svg>`;
}

// The latest answer of a theme's line, as the board passes it; null without one.
const answerOf = (theme) => (isText(theme?.answer?.latest?.id) && isText(theme.answer.latest.day) ? theme.answer.latest : null);
// What the model proposes for a stock: its identity, and the host's suffix after a comma.
const proposalText = (stock) => [stock.identity, stock.suffix].filter(isText).join("，");
// Only a stock on the theme's list (a member, a leader or a follower the board sends) can be given an identity on it.
const isListed = (theme, symbol) => [rowsOf(theme), theme.members, theme.leaders, theme.followers].some((items) => list(items).some((item) => item?.symbol === symbol));
// The re-judge of a line just taught, while it is under way; "" when it is not.
const JUDGING = { queued: "排着队，轮到了就重判这条线", running: "正在重判这条线，约两三分钟", plan: "排在预案后面，等它跑完再判。" };
const underWay = (judging) => (Object.hasOwn(JUDGING, judging?.state ?? "") ? KEPT + JUDGING[judging.state] : "");
const unstopped = (reason) => (isText(reason) ? reason.trim().replace(/[。.]+$/, "") : "");
// Why it was not judged at once. The next close's round is promised only where
// it can be kept: not with the day's twelve used, the day's record gone, or
// Codex not set up. The reasons are line-model.mjs's, line-answerer.mjs's and line-service.mjs's.
function leftWords(reason) {
  if (reason === "模型关着。") return MODEL_OFF;
  if (/^今天答案已经跑满/.test(reason ?? "")) return "今天的次数用完了，已经定下。等有次数了再判。";
  if (/^今天重判已经/.test(reason ?? "")) return "今天重判的次数用完了，已经定下。下一次收盘后那一轮一起判。";
  const said = `这次没当场判${isText(reason) ? `：${unstopped(reason)}` : ""}。`;
  return reason === "那天的行情记录已经不在了。" || /Codex CLI/.test(reason ?? "") ? said : `${said}下一次收盘后那一轮一起判。`;
}
// What settling a rule came to, as the server answered; `sent`: the words the
// owner sent to be recorded. A rule in other words, from an earlier try, is quoted.
function settledWords({ settled, rule }, sent) {
  if (settled?.choice === "same") return "这层意思你以前定过，这次没用上。";
  const gone = list(settled?.voided).length;
  const kept = settled?.choice === "only" ? "只管这一只，没有写成规矩。"
    : isText(rule?.text) && rule.text !== sent ? `规矩记下了：“${rule.text}”` : "规矩记下了。";
  return kept + (gone ? `旧的规矩作废了 ${gone} 条。` : "");
}
// An identity and a reason (spaces are none) before 定下 can be pressed.
const canSettle = (draft) => !draft.sending && IDENTITY_WORDS.includes(draft.identity) && isText(draft.why);

export function createMarketPage({
  onChange, toast, openModal, closeModal, getToken,
  storage = globalThis.localStorage,
  coreSectorUI = createCoreSectorUI({ onChange }),
  editTheme = () => {},
  // The markup of a theme's entries from the news tab, or null to say the tab is not there.
  themeNews = null,
  newOpId = () => crypto.randomUUID(),
}) {
  // Keep the user's layout by theme ID, independent of the board's order and
  // of the open tables within each theme. New themes start expanded.
  let collapsed;
  try { collapsed = new Set(list(JSON.parse(storage?.getItem?.(COLLAPSED_KEY) ?? "[]")).filter(isText)); }
  catch { collapsed = new Set(); }
  const state = {
    active: false, view: "mine", paused: false, offline: globalThis.navigator?.onLine === false,
    board: null, boardFailed: false, loading: false,
    pool: null, poolFailed: false,
    theme: null, symbol: null, // the selected theme and stock; the first of each when unset or gone
    open: null, // "themeId:symbol" of the stock whose history is unfolded
    reviewOpen: false, following: false,
    range: 0, expanded: new Set(), // 0 shows all available daily candles
    newsOpen: false,
    daily: null, dailyOpen: false, // the latest daily review as the server keeps it, and whether it is unfolded
    candidate: null, // "themeId:date" of the candidate ignition day unfolded; one at a time
    drivers: {}, // "themeId:date" -> the driver typed for that day
    igniting: false, // a 定为起爆日 save is out
    allEvents: null, // "themeId:symbol" of the stock whose 全部事件 is unfolded under its identity
    adopting: false, // an 采纳 or 采纳起爆日 is out
    asks: {}, // "themeId:symbol" -> { answerId, message }: what the server asks before that 采纳
    // "themeId:symbol" -> the 不对，我来定 form open on that stock: the answer it
    // was opened on, what is typed, the opId of the try (kept until the words
    // change, so a retry is the same operation), what the last try was told.
    teaching: {},
    voiding: false, // a 撤 is out
    // example id -> what the owner did to the rule drafted from it: the draft's
    // own text, the old rules ticked, the words while 改几个字再记 is open (else
    // null), whether it is out, what the last try was told.
    rules: new Map(),
    settled: new Set(), // the examples settled on this page: a board read before that still has the proposal
  };
  const history = new Map(); // code -> { bars, adjustment, at }
  const reads = {}; // kind -> the AbortController of the read of that kind still out
  let timer, boardId = 0, poolId = 0, historyId = 0, themesId = 0, dailyId = 0, dailyAt = 0;
  let historyFor = null, historyLoading = false, historyFailed = null;
  const changed = () => { if (state.active) onChange(); };
  // The same for what the owner's own write brought back: it waits for less (createRedraw).
  const answered = () => { if (state.active) onChange({ own: true }); };
  let rereading = false; // the board read out, or the next, is the one after such a write

  // On a single column the chart follows the selected row in the list.
  const narrow = globalThis.matchMedia?.("(max-width: 970px)");
  narrow?.addEventListener("change", changed);
  const inlineChart = () => narrow?.matches && state.view === "mine";
  const themes = () => byStrength(list(state.board?.themes));
  const selectedTheme = () => themes().find((theme) => theme.id === state.theme) ?? themes()[0] ?? null;
  const selectedLeader = (theme = selectedTheme()) => {
    const rows = rowsOf(theme);
    return rows.find((row) => row.symbol === state.symbol) ??
      list(theme?.yours).find((row) => row.symbol === state.symbol) ?? rows[0] ?? null;
  };
  // A code's name as the board knows it, for the watchlist dialog.
  function nameOf(symbol) {
    const rows = [...themes().flatMap((theme) => [...rowsOf(theme), ...theme.leaders, ...theme.yours]), ...list(state.board?.others)];
    const name = rows.find((row) => row.symbol === symbol)?.name;
    return isText(name) && name !== symbol ? name : "";
  }
  const watchEditor = createWatchEditor({ openModal, closeModal, toast, getToken, storage, nameOf, onChanged: () => reload() });

  // One read of each kind at a time: a new read aborts the one it replaces,
  // and leaving the page aborts them all. Writes are never aborted.
  async function read(kind, url, options = {}) {
    reads[kind]?.abort();
    const controller = (reads[kind] = new AbortController());
    try {
      return await readJson(url, { ...options, signal: controller.signal });
    } finally {
      if (reads[kind] === controller) delete reads[kind];
    }
  }

  // A taught line is being judged again: its answer is a few minutes away. A
  // board that cannot be read says nothing new of it. One behind a plan round
  // may wait an hour, and every read asks for the quotes: it keeps the usual pace.
  const rejudging = () => !state.boardFailed && allTaught().some((item) => ["queued", "running"].includes(item.judging?.state));
  function schedule() {
    clearTimeout(timer);
    if (state.active && !state.paused && !state.offline && !document.hidden)
      timer = setTimeout(() => poll({ timed: true }), state.board?.session?.isOpen || rejudging() ? 15000 : 60000);
  }

  // The four index charts share the daily-bar budget with the leader's K.
  // Keep only completed days. Today's point always follows the board, even
  // when the history service has already supplied a bar for that date.
  const trends = new Map();
  const indexKey = (symbol) => `lunhui.index.v1.${symbol}`;
  const validDay = (date) => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    finite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
  const timelyIndex = (row) => INDICES.includes(row?.symbol) && QUIET_QUALITIES.has(row.quality) && finite(row.last) && row.last > 0;
  function closedDays(bars, day) {
    const byDate = new Map();
    for (const bar of list(bars))
      if (validDay(bar?.date) && bar.date < day && finite(bar.close) && bar.close > 0) byDate.set(bar.date, bar.close);
    return [...byDate.keys()].sort().slice(-44).map((date) => ({ date, close: byDate.get(date) }));
  }
  function indexTrend(row) {
    if (state.offline || state.boardFailed || !timelyIndex(row) || state.board?.calendarMissing) return [];
    const entry = trends.get(row.symbol);
    if (!entry?.bars.length || entry.day !== state.board?.session?.expectedQuoteDate) return [];
    return [...entry.bars, { date: entry.day, close: row.last }];
  }
  async function loadIndexTrend(row, day) {
    if (!timelyIndex(row) || trends.get(row.symbol)?.day === day) return;
    const { symbol } = row;
    const key = indexKey(symbol);
    // Reserve the day before awaiting the read. A failed request is not
    // retried by every board refresh, even if browser storage is blocked.
    const entry = { day, bars: [] };
    trends.set(symbol, entry);
    try {
      const saved = JSON.parse(storage?.getItem(key) ?? "null");
      if (saved?.day === day) entry.bars = closedDays(saved.bars, day);
    } catch { /* no usable local copy */ }
    if (entry.bars.length) return;
    let data;
    try {
      data = await read(key, `/api/market/history?symbol=${symbol}`);
    } catch { return; }
    if (!state.active || trends.get(symbol) !== entry || data?.symbol !== symbol ||
        data.cache?.state === "stale" || data.cache?.state === "unavailable") return;
    entry.bars = closedDays(data.bars, day);
    if (!entry.bars.length) return;
    try { storage?.setItem(key, JSON.stringify(entry)); } catch { /* keep in memory */ }
    changed();
  }

  // Reads the board, and the pool when that view shows; settles when both are done.
  async function readBoard({ timed = false } = {}) {
    clearTimeout(timer);
    if (state.offline) return changed();
    const id = ++boardId;
    state.loading = true;
    const pool = state.view === "top" ? loadPool() : undefined;
    loadDaily();
    changed();
    let data = null;
    try {
      data = await read("board", "/api/market/board", { timeoutMs: BOARD_TIMEOUT_MS });
      if (!isBoard(data)) data = null;
    } catch { /* counted as a failed read below */ }
    if (id === boardId) {
      if (data) {
        state.board = data;
        dropRules();
      }
      // The theme picked by default is the strongest at the first read; it
      // stays picked when the order changes later in the session.
      if (data && state.theme === null) state.theme = themes()[0]?.id ?? null;
      state.boardFailed = !data;
      state.loading = false;
      loadHistory(selectedLeader()?.symbol, { timed });
      const day = data?.session?.expectedQuoteDate;
      if (!state.offline && !data?.calendarMissing && validDay(day)) {
        for (const row of data.indices) loadIndexTrend(row, day);
      }
      (rereading ? answered : changed)();
      rereading = false;
      schedule();
    }
    await pool;
  }
  // The timer's and 刷新's read: skipped while a board read is already out.
  const poll = (how) => (state.active && !state.loading ? readBoard(how) : Promise.resolve());
  // After a save the read already out may predate it: it is aborted and read again.
  const reload = () => (state.active ? readBoard() : Promise.resolve());
  const reread = () => { rereading = state.active; return reload(); };
  async function loadPool() {
    const id = ++poolId;
    changed();
    try {
      const data = await read("pool", "/api/market/strongest");
      if (id !== poolId) return;
      if (!isPool(data)) throw new Error("涨停池响应格式异常");
      state.pool = data;
      state.poolFailed = false;
    } catch {
      if (id === poolId) state.poolFailed = true;
    } finally {
      if (id === poolId) changed();
    }
  }
  // The latest daily review and, during a session, the server's latest look
  // at the pool. While the session is open, a look is showing, or a day is
  // still to be reviewed, it is read with every board read, so a change shows
  // within one refresh; otherwise what was read is kept for 300 seconds. A
  // failed read keeps what is shown and is tried again with the next board read.
  async function loadDaily() {
    const settled = state.daily && !state.daily.pending && !state.daily.live && state.board?.session?.isOpen !== true;
    if (settled && Date.now() - dailyAt < REVIEW_TTL_MS) return;
    const id = ++dailyId;
    try {
      const data = await read("daily", "/api/review");
      if (id !== dailyId) return;
      state.daily = data;
      dailyAt = Date.now();
      changed();
    } catch { /* the review is an extra: the page stays as it is */ }
  }
  // Daily bars of a theme's stock, kept for 300 seconds. Outside the session the
  // timer asks again for one that failed once a minute, though a re-judge has it
  // read the board more often.
  const historyDown = new Map(); // code -> when the try that failed began
  async function loadHistory(symbol, { timed = false } = {}) {
    if (!symbol || !CHARTED.test(symbol)) return;
    const cached = history.get(symbol);
    if ((cached && Date.now() - cached.at < HISTORY_TTL_MS) || (historyLoading && historyFor === symbol)) return;
    const at = Date.now();
    if (timed && state.board?.session?.isOpen !== true && at - (historyDown.get(symbol) ?? -Infinity) < HISTORY_RETRY_MS) return;
    const id = ++historyId;
    historyFor = symbol; historyLoading = true; historyFailed = null;
    changed();
    try {
      const data = await read("history", `/api/market/history?symbol=${encodeURIComponent(symbol)}`);
      const bars = list(data?.bars).filter(validBar);
      if (!bars.length) throw new Error("没有日 K");
      history.set(symbol, { bars, adjustment: data.adjustment, stale: data.cache?.state === "stale", at: Date.now() });
    } catch {
      if (id === historyId) {
        historyFailed = symbol;
        historyDown.set(symbol, at);
      }
    } finally {
      if (id === historyId) { historyLoading = false; changed(); }
    }
  }
  async function follow(industry) {
    const group = list(state.pool?.groups).find((item) => item.industry === industry);
    if (!group || state.following) return;
    const member = ({ symbol, name }) => (isText(name) ? { symbol, name } : { symbol });
    const name = themeName(industry);
    const id = `t-${Date.now().toString(36)}`;
    state.following = true;
    changed();
    const result = await writeJson("PUT", `/api/themes/${id}`, {
      name,
      index: null,
      cores: [member(group.leader)],
      followers: group.members.filter((item) => item.symbol !== group.leader.symbol).slice(0, MAX_FOLLOWERS).map(member),
    }, { getToken }).catch(() => null);
    state.following = false;
    if (result?.ok) {
      Object.assign(state, { view: "mine", theme: id, symbol: null });
      toast(`已关注${name}。`);
      reread();
    } else toast(result?.message ?? NOT_SAVED);
    answered();
  }
  // 定为起爆日: the theme as saved goes back with the day and its driver (what
  // is left out the server keeps), then the board is read again.
  async function ignite(themeId, date) {
    const key = `${themeId}:${date}`;
    const driver = String(state.drivers[key] ?? "").trim();
    if (!isText(themeId) || !isText(date) || !driver || state.igniting) return;
    state.igniting = true;
    changed();
    let saved = null, readFailed = false;
    try {
      saved = list((await readJson("/api/themes"))?.themes).find((item) => item?.id === themeId) ?? null;
    } catch { readFailed = true; }
    let result = null;
    if (saved) {
      result = await writeJson("PUT", `/api/themes/${encodeURIComponent(themeId)}`, {
        name: saved.name, index: saved.index ?? null, cores: saved.cores, followers: saved.followers,
        ignition: { date, driver: [...driver].slice(0, MAX_DRIVER).join("") },
      }, { getToken }).catch(() => null);
    }
    state.igniting = false;
    if (result?.ok) {
      delete state.drivers[key];
      if (state.candidate === key) state.candidate = null;
      toast(`起爆日定在 ${md(date)}。`);
      reread();
    } else toast(readFailed ? "题材名单暂时读不出来，稍后再试。" : !saved ? "没有这个题材了。" : result?.message ?? NOT_SAVED);
    answered();
  }
  // 采纳 and 采纳起爆日: only the answer shown on this theme is sent, with the
  // theme and the stock; the identity, the day and the driver are the
  // server's to read from the answer it kept. Then the board is read again.
  // The server may ask first (409 CONFIRM_NEEDED); `confirm` is the owner's yes.
  async function adopt(themeId, answerId, symbol = null, confirm = false) {
    const answer = answerOf(themes().find((theme) => theme.id === themeId));
    if (!answer || answer.id !== answerId || state.adopting) return;
    const stock = symbol === null ? null : list(answer.stocks).find((item) => item?.symbol === symbol);
    if (symbol !== null && (!stock || stock.identity === "还看不出")) return;
    state.adopting = true;
    changed();
    const url = `/api/lines/answers/${encodeURIComponent(answerId)}/${stock ? "adopt" : "ignition"}`;
    const result = await writeJson("POST", url, stock ? { themeId, symbol, ...(confirm ? { confirm } : {}) } : { themeId }, { getToken }).catch(() => null);
    state.adopting = false;
    const asked = result?.data?.error;
    if (stock) delete state.asks[`${themeId}:${symbol}`];
    if (stock && result?.status === 409 && asked?.code === "CONFIRM_NEEDED" && isText(asked.message)) {
      // The whole question: `result.message` is cut at 200 characters.
      state.asks[`${themeId}:${symbol}`] = { answerId, message: asked.message };
    } else if (result?.ok) {
      toast(stock ? `${isText(stock.name) ? stock.name : symbol}采纳为${proposalText(stock)}。` : `起爆日定在 ${md(answer.ignition?.date)}。`);
      reread();
    } else toast(result?.message ?? NOT_SAVED);
    answered();
  }
  // 不对，我来定: the form on a stock of the answer shown, at the owner's identity.
  // A theme without identities labels its leaders 龙头 by itself: nobody said it.
  function openTeach(themeId, answerId, symbol) {
    const theme = themes().find((item) => item.id === themeId);
    const answer = answerOf(theme);
    const stock = answer?.id === answerId ? list(answer.stocks).find((item) => item?.symbol === symbol) : null;
    const key = `${themeId}:${symbol}`;
    if (!stock || !isListed(theme, symbol) || state.teaching[key]) return;
    const row = rowsOf(theme).find((item) => item.symbol === symbol);
    state.teaching[key] = {
      themeId, symbol, answerId, name: isText(stock.name) ? stock.name : symbol,
      identity: theme.identities && IDENTITY_WORDS.includes(row?.short) ? row.short : "", why: "", opId: null, sending: false, note: "",
    };
    delete state.asks[key];
    changed();
  }
  // 定下: the identity and the reason, on the answer the form was opened on.
  // The board is read again however it went: the list may have changed though
  // the reason was not kept.
  async function teach(themeId, symbol) {
    const key = `${themeId}:${symbol}`;
    const draft = state.teaching[key];
    if (!draft || !canSettle(draft)) return;
    draft.sending = true;
    draft.opId ??= newOpId();
    changed();
    const { opId, answerId, identity } = draft;
    const result = await writeJson("POST", "/api/lines/teach", { opId, answerId, themeId, symbol, identity, why: draft.why.trim() }, { getToken }).catch(() => null);
    draft.sending = false;
    if (result?.ok) {
      delete state.teaching[key];
      delete state.asks[key];
      toast("已经定下。"); // the card says when it is judged
    } else draft.note = result?.message ?? NOT_SAVED;
    reread();
    answered();
  }
  const taughtOn = (theme) => list(theme.answer?.taught).filter((item) => isText(item?.id) && isText(item.symbol) && isText(item.why));
  const allTaught = () => themes().flatMap(taughtOn);
  // The rule drafted from an example while the owner has not said, or null.
  const proposalOf = (item) => (isText(item?.proposal?.text) && !state.settled.has(item.id) ? item.proposal : null);
  const openProposal = (id) => proposalOf(allTaught().find((item) => item.id === id));
  // What was done to that very proposal; null when nothing was.
  function ruleDraft(id, proposal) {
    const draft = state.rules.get(id);
    return draft && draft.text === proposal?.text ? draft : null;
  }
  function touchRule(id) {
    const proposal = openProposal(id);
    if (!proposal) return null;
    const draft = ruleDraft(id, proposal) ?? { text: proposal.text, ticks: new Set(), words: null, sending: false, note: "" };
    state.rules.set(id, draft);
    return draft;
  }
  // A draft goes with its proposal. An example not on the board at all may be
  // one read that failed, so its draft waits.
  function dropRules() {
    for (const item of allTaught()) if (!ruleDraft(item.id, proposalOf(item))) state.rules.delete(item.id);
  }
  // The old rules listed that are ticked: one no longer listed is not voided.
  const ticked = (proposal, draft) => list(proposal.against).filter((rule) => draft?.ticks.has(rule?.id));
  // 对，记下, 记下 and 只管这一只. The board is read again however it went: a try
  // that got no answer may have been written.
  async function settleRule(id, choice) {
    const draft = touchRule(id);
    if (!draft || draft.sending || (choice === "edited" && !isText(draft.words))) return;
    const sent = choice === "only" ? null : choice === "edited" ? draft.words.trim() : draft.text;
    const body = choice === "only" ? { choice }
      : { choice, ...(choice === "edited" ? { text: sent } : {}), voids: ticked(openProposal(id), draft).map((rule) => rule.id) };
    draft.sending = true;
    changed();
    const result = await writeJson("POST", `/api/lines/teach/${encodeURIComponent(id)}/settle`, body, { getToken }).catch(() => null);
    draft.sending = false;
    if (result?.ok) {
      state.settled.add(id);
      state.rules.delete(id);
      toast(settledWords(result.data ?? {}, sent));
    } else draft.note = result?.message ?? NOT_SAVED;
    const boardRead = reread();
    answered();
    if (result?.ok) return;
    await boardRead;
    // Settled or taken back elsewhere, or by this very try: no box is left to say it on.
    if (!openProposal(id)) toast(allTaught().some((item) => item.id === id && item.closed) ? "这条已经定过了。" : draft.note);
  }
  async function voidTaught(id) {
    if (!isText(id) || state.voiding) return;
    state.voiding = true;
    changed();
    const result = await writeJson("POST", `/api/lines/teach/${encodeURIComponent(id)}/void`, undefined, { getToken }).catch(() => null);
    state.voiding = false;
    if (result?.ok) {
      state.asks = {}; // a question may speak of the example just taken back
      state.rules.delete(id);
      toast(`例子撤了，名单没动。${result.data?.ruleKept === true ? "由它写成的规矩还在。" : ""}`);
      reread();
    } else toast(result?.message ?? NOT_SAVED);
    answered();
  }
  // The editor gets the theme as saved, not the board's view of it. A read
  // replaced by a later click, or cut off by leaving the page, is dropped silently.
  async function openThemeEditor(id) {
    const readId = ++themesId;
    let data;
    try { data = await read("themes", "/api/themes"); } catch {
      if (readId === themesId) toast("题材名单暂时读不出来，稍后再试。");
      return;
    }
    if (readId !== themesId) return;
    const theme = list(data?.themes).find((item) => item?.id === id);
    if (theme) editTheme(theme);
    else { toast("没有这个题材了。"); reload(); }
  }

  // ---- markup ----

  // The index fell past the owner's line while the plan runs unchanged: a
  // question, with the chip's own switch beside it (mode-page.js answers the click).
  function driftAlert() {
    const alert = state.board?.driftAlert;
    if (!finite(alert?.changePercent) || !finite(alert.threshold) || !isText(alert.modeName)) return "";
    const size = (value) => String(Number(Math.abs(value).toFixed(1)));
    // The mode is the market's; the owner's one answer is 放弃计划, in the chip it opens.
    const now = alert.byMarket === true ? `现在是${alert.modeName}` : `现在还是盘前预案的${alert.modeName}`;
    return `<p class="wb-warn"><span>${esc(`上证今天跌了 ${size(alert.changePercent)}%，过了提醒线（${size(alert.threshold)}%）。模式由市场判定，${now}。`)}</span>` +
      '<button type="button" data-plan="chip">放弃计划</button></p>';
  }
  function notices() {
    const board = state.board;
    const lines = [];
    if (state.offline || state.boardFailed) lines.push(board ? STALE_QUOTES : NO_QUOTES);
    else if (board?.quoteState === "stale") lines.push(STALE_QUOTES);
    else if (board?.quoteState === "unavailable") lines.push(NO_QUOTES);
    if (board?.calendarMissing === true) lines.push(NO_CALENDAR);
    if (board?.sectorState === "unavailable") lines.push(NO_SECTORS);
    else if (board && !SECTORS_IN_FULL.has(board.sectorState)) lines.push(STALE_SECTORS);
    return lines.map((text) => `<p class="wb-warn"><span>${esc(text)}</span></p>`).join("");
  }
  function sparkline(row, look) {
    const days = indexTrend(row);
    if (days.length < 2) return "";
    const values = days.map((day) => day.close);
    const low = Math.min(...values), high = Math.max(...values);
    const y = (v) => low === high ? 27 : 48 - 42 * (v - low) / (high - low);
    const points = values.map((v, i) => `${(i * 128 / (days.length - 1)).toFixed(1)} ${y(v).toFixed(1)}`).join("L");
    const id = `fill-${row.symbol}`;
    const label = esc(`${row.name}近 ${days.length} 个交易日走势，${days[0].date} 至 ${days.at(-1).date}`);
    return `<span class="index-period">近 ${days.length} 日</span><svg class="index-trend${look ? ` ${look}` : ""}" viewBox="0 0 132 60" role="img" aria-label="${label}"><title>${label}</title>` +
      `<defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>` +
      `<path d="M${points}V60H0Z" fill="url(#${id})"/><path class="index-line" d="M${points}"/>` +
      `<circle cx="128" cy="${y(row.last).toFixed(1)}" r="2.6" fill="currentColor"/></svg>`;
  }
  function indexStrip() {
    const rows = state.board?.indices ?? INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol], last: null }));
    return `<div class="index-strip">${rows.map((row) => {
      const change = shownChange(row), note = flag(row);
      const look = tone(change, 2);
      return `<div><span>${esc(row.name)}</span> <b>${price(row.last)}</b> <span class="n${look ? ` ${look}` : ""}">${pct(change, 2)}</span>${note ? ` ${note}` : ""}` +
        `${sparkline(row, look)}</div>`;
    }).join("")}</div>`;
  }
  const small = (parts) => {
    const text = parts.filter(isText).join("，");
    return text ? `<small>${esc(text)}</small>` : "";
  };
  const stockRow = (row, nameBlock, fourth, theme, picked) => {
    const change = shownChange(row);
    const name = theme && row.kind !== "signal" && CHARTED.test(row.symbol)
      ? `<button type="button" data-market-page="select" data-theme-id="${esc(theme.id)}" data-symbol="${esc(row.symbol)}" aria-pressed="${picked}">${nameBlock}</button>` : nameBlock;
    return `<div class="theme-row"><div>${name}</div><div>${price(row.last)}</div><div${cls(tone(change))}>${pct(change)}</div><div>${esc(fourth)}${flag(row)}</div></div>`;
  };
  // The 断板 questions answered 先不动, as "date:theme:code"; a storage that
  // cannot be read or written keeps them for this page only.
  let askedHere = [];
  function asked() {
    try {
      const saved = JSON.parse(storage?.getItem?.(ASKED_KEY) ?? "[]");
      return Array.isArray(saved) ? [...saved.filter(isText), ...askedHere] : askedHere;
    } catch { return askedHere; }
  }
  function keepRole(key) {
    askedHere = [...askedHere, key];
    try { storage?.setItem?.(ASKED_KEY, JSON.stringify(asked().slice(-50))); } catch { /* kept for this page */ }
  }
  // A 龙 of the theme that sealed yesterday and not today: the owner is asked
  // whether it still is one. 改身份 opens the theme; 先不动 waits for another day.
  function roleAsk(theme) {
    const ask = theme.alert;
    if (!isText(ask?.name) || !isText(ask.short) || !isText(ask.symbol)) return "";
    if (asked().includes(`${ask.date}:${theme.id}:${ask.symbol}`)) return "";
    const said = ask.live === true ? `${ask.name}今天到现在还没封板。` : `${ask.name}今天断板了。`;
    return `<p class="wb-warn"><span>${esc(`${said}身份还按${ask.short}算吗？`)}</span>` +
      `<button type="button" data-market-page="role-edit" data-theme-id="${esc(theme.id)}">改身份</button>` +
      `<button type="button" data-market-page="role-keep" data-theme-id="${esc(theme.id)}" data-symbol="${esc(ask.symbol)}">先不动</button></p>`;
  }
  // Among whom the theme's events were compared: every limit-up of the theme
  // that day, or the list alone.
  function compareNote(theme) {
    const words = theme.compare?.words;
    if (!Array.isArray(words)) return "";
    if (!words.length) return NO_WORDS;
    const days = list(theme.compare.listOnly).filter(isText);
    if (!days.length) return ALL_THEME;
    return days.length >= list(theme.track?.dates).length ? ALL_LIST
      : `${days.map(md).join("、")} 没有当天的涨停原因，只在名单里比；其余各天比的是同题材的全部涨停。`;
  }
  // How far a stock has risen since the theme's ignition day: "11-30 起爆以来 +110%".
  const gainText = (gain) => (isText(gain?.since) && finite(gain.percent) ? `${md(gain.since)} 起爆以来 ${pct(gain.percent, 0)}` : "");
  const ownIgnition = (theme) => isText(theme.ignition?.date) && isText(theme.ignition.driver);
  // When the theme took off and what drove it that day, then what came after.
  function ignitionLines(theme) {
    const { ignition } = theme;
    if (!isText(ignition?.date) || !isText(ignition.driver)) return "";
    const later = list(theme.catalysts).filter((item) => isText(item?.date) && isText(item.text));
    return `<p class="wb-cap"><strong>${esc(`${md(ignition.date)} 起爆`)}</strong>${esc(`：${ignition.driver}`)}</p>` +
      (later.length ? `<p class="wb-cap">${esc(`之后：${later.map((item) => `${md(item.date)} ${item.text}`).join("；")}`)}</p>` : "");
  }
  // What happened in the session that goes against the last close, one bar a line.
  const sessionAlerts = (theme) => list(theme.alerts).filter((alert) => isText(alert?.text))
    .map((alert) => `<p class="theme-alert">${esc(alert.text)}</p>`).join("");
  // A theme without its ignition day: the days its own limit-ups stood out,
  // each a box that opens to the headlines of that day and the three before,
  // a driver to type and 定为起爆日. The board's note when there is none.
  function candidateDay(theme, candidate) {
    const key = `${theme.id}:${candidate.date}`;
    const open = state.candidate === key;
    const said = [`这条线涨停 ${finite(candidate.lineUp) ? count(candidate.lineUp) : "—"} 家`,
      finite(candidate.firstBoards) ? `（首板 ${count(candidate.firstBoards)} 家）` : "",
      finite(candidate.marketUp) ? `，全场 ${count(candidate.marketUp)} 家` : ""].join("");
    const why = [Object.hasOwn(CANDIDATE_WHY, candidate.why ?? "") ? CANDIDATE_WHY[candidate.why] : "", candidate.broad === true ? "这天全场普涨" : ""].filter(Boolean).join("，");
    const ids = `data-theme-id="${esc(theme.id)}" data-date="${esc(candidate.date)}"`;
    const head = `<button type="button" class="cand-day" data-market-page="candidate" ${ids} aria-expanded="${open}">` +
      `<strong class="n">${esc(md(candidate.date))}</strong><span>${esc(said)}</span>${why ? `<span class="cand-why">${esc(why)}</span>` : ""}</button>`;
    if (!open) return `<div class="cand">${head}</div>`;
    const news = list(candidate.headlines).filter((item) => isText(item?.title)).slice(0, MAX_HEADLINES).map((item) => {
      const title = isText(item.url) && /^https?:\/\//i.test(item.url)
        ? `<a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>` : esc(item.title);
      return `<li>${isText(item.time) ? `<span class="n">${esc(item.time.slice(5, 16))}</span>` : ""}${title}</li>`;
    });
    const draft = String(state.drivers[key] ?? "");
    const blocked = !draft.trim() || state.igniting;
    return `<div class="cand is-open">${head}<div class="cand-open"><p class="wb-cap">这一天和前三天提到这条线的快讯</p>` +
      (news.length ? `<ul class="cand-news">${news.join("")}</ul>` : '<p class="cand-none">这几天没有留下提到这条线的快讯。</p>') +
      `<label class="cand-driver">当天的驱动（一句话）<input type="text" id="${esc(`driver-${theme.id}-${candidate.date}`)}" data-driver="${esc(key)}" maxlength="${MAX_DRIVER}" value="${esc(draft)}" placeholder="这一天是什么消息带起来的？"></label>` +
      `<div class="cand-act"><button type="button" class="cand-go" data-market-page="ignite" ${ids}${blocked ? " disabled" : ""}>定为起爆日</button>` +
      "<span>填了驱动才能定。定下后，这个题材的涨幅都从这天的前一天收盘算起。</span></div></div></div>";
  }
  function candidateLines(theme) {
    if (isText(theme.ignition?.date) && isText(theme.ignition.driver)) return "";
    const days = list(theme.candidates).filter((candidate) => isText(candidate?.date));
    const note = isText(theme.candidatesNote) ? `<p class="wb-cap">${esc(theme.candidatesNote)}</p>` : "";
    if (!days.length && !note) return "";
    return `<p class="cand-lead"><strong>${NO_IGNITION}</strong>${days.length ? `<span>${CANDIDATES_LEAD}</span>` : ""}</p>` +
      days.map((candidate) => candidateDay(theme, candidate)).join("") + note;
  }
  // The table's line: from when, and among whom the 先后 were compared (the
  // board's `compare`, the same reading as compareNote, over the table's days).
  function tableScope(theme, table) {
    const from = isText(theme.ignition?.date) && theme.ignition.date === table.from ? "从起爆日到今天"
      : isText(table.from) ? `从 ${md(table.from)} 到今天` : "到今天";
    const words = theme.compare?.words;
    if (!Array.isArray(words)) return from;
    if (!words.length) return `${from}；${LIST_SCOPE}`;
    const dates = list(table.rows).map((row) => row?.date).filter(isText);
    const days = list(theme.compare.listOnly).filter((date) => dates.includes(date));
    if (!days.length) return `${from}；${THEME_SCOPE}`;
    if (days.length >= dates.length) return `${from}；${LIST_SCOPE}`;
    return `${from}；${THEME_SCOPE}，${days.map(md).join("、")} 没有涨停原因，只在名单里比`;
  }
  // 逐日上板: a row a day from the ignition day, a column a stock, the gains since it at the foot.
  function boardTable(theme) {
    const table = theme.table;
    const columns = list(table?.columns).filter((column) => isText(column?.symbol));
    if (!columns.length) return "";
    const ruleLead = theme.leadBy === "rule" ? theme.lead?.symbol : null;
    const modelLead = theme.leadBy === "model" ? theme.lead?.symbol : null;
    const label = (column) => {
      // The lead the rules take from the model's last answer: said to be the model's.
      if (column.symbol === modelLead) return isText(column.short) ? `${column.short}，模型提的总龙` : "总龙 模型提的";
      if (column.symbol !== ruleLead) return isText(column.short) ? column.short : "";
      return !isText(column.short) || column.short === "领涨" ? "领涨 规则认的" : `${column.short}，规则认的领涨`;
    };
    const head = columns.map((column) => {
      const said = label(column);
      return `<th scope="col"><strong>${esc(isText(column.name) ? column.name : column.symbol)}</strong>${said ? `<small>${esc(said)}</small>` : ""}</th>`;
    }).join("");
    const today = state.board?.session?.date;
    const rows = list(table.rows).filter((row) => isText(row?.date)).map((row) => {
      const cells = list(row.cells);
      const now = row.date === today;
      return `<tr${now ? ' class="is-today"' : ""}><th scope="row" class="n">${esc(md(row.date))}${now ? " <span>今天</span>" : ""}</th>` +
        `<td class="n">${marketCell(row.marketUp, row.marketDown)}</td>${columns.map((_, i) => `<td>${tableCell(cells[i])}</td>`).join("")}</tr>`;
    }).join("");
    const gains = list(table.gains);
    const foot = columns.map((_, i) => (finite(gains[i]?.percent) ? `<td class="n${tone(gains[i].percent) ? ` ${tone(gains[i].percent)}` : ""}">${pct(gains[i].percent)}</td>` : "<td></td>")).join("");
    return `<div class="lad-head"><h2>逐日上板</h2><span>${esc(tableScope(theme, table))}</span></div>` +
      `<div class="lad-wrap" data-scroll-key="history-${esc(theme.id)}"><table class="lad"><thead><tr><th scope="col">日期</th><th scope="col">全场涨停 / 跌停</th>${head}</tr></thead>` +
      `<tbody>${rows}</tbody>${columns.some((_, i) => finite(gains[i]?.percent)) ? `<tfoot><tr><th scope="row">起爆以来</th><td></td>${foot}</tr></tfoot>` : ""}</table></div>` +
      `<p class="wb-cap">${TABLE_NOTE}</p>`;
  }
  // A stock's events as the market shows them, by date, and how they were found.
  const eventList = (theme, row) =>
    `<div class="role-events">${list(row.events).map((event) =>
      `<strong>${esc(event.name)}</strong><span class="n">${esc(md(event.date))}</span><span>${esc(event.fact)}</span><span class="n">${esc(event.para)}</span>`).join("")}</div>` +
    `<p class="wb-cap">${esc([ROLE_NOTE, compareNote(theme)].filter(Boolean).join(""))} <a href="#memory/judge/who-leads">怎么认的</a></p>`;
  // Why a stock is what the owner calls it: the events the market shows, by date.
  const why = (theme, row) =>
    `<div class="role-why"><p class="role-why-title">${esc(`${row.name}为什么是${row.short}`)}</p>${eventList(theme, row)}</div>`;

  // ---- the model's answer ----

  // Above the answer: the alerts written against it (yellow, with the
  // session's own), and a round of today that did not come out (grey).
  function answerAlerts(theme) {
    return list(theme.answer?.alerts).filter((alert) => isText(alert?.text))
      .map((alert) => `<p class="theme-alert">${esc(alert.text)}</p>`).join("");
  }
  function failedBar(theme) {
    const reason = theme.answer?.failedToday;
    if (!isText(reason)) return "";
    const latest = answerOf(theme);
    const said = `今天这一轮没出来：${reason.trim().replace(/[。.]+$/, "")}。${latest ? `下面是 ${md(latest.day)} 收盘那一份。` : ""}`;
    return `<p class="ans-failed">${esc(said)}</p>`;
  }
  // The events the stage points at, named as the board's histories and the
  // answer's own basis name them; an id found in neither is left out.
  function stageWhy(theme, answer) {
    const known = new Map();
    for (const row of rowsOf(theme)) for (const event of list(row.events)) if (isText(event?.id)) known.set(event.id, { ...event, who: row.name });
    for (const stock of list(answer.stocks)) for (const item of list(stock?.basis)) if (isText(item?.id) && !known.has(item.id)) known.set(item.id, { ...item, who: stock.name });
    return list(answer.stage?.events).map((id) => known.get(id)).filter((event) => event && isText(event.name))
      .map((event) => `${md(event.date)} ${isText(event.who) ? event.who : ""}${event.name}`).join("、");
  }
  // The ignition line of a theme without its own ignition: the kept day the
  // answer carries, the day the model picked (on an owner's theme a
  // proposal, with 采纳起爆日), or none picked.
  function answerIgnition(theme, answer) {
    const ign = answer.ignition ?? {};
    const by = (text) => `<span class="ans-by">${esc(text)}</span>`;
    if (ign.kind === "kept") {
      const date = isText(ign.date) ? ign.date : theme.ignition?.date;
      const driver = isText(ign.driver) ? ign.driver : theme.ignition?.driver;
      if (!isText(date)) return "";
      return `<p class="ans-ign"><strong>${esc(`${md(date)} 起爆`)}</strong>${isText(driver) ? esc(`：${driver}`) : ""}` +
        `${AUTO_THEME_RE.test(String(theme.id)) ? "" : by("你定的")}</p>`;
    }
    const driver = isText(ign.driver) && ign.notFound !== true ? ign.driver : null;
    if (ign.kind === "picked" && isText(ign.date)) {
      // Only the owner's theme waits for 采纳起爆日; the agent's takes the day itself.
      const owners = !AUTO_THEME_RE.test(String(theme.id)) && driver;
      const button = owners ? `<button type="button" class="wb-pill" data-market-page="adopt-ignition" data-theme-id="${esc(theme.id)}" data-answer-id="${esc(answer.id)}"${state.adopting ? " disabled" : ""}>采纳起爆日</button>` : "";
      return `<p class="ans-ign"><strong>${esc(`起爆日：模型提 ${md(ign.date)}`)}</strong>${esc(`：${driver ?? "没找到驱动"}`)}` +
        `${owners ? by("这个题材归你管，点一下才写进去") : ""}${button}</p>`;
    }
    if (ign.kind === "none") return `<p class="ans-ign"><strong>起爆日：</strong>${esc(driver ? `候选日模型一个都没挑；它说的驱动：${driver}` : "候选日模型一个都没挑，也没找到驱动")}</p>`;
    return "";
  }
  // The grey box: whose answer and from which close, the conclusion, the
  // stage with the events it stands on, the ignition, what came after, and
  // what the judgment does not cover. A theme with its own ignition (the
  // owner's or one kept) shows its own two lines as ever; the model's
  // catalysts then come on one small line of their own.
  function answerBox(theme) {
    const answer = answerOf(theme);
    if (!answer) return "";
    const stage = isText(answer.stage?.pick) ? answer.stage.pick : "还看不出";
    const reason = stageWhy(theme, answer);
    const later = list(answer.catalysts).filter((item) => isText(item?.date) && isText(item.text));
    const unclear = list(answer.unclear).filter((item) => isText(item?.text));
    return '<div class="ans-box"><div class="ans-top"><span class="ans-title">模型的答案</span>' +
      `<span class="n">${esc(`${md(answer.day)} 收盘后出`)}</span><span>· 身份是提议，你点采纳才算</span></div>` +
      (isText(answer.conclusion) ? `<p class="ans-conclusion">${esc(answer.conclusion)}</p>` : "") +
      `<p class="ans-stage-line">这条线走到哪一步：<span class="ans-stage">${esc(stage)}</span>${reason ? `<span class="ans-why">${esc(reason)}</span>` : ""}</p>` +
      (ownIgnition(theme)
        ? ignitionLines(theme) + (later.length ? `<p class="wb-cap">${esc(`模型提的催化：${later.map((item) => `${md(item.date)} ${item.text}`).join("；")}`)}</p>` : "")
        : answerIgnition(theme, answer) +
          `<p class="ans-after">${esc(`之后：${later.length ? later.map((item) => `${md(item.date)} ${item.text}`).join("；") : "模型没写催化。"}`)}</p>`) +
      (unclear.length ? `<p class="ans-after">${esc(`判法没说到的：${unclear.map((item) => item.text).join("；")}`)}</p>` : "") +
      "</div>";
  }
  // The 不对，我来定 form open on a stock, or "".
  function teachForm(theme, symbol) {
    const draft = state.teaching[`${theme.id}:${symbol}`];
    if (!draft) return "";
    const ids = `data-theme-id="${esc(theme.id)}" data-symbol="${esc(symbol)}"`;
    const field = (name) => `id="${esc(`teach-${name}-${theme.id}-${symbol}`)}" data-teach="${name}" ${ids}${draft.sending ? " disabled" : ""}`;
    const options = (draft.identity ? "" : '<option value="" selected disabled>选一个</option>') +
      IDENTITY_WORDS.map((word) => `<option value="${word}"${word === draft.identity ? " selected" : ""}>${word}</option>`).join("");
    return `<div class="ans-form"><label>身份<select ${field("identity")}>${options}</select></label>` +
      `<label class="ans-because">因为<input type="text" ${field("why")} value="${esc(draft.why)}" placeholder="一句话：为什么是它"></label>` +
      `<button type="button" class="ans-adopt" data-market-page="teach" ${ids}${canSettle(draft) ? "" : " disabled"}>定下</button>` +
      `<button type="button" class="ans-text" data-market-page="teach-close" ${ids}${draft.sending ? " disabled" : ""}>算了</button>` +
      `${draft.note ? `<p class="ans-form-note">${esc(draft.note)}</p>` : ""}</div>`;
  }
  // What the server asks before this answer's 采纳 of a stock, or "".
  function adoptAsk(theme, answer, symbol) {
    const ask = state.asks[`${theme.id}:${symbol}`];
    if (!ask || ask.answerId !== answer.id) return "";
    const ids = `data-theme-id="${esc(theme.id)}" data-symbol="${esc(symbol)}" data-answer-id="${esc(answer.id)}"${state.adopting ? " disabled" : ""}`;
    return `<div class="ans-ask"><p>${esc(ask.message)}</p><div><button type="button" class="ans-line" data-market-page="adopt-confirm" ${ids}>还是要改</button>` +
      `<button type="button" class="ans-text" data-market-page="adopt-drop" ${ids}>不改了</button></div></div>`;
  }
  const chip = (said) => `<span class="ans-prop">${esc(said)}</span>`;
  // Judged, an example speaks of the answer it was judged in: while that is the
  // one shown, or its rule still waits for the owner.
  const speaks = (item, answer) => item.state === "judged" && ((Boolean(answer) && item.answerId === answer.id) || proposalOf(item) !== null);
  // Where an example stands, one line at most, as HTML.
  function standing(item, answer) {
    if (item.state !== "judged" && underWay(item.judging)) return underWay(item.judging);
    const reason = isText(item.reason) ? `：${esc(unstopped(item.reason))}` : "";
    if (item.state === "gaveUp") return "3 个交易日都没判成，不再自动试。例子照样每晚给它看。";
    if (item.state === "failed") return `上一轮没判成${reason}。下一轮再试。`;
    if (item.state === "judged") {
      if (!isText(item.after?.identity)) return list(answer?.stocks).some((stock) => stock?.symbol === item.symbol) ? "" : "这一轮前排里没有这只，模型没答它。";
      if (!speaks(item, answer)) return "";
      if (item.after.identity !== item.identity) return `教了以后模型还是提${esc(item.after.identity)}。名单按你定的，不受影响。`;
      return `${isText(item.before?.identity) ? `教之前 ${chip(proposalText(item.before))} → ` : ""}教之后 ${chip(proposalText(item.after))}`;
    }
    // An evening's round since then is the later word.
    if (item.cold) return "这条线这几天没动静，还没重判。";
    if (item.skipped) return "上一轮没轮到，下一轮一起判。";
    if (item.judging?.state === "left") return esc(leftWords(item.judging.reason));
    return state.daily?.model?.enabled === false ? MODEL_OFF : TAUGHT_WAITS;
  }
  // What else its re-judge changed, as HTML; said once a theme, under the first
  // of the examples judged in that answer.
  function alsoChanged(theme, item, answer) {
    const moved = (one) => list(one.changed).filter((stock) => [stock?.name, stock?.from, stock?.to].every(isText));
    const first = taughtOn(theme).find((one) => one.answerId === item.answerId && speaks(one, answer) && moved(one).length);
    return first === item ? `另外变了：${moved(item).map((stock) => `${esc(stock.name)} ${chip(stock.from)} → ${chip(stock.to)}`).join("；")}` : "";
  }
  // Why there is no rule to ask about, or "".
  function closedWords(item, answer) {
    if (!speaks(item, answer)) return "";
    if (item.closed?.choice === "same") return `这层意思你${isText(item.closed.sameDay) ? ` ${esc(md(item.closed.sameDay))} ` : "以前"}定过，这次没用上。`;
    return item.closed?.choice === "only" ? "这句只管这一只，没有写成规矩。" : "";
  }
  // The rule the model drafted from an example, for the owner to settle, or "":
  // its words (a box under 改几个字再记), the old rules it goes against, the buttons.
  function ruleBox(theme, item) {
    const proposal = proposalOf(item);
    if (!proposal) return "";
    const draft = ruleDraft(item.id, proposal);
    const editing = typeof draft?.words === "string";
    const id = `data-theme-id="${esc(theme.id)}" data-id="${esc(item.id)}"`, off = draft?.sending ? " disabled" : "";
    const button = (look, action, text, disabled = off) => `<button type="button" class="${look}"${action === "settle-edit" ? ` id="${esc(`settle-edit-${theme.id}-${item.id}`)}"` : ""} data-market-page="${action}" ${id}${disabled}>${text}</button>`;
    const against = list(proposal.against).filter((rule) => isText(rule?.id) && isText(rule.text));
    const gone = ticked(proposal, draft);
    // The new rule takes the place of one of them; the rest are open again.
    const places = gone.filter((rule) => rule.settles === true).length;
    return '<div class="ans-rule">' +
      (editing ? `<label class="ans-rule-words">改好了再记<textarea id="${esc(`settle-words-${theme.id}-${item.id}`)}" rows="2" data-settle="words" ${id}${off}>${esc(draft.words)}</textarea></label>`
        : `<p class="ans-rule-lead">我理解成这样一条规矩：</p><p class="ans-rule-text">${esc(proposal.text)}</p>`) +
      against.map((rule) => `<p class="ans-against">跟你 <span class="n">${esc(md(rule.day))}</span> 定的这条对不上：“${esc(rule.text)}”</p>` +
        `<label class="ans-void"><input type="checkbox" id="${esc(`settle-void-${theme.id}-${item.id}-${rule.id}`)}" data-settle="void" ${id} data-rule="${esc(rule.id)}"${draft?.ticks.has(rule.id) ? " checked" : ""}${off}>作废旧的那条</label>`).join("") +
      (against.length ? '<p class="ans-rule-hint">不勾就都留着，新的这条算例外。</p>' : "") +
      (places > 1 ? `<p class="ans-ask">${places === 2 ? "两条" : `${places} 条`}都作废的话，“怎么判”那页会多出${places === 2 ? "一处" : ` ${places - 1} 处`}“等你定”。</p>` : "") +
      (draft?.note ? `<p class="ans-form-note">${esc(draft.note)}</p>` : "") +
      `<div class="ans-rule-acts">${editing
        ? button("ans-adopt", "settle-edited", "记下", off || (isText(draft.words) ? "" : " disabled")) + button("ans-text", "settle-close", "算了")
        : button("ans-adopt", "settle-rule", "对，记下") + button("ans-line", "settle-edit", "改几个字再记") + button("ans-text", "settle-only", "只管这一只")}</div></div>`;
  }
  // Under a stock: what the owner taught of it, with 撤, where that stands, and
  // the rule drafted from it.
  function taughtLines(theme, symbol) {
    return taughtOn(theme).filter((item) => item.symbol === symbol).map((item) => {
      const answer = answerOf(theme);
      const said = [standing(item, answer), alsoChanged(theme, item, answer), closedWords(item, answer)].filter(Boolean);
      return `<p class="ans-taught">你教过（<span class="n">${esc(beijingDay(item.at) || md(item.day))}</span>）：${esc(item.why)}` +
        `${item.by === "claude" ? '<span class="ans-by">（Claude 代记）</span>' : ""}` +
        `<button type="button" class="ans-text" data-market-page="teach-void" data-id="${esc(item.id)}"${state.voiding ? " disabled" : ""}>撤</button></p>` +
        said.map((line) => `<p class="ans-res">${line}</p>`).join("") + ruleBox(theme, item);
    }).join("");
  }
  // The same for a stock the answer shown does not speak of.
  const outsideAnswer = (theme, symbol) => teachForm(theme, symbol) + taughtLines(theme, symbol);
  // Taught stocks, and forms still open, with no row on the theme to stand under.
  function strays(theme, shown) {
    const names = new Map([...taughtOn(theme), ...Object.values(state.teaching).filter((draft) => draft.themeId === theme.id)]
      .filter((item) => !shown.has(item.symbol)).map((item) => [item.symbol, isText(item.name) ? item.name : item.symbol]));
    return [...names].map(([symbol, name]) => `<div class="ans-stock"><div class="ans-name"><strong>${esc(name)}</strong></div>${outsideAnswer(theme, symbol)}</div>`).join("");
  }
  // One stock under 每只的身份: its name (it picks the stock for the daily K),
  // the owner's chip, the model's dashed one, the day since, then the same or
  // 采纳, and 不对，我来定 with its form; what was taught of it; the basis the
  // model chose, what to watch, and the stock's every event folded under 全部事件.
  // On a second line, what the old row showed: the evidence, the gain since the ignition and the track.
  function identityBlock(theme, answer, stock, dates, picked) {
    const row = rowsOf(theme).find((item) => item.symbol === stock.symbol) ?? null;
    const ids = `data-theme-id="${esc(theme.id)}" data-symbol="${esc(stock.symbol)}"`;
    const name = isText(stock.name) ? stock.name : isText(row?.name) ? row.name : stock.symbol;
    let mine = "";
    // 领涨 is the rules', never the owner's.
    if ((theme.leadBy === "rule" && theme.lead?.symbol === stock.symbol && !isText(row?.short)) || row?.short === "领涨") {
      mine = '<span class="ans-by">规则认的</span><span class="role-pill is-plain">领涨</span>';
    } else if (isText(row?.short)) {
      mine = `<span class="ans-by">你定的</span><span class="role-pill is-${TONES.has(row.tone) ? row.tone : "plain"}">${esc(row.short)}</span>`;
    }
    const same = isText(row?.short) && row.short === stock.identity;
    const onList = isListed(theme, stock.symbol);
    // 还看不出 is no identity: nothing to adopt.
    const unsure = stock.identity === "还看不出";
    const right = same ? '<span class="ans-same">和你定的一样</span>' : !onList ? '<span class="ans-same">不在这个题材的名单里</span>'
      : unsure ? ""
        : `<button type="button" class="ans-adopt" data-market-page="adopt" ${ids} data-answer-id="${esc(answer.id)}"${state.adopting ? " disabled" : ""}>采纳</button>`;
    const own = onList ? `<button type="button" class="ans-text" data-market-page="teach-open" ${ids} data-answer-id="${esc(answer.id)}" aria-expanded="${Boolean(state.teaching[`${theme.id}:${stock.symbol}`])}">不对，我来定</button>` : "";
    const basis = list(stock.basis).filter((item) => isText(item?.date)).map((item) =>
      `<div class="ans-ev"><span class="n">${esc(md(item.date))}</span><span>${esc(item.name)}</span>` +
      `<span>${esc(isText(item.text) ? item.text : item.fact)}${isText(item.para) ? `<span class="ans-para">${esc(item.para)}</span>` : ""}</span></div>`).join("");
    const events = list(row?.events);
    const key = `${theme.id}:${stock.symbol}`;
    const open = state.allEvents === key;
    const all = events.length ? `<button type="button" class="ans-all" data-market-page="all-events" ${ids} aria-expanded="${open}">全部事件（${events.length} 条）${open ? "▾" : "▸"}</button>` +
      (open ? eventList(theme, row) : "") : "";
    const chosen = stock.symbol === picked;
    const change = row ? shownChange(row) : null;
    const quote = row ? `<span class="n ans-price">${price(row.last)}</span><span class="n ans-change${tone(change) ? ` ${tone(change)}` : ""}">${pct(change)}</span>${flag(row)}` : "";
    const facts = row ? small([row.evidence, gainText(row.gain), row.held ? "持仓" : ""]) : "";
    const second = row && (facts || list(row.cells).length) ? `<div class="ans-track">${facts || "<small></small>"}${track(row, dates)}</div>` : "";
    return `<div class="ans-stock"><div class="ans-name"><button type="button" class="ans-pick${chosen ? " is-picked" : ""}" data-market-page="select" ${ids} aria-pressed="${chosen}"><strong>${esc(name)}</strong></button>` +
      `${mine}<span class="ans-by">模型提</span><span class="ans-prop">${esc(proposalText(stock))}</span>` +
      `${isText(stock.since) ? `<span class="n ans-since">${esc(`${md(stock.since)} 起`)}</span>` : ""}${quote}<span class="ans-right">${right}${own}</span></div>` +
      teachForm(theme, stock.symbol) + adoptAsk(theme, answer, stock.symbol) + taughtLines(theme, stock.symbol) + second +
      (basis ? `<div class="ans-basis">${basis}</div>` : "") +
      (isText(stock.watch) ? `<p class="ans-watch">${esc(`还要看：${stock.watch}`)}</p>` : "") +
      (same || !onList || unsure ? "" : `<p class="ans-note">${ADOPT_NOTE}</p>`) + all + "</div>";
  }
  function identities(theme, dates, picked, detail) {
    const answer = answerOf(theme);
    const stocks = list(answer?.stocks).filter((stock) => isText(stock?.symbol) && isText(stock.identity));
    if (!stocks.length) return "";
    return `<div class="lad-head ans-head"><h2>每只的身份</h2><span>${IDENTITY_NOTE}</span></div>` +
      stocks.map((stock) => identityBlock(theme, answer, stock, dates, picked) + (stock.symbol === picked ? detail : "")).join("");
  }
  // One stock of a theme: its identity, name and today's facts (a button: it
  // picks the stock for the daily K, and unfolds its history when it has
  // one), its price, its change and its track.
  function memberRow(theme, row, dates, picked) {
    const change = shownChange(row);
    const events = list(row.events);
    const key = `${theme.id}:${row.symbol}`;
    const look = TONES.has(row.tone) ? row.tone : "plain";
    let pill = isText(row.short) ? `<span class="role-pill is-${look}">${esc(row.short)}</span>` : "";
    // The lead the rules take: 领涨, said to be the rules'; an identity the owner gave stays.
    let by = "";
    if (theme.leadBy === "rule" && theme.lead?.symbol === row.symbol) {
      if (!isText(row.short) || row.short === "领涨") [pill, by] = ['<span class="role-pill is-plain">领涨</span>', "规则认的"];
      else by = "规则认的领涨";
    }
    const expand = events.length ? `aria-expanded="${state.open === key}"` : `aria-pressed="${picked}"`;
    return `<div class="role-row${picked ? " is-picked" : ""}"><button type="button" class="role-name" data-market-page="select" data-theme-id="${esc(theme.id)}" data-symbol="${esc(row.symbol)}" ${expand}>` +
      `<span>${pill}<strong>${esc(row.name)}</strong>${by ? `<span class="role-by">${by}</span>` : ""}${events.length ? CHEVRON : ""}</span>${small([row.evidence, gainText(row.gain), row.held ? "持仓" : ""])}</button>` +
      `<div>${price(row.last)}</div><div${cls(tone(change))}>${pct(change)}${flag(row)}</div>${track(row, dates)}</div>` +
      (events.length && state.open === key ? why(theme, row) : "");
  }
  // A signal of the plan says whose it is and on what condition under the
  // name, and where it stands under the mode in force in the last column. A
  // drill's signal is marked as that.
  const ownRow = (row, theme, picked) =>
    row.kind === "signal"
      ? stockRow(row, `<strong>${esc(row.name)}</strong>${small([row.drill === true ? "演练信号" : "信号", row.playbook, row.condition])}`, isText(row.note) ? row.note : "")
      : stockRow(row, `<strong>${esc(row.name)}</strong>${small([row.kind === "holding" ? "持仓" : "自选"])}`, row.kind === "holding" ? row.note : "", theme, picked);
  function breadthGraphic(b, label) {
    if (!b || !(b.total > 0)) return esc(label);
    const up = b.up * 100 / b.total, down = b.down * 100 / b.total;
    const missing = b.total - b.up - b.down - b.flat;
    return `<span class="breadth" title="${esc(label)}" role="img" aria-label="${esc(label)}"><span class="up">${count(b.up)} 涨</span>` +
      `<svg viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect class="up" width="${up}" height="6"/><rect class="down" x="${100 - down}" width="${down}" height="6"/></svg>` +
      `<span class="down">${count(b.down)} 跌</span>${missing > 0 ? ` · ${count(missing)} 只没数据` : ""}</span>`;
  }
  function themeBlock(theme, selected) {
    const open = !collapsed.has(theme.id);
    const id = esc(theme.id), name = esc(theme.name);
    const index = theme.index && finite(theme.index.changePercent)
      ? `<span class="n${tone(theme.index.changePercent) ? ` ${tone(theme.index.changePercent)}` : ""}" title="${esc(theme.index.name)}">${pct(theme.index.changePercent)}</span>` : "";
    const alerts = sessionAlerts(theme) + answerAlerts(theme) + failedBar(theme);
    const question = roleAsk(theme);
    const notice = !open && (alerts || question) ? '<span class="theme-notice">有提醒</span>' : "";
    const ups = theme.strength?.limitUps;
    const sealed = Number.isSafeInteger(ups) && ups > 0 ? `<span class="n up">涨停 ${ups} 只</span>` : "";
    const head = `<article class="theme-group"><div class="theme-head"><button type="button" class="theme-toggle${selected ? " is-picked" : ""}" data-market-page="toggle-theme" data-theme-id="${id}" aria-expanded="${open}" title="${open ? "收起" : "展开"}${name}">` +
      `<span class="theme-label">${name}</span>${sealed}${index}${breadthGraphic(theme.breadth, breadthText(theme.breadth))}${notice}</button>`;
    if (!open) return head + "</div></article>";
    const answer = answerOf(theme);
    // The stocks the answer speaks of are shown under 每只的身份; the rest stay as they were.
    const answered = new Set(list(answer?.stocks).filter((stock) => isText(stock?.symbol) && isText(stock.identity)).map((stock) => stock.symbol));
    const all = rowsOf(theme);
    const rows = all.filter((row) => !answered.has(row.symbol));
    const dates = list(theme.track?.dates).filter(isText);
    const tracked = dates.length > 0 && all.some((row) => list(row.cells).length === dates.length);
    const lastDay = state.board?.session?.date === dates.at(-1) ? "今天" : md(dates.at(-1));
    const picked = selected ? selectedLeader(theme)?.symbol : null;
    const table = boardTable(theme);
    const candidates = candidateLines(theme);
    const pending = Boolean(candidates) && !list(theme.candidates).length;
    const toggle = (key, title, glyph) => `<button type="button" class="group-toggle" data-market-page="disclose" data-theme-id="${esc(theme.id)}" data-part="${key}" aria-expanded="${state.expanded.has(key + theme.id)}">${glyph ? icon(glyph) : ""}${title}</button>`;
    const fold = (key, body) => `<div class="group-fold"${state.expanded.has(key + theme.id) ? "" : " hidden"}>${body}</div>`;
    const historyTable = table ? fold("table", table) : "";
    const detail = selected && inlineChart() ? aside() : "";
    // A symbol can also occur as a signal. Place the single narrow-screen
    // chart at the stock itself, never at a duplicate signal row.
    const ownIndex = !all.some((row) => row.symbol === picked) && !answered.has(picked)
      ? theme.yours.findIndex((row) => row.symbol === picked && row.kind !== "signal") : -1;
    return head + `<div class="theme-actions">${pending ? toggle("origin", "起爆日待定") : ""}${table ? toggle("table", "逐日上板", "grid") : ""}` +
      `<button type="button" class="wb-pill" data-market-page="select" data-theme-id="${id}" aria-pressed="${selected}" aria-label="查看${name}的日 K 和消息" title="查看日 K 和消息">${icon("market")}</button>` +
      `<button type="button" class="wb-pill" data-market-page="edit-theme" data-theme-id="${id}" aria-label="改${name}" title="编辑题材">${icon("edit")}</button></div></div>` +
      alerts + (answer ? answerBox(theme) : ignitionLines(theme)) + (pending ? fold("origin", candidates) : candidates) + question +
      historyTable + (answer ? identities(theme, tracked ? dates : [], picked, detail) +
        (rows.length && answered.size ? `<p class="ans-rest">${esc(`另外 ${rows.length} 只照旧列在下面，模型没给${rows.length === 1 ? "它" : "它们"}提身份。`)}</p>` : "") : "") +
      (rows.length || theme.yours.length ? `<div class="stock-head"><span>名称</span><span>现价</span><span>涨跌幅</span>` +
        (tracked && rows.length ? `<div class="track-head"><div><span class="n">${esc(md(dates[0]))}</span><span>${esc(lastDay)}</span></div></div>` : "<span>备注</span>") + "</div>" : "") +
      rows.map((row) => memberRow(theme, row, tracked ? dates : [], row.symbol === picked) + outsideAnswer(theme, row.symbol) + (row.symbol === picked ? detail : "")).join("") +
      strays(theme, new Set([...answered, ...rows.map((row) => row.symbol)])) +
      theme.yours.map((row, i) => ownRow(row, theme, row.symbol === picked) + (i === ownIndex ? detail : "")).join("") +
      (picked ? "" : detail) + "</article>";
  }
  function mineView() {
    const board = state.board;
    if (!board) return state.boardFailed || state.offline ? "" : '<p class="wb-empty">正在读取行情。</p>';
    const selected = selectedTheme();
    return `${isText(board.holdingsNote) ? `<p class="wb-cap">${esc(board.holdingsNote)}</p>` : ""}` +
      `${isText(board.signalsNote) ? `<p class="wb-cap">${esc(board.signalsNote)}</p>` : ""}` +
      (themes().length ? themes().map((theme) => themeBlock(theme, theme.id === selected?.id)).join("") : `<p class="wb-empty">${esc(NO_THEMES)}</p>`) +
      `<div class="theme-head is-others"><span>不在这些题材里的</span><button type="button" class="wb-pill" data-market-page="edit-watch">编辑自选</button></div>` +
      `${list(board.others).map((row) => ownRow(row)).join("")}` +
      (themes().some((theme) => list(theme.track?.dates).length > 0) ? `${LEGEND}<p class="wb-cap">${esc(TRACK_NOTE)}</p>` : "") +
      (themes().length > 1 ? `<p class="wb-cap">${esc(STRENGTH_NOTE)}</p>` : "") +
      '<p class="wb-cap">每个题材下面先是名单里的股票，再是当天预案在这个题材里的信号，然后是你的持仓和自选。</p>';
  }
  const warnLine = (text) => `<p class="wb-warn"><span>${esc(text)}</span></p>`;
  // Half a sentence after the line: how many of that day's model runs did not
  // come through and why, while the last one did not either (the server's
  // model.rounds of that day); nothing otherwise.
  function roundsNote(date) {
    const rounds = state.daily?.model?.rounds?.[date];
    if (!rounds || !finite(rounds.failed) || rounds.failed <= 0 || rounds.lastOk === true) return "";
    const reasons = list(rounds.reasons).filter(isText);
    return `；模型${rounds.today === true ? "今天" : "当天"} ${rounds.failed} 轮没成${reasons.length ? `：${reasons.join("、")}` : ""}`;
  }
  // Half a sentence after it: the day's new words after the close and where
  // they went (the server's newWords of that day); nothing otherwise.
  function newWordsNote(date) {
    const words = state.daily?.newWords;
    return words?.date === date && isText(words.line) ? `；${words.line}` : "";
  }
  // During the session, the look's hint of Tonghuashun's new words: shown only, recognised after the close.
  function hintNote(shown) {
    if (shown?.live !== true || shown.closed === true) return "";
    const words = list(shown.newWords).filter((item) => isText(item?.word) && finite(item.count));
    if (!words.length) return "";
    if (words.length === 1) return `；同花顺口径的新词：${words[0].word}（${words[0].count} 家，只是提示，收盘后再认）`;
    return `；同花顺口径的新词：${words.map((item) => `${item.word}（${item.count} 家）`).join("、")}，只是提示，收盘后再认`;
  }
  // One line, folded to its headline: the server's look at today's pool while
  // the day has no review yet (盘中, or 收盘 once the market has closed, with
  // the time the pool stood so), else the latest day's review. Above it, the day a review could not be made for.
  // Nothing before the first review or look.
  function dailyReview() {
    const { review, live, pending } = state.daily ?? {};
    const failed = isText(pending?.date) && isText(pending.message)
      ? warnLine(`${pending.date} 的收盘复盘还没做成：${pending.message}${pending.retrying === true ? "稍后会再试。" : ""}`) : "";
    const usable = (item) => isText(item?.date) && isText(item.headline) && isText(item.text);
    const [shown, label] = usable(live) ? [live, `${live.closed === true ? "收盘" : "盘中"} ${clock(live.at)}`] : usable(review) ? [review, "收盘复盘"] : [null, ""];
    if (!shown) return failed;
    return `${failed}<details class="day-review" data-market-page-daily${state.dailyOpen ? " open" : ""}>` +
      `<summary>${esc(`${shown.date.slice(5)} ${label}：${shown.headline}${roundsNote(shown.date)}${hintNote(shown)}${newWordsNote(shown.date)}`)}</summary><div class="day-review-text">${esc(shown.text)}</div></details>`;
  }
  const stalePool = (receivedAt) => `涨停池这次没拿到，下面是 ${clock(receivedAt)} 的。`;
  function poolRow(group, followed) {
    const leader = group.leader;
    const change = finite(leader.changePercent) ? `<div${cls(tone(leader.changePercent))}>${pct(leader.changePercent)}</div>` : "";
    const action = followed.has(themeName(group.industry)) ? "<small>已关注</small>"
      : `<button type="button" class="wb-pill" data-market-page="follow" data-industry="${esc(group.industry)}" aria-label="关注${esc(group.industry)}"${state.following ? " disabled" : ""}>关注</button>`;
    return `<div class="strongest-row"><div>${esc(group.industry)}</div><div>涨停 ${esc(group.limitUpCount)} 家</div>` +
      `<div><strong>${esc(isText(leader.name) ? leader.name : leader.symbol)}</strong><small>${esc(streakWords(leader))}</small></div>${change}<div>${action}</div></div>`;
  }
  function strongestView() {
    const pool = state.pool;
    if (!pool) return state.poolFailed ? warnLine(POOL_DOWN) : '<p class="wb-empty">正在读取涨停池。</p>';
    const groups = list(pool.groups);
    const notes = [];
    if (state.poolFailed) notes.push(warnLine(groups.length ? stalePool(pool.receivedAt) : POOL_DOWN));
    else {
      if (pool.state === "unavailable") notes.push(warnLine(isText(pool.message) ? pool.message : POOL_DOWN));
      else if (isText(pool.message)) notes.push(`<p class="wb-cap">${esc(pool.message)}</p>`);
      if (pool.state === "stale") notes.push(warnLine(stalePool(pool.receivedAt)));
      if (pool.state === "empty") notes.push('<p class="wb-empty">今天还没有涨停的。</p>');
    }
    if (!groups.length) return notes.join("");
    const followed = new Set(themes().map((theme) => theme.name));
    return `${notes.join("")}${groups.map((group) => poolRow(group, followed)).join("")}` +
      '<p class="wb-cap">按涨停家数排，领涨是其中连板最高的一只。分组和领涨都是行情源给的，不是你定的题材和龙头。</p>';
  }
  function chart(leader) {
    if (!CHARTED.test(leader.symbol)) return '<p class="wb-empty">这只票暂时没有日 K。</p>';
    const entry = history.get(leader.symbol);
    if (!entry) return `<p class="wb-empty">${historyFailed === leader.symbol ? "日 K 暂时拿不到。" : "正在读取日 K。"}</p>`;
    const bars = entry.bars, range = state.range < bars.length ? state.range : 0;
    const lines = periods.filter((n) => bars.length >= n).map((n) =>
      `<span class="ma-${n}">MA${n}  ${price(average(bars, bars.length - 1, n))}</span>`).join("");
    const options = [10, 20, 0].filter((n) => n < bars.length).map((n) =>
      `<button type="button" data-market-page="range" data-range="${n}" aria-pressed="${n === range}">${n ? `${n} 日` : "全部"}</button>`).join("");
    const note = historyFailed === leader.symbol || entry.stale ? " · 日线更新失败，显示上次数据" : "";
    return `<div class="chart-tools"><div class="chart-legend">${lines}</div><div role="group" aria-label="日 K 范围">${options}</div></div>` +
      `<div class="chart-plot">${candles(leader.name, bars, range)}<div class="chart-tip" hidden></div></div>` +
      `<p class="wb-cap">近 ${range || bars.length} 个交易日，${entry.adjustment === "qfq" ? "前复权" : "不复权"} · 截至 ${esc(bars.at(-1).date)}${note}</p>`;
  }
  // Read off the nearest day without re-rendering the page on pointer movement.
  function inspectChart(event) {
    const plot = event.target?.closest?.(".chart-plot");
    if (!plot || !state.active) return;
    const svg = plot.querySelector("svg"), tip = plot.querySelector(".chart-tip");
    const guide = svg.querySelector(".chart-guide");
    const all = history.get(selectedLeader()?.symbol)?.bars;
    if (!all) return;
    const bars = state.range ? all.slice(-state.range) : all;
    const box = svg.getBoundingClientRect();
    const ratio = (event.clientX - box.left) / box.width * chartWidth / plotWidth;
    if (ratio < 0 || ratio > 1 || (event.type === "pointerout" && !plot.contains(event.relatedTarget))) {
      tip.hidden = true;
      guide.setAttribute("hidden", "");
      return;
    }
    const i = Math.min(bars.length - 1, Math.floor(ratio * bars.length));
    const at = (i + .5) * plotWidth / bars.length;
    guide.setAttribute("x1", at);
    guide.setAttribute("x2", at);
    guide.removeAttribute("hidden");
    tip.hidden = false;
    tip.classList.toggle("is-right", ratio < .5);
    tip.textContent = barText(bars[i]).replaceAll("  ", "\n");
  }
  document.addEventListener("pointerdown", inspectChart);
  document.addEventListener("pointermove", inspectChart);
  document.addEventListener("pointerout", inspectChart);

  function aside() {
    const theme = selectedTheme();
    if (!theme) return "";
    const leader = selectedLeader(theme);
    const change = leader && shownChange(leader);
    const role = leader?.short || ({ watch: "自选", holding: "持仓", signal: "信号" })[leader?.kind] || "龙头";
    const leaderPart = leader
      ? `<section class="quote-panel"><div class="quote-title"><div><h2>${esc(leader.name)} 日 K</h2><p class="wb-cap">${esc(`${theme.name}的${role}${isText(leader.evidence) ? `，${leader.evidence}` : ""}`)}</p></div>` +
        `<span class="ticker">${esc(String(leader.symbol ?? "").toUpperCase())}</span><div class="quote-value ${tone(change, 2)}"><b>${price(leader.last)}</b> ${pct(change, 2)}${flag(leader)}</div></div>` +
        `${chart(leader)}</section>` : "";
    const news = themeNews ? themeNews(theme) : '<p class="wb-cap">消息还没接上。</p>';
    const heading = `${esc(theme.name)}的消息`;
    const feed = narrow?.matches
      ? `<details class="quote-news" data-market-news${state.newsOpen ? " open" : ""}><summary>${heading}</summary>${news}</details>`
      : `<section class="quote-news"><h2>${heading}</h2>${news}</section>`;
    return `<aside class="market-detail" data-scroll-key="detail-${esc(theme.id)}-${esc(leader?.symbol ?? "")}">${leaderPart}${feed}</aside>`;
  }
  function freshness() {
    const board = state.board;
    const session = isText(board?.session?.label) ? `（${board.session.label}）` : "";
    const parts = [`行情 ${board ? clock(board.servedAt, true) : "—"}，腾讯${session}`];
    if (isText(board?.sectorDate)) parts.push(`板块 ${board.sectorDate} 日线`);
    if (state.paused) parts.push("已暂停");
    return `<p class="freshness"><span>${esc(parts.join("；"))}</span><button type="button" data-market-page="refresh" aria-busy="${state.loading}">${icon("refresh")}刷新</button>` +
      `<button type="button" data-market-page="pause">${icon(state.paused ? "play" : "pause")}${state.paused ? "继续" : "暂停"}</button></p>`;
  }
  function render() {
    const review = dailyReview();
    return `${driftAlert()}${notices()}${indexStrip()}<div class="market-status">${review ? `<div>${icon("pulse")}${review}</div>` : ""}${freshness()}</div>` +
      `<div class="market-layout"><section class="market-list"><header><h1>${icon("mode")}题材和龙头</h1>` +
      `<div class="wb-seg" role="group" aria-label="看哪些题材">${VIEWS.map(([id, label]) =>
        `<button type="button" data-market-page="view" data-view="${id}" aria-pressed="${state.view === id}">${label}</button>`).join("")}</div>` +
      `<button type="button" class="add-theme" data-market-page="add-theme">${icon("add")}添加题材</button></header>` +
      `${state.view === "top" ? strongestView() : mineView()}</section>${inlineChart() ? "" : aside()}</div>` +
      `<details data-market-page-review${state.reviewOpen ? " open" : ""}><summary>按日期回看题材</summary>${coreSectorUI.render()}</details>`;
  }

  // ---- events ----

  document.addEventListener("click", (event) => {
    const el = event.target?.closest?.("[data-market-page]");
    if (!el || el.disabled || !state.active) return;
    const { marketPage: action, view, themeId, symbol, industry, date } = el.dataset;
    if (action === "view" && VIEWS.some(([id]) => id === view)) {
      state.view = view;
      changed();
      if (view === "top") loadPool();
    }
    if (action === "toggle-theme") {
      if (collapsed.has(themeId)) collapsed.delete(themeId);
      else collapsed.add(themeId);
      const ids = themes().map((theme) => theme.id).filter((id) => collapsed.has(id));
      try { storage?.setItem?.(COLLAPSED_KEY, JSON.stringify(ids)); } catch { /* keep for this page */ }
      changed();
    }
    if (action === "select") {
      state.theme = themeId ?? state.theme;
      state.symbol = symbol ?? null;
      // A stock with a history unfolds it; a second click folds it.
      const row = symbol ? rowsOf(selectedTheme()).find((item) => item.symbol === symbol) : null;
      const key = `${state.theme}:${symbol}`;
      state.open = row && list(row.events).length && state.open !== key ? key : null;
      changed();
      loadHistory(selectedLeader()?.symbol);
      if (inlineChart()) document.querySelector(".market-detail")?.scrollIntoView({ block: "nearest" });
    }
    if (action === "disclose") {
      const key = el.dataset.part + themeId;
      if (state.expanded.has(key)) state.expanded.delete(key);
      else state.expanded.add(key);
      changed();
    }
    if (action === "range" && ["10", "20", "0"].includes(el.dataset.range)) {
      state.range = Number(el.dataset.range);
      changed();
    }
    if (action === "refresh") poll();
    if (action === "pause") {
      state.paused = !state.paused;
      if (state.paused) clearTimeout(timer);
      else poll();
      changed();
    }
    if (action === "follow") follow(industry);
    if (action === "candidate" && isText(themeId) && isText(date)) {
      const key = `${themeId}:${date}`;
      state.candidate = state.candidate === key ? null : key;
      changed();
    }
    if (action === "ignite") ignite(themeId, date);
    if (action === "adopt" && isText(symbol)) adopt(themeId, el.dataset.answerId, symbol);
    if (action === "adopt-ignition") adopt(themeId, el.dataset.answerId);
    if (isText(themeId) && isText(symbol)) {
      const key = `${themeId}:${symbol}`;
      const ask = state.asks[key];
      if (action === "adopt-confirm" && ask) adopt(themeId, ask.answerId, symbol, true);
      if (action === "adopt-drop") {
        delete state.asks[key];
        changed();
      }
      if (action === "teach-open") openTeach(themeId, el.dataset.answerId, symbol);
      if (action === "teach") teach(themeId, symbol);
      if (action === "teach-close" && !state.teaching[key]?.sending) {
        delete state.teaching[key];
        changed();
      }
    }
    if (action === "teach-void") voidTaught(el.dataset.id);
    if (["settle-rule", "settle-edited", "settle-only"].includes(action)) settleRule(el.dataset.id, action.slice("settle-".length));
    if (action === "settle-edit" || action === "settle-close") {
      const { id } = el.dataset, draft = touchRule(id);
      if (draft && !draft.sending) {
        const editing = action === "settle-edit";
        draft.words = editing ? draft.words ?? draft.text : null;
        changed();
        // The button pressed is gone: on to what took its place.
        const next = document.getElementById?.(`settle-${editing ? "words" : "edit"}-${themeId}-${id}`);
        next?.focus({ preventScroll: true });
        if (editing) next?.setSelectionRange(next.value.length, next.value.length);
      }
    }
    if (action === "all-events" && isText(themeId) && isText(symbol)) {
      const key = `${themeId}:${symbol}`;
      state.allEvents = state.allEvents === key ? null : key;
      changed();
    }
    if (action === "edit-watch") watchEditor.open();
    if (action === "edit-theme" || action === "role-edit") openThemeEditor(themeId);
    if (action === "role-keep") {
      const ask = themes().find((theme) => theme.id === themeId)?.alert;
      if (ask?.symbol === symbol) keepRole(`${ask.date}:${themeId}:${symbol}`);
      changed();
    }
    if (action === "add-theme") {
      themesId++; // a 改 read still out must not replace the empty dialog
      editTheme(null);
    }
  });
  // A driver, a reason on the 不对，我来定 form, or a rule under 改几个字再记 is
  // kept as it is typed so a redraw does not lose it; 定为起爆日, 定下 or 记下
  // is let go of as soon as there is one, without a redraw under the caret. A
  // tick on an old rule redraws: what it leads to may have to be said.
  // Nothing is stored while an input method composes; its end stores the text
  // (Safari sends the last input before compositionend). Redraws wait for that
  // end in the shell (createRedraw in shell-ui.js).
  const typed = (event) => {
    const target = event.target;
    if (!state.active || !target?.matches?.("[data-driver], [data-teach], [data-settle]")) return;
    if (event.type === "input" && event.isComposing) return;
    const value = String(target.value ?? "");
    const { driver: key, teach: field, settle: part, themeId, symbol } = target.dataset;
    if (part) {
      const draft = touchRule(target.dataset.id);
      if (!draft || draft.sending) return;
      if (part === "void") {
        draft.ticks[target.checked ? "add" : "delete"](target.dataset.rule);
        changed();
      } else if (draft.words !== null) {
        draft.words = value;
        const button = target.closest?.(".ans-rule")?.querySelector?.('[data-market-page="settle-edited"]');
        if (button) button.disabled = !isText(value);
      }
    } else if (field) {
      const draft = state.teaching[`${themeId}:${symbol}`];
      if (draft && !draft.sending && ["identity", "why"].includes(field) && draft[field] !== value) {
        draft[field] = value;
        draft.opId = null; // other words are another operation
        const button = target.closest?.(".ans-form")?.querySelector?.('[data-market-page="teach"]');
        if (button) button.disabled = !canSettle(draft);
      }
    } else {
      state.drivers[key] = value;
      const button = target.closest?.(".cand-open")?.querySelector?.('[data-market-page="ignite"]');
      if (button) button.disabled = !value.trim() || state.igniting;
    }
  };
  document.addEventListener("input", typed);
  document.addEventListener("compositionend", typed);
  // <details> toggles do not bubble, so this listens while capturing.
  document.addEventListener("toggle", (event) => {
    if (event.target?.matches?.("[data-market-news]")) state.newsOpen = event.target.open;
    if (event.target?.matches?.("[data-market-page-daily]")) state.dailyOpen = event.target.open;
    if (!event.target?.matches?.("[data-market-page-review]")) return;
    state.reviewOpen = event.target.open;
    coreSectorUI.setActive(state.active && state.reviewOpen);
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (!state.paused) poll();
  });
  globalThis.addEventListener?.("offline", () => {
    state.offline = true;
    clearTimeout(timer);
    changed();
  });
  globalThis.addEventListener?.("online", () => {
    state.offline = false;
    changed();
    if (!state.paused) poll();
  });

  return {
    render,
    getWatch: () => watchEditor.symbols(),
    // Reads the watchlist (and moves an old browser list up, once) without
    // turning the page on: nothing when it is read already, a read in flight
    // is shared, and it never rejects.
    loadWatch: () => watchEditor.load(),
    // Reads the board again now (and the pool if that view shows); nothing while inactive.
    refresh: reload,
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      clearTimeout(timer);
      coreSectorUI.setActive(active && state.reviewOpen);
      if (active) {
        watchEditor.load();
        poll();
        return;
      }
      // Leaving: whatever is still out is cancelled, and ignored if it lands.
      boardId++; poolId++; historyId++; themesId++; dailyId++;
      // Returning can retry interrupted charts without refetching completed ones.
      for (const symbol of trends.keys()) if (reads[indexKey(symbol)]) trends.delete(symbol);
      for (const kind of Object.keys(reads)) { reads[kind].abort(); delete reads[kind]; }
      state.loading = false;
      historyLoading = false;
    },
  };
}

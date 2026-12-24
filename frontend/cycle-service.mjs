// What the mode tab says the market looks like, and where that sits in the
// book's cycle. The figures are for one trading day, the data day: today once
// the session has begun, otherwise (before 9:15, and from 9:15 to 9:30 while
// today's pools are still empty) the previous trading day's close. Today's
// limit-up pool comes through the strongest service (one request window with
// 最强行业). The four days before (their highest board, and the previous day's
// whole pool for 高低切) are read from the close looks the workbench kept; a
// day without one is asked by date, and kept in memory. The limit-down, 炸板
// and yesterday's-limit-up pools come from the same Eastmoney page; the
// indices and turnover from the quote service. Nothing is written anywhere,
// and no daily bar is read.
import { readCycle } from "./cycle-reading.mjs";
import { fetchLimitUpPool, fetchMarketPool } from "./limit-up-provider.mjs";
import { getWorkbenchPhase, previousTradingDates } from "./market-calendar.mjs";
import { rankIndustries, streakGapNote } from "./strongest-service.mjs";

const PAST_DAYS = 4;
const TOP_INDUSTRIES = 3;
// 高位: the previous day's stocks at this many boards or more.
const HIGH_STREAK = 3;
const INDICES = [["sh000001", "上证指数"], ["sz399001", "深证成指"], ["sz399006", "创业板指"]];
// The Shanghai index and the Shenzhen component index each carry their whole
// exchange's turnover (checked 2026-12-07: 深证成指 and 深证综指 report the same amount).
const TURNOVER = ["sh000001", "sz399001"];
const TIMELY = new Set(["current", "close"]);
const POOL_NAMES = { down: "跌停池", broken: "炸板池", yesterday: "昨日涨停池" };
const NO_CALENDAR = "交易日历缺失，不知道该看哪一天。";
const BEFORE_OPEN = "9:30 开盘后才有今天的数。";
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isObject = (value) => value !== null && typeof value === "object";
const validDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const ymd = (date) => date.replaceAll("-", "");
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const notYet = (name) => `${name}的行情源还没到今天，今天还没有数。`;
// A pool from the second source (source-fallback.mjs), said once a snapshot.
// Its runs that sealed again after a day without a board are counted from the
// kept days; only those it could not count are said (streakGapNote).
const FROM_THS = "东方财富没回应，这次的池子用的是同花顺的：昨日涨停的今天涨跌是拿报价拼的。";
const said = (notes, note) => { if (!notes.includes(note)) notes.push(note); };
const fromThs = (notes, gaps) => {
  said(notes, FROM_THS);
  if (Number.isSafeInteger(gaps) && gaps > 0) said(notes, streakGapNote(gaps));
};
// Code-unit order: the same on every machine, whatever its locale.
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The trading day the figures are for, from the workbench phase: the data
 * day, whether it is the live session or a close, and whether today's
 * continuous session is still to open (9:15 to 9:30); null without a calendar.
 */
export function dataDayOf(read) {
  const session = read?.session;
  const expected = session?.expectedQuoteDate;
  if (!validDate(expected)) return null;
  if (read.phase === "mid" && (session.status === "auction" || (session.status === "preopen" && expected === session.date))) {
    const previous = previousTradingDates(session.date, 1)[0];
    return previous ? { date: previous, basis: "close", waitingOpen: true } : null;
  }
  return { date: expected, basis: read.phase === "mid" ? "live" : "close", waitingOpen: false };
}

// Whether a past day's pool is in fact today's (the source ignored the date
// asked for): the same count and nearly all the same stocks at the same
// streak. A few shared first boards are normal for days apart.
function sameAsToday(pool, today) {
  const shared = pool.stocks.filter((stock) => today.keys.has(`${stock.symbol}:${stock.streak}`)).length;
  return pool.total === today.total && shared * 10 >= pool.stocks.length * 8;
}

// The day's limit-up stocks as { symbol, name, streak, industry }, from the
// strongest service's groups or from a pool read by date.
const membersOfGroups = (groups) => groups.flatMap((group) => (group.members ?? []).map((member) => ({ ...member, industry: group.industry })));
const keysOf = ({ total, groups }) => ({ total, keys: new Set(membersOfGroups(groups).map((member) => `${member.symbol}:${member.streak}`)) });

function limitUpOf({ total, groups, streakGaps, truncated }) {
  const members = groups.flatMap((group) => group.members ?? []);
  const heights = new Map();
  for (const { streak } of members) if (streak >= 2) heights.set(streak, (heights.get(streak) ?? 0) + 1);
  return {
    count: total,
    maxHeight: members.length ? Math.max(...members.map((member) => member.streak)) : 0,
    ladder: [...heights].sort((a, b) => b[0] - a[0]).map(([height, count]) => ({ height, count })),
    top: groups.slice(0, TOP_INDUSTRIES).map((group) => ({
      industry: group.industry, count: group.limitUpCount, leader: group.leader?.name || group.leader?.symbol || null, leaderStreak: group.leader?.streak ?? null,
    })),
    // Boards the second source could not count (each at least 1), and a pool cut
    // off at one page: the day's heights may be short.
    ...(streakGaps > 0 ? { streakGaps } : {}),
    ...(truncated === true ? { truncated } : {}),
  };
}

function yesterdayOf(pool) {
  const priced = pool.stocks.filter((stock) => finite(stock.changePercent));
  const sum = (stocks) => ({
    count: stocks.length,
    avg: mean(stocks.map((stock) => stock.changePercent)),
    red: stocks.filter((stock) => stock.changePercent > 0).length,
  });
  return { ...sum(priced), ladder: sum(priced.filter((stock) => stock.streak >= 2)) };
}

/**
 * What 高低切 is read from. `high`: the previous day's stocks at 3 boards or
 * more, highest first, each with its change on the data day, whether it is
 * still sealed and whether it closed limit-down (null where that pool is
 * missing); null without the previous day's pool. `firstBoards`: the data
 * day's first boards counted by industry, most first, `isNew` when the
 * previous day had no limit-up in that industry; null without the day's pool.
 */
function highLowOf({ previous, members, yesterdayPool, downPool }) {
  const todaySymbols = members ? new Set(members.map((member) => member.symbol)) : null;
  const changes = yesterdayPool ? new Map(yesterdayPool.stocks.map((stock) => [stock.symbol, stock.changePercent])) : null;
  const downs = Array.isArray(downPool?.symbols) ? new Set(downPool.symbols) : null;
  const high = previous
    ? previous.stocks.filter((stock) => stock.streak >= HIGH_STREAK)
      .sort((a, b) => b.streak - a.streak || compareText(a.symbol, b.symbol))
      .map((stock) => ({
        symbol: stock.symbol, name: stock.name ?? null, streak: stock.streak, industry: stock.industry,
        change: changes && finite(changes.get(stock.symbol)) ? changes.get(stock.symbol) : null,
        sealed: todaySymbols ? todaySymbols.has(stock.symbol) : null,
        limitDown: downs ? downs.has(stock.symbol) : null,
      }))
    : null;
  let firstBoards = null;
  if (members) {
    const before = previous ? new Set(previous.stocks.map((stock) => stock.industry)) : null;
    const counts = new Map();
    for (const { streak, industry } of members) if (streak === 1) counts.set(industry, (counts.get(industry) ?? 0) + 1);
    firstBoards = [...counts].map(([industry, count]) => ({ industry, count, isNew: before ? !before.has(industry) : null }))
      .sort((a, b) => b.count - a.count || compareText(a.industry, b.industry));
  }
  return { high, firstBoards };
}

/**
 * snapshot() never throws:
 * { date, basis: "live" | "close", waitingOpen, phase, servedAt, dataAt
 *   (when the newest of the figures was read; null without any),
 *   limitUp: { count, maxHeight, ladder, top, streakGaps?, truncated? }|null,
 *   limitDown: { count }|null, broken: { count, rate }|null,
 *   yesterday: { count, avg, red, ladder: { count, avg, red } }|null,
 *   indices: [{ symbol, name, changePercent|null }], turnover: number|null,
 *   history: [{ date, limitUp, maxHeight } | { date, missing: true }],
 *   highLow: { high, firstBoards }, notes: string[], reading }
 * (reading from cycle-reading.mjs). The three pools are asked at most once
 * per window (three minutes while the session is open, five otherwise) and
 * not at all from 9:15 to 9:30, when what was kept for the same day is shown;
 * concurrent callers share the request. A past day not obtained is asked
 * again at most every ten minutes, by a look at once. `gate` is the Eastmoney
 * cool-down (eastmoney-gate.mjs) the pool fetchers go through: while it cools,
 * the snapshot says until when. `keptPool` is a closed day's limit-up pool as
 * the workbench kept it ((date) => { total, stocks } or null, look-log.mjs
 * closePoolOf): with it a restart asks for none of the days before that it
 * knew. From 9:15 to 9:30 the data day itself is still asked for: what is kept
 * has no seal times, and they say who leads an industry.
 */
export function createCycleService({
  strongest,
  market,
  fetchPoolImpl = fetchMarketPool,
  fetchUpPoolImpl = fetchLimitUpPool,
  getPhase = getWorkbenchPhase,
  now = () => new Date(),
  gate = null,
  keptPool = () => null,
  openTtlMs = 180_000,
  closedTtlMs = 300_000,
  pastRetryMs = 600_000,
}) {
  // kind -> { date, value, at, notYet } of the last answer for its day; failures keep the last value.
  const pools = new Map();
  const failed = new Set();
  const dayPools = new Map(); // date -> a past day's whole limit-up pool
  const dayTried = new Map(); // date -> when it was last asked and not obtained
  let requestedAt = -Infinity, requestedFor = null, inFlight = null, pastInFlight = null;

  async function askPool(kind, date) {
    try {
      const pool = await fetchPoolImpl(kind, ymd(date));
      const late = validDate(pool?.quoteDate) && pool.quoteDate < date;
      pools.set(kind, { date, value: late ? null : pool, at: now(), notYet: late });
      failed.delete(kind);
    } catch {
      failed.add(kind);
    }
  }
  function takeKept(days) {
    for (const day of days) {
      if (dayPools.has(day)) continue;
      let pool = null;
      try {
        pool = keptPool(day);
      } catch { /* asked for instead */ }
      if (pool) dayPools.set(day, pool);
    }
  }
  // One past day's limit-up pool, kept when it is the day's own. `guard`
  // says whether a pool is in fact today's (the source ignored the date).
  // `again`: a look asks though another caller's ask failed a moment ago.
  async function askDay(day, guard, again = false) {
    if (dayPools.has(day) || (!again && now().getTime() - (dayTried.get(day) ?? -Infinity) < pastRetryMs)) return;
    try {
      const pool = await fetchUpPoolImpl(ymd(day));
      if (pool?.stocks?.length && !guard(pool)) {
        dayPools.set(day, pool);
        dayTried.delete(day);
        return;
      }
    } catch { /* below */ }
    dayTried.set(day, now().getTime());
  }
  async function askPast(days, guard, again) {
    for (const day of days) await askDay(day, guard, again);
  }
  // The past days are asked in the background, one after another: they must
  // not hold up the answer (the page stops waiting at 12 s); what they find
  // shows from the next read on. From 9:15 to 9:30 the data day's own pool is
  // asked first and waited for, and the three pools are not asked.
  async function refresh({ date, waitingOpen }, today) {
    // Before the open there is no pool of today to mistake a past day for.
    const guard = waitingOpen ? () => false : today ? (pool) => sameAsToday(pool, today) : null;
    if (!guard) return Promise.all(Object.keys(POOL_NAMES).map((kind) => askPool(kind, date)));
    if (waitingOpen) await askDay(date, guard);
    pastInFlight ??= askPast(previousTradingDates(date, PAST_DAYS), guard).finally(() => { pastInFlight = null; });
    if (!waitingOpen) await Promise.all(Object.keys(POOL_NAMES).map((kind) => askPool(kind, date)));
  }

  // The data day's limit-ups through the strongest service (the day is today's
  // quote day). `previous` is the pool of the day before, when there is one: the
  // second source does not say what day it is on, only the same pool again tells.
  async function readToday(date, previous, notes, options) {
    let snap;
    try {
      snap = await (options ? strongest.snapshot(options) : strongest.snapshot());
    } catch {
      snap = null;
    }
    if (!isObject(snap) || snap.state === "unavailable" || snap.date !== date || !Array.isArray(snap.groups)) {
      notes.push("涨停池没取到。");
      return null;
    }
    if ((validDate(snap.sourceDate) && snap.sourceDate < date) || (previous && sameAsToday(previous, keysOf(snap)))) {
      notes.push(notYet("涨停池"));
      return null;
    }
    if (snap.state === "stale") notes.push(`涨停池这次没取到，用的是 ${CLOCK.format(new Date(snap.receivedAt))} 的。`);
    if (snap.truncated) notes.push("涨停的太多，涨停池只取到一页，连板梯队可能不全。");
    if (snap.source === "ths") fromThs(notes, snap.streakGaps);
    return { total: snap.total, groups: snap.groups, receivedAt: snap.receivedAt, streakGaps: snap.streakGaps, truncated: snap.truncated };
  }
  // The data day's limit-ups from a pool read by date (9:15 to 9:30).
  function readKept(date, notes) {
    const pool = dayPools.get(date);
    if (!pool) {
      notes.push("涨停池没取到。");
      return null;
    }
    if (pool.truncated) notes.push("涨停的太多，涨停池只取到一页，连板梯队可能不全。");
    return { total: pool.total, groups: rankIndustries(pool.stocks) };
  }

  // A pool's figures for the day, with when they were read pushed to `stamps`.
  function poolValue(kind, date, notes, stamps) {
    const kept = pools.get(kind);
    const name = POOL_NAMES[kind];
    if (!kept || kept.date !== date) {
      if (failed.has(kind)) notes.push(`${name}没取到。`);
      return null;
    }
    if (kept.notYet) {
      notes.push(notYet(name));
      return null;
    }
    if (failed.has(kind)) notes.push(`${name}这次没取到，用的是 ${CLOCK.format(kept.at)} 的。`);
    if (kept.value?.source === "ths") fromThs(notes, kept.value.streakGaps);
    if (kept.value) stamps.push(kept.at.getTime());
    return kept.value;
  }
  // From 9:15 to 9:30: only what was kept for the same day, nothing said per pool.
  function keptValue(kind, date) {
    const kept = pools.get(kind);
    return kept && kept.date === date && !kept.notYet ? kept.value : null;
  }

  async function readQuotes() {
    let answer;
    try {
      answer = await market.quotes(INDICES.map(([symbol]) => symbol));
    } catch {
      answer = null;
    }
    const bySymbol = new Map((answer?.quotes ?? []).filter(isObject).map((quote) => [quote.symbol, quote]));
    const timely = (symbol) => {
      const quote = bySymbol.get(symbol);
      return quote && TIMELY.has(quote.quality) ? quote : null;
    };
    const indices = INDICES.map(([symbol, name]) => ({ symbol, name, changePercent: finite(timely(symbol)?.changePercent) ? timely(symbol).changePercent : null }));
    const amounts = TURNOVER.map((symbol) => timely(symbol)?.amountCny);
    return { indices, turnover: amounts.every(finite) ? amounts.reduce((sum, amount) => sum + amount, 0) : null };
  }

  // Whether pool `kind` holds the day's own figure read at or after `since`.
  function freshPool(kind, date, since) {
    const kept = pools.get(kind);
    return Boolean(kept && kept.date === date && !kept.notYet && kept.value && kept.at.getTime() >= since);
  }

  // `fresh` ({ maxAgeMs }) is a look: every figure read within maxAgeMs,
  // the past days waited for, and whether it got them all.
  async function observe(fresh) {
    const time = now();
    const notes = [];
    let phase = "unknown", day = null;
    try {
      const read = getPhase(time);
      phase = read.phase;
      day = dataDayOf(read);
    } catch { /* below */ }
    const empty = {
      date: day?.date ?? null, basis: day?.basis ?? null, waitingOpen: day?.waitingOpen ?? false, phase, servedAt: time.toISOString(),
      dataAt: null, limitUp: null, limitDown: null, broken: null, yesterday: null, indices: [], turnover: null, history: [],
      highLow: { high: null, firstBoards: null }, notes,
    };
    try {
      if (!day) {
        notes.push(NO_CALENDAR);
        throw new Error(NO_CALENDAR);
      }
      const { date, waitingOpen } = day;
      const pastDays = previousTradingDates(date, PAST_DAYS);
      takeKept(pastDays);
      // Before the open the index quotes are today's auction, not the data day's close.
      const quotesRead = waitingOpen ? Promise.resolve({ indices: INDICES.map(([symbol, name]) => ({ symbol, name, changePercent: null })), turnover: null }) : readQuotes();
      let today = waitingOpen ? null : await readToday(date, dayPools.get(pastDays[0]), notes, fresh ? { maxAgeMs: fresh.maxAgeMs, retryFailed: true } : undefined);
      const keys = today && keysOf(today);
      const windowMs = phase === "mid" ? openTtlMs : closedTtlMs;
      // A new window at 9:15 too: the same data day then needs its own pool read by date.
      const windowFor = `${date}:${waitingOpen}`;
      const since = time.getTime() - (fresh?.maxAgeMs ?? 0);
      if (fresh) {
        await inFlight;
        const stale = Object.keys(POOL_NAMES).filter((kind) => !freshPool(kind, date, since));
        if (waitingOpen) await askDay(date, () => false, true);
        else await Promise.all(stale.map((kind) => askPool(kind, date)));
        const guard = waitingOpen ? () => false : keys ? (pool) => sameAsToday(pool, keys) : null;
        if (guard) {
          await pastInFlight;
          await askPast(pastDays, guard, true);
        }
      } else {
        if (!inFlight && (requestedFor !== windowFor || time.getTime() - requestedAt >= windowMs)) {
          requestedAt = time.getTime();
          requestedFor = windowFor;
          inFlight = refresh(day, keys).finally(() => { inFlight = null; });
        }
        await inFlight;
      }
      if (waitingOpen) today = readKept(date, notes);
      const quotes = await quotesRead;
      const cooling = gate?.coolingUntil?.();
      if (cooling instanceof Date) notes.push(`涨停池的来源都没回应，${CLOCK.format(cooling)} 后再试。`);
      // When the newest of the figures was read: a look at the same figures again is no new look.
      const stamps = today?.receivedAt ? [Date.parse(today.receivedAt)] : [];
      const [down, brokenPool, yesterdayPool] = waitingOpen
        ? ["down", "broken", "yesterday"].map((kind) => keptValue(kind, date))
        : ["down", "broken", "yesterday"].map((kind) => poolValue(kind, date, notes, stamps));
      const newest = stamps.filter(Number.isFinite);
      if (waitingOpen && !(down && brokenPool && yesterdayPool)) notes.push(BEFORE_OPEN);
      const limitUp = today && limitUpOf(today);
      const broken = brokenPool && { count: brokenPool.total, rate: limitUp && limitUp.count + brokenPool.total > 0 ? brokenPool.total / (limitUp.count + brokenPool.total) : null };
      // Only the data day and the four before it are kept.
      for (const kept of dayPools.keys()) if (kept !== date && !pastDays.includes(kept)) dayPools.delete(kept);
      const history = pastDays.map((pastDay) => {
        const pool = dayPools.get(pastDay);
        return pool ? { date: pastDay, limitUp: pool.total, maxHeight: Math.max(...pool.stocks.map((stock) => stock.streak)) } : { date: pastDay, missing: true };
      });
      const observed = {
        ...empty, ...quotes, limitUp,
        dataAt: newest.length ? new Date(Math.max(...newest)).toISOString() : null,
        limitDown: down && { count: down.total },
        broken,
        yesterday: yesterdayPool && yesterdayOf(yesterdayPool),
        history,
        highLow: highLowOf({ previous: dayPools.get(pastDays[0]), members: today && membersOfGroups(today.groups), yesterdayPool, downPool: down }),
      };
      const answer = { ...observed, reading: readCycle(observed) };
      if (!fresh) return answer;
      const missing = [];
      const upFresh = Boolean(today?.receivedAt) && Date.parse(today.receivedAt) >= since;
      if (!upFresh) missing.push("涨停池");
      for (const kind of Object.keys(POOL_NAMES)) if (!freshPool(kind, date, since)) missing.push(POOL_NAMES[kind]);
      if (!quotes.indices.every((index) => finite(index.changePercent))) missing.push("指数");
      if (history.length < PAST_DAYS || history.some((item) => item.missing)) missing.push("前几天的最高板");
      const members = upFresh ? membersOfGroups(today.groups).map(({ symbol, name, streak, industry }) => ({ symbol, name: name ?? null, streak, industry })) : null;
      const brokenSymbols = freshPool("broken", date, since) ? pools.get("broken").value.symbols : null;
      const brokenMembers = Array.isArray(brokenSymbols) ? [...brokenSymbols] : null;
      return { snapshot: answer, complete: missing.length === 0, missing, members, brokenMembers };
    } catch {
      const answer = { ...empty, reading: readCycle(empty) };
      return fresh ? { snapshot: answer, complete: false, missing: ["涨停池", ...Object.values(POOL_NAMES), "指数", "前几天的最高板"], members: null, brokenMembers: null } : answer;
    }
  }
  const snapshot = () => observe(null);
  /**
   * A look (market-looks.mjs): like snapshot(), but every figure is read
   * within `maxAgeMs` (asked again when older), the past days are waited for,
   * and the answer says whether it got them all: { snapshot, complete,
   * missing: names of what is not fresh, members: the data day's limit-up
   * stocks when that pool is fresh, else null, brokenMembers: the 炸板 pool's
   * codes when that pool is fresh, else null }.
   */
  const look = ({ maxAgeMs = 60_000 } = {}) => observe({ maxAgeMs });
  /** The end of the Eastmoney cool-down in force, or null. */
  const coolingUntil = () => {
    const until = gate?.coolingUntil?.();
    return until instanceof Date ? until : null;
  };
  return { snapshot, look, coolingUntil };
}

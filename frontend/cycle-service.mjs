// What the mode tab says the market looks like today, and where that sits in
// the book's cycle. The day's limit-up pool comes through the strongest
// service (one request window with 今天最强的); the limit-down, 炸板 and
// yesterday's-limit-up pools come from the same Eastmoney page; the indices
// and turnover from the quote service. The last four trading days' highest
// board come from that day's limit-up pool, asked once and kept in memory.
// Nothing is written anywhere, and no daily bar is read.
import { readCycle } from "./cycle-reading.mjs";
import { fetchLimitUpPool, fetchMarketPool } from "./limit-up-provider.mjs";
import { getWorkbenchPhase, previousTradingDates } from "./market-calendar.mjs";

const PAST_DAYS = 4;
const TOP_INDUSTRIES = 3;
const INDICES = [["sh000001", "上证指数"], ["sz399001", "深证成指"], ["sz399006", "创业板指"]];
// The Shanghai index and the Shenzhen component index each carry their whole
// exchange's turnover (checked 2026-12-07: 深证成指 and 深证综指 report the same amount).
const TURNOVER = ["sh000001", "sz399001"];
const TIMELY = new Set(["current", "close"]);
const POOL_NAMES = { down: "跌停池", broken: "炸板池", yesterday: "昨日涨停池" };
const NO_CALENDAR = "交易日历缺失，不知道该看哪一天。";
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isObject = (value) => value !== null && typeof value === "object";
const validDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const ymd = (date) => date.replaceAll("-", "");
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const notYet = (name) => `${name}的行情源还没到今天，今天还没有数。`;

// Whether a past day's pool is in fact today's (the source ignored the date
// asked for): the same count and nearly all the same stocks at the same
// streak. A few shared first boards are normal for days apart.
function sameAsToday(pool, today) {
  const shared = pool.stocks.filter((stock) => today.keys.has(`${stock.symbol}:${stock.streak}`)).length;
  return pool.total === today.total && shared * 10 >= pool.stocks.length * 8;
}

function limitUpOf(snap) {
  const members = snap.groups.flatMap((group) => group.members ?? []);
  const heights = new Map();
  for (const { streak } of members) if (streak >= 2) heights.set(streak, (heights.get(streak) ?? 0) + 1);
  return {
    count: snap.total,
    maxHeight: members.length ? Math.max(...members.map((member) => member.streak)) : 0,
    ladder: [...heights].sort((a, b) => b[0] - a[0]).map(([height, count]) => ({ height, count })),
    top: snap.groups.slice(0, TOP_INDUSTRIES).map((group) => ({
      industry: group.industry, count: group.limitUpCount, leader: group.leader?.name || group.leader?.symbol || null, leaderStreak: group.leader?.streak ?? null,
    })),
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
 * snapshot() never throws:
 * { date, phase, servedAt, limitUp: { count, maxHeight, ladder, top }|null,
 *   limitDown: { count }|null, broken: { count, rate }|null,
 *   yesterday: { count, avg, red, ladder: { count, avg, red } }|null,
 *   indices: [{ symbol, name, changePercent|null }], turnover: number|null,
 *   history: [{ date, limitUp, maxHeight } | { date, missing: true }],
 *   notes: string[], reading } (reading from cycle-reading.mjs).
 * The three pools are asked at most once per window (three minutes while the
 * session is open, five otherwise); concurrent callers share the request. A
 * past day not obtained is asked again at most every ten minutes. `gate` is
 * the Eastmoney cool-down (eastmoney-gate.mjs) the pool fetchers go through:
 * while it cools, the snapshot says until when.
 */
export function createCycleService({
  strongest,
  market,
  fetchPoolImpl = fetchMarketPool,
  fetchUpPoolImpl = fetchLimitUpPool,
  getPhase = getWorkbenchPhase,
  now = () => new Date(),
  gate = null,
  openTtlMs = 180_000,
  closedTtlMs = 300_000,
  pastRetryMs = 600_000,
}) {
  // kind -> { date, value, at, notYet } of the last answer for its day; failures keep the last value.
  const pools = new Map();
  const failed = new Set();
  const past = new Map(); // date -> { limitUp, maxHeight }
  const pastTried = new Map(); // date -> when it was last asked and not obtained
  let requestedAt = -Infinity, requestedFor = null, inFlight = null;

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
  async function askPast(date, today) {
    if (!today) return;
    for (const day of previousTradingDates(date, PAST_DAYS)) {
      if (past.has(day) || now().getTime() - (pastTried.get(day) ?? -Infinity) < pastRetryMs) continue;
      try {
        const pool = await fetchUpPoolImpl(ymd(day));
        if (pool?.stocks?.length && !sameAsToday(pool, today)) {
          past.set(day, { limitUp: pool.total, maxHeight: Math.max(...pool.stocks.map((stock) => stock.streak)) });
          pastTried.delete(day);
          continue;
        }
      } catch { /* below */ }
      pastTried.set(day, now().getTime());
    }
  }
  // The past days are asked in the background: up to four requests one after
  // another must not hold up the answer (the page stops waiting at 12 s);
  // what they find shows from the next read on.
  let pastInFlight = null;
  async function refresh(date, today) {
    pastInFlight ??= askPast(date, today).finally(() => { pastInFlight = null; });
    await Promise.all(Object.keys(POOL_NAMES).map((kind) => askPool(kind, date)));
  }

  async function readToday(date, notes) {
    let snap;
    try {
      snap = await strongest.snapshot();
    } catch {
      snap = null;
    }
    if (!isObject(snap) || snap.state === "unavailable" || snap.date !== date || !Array.isArray(snap.groups)) {
      notes.push("涨停池没取到。");
      return { limitUp: null, today: null };
    }
    if (validDate(snap.sourceDate) && snap.sourceDate < date) {
      notes.push(notYet("涨停池"));
      return { limitUp: null, today: null };
    }
    if (snap.state === "stale") notes.push(`涨停池这次没取到，用的是 ${CLOCK.format(new Date(snap.receivedAt))} 的。`);
    if (snap.truncated) notes.push("涨停的太多，涨停池只取到一页，连板梯队可能不全。");
    const keys = new Set(snap.groups.flatMap((group) => group.members ?? []).map((member) => `${member.symbol}:${member.streak}`));
    return { limitUp: limitUpOf(snap), today: { keys, total: snap.total } };
  }

  function poolValue(kind, date, notes) {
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
    return kept.value;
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

  async function snapshot() {
    const time = now();
    const notes = [];
    let phase = "unknown", date = null;
    try {
      const read = getPhase(time);
      phase = read.phase;
      date = validDate(read.session?.expectedQuoteDate) ? read.session.expectedQuoteDate : null;
    } catch { /* below */ }
    const empty = { date, phase, servedAt: time.toISOString(), limitUp: null, limitDown: null, broken: null, yesterday: null, indices: [], turnover: null, history: [], notes };
    try {
      if (!date) {
        notes.push(NO_CALENDAR);
        return { ...empty, reading: readCycle(empty) };
      }
      const [{ limitUp, today }, quotes] = await Promise.all([readToday(date, notes), readQuotes()]);
      const windowMs = phase === "mid" ? openTtlMs : closedTtlMs;
      if (!inFlight && (requestedFor !== date || time.getTime() - requestedAt >= windowMs)) {
        requestedAt = time.getTime();
        requestedFor = date;
        inFlight = refresh(date, today).finally(() => { inFlight = null; });
      }
      await inFlight;
      const cooling = gate?.coolingUntil?.();
      if (cooling instanceof Date) notes.push(`东方财富没回应，${CLOCK.format(cooling)} 后再试。`);
      const down = poolValue("down", date, notes);
      const brokenPool = poolValue("broken", date, notes);
      const yesterdayPool = poolValue("yesterday", date, notes);
      const broken = brokenPool && { count: brokenPool.total, rate: limitUp && limitUp.count + brokenPool.total > 0 ? brokenPool.total / (limitUp.count + brokenPool.total) : null };
      const history = previousTradingDates(date, PAST_DAYS).map((day) => (past.has(day) ? { date: day, ...past.get(day) } : { date: day, missing: true }));
      const observed = {
        ...empty, ...quotes, limitUp,
        limitDown: down && { count: down.total },
        broken,
        yesterday: yesterdayPool && yesterdayOf(yesterdayPool),
        history,
      };
      return { ...observed, reading: readCycle(observed) };
    } catch {
      return { ...empty, reading: readCycle(empty) };
    }
  }
  return { snapshot };
}

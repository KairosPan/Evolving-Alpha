// Market board: the one document the market page shows. Each theme lists its
// leader stocks, quoted, then the plan's signals and the owner's own stocks in
// that theme, and its followers with the day's change; the signals and the
// owner's stocks in no theme come last.
// It combines the themes, sector, quote, holdings, watchlist and mode services
// and builds no HTML: names are passed through as data. Only security codes go
// to market.quotes. What moves during the session (leaders, followers, the
// up/down count) comes from the quotes; the sector index and the streak
// wording come from the daily bars of the sector's day. The mode service says
// which signals the plan has and how each stands under the row in force, and
// whether the index has fallen far enough to ask if the plan still holds.
import { INDICES, INDEX_NAMES } from "./market-defaults.js";
import { streakText } from "./streak.mjs";
import { getMarketSession, isKnownTradingDate, previousTradingDates } from "./market-calendar.mjs";
import { SEPARATOR, cellOf, daysOf, eventsOf, evidenceOf, gainSince, hasIdentities, outsideOf, roleTone, shortRole } from "./role-tracks.mjs";
import { belongsTo, countsOf, roundStart } from "./line-days.mjs";
import { ignitionCandidates } from "./line-ignition.mjs";
import { MAX_COLUMNS, alertsOf, columnsOf, conclusionAlertsOf, tableOf } from "./line-table.mjs";

// The most codes market.quotes takes at once. A board's codes fit in one
// group, so one board is one request to the quote source however many
// followers the themes list.
const QUOTE_GROUP_SIZE = 100;
// The sector read is cut off after this long, so the board answers well inside
// the browser's 20-second read limit.
const SECTOR_TIMEOUT_MS = 8000;
// Worst state wins when the codes are quoted in several groups.
const STATE_RANK = { fresh: 0, cached: 1, stale: 2, unavailable: 3 };
// Qualities whose numbers are not a price at all. Any other quality (stale
// included) shows its numbers, with the quality and its label beside them.
const UNPRICED = new Set(["missing", "invalid"]);
// Qualities of a quote that is of the expected day and not late: what the
// drift alert may be asked about.
const TIMELY = new Set(["current", "close"]);
const HOLDINGS_UNREADABLE = "持仓暂时读不出来。";
const SIGNALS_UNREADABLE = "今天的信号暂时读不出来。";
const WATCH_NOTE = "自选";
// The index the drift alert watches.
const DRIFT_INDEX = "sh000001";
// The tracks: this many trading days, today the last.
const TRACK_DAYS = 11;
// The day-by-day table and the theme's own limit-up counts: this many trading days, today the last.
const TABLE_DAYS = 40;
// A candidate ignition day's headlines: that day and this many calendar days before it, at most HEADLINES_MAX.
const HEADLINE_DAYS_BEFORE = 3;
const HEADLINES_MAX = 5;
const NOTE_NO_WORDS = "这个题材还没有关键词和标签，数不出它自己的涨停。";
const NOTE_FILLING = (date) => (date ? `逐日记录还在回补，已补到 ${date}。` : "逐日记录还在回补。");
const NOTE_NO_DAY = "这一轮还没有哪天涨停满 3 家。";
const DAY_MS = 86_400_000;
const calendarDaysBefore = (date, count) => Array.from({ length: count + 1 }, (_, i) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - (count - i) * DAY_MS).toISOString().slice(0, 10));
// During the session the board takes a limit-up pool at most this old: it
// asks again no more often than that (the 最强行业 view may ask sooner, and
// the board then has the newer one).
const POOL_AGE_MS = 120_000;
// The pool read is cut off after this long; the board answers without it.
const POOL_TIMEOUT_MS = 4000;
// A day's pools are asked for once the day is over by this much (Beijing time).
const DAY_DONE_AT = "15:10";
const BEIJING_CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const knownState = (state) => typeof state === "string" && Object.hasOwn(STATE_RANK, state);

// A name that is only the stock's own code is no name: the market and themes
// services put the code where they found none.
const realName = (name, symbol) => (isText(name) && name !== symbol ? name : undefined);

// A ratio as a percent to one decimal, without sign: binary noise dropped
// first, then half away from zero (0.1235 reads 12.4).
const percentText = (ratio) =>
  (Math.round(Number((Math.abs(ratio) * 1000).toPrecision(12))) / 10).toFixed(1);

function holdingNote({ qty, floatingPct }) {
  const held = `持有 ${qty} 股`;
  if (!finite(floatingPct)) return held;
  return `${held}，${floatingPct < 0 ? "浮亏" : "浮盈"} ${percentText(floatingPct)}%`;
}

const sectorsDown = () => ({ state: "unavailable", date: null, groups: new Map() });

function worstState(a, b) {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

// The ids the daily review gives the themes it adds (daily-review-service.mjs).
// Themes the agent made: the old daily review's (auto-日期-序号) and a line's (line-线的编号).
const AUTO_THEME_RE = /^(?:auto-\d{8}-|line-)/;

// The catalysts written after a theme's ignition day, each with its day.
const catalystsOf = (theme) => Array.isArray(theme.catalysts)
  ? theme.catalysts.filter((item) => isText(item?.date) && isText(item.text)).map(({ date, text }) => ({ date, text })) : [];

export function createMarketBoardService({
  themes, coreSectors, market, holdings, watchlist, mode,
  sectorTimeoutMs = SECTOR_TIMEOUT_MS, quoteGroupSize = QUOTE_GROUP_SIZE,
  // Today's limit-up pool (strongest-service.mjs) and the closed days' pools
  // (role-days.mjs), for the tracks; without them the tracks stand on the
  // quotes and the daily closes alone.
  strongest = null, dayBook = null,
  // The stage the mode tab closed a day with (`stageOf(date)`: a stage's name
  // or null), for reading a broken run: a pullback or a retreat.
  stageOf = null,
  now = () => new Date(), getSession = getMarketSession, poolTimeoutMs = POOL_TIMEOUT_MS,
  // The line a theme is linked to (`lineOf(themeId)`: { id, name, tagKeys, tags, owner } or null),
  // and the kept flash headlines (`headlines({ dates, words, max })`, synchronous).
  lineOf = null, headlines = null, tableDays = TABLE_DAYS,
  // The "who leads" answer of a theme's line (`answerOf(themeId, today, pass)`:
  // { latest: the line's newest answer record or null, failed: the reason
  // its last round failed or null, taught: the owner's examples, where each
  // stands, how far its re-judge got and the rule drafted from it, passed
  // through as they come }, or null), for the board only. `pass` is an object of the
  // snapshot's own, for what it works out once for all the themes.
  answerOf = null,
}) {
  // Never rejects. A failed or unreadable snapshot, or one that answers
  // "unavailable" (the sector service does not throw on an outage: it marks
  // every observation missing), is "unavailable" with no date and no groups.
  async function readSnapshot() {
    try {
      const snapshot = await coreSectors.snapshot({});
      if (!knownState(snapshot?.cache?.state) || !Array.isArray(snapshot.groups))
        throw new Error("Unreadable sector snapshot");
      if (snapshot.cache.state === "unavailable") throw new Error("Sector data unavailable");
      return {
        state: snapshot.cache.state,
        date: snapshot.date ?? null,
        groups: new Map(snapshot.groups.map((group) => [group?.id, group])),
      };
    } catch {
      return sectorsDown();
    }
  }
  // A snapshot that takes longer than sectorTimeoutMs counts as unavailable;
  // the sector service carries on and may have it ready for the next board.
  async function readSectors() {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(sectorsDown()), sectorTimeoutMs); });
    try {
      return await Promise.race([readSnapshot(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Never rejects: holdings that cannot be read are no holdings, with a note.
  async function readHoldings() {
    let view;
    try {
      view = await holdings.view();
    } catch {
      return { positions: [], note: HOLDINGS_UNREADABLE };
    }
    if (view?.ledgerError)
      return { positions: [], note: isText(view.ledgerError.message) ? view.ledgerError.message : HOLDINGS_UNREADABLE };
    if (!Array.isArray(view?.positions)) return { positions: [], note: HOLDINGS_UNREADABLE };
    return { positions: view.positions, note: null };
  }

  // Never rejects: signals that cannot be read are no signals, with a note.
  // Without a mode service there are none to read.
  async function readSignals() {
    const none = { symbols: [], rows: () => [] };
    if (!mode) return { ...none, note: null };
    try {
      const { symbols, rows } = await mode.boardSignals();
      if (!Array.isArray(symbols) || typeof rows !== "function") throw new Error("Unreadable signals");
      return { symbols, rows, note: null };
    } catch {
      return { ...none, note: SIGNALS_UNREADABLE };
    }
  }
  // Never rejects: an alert that cannot be worked out is no alert.
  async function readDriftAlert(changePercent) {
    if (!mode) return null;
    try {
      return (await mode.driftAlert(changePercent)) ?? null;
    } catch {
      return null;
    }
  }

  // Codes only, at most quoteGroupSize per request. A group that fails, cannot be read or
  // answers "unavailable" leaves its own codes without a quote; the other
  // groups keep theirs. The state is the worst group's (a failed one counts
  // as "unavailable"); the session is the first readable response's.
  async function readQuotes(symbols) {
    const groups = [];
    for (let i = 0; i < symbols.length; i += quoteGroupSize) groups.push(symbols.slice(i, i + quoteGroupSize));
    const settled = await Promise.allSettled(groups.map(async (group) => market.quotes(group)));
    const responses = settled.map(({ status, value }) =>
      status === "fulfilled" && knownState(value?.cache?.state) && Array.isArray(value.quotes) ? value : null,
    );
    const session = responses.find(Boolean)?.session ?? null;
    let state = "fresh";
    const bySymbol = new Map();
    for (const response of responses) {
      const groupState = response ? response.cache.state : "unavailable";
      state = worstState(state, groupState);
      if (groupState === "unavailable") continue;
      for (const quote of response.quotes) if (typeof quote?.symbol === "string") bySymbol.set(quote.symbol, quote);
    }
    return { state, session, bySymbol };
  }

  // The window of the tracks and whether today is still trading: the quote
  // day and the ten trading days before it; null without a calendar.
  function trackWindow() {
    let session;
    try { session = getSession(now()); } catch { return null; }
    const today = session?.expectedQuoteDate;
    if (typeof today !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return null;
    const tableDates = [...previousTradingDates(today, tableDays - 1).reverse(), today];
    const dates = tableDates.slice(-TRACK_DAYS);
    const onToday = today === session.date;
    const live = onToday && session.status !== "postmarket";
    const done = !onToday || (session.status === "postmarket" && BEIJING_CLOCK.format(now()) >= DAY_DONE_AT);
    return { dates, tableDates, today, live, done };
  }
  // Today's limit-up pool by code, or null when there is none for today
  // (none asked, failed, late, or of another day). Never rejects.
  async function readTodayPool(window) {
    if (!strongest || !window) return null;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), poolTimeoutMs); });
    try {
      const pool = await Promise.race([strongest.snapshot(window.live ? { maxAgeMs: POOL_AGE_MS } : {}).catch(() => null), late]);
      if (!pool || pool.date !== window.today || !["ok", "empty", "stale"].includes(pool.state) || !Array.isArray(pool.groups)) return null;
      return new Map(pool.groups.flatMap((group) => group.members ?? []).map((member) => [member.symbol, member]));
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  // The closed days kept, after asking for the missing ones in the background.
  function readDays(window) {
    if (!dayBook || !window) return new Map();
    try {
      dayBook.fill(window.done ? window.tableDates : window.tableDates.slice(0, -1));
      return dayBook.days();
    } catch {
      return new Map();
    }
  }

  // The stage the mode tab closed each of `dates` with; a day with none is left out.
  function stagesOf(dates) {
    const stages = new Map();
    if (!stageOf) return stages;
    for (const date of dates) {
      try {
        const stage = stageOf(date);
        if (isText(stage)) stages.set(date, stage);
      } catch { /* a day with no stage */ }
    }
    return stages;
  }

  // Who the rules take as the theme's lead: the owner's 总龙; else the 总龙
  // of the line's last answer (`modelDragon`, a member of the theme); else,
  // of the theme's limit-ups on the window's last day (today during the
  // session, or the last close), the highest board, a tie to the larger
  // gain since the ignition day. `followed` are the members the board does
  // not list (a theme without identities lists its leaders alone): they are
  // read for this only, so a follower on the day's highest board is found
  // during the session too, when no record of the day is kept yet. On a full
  // tie the earlier in the order stays: the listed, the followed, then the
  // theme's limit-ups off its list.
  function leadOf({ tracked, followed = [], modelDragon = null, counts, records, today }) {
    const dragon = tracked.find((member) => member.short === "总龙");
    if (dragon) return { lead: { symbol: dragon.symbol, name: dragon.name }, leadBy: "owner" };
    if (modelDragon) return { lead: { symbol: modelDragon.symbol, name: modelDragon.name }, leadBy: "model" };
    const members = [...tracked, ...followed];
    const sealed = members.map((member) => ({ symbol: member.symbol, name: member.name, day: member.days.at(-1) }))
      .filter(({ day }) => day?.date === today && day.sealed)
      .map(({ symbol, name, day }) => ({ symbol, name, streak: day.streak, gain: finite(day.gain) ? day.gain : null }));
    const listedSymbols = new Set(members.map((member) => member.symbol));
    const record = records.get(today);
    for (const symbol of counts.at(-1)?.symbols ?? []) {
      if (listedSymbols.has(symbol)) continue;
      const entry = record.up[symbol];
      sealed.push({ symbol, name: realName(entry?.n, symbol) ?? symbol, streak: Number.isSafeInteger(entry?.s) && entry.s > 0 ? entry.s : 1, gain: null });
    }
    const best = sealed.reduce((top, row) => (!top || row.streak > top.streak ||
      (row.streak === top.streak && row.gain !== null && (top.gain === null || row.gain > top.gain)) ? row : top), null);
    return best ? { lead: { symbol: best.symbol, name: best.name }, leadBy: "rule" } : { lead: null, leadBy: null };
  }

  // A theme's line, the lead the rules take (leadOf's), its day-by-day table,
  // its candidate ignition days and the alerts of the session. In memory only.
  // `counts` are the theme's own limit-ups over the table's days and `from`
  // the table's first day. Without `withHeadlines` the candidates are the
  // rule's alone, with no headlines asked for.
  function linePartsOf({ line, tracked, lead, leadBy, tagKeys, reasonWords, lineTags, ignition, events, daysFor, todayQuote, window, todayPool, records, counts, from, withHeadlines, conclusion = null, allColumns = false }) {
    const { tableDates } = window;
    // The table: from the ignition day; without one, from the round's first day; else the window's first day.
    // With `allColumns` (a line without a theme: its members are already the eight to show) every member is a column.
    const picked = allColumns ? tracked.slice(0, MAX_COLUMNS) : columnsOf(tracked, events, lead?.symbol ?? null);
    const columns = picked.map((member) => ({ symbol: member.symbol, name: member.name, short: member.short, days: daysFor(member.symbol, tableDates) }));
    const table = { ...tableOf({ columns, records, from, dates: tableDates }), columns: picked.map(({ symbol, name, short }) => ({ symbol, name, short })) };
    // Candidate ignition days, each with the headlines of that day and the three before it.
    let candidates = [];
    let candidatesNote = null;
    if (!ignition) {
      candidates = !withHeadlines ? ignitionCandidates(counts) : ignitionCandidates(counts).map((candidate) => {
        const names = (counts.find((day) => day.date === candidate.date)?.symbols ?? [])
          .map((symbol) => records.get(candidate.date)?.up?.[symbol]?.n).filter(isText);
        const words = [...new Set([...(isText(line?.name) ? [line.name] : []), ...lineTags, ...reasonWords, ...names])];
        let found = [];
        try {
          const answer = headlines ? headlines({ dates: calendarDaysBefore(candidate.date, HEADLINE_DAYS_BEFORE), words, max: HEADLINES_MAX, newest: true }) : [];
          found = (Array.isArray(answer) ? answer : []).slice(0, HEADLINES_MAX)
            .filter((item) => isText(item?.title)).map(({ time, title, url }) => ({ time: isText(time) ? time : "", title, url: isText(url) ? url : "" }));
        } catch { /* no headlines */ }
        return { ...candidate, headlines: found };
      });
      if (!candidates.length) {
        // The days the book can have by now: today only once it is over.
        const due = window.done ? counts : counts.slice(0, -1);
        let reach = null;
        for (let i = due.length - 1; i >= 0 && due[i].read; i -= 1) reach = due[i].date;
        candidatesNote = tagKeys.size === 0 && reasonWords.length === 0 ? NOTE_NO_WORDS
          : due.some((day) => !day.read) ? NOTE_FILLING(reach) : NOTE_NO_DAY;
      }
    }
    // Alerts only when today's facts are today's: today's pool, or a member's quote of today.
    const fresh = Boolean(todayPool) || tracked.some((member) => todayQuote(member.symbol));
    const alerts = alertsOf({ members: tracked, live: window.live, fresh });
    // The facts of the session against the line's last conclusion.
    const conclusionAlerts = conclusion ? conclusionAlertsOf({ answer: conclusion, members: tracked, live: window.live, fresh }) : [];
    return { line: line ? { id: line.id, name: isText(line.name) ? line.name : "" } : null, lead, leadBy, table, candidates, candidatesNote, alerts, conclusionAlerts, counts, from };
  }

  // One theme's facts, shared by the board and the closed day's facts: its
  // members with their days, its line, its limit-ups off the list, the
  // events, and the parts of its line (linePartsOf; null without a window).
  // On the board a theme without identities lists its leaders only (and the
  // follower the rules take as the lead, after them) and has no events, and
  // the days and events are the tracks' eleven. With `whole`
  // (the closed day's facts) every member is listed, the days are the
  // table's, and the events are counted over the table's days from its first
  // day on. With `stripRoles` every member is read as having no identity, so
  // no event and no lead leans on the owner's. With `whole`, the dragon the
  // events count by is taken day by day (dragonOfDays), on the board too:
  // `proposedDragon` is the model's last 总龙 for the theme (a symbol or
  // null), taken for the events, the lead and the columns when it is one of
  // the theme's members. `conclusion`: the line's last answer as the board
  // shows it, for the alerts against it (the board only). For a line without
  // a theme (lineFactsOf) `theme` is made of the line's limit-ups and `ofLine`
  // is the line itself: no limit-up is off its list, and every member is a column.
  function themeFactsOf(theme, { window, records, stages, group, nameOf, todayQuote, todayPool, whole = false, stripRoles = false, proposedDragon = null, conclusion = null, ofLine = null }) {
    const leaders = new Set(theme.cores.map((core) => core.symbol));
    const members = new Set([...theme.cores, ...theme.followers].map((member) => member.symbol));
    // Every member in the list's order when the theme has identities; its
    // leaders only when it has none (the rule's lead joins them below). Each
    // with its track, today's facts and, with identities, its events.
    // An adopted identity counts unless it is its slot's default: a leader's
    // 龙头 (领涨 in the agent's theme), a follower's 同题材观察.
    const leaderDefault = AUTO_THEME_RE.test(theme.id) ? "领涨" : "龙头";
    const identities = hasIdentities([
      ...theme.cores.map((member) => ({ ...member, slotDefault: leaderDefault })),
      ...theme.followers.map((member) => ({ ...member, slotDefault: "同题材观察" })),
    ]);
    // The theme's ignition day and what drove it, as whoever reviewed it wrote: every gain is counted from it.
    const ignition = isText(theme.ignition?.date) && isText(theme.ignition.driver) ? { date: theme.ignition.date, driver: theme.ignition.driver } : null;
    const since = ignition?.date ?? null;
    const once = new Set();
    const everyone = [...theme.cores, ...theme.followers].filter(({ symbol }) => !once.has(symbol) && once.add(symbol));
    const listsAll = whole || identities;
    const barsOf = new Map([...(group?.cores ?? []), ...(group?.followers ?? [])].map((item) => [item.symbol, Array.isArray(item.bars) ? item.bars : []]));
    // A quote stands for its whole day in daysOf. On the board it is today's
    // and wins over a bar of today; a closed day's (`whole`) only fills in for
    // the bars, so a stock whose bars have the day priced is given none.
    const daysFor = (symbol, dates) => {
      const bars = barsOf.get(symbol) ?? [];
      const barred = whole && bars.some((bar) => bar?.date === dates.at(-1) && finite(bar.close) && bar.close > 0);
      return daysOf(symbol, {
        dates, bars, records, quote: barred ? null : todayQuote(symbol), since,
        poolEntry: todayPool ? todayPool.get(symbol) : null,
      });
    };
    const track = ({ symbol, name, role }) => {
      // Without identities a leader is 龙头, whatever note its role carries;
      // in a theme the daily review added it is 领涨: 龙头 is the owner's to give.
      // A follower nobody gave an identity (同题材观察, the default) has no label.
      const label = shortRole(role);
      const short = stripRoles ? ""
        : !identities ? (leaders.has(symbol) ? (AUTO_THEME_RE.test(theme.id) ? "领涨" : "龙头") : "")
          : label === "同题材观察" ? "" : label || (leaders.has(symbol) ? "龙头" : "");
      const days = window ? daysFor(symbol, whole ? window.tableDates : window.dates) : [];
      return { symbol, name: nameOf(symbol, name), role: typeof role === "string" ? role : "", short, core: leaders.has(symbol), days };
    };
    const tracked = (listsAll ? everyone : everyone.filter(({ symbol }) => leaders.has(symbol))).map(track);
    // The members a theme without identities does not list: read for the rule's lead alone.
    const followed = listsAll || !window ? [] : everyone.filter(({ symbol }) => !leaders.has(symbol)).map(track);
    // The line the theme is linked to, with its tags; none when it cannot be read.
    let line = ofLine;
    if (!line) try {
      const found = lineOf && window ? lineOf(theme.id) : null;
      if (found && isText(found.id)) line = found;
    } catch { /* no line */ }
    const reasonWords = Array.isArray(theme.reasonWords) ? theme.reasonWords.filter(isText) : [];
    const lineTags = Array.isArray(line?.tags) ? line.tags.filter(isText) : [];
    const tagKeys = line?.tagKeys instanceof Set ? line.tagKeys : new Set();
    // The theme's limit-ups off its list, by the words its reasons name it
    // with (its own words and its line's tags): the days that have them are
    // compared among all of them.
    const words = [...new Set([...reasonWords, ...lineTags])];
    const facts = { leaders, members, identities, ignition, line, lineTags, words, barsOf };
    if (!window) return { ...facts, tracked, outside: new Map(), events: new Map(), parts: null };
    const lineWords = Array.isArray(line?.lineWords) ? line.lineWords.filter(isText) : [];
    const counts = countsOf({ dates: window.tableDates, records, belongs: belongsTo({ tagKeys, words: reasonWords, lineWords }) });
    const from = ignition?.date ?? roundStart(counts) ?? (whole ? window.tableDates[0] : window.dates[0]);
    // The days the events are counted over: the tracks', or the table's from its first day.
    const eventDays = whole ? window.tableDates.filter((date) => date >= from) : window.dates;
    const compared = whole || identities;
    const outside = compared && !ofLine ? outsideOf({ listed: members, words, dates: eventDays, records }) : new Map();
    const scoped = whole ? tracked.map((member) => ({ ...member, days: member.days.filter((day) => day.date >= from) })) : tracked;
    const events = !compared ? new Map()
      : eventsOf(scoped, { records, live: window.live, stages, outside, dragonOf: dragonOfDays(scoped, proposedDragon) });
    // The model's 总龙, when it is one of the theme's members (listed on the board or not).
    const listedAs = isText(proposedDragon) ? [...theme.cores, ...theme.followers].find((member) => member.symbol === proposedDragon) : null;
    const modelDragon = listedAs ? { symbol: listedAs.symbol, name: tracked.find((member) => member.symbol === listedAs.symbol)?.name ?? nameOf(listedAs.symbol, listedAs.name) } : null;
    const { lead, leadBy } = leadOf({ tracked, followed, modelDragon, counts, records, today: window.today });
    // A follower the rules take as the lead gets a row after the leaders: who leads today is never off the board.
    const led = leadBy === "rule" ? followed.find((member) => member.symbol === lead.symbol) : null;
    const listed = led ? [...tracked, led] : tracked;
    const parts = linePartsOf({ line, tracked: listed, lead, leadBy, tagKeys, reasonWords, lineTags, ignition, events, daysFor, todayQuote, window, todayPool,
      records, counts, from, withHeadlines: !whole, conclusion, allColumns: Boolean(ofLine) });
    return { ...facts, tracked: listed, outside, events, parts };
  }

  // The dragon of the closed day's events, day by day, in the spec's order:
  // the owner's 总龙 (none under stripRoles); else the model's last 总龙 when
  // it is on the list; else, of the list's members sealed that day, the
  // highest board, a tie to the larger gain since the ignition day (still
  // tied, or nobody sealed: none).
  function dragonOfDays(members, proposed) {
    const fixed = members.find((member) => member.short === "总龙")
      ?? (isText(proposed) ? members.find((member) => member.symbol === proposed) : null);
    if (fixed) return () => fixed.symbol;
    return (date) => {
      let best = null;
      let tied = false;
      for (const member of members) {
        const day = member.days.find((d) => d.date === date);
        if (!day?.sealed) continue;
        const gain = finite(day.gain) ? day.gain : null;
        if (!best || day.streak > best.streak || (day.streak === best.streak && gain !== null && (best.gain === null || gain > best.gain))) {
          best = { symbol: member.symbol, streak: day.streak, gain };
          tied = false;
        } else if (day.streak === best.streak && gain === best.gain) tied = true;
      }
      return best && !tied ? best.symbol : null;
    };
  }

  // The closed day's facts of each theme, for the model's evidence. `date` is
  // a trading day that is over; the table is it and the trading days before
  // it. Nothing of the session is read (no quote asked for, no today's pool)
  // and nothing of the owner's (no holdings, no watchlist): the days stand on
  // the day book and the daily bars. `closes`: the closes of `date` the caller
  // has read, Map<symbol, { last, previousClose, volumeShares }> or null; one
  // tells that day for a stock whose bars have not reached it, and is left
  // aside for a stock whose bars have. `stripRoles` reads every member as
  // having no identity: no event leans on the owner's 总龙, and the lead is
  // the rules'.
  // `proposedDragonOf(themeId) -> symbol | null`: the model's last 总龙 for
  // the theme, the events' dragon when the owner named none (dragonOfDays).
  async function factsOf({ date, stripRoles = false, proposedDragonOf = null, closes = null } = {}) {
    const { window, records, stages } = closedDay(date, "factsOf");
    const themeList = await themes.list();
    const sectors = await readSectors();
    return themeList.map((theme) => {
      let proposedDragon = null;
      try {
        if (typeof proposedDragonOf === "function") proposedDragon = proposedDragonOf(theme.id) ?? null;
      } catch { /* no proposed dragon */ }
      const facts = themeFactsOf(theme, {
        window, records, stages, group: sectors.groups.get(theme.id), nameOf: closedNameOf, todayQuote: closedQuotes(closes), todayPool: null, whole: true, stripRoles, proposedDragon,
      });
      return closedFacts({ themeId: theme.id, themeName: theme.name, owner: facts.line?.owner, catalysts: catalystsOf(theme), facts, window, records, stages });
    });
  }

  // The closed day's facts of a line no theme is linked to, in the same shape
  // as factsOf's (themeId, owner and ignition null, no catalysts). `line`:
  // { id, name, tagKeys: Set|iterable, tags }. Its members are its limit-ups
  // of this round over the table's days (by its tags and its name, as
  // liveLinesOf counts them), the highest board first, then the earliest
  // first seal, eight at most; their days stand on the day book alone (no
  // daily bars: no gain, and no change or volume but on `date` itself, for a
  // stock with a close in `closes`, as in factsOf). `proposedDragon`: the
  // model's last 总龙 of the line, the events' dragon when it is a member.
  function lineFactsOf({ date, line, proposedDragon = null, closes = null } = {}) {
    if (!line || !isText(line.id)) throw new Error("lineFactsOf: no line");
    const { window, records, stages } = closedDay(date, "lineFactsOf");
    const name = isText(line.name) ? line.name : "";
    const tagKeys = new Set(line.tagKeys ?? []);
    const tags = Array.isArray(line.tags) ? line.tags.filter(isText) : [];
    const lineWords = Array.isArray(line.lineWords) ? line.lineWords.filter(isText) : [];
    const counts = countsOf({ dates: window.tableDates, records, belongs: belongsTo({ tagKeys, words: [name].filter(isText), lineWords }) });
    const from = roundStart(counts);
    // Each limit-up of the round: its highest board, its first seal (day, then time) and its last name.
    const seen = new Map();
    for (const day of counts) {
      if (from === null || day.date < from) continue;
      for (const symbol of day.symbols) {
        const entry = records.get(day.date)?.up?.[symbol] ?? {};
        const board = Number.isSafeInteger(entry.s) && entry.s > 0 ? entry.s : 1;
        const first = Number.isSafeInteger(entry.f) ? entry.f : Number.MAX_SAFE_INTEGER;
        const known = seen.get(symbol);
        if (!known) seen.set(symbol, { symbol, board, firstDate: day.date, firstTime: first, name: entry.n });
        else {
          known.board = Math.max(known.board, board);
          if (realName(entry.n, symbol)) known.name = entry.n;
        }
      }
    }
    const cores = [...seen.values()]
      .sort((a, b) => b.board - a.board || (a.firstDate < b.firstDate ? -1 : a.firstDate > b.firstDate ? 1 : a.firstTime - b.firstTime))
      .slice(0, MAX_COLUMNS)
      .map(({ symbol, name: stockName }) => ({ symbol, name: closedNameOf(symbol, stockName), role: "" }));
    const asTheme = { id: null, name, cores, followers: [], reasonWords: [name].filter(isText), ignition: null };
    const facts = themeFactsOf(asTheme, {
      window, records, stages, group: null, nameOf: closedNameOf, todayQuote: closedQuotes(closes), todayPool: null, whole: true, stripRoles: true,
      proposedDragon, ofLine: { id: line.id, name, tagKeys, tags, lineWords },
    });
    return closedFacts({ themeId: null, themeName: name, owner: null, catalysts: [], facts, window, records, stages });
  }

  // The window, day records and stages of a closed trading day `date`: the
  // table is it and the trading days before it. Nothing of the session is
  // read (no quote asked for, no today's pool) and nothing of the owner's.
  function closedDay(date, who) {
    if (isKnownTradingDate(date) !== true) throw new Error(`${who}: ${date} is not a known trading day`);
    const tableDates = [...previousTradingDates(date, tableDays - 1).reverse(), date];
    const window = { dates: tableDates.slice(-TRACK_DAYS), tableDates, today: date, live: false, done: true };
    return { window, records: readDays(window), stages: stagesOf(tableDates) };
  }
  // The closes handed in, as a closed day's quotes: raw prices, so a limit is met to the cent (daysOf).
  const closedQuotes = (closes) => (symbol) => {
    const close = closes?.get(symbol);
    return close ? { ...close, exact: true } : null;
  };
  const closedNameOf = (symbol, ...candidates) => candidates.find((name) => realName(name, symbol)) ?? symbol;

  // Why each member was at its limit-up, as Tonghuashun wrote it that day, from
  // the table's first day on: what ties the stock to the theme (its business, or
  // only a stake). The same words on its next limit-up are given once.
  function reasonsOf(members, records, from) {
    const out = new Map();
    for (const { symbol, days } of members) {
      const said = [];
      for (const { date } of days) {
        const text = records.get(date)?.up?.[symbol]?.r;
        if (date >= from && isText(text) && said.at(-1)?.text !== text) said.push({ date, text });
      }
      if (said.length) out.set(symbol, said);
    }
    return out;
  }

  // Each member's float cap (亿, one decimal) as the pool said it on its last
  // limit-up of `dates` that has one. The book may hold later days: only `dates` are read.
  function capsOf(members, records, dates) {
    const out = new Map();
    for (const { symbol } of members) {
      const capOn = (date) => records.get(date)?.up?.[symbol]?.c;
      const date = dates.findLast((day) => finite(capOn(day)) && capOn(day) > 0);
      if (date) out.set(symbol, { date, yi: Math.round(capOn(date) / 1e7) / 10 });
    }
    return out;
  }

  // Each column's rise from the close before every candidate day to the
  // close of the day asked about (its bar, or the close handed in), in %.
  // One that cannot be told is left out.
  function gainsSinceOf({ columns, members, candidates, barsOf }) {
    const out = new Map();
    for (const { symbol } of columns) {
      const close = members.find((member) => member.symbol === symbol)?.days.at(-1)?.close ?? null;
      const gains = new Map();
      for (const { date } of candidates) {
        const gain = gainSince({ bars: barsOf.get(symbol) ?? [], since: date, close });
        if (gain !== null) gains.set(date, gain);
      }
      if (gains.size) out.set(symbol, gains);
    }
    return out;
  }

  // For each day a member closed 一字: how many others of the theme closed at
  // the same board count, and how many of those by turnover (换手板). The
  // others are the members and the theme's limit-ups off its list (`outside`,
  // as the events count them); for a line without a theme, whose members are
  // eight at most, all of the line's limit-ups of the day (`counts`), their
  // runs counted as the members' are. A day not read among them all says
  // nothing. Nor does one whose run reaches back to a day without a record
  // (any day of the run, or the one before it): the runs start again there, so
  // the heights cannot be compared. The first of `dates` has no day before it.
  function peersOf({ members, outside, counts, records, dates, themeless }) {
    const daysBySymbol = new Map(members.map(({ symbol, days }) => [symbol, days]));
    const daysFor = (symbol) => {
      if (!daysBySymbol.has(symbol)) daysBySymbol.set(symbol, daysOf(symbol, { dates, records }));
      return daysBySymbol.get(symbol);
    };
    const on = (days, date) => days.find((day) => day.date === date);
    const runRead = (date, streak) => {
      const at = dates.indexOf(date);
      return dates.slice(Math.max(0, at - streak), at).every((day) => Boolean(records.get(day)));
    };
    const allOn = (date) => {
      if (themeless) {
        const count = counts.find((day) => day.date === date);
        return count?.read ? count.symbols.map((symbol) => ({ symbol, day: on(daysFor(symbol), date) })) : null;
      }
      return outside.has(date) ? [...members.map(({ symbol, days }) => ({ symbol, day: on(days, date) })),
        ...outside.get(date).map(({ member, day }) => ({ symbol: member.symbol, day }))] : null;
    };
    const out = new Map();
    for (const { symbol, days } of members) {
      const peers = new Map();
      for (const { date, one, streak } of days) {
        const same = one && runRead(date, streak) ? allOn(date)?.filter((other) => other.symbol !== symbol && other.day?.sealed && other.day.streak === streak) : null;
        if (same) peers.set(date, { same: same.length, turnover: same.filter(({ day }) => day.boardType === "换手板").length });
      }
      if (peers.size) out.set(symbol, peers);
    }
    return out;
  }

  // One ThemeFacts (the model's evidence) out of themeFactsOf's parts.
  // `anchor`: whether a member's role, as written, starts with a 中军.
  function closedFacts({ themeId, themeName, owner, catalysts, facts, window, records, stages }) {
    const { tracked, line, lineTags, ignition, outside, events, barsOf, parts } = facts;
    return {
      themeId,
      themeName,
      owner: owner === "owner" || owner === "agent" ? owner : null,
      line: line ? { id: line.id, name: isText(line.name) ? line.name : "", tags: lineTags } : null,
      ignition,
      catalysts,
      dates: window.tableDates,
      from: parts.from,
      members: tracked.map(({ symbol, name, short, days }) => ({ symbol, name, short, days })),
      columns: parts.table.columns.map(({ symbol, name }) => ({ symbol, name })),
      reasons: reasonsOf(tracked, records, parts.from),
      caps: capsOf(tracked, records, window.tableDates),
      gainsSince: gainsSinceOf({ columns: parts.table.columns, members: tracked, candidates: parts.candidates, barsOf }),
      peers: peersOf({ members: tracked, outside, counts: parts.counts, records, dates: window.tableDates, themeless: themeId === null }),
      anchor: tracked.some(({ role }) => role.trim().split(SEPARATOR)[0].includes("中军")),
      events,
      counts: parts.counts,
      candidates: parts.candidates,
      stages: new Map(stages),
      table: parts.table,
      lead: parts.lead,
      leadBy: parts.leadBy,
    };
  }

  // The line's last answer, today's failure and the owner's examples for a
  // theme, as the board shows them; null when there is none of them or they
  // cannot be read.
  function answerFor(themeId, window, pass) {
    if (typeof answerOf !== "function") return null;
    let got;
    try {
      got = answerOf(themeId, window?.today ?? null, pass);
    } catch {
      return null;
    }
    const record = got?.latest;
    const latest = record && isText(record.day) && record.answer && typeof record.answer === "object" ? {
      id: record.id ?? null, day: record.day, run: record.run ?? null, lineId: record.lineId ?? null, lineName: record.lineName ?? null,
      conclusion: record.answer.conclusion ?? null,
      stage: record.answer.stage ?? null,
      ignition: record.answer.ignition ?? null,
      catalysts: Array.isArray(record.answer.catalysts) ? record.answer.catalysts : [],
      // Each stock's proposed identity, the suffix the host added, the basis (with the paragraph) and what to watch.
      stocks: Array.isArray(record.answer.stocks) ? record.answer.stocks : [],
      unclear: Array.isArray(record.answer.unclear) ? record.answer.unclear : [],
    } : null;
    const failed = isText(got?.failed) ? got.failed : null;
    const taught = Array.isArray(got?.taught) ? got.taught : [];
    return latest || failed || taught.length ? { latest, failed, taught } : null;
  }
  // The 总龙 an answer names, or null.
  const dragonOfAnswer = (latest) => {
    const found = (latest?.stocks ?? []).find((stock) => stock?.identity === "总龙");
    return isText(found?.symbol) ? found.symbol : null;
  };

  async function snapshot() {
    // A damaged themes or watchlist file is reported, not read around.
    const themeList = await themes.list();
    const watched = (await watchlist.list()).symbols;
    const leaderSymbols = themeList.flatMap((theme) => theme.cores.map((core) => core.symbol));
    const followerSymbols = themeList.flatMap((theme) => theme.followers.map((follower) => follower.symbol));

    // Started together: the sector read, the holdings and the plan's signals.
    // The quotes of every code known now wait only for the signals, whose
    // codes are quoted with the rest. Held codes that nothing else lists can
    // only be quoted once the holdings are in.
    const window = trackWindow();
    const sectorsRead = readSectors();
    const holdingsRead = readHoldings();
    const poolRead = readTodayPool(window);
    const planned = await readSignals();
    const known = new Set([...INDICES, ...leaderSymbols, ...watched, ...followerSymbols, ...planned.symbols]);
    const knownQuotesRead = readQuotes([...known]);
    const owned = await holdingsRead;

    // The owner's codes: holdings in the holdings view's order, then the
    // watchlist in its order. Held and watched counts as held, once.
    const own = new Map();
    for (const position of owned.positions)
      if (!own.has(position.symbol)) own.set(position.symbol, { kind: "holding", position });
    for (const symbol of watched) if (!own.has(symbol)) own.set(symbol, { kind: "watch" });

    // Every code some theme lists, leader or follower, and the name a theme gives it.
    const inSomeTheme = new Set();
    const memberNames = new Map();
    for (const theme of themeList)
      for (const { symbol, name } of [...theme.cores, ...theme.followers]) {
        inSomeTheme.add(symbol);
        if (!memberNames.has(symbol) && realName(name, symbol)) memberNames.set(symbol, name);
      }

    const heldOnly = [...own.keys()].filter((symbol) => !known.has(symbol));
    const [sectors, knownQuotes, heldQuotes, todayPool] = await Promise.all([
      sectorsRead,
      knownQuotesRead,
      heldOnly.length ? readQuotes(heldOnly) : null,
      poolRead,
    ]);
    const records = readDays(window);
    const stages = window ? stagesOf(window.dates) : new Map();
    // One view of both: the worst state; the session of the first readable response.
    const quotes = !heldQuotes ? knownQuotes : {
      state: worstState(knownQuotes.state, heldQuotes.state),
      session: knownQuotes.session ?? heldQuotes.session,
      bySymbol: new Map([...knownQuotes.bySymbol, ...heldQuotes.bySymbol]),
    };

    const nameOf = (symbol, ...candidates) =>
      [...candidates, quotes.bySymbol.get(symbol)?.name].find((name) => realName(name, symbol)) ?? symbol;
    // The quote's numbers when they are numbers and the quality allows a
    // price, with the quality and its label (null without a quote).
    const quoteOf = (symbol) => {
      const quote = quotes.bySymbol.get(symbol);
      const priced = Boolean(quote) && !UNPRICED.has(quote.quality);
      return {
        last: priced && finite(quote.last) ? quote.last : null,
        changePercent: priced && finite(quote.changePercent) ? quote.changePercent : null,
        quality: quote?.quality ?? null,
        qualityLabel: quote?.qualityLabel ?? null,
      };
    };
    // The signals as rows, named like the board's other rows. Rows that cannot
    // be built are signals that cannot be read.
    let signals = [];
    let signalsNote = planned.note;
    try {
      signals = planned.rows((symbol) => quotes.bySymbol.get(symbol)).map((row) => ({
        ...row,
        name: realName(row.name, row.symbol) ?? nameOf(row.symbol, memberNames.get(row.symbol)),
      }));
    } catch {
      signalsNote = SIGNALS_UNREADABLE;
    }
    // Yesterday's change, still quoted before the first tick of the day, and
    // a late or broken quote are no number to raise an alert on.
    const drifting = quotes.bySymbol.get(DRIFT_INDEX);
    const driftAlert = await readDriftAlert(drifting && TIMELY.has(drifting.quality) && finite(drifting.changePercent) ? drifting.changePercent : null);
    // Only a quote of today's session tells today's cell.
    const todayQuote = (symbol) => { const quote = quotes.bySymbol.get(symbol); return quote && TIMELY.has(quote.quality) ? quote : null; };
    const ownRow = ([symbol, entry]) =>
      entry.kind === "holding"
        ? { symbol, name: nameOf(symbol, entry.position.name, memberNames.get(symbol)), kind: "holding", ...quoteOf(symbol), note: holdingNote(entry.position) }
        : { symbol, name: nameOf(symbol, memberNames.get(symbol)), kind: "watch", ...quoteOf(symbol), note: WATCH_NOTE };

    const answersPass = {};
    const boardThemes = themeList.map((theme) => {
      const group = sectors.groups.get(theme.id);
      const observed = new Map((group?.cores ?? []).map((item) => [item.symbol, item]));
      const bars = new Map((group?.followers ?? []).map((item) => [item.symbol, item]));
      const answer = answerFor(theme.id, window, answersPass);
      const { leaders, members, identities, ignition, tracked, words, outside, events, parts: lines } =
        themeFactsOf(theme, { window, records, stages, group, nameOf, todayQuote, todayPool,
          proposedDragon: dragonOfAnswer(answer?.latest), conclusion: answer?.latest ?? null });
      // An index with no bar for the sector's day says nothing: it is null.
      const index = group?.index && group.index.status !== "missing" ? group.index : null;
      // The followers as the theme lists them, a leader or a repeat left out
      // (as the sector service leaves them out). Each shows its quote's
      // change, so it moves with the session; one with no usable quote shows
      // the change of its daily bar for the sector's day, and one with
      // neither stays, with no number.
      const listed = new Set();
      const followers = theme.followers
        .filter(({ symbol }) => !leaders.has(symbol) && !listed.has(symbol) && listed.add(symbol))
        .map(({ symbol, name }) => {
          const item = bars.get(symbol);
          const quote = quoteOf(symbol);
          const quoted = quote.changePercent !== null;
          return {
            symbol,
            name: item ? item.name : nameOf(symbol, name),
            changePercent: quoted ? quote.changePercent
              : item && item.status !== "missing" && finite(item.changePercent) ? item.changePercent : null,
            status: quoted ? (quote.quality === "stale" ? "stale" : "ok") : item?.status ?? "missing",
          };
        });
      // The count is of every stock on the list, its leaders too (the owner,
      // 2026-12-21: 存储's three 中军 were left out of "5 涨 0 跌" while two
      // of them were down). A leader's change is read as a follower's: its
      // quote, else its daily bar for the sector's day. With no number to
      // count it says nothing: it is null, not zeros.
      const counted = new Set(followers.map(({ symbol }) => symbol));
      const leaderChanges = theme.cores
        .filter(({ symbol }) => !counted.has(symbol) && counted.add(symbol))
        .map(({ symbol }) => {
          const change = quoteOf(symbol).changePercent;
          if (change !== null) return change;
          const item = observed.get(symbol);
          return item && item.status !== "missing" && finite(item.changePercent) ? item.changePercent : null;
        });
      const listedChanges = [...leaderChanges, ...followers.map((follower) => follower.changePercent)];
      const shown = listedChanges.filter(finite);
      const breadth = shown.length ? {
        up: shown.filter((change) => change > 0).length,
        down: shown.filter((change) => change < 0).length,
        flat: shown.filter((change) => change === 0).length,
        total: listedChanges.length,
      } : null;
      // How strong the theme is now, by the yardstick of the page's 最强行业:
      // how many stocks on its list are in today's limit-up pool and the
      // highest streak among them (both null with no pool for today), then
      // the average change its leaders and followers show (null with none).
      const sealedToday = todayPool
        ? [...new Set([...theme.cores, ...theme.followers].map(({ symbol }) => symbol))].map((symbol) => todayPool.get(symbol)).filter(Boolean)
        : null;
      const changes = [...theme.cores.map(({ symbol }) => quoteOf(symbol).changePercent), ...followers.map((follower) => follower.changePercent)].filter(finite);
      const strength = {
        limitUps: sealedToday ? sealedToday.length : null,
        topStreak: sealedToday ? Math.max(0, ...sealedToday.map((entry) => (Number.isSafeInteger(entry.streak) ? entry.streak : 1))) : null,
        averageChange: changes.length ? changes.reduce((sum, change) => sum + change, 0) / changes.length : null,
      };
      // A stock with a row of its own is not listed again as the owner's.
      const rowed = new Set(tracked.map(({ symbol }) => symbol));
      const broke = identities && window
        ? tracked.find(({ short, days }) => roleTone(short) !== "plain" && days.at(-2)?.sealed && days.at(-1) && !days.at(-1).sealed) : null;
      return {
        id: theme.id,
        name: theme.name,
        index: index && { name: index.name, changePercent: index.changePercent, asOfDate: index.asOfDate },
        breadth,
        strength,
        identities,
        track: window && { dates: window.dates, live: window.live },
        ignition,
        catalysts: catalystsOf(theme),
        // What the events were compared among: the theme's words, and the
        // days compared within the list only (no reasons for the day).
        compare: identities && window ? { words, listOnly: window.dates.filter((date) => !outside.has(date)) } : null,
        members: tracked.map(({ symbol, name, role, short, days }) => ({
          symbol, name, role, short, tone: roleTone(short), leader: leaders.has(symbol),
          ...quoteOf(symbol),
          held: own.get(symbol)?.kind === "holding",
          cells: days.map(cellOf),
          evidence: evidenceOf(days, { live: window?.live === true }),
          // How far it has risen since the theme's ignition day, to today.
          gain: finite(days.at(-1)?.gain) ? { since: days.at(-1).since, percent: days.at(-1).gain } : null,
          events: events.get(symbol) ?? [],
        })),
        // A 龙 that sealed yesterday and has not today: is it still that?
        alert: broke ? { symbol: broke.symbol, name: broke.name, short: broke.short, date: window.today, live: window.live } : null,
        line: lines?.line ?? null,
        leadBy: lines?.leadBy ?? null,
        lead: lines?.lead ?? null,
        table: lines?.table ?? null,
        candidates: lines?.candidates ?? [],
        candidatesNote: lines?.candidatesNote ?? null,
        alerts: lines?.alerts ?? [],
        // The line's last "who leads" answer, the reason its round failed today, the session's facts against it, and what the owner taught.
        answer: answer ? { latest: answer.latest, failedToday: answer.failed, alerts: lines?.conclusionAlerts ?? [], taught: answer.taught } : null,
        leaders: theme.cores.map(({ symbol, name }) => {
          const item = observed.get(symbol);
          return {
            symbol,
            name: nameOf(symbol, name),
            ...quoteOf(symbol),
            // Bars that stop before the sector's day would word an older day.
            streakText: item && item.status !== "missing" ? streakText(item.bars, { symbol }) : "",
            relativePercent: finite(item?.relativePercent) ? item.relativePercent : null,
            held: own.get(symbol)?.kind === "holding",
          };
        }),
        // A signal is listed under every theme that names its stock, leader or
        // not; the owner's own stocks as before, a stock with a row left to it
        // (its row says 持仓).
        yours: [
          ...signals.filter((row) => members.has(row.symbol)),
          ...[...own].filter(([symbol]) => members.has(symbol) && !rowed.has(symbol)).map(ownRow),
        ],
        followers,
      };
    });

    return {
      servedAt: new Date().toISOString(),
      session: quotes.session,
      // The quotes' session knows no quote day: the trading calendar has run out.
      calendarMissing: quotes.session?.expectedQuoteDate === null,
      quoteState: quotes.state,
      sectorState: sectors.state,
      sectorDate: sectors.date,
      holdingsNote: owned.note,
      signalsNote,
      driftAlert,
      // Fixed names, right even when quotes are down.
      indices: INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol] ?? nameOf(symbol), ...quoteOf(symbol) })),
      themes: boardThemes,
      others: [
        ...signals.filter((row) => !inSomeTheme.has(row.symbol)),
        ...[...own].filter(([symbol]) => !inSomeTheme.has(symbol)).map(ownRow),
      ],
    };
  }

  return { snapshot, factsOf, lineFactsOf };
}

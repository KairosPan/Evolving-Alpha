// The frozen, numbered evidence one line's answer to "who leads" is written
// from: the closed day's facts of its themes (market-board-service factsOf),
// the kept flash headlines, the who-leads judgment, the owner's rules and the
// examples they judged on this line.
// Pure, apart from readWhoLeads (one file) and the archive asked through
// answerNewsOf.
//
// The model sees short ids only (s1 a stock, e1 an event, n1 a headline, d1 a
// candidate ignition day, r1 a rule, x1 an example). What they stand for is
// kept on `hidden`, which is
// not enumerable, so it never reaches JSON.stringify:
//   hidden.stocks     Map s → symbol
//   hidden.events     Map e → the event's lasting id ("date|symbol|kind")
//   hidden.eventOf    Map e → { symbol, name, kind, id, date, fact, para }
//   hidden.news       Map n → the flash as the archive gave it (with its url)
//   hidden.candidates Map d → date
//   hidden.rules      Map r → the rule's own id
//   hidden.examples   Map x → the example's own id
// Never in the evidence: an identity the owner gave no reason for (a member's
// role or short), a note, a paragraph number, a link, holdings.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_EXAMPLES } from "./line-teachings.mjs";
import { REPO_ROOT } from "./memory-book.mjs";

export const MAX_NEWS_PER_DAY = 40;
export const MAX_AFTER_NEWS = 40;
export const MAX_EVENTS = 200;
export const MAX_LINES = 8;
// A stock's own limit-up reasons, the newest kept.
export const MAX_REASONS = 6;
// How many examples one answer drafts a rule from.
export const MAX_LESSONS = 3;
// A candidate day's headlines: that day and this many calendar days before it.
export const NEWS_DAYS_BEFORE = 3;

const DAY_MS = 86_400_000;
// The owner's labels that are outside this judgment: no identity is asked for them.
const NOT_ANSWERED = /中军|容量/;
// The events dropped first when there are too many: the least telling ones.
const PLAIN_KINDS = new Set(["firstBoard", "sealedInDrop"]);
// The events that are news on their day wherever they fall in the list.
const NEWS_KINDS = new Set(["highest", "gainTop"]);

const isText = (value) => typeof value === "string" && value.trim() !== "";
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const list = (value) => (Array.isArray(value) ? value : []);
const shift = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const round1 = (value) => (finite(value) ? Math.round(value * 10) / 10 : null);

/** The who-leads judgment file as written (sources and all); throws when it cannot be read. */
export function readWhoLeads(root = REPO_ROOT) {
  return JSON.parse(readFileSync(join(root, "references", "lunhui", "judgments", "who-leads.json"), "utf8"));
}

/** The judgment's settled sentences only: groups' items {id, tag?, text} and gaps {id, title}. No sources. */
export function judgmentForAnswer(file) {
  const groups = list(file?.groups).map((group) => ({
    title: isText(group?.title) ? group.title : "",
    items: list(group?.items).filter((item) => isText(item?.id) && isText(item?.text))
      .map((item) => ({ id: item.id, ...(isText(item.tag) ? { tag: item.tag } : {}), text: item.text })),
  }));
  const gaps = list(file?.gaps).filter((gap) => isText(gap?.id) && isText(gap?.title)).map((gap) => ({ id: gap.id, title: gap.title }));
  return { groups, gaps };
}

/**
 * Of the owner's rules (memory-service rules()), those of the who-leads
 * judgment, and those the owner typed on the 记忆 tab, which names no judgment
 * there: [{ id, text }]. One a session recorded without a judgment stays out.
 */
export function answerRulesOf(rules) {
  const isForAnswer = (rule) => rule?.judgment === "who-leads" || (rule?.judgment === undefined && rule?.by === "owner");
  return list(rules).filter((rule) => isForAnswer(rule) && typeof rule.text === "string").map(({ id, text }) => ({ id, text }));
}

// The members of a line's themes, deduped, the first theme's list first; each
// with the theme it was taken from (its events and short are that theme's).
function membersOf(themes) {
  const out = new Map();
  for (const facts of themes) for (const member of list(facts?.members)) {
    if (!isText(member?.symbol) || out.has(member.symbol)) continue;
    out.set(member.symbol, { member, facts });
  }
  return out;
}

// The day a stock's facts hold for `date`, or null.
const dayOf = (member, date) => list(member?.days).find((day) => day?.date === date) ?? null;

/**
 * The headlines the evidence is built from, asked of the archive's
 * `find({ dates, words, max, newest })`. For each candidate ignition day: that
 * day and the NEWS_DAYS_BEFORE calendar days before it, at most
 * MAX_NEWS_PER_DAY, the newest kept. After the ignition (the kept day, or the
 * earliest candidate day; without either the table's first day) up to `date`:
 * at most MAX_AFTER_NEWS, the newest kept. A headline counts when its title
 * names the line, one of its tags, one of the theme's `words`, or a stock of
 * the line that sealed on one of the days asked (`nameOf(symbol, date)`, else
 * the member's name). An archive that fails gives no headlines.
 * `facts`: the line's ThemeFacts, the first one leading.
 */
export function answerNewsOf({ facts, date, find, words = [], nameOf = null }) {
  const themes = list(facts);
  const lead = themes[0];
  const candidates = new Map();
  if (!lead || typeof find !== "function") return { candidates, after: [] };
  const members = membersOf(themes);
  const nameFor = (symbol, day) => {
    let name = null;
    try { name = nameOf ? nameOf(symbol, day) : null; } catch { /* no name */ }
    return isText(name) ? name : members.get(symbol)?.member.name ?? null;
  };
  const sealedNames = (dates) => dates.flatMap((day) => themes.flatMap((theme) =>
    list(list(theme?.counts).find((count) => count?.date === day)?.symbols).map((symbol) => nameFor(symbol, day)))).filter(isText);
  const fixed = [
    ...themes.map((theme) => theme?.line?.name),
    ...themes.flatMap((theme) => list(theme?.line?.tags)),
    ...list(words),
  ].filter(isText);
  const ask = (dates, extra, max) => {
    try {
      const found = find({ dates, words: [...new Set([...fixed, ...extra])], max, newest: true });
      return list(found).filter((item) => isText(item?.title)).slice(-max);
    } catch {
      return [];
    }
  };
  if (!lead.ignition) {
    for (const candidate of list(lead.candidates)) {
      if (!isText(candidate?.date) || candidates.has(candidate.date)) continue;
      const dates = Array.from({ length: NEWS_DAYS_BEFORE + 1 }, (_, i) => shift(candidate.date, i - NEWS_DAYS_BEFORE));
      candidates.set(candidate.date, ask(dates, sealedNames([candidate.date]), MAX_NEWS_PER_DAY));
    }
  }
  const start = lead.ignition?.date ?? list(lead.candidates)[0]?.date ?? lead.from;
  const after = [];
  if (isText(start) && isText(date)) for (let day = shift(start, 1); day <= date; day = shift(day, 1)) after.push(day);
  const memberNames = [...members.values()].map(({ member }) => member.name).filter(isText);
  return { candidates, after: after.length ? ask(after, [...memberNames, ...sealedNames(after)], MAX_AFTER_NEWS) : [] };
}

/**
 * The evidence of one line's answer (v 1). `facts`: the line's ThemeFacts,
 * the theme first on the list leading (its table, ignition, candidates,
 * stages and gains); the members of all of them are merged. `news`:
 * { candidates: Map date → flashes, after: flashes } (answerNewsOf).
 * `judgment`: the who-leads file (or its stripped form). `previous`:
 * { day, answer: { stocks: [{ symbol, identity }], stage } } or null.
 * `rules`: [{ id, text }]. `examples`: this line's own, newest first,
 * [{ id, symbol, name, day, identity, why }]; MAX_EXAMPLES at most go in.
 * `lessonsFor`: the ids of the examples a rule is to be drafted from. Those
 * that went in, MAX_LESSONS at most, are named in `lessons` by their short ids;
 * with none there is no such key.
 */
export function buildAnswerEvidence({ date, at, lineId, lineName, facts, news = null, judgment = null, rules = [], examples = [], stageToday = null, previous = null, lessonsFor = [] }) {
  const themes = list(facts);
  const lead = themes[0];
  if (!lead) throw new Error("buildAnswerEvidence: no facts");
  const members = membersOf(themes);
  const answered = (symbol) => !NOT_ANSWERED.test(members.get(symbol)?.member.short ?? "");

  // The stocks: the table's front row, less those outside this judgment; each
  // with what Tonghuashun wrote of its limit-ups (reasonsOf in the board
  // service), its float cap and, with no ignition day, its gain from each candidate.
  const stockIds = new Map();
  const hiddenStocks = new Map();
  const gains = new Map(list(lead.table?.gains).filter(Boolean).map((gain) => [gain.symbol, gain.percent]));
  const ignition = lead.ignition ?? null;
  const candidateDays = ignition ? [] : list(lead.candidates).map((candidate, i) => ({ id: `d${i + 1}`, candidate }));
  const gainsFor = (symbol) => {
    const since = lead.gainsSince instanceof Map ? lead.gainsSince.get(symbol) : null;
    return Object.fromEntries(candidateDays.map(({ id, candidate }) => [id, round1(since?.get(candidate.date))]).filter(([, gain]) => gain !== null));
  };
  const stocks = [];
  for (const column of list(lead.columns)) {
    if (!isText(column?.symbol) || stockIds.has(column.symbol) || !answered(column.symbol)) continue;
    const id = `s${stocks.length + 1}`;
    stockIds.set(column.symbol, id);
    hiddenStocks.set(id, column.symbol);
    const { reasons, caps } = members.get(column.symbol)?.facts ?? {};
    const cap = caps instanceof Map ? caps.get(column.symbol) : null;
    const since = gainsFor(column.symbol);
    const said = reasons instanceof Map ? list(reasons.get(column.symbol)).slice(-MAX_REASONS) : [];
    stocks.push({
      id, symbol: column.symbol, name: column.name, gain: round1(gains.get(column.symbol)),
      ...(said.length ? { reasons: said } : {}),
      ...(cap ? { cap: { date: cap.date, yi: cap.yi } } : {}),
      ...(Object.keys(since).length ? { gains: since } : {}),
    });
  }

  // The events of every member, from the theme it was taken from; oldest
  // first, a day's in the list's order. Past MAX_EVENTS, the plain kinds
  // (首板, 大跌还能板) are dropped first, oldest first, then the oldest of the
  // rest (trimEvents).
  const order = [...members.keys()];
  const all = [];
  for (const [symbol, { member, facts: theme }] of members) {
    const events = theme?.events instanceof Map ? theme.events.get(symbol) : null;
    list(events).forEach((event, at) => { if (event && isText(event.id)) all.push({ symbol, name: member.name, event, at }); });
  }
  all.sort((a, b) => (a.event.date < b.event.date ? -1 : a.event.date > b.event.date ? 1 : order.indexOf(a.symbol) - order.indexOf(b.symbol) || a.at - b.at));
  const kept = trimEvents(all);
  const hiddenEvents = new Map();
  const eventOf = new Map();
  const events = kept.map(({ symbol, name, event }, i) => {
    const id = `e${i + 1}`;
    hiddenEvents.set(id, event.id);
    eventOf.set(id, { symbol, name: event.name, kind: event.kind, id: event.id, date: event.date, fact: event.fact, para: event.para ?? "" });
    const stock = stockIds.get(symbol) ?? null;
    return { id, stock, ...(stock ? {} : { of: name }), name: event.name, date: event.date, kind: event.kind, fact: event.fact };
  });

  // The headlines: merged, deduped, by time, then numbered.
  const cap = (items, max) => list(items).filter((item) => isText(item?.title)).slice(-max);
  const keyOf = (item) => (isText(item.id) ? `id:${item.id}` : `t:${item.time}|${item.title}`);
  const byKey = new Map();
  const candidateNews = new Map();
  for (const { candidate } of candidateDays) candidateNews.set(candidate.date, cap(news?.candidates?.get?.(candidate.date), MAX_NEWS_PER_DAY));
  const afterNews = cap(news?.after, MAX_AFTER_NEWS);
  for (const item of [...[...candidateNews.values()].flat(), ...afterNews]) if (!byKey.has(keyOf(item))) byKey.set(keyOf(item), item);
  const sorted = [...byKey.values()].sort((a, b) => (String(a.time) < String(b.time) ? -1 : String(a.time) > String(b.time) ? 1 : 0));
  const newsId = new Map();
  const hiddenNews = new Map();
  const newsList = sorted.map((item, i) => {
    const id = `n${i + 1}`;
    newsId.set(keyOf(item), i);
    hiddenNews.set(id, item);
    return { id, time: isText(item.time) ? item.time : "", title: item.title };
  });
  const refs = (items) => [...new Set(items.map((item) => newsId.get(keyOf(item))))].sort((a, b) => a - b).map((i) => `n${i + 1}`);

  const hiddenCandidates = new Map();
  const ignitionPart = ignition
    ? { kept: { date: ignition.date, driver: ignition.driver } }
    : { candidates: candidateDays.map(({ id, candidate }) => {
      hiddenCandidates.set(id, candidate.date);
      return { id, date: candidate.date, lineUp: candidate.lineUp, firstBoards: candidate.firstBoards, marketUp: candidate.marketUp, broad: candidate.broad,
        news: refs(candidateNews.get(candidate.date) ?? []) };
    }) };

  const hiddenRules = new Map();
  const ruleList = list(rules).filter((rule) => isText(rule?.text)).map((rule, i) => {
    const id = `r${i + 1}`;
    hiddenRules.set(id, rule.id);
    return { id, text: rule.text };
  });
  const hiddenExamples = new Map();
  const exampleList = list(examples).slice(0, MAX_EXAMPLES).map((example, i) => {
    const id = `x${i + 1}`;
    hiddenExamples.set(id, example.id);
    return { id, stock: stockIds.get(example.symbol) ?? null, name: example.name, date: example.day, identity: example.identity, why: example.why };
  });

  const lessons = [...hiddenExamples].filter(([, id]) => list(lessonsFor).includes(id)).slice(0, MAX_LESSONS).map(([id]) => id);

  const table = lead.table ?? { from: lead.from, rows: [], gains: [], columns: [] };
  const rows = list(table.rows);
  const stages = lead.stages instanceof Map ? lead.stages : new Map();
  const evidence = {
    v: 1, date, at, lineId, lineName,
    stocks,
    table: {
      from: table.from, rows: rowsOf(table, lead.peers), gains: list(table.gains),
      // Which stock each cell of a row is: a stock's id, or null for one outside this judgment.
      columns: list(table.columns).map((column) => ({ stock: stockIds.get(column.symbol) ?? null, name: column.name })),
    },
    events,
    ignition: ignitionPart,
    news: newsList,
    after: refs(afterNews),
    stages: rows.filter((row) => isText(stages.get(row.date))).map((row) => ({ date: row.date, stage: stages.get(row.date) })),
    judgment: judgmentForAnswer(judgment),
    examples: exampleList,
    rules: ruleList,
    stageToday: isText(stageToday) ? stageToday : null,
    previous: previousOf(previous, stockIds),
    // Said only when every theme is known to have none: older facts do not say.
    ...(themes.every((theme) => theme?.anchor === false) ? { noAnchor: true } : {}),
    ...(lessons.length ? { lessons } : {}),
  };
  Object.defineProperty(evidence, "hidden", {
    value: { stocks: hiddenStocks, events: hiddenEvents, eventOf, news: hiddenNews, candidates: hiddenCandidates, rules: hiddenRules, examples: hiddenExamples },
    enumerable: false,
  });
  return evidence;
}

// The table's rows as the model reads them, copied: a cell whose change was not
// read says so (`unknown`), and a 一字 cell carries its rivals of the day
// (`peers`: Map symbol → Map date → { same, turnover }, from the board service).
function rowsOf(table, peers) {
  const symbols = list(table.columns).map((column) => column.symbol);
  const rivalsOf = (symbol, date) => (peers instanceof Map ? peers.get(symbol)?.get(date) : null);
  return list(table.rows).map((row) => ({ ...row, cells: list(row.cells).map((cell, i) => {
    if (["none", "touch", "down"].includes(cell.k) && (cell.change ?? null) === null) return { ...cell, unknown: true };
    const rivals = cell.type === "一字" ? rivalsOf(symbols[i], row.date) : null;
    return rivals ? { ...cell, peers: { same: rivals.same, turnover: rivals.turnover } } : { ...cell };
  }) }));
}

// At most MAX_EVENTS of `sorted` (oldest first), in the same order: the plain
// ones (首板, 大跌还能板) go first, oldest first; then, if still too many, the
// oldest of the rest. The ignition day's 最先上板 or 卡位 stays as long as it can.
function trimEvents(sorted) {
  let over = sorted.length - MAX_EVENTS;
  if (over <= 0) return sorted;
  const dropped = new Set();
  for (let i = 0; i < sorted.length && over > 0; i += 1) {
    if (!PLAIN_KINDS.has(sorted[i].event.kind)) continue;
    dropped.add(i);
    over -= 1;
  }
  return sorted.filter((_, i) => !dropped.has(i)).slice(-MAX_EVENTS);
}

// The last answer, as the model needs it: its day, each stock's identity, the stage.
function previousOf(previous, stockIds) {
  if (!previous || !isText(previous.day)) return null;
  const identities = list(previous.answer?.stocks)
    .filter((row) => stockIds.has(row?.symbol) && isText(row.identity))
    .map((row) => ({ stock: stockIds.get(row.symbol), identity: row.identity }));
  return { date: previous.day, identities, stage: isText(previous.answer?.stage) ? previous.answer.stage : null };
}

/**
 * Whether a theme has news on `date`: someone in the front row sealed, broke
 * a run, or closed at or dipped to the limit-down; or any member was the
 * highest or first by gain that day.
 */
export function newThingsToday(facts, date) {
  const members = new Map(list(facts?.members).map((member) => [member.symbol, member]));
  for (const column of list(facts?.columns)) {
    const member = members.get(column?.symbol);
    const today = dayOf(member, date);
    if (!today?.known) continue;
    if (today.sealed || today.down || today.downIntraday) return true;
    const days = list(member.days);
    const before = days[days.indexOf(today) - 1];
    if (before?.sealed) return true;
  }
  if (facts?.events instanceof Map) {
    for (const events of facts.events.values()) if (list(events).some((event) => event?.date === date && NEWS_KINDS.has(event.kind))) return true;
  }
  return false;
}

/**
 * The lines to answer on `date`: those that must be asked, those never
 * answered and those with news (any of their themes); the ones that must
 * first, then most of the line's limit-ups first, `max` at most.
 * `entries`: [{ lineId, facts: ThemeFacts | ThemeFacts[], previous, lineUp, must?: true }].
 */
export function pickLines(entries, date, max = MAX_LINES) {
  return list(entries)
    .map((entry, at) => ({ entry, at }))
    .filter(({ entry }) => entry?.must === true || !entry?.previous || [].concat(entry.facts ?? []).some((facts) => newThingsToday(facts, date)))
    .sort((a, b) => Number(b.entry.must === true) - Number(a.entry.must === true) ||
      (finite(b.entry.lineUp) ? b.entry.lineUp : 0) - (finite(a.entry.lineUp) ? a.entry.lineUp : 0) || a.at - b.at)
    .slice(0, Math.max(0, max))
    .map(({ entry }) => entry.lineId);
}

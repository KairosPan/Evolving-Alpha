// 答案员：一个收过盘的交易日，挑出有新东西的线，每条线让模型答一轮"谁是龙头"，
// 核过的答案存进答案本，起爆日、驱动和之后的催化交给线的服务。
//
// One round, for a closed day:
//   0. The day must be in the day book with its reasons: the answerer asks
//      the book to fill it and waits (dayWaitMs at most, through the fill);
//      still missing, no model is asked and the round says it is "waiting"
//      (the lines service tries again later).
//   1. model.ready("answer") — when it cannot run, nothing is gathered.
//   2. liveLines(date) once; board.factsOf({ date, stripRoles, proposedDragonOf })
//      once, the dragon of each theme being its line's last answer's 总龙.
//   3. The facts grouped by line (a line with two themes: one answer, the
//      theme first on the list leading); a line no theme is linked to gets
//      its facts from board.lineFactsOf (the pools alone), when the board has
//      it; lines already answered that day are left out; pickLines keeps
//      those with news (8 at most, the lines without a theme counted alike).
//      A line with an example of the owner's not judged yet is asked without
//      news, before the others, also when it is live but past liveLines' cap
//      (allLiveLines); it takes one of the 8 places.
//      Then the day's closes the bars lack for the members of the lines picked
//      are read (closesFor), and the facts of those lines gathered once more
//      with them; whatever fails there, the line is asked with what it had.
//   4. One line at a time: a headline or a limit-up reason with a paragraph
//      number or a link is dropped (so is such an example, and such a rule, for every line), then evidence →
//      model.request → resolveAnswer → book.add
//      → lines.applyAnswer. The examples the model was given are marked
//      judged, or failed when it did not come through (not when it was never
//      asked). A line whose turn failed is noted with book.fail;
//      an error in one line is caught and the loop goes on. When the model
//      turns a request down (cap reached, busy, switched off), the round stops
//      and the lines left are skipped, not failed; when a plan round goes first
//      they are "waiting": nothing on record, the service asks again later.
//   5. A round that was not stopped then judges the lines gone cold: an example
//      waits on them and they are not live now, so each is judged for the day
//      it was taught (kind "cold"), as judge() does; one that failed is not
//      asked again the same night, though the round may be made again.
//
// judge(): one line judged again for a day that has its answer, right after the
// owner taught it ("teach"). Kept as one more answer of that day; the theme is
// left alone (no applyAnswer), and a failure is noted on the examples only.
//
// An answer also drafts a rule from each example that has none yet. It is kept
// with the example and is no rule until the owner says so: no evidence has it.
import { beijing } from "./exchange-rules.mjs";
import { MAX_LINES, answerNewsOf, buildAnswerEvidence, judgmentForAnswer, pickLines } from "./line-answer-evidence.mjs";
import { resolveAnswer, resolveLessons } from "./line-answer-contract.mjs";
import { GIVE_UP_DAYS, MAX_EXAMPLES } from "./line-teachings.mjs";

export const ANSWERED_TODAY = "这条线这一天已经有答案了。";
export const DIRTY_EVIDENCE = "证据里混进了段落号或链接";
export const NOT_IN_DAY_BOOK = "收盘这一天还没进日线本（或还没带涨停原因），先不问模型，过一会儿再试。";
export const DAY_GONE = "那天的行情记录已经不在了。";
const DAY_WAIT_MS = 2 * 60_000;
const DAY_POLL_MS = 10_000;
const ERRORED = "这一轮出错了，没出答案。";

const isText = (value) => typeof value === "string" && value !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const value = (given) => (typeof given === "function" ? given() : given);
const messageOf = (error) => error?.message ?? String(error);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The owner's rules cite the book by paragraph ("（P" and four digits "）"); the model never
// sees a paragraph number, so the citations are taken out and the rule kept.
const PARA = String.raw`(?<![A-Za-z0-9])P\d{4}(?!\d)`;
const PARA_GROUP = new RegExp(String.raw`[（(]\s*${PARA}(?:\s*[、，,；;]\s*${PARA})*\s*[）)]`, "g");
// A run of bare citations (two of them joined by 、), with a separator before it and the space around it.
const PARA_RE = new RegExp(PARA);
// Text the model must never see: a paragraph number or a link.
export const isDirty = (text) => PARA_RE.test(text) || /https?:/.test(text);
const PARA_BARE = new RegExp(String.raw`(\s*)(?:[、，,；;]\s*)?${PARA}(?:\s*[、，,；;]\s*${PARA})*(\s*)`, "g");
export function withoutParas(text) {
  return text
    .replace(PARA_GROUP, "")
    // Between two words, one space stays.
    .replace(PARA_BARE, (match, before, after, at, whole) => (before && after && at > 0 && at + match.length < whole.length ? " " : ""))
    .replace(/^[\s、，,；;]+/, "")
    .replace(/\s+([。；，、！？])/g, "$1")
    .trim();
}

/**
 * @param {{
 *   model: { ready(kind), request({ kind, evidence }) },
 *   board: { factsOf({ date, stripRoles, proposedDragonOf, closes? }), lineFactsOf?({ date, line, proposedDragon, closes? }) },
 *   lines: { applyAnswer(input) } | (() => that),
 *   book: answer book (line-answers.mjs) | (() => that),
 *   archive: { find(query) } | null,
 *   judgment: who-leads file (raw or stripped) | (() => that),
 *   rules: () => [{ id, text }] | Promise<that>,
 *   teachings?: the owner's examples (line-teachings.mjs) | (() => that) | null,
 *   stageOf: (date) => string | null,
 *   allLiveLines?: (date) => that too, without its cap, for the lines an example of the owner's waits on,
 *   liveLines: (date) => [{ lineId, lineName, themeIds, lineUp, words?, stocks?: Map, tagKeys?, tags?, lineWords? }],
 *   wordsOf?: (themeId) => string[],          // the theme's reasonWords, for the news search
 *   nameOf?: (symbol, date) => string | null, // a limit-up's name off the day book
 *   log?: (line: string) => void,
 *   dayBook?: { reasonsOf(date), fill(dates) } | null, // the closed days; null: not waited for
 *   closesFor?: (date, symbols) => Promise<{ values: Map, asked, reason }> | null, // the day's closes (quote-days.mjs); null: none read
 *   now?: () => Date,                         // when a line is asked (the answer's `asked`)
 *   dayWaitMs?: number, dayPollMs?: number, sleep?: (ms) => Promise, clock?: () => number,
 * }} deps
 */
export function createAnswerer({
  model, board, lines, book, archive = null, judgment = null, rules = () => [], stageOf = () => null,
  teachings = null, liveLines, allLiveLines = null, wordsOf = () => [], nameOf = null, log = () => {},
  dayBook = null, dayWaitMs = DAY_WAIT_MS, dayPollMs = DAY_POLL_MS, sleep = realSleep, clock = () => Date.now(),
  closesFor = null, now = () => new Date(),
}) {
  // The cold lines that failed in the rounds of `date`: they have had their turn that night.
  let coldFailed = { date: null, lines: new Set() };

  const say = (line) => {
    try { log(line); } catch { /* the log is best effort */ }
  };
  // The examples are read more than once a line: what is wrong with them is said once a round.
  const teller = () => {
    const told = new Set();
    return (line) => {
      if (told.has(line)) return;
      told.add(line);
      say(line);
    };
  };

  const hasDay = (date) => {
    if (!dayBook) return true;
    try { return dayBook.reasonsOf(date) != null; } catch { return false; }
  };

  // Whether the day book holds `date` with its reasons. Not yet: the book is
  // asked to fill it, and each poll waits for that fill (or dayPollMs) until
  // dayWaitMs have gone by.
  async function dayLanded(date) {
    if (hasDay(date)) return true;
    const deadline = clock() + dayWaitMs;
    while (clock() < deadline) {
      const tick = sleep(Math.max(0, Math.min(dayPollMs, deadline - clock())));
      let filling;
      try {
        filling = Promise.resolve(dayBook.fill([date])).catch(() => {});
      } catch {
        filling = Promise.resolve();
      }
      await Promise.race([filling, tick]);
      if (hasDay(date)) return true;
      await tick;
      if (hasDay(date)) return true;
    }
    return hasDay(date);
  }

  // A headline the model must not see is left out, said in the log.
  function cleanNews(news, lineName) {
    const keep = (items) => list(items).filter((item) => {
      if (!isDirty(String(item?.title ?? ""))) return true;
      say(`答案的证据去掉了一条带段落号或链接的消息（${lineName}）：${item.title}`);
      return false;
    });
    const candidates = news?.candidates instanceof Map ? news.candidates : new Map();
    return { candidates: new Map([...candidates].map(([date, items]) => [date, keep(items)])), after: keep(news?.after) };
  }

  // So is a limit-up reason: one odd line of Tonghuashun's is not worth the whole answer.
  function cleanReasons(facts, lineName) {
    if (!(facts.reasons instanceof Map)) return facts;
    const reasons = new Map([...facts.reasons].map(([symbol, said]) => [symbol, list(said).filter(({ date, text }) => {
      if (!isDirty(String(text ?? ""))) return true;
      say(`答案的证据去掉了一条带段落号或链接的涨停原因（${lineName}，${symbol} ${date}）：${text}`);
      return false;
    })]));
    return { ...facts, reasons };
  }

  async function gatherRules() {
    try {
      // A rule left with nothing but its citations is dropped; so is one that still carries a paragraph number or a link.
      return list(await rules()).filter((rule) => isText(rule?.text)).map(({ id, text }) => ({ id, text: withoutParas(text) })).filter(({ text }) => {
        if (!isText(text)) return false;
        if (!isDirty(text)) return true;
        say(`答案用的规矩去掉了一条带段落号或链接的：${text}`);
        return false;
      });
    } catch (error) {
      say(`答案用的规矩没取到：${messageOf(error)}`);
      return [];
    }
  }

  // The line's examples the model is shown (newest first), those of the line no
  // rule was drafted from yet (judged or not), and whether one must be judged.
  // One that is never shown could never be, so it does not count; nor does one
  // whose line has failed on GIVE_UP_DAYS days since: a round that never reached
  // the model leaves no record on the example. Examples that cannot be read
  // leave the line without them.
  function examplesFor({ lineId, lineName }, tell) {
    try {
      const kept = value(teachings);
      if (!kept) return { shown: [], unwritten: [], must: false };
      const shown = list(kept.inUse(lineId)).filter((example) => {
        if (![example.name, example.identity, example.why].some((text) => isDirty(String(text ?? "")))) return true;
        tell(`答案的证据去掉了一条带段落号或链接的例子（${lineName}，${example.name}）：${example.why}`);
        return false;
      }).slice(0, MAX_EXAMPLES);
      const pending = new Set(kept.pending(lineId).map((example) => example.id));
      return { shown, unwritten: kept.unwritten(lineId).map((example) => example.id), must: shown.some((example) => pending.has(example.id) && value(book).failedDays(lineId, example.at) < GIVE_UP_DAYS) };
    } catch (error) {
      tell(`例子没读到，这一轮不带例子：${messageOf(error)}`);
      return { shown: [], unwritten: [], must: false };
    }
  }

  // Every line live on `date`, for the examples that wait on one past the cap; null when that cannot be read.
  function everyLive(date, tell) {
    if (typeof allLiveLines !== "function" || !teachings) return [];
    try {
      return list(allLiveLines(date)).filter((line) => isText(line?.lineId));
    } catch (error) {
      tell(`前 8 条以外的线没读到，教过的线可能轮不到：${messageOf(error)}`);
      return null;
    }
  }

  // Of the examples `given` (their ids), mark those `wanted` picks by the state they
  // are in. One that cannot be written is said, and the others still are.
  function markExamples({ lineId, lineName }, given, wanted, mark) {
    if (!given.length) return;
    const lost = (error) => say(`例子判没判的这一笔没记上（${lineName}）：${messageOf(error)}`);
    try {
      const kept = value(teachings);
      for (const { id, state } of kept.view(lineId)) {
        if (!given.includes(id) || !wanted(state, id)) continue;
        try { mark(kept, id); } catch (error) { lost(error); }
      }
    } catch (error) {
      lost(error);
    }
  }
  // A failure is never noted on an example judged before.
  const markFailed = (line, given, { day, run, reason }) =>
    markExamples(line, given, (state) => state !== "judged", (kept, exampleId) => kept.failed({ exampleId, day, run: run ?? null, reason }));

  function wordsFor(themeIds) {
    const words = [];
    for (const themeId of themeIds) {
      try {
        words.push(...list(wordsOf(themeId)).filter(isText));
      } catch { /* no words for that theme */ }
    }
    return [...new Set(words)];
  }

  // The last answer before `date`, as the evidence takes it.
  function previousOf(lineId, date) {
    const record = value(book).latest(lineId, { before: date });
    if (!record) return null;
    return {
      day: record.day,
      answer: {
        stocks: list(record.answer?.stocks).map((stock) => ({ symbol: stock?.symbol, identity: stock?.identity })),
        stage: record.answer?.stage?.pick ?? null,
      },
    };
  }

  // The 总龙 of the line's last answer before `date`; null when there is
  // none, or the answer book cannot be read (the round reports that itself).
  function lastDragonOf(lineId, date) {
    try {
      const record = value(book).latest(lineId, { before: date });
      const dragon = list(record?.answer?.stocks).find((stock) => stock?.identity === "总龙");
      return isText(dragon?.symbol) ? dragon.symbol : null;
    } catch {
      return null;
    }
  }

  // For factsOf: a theme's dragon as the model last named it, the 总龙 of
  // its line's last answer before `date` (a theme on two lines: the first line's).
  function proposedDragonsOf(live, date) {
    const lineOfTheme = new Map();
    for (const line of live) {
      if (!isText(line?.lineId)) continue;
      for (const themeId of list(line.themeIds)) if (isText(themeId) && !lineOfTheme.has(themeId)) lineOfTheme.set(themeId, line.lineId);
    }
    const byLine = new Map();
    return (themeId) => {
      const lineId = lineOfTheme.get(themeId);
      if (!lineId) return null;
      if (!byLine.has(lineId)) byLine.set(lineId, lastDragonOf(lineId, date));
      return byLine.get(lineId);
    };
  }

  // The facts of a line no theme is linked to (one ThemeFacts, themeId null),
  // or null: the board cannot give them, they cannot be read, or the line
  // has no limit-up in them. `closes`: the day's closes read, if any.
  function themelessFacts(line, date, closes = null) {
    if (typeof board.lineFactsOf !== "function") return null;
    try {
      const facts = board.lineFactsOf({
        date,
        line: { id: line.lineId, name: isText(line.lineName) ? line.lineName : "", tagKeys: list(line.tagKeys), tags: list(line.tags), lineWords: list(line.lineWords) },
        proposedDragon: lastDragonOf(line.lineId, date),
        ...(closes ? { closes } : {}),
      });
      return list(facts?.members).length ? facts : null;
    } catch (error) {
      say(`没有题材的线没取到事实（${line.lineName ?? line.lineId}）：${messageOf(error)}`);
      return null;
    }
  }

  // The facts of each line, in the theme list's order: Map lineId → [ThemeFacts].
  async function factsByLine(date, live, stripRoles, closes = null) {
    const byLine = new Map();
    for (const item of list(await board.factsOf({ date, stripRoles, proposedDragonOf: proposedDragonsOf(live, date), ...(closes ? { closes } : {}) }))) {
      const lineId = item?.line?.id;
      if (!isText(lineId)) continue;
      if (!byLine.has(lineId)) byLine.set(lineId, []);
      byLine.get(lineId).push(item);
    }
    return byLine;
  }

  // What a live line is asked with, or null without facts. A line with no theme
  // on the list now (none linked, or every linked one taken off: factsOf reads
  // the theme list, so it gave no facts): its facts from the pools alone.
  function entryOf(line, byLine, date) {
    const own = byLine.get(line.lineId);
    const themes = own?.length ? own : [themelessFacts(line, date)].filter(Boolean);
    if (!themes.length) return null;
    return { lineId: line.lineId, lineName: isText(line.lineName) ? line.lineName : themes[0].line.name, themes, live: line, lineUp: line.lineUp, previous: previousOf(line.lineId, date) };
  }

  const membersOf = (themes) => themes.flatMap((facts) => list(facts.members));

  // The members of `entries` without a close on `date`, the columns of their tables first.
  function withoutClose(entries, date) {
    const themes = entries.flatMap((entry) => entry.themes);
    const lacking = new Set(membersOf(themes).filter(({ days }) => {
      const last = list(days).at(-1);
      return last?.date === date && (last.close ?? null) === null;
    }).map(({ symbol }) => symbol));
    const columns = themes.flatMap((facts) => list(facts.columns)).map(({ symbol }) => symbol).filter((symbol) => lacking.has(symbol));
    return [...new Set([...columns, ...lacking])];
  }

  // The closes of `date` for `symbols`: a Map, empty when none came; said in the log either way.
  async function readCloses(date, symbols) {
    let got;
    try {
      got = await closesFor(date, symbols);
    } catch (error) {
      got = { reason: messageOf(error) };
    }
    const values = got?.values instanceof Map ? got.values : new Map();
    const found = symbols.filter((symbol) => values.has(symbol)).length;
    say(`收盘报价（${date.slice(5)}）：问了 ${got?.asked ?? 0} 次，补上 ${found} 只，还缺 ${symbols.length - found} 只。${got?.reason ?? ""}`);
    return found ? values : new Map();
  }

  // The lines about to be asked, their facts gathered again with the closes of
  // `date` the bars have not brought; everything else an entry holds stays. One
  // whose facts do not come again, or come with fewer closes than before (the
  // board answers without the bars when they are late), keeps those it had.
  // `live`: the lines the first facts were gathered with. Never throws.
  async function withCloses(entries, { date, live, stripRoles }) {
    if (typeof closesFor !== "function") return entries;
    try {
      const symbols = withoutClose(entries, date);
      if (!symbols.length) return entries;
      const closes = await readCloses(date, symbols);
      if (!closes.size) return entries;
      const themed = ({ themes }) => themes.some((facts) => isText(facts.themeId));
      const priced = (themes) => membersOf(themes).reduce((n, { days }) => n + list(days).filter((day) => (day.close ?? null) !== null).length, 0);
      let byLine = new Map();
      let threw = false;
      try {
        if (entries.some(themed)) byLine = await factsByLine(date, live, stripRoles, closes);
      } catch (error) {
        threw = true;
        say(`补了收盘价再取事实时出错，用原来的：${messageOf(error)}`);
      }
      return entries.map((entry) => {
        const themes = themed(entry) ? byLine.get(entry.lineId) : [themelessFacts(entry.live, date, closes)].filter(Boolean);
        if (!themes?.length) {
          // An error was said above, once for every line with a theme.
          if (!(threw && themed(entry))) say(`补了收盘价再取的事实里没有这条线，用原来的（${entry.lineName}）。`);
          return entry;
        }
        if (priced(themes) >= priced(entry.themes)) return { ...entry, themes };
        say(`补了收盘价再取的事实，日线比头一次少，用原来的（${entry.lineName}）。`);
        return entry;
      });
    } catch (error) {
      say(`收盘价没补成，用原来的事实：${messageOf(error)}`);
      return entries;
    }
  }

  // The judgment, the rules and the stage, the same for every line of `date`. Throws when the judgment cannot be read.
  async function sharedFor(date, tell) {
    const file = value(judgment);
    const judgmentText = file ? judgmentForAnswer(file) : null;
    let stageToday = null;
    try { stageToday = stageOf(date) ?? null; } catch { /* no stage */ }
    return { judgment: judgmentText, rules: await gatherRules(), stageToday, tell };
  }

  function fail(lineId, date, run, reason) {
    try {
      value(book).fail({ lineId, day: date, run: run ?? null, reason });
    } catch (error) {
      say(`答案没出来的这一笔没记上（${lineId}）：${messageOf(error)}`);
    }
    return { lineId, status: "failed", reason, ...(run ? { run } : {}) };
  }

  // One line asked. `again`: null in the evening round; { triedOn } when the line
  // is judged again: the day a failure counts for (`date` stays the same however
  // often it is tried).
  async function answerLine({ entry, date, at, shared, kind = "answer", again = null, started }) {
    const { lineId, lineName, themes, live } = entry;
    // A line without a theme has its facts under no theme: its answer names none.
    const themeIds = themes.map((facts) => facts.themeId).filter(isText);
    const names = live.stocks instanceof Map ? live.stocks : new Map();
    const news = cleanNews(answerNewsOf({
      facts: themes,
      date,
      find: archive && typeof archive.find === "function" ? (query) => archive.find(query) : null,
      words: wordsFor(themeIds),
      nameOf: (symbol, day) => {
        if (nameOf) {
          const name = nameOf(symbol, day);
          if (isText(name)) return name;
        }
        return names.get(symbol) ?? null;
      },
    }), lineName);
    const asked = new Date(now()).toISOString();
    // Read again now: the lines before this one took minutes, and the owner may have taught or voided one since.
    const { shown, unwritten } = examplesFor(entry, shared.tell);
    entry.given = shown.map((example) => example.id);
    const evidence = buildAnswerEvidence({
      date, at, lineId, lineName, facts: themes.map((facts) => cleanReasons(facts, lineName)), news,
      judgment: shared.judgment, rules: shared.rules,
      examples: shown, lessonsFor: unwritten,
      stageToday: shared.stageToday,
      // The model's own earlier answer goes in even with the owner's roles taken out.
      previous: entry.previous,
    });
    // The backstop: other free text (an owner's driver) could still carry one; the model must never see it.
    const text = JSON.stringify(evidence);
    if (isDirty(text)) {
      say(`答案没问模型（${lineName}）：${DIRTY_EVIDENCE}`);
      return again ? failAgain(entry, again, null, DIRTY_EVIDENCE) : fail(lineId, date, null, DIRTY_EVIDENCE);
    }
    const reply = await model.request({ kind, evidence }, { started });
    if (reply?.status === "skipped" || reply?.status === "waiting") return { lineId, status: reply.status, reason: reply.reason, stop: true };
    if (reply?.status !== "done") {
      const reason = isText(reply?.reason) ? reply.reason : ERRORED;
      say(`答案这一轮没出来（${lineName}）：${reason}`);
      if (again) return failAgain(entry, again, reply?.run, reason);
      if (reply?.status === "failed") markFailed(entry, entry.given, { day: date, run: reply.run, reason });
      return fail(lineId, date, reply?.run, reason);
    }
    const resolved = resolveAnswer(reply.output, evidence);
    const lessons = new Map(resolveLessons(reply.output, evidence).map(({ exampleId, ...lesson }) => [exampleId, lesson]));
    const lead = themes[0];
    // Filed under the day asked, not the day the model ran.
    const record = value(book).add({
      lineId, lineName, day: date, run: reply.run, themeIds, resolved,
      evidenceSummary: { from: lead.from, ignition: lead.ignition ?? null, columns: list(lead.columns).map(({ symbol, name }) => ({ symbol, name })) },
      // Read now, not before the run: the day may have had another answer since.
      asked, ...(again ? { revises: value(book).lastOfDay(lineId, date)?.id ?? null } : {}),
    });
    const symbolOf = new Map(evidence.examples.map((example) => [evidence.hidden.examples.get(example.id), evidence.hidden.stocks.get(example.stock)]));
    // One judged before is judged again only for the rule drafted from it now.
    markExamples(entry, entry.given, (state, id) => state !== "judged" || lessons.has(id), (kept, exampleId) => {
      const said = list(resolved.stocks).find((stock) => stock.symbol === symbolOf.get(exampleId));
      kept.judged({ exampleId, run: reply.run, answerId: record.id, after: said ? { identity: said.identity, suffix: said.suffix ?? null } : null,
        ...(lessons.has(exampleId) ? { lesson: lessons.get(exampleId) } : {}) });
    });
    if (again) return { lineId, status: "done", run: reply.run, answerId: record.id };
    try {
      // No theme, nothing written to a theme and nothing proposed: only the line's ignition and catalyst.
      await value(lines).applyAnswer({ lineId, day: date, run: reply.run, resolved,
        themes: themes.filter((facts) => isText(facts.themeId)).map((facts) => ({ themeId: facts.themeId, owner: facts.owner })) });
    } catch (error) {
      say(`答案存下了，交给线的服务时出错（${lineName}）：${messageOf(error)}`);
    }
    return { lineId, status: "done", run: reply.run };
  }

  // A line judged again that did not come through: on the examples it was given, not in the answer book.
  function failAgain(line, { triedOn }, run, reason) {
    markFailed(line, line.given, { day: triedOn, run, reason });
    return { lineId: line.lineId, status: "failed", reason, ...(run ? { run } : {}) };
  }

  // The day of the line's answer on show, the one the owner sees corrected; never before `day`.
  const dayOnShow = (lineId, day) => {
    const newest = value(book).latest(lineId)?.day;
    return newest > day ? newest : day;
  };

  // judge(), with `stop` on a "skipped" or "waiting" that every other line would get too.
  async function judgeLine({ lineId, day: taughtDay, at, kind, triedOn, tell, started }) {
    let day = taughtDay;
    const gone = () => {
      say(`没重判（${lineId}，${day}）：${DAY_GONE}`);
      return { lineId, status: "skipped", reason: DAY_GONE };
    };
    let entry = null;
    try {
      day = dayOnShow(lineId, taughtDay);
      // The day had an answer, so the book had it: gone now, it was dropped for its age and is not fetched again.
      if (!hasDay(day)) return gone();
      const ready = await model.ready(kind);
      if (!ready?.ok) return { lineId, status: ready?.wait === true ? "waiting" : "skipped", reason: ready?.reason ?? "模型用不了。", stop: true };
      const line = list((typeof allLiveLines === "function" ? allLiveLines : liveLines)(day)).find((item) => item?.lineId === lineId);
      if (!line) return gone();
      entry = entryOf(line, await factsByLine(day, [line], false), day);
      if (!entry) return gone();
      const shared = await sharedFor(day, tell);
      [entry] = await withCloses([entry], { date: day, live: [line], stripRoles: false });
      return await answerLine({ entry, date: day, at, shared, kind, again: { triedOn }, started });
    } catch (error) {
      const named = entry ?? { lineId, lineName: lineId };
      say(`重判这条线出错了（${named.lineName}）：${messageOf(error)}`);
      return failAgain({ ...named, given: named.given ?? examplesFor(named, tell).shown.map((example) => example.id) }, { triedOn }, null, ERRORED);
    }
  }

  // The lines an example waits on that are not among `tonight`, each judged as judge() does, until the model turns one down.
  async function judgeCold({ date, at, tonight, tell }) {
    let waiting = [];
    try {
      waiting = list(value(teachings)?.pendingLines()).filter(({ lineId }) => !tonight.has(lineId));
    } catch (error) {
      tell(`例子没读到，冷下来的线这一轮不判：${messageOf(error)}`);
    }
    if (coldFailed.date !== date) coldFailed = { date, lines: new Set() };
    const results = [];
    for (const { lineId, day } of waiting) {
      if (coldFailed.lines.has(lineId) || !examplesFor({ lineId, lineName: lineId }, tell).must) continue;
      const { stop, ...result } = await judgeLine({ lineId, day, at, kind: "cold", triedOn: date, tell });
      if (result.status === "failed") coldFailed.lines.add(lineId);
      results.push({ ...result, cold: true });
      if (!stop) continue;
      say(`冷下来的线先不判了：${result.reason}`);
      break;
    }
    return results;
  }

  return {
    /**
     * Answer the lines of a closed trading day `date`. `at`: when (ISO).
     * `only`: line ids to keep to. `stripRoles`: take the owner's identities
     * out of the facts (the model's own earlier answer stays).
     * While the day is not in the day book, or a plan round goes first, one
     * { lineId: null, status: "waiting", reason } and no model asked. A plan
     * round that comes up midway leaves the lines not asked yet "waiting".
     * A whole round (no `only`) that was not stopped ends with the lines gone
     * cold, their results (as judge() gives them, with `cold: true`) after the others.
     * @returns {Promise<Array<{ lineId, status: "done"|"failed"|"skipped"|"waiting", reason?, run?, answerId?, cold? }>>}
     */
    async answer({ date, at, only = null, stripRoles = false }) {
      if (!(await dayLanded(date))) {
        say(`答案这轮没问模型（${date}）：${NOT_IN_DAY_BOOK}`);
        return [{ lineId: null, status: "waiting", reason: NOT_IN_DAY_BOOK }];
      }
      const ready = await model.ready("answer");
      if (!ready?.ok) {
        say(`答案这轮没用上模型：${ready?.reason ?? "模型用不了。"}`);
        return ready?.wait === true ? [{ lineId: null, status: "waiting", reason: ready.reason }] : [];
      }
      const tell = teller();
      let byLine, live, every;
      try {
        live = list(liveLines(date));
        every = everyLive(date, tell);
        const known = new Set(live.map((line) => line?.lineId));
        // The live lines past the cap that an example must be judged on.
        live = [...live, ...(every ?? []).filter((line) => !known.has(line.lineId) && examplesFor(line, tell).must)];
        byLine = await factsByLine(date, live, stripRoles);
      } catch (error) {
        say(`答案这轮没取到行情的事实：${messageOf(error)}`);
        return [];
      }
      // Not judged when which lines are live cannot be told, nor when only some lines are asked for.
      const cold = async () => (every === null || Array.isArray(only) ? []
        : judgeCold({ date, at, tell, tonight: new Set([...live, ...every].map((line) => line?.lineId)) }));
      const keep = Array.isArray(only) ? new Set(only) : null;
      const results = [];
      const entries = [];
      let room, done;
      try {
        const answers = value(book);
        // Eight lines a day in all: those with a record today (an answer or a failure) count.
        done = new Set(list(answers.ofDay(date)).map((record) => record?.lineId).filter(isText));
        room = Math.max(0, MAX_LINES - done.size);
        for (const line of live) {
          if (!isText(line?.lineId) || (keep && !keep.has(line.lineId))) continue;
          if (answers.has(line.lineId, date)) {
            // Said only of a line this board could answer: one with a theme on the list, or any line when it has lineFactsOf.
            if (byLine.has(line.lineId) || typeof board.lineFactsOf === "function")
              results.push({ lineId: line.lineId, status: "skipped", reason: ANSWERED_TODAY });
            continue;
          }
          const entry = entryOf(line, byLine, date);
          if (entry) entries.push({ ...entry, ...(examplesFor(entry, tell).must ? { must: true } : {}) });
        }
      } catch (error) {
        say(`答案这轮没读到答案本：${messageOf(error)}`);
        return [];
      }
      // A line tried earlier today (it failed) already has its place; a new one takes one of the room left.
      let fresh = 0;
      const picked = pickLines(entries.map((entry) => ({ lineId: entry.lineId, facts: entry.themes, previous: entry.previous, lineUp: entry.lineUp, must: entry.must })), date)
        .filter((lineId) => done.has(lineId) || (fresh < room && ++fresh));
      if (!picked.length) return [...results, ...await cold()];

      let shared;
      try {
        shared = await sharedFor(date, tell);
      } catch (error) {
        say(`答案这轮没读到判法：${messageOf(error)}`);
        return results;
      }

      const asking = await withCloses(entries.filter((entry) => picked.includes(entry.lineId)), { date, live, stripRoles });
      const byId = new Map(asking.map((entry) => [entry.lineId, entry]));
      let stopped = null;
      for (const lineId of picked) {
        if (stopped) {
          results.push({ lineId, ...stopped });
          continue;
        }
        let result;
        try {
          result = await answerLine({ entry: byId.get(lineId), date, at, shared });
        } catch (error) {
          say(`答案这条线出错了（${byId.get(lineId).lineName}）：${messageOf(error)}`);
          result = fail(lineId, date, null, ERRORED);
        }
        if (result.stop) {
          stopped = { status: result.status, reason: result.reason };
          say(`答案这轮停了：${stopped.reason}`);
          delete result.stop;
        }
        results.push(result);
      }
      return stopped ? results : [...results, ...await cold()];
    },

    /**
     * Judge one line again, whether or not it has an answer or news of that
     * day: for the day of its newest answer as this is called, or for `day`, the
     * closed day its example was taught on, when that is later. `lineId`: the id the line goes by now. `kind`:
     * "teach" right after the owner taught it, "cold" for a line gone quiet.
     * "done": one more answer of the day judged, `answerId`; "failed":
     * noted on the examples; "skipped" (the model turned it down, or the day's
     * record is gone) and "waiting" (a plan round goes first): nothing on record.
     * `started` is called when the model is this line's own, after its queue.
     * @returns {Promise<{ lineId, status: "done"|"failed"|"skipped"|"waiting", reason?, run?, answerId? }>}
     */
    async judge({ lineId, day, at, kind }, { started } = {}) {
      const { stop, ...result } = await judgeLine({ lineId, day, at, kind, triedOn: beijing(new Date(at)).date, tell: teller(), started });
      return result;
    },

    /** Whether a plan round goes before a line judged now, as things stand. */
    planFirst: () => model.planFirst?.() === true,
  };
}

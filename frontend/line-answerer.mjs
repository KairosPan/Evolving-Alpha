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
//   4. One line at a time: a headline or a limit-up reason with a paragraph
//      number or a link is dropped (so is such an example, and such a rule, for every line), then evidence →
//      model.request → resolveAnswer → book.add
//      → lines.applyAnswer. The examples the model was given are marked
//      judged, or failed when it did not come through (not when it was never
//      asked). A line whose turn failed is noted with book.fail;
//      an error in one line is caught and the loop goes on. When the model
//      turns a request down (cap reached, busy, switched off), the round stops
//      and the lines left are skipped, not failed.
import { MAX_LINES, answerNewsOf, buildAnswerEvidence, judgmentForAnswer, pickLines } from "./line-answer-evidence.mjs";
import { resolveAnswer } from "./line-answer-contract.mjs";
import { GIVE_UP_DAYS, MAX_EXAMPLES } from "./line-teachings.mjs";

export const ANSWERED_TODAY = "这条线这一天已经有答案了。";
export const DIRTY_EVIDENCE = "证据里混进了段落号或链接";
export const NOT_IN_DAY_BOOK = "收盘这一天还没进日线本（或还没带涨停原因），先不问模型，过一会儿再试。";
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
 *   board: { factsOf({ date, stripRoles, proposedDragonOf }), lineFactsOf?({ date, line, proposedDragon }) },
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
 *   dayWaitMs?: number, dayPollMs?: number, sleep?: (ms) => Promise, clock?: () => number,
 * }} deps
 */
export function createAnswerer({
  model, board, lines, book, archive = null, judgment = null, rules = () => [], stageOf = () => null,
  teachings = null, liveLines, allLiveLines = null, wordsOf = () => [], nameOf = null, log = () => {},
  dayBook = null, dayWaitMs = DAY_WAIT_MS, dayPollMs = DAY_POLL_MS, sleep = realSleep, clock = () => Date.now(),
}) {
  const say = (line) => {
    try { log(line); } catch { /* the log is best effort */ }
  };

  // Whether the day book holds `date` with its reasons. Not yet: the book is
  // asked to fill it, and each poll waits for that fill (or dayPollMs) until
  // dayWaitMs have gone by.
  async function dayLanded(date) {
    if (!dayBook) return true;
    const has = () => {
      try { return dayBook.reasonsOf(date) != null; } catch { return false; }
    };
    if (has()) return true;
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
      if (has()) return true;
      await tick;
      if (has()) return true;
    }
    return has();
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

  // The line's examples the model is shown (newest first), and whether one of
  // them must be judged. One that is never shown could never be, so it does not
  // count; nor does one whose line has failed on GIVE_UP_DAYS days since: a
  // round that never reached the model leaves no record on the example. Examples that cannot be read leave the line without them.
  function examplesFor({ lineId, lineName }, tell) {
    try {
      const kept = value(teachings);
      if (!kept) return { shown: [], must: false };
      const shown = list(kept.inUse(lineId)).filter((example) => {
        if (![example.name, example.identity, example.why].some((text) => isDirty(String(text ?? "")))) return true;
        tell(`答案的证据去掉了一条带段落号或链接的例子（${lineName}，${example.name}）：${example.why}`);
        return false;
      }).slice(0, MAX_EXAMPLES);
      const pending = new Set(kept.pending(lineId).map((example) => example.id));
      return { shown, must: shown.some((example) => pending.has(example.id) && value(book).failedDays(lineId, example.at) < GIVE_UP_DAYS) };
    } catch (error) {
      tell(`例子没读到，这一轮不带例子：${messageOf(error)}`);
      return { shown: [], must: false };
    }
  }

  // The live lines past the cap of `live` that an example must be judged on.
  function forcedPast(live, date, tell) {
    if (typeof allLiveLines !== "function" || !teachings) return [];
    try {
      const known = new Set(live.map((line) => line?.lineId));
      return list(allLiveLines(date)).filter((line) => isText(line?.lineId) && !known.has(line.lineId) && examplesFor(line, tell).must);
    } catch (error) {
      tell(`前 8 条以外的线没读到，教过的线可能轮不到：${messageOf(error)}`);
      return [];
    }
  }

  // Put on record how the round went for the examples in `evidence`, those judged before left alone.
  function markExamples({ lineId, lineName }, evidence, mark) {
    const given = new Set(evidence.hidden.examples.values());
    if (!given.size) return;
    try {
      const kept = value(teachings);
      for (const { id, state } of kept.view(lineId)) if (given.has(id) && state !== "judged") mark(kept, id);
    } catch (error) {
      say(`例子判没判的这一笔没记上（${lineName}）：${messageOf(error)}`);
    }
  }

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
  // has no limit-up in them.
  function themelessFacts(line, date) {
    if (typeof board.lineFactsOf !== "function") return null;
    try {
      const facts = board.lineFactsOf({
        date,
        line: { id: line.lineId, name: isText(line.lineName) ? line.lineName : "", tagKeys: list(line.tagKeys), tags: list(line.tags), lineWords: list(line.lineWords) },
        proposedDragon: lastDragonOf(line.lineId, date),
      });
      return list(facts?.members).length ? facts : null;
    } catch (error) {
      say(`没有题材的线没取到事实（${line.lineName ?? line.lineId}）：${messageOf(error)}`);
      return null;
    }
  }

  function fail(lineId, date, run, reason) {
    try {
      value(book).fail({ lineId, day: date, run: run ?? null, reason });
    } catch (error) {
      say(`答案没出来的这一笔没记上（${lineId}）：${messageOf(error)}`);
    }
    return { lineId, status: "failed", reason, ...(run ? { run } : {}) };
  }

  async function answerLine({ entry, date, at, shared }) {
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
    const evidence = buildAnswerEvidence({
      date, at, lineId, lineName, facts: themes.map((facts) => cleanReasons(facts, lineName)), news,
      judgment: shared.judgment, rules: shared.rules,
      // Read again now: the lines before this one took minutes, and the owner may have taught or voided one since.
      examples: examplesFor(entry, shared.tell).shown,
      stageToday: shared.stageToday,
      // The model's own earlier answer goes in even with the owner's roles taken out.
      previous: entry.previous,
    });
    // The backstop: other free text (an owner's driver) could still carry one; the model must never see it.
    const text = JSON.stringify(evidence);
    if (isDirty(text)) {
      say(`答案没问模型（${lineName}）：${DIRTY_EVIDENCE}`);
      return fail(lineId, date, null, DIRTY_EVIDENCE);
    }
    const reply = await model.request({ kind: "answer", evidence });
    if (reply?.status === "skipped") return { lineId, status: "skipped", reason: reply.reason, stop: true };
    if (reply?.status !== "done") {
      const reason = isText(reply?.reason) ? reply.reason : ERRORED;
      say(`答案这一轮没出来（${lineName}）：${reason}`);
      if (reply?.status === "failed") markExamples(entry, evidence, (kept, exampleId) => kept.failed({ exampleId, day: date, run: reply.run, reason }));
      return fail(lineId, date, reply?.run, reason);
    }
    const resolved = resolveAnswer(reply.output, evidence);
    const lead = themes[0];
    // Filed under the day asked, not the day the model ran.
    const record = value(book).add({
      lineId, lineName, day: date, run: reply.run, themeIds, resolved,
      evidenceSummary: { from: lead.from, ignition: lead.ignition ?? null, columns: list(lead.columns).map(({ symbol, name }) => ({ symbol, name })) },
    });
    const symbolOf = new Map(evidence.examples.map((example) => [evidence.hidden.examples.get(example.id), evidence.hidden.stocks.get(example.stock)]));
    markExamples(entry, evidence, (kept, exampleId) => {
      const said = list(resolved.stocks).find((stock) => stock.symbol === symbolOf.get(exampleId));
      kept.judged({ exampleId, run: reply.run, answerId: record.id, after: said ? { identity: said.identity, suffix: said.suffix ?? null } : null });
    });
    try {
      // No theme, nothing written to a theme and nothing proposed: only the line's ignition and catalyst.
      await value(lines).applyAnswer({ lineId, day: date, run: reply.run, resolved,
        themes: themes.filter((facts) => isText(facts.themeId)).map((facts) => ({ themeId: facts.themeId, owner: facts.owner })) });
    } catch (error) {
      say(`答案存下了，交给线的服务时出错（${lineName}）：${messageOf(error)}`);
    }
    return { lineId, status: "done", run: reply.run };
  }

  return {
    /**
     * Answer the lines of a closed trading day `date`. `at`: when (ISO).
     * `only`: line ids to keep to. `stripRoles`: take the owner's identities
     * out of the facts (the model's own earlier answer stays).
     * While the day is not in the day book, one { lineId: null, status:
     * "waiting", reason } and no model asked.
     * @returns {Promise<Array<{ lineId, status: "done"|"failed"|"skipped"|"waiting", reason?, run? }>>}
     */
    async answer({ date, at, only = null, stripRoles = false }) {
      if (!(await dayLanded(date))) {
        say(`答案这轮没问模型（${date}）：${NOT_IN_DAY_BOOK}`);
        return [{ lineId: null, status: "waiting", reason: NOT_IN_DAY_BOOK }];
      }
      const ready = await model.ready("answer");
      if (!ready?.ok) {
        say(`答案这轮没用上模型：${ready?.reason ?? "模型用不了。"}`);
        return [];
      }
      // The examples are read more than once a line: what is wrong with them is said once a round.
      const told = new Set();
      const tell = (line) => {
        if (told.has(line)) return;
        told.add(line);
        say(line);
      };
      let facts, live;
      try {
        live = list(liveLines(date));
        live = [...live, ...forcedPast(live, date, tell)];
        facts = list(await board.factsOf({ date, stripRoles, proposedDragonOf: proposedDragonsOf(live, date) }));
      } catch (error) {
        say(`答案这轮没取到行情的事实：${messageOf(error)}`);
        return [];
      }
      // The facts of each line, in the theme list's order.
      const byLine = new Map();
      for (const item of facts) {
        const lineId = item?.line?.id;
        if (!isText(lineId)) continue;
        if (!byLine.has(lineId)) byLine.set(lineId, []);
        byLine.get(lineId).push(item);
      }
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
          // A line with no theme on the list now (none linked, or every linked
          // one taken off: factsOf reads the theme list, so it gave no facts):
          // its facts from the pools alone.
          const own = byLine.get(line.lineId);
          const themes = own?.length ? own : [themelessFacts(line, date)].filter(Boolean);
          if (!themes.length) continue;
          const named = { lineId: line.lineId, lineName: isText(line.lineName) ? line.lineName : themes[0].line.name };
          entries.push({
            ...named, themes, live: line, lineUp: line.lineUp,
            ...(examplesFor(named, tell).must ? { must: true } : {}),
            previous: previousOf(line.lineId, date),
          });
        }
      } catch (error) {
        say(`答案这轮没读到答案本：${messageOf(error)}`);
        return [];
      }
      // A line tried earlier today (it failed) already has its place; a new one takes one of the room left.
      let fresh = 0;
      const picked = pickLines(entries.map((entry) => ({ lineId: entry.lineId, facts: entry.themes, previous: entry.previous, lineUp: entry.lineUp, must: entry.must })), date)
        .filter((lineId) => done.has(lineId) || (fresh < room && ++fresh));
      if (!picked.length) return results;

      let judgmentText = null;
      try {
        const file = value(judgment);
        judgmentText = file ? judgmentForAnswer(file) : null;
      } catch (error) {
        say(`答案这轮没读到判法：${messageOf(error)}`);
        return results;
      }
      let stageToday = null;
      try { stageToday = stageOf(date) ?? null; } catch { /* no stage */ }
      const shared = { judgment: judgmentText, rules: await gatherRules(), stageToday, tell };

      const byId = new Map(entries.map((entry) => [entry.lineId, entry]));
      let stopped = null;
      for (const lineId of picked) {
        if (stopped) {
          results.push({ lineId, status: "skipped", reason: stopped });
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
          stopped = result.reason;
          say(`答案这轮停了：${stopped}`);
          delete result.stop;
        }
        results.push(result);
      }
      return results;
    },
  };
}

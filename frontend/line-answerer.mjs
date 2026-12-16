// 答案员：一个收过盘的交易日，挑出有新东西的线，每条线让模型答一轮"谁是龙头"，
// 核过的答案存进答案本，起爆日、驱动和之后的催化交给线的服务。
//
// One round, for a closed day:
//   1. model.ready("answer") — when it cannot run, nothing is gathered.
//   2. liveLines(date) once; board.factsOf({ date, stripRoles, proposedDragonOf })
//      once, the dragon of each theme being its line's last answer's 总龙.
//   3. The facts grouped by line (a line with two themes: one answer, the
//      theme first on the list leading); a line no theme is linked to gets
//      its facts from board.lineFactsOf (the pools alone), when the board has
//      it; lines already answered that day are left out; pickLines keeps
//      those with news (8 at most, the lines without a theme counted alike).
//   4. One line at a time: evidence → model.request → resolveAnswer → book.add
//      → lines.applyAnswer. A line whose turn failed is noted with book.fail;
//      an error in one line is caught and the loop goes on. When the model
//      turns a request down (cap reached, busy, switched off), the round stops
//      and the lines left are skipped, not failed.
import { MAX_LINES, answerNewsOf, buildAnswerEvidence, judgmentForAnswer, pickLines } from "./line-answer-evidence.mjs";
import { resolveAnswer } from "./line-answer-contract.mjs";

export const ANSWERED_TODAY = "这条线这一天已经有答案了。";
export const DIRTY_EVIDENCE = "证据里混进了段落号或链接";
const ERRORED = "这一轮出错了，没出答案。";

const isText = (value) => typeof value === "string" && value !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const value = (given) => (typeof given === "function" ? given() : given);
const messageOf = (error) => error?.message ?? String(error);

// The owner's rules cite the book by paragraph ("（P" and four digits "）"); the model never
// sees a paragraph number, so the citations are taken out and the rule kept.
const PARA = String.raw`(?<![A-Za-z0-9])P\d{4}(?!\d)`;
const PARA_GROUP = new RegExp(String.raw`[（(]\s*${PARA}(?:\s*[、，,；;]\s*${PARA})*\s*[）)]`, "g");
// A run of bare citations (two of them joined by 、), with a separator before it and the space around it.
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
 *   rules: () => string[] | Promise<string[]>,
 *   stageOf: (date) => string | null,
 *   liveLines: (date) => [{ lineId, lineName, themeIds, lineUp, words?, stocks?: Map, tagKeys?, tags? }],
 *   wordsOf?: (themeId) => string[],          // the theme's reasonWords, for the news search
 *   nameOf?: (symbol, date) => string | null, // a limit-up's name off the day book
 *   log?: (line: string) => void,
 * }} deps
 */
export function createAnswerer({
  model, board, lines, book, archive = null, judgment = null, rules = () => [], stageOf = () => null,
  liveLines, wordsOf = () => [], nameOf = null, log = () => {},
}) {
  const say = (line) => {
    try { log(line); } catch { /* the log is best effort */ }
  };

  async function gatherRules() {
    try {
      // A rule left with nothing but its citations is dropped.
      return list(await rules()).filter(isText).map(withoutParas).filter(isText);
    } catch (error) {
      say(`答案用的规矩没取到：${messageOf(error)}`);
      return [];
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
        line: { id: line.lineId, name: isText(line.lineName) ? line.lineName : "", tagKeys: list(line.tagKeys), tags: list(line.tags) },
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
    const news = answerNewsOf({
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
    });
    const evidence = buildAnswerEvidence({
      date, at, lineId, lineName, facts: themes, news,
      judgment: shared.judgment, rules: shared.rules, stageToday: shared.stageToday,
      // The model's own earlier answer goes in even with the owner's roles taken out.
      previous: entry.previous,
    });
    // Free text (an owner's driver or rule) could carry one; the model must never see it.
    const text = JSON.stringify(evidence);
    if (new RegExp(PARA).test(text) || /https?:/.test(text)) {
      say(`答案没问模型（${lineName}）：${DIRTY_EVIDENCE}`);
      return fail(lineId, date, null, DIRTY_EVIDENCE);
    }
    const reply = await model.request({ kind: "answer", evidence });
    if (reply?.status === "skipped") return { lineId, status: "skipped", reason: reply.reason, stop: true };
    if (reply?.status !== "done") {
      const reason = isText(reply?.reason) ? reply.reason : ERRORED;
      say(`答案这一轮没出来（${lineName}）：${reason}`);
      return fail(lineId, date, reply?.run, reason);
    }
    const resolved = resolveAnswer(reply.output, evidence);
    const lead = themes[0];
    // Filed under the day asked, not the day the model ran.
    value(book).add({
      lineId, lineName, day: date, run: reply.run, themeIds, resolved,
      evidenceSummary: { from: lead.from, ignition: lead.ignition ?? null, columns: list(lead.columns).map(({ symbol, name }) => ({ symbol, name })) },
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
     * @returns {Promise<Array<{ lineId, status: "done"|"failed"|"skipped", reason?, run? }>>}
     */
    async answer({ date, at, only = null, stripRoles = false }) {
      const ready = await model.ready("answer");
      if (!ready?.ok) {
        say(`答案这轮没用上模型：${ready?.reason ?? "模型用不了。"}`);
        return [];
      }
      let facts, live;
      try {
        live = list(liveLines(date));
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
          entries.push({
            lineId: line.lineId,
            lineName: isText(line.lineName) ? line.lineName : themes[0].line.name,
            themes, live: line, lineUp: line.lineUp,
            previous: previousOf(line.lineId, date),
          });
        }
      } catch (error) {
        say(`答案这轮没读到答案本：${messageOf(error)}`);
        return [];
      }
      // A line tried earlier today (it failed) already has its place; a new one takes one of the room left.
      let fresh = 0;
      const picked = pickLines(entries.map((entry) => ({ lineId: entry.lineId, facts: entry.themes, previous: entry.previous, lineUp: entry.lineUp })), date)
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
      const shared = { judgment: judgmentText, rules: await gatherRules(), stageToday };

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

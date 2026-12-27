// The 记忆 tab's service: the book, the cards written from it and the owner's
// own rules, and the judgments of 怎么判 (memory-judgments.mjs), put together
// for one page. Reading never writes anything.
import { randomUUID } from "node:crypto";
import { CHAPTERS, KINDS, REPO_ROOT, cardStages, checkCardFile, chapterOf, inAppNote, placeNames, readBook } from "./memory-book.mjs";
import { buildJudgments, checkJudgmentFile, judgmentTargets, readJudgmentFiles } from "./memory-judgments.mjs";
import { foldRules, planRule, planVoid, RULES_FILE } from "./memory-rules.mjs";
import { MEMORY_STAGES } from "./mode-words.js";

const idNumber = (id) => Number(String(id).slice(1));
const isReadable = (data) =>
  data !== null && typeof data === "object" && Array.isArray(data.cards) && CHAPTERS.some((c) => c.id === data.chapter);

export function createMemoryService({ store, now = () => new Date(), root = REPO_ROOT, newId = randomUUID }) {
  const records = () => store.readLines(RULES_FILE);
  const clock = () => ({ now: now(), newId });
  // The judgment files that keep every rule; any other is shown as not written yet.
  function judgments(book) {
    const { files, problems } = readJudgmentFiles(root);
    const good = new Map();
    for (const [id, data] of files) {
      if (data === null) continue;
      let found;
      try {
        found = checkJudgmentFile(`${id}.json`, data, book);
      } catch {
        found = [`${id}.json：检查时出错。`];
      }
      problems.push(...found);
      if (!found.length) good.set(id, data);
    }
    return { good, problems };
  }
  const targets = () => {
    const { good } = judgments(readBook(root));
    return new Map([...good].map(([id, data]) => [id, judgmentTargets(data)]));
  };

  return {
    view() {
      const book = readBook(root);
      const problems = [...book.problems];
      const readable = new Map(); // chapter id -> card file data
      for (const { name, data } of book.cardFiles) {
        if (data === null) continue;
        let found = [];
        try {
          found = checkCardFile(name, data, book);
        } catch {
          found = [`${name}：检查时出错。`];
        }
        problems.push(...found);
        if (isReadable(data) && !readable.has(data.chapter)) readable.set(data.chapter, data);
      }

      const allIds = [...book.paragraphs.keys()].sort();
      const inAppIds = Object.keys(book.inApp).filter((id) => book.paragraphs.has(id)); // only ids that are in the book
      const chapters = CHAPTERS.map((c) => {
        const total = allIds.filter((id) => chapterOf(id) === c.id).length;
        const mine = inAppIds.filter((id) => chapterOf(id) === c.id);
        const data = readable.get(c.id);
        return {
          id: c.id, name: c.name, total, inApp: mine.length, left: total - mine.length,
          places: placeNames(mine, book.inApp), carded: Boolean(data), reviewedOn: data?.reviewedOn ?? null,
        };
      });

      const cards = [];
      const rows = [];
      for (const c of CHAPTERS) {
        const data = readable.get(c.id);
        if (!data) continue;
        const fileRows = Array.isArray(data.rows) ? data.rows : [];
        rows.push(...fileRows);
        const chapterCards = data.cards
          .filter((card) => card && typeof card === "object")
          .map((card) => ({
            id: card.id, chapter: c.id, text: card.text, kind: card.kind,
            stages: cardStages(card, fileRows),
            sources: (Array.isArray(card.sources) ? card.sources : []).map((id) => ({ id, text: book.paragraphs.get(id) ?? "" })),
          }));
        const first = (card) => (card.sources.length ? idNumber(card.sources[0].id) : Infinity);
        cards.push(...chapterCards.sort((a, b) => first(a) - first(b)));
      }

      const paragraphs = allIds
        .filter((id) => !book.inApp[id] && !readable.has(chapterOf(id)))
        .map((id) => ({ id, chapter: chapterOf(id), text: book.paragraphs.get(id) }));

      const inAppNotes = {};
      for (const stage of MEMORY_STAGES) {
        const note = inAppNote(stage, rows, book.inApp);
        if (note) inAppNotes[stage] = note;
      }

      const { records: stored, damaged } = records();
      const folded = foldRules(stored);
      const judged = judgments(book);
      problems.push(...judged.problems);
      return {
        servedAt: now().toISOString(),
        stages: [...MEMORY_STAGES],
        kinds: KINDS.map((k) => [...k]),
        totals: { paragraphs: allIds.length, inApp: inAppIds.length, left: allIds.length - inAppIds.length },
        chapters, cards, paragraphs, inAppNotes,
        rules: folded.rules.map(({ id, recordedAt, text, stages, by, note, judgment, settles }) =>
          ({ id, recordedAt, text, stages, by, note, ...(judgment ? { judgment } : {}), ...(settles ? { settles } : {}) })),
        judgments: buildJudgments(book, judged.good, folded.rules),
        damagedLines: damaged + folded.bad,
        problems,
      };
    },

    /** The owner's rules in force, without the book, cards or judgments; each names who recorded it, and its judgment and the place it settles when it has them. */
    rules() {
      return foldRules(records().records).rules.map(({ id, recordedAt, text, by, judgment, settles }) =>
        ({ id, recordedAt, text, by, ...(judgment ? { judgment } : {}), ...(settles ? { settles } : {}) }));
    },

    /** The rule under `id`, voided or not; null when there is none. */
    ruleById(id) {
      const record = foldRules(records().records).byId.get(id);
      return record?.kind === "rule" ? record : null;
    },

    /** What was recorded under an operation's id, a rule or a void; null when nothing was. */
    byOpId(opId) {
      return foldRules(records().records).byOp.get(opId) ?? null;
    },

    /**
     * Whether recordRule would take this rule once the rules `voided` are voided: throws
     * what it would throw, and writes nothing.
     */
    tryRule(input, { voided = [] } = {}) {
      const after = voided.map((targetId) => ({ kind: "void", id: `try-${targetId}`, opId: `try-${targetId}`, recordedAt: "", targetId }));
      planRule([...records().records, ...after], input, clock(), targets());
    },

    recordRule(input) {
      const plan = planRule(records().records, input, clock(), targets());
      if (!plan.duplicate) store.appendLine(RULES_FILE, plan.record);
      return plan;
    },

    voidRule(id, { opId } = {}) {
      const plan = planVoid(records().records, id, { opId }, clock());
      if (!plan.duplicate) store.appendLine(RULES_FILE, plan.record);
      return plan;
    },
  };
}

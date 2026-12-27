// What the owner says of the rule the model drafted from an example: record it
// ("rule"), record it in the owner's own words ("edited"), or keep the example
// alone ("only"); and which of the old rules it goes against are voided.
//
// Two files are written (the memory's, then the examples'), so it can stop half
// way. Every step in the memory has an opId worked out from the example (not
// from the request): sent again, whatever it then says, a step on record is
// taken as it stands and only what is missing is done. The example's "settled"
// record comes last and says it is over.
import { createHash } from "node:crypto";
import { beijing } from "./exchange-rules.mjs";
import { isDirty } from "./line-answerer.mjs";
import { MAX_TEXT } from "./memory-rules.mjs";
import { LedgerError } from "./trades-ledger.mjs";

const JUDGMENT = "who-leads";
const CHOICES = ["rule", "edited", "only"];
/** The most characters of the owner's own words, a reason or a rule. */
export const MAX_OWNER_WORDS = 200;
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });

/**
 * What is wrong with words the owner typed for the model to read, or null.
 * `empty`, `what` (its name) and `dirty` (what a link or a paragraph number does) are for the page.
 */
export function wordsProblem(text, { empty, what, dirty }) {
  if (typeof text !== "string" || text.trim() === "") return empty;
  if ([...graphemes.segment(text.trim())].length > MAX_OWNER_WORDS) return `${what}最多 ${MAX_OWNER_WORDS} 个字。`;
  if (isDirty(text) || /https?:|www\./i.test(text)) return `${what}里不要写段落号或链接，${dirty}`;
  return null;
}

/** The opId of one step of settling an example, the same each time: a sha256 in a UUID's form. */
export function stepId(exampleId, step, ruleId = "") {
  const hex = createHash("sha256").update([exampleId, step, ruleId].join("\n")).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

/** The rule recorded from the example, voided since or not; null when there is none. */
export const ruleOfExample = (memory, exampleId) => memory.byOpId(stepId(exampleId, "rule"));

// Why the example has nothing to settle, or null.
function exampleProblem({ example, lesson, book }) {
  if (book.isVoid(example.id)) return "这条例子已经撤了，刷新页面后再试。";
  if (!book.inUse(example.lineId).some((x) => x.id === example.id)) return "这只票你后来又教过，以后来那条为准，刷新页面后再试。";
  if (lesson === null) return "模型还没把这条例子写成规矩，等它判完再定。";
  return lesson.text === null || lesson.same !== null ? "这条例子没有要你定的规矩，刷新页面后再看。" : null;
}

function requestProblem({ choice, text, voids, lesson, memory }) {
  if (!CHOICES.includes(choice)) return "先选一个：记下、改几个字再记，或者只管这一只。";
  if (choice === "only") return text === undefined && voids === undefined ? null : "只管这一只，就不记规矩，也不作废旧的。";
  if (choice === "rule" && text !== undefined) return "改过字的，要选改几个字再记。";
  if (choice === "edited") {
    const problem = wordsProblem(text, { empty: "写一句规矩。", what: "规矩", dirty: "写了模型就看不到这条。" });
    if (problem) return problem;
    // The memory counts otherwise (an emoji can be several there), and must not refuse it once the old ones are voided.
    if ([...text.trim()].length > MAX_TEXT) return "这句太长，记忆栏放不下，改短一点。";
  }
  if (voids === undefined) return null;
  if (!Array.isArray(voids) || !voids.every((id) => lesson.against.includes(id))) return "要作废的只能是列出来的那几条，刷新页面后再试。";
  return voids.every((id) => memory.ruleById(id)) ? null : "要作废的那条规矩找不到了，刷新页面后再试。";
}

// One already voided, here or on the 记忆 tab, is done.
function voidOld(memory, exampleId, ruleId) {
  try {
    memory.voidRule(ruleId, { opId: stepId(exampleId, "void", ruleId) });
  } catch (error) {
    if (error?.code !== "ALREADY_VOIDED") throw error;
  }
}

const notAccepted = () => Object.assign(new Error("这条规矩现在记不进记忆栏，这次什么都没改，过一会儿再点一次。"), { httpStatus: 503, code: "RULE_NOT_ACCEPTED" });

function taughtOn(example) {
  try {
    return beijing(new Date(example.at)).date.slice(5);
  } catch {
    throw new RangeError("这条例子记的时间读不出来，写不成规矩，这次什么都没改。撤掉它，重新教一次。");
  }
}

// The new rule whole, as the memory will take it once `gone` are voided, or a
// throw: asked before any of them is, for a void cannot be taken back. It takes
// the place of the first of them that settled one of this judgment no rule
// left in force holds: a rule holds one place only.
function newRule(memory, example, words, edited, gone) {
  const rule = {
    opId: stepId(example.id, "rule"), text: words, by: "owner", judgment: JUDGMENT,
    note: `${taughtOn(example)} 教${example.name}时定的，模型起草${edited ? "，你改过字" : ""}`,
  };
  const taken = new Set(memory.rules().filter((x) => x.judgment === JUDGMENT && !gone.includes(x.id)).map((x) => x.settles));
  const settles = gone.map((id) => memory.ruleById(id)).find((x) => x?.judgment === JUDGMENT && x.settles && !taken.has(x.settles))?.settles;
  // Without the place too: the judgment may no longer have it, and then there is nothing to hand on.
  for (const input of settles ? [{ ...rule, settles }, rule] : [rule]) {
    try {
      memory.tryRule(input, { voided: gone });
      return input;
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
    }
  }
  throw notAccepted();
}

/**
 * Settle the rule drafted from `example` (its `lesson`). Settled before: what
 * was settled, whatever is sent now. All of it is checked before anything is written.
 * What an earlier try recorded stands: its rule, with the words it had, and its
 * voids, besides those asked for now.
 * @returns {{ settled: object, rule: { id, text }|null, duplicate: boolean }}
 * @throws {RangeError} for the page; else an Error with httpStatus and code (503 RULE_NOT_ACCEPTED: the memory would not take the rule now)
 */
export function settleExample({ example, lesson, choice, text, voids, memory, book }) {
  const shown = (rule) => (rule ? { id: rule.id, text: rule.text } : null);
  const earlier = book.settledOf(example.id);
  if (earlier) return { settled: earlier, rule: earlier.ruleId === null ? null : shown(memory.ruleById(earlier.ruleId)), duplicate: true };
  const problem = exampleProblem({ example, lesson, book }) ?? requestProblem({ choice, text, voids, lesson, memory });
  if (problem) throw new RangeError(problem);

  const asked = new Set(voids);
  const gone = [...new Set(lesson.against)].filter((id) => asked.has(id) || memory.byOpId(stepId(example.id, "void", id)) !== null);
  const draft = lesson.text.trim();
  let rule = ruleOfExample(memory, example.id);
  const words = choice === "edited" ? text.trim() : draft;
  const input = rule === null && choice !== "only" ? newRule(memory, example, words, words !== draft, gone) : null;
  for (const id of gone) voidOld(memory, example.id, id);
  if (input) rule = memory.recordRule(input).record;
  const settled = book.settle({
    exampleId: example.id, ruleId: rule?.id ?? null, voided: gone,
    choice: rule === null ? "only" : rule.text === draft ? "rule" : "edited",
  });
  return { settled, rule: shown(rule), duplicate: false };
}

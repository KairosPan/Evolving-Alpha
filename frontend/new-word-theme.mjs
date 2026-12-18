// The theme a new word after the close gets once the model made a line of it
// (稿子 2026-12-17《收盘后认新题材》第六节, 第三段). Since 2026-12-18 the owner
// has it made like any line's: not on the word's evening, but the day the
// line is on the main tier (the main line or a branch line, line-stages.mjs),
// by the rules (line-themes.mjs planThemeSync, whose `themeOf` the lines
// service points here for a new word's line). Pure.
//
// The theme is the line's theme of that day (`theme`, themeForLine's: its
// limit-ups that day, 领涨 and 同题材观察, its sources); what the word adds:
// its keywords (the word, and the round's other tags for the line, that are
// keywords at all) and a note beginning "<day> 盘中自动加的：" (or 收盘后),
// saying where the word came from and that nobody checked it. The body of the
// 开盘啦 reasons is never quoted, only their heads.
import { holderMembers } from "./new-word-candidates.mjs";
import { NEW_WORD_ROLE_RE } from "./line-themes.mjs";

export { NEW_WORD_ROLE_RE };

const MAX_WORDS = 6;

const isText = (value) => typeof value === "string" && value !== "";
// A theme keyword: 2 to 8 characters, no space or plus (themes-service.mjs).
const isKeyword = (word) => isText(word) && word === word.trim() && [...word].length >= 2 && [...word].length <= 8 && !/[\s+]/.test(word);

// Where the word came from, by the day's run entry: which source held it, how many, whose; the 开盘啦 heads.
function sourceOf(word, wordDay, entry) {
  const md = String(wordDay).slice(5);
  if (!entry) return `${md} 的盘后新词“${word}”`;
  const held = Array.isArray(entry.holders) ? entry.holders : [];
  const kplNames = held.filter((h) => Array.isArray(h?.from) && h.from.includes("kpl")).map((h) => h.name);
  const onlyKpl = held.filter((h) => Array.isArray(h?.from) && h.from.includes("kpl") && !h.from.includes("ths")).map((h) => h.name);
  const kpl = Number.isSafeInteger(entry.kpl) ? entry.kpl : kplNames.length;
  const ths = Number.isSafeInteger(entry.ths) ? entry.ths : held.filter((h) => h?.from?.includes?.("ths")).length;
  const heads = [...new Set(holderMembers(held, []).map((m) => m.kplHead).filter(isText))];
  return [
    `${md} 的盘后新词，开盘啦口径的涨停原因里 ${kpl} 家带“${word}”${kplNames.length ? `（${kplNames.join("、")}）` : ""}，同花顺口径 ${ths} 家`,
    ...(ths > 0 && onlyKpl.length ? [`只在开盘啦口径带的：${onlyKpl.join("、")}`] : []),
    ...(heads.length ? [`开盘啦口径的题材头：${heads.map((h) => `“${h}”`).join("")}`] : []),
  ].join("；");
}

/**
 * @param {{ theme: object, date: string, phase: "盘中"|"收盘后", wordDay: string, word: string,
 *   line: { catalyst?: string }, entry?: { kpl?: number, ths?: number, holders: object[] }|null, tags?: string[] }} input
 *   `theme` the line's theme of `date` as the rules make any line's; `entry` the word's entry of its day's run (null when it cannot be read)
 * @returns {object} the theme with the word's note and keywords
 */
export function newWordTheme({ theme, date, phase, wordDay, word, line, entry = null, tags = [] }) {
  const catalyst = isText(line?.catalyst) ? line.catalyst.trim().replace(/[。.]+$/, "") : "";
  const words = [...new Set([word, ...(Array.isArray(tags) ? tags : [])].filter(isKeyword))].slice(0, MAX_WORDS);
  return {
    ...theme,
    description: `${date} ${phase}自动加的：${catalyst ? `${catalyst}。` : ""}出处：${sourceOf(word, wordDay, entry)}；原因是别人写的，没核实。`,
    ...(words.length ? { reasonWords: words } : {}),
  };
}

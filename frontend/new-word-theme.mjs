// The theme a new word after the close gets once the model made a line of it
// (稿子 2026-12-17《收盘后认新题材》第六节, 第三段). Pure: the caller (the
// lines service) passes the line, the word's entry of the day's run
// (new-words.jsonl), the day's pool and the tags the model bound to the line
// in the same round; it checks the room and writes the theme.
//
// Up to four leaders, all 领涨 (龙头 is the owner's to give); the rest follow
// with a dated fact for a role ("12-16 首板，开盘啦口径带 JEPA，没核实": it
// begins with a number, so it is never read as an identity, and the rules
// count it as their own, NEW_WORD_ROLE_RE). The note begins "<day> 收盘后自动加的："
// and says where the word came from and that nobody checked it; the body of
// the 开盘啦 reasons is never quoted, only their heads.
import { holderMembers } from "./new-word-candidates.mjs";
import { isSectorStockSymbol } from "./core-sector-service.mjs";
import { NEW_WORD_ROLE_RE, themeIdOf } from "./line-themes.mjs";

export { NEW_WORD_ROLE_RE };

const MAX_CORES = 4;
const MAX_FOLLOWERS = 20;
const MAX_NAME = 12;
const MAX_WORDS = 6;
const LEADER_ROLE = "领涨";
const UNIVERSE_NOTE = "名单是盘后新词带着的涨停股，由 agent 按涨停原因加的，没核实；改动都记在复盘栏的“agent 改了什么”里。";

const isText = (value) => typeof value === "string" && value !== "";
const isHttps = (url) => {
  try { return new URL(url).protocol === "https:"; } catch { return false; }
};
// A theme keyword: 2 to 8 characters, no space or plus (themes-service.mjs).
const isKeyword = (word) => isText(word) && word === word.trim() && [...word].length >= 2 && [...word].length <= 8 && !/[\s+]/.test(word);
const board = (streak) => (Number.isSafeInteger(streak) && streak > 1 ? `${streak} 板` : "首板");
const sourceWords = (from) => (from.includes("kpl") && from.includes("ths") ? "两个口径都" : from.includes("ths") ? "同花顺口径" : "开盘啦口径");

/**
 * @param {{ day: string, line: { id: string, name: string, catalyst?: string, links?: object[] },
 *   entry: { word: string, kpl?: number, ths?: number, holders: object[] }, pool?: object[], tags?: string[], poolSource: object }} input
 * @returns {object|null} the whole theme, or null when fewer than two stocks can go on it
 */
export function newWordTheme({ day, line, entry, pool = [], tags = [], poolSource }) {
  const word = entry.word;
  const members = holderMembers(entry.holders, pool).filter((m) => isSectorStockSymbol(m.symbol));
  if (members.length < 2) return null;
  const md = String(day).slice(5);
  const cores = members.slice(0, MAX_CORES).map((m) => ({ symbol: m.symbol, name: m.name, role: LEADER_ROLE }));
  const followers = members.slice(MAX_CORES, MAX_CORES + MAX_FOLLOWERS)
    .map((m) => ({ symbol: m.symbol, name: m.name, role: `${md} ${board(m.streak)}，${sourceWords(m.from)}带 ${word}，没核实` }));
  const held = (Array.isArray(entry.holders) ? entry.holders : []);
  const kplNames = held.filter((h) => Array.isArray(h?.from) && h.from.includes("kpl")).map((h) => h.name);
  const onlyKpl = held.filter((h) => Array.isArray(h?.from) && h.from.includes("kpl") && !h.from.includes("ths")).map((h) => h.name);
  const kpl = Number.isSafeInteger(entry.kpl) ? entry.kpl : kplNames.length;
  const ths = Number.isSafeInteger(entry.ths) ? entry.ths : held.filter((h) => h?.from?.includes?.("ths")).length;
  const heads = [...new Set(members.map((m) => m.kplHead).filter(isText))];
  const catalyst = isText(line.catalyst) ? line.catalyst.trim().replace(/[。.]+$/, "") : "";
  const source = [
    `开盘啦口径的涨停原因里 ${kpl} 家带“${word}”${kplNames.length ? `（${kplNames.join("、")}）` : ""}，同花顺口径 ${ths} 家`,
    ...(ths > 0 && onlyKpl.length ? [`只在开盘啦口径带的：${onlyKpl.join("、")}`] : []),
    ...(heads.length ? [`开盘啦口径的题材头：${heads.map((h) => `“${h}”`).join("")}`] : []),
  ].join("；");
  const words = [...new Set([word, ...(Array.isArray(tags) ? tags : [])].filter(isKeyword))].slice(0, MAX_WORDS);
  return {
    id: themeIdOf(line.id),
    name: [...line.name].slice(0, MAX_NAME).join(""),
    description: `${day} 收盘后自动加的：${catalyst ? `${catalyst}。` : ""}出处：${source}；原因是别人写的，没核实。`,
    index: null,
    cores,
    followers,
    universeNote: UNIVERSE_NOTE,
    sources: [poolSource, ...(Array.isArray(line.links) ? line.links : []).filter((l) => isHttps(l?.url) && isText(l.label)).map((l) => ({ label: l.label, url: l.url }))],
    ...(words.length ? { reasonWords: words } : {}),
  };
}

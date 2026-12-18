// The new words after the close as candidates for the closing round's naming
// (稿子 2026-12-17《收盘后认新题材》第五节, 第二段). Pure: the caller passes
// the day's run of the new-word rule (new-words.jsonl, the last one before the
// morning's), the runs of the two trading days before, the theme list, the
// lines ledger state and the day's pool.
//
// A candidate has the shape of a regular one (line-groups.mjs groupByLines)
// plus `newWord`: what the model is told about it, and the 开盘啦 reasons it
// reads as numbered messages (line-naming.mjs). Only the words still waiting
// for the model, or likely another line's new spelling, are handed: one on the
// list, on a line, made generic, undone by the owner or handed over anyway by
// the regular channel is not (new-words.mjs destinationOf). Today's words
// first, then those of the two days before still without a place and still
// held today; NEW_WORD_MAX a day.
import { destinationOf } from "./new-words.mjs";
import { tagKey } from "./line-ledger.mjs";

export const NEW_WORD_MAX = 3;
export const KPL_QUOTES = 4;
export const KPL_SOURCE = "开盘啦口径涨停原因（经 zzshare，别人写的，没核实）";
const MAX_MEMBERS = 8;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const isText = (value) => typeof value === "string" && value !== "";

/** A run's id: its own, else (a run kept before runs had one) the time it was written. */
export const recordIdOf = (record) => (isText(record?.id) ? record.id : String(record?.at ?? ""));

// A six-digit code as a workbench symbol: the pool's, else by its first digit.
function symbolOf(code, byCode) {
  const found = byCode.get(code);
  if (found) return found;
  if (/^6\d{5}$/.test(code)) return `sh${code}`;
  if (/^[03]\d{5}$/.test(code)) return `sz${code}`;
  return null;
}
const headOf = (quote) => (isText(quote) ? quote.split(/[;；]/)[0].trim() : null);
// The higher board first, then the earlier first seal.
const order = (a, b) => (b.streak ?? 1) - (a.streak ?? 1) || (a.firstSealTime ?? Infinity) - (b.firstSealTime ?? Infinity);

/**
 * The holders of a word as members, Shanghai and Shenzhen only, the higher
 * board first, then the earlier first seal: { symbol, name, streak,
 * firstSealTime, reasons (Tonghuashun tags), kplHead, from }. `quotesFrom`:
 * the holders whose quotes and tags stand (the day the word was found).
 */
export function holderMembers(holders, pool = [], quotesFrom = holders) {
  const bySymbol = new Map(list(pool).filter((stock) => isText(stock?.symbol)).map((stock) => [stock.symbol, stock]));
  const byCode = new Map([...bySymbol.keys()].map((symbol) => [symbol.replace(/^[a-z]{2}/, ""), symbol]));
  const quoteOf = new Map(list(quotesFrom).filter((h) => isText(h?.quote)).map((h) => [h.code, h.quote]));
  const tagsOf = new Map(list(quotesFrom).map((h) => [h?.code, list(h?.tags)]));
  return list(holders).filter((h) => h?.bj !== true && isText(h?.code)).map((h) => {
    const symbol = symbolOf(h.code, byCode);
    const stock = symbol ? bySymbol.get(symbol) : null;
    const tags = list(h.tags ?? tagsOf.get(h.code));
    return symbol && {
      symbol, name: isText(h.name) ? h.name : stock?.name ?? h.code,
      streak: Number.isSafeInteger(stock?.streak) ? stock.streak : 1,
      firstSealTime: Number.isFinite(stock?.firstSealTime) ? stock.firstSealTime : null,
      reasons: tags.length ? [...tags] : list(stock?.reasons).filter(isText),
      kplHead: headOf(quoteOf.get(h.code)),
      from: list(h.from).filter(isText),
    };
  }).filter(Boolean).sort(order);
}

/**
 * @param {object} input
 * @param {object} input.record the day's run (new-words.jsonl)
 * @param {{ date: string, record: object }[]} [input.earlier] the runs of the two trading days before
 * @param {object[]} [input.themes] the theme list
 * @param {object} input.state the lines ledger state
 * @param {object[]} [input.pool] the day's pool ({ symbol, name, streak, firstSealTime, reasons })
 * @returns {object[]} NEW_WORD_MAX candidates at most
 */
export function newWordCandidates({ record, earlier = [], themes = [], state, pool = [] }) {
  const result = isObject(record?.result) ? record.result : {};
  const entries = list(result.words).filter((entry) => isText(entry?.word)).map((entry) => ({ entry, holders: list(entry.holders), quotesFrom: list(entry.holders), earlierFrom: null }));
  for (const item of list(result.earlier)) {
    if (!isText(item?.word) || !list(item.holders).length) continue;
    const then = list(earlier).find((e) => e?.date === item.date)?.record;
    const original = list(then?.result?.words).find((entry) => entry?.word === item.word);
    if (!original) continue;
    entries.push({ entry: { ...original, kpl: item.kpl, ths: item.ths, regular: false }, holders: list(item.holders), quotesFrom: list(original.holders), earlierFrom: item.date, at: then?.kplAt ?? null });
  }
  const out = [];
  const seen = new Set();
  for (const { entry, holders, quotesFrom, earlierFrom, at = record?.kplAt ?? null } of entries) {
    if (out.length >= NEW_WORD_MAX) break;
    const key = tagKey(entry.word);
    if (seen.has(key)) continue;
    const where = destinationOf({ ...entry, holders: holders.map((h) => ({ ...h, tags: h.tags ?? quotesFrom.find((q) => q.code === h.code)?.tags ?? [] })) }, { themes, state });
    if (where.kind !== "waiting" && where.kind !== "likely") continue;
    const quoteOf = new Map(quotesFrom.filter((h) => isText(h?.quote)).map((h) => [h.code, h.quote]));
    const members = holderMembers(holders, pool, quotesFrom).map(({ from, ...member }) => member);
    if (!members.length) continue;
    seen.add(key);
    const quotes = members.filter((m) => quoteOf.has(m.symbol.replace(/^[a-z]{2}/, ""))).slice(0, KPL_QUOTES)
      .map((m) => ({ name: m.name, text: quoteOf.get(m.symbol.replace(/^[a-z]{2}/, "")) }));
    const shown = members.slice(0, MAX_MEMBERS);
    out.push({
      key: `word:${key}`, lineId: null, name: entry.word, tag: entry.word, candidate: true,
      limitUpCount: holders.length, leader: shown[0], members: shown,
      newWord: {
        word: entry.word, merged: list(entry.merged).filter(isText), kpl: Number(entry.kpl) || 0, ths: Number(entry.ths) || 0,
        likely: where.kind === "likely" ? where.name : null, earlierFrom, record: recordIdOf(record), at, quotes,
      },
    });
  }
  return out;
}

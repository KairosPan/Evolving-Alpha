// The new-word rule, version 1 (稿子 2026-12-17《收盘后认新题材》第三节). After a
// trading day's close: the words that none of the last 20 trading days'
// limit-up reasons used, in either source (开盘啦口径 via zzshare, and
// Tonghuashun's), and that at least two of today's limit-ups carry. A pure
// function: same input, same answer; every record says which version made it,
// and a change of rule never rewrites an old record.
//
// What a word is (nothing else of a sentence is cut into words):
// - in a head (开盘啦: before the first ";", Tonghuashun: the whole reason),
//   each "+" part with its brackets taken off and "概念"/"概念股" off its tail;
//   inside the brackets, an "XX概念" gives XX, and an English word counts;
// - in a 开盘啦 body: English words (a letter first, letters and digits, parts
//   joined by "-" are one word; at least 3 characters without the hyphens; two
//   capitals, or a capital and a digit), and the 2 to 6 Han characters or the
//   English word right before "概念".
// Seen before: English by the whole word (a letter or digit next to it makes
// another word; a hyphen is a break), Han by containing.
import { tagKey, lineOf, wordIn } from "./line-ledger.mjs";
import { isBeijingCode, normalizeReason } from "./kpl-reasons.mjs";
import { previousTradingDates } from "./market-calendar.mjs";

export const RULE_VERSION = "v1";
export const HISTORY_DAYS = 20;
const PAGE_MAX = 8;
// A day with this many limit-ups wants three holders, not two.
const BUSY_DAY = 150;
// What the closing round hands the model on its own (line-service.mjs CLOSE_MIN_LIMIT_UPS).
const REGULAR_MIN = 3;
const QUOTE_MAX = 160;

/** Company matters, not themes: a word containing one of these is not counted. */
export const COMPANY_WORDS = Object.freeze(["回购", "增持", "减持", "股权激励", "员工持股", "补助", "业绩", "预增", "扭亏", "年报", "季报", "半年报",
  "分红", "送转", "摘帽", "撤销风险警示", "风险警示", "退市", "重组", "并购", "收购", "资产注入", "借壳", "控制权", "实控人", "实际控制人", "股权转让",
  "定增", "非公开", "中标", "签约", "合同", "举牌", "更名", "国资", "央企", "国企", "混改", "参股", "控股", "持股", "子公司", "投资者关系",
  "互动", "公告", "澄清", "异常波动", "解禁", "质押", "诉讼", "立案", "问询", "次新", "上市", "首发", "可转债", "破产", "重整"]);
/** Common abbreviations and units (upper case): never new words. */
export const STOP_LATIN = new Set(["AI", "IPO", "ETF", "CEO", "CFO", "CTO", "GDP", "CPI", "PPI", "PMI", "ST", "USD", "RMB", "GW", "MW", "KW",
  "GWH", "MWH", "KWH", "TWH", "KV", "NM", "MM", "TB", "GB", "MB", "MHZ", "GHZ", "Q1", "Q2", "Q3", "Q4", "H1", "H2", "YOY", "QOQ", "LTD",
  "INC", "LLC", "CO", "PLUS", "PRO", "MAX"]);
const VAGUE = new Set(["相关", "热门", "题材", "其他"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fold = (text) => String(text).toUpperCase();
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isLatin = (word) => /^[A-Za-z0-9-]+$/.test(word) && /[A-Za-z]/.test(word);
const chars = (word) => [...word].length;

const LATIN = /[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g;
const upperish = (token) => (token.match(/[A-Z]/g) ?? []).length >= 2 || (/[A-Z]/.test(token) && /\d/.test(token));
function latinWords(text) {
  const out = [];
  for (const [token] of text.matchAll(LATIN)) if (token.replace(/-/g, "").length >= 3 && upperish(token)) out.push(token);
  return out;
}
const CONCEPT = /([A-Za-z][A-Za-z0-9-]{1,19}|[一-鿿]{2,6})概念股?/g;
const LEAD = /^(的|对|为|是|及|与|和|等|相关|属于|涉及|具备|拥有|布局|热门|其他|多个|该)+/;
function conceptWords(text) {
  const out = [];
  for (const match of text.matchAll(CONCEPT)) {
    const word = match[1].replace(LEAD, "");
    if (chars(word) >= 2 && !VAGUE.has(word)) out.push(word);
  }
  return out;
}
const uniq = (list) => [...new Set(list)];
const BRACKETS = /[(（]([^)）]*)[)）]/g;

/** The words of a head, in order, each once. */
export function headWords(head) {
  const out = [];
  for (const part of String(head ?? "").split(/[+＋]/)) {
    const piece = part.trim();
    if (!piece) continue;
    const base = piece.replace(BRACKETS, "").trim().replace(/概念股?$/, "");
    if (chars(base) >= 2) out.push(base);
    for (const [, inner] of piece.matchAll(BRACKETS)) out.push(...conceptWords(inner), ...latinWords(inner));
  }
  return uniq(out);
}

/** The words of a 开盘啦 body: English words and "XX概念". */
export const bodyWords = (body) => uniq([...latinWords(String(body ?? "")), ...conceptWords(String(body ?? ""))]);

/** Whether `word` is in `text`: English as a whole word, Han by containing (line-ledger.mjs wordIn). */
export const appears = wordIn;

function counted(word, genericKeys) {
  if (isLatin(word) ? word.replace(/-/g, "").length < 3 : chars(word) < 2) return false;
  if (STOP_LATIN.has(fold(word))) return false;
  if (COMPANY_WORDS.some((matter) => word.includes(matter))) return false;
  return !genericKeys.has(tagKey(word));
}

// What of a 开盘啦 reason to show beside a word: its head, and the clause of
// the body that first mentions the word (from the comma or stop before it to
// the end of its sentence), cut to QUOTE_MAX characters.
function quoteOf(row, words) {
  if (!row.body) return null;
  const word = words.find((w) => appears(w, row.body));
  if (!word) return null;
  const at = isLatin(word)
    ? fold(row.body).search(new RegExp(`(?<![A-Za-z0-9])${esc(fold(word))}(?![A-Za-z0-9])`))
    : fold(row.body).indexOf(fold(word));
  const before = row.body.slice(0, at);
  const from = Math.max(...[",", "，", "。", ";", "；", "\n"].map((mark) => before.lastIndexOf(mark))) + 1;
  const rest = row.body.slice(at);
  const stop = rest.search(/[。\n]/);
  const to = stop < 0 ? row.body.length : at + stop + (rest[stop] === "。" ? 1 : 0);
  const text = `${row.head};${from > 0 ? "……" : ""}${row.body.slice(from, to).trim()}`;
  return chars(text) > QUOTE_MAX ? `${[...text].slice(0, QUOTE_MAX - 1).join("")}…` : text;
}

const thsTags = (row) => String(row?.main ?? "").split(/[+＋]/).map((tag) => tag.normalize("NFKC").replace(/\s+/gu, "")).filter(Boolean);

/**
 * @param {object} input
 * @param {string} input.date
 * @param {{ kpl: object[]|null, ths: object[]|null }} input.today each a list
 *   of { code, name, bj, versions, main, head, body, streak?, firstSeal? }, null when not had
 * @param {{ kpl: { days, texts }, ths: { days, texts } }} input.history every
 *   text (every version) of the 20 trading days before, and how many of them each source has
 * @param {number} input.total the day's limit-up count
 * @param {string[]} [input.generic] the ledger's generic tags
 * @param {{ date, word, merged }[]} [input.earlier] words reported on the trading days before
 */
export function findNewWords({ date, today, history, total = 0, generic = [], earlier = [] }) {
  const sources = {};
  for (const name of ["kpl", "ths"]) {
    const rows = Array.isArray(today?.[name]) ? today[name] : null;
    const days = Number.isSafeInteger(history?.[name]?.days) ? history[name].days : 0;
    const why = rows === null ? "down" : rows.length === 0 ? "empty" : days < HISTORY_DAYS ? "history" : null;
    sources[name] = { used: why === null, stocks: rows ? rows.length : null, historyDays: days, ...(why ? { why } : {}) };
  }
  const rowsOf = (name) => (sources[name].used ? today[name] : []);
  const rows = [...rowsOf("kpl").map((row) => ({ ...row, src: "kpl" })), ...rowsOf("ths").map((row) => ({ ...row, src: "ths" }))];
  // Today's Tonghuashun rows, by code: streaks, first seals and tags for whoever holds a word.
  const thsByCode = new Map((Array.isArray(today?.ths) ? today.ths : []).map((row) => [row.code, row]));
  const result = { version: RULE_VERSION, date, total, sources, words: [], earlier: [] };

  // Who among today's rows (both sources, whether or not used for words) holds a word, by main version.
  const allRows = [...(Array.isArray(today?.kpl) ? today.kpl.map((row) => ({ ...row, src: "kpl" })) : []),
    ...(Array.isArray(today?.ths) ? today.ths.map((row) => ({ ...row, src: "ths" })) : [])];
  const holdersOf = (words, among) => {
    const holders = new Map();
    for (const row of among) {
      if (!words.some((word) => appears(word, row.main))) continue;
      const holder = holders.get(row.code) ?? { code: row.code, name: row.name, bj: row.bj === true, from: [], quote: null };
      // A side that knows the stock only by its code takes the other side's name.
      if (holder.name === row.code && row.name && row.name !== row.code) holder.name = row.name;
      if (!holder.from.includes(row.src)) holder.from.push(row.src);
      if (row.src === "kpl" && !holder.quote) holder.quote = quoteOf(row, words);
      holders.set(row.code, holder);
    }
    return [...holders.values()];
  };
  const countBy = (holders, src) => holders.filter((holder) => holder.from.includes(src)).length;

  const earlierWords = new Set();
  for (const item of Array.isArray(earlier) ? earlier : []) {
    if (!isObject(item) || typeof item.word !== "string" || earlierWords.has(item.word)) continue;
    earlierWords.add(item.word);
    const holders = holdersOf([item.word, ...(Array.isArray(item.merged) ? item.merged : [])], allRows);
    if (holders.length) result.earlier.push({ word: item.word, date: item.date ?? null, kpl: countBy(holders, "kpl"), ths: countBy(holders, "ths"), holders: holders.map(({ code, name, from }) => ({ code, name, from })) });
  }

  if (!sources.kpl.used && !sources.ths.used) {
    result.reason = sources.kpl.why === "history" && sources.ths.why === "history" ? "history" : "down";
    return result;
  }
  const genericKeys = new Set((Array.isArray(generic) ? generic : []).map(tagKey));
  const past = [...(history?.kpl?.texts ?? []), ...(history?.ths?.texts ?? [])].filter((text) => typeof text === "string").join("\n");
  const fromHead = new Set();
  const candidates = [];
  for (const row of rows) {
    const head = headWords(row.head);
    head.forEach((word) => fromHead.add(word));
    for (const word of [...head, ...latinWords(row.head), ...(row.body ? bodyWords(row.body) : [])])
      if (!candidates.includes(word)) candidates.push(word);
  }
  const need = total >= BUSY_DAY ? 3 : 2;
  const found = [];
  for (const word of candidates) {
    if (!counted(word, genericKeys) || appears(word, past)) continue;
    const holders = holdersOf([word], rows);
    if (holders.some((holder) => fold(holder.name).includes(fold(word)))) continue;
    if (holders.length < need || holders.every((holder) => holder.bj)) continue;
    found.push({ word, holders });
  }
  // One entry for words held by (more than) half the same stocks.
  found.sort((a, b) => b.holders.length - a.holders.length);
  const groups = [];
  for (const item of found) {
    const codes = item.holders.map((holder) => holder.code);
    const group = groups.find((g) => {
      const shared = codes.filter((code) => g.codes.has(code)).length;
      return shared / new Set([...g.codes, ...codes]).size >= 0.5;
    });
    if (group) { group.items.push(item); codes.forEach((code) => group.codes.add(code)); }
    else groups.push({ items: [item], codes: new Set(codes) });
  }
  const better = (a, b) => b.holders.length - a.holders.length ||
    Number(fromHead.has(b.word)) - Number(fromHead.has(a.word)) || chars(a.word) - chars(b.word);
  for (const group of groups) {
    const named = [...group.items].sort(better)[0];
    const words = [named.word, ...group.items.filter((item) => item !== named).map((item) => item.word)];
    const holders = holdersOf(words, rows).map((holder) => ({ ...holder, tags: thsTags(thsByCode.get(holder.code)) }));
    const regular = words.some((word) => {
      const key = tagKey(word);
      return (Array.isArray(today?.ths) ? today.ths : []).filter((row) => thsTags(row).some((tag) => tagKey(tag) === key)).length >= REGULAR_MIN;
    });
    const streaks = holders.map((holder) => thsByCode.get(holder.code)?.streak ?? 1);
    const seals = holders.map((holder) => thsByCode.get(holder.code)?.firstSeal ?? Infinity);
    result.words.push({ word: named.word, merged: words.slice(1), head: fromHead.has(named.word), holders, kpl: countBy(holders, "kpl"), ths: countBy(holders, "ths"), regular,
      topStreak: Math.max(...streaks), firstSeal: Math.min(...seals) });
  }
  result.words.sort((a, b) => b.holders.length - a.holders.length || b.topStreak - a.topStreak || a.firstSeal - b.firstSeal);
  for (const item of result.words) { if (!Number.isFinite(item.firstSeal)) item.firstSeal = null; }
  return result;
}

/**
 * A kept Tonghuashun day (role-days.json: { up: { sh600000: { s, f, n, r } },
 * totals, reasons }) as rows for the rule: the whole reason is the head.
 * Null for a day kept without reasons.
 */
export function thsRowsOf(record) {
  if (!isObject(record) || !isObject(record.up) || record.reasons !== true) return null;
  const rows = [];
  for (const [symbol, entry] of Object.entries(record.up)) {
    const reason = typeof entry?.r === "string" ? normalizeReason(entry.r) : "";
    if (!reason) continue;
    const code = symbol.replace(/^[a-z]{2}/, "");
    rows.push({ code, name: typeof entry.n === "string" && entry.n ? entry.n : code, bj: symbol.startsWith("bj") || isBeijingCode(code),
      versions: [reason], main: reason, head: reason, body: "",
      streak: Number.isSafeInteger(entry.s) ? entry.s : 1, firstSeal: Number.isSafeInteger(entry.f) ? entry.f : null });
  }
  return rows;
}

/**
 * The rule run for one day from what is kept: `kplOf(date)` a 开盘啦 day as
 * kplDayOf gives it (null when not had), `thsOf(date)` a Tonghuashun day as
 * role-days keeps it (null when not had). The history is the 20 trading days
 * before `date`; `useKpl: false` leaves the 开盘啦 source out altogether (the
 * fallback, and its replay).
 */
export function newWordsFor({ date, kplOf, thsOf, earlier = [], generic = [], useKpl = true }) {
  const kplDay = useKpl ? kplOf(date) : null;
  const thsRecord = thsOf(date);
  const history = historyFor({ date, kplOf, thsOf, useKpl });
  const kplRows = kplDay?.stocks ?? null;
  const thsRows = thsRowsOf(thsRecord);
  const total = Math.max(kplRows?.length ?? 0, thsRows?.length ?? 0, Number.isSafeInteger(thsRecord?.totals?.up) ? thsRecord.totals.up : 0);
  return findNewWords({ date, today: { kpl: kplRows, ths: thsRows }, history, total, generic, earlier });
}

/** The texts of the 20 trading days before `date`, both sources (newWordsFor's `history`). */
export function historyFor({ date, kplOf, thsOf, useKpl = true }) {
  const history = { kpl: { days: 0, texts: [] }, ths: { days: 0, texts: [] } };
  for (const day of previousTradingDates(date, HISTORY_DAYS)) {
    const pastKpl = useKpl ? kplOf(day) : null;
    if (pastKpl?.stocks?.length) {
      history.kpl.days += 1;
      history.kpl.texts.push(...(pastKpl.texts ?? pastKpl.stocks.flatMap((stock) => stock.versions)));
    }
    const pastThs = thsRowsOf(thsOf(day));
    if (pastThs) {
      history.ths.days += 1;
      for (const row of pastThs) history.ths.texts.push(row.main);
    }
  }
  return history;
}

/**
 * Where an entry stands now, read against the list and the ledger (never
 * kept): listed (a theme's name or keywords), line (its tag bound to a line),
 * fixed (the owner undid its tag), regular (the closing round hands it over
 * anyway), likely (most holders' tags already on one line), else waiting.
 */
export function destinationOf(entry, { themes = [], state = null } = {}) {
  const words = [entry.word, ...(entry.merged ?? [])];
  for (const theme of Array.isArray(themes) ? themes : []) {
    const keys = Array.isArray(theme?.reasonWords) ? theme.reasonWords.filter((w) => typeof w === "string" && w) : [];
    if (words.some((word) => appears(word, String(theme?.name ?? "")) || keys.some((key) => appears(word, key) || appears(key, word))))
      return { kind: "listed", name: theme.name };
  }
  if (state) {
    for (const word of words) {
      const bound = state.tags?.get(tagKey(word));
      const line = bound ? lineOf(state, bound.lineId) : null;
      if (line) return { kind: "line", name: line.name, ...(bound.match === "word" ? { byWord: true } : {}) };
    }
    if (words.some((word) => state.generic?.has(tagKey(word)))) return { kind: "generic" };
    if (words.some((word) => state.fixed?.has(tagKey(word)))) return { kind: "fixed" };
  }
  if (entry.regular === true) return { kind: "regular" };
  if (state) {
    const holders = Array.isArray(entry.holders) ? entry.holders : [];
    const onLine = new Map();
    for (const holder of holders) {
      const lines = new Set((holder.tags ?? []).map((tag) => state.tags?.get(tagKey(tag))).filter(Boolean)
        .map((bound) => lineOf(state, bound.lineId)).filter(Boolean));
      for (const line of lines) onLine.set(line.id, { line, count: (onLine.get(line.id)?.count ?? 0) + 1 });
    }
    const top = [...onLine.values()].sort((a, b) => b.count - a.count)[0];
    if (top && top.count * 2 > holders.length) return { kind: "likely", name: top.line.name };
  }
  return { kind: "waiting" };
}

// The closing round hands three new words at most (new-word-candidates.mjs NEW_WORD_MAX).
const HANDED_MAX = 3;
const isWaiting = (where) => where.kind === "waiting" || where.kind === "likely";
// Where a word stands for the model: `rank` its place among the day's words
// still waiting; `handed` the day's closing round has been made; `due` its
// time (Beijing HH:MM) or null.
function waitingWords(rank, { handed = false, due = null } = {}) {
  if (rank >= HANDED_MAX) return `今天交不下（一天最多交模型 ${HANDED_MAX} 个），之后两个交易日再交`;
  return handed ? "交给模型了，还没认出去向（那一轮没成的会再试，被上限挡住的之后两个交易日再交）" : (due ? `等 ${due} 定稿那一轮交模型认` : "等定稿那一轮交模型认");
}
// A word whose new line found no room for its theme (stage 3; since 2026-12-18
// the theme is made the day the line is on the main tier): `origins` says so.
const roomless = (where, word, context) => {
  const placed = context.origins instanceof Map ? context.origins.get(tagKey(word)) : null;
  return where.kind === "line" && placed?.created === true && typeof placed.noRoom === "string";
};
const spareOf = (context) => (Array.isArray(context.spare) ? context.spare.filter((t) => typeof t?.themeId === "string" && typeof t.name === "string") : []);
const spareText = (spare) => `最久没涨停的 agent 题材：${spare.map((t) => `${t.name}（${typeof t.last === "string" ? `${t.last.slice(5)} 以后没涨停` : "日线本里没见过涨停"}）`).join("、")}`;
// `origins`: the words the model placed (line-service wordOrigins: key -> { created, theme?, noRoom? }).
function destinationWords(where, word, rank = 0, context = {}) {
  const placed = context.origins instanceof Map ? context.origins.get(tagKey(word)) : null;
  switch (where.kind) {
    case "listed": return placed?.theme?.name === where.name ? `模型认成新线，到了主线档加了题材 ${where.name}` : `已在名单（题材 ${where.name}）`;
    case "line":
      if (placed?.created && placed.missed) return `模型认成新线 ${where.name}；名单放不下（${placed.missed}），没加题材；这条线后来并进了别的线，不再补建`;
      if (placed?.created && placed.noRoom) return `模型认成新线 ${where.name}，到了主线档；名单放不下（${placed.noRoom}），没加题材。删一个题材，这条线还在主线档时会补建`;
      if (placed?.theme) return `模型认成新线 ${where.name}，到了主线档加了题材 ${placed.theme.name}`;
      if (placed?.created) return `模型认成新线 ${where.name}，还没到主线档，先不建题材`;
      return placed ? `模型接到线 ${where.name}` : `已有线 ${where.name}`;
    case "generic": return "模型判成泛标签，不成线";
    case "fixed": return "这个词的归属你撤回过";
    case "regular": return "已在常规候选里（同花顺标签够 3 家，收盘那一轮照常交模型）";
    case "likely": return `多半是已有线 ${where.name} 的新说法，${waitingWords(rank, context)}`;
    default: return waitingWords(rank, context);
  }
}

/**
 * The market line's half sentence for a day's run (null without a word):
 * its first three words and where each stands, e.g. "盘后新词：JEPA（3 家，等
 * 20:30 模型认）" or "盘后新词：JEPA → 新线 JEPA·世界模型". Context as newWordsView's.
 */
export function newWordsLine(record, context = {}) {
  const words = Array.isArray(record?.result?.words) ? record.result.words.filter((entry) => typeof entry?.word === "string") : [];
  if (!words.length) return null;
  let rank = 0;
  const parts = words.map((entry) => {
    const where = destinationOf(entry, context);
    const n = Array.isArray(entry.holders) ? entry.holders.length : 0;
    const placed = context.origins instanceof Map ? context.origins.get(tagKey(entry.word)) : null;
    switch (where.kind) {
      case "listed": return placed?.theme?.name === where.name ? `${entry.word} → 新线 ${where.name}，加了题材` : `${entry.word} 已在名单`;
      case "line": {
        if (roomless(where, entry.word, context)) {
          const spare = spareOf(context);
          return `${entry.word} → 新线 ${where.name}（放不下${spare.length ? `；可删 ${spare.map((t) => t.name).join("、")}，在复盘栏点` : ""}）`;
        }
        if (placed?.created && placed.missed) return `${entry.word} → 新线 ${where.name}（放不下，没加题材）`;
        return `${entry.word} → ${placed?.created ? "新线" : "线"} ${where.name}`;
      }
      case "generic": return `${entry.word} → 泛标签`;
      case "fixed": return `${entry.word}（你撤回过）`;
      case "regular": return `${entry.word}（${n} 家，常规候选）`;
      default: {
        const at = rank++;
        if (at >= HANDED_MAX) return `${entry.word}（${n} 家，今天交不下）`;
        return `${entry.word}（${n} 家，${context.handed ? "模型还没认出去向" : `等 ${context.due ? `${context.due} ` : "定稿"}模型认`}）`;
      }
    }
  });
  return `盘后新词：${parts.slice(0, HANDED_MAX).join("、")}${words.length > HANDED_MAX ? `等 ${words.length} 个` : ""}`;
}

const CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const clockOf = (iso) => (Number.isFinite(Date.parse(iso)) ? CLOCK.format(new Date(iso)) : null);

/**
 * The 复盘 tab's lines for a kept run (new-words.jsonl): { date, at, header,
 * notes, items: [{ title, lines }], more, empty, earlier }, words read against
 * the list and the ledger as they are now. Plain text; the page escapes it.
 * `origins` (the words the model placed), `handed` (the day's closing round
 * was made) and `due` (its time, Beijing HH:MM) word where each one stands.
 */
export function newWordsView(record, context = {}) {
  const { themes = [], state = null } = context;
  const result = record?.result ?? {};
  const sources = result.sources ?? {};
  const notes = [];
  const kplUsed = sources.kpl?.used === true, thsUsed = sources.ths?.used === true;
  const why = (name) => sources[name]?.why;
  const kplWords = {
    down: `开盘啦口径今天没取到（${record?.kplError || "zzshare 没回应"}）`,
    empty: "开盘啦口径今天取回来没有当天的涨停原因",
    history: `开盘啦口径的历史还在补（${sources.kpl?.historyDays ?? 0}/${HISTORY_DAYS} 天）`,
  }[why("kpl")];
  const thsWords = {
    down: "同花顺口径今天没拿到",
    empty: "同花顺口径今天没拿到",
    history: `同花顺口径的历史不够（${sources.ths?.historyDays ?? 0}/${HISTORY_DAYS} 天）`,
  }[why("ths")];
  if (!kplUsed && !thsUsed)
    notes.push(why("kpl") === "history" && why("ths") === "history"
      ? `两个口径的历史都还不够 ${HISTORY_DAYS} 个交易日，还认不了新词。`
      : `${kplWords}，${thsWords}，认不了新词。`);
  else if (!kplUsed) notes.push(`${kplWords}，下面只按同花顺口径认的。`);
  else if (!thsUsed) notes.push(`${thsWords}，下面只按开盘啦口径认的。`);
  const taken = clockOf(record?.kplAt);
  const words = Array.isArray(result.words) ? result.words : [];
  let rank = 0;
  const ranked = words.map((entry) => {
    const where = destinationOf(entry, { themes, state });
    return { where, rank: isWaiting(where) ? rank++ : 0 };
  });
  const items = words.slice(0, PAGE_MAX).map((entry, i) => {
    const holders = Array.isArray(entry.holders) ? entry.holders : [];
    const { where } = ranked[i];
    const place = destinationWords(where, entry.word, ranked[i].rank, context);
    const title = `${entry.word}${entry.merged?.length ? `（也写作 ${entry.merged.join("、")}）` : ""}：${holders.length} 家——${holders.map((h) => h.name).join("、")}`;
    if (roomless(where, entry.word, context)) {
      const spare = spareOf(context);
      return { title, lines: [`去向：${place}`, ...(spare.length ? [spareText(spare)] : [])], ...(spare.length ? { spare } : {}) };
    }
    if (!isWaiting(where)) return { title, lines: [`去向：${place}`] };
    const lines = [`开盘啦口径 ${entry.kpl} 家、同花顺口径 ${entry.ths} 家${kplUsed && taken ? `（${taken} 取的）` : ""}`];
    const quoted = holders.find((holder) => typeof holder.quote === "string" && holder.quote);
    if (quoted) lines.push(`原因摘一句：${quoted.name}“${quoted.quote}”（别人写的，没核实）`);
    lines.push(`去向：${place}`);
    return { title, lines };
  });
  const earlier = (Array.isArray(result.earlier) ? result.earlier : []).map((item) => {
    const where = destinationOf(item, { themes, state });
    return `前几天报过：${item.word} 今天开盘啦口径 ${item.kpl} 家、同花顺口径 ${item.ths} 家，${destinationWords(where, item.word, isWaiting(where) ? rank++ : 0, context)}`;
  });
  const total = record?.total ?? result.total;
  const busy = Number.isSafeInteger(total) && total >= BUSY_DAY;
  return {
    date: record?.date ?? null,
    at: record?.at ?? null,
    slot: record?.slot ?? null,
    header: `盘后新词（前 ${HISTORY_DAYS} 个交易日两个口径的涨停原因里都没出现过、今天至少 ${busy ? 3 : 2} 家带着）：`,
    notes,
    items,
    more: words.length > PAGE_MAX ? `另有 ${words.length - PAGE_MAX} 个` : null,
    empty: words.length === 0 && (kplUsed || thsUsed) ? "今天没有新词。" : null,
    earlier,
  };
}

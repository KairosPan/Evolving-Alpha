// Replays the forecast's rubric (line-score.mjs) and the lines' features
// (line-features.mjs) on kept files: the day book (role-days.json), the lines
// ledger (lines.jsonl), the theme list (themes.json) and the local daily-bar
// store (d1/bars/<year>/<date>.csv, prices in cents), with the workbench's
// daily bars (daily-bars.json, the list's stocks only) for the days the store
// does not have yet, and with --quotes the quotes the workbench kept by day
// (quote-days.mjs: <缓存目录>/quotes-<date>.json) for the members the list's
// bars do not give. Reads those files only: no network, no model, writes
// nothing (the result goes to standard output).
//
// For each trading day T whose three trading days before are kept too, the
// lines live at the close before T (liveLinesOf's rule, counting the words of
// the themes linked to a line as well as its tags and name: what the forecast
// freezes), each scored by the current rubric: the members frozen from the
// three days before, the dragon (the owner's 总龙 from the themes, else the
// rules' round's highest board; no model answers here), the day's and the
// day before's limit-ups, the members' closes of T.
//
//   node scripts/replay-forecast.mjs --days <role-days.json> --lines <lines.jsonl> --themes <themes.json>
//     --bars <日线库目录> [--daily-bars <daily-bars.json>] [--quotes <缓存目录>] [--looks <数据目录>]
//     [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--line 名字] [--features YYYY-MM-DD,...]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { countsOf, isLive, lineTagsOf, MAX_LIVE_LINES } from "../line-days.mjs";
import { foldLedger, lineOf, tagKey } from "../line-ledger.mjs";
import { previousTradingDates } from "../market-calendar.mjs";
import { CURRENT_RUBRIC, RUBRICS, belongsOf, dayCloses, dragonFor, judge, lineUpOn, membersBefore, ruleDragon } from "../line-score.mjs";
import { closesIn, quotesFile } from "../quote-days.mjs";
import { featuresOf } from "../line-features.mjs";
import { isIdentity, shortRole } from "../role-tracks.mjs";
import { reasonTags } from "../ths-pool-provider.mjs";
import { closingOf, readLooks } from "../look-log.mjs";
import { createStore } from "../workbench-store.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = "用法：node scripts/replay-forecast.mjs --days <role-days.json> --lines <lines.jsonl> --themes <themes.json> --bars <日线库目录> " +
  "[--daily-bars <daily-bars.json>] [--quotes <缓存目录>] [--looks <数据目录>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--line 名字] [--features YYYY-MM-DD,...]";
// Labels that are no identity of the "who leads" method (the answer design):
// the owner's 中军 and 容量参照 are left out of the identities.
const NOT_THE_METHODS = /中军|容量/;
const SEPARATORS = /^[，,；;。.（(：:、\s/|]+/;
const NEW_TAG_MIN = 3;
const FEATURE_DAYS = 60;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
// One decimal; the sign of what is shown (−0.04 is 0.0%).
const signed = (value) => {
  const shown = Math.round(value * 10) / 10;
  return `${shown > 0 ? "+" : shown < 0 ? "−" : ""}${Math.abs(shown).toFixed(1)}%`;
};
const BY = { owner: "你定的", model: "模型提的", rule: "规则" };
const SOURCE = { store: "日线库", "daily-bars": "名单日线（只有名单里的）", "daily-bars+quotes": "名单日线，名单外的用存下的报价", quotes: "存下的报价" };
const NO_CLOSES = "日线库和名单日线都没有这一天的收盘";
const NO_CLOSES_NOR_QUOTES = "日线库、名单日线和存下的报价都没有这一天的收盘";

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`读不了 ${path}（${error?.code ?? error?.message ?? error}）`);
  }
}
function readJson(path) {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    throw new Error(error.message.startsWith("读不了") ? error.message : `读不了 ${path}（不是 JSON）`);
  }
}

// One store day: Map symbol -> { close, preclose, suspended } (in cents, as the store keeps them), or null when the store does not have the day.
function storeDayReader(storeDir) {
  const cache = new Map();
  return (date) => {
    if (cache.has(date)) return cache.get(date);
    const path = join(storeDir, "d1", "bars", date.slice(0, 4), `${date}.csv`);
    let day = null;
    if (existsSync(path)) {
      const [head, ...rows] = readText(path).split(/\r?\n/).filter(Boolean);
      const col = Object.fromEntries(head.split(",").map((name, i) => [name, i]));
      day = new Map();
      for (const row of rows) {
        const cells = row.split(",");
        const close = Number(cells[col.close]);
        const preclose = Number(cells[col.preclose]);
        const volume = Number(cells[col.volume]);
        day.set(cells[col.code], { close, preclose, suspended: cells[col.status] === "S" || !(volume > 0) });
      }
    }
    cache.set(date, day);
    return day;
  };
}

// The workbench's daily bars by symbol, oldest first.
function dailyBarsOf(file) {
  const out = new Map();
  for (const [key, entry] of Object.entries(file?.entries ?? {})) {
    if (!key.startsWith("stock:")) continue;
    const bars = (entry?.data?.bars ?? []).filter((bar) => bar && DATE_RE.test(bar.date) && finite(bar.close) && bar.close > 0)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (bars.length) out.set(key.slice("stock:".length), bars);
  }
  return out;
}

// The closes kept from the quotes of `date` in a cache directory (quote-days.mjs),
// read from its file alone; none when there is no file or it does not read.
function keptQuotesReader(dir) {
  return (date) => {
    if (!dir) return new Map();
    const path = join(dir, quotesFile(date));
    if (!existsSync(path)) return new Map();
    try {
      return closesIn(JSON.parse(readFileSync(path, "utf8")), date);
    } catch {
      return new Map();
    }
  };
}

/**
 * Reads the replay's files: { records, state, themes, closesOn, barsFor, stageOf, noCloses }.
 * `closesOn(date)` -> { source: "store"|"daily-bars"|"daily-bars+quotes"|"quotes"|null,
 * closes: Map symbol -> { change } }: the store's close against its preclose
 * when it has the day (a suspended stock is not a quote); else the list's
 * daily bars, a close against the bar of the trading day before, and for a
 * stock they do not give the close kept from the quotes (`quotes`, a cache
 * directory; line-score's dayCloses); else none. `noCloses` says which were
 * looked at, for a day none of them speaks of.
 * @throws {Error} with a Chinese message when a file cannot be read.
 */
export function loadInputs({ days, lines, themes, bars, dailyBars = null, quotes = null, looks = null }) {
  const dayFile = readJson(days);
  if (!dayFile || typeof dayFile.days !== "object") throw new Error(`读不了 ${days}（不是逐日记录文件）`);
  const records = new Map(Object.entries(dayFile.days).filter(([date]) => DATE_RE.test(date)).sort(([a], [b]) => (a < b ? -1 : 1)));
  const ledger = readText(lines).split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } });
  const themeFile = readJson(themes);
  const themeList = Array.isArray(themeFile?.themes) ? themeFile.themes : [];
  const storeDay = storeDayReader(bars);
  const daily = dailyBars ? dailyBarsOf(readJson(dailyBars)) : new Map();
  const lookStore = looks ? createStore({ dir: looks }) : null;
  const keptQuotes = keptQuotesReader(quotes);

  function closesOn(date) {
    const day = storeDay(date);
    if (day) {
      const closes = new Map();
      for (const [symbol, row] of day)
        if (!row.suspended && row.close > 0 && row.preclose > 0) closes.set(symbol, { change: ((row.close - row.preclose) / row.preclose) * 100 });
      return { source: "store", closes };
    }
    const closes = dayCloses({ date, bars: daily, quotes: keptQuotes(date) });
    const from = new Set([...closes.values()].map((close) => close.from));
    const source = from.has("bars") ? (from.has("quotes") ? "daily-bars+quotes" : "daily-bars") : from.has("quotes") ? "quotes" : null;
    return { source, closes };
  }
  // A stock's closes over `dates`: the list's daily bars when it has them (one source throughout), else the store's.
  function barsFor(symbol, dates) {
    if (daily.has(symbol)) return daily.get(symbol).map(({ date, close }) => ({ date, close }));
    const out = [];
    for (const date of dates) {
      const row = storeDay(date)?.get(symbol);
      if (row && !row.suspended && row.close > 0) out.push({ date, close: row.close / 100 });
    }
    return out;
  }
  const stageOf = (date) => {
    if (!lookStore) return null;
    try { return closingOf(readLooks(lookStore, date).records)?.stage ?? null; } catch { return null; }
  };
  return { records, state: foldLedger(ledger), themes: themeList, closesOn, barsFor, stageOf, noCloses: quotes ? NO_CLOSES_NOR_QUOTES : NO_CLOSES };
}

// Each line's theme words (merges followed), in the ledger's order of links.
function themeWordsOf(state, themes) {
  const byId = new Map(themes.map((theme) => [theme.id, theme]));
  const out = new Map();
  for (const [themeId, link] of state.themes) {
    const id = link ? lineOf(state, link.lineId)?.id : null;
    if (!id) continue;
    const words = out.get(id) ?? [];
    for (const word of byId.get(themeId)?.reasonWords ?? []) if (typeof word === "string" && word && !words.includes(word)) words.push(word);
    out.set(id, words);
  }
  return out;
}
// The themes linked to a line, in the theme list's order.
const themesOfLine = (state, themes, lineId) => themes.filter((theme) => lineOf(state, state.themes.get(theme.id)?.lineId)?.id === lineId);

/**
 * The lines live at the close of the last of `dates` (liveLinesOf's rule:
 * three limit-ups that day, or over the naming bar in the last five days read), a
 * line's limit-ups found by its tags, its name and its themes' words (the
 * forecast's frozen belongs); eight at most, the most limit-ups that day first.
 */
export function liveLinesFor({ state, records, dates, wordsOfLine = new Map() }) {
  const tagsOf = lineTagsOf(state);
  const found = [];
  for (const line of state.lines.values()) {
    if (line.mergedInto !== null) continue;
    const frozen = { tagKeys: (tagsOf.get(line.id) ?? []).map((tag) => tag.key), words: [...new Set([line.name, ...(wordsOfLine.get(line.id) ?? [])])] };
    const counts = countsOf({ dates, records, belongs: belongsOf(frozen) });
    const streakOf = (date) => Math.max(0, ...(counts.find((c) => c.date === date)?.symbols ?? []).map((symbol) => records.get(date)?.up?.[symbol]?.s ?? 0));
    if (!isLive(counts, { leaderStreakOf: streakOf })) continue;
    found.push({ lineId: line.id, lineName: line.name, lineUp: counts.filter((c) => c.read).at(-1)?.lineUp ?? 0, frozen });
  }
  return found.sort((a, b) => b.lineUp - a.lineUp).slice(0, MAX_LIVE_LINES);
}

// The owner's 总龙 and identities in the line's themes (中军 and 容量参照 left out).
function ownersOf(themes) {
  let dragon = null;
  const identities = [];
  for (const theme of themes) {
    for (const member of [...(theme.cores ?? []), ...(theme.followers ?? [])]) {
      if (typeof member?.symbol !== "string") continue;
      const role = typeof member.role === "string" ? member.role.trim() : "";
      const short = shortRole(role);
      if (short === "总龙" && !dragon) dragon = { symbol: member.symbol, name: member.name ?? null };
      if (!isIdentity(short) || NOT_THE_METHODS.test(short) || identities.some((item) => item.symbol === member.symbol)) continue;
      const suffix = role.slice(short.length).replace(SEPARATORS, "").trim();
      identities.push({ symbol: member.symbol, name: member.name ?? null, identity: short, by: "owner", day: null, suffix: suffix || null });
    }
  }
  return { dragon, identities };
}

/**
 * Scores the live lines of every kept trading day T (T−3..T kept) by the
 * current rubric: { rows, days }. A row: { day, asOf, lineId, lineName,
 * frozen, members, missing, dragon, source, fromQuotes, actual, figures } or
 * with `unscored` (the reason) in place of actual and figures; `fromQuotes`
 * counts the members whose close came from the kept quotes. `line` keeps one
 * line by name; `from`, `to` bound T.
 */
export function replayForecast({ records, state, themes, closesOn, from = null, to = null, line = null, noCloses = NO_CLOSES }) {
  const wordsOfLine = themeWordsOf(state, themes);
  const days = [...records.keys()].filter((day) => (!from || day >= from) && (!to || day <= to) && previousTradingDates(day, 3).length === 3 &&
    previousTradingDates(day, 3).every((date) => records.has(date)));
  const rows = [];
  for (const day of days) {
    const asOf = previousTradingDates(day, 1)[0];
    const kept = new Map([...records].filter(([date]) => date <= asOf));
    const live = liveLinesFor({ state, records: kept, dates: [...kept.keys()], wordsOfLine });
    const { source, closes } = closesOn(day);
    for (const found of live) {
      if (line && found.lineName !== line) continue;
      const owners = ownersOf(themesOfLine(state, themes, found.lineId));
      const { members, missing } = membersBefore({ day, records, frozen: found.frozen });
      const dragon = dragonFor({ owner: owners.dragon, rule: ruleDragon({ day, records, frozen: found.frozen }) });
      const short = [asOf, day].filter((date) => records.get(date)?.truncated === true);
      const fromQuotes = members.filter((member) => closes.get(member.symbol)?.from === "quotes").length;
      const row = { day, asOf, lineId: found.lineId, lineName: found.lineName, frozen: found.frozen, members, missing, dragon, owners, source, fromQuotes, short };
      const lineUp = lineUpOn({ date: day, records, frozen: found.frozen });
      const lineUpBefore = lineUpOn({ date: asOf, records, frozen: found.frozen });
      if (!source && lineUp !== null) rows.push({ ...row, unscored: noCloses });
      else rows.push({ ...row, ...judge({ rubric: CURRENT_RUBRIC, members, closes, lineUp, lineUpBefore, dragon }) });
    }
  }
  return { rows, days };
}

// The trading days up to `asOf` the day book can speak of, oldest first.
function featureDates(records, asOf) {
  const first = [...records.keys()][0];
  return previousTradingDates(asOf, FEATURE_DAYS).reverse().concat(asOf).filter((date) => date >= first);
}

// The tags of `asOf` with NEW_TAG_MIN limit-ups or more that no line has, is
// not generic, and no live line's words find.
function newTagsOf({ state, record, live }) {
  if (!record || record.reasons !== true) return [];
  const count = new Map();
  for (const entry of Object.values(record.up ?? {})) for (const tag of reasonTags(entry?.r)) count.set(tag, (count.get(tag) ?? 0) + 1);
  const finds = live.map((found) => belongsOf(found.frozen));
  return [...count].filter(([tag, n]) => n >= NEW_TAG_MIN && !state.tags.has(tagKey(tag)) && !state.generic.has(tagKey(tag)) && !finds.some((belongs) => belongs({ r: tag })))
    .sort((a, b) => b[1] - a[1]).map(([tag, lineUp]) => ({ tag, lineUp }));
}

/** The features of a replayed row (the day's line at the close before), as featuresOf gives them. */
export function featuresForRow(row, { records, state, themes, closesOn, barsFor, stageOf, rows }) {
  const dates = featureDates(records, row.asOf);
  const ledgerLine = lineOf(state, row.lineId) ?? { name: row.lineName, catalyst: "", events: [] };
  const people = [...row.owners.identities.map((item) => item.symbol), row.dragon?.symbol].filter(Boolean);
  const bars = new Map(people.map((symbol) => [symbol, barsFor(symbol, dates)]));
  const before = previousTradingDates(row.asOf, 1)[0];
  const sameDay = rows.filter((other) => other.day === row.day);
  const others = sameDay.filter((other) => other.lineId !== row.lineId).map((other) => ({
    name: other.lineName, lineUp: lineUpOn({ date: row.asOf, records, frozen: other.frozen }), lineUpBefore: lineUpOn({ date: before, records, frozen: other.frozen }),
  }));
  return featuresOf({
    asOf: row.asOf, line: ledgerLine, frozen: row.frozen, records, dates, identities: row.owners.identities, dragon: row.dragon,
    members: row.members, closes: closesOn(row.asOf).closes, bars, notices: [], stage: stageOf(row.asOf),
    others, newTags: newTagsOf({ state, record: records.get(row.asOf), live: sameDay }),
  });
}

function parseArgs(argv) {
  const args = { days: null, lines: null, themes: null, bars: null, dailyBars: null, quotes: null, looks: null, from: null, to: null, line: null, features: [] };
  const keys = { "--days": "days", "--lines": "lines", "--themes": "themes", "--bars": "bars", "--daily-bars": "dailyBars", "--quotes": "quotes", "--looks": "looks", "--from": "from", "--to": "to", "--line": "line" };
  for (let i = 0; i < argv.length; i += 1) {
    if (keys[argv[i]]) args[keys[argv[i]]] = argv[++i] ?? null;
    else if (argv[i] === "--features") args.features = (argv[++i] ?? "").split(",").map((d) => d.trim()).filter((d) => DATE_RE.test(d));
  }
  return args;
}

const resultOf = (row) => (row.unscored ? `没判成：${row.unscored}` : row.actual);
function rowText(row) {
  const head = `${row.day}  ${row.lineName}  成员 ${row.members.length} 只`;
  const source = `收盘：${SOURCE[row.source] ?? "没有"}${row.short.map((date) => `；${date.slice(5)} 涨停池没读全`).join("")}`;
  if (row.unscored) return `${head}  → ${resultOf(row)}  ${source}`;
  const f = row.figures;
  const dragon = row.dragon ? `总龙${row.dragon.name ?? row.dragon.symbol}（${BY[row.dragon.by]}）${f.dragonChange === null ? "没有收盘价" : signed(f.dragonChange)}` : "没有总龙";
  const byQuotes = row.fromQuotes ? `（其中报价 ${row.fromQuotes} 只）` : "";
  return `${head}，报到 ${f.quoted} 只${byQuotes}，平均 ${signed(f.avg)}，涨停 ${f.lineUp} 家（前一天 ${f.lineUpBefore} 家），${dragon}  → ${row.actual}  ${source}`;
}
const tally = (rows) => {
  const out = { 走强: 0, 分歧: 0, 走弱: 0, 没判成: 0 };
  for (const row of rows) out[row.unscored ? "没判成" : row.actual] += 1;
  return `走强 ${out.走强}、分歧 ${out.分歧}、走弱 ${out.走弱}、没判成 ${out.没判成}`;
};

function main(argv) {
  const args = parseArgs(argv);
  if (!args.days || !args.lines || !args.themes || !args.bars) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  let inputs;
  try {
    inputs = loadInputs(args);
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
    return;
  }
  // Every live line is replayed (the features read the other lines of a day); --line keeps one in what is printed.
  const all = replayForecast({ ...inputs, from: args.from, to: args.to });
  const { days } = all;
  const rows = args.line ? all.rows.filter((row) => row.lineName === args.line) : all.rows;
  console.log(`口径 ${CURRENT_RUBRIC}（${RUBRICS[CURRENT_RUBRIC].name}）；逐日记录 ${inputs.records.size} 天（${[...inputs.records.keys()][0] ?? "无"} 到 ${[...inputs.records.keys()].at(-1) ?? "无"}）；能判的交易日 ${days.length} 天`);
  for (const row of rows) console.log(rowText(row));
  console.log(`\n共 ${days.length} 天、${rows.length} 条线日：${tally(rows)}`);
  for (const day of days) console.log(`按天：${day} ${tally(rows.filter((row) => row.day === day))}`);
  for (const name of [...new Set(rows.map((row) => row.lineName))]) console.log(`按线：${name} ${tally(rows.filter((row) => row.lineName === name))}`);
  const reasons = new Map();
  for (const row of rows) if (row.unscored) reasons.set(row.unscored, (reasons.get(row.unscored) ?? 0) + 1);
  if (reasons.size) console.log(`没判成的原因：${[...reasons].map(([why, n]) => `${why} ${n} 条`).join("；")}`);
  for (const day of args.features) {
    for (const row of rows.filter((r) => r.day === day)) {
      console.log(`\n${day} ${row.lineName} 的特征（截到 ${row.asOf} 收盘；重放没读公告，公告那条不作数）`);
      for (const feature of featuresForRow(row, { ...inputs, rows: all.rows })) console.log(`  ${feature.id} ${feature.text}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));

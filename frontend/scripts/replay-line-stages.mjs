// Replays a line's stage (line-stages.mjs) over the kept day records, read by
// the lines ledger and the theme list as they are now: each trading day of
// the window, which line is the main line (its dragon, its boards, its
// limit-ups), the branch lines, the lines confirming, the lines launched, the
// lines without a tier that are written out (the wave broke, yesterday's main
// or branch line not enough today, five or more without a new wave), and the
// tags bound to no line that are over the naming bar. Reads files only: no
// network, no model, writes nothing (the table goes to standard output).
//
//   node scripts/replay-line-stages.mjs --days <role-days.json> --ledger <lines.jsonl> --themes <themes.json>
//     [--today <pool-reasons.json>] [--last 40]
//
// `--today`: the reason book of a day the day records do not have yet (the
// session's day), taken as that day's cell: its stocks and their reasons as
// asked during the day, the boards counted on from the day before.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { foldLedger, lineOf } from "../line-ledger.mjs";
import { groupByLines, meetsNamingBar } from "../line-groups.mjs";
import { STAGE_RULES, lineBelongsOf, lineStages, stageSaid, stageSentence } from "../line-stages.mjs";
import { lineTagsOf } from "../line-days.mjs";
import { runsOf } from "../line-score.mjs";
import { isKnownTradingDate, previousTradingDates } from "../market-calendar.mjs";
import { reasonTags } from "../ths-pool-provider.mjs";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const BEIJING = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const isText = (value) => typeof value === "string" && value !== "";
const boardsWords = (boards) => (boards > 1 ? `${boards} 板` : "首板");
const read = (record) => Boolean(record) && record.reasons === true;

/**
 * A reason book (line-reasons.mjs's pool-reasons.json) as one more day: its
 * stocks with their reasons, a first board each (the boards are counted on
 * from the day before), their names from the kept days where known.
 */
export function todayOfReasons(book, records) {
  const names = new Map();
  for (const record of records.values()) for (const [symbol, entry] of Object.entries(record?.up ?? {})) if (isText(entry?.n)) names.set(symbol, entry.n);
  const up = {};
  for (const [symbol, tags] of Object.entries(book?.reasons ?? {})) {
    const list = (Array.isArray(tags) ? tags : []).filter(isText);
    up[symbol] = { s: 1, f: null, n: names.get(symbol) ?? null, r: list.length ? list.join("+") : null };
  }
  const at = Number.isFinite(book?.askedAt) ? BEIJING.format(new Date(book.askedAt)).replace(",", "") : null;
  return { date: book?.date ?? null, askedAt: at, record: { up, reasons: true, totals: { up: Object.keys(up).length } } };
}

/**
 * The stages of the last `last` trading days up to the latest day in
 * `records`: { rows, unstaged } with a row a day { date, read, total, main,
 * branches, confirming, launched, said, nameable }; `unstaged` names the
 * lines no limit-up can be found for (no tag, no agent theme's words, no
 * stock listed on a theme linked to it).
 */
export function replayStages({ records, state, themes = [], last = 40 }) {
  const dates = [...records.keys()].sort();
  const end = dates.at(-1);
  const window = end ? [...previousTradingDates(end, last - 1).reverse(), ...(isKnownTradingDate(end) ? [end] : [])] : [];
  const lines = lineBelongsOf(state, themes);
  const stages = lineStages({ records, lines });
  const run = runsOf(records);
  const tagged = new Set([...lineTagsOf(state).keys()]);
  // A line with something to count by: a tag, an agent theme's words, or a stock listed on a theme linked to it.
  const countable = new Set(lines.filter((line) => line.listed.size > 0).map((line) => line.id));
  for (const theme of themes) {
    const link = state.themes.get(theme?.id);
    const id = link?.owner === "agent" && Array.isArray(theme.reasonWords) && theme.reasonWords.some(isText) ? lineOf(state, link.lineId)?.id : null;
    if (id) countable.add(id);
  }
  const unstaged = [...state.lines.values()].filter((line) => line.mergedInto === null && !tagged.has(line.id) && !countable.has(line.id)).map((line) => line.name);
  const rows = window.map((date) => {
    const record = records.get(date);
    if (!read(record)) return { date, read: false };
    const day = [...(stages.get(date)?.values() ?? [])];
    const pick = (tier) => day.filter((stage) => stage.tier === tier).sort((a, b) => b.leader.boards - a.leader.boards || b.limitUps - a.limitUps);
    const brief = (stage) => ({ name: stage.name, leader: stage.leader?.name ?? stage.leader?.symbol ?? null, boards: stage.leader?.boards ?? 0,
      limitUps: stage.limitUps, promoted: stage.promoted, day: stage.day, launch: stage.launch, rising: stage.rising,
      words: stageSentence(stage).replace(/。$/, "") });
    // The tags no line holds, grouped as the look groups them, over the naming bar.
    const pool = Object.entries(record.up ?? {}).map(([symbol, entry]) => ({ symbol, name: entry?.n ?? null, streak: run(date, symbol) ?? 1, firstSealTime: entry?.f ?? null }));
    const reasons = new Map(Object.entries(record.up ?? {}).map(([symbol, entry]) => [symbol, reasonTags(entry?.r)]));
    const { groups } = groupByLines(pool, (symbol) => reasons.get(symbol) ?? [], state);
    return {
      date, read: true, total: record.totals?.up ?? Object.keys(record.up ?? {}).length,
      main: day.find((stage) => stage.tier === "主线") ? brief(day.find((stage) => stage.tier === "主线")) : null,
      branches: pick("支线").map(brief),
      confirming: pick("确认").map(brief),
      launched: day.filter((stage) => stage.tier === "启动").sort((a, b) => b.limitUps - a.limitUps).map(brief),
      said: day.filter((stage) => stage.tier === null && stageSaid(stage)).map(brief),
      nameable: groups.filter((group) => group.candidate && meetsNamingBar(group))
        .map((group) => ({ tag: group.tag, limitUps: group.limitUpCount, leader: group.leader?.name ?? group.leader?.symbol, boards: group.leader?.streak ?? 1 })),
    };
  });
  return { rows, unstaged };
}

const dash = (list, show) => (list.length ? list.map(show).join("、") : "—");
const nth = (x) => (x.day === null ? "启动后" : `启动第 ${x.day} 天`);
const dragon = (x) => (x.leader ? `龙头 ${x.leader} ${boardsWords(x.boards)}` : "");

/** The table in plain words. `sources`: the files read, for the header; `today`: { date, askedAt } when a reason book stood in for a day. */
export function formatReplay({ rows, unstaged }, { sources = [], today = null } = {}) {
  const out = [
    "题材线分四档：最近的交易日重放（只读，不联网，不调模型）",
    `读的文件：${sources.join("，")}`,
    "",
    "按现在的名单和账本回看：哪只涨停算哪条线，用的是线的账本和题材名单现在的样子（标签多数是 12-15 以后才归的；名单里的股票是现在的名单；两个机器人题材 12-17 晚上才并成一个），套到过去的每一天上；当时工作台看到的不是这样。",
    "哪只涨停算一条线的（只用于算档）：涨停原因里有这条线的标签（泛标签不算）或按词归的词，agent 管的题材再加它自己的关键词（出现在整串原因里就算），和分组一样；所有者题材的关键词不算。名单里的股票：挂在这条线上的任一题材（所有者的、agent 的都算），名单里的龙头和跟着走的当天涨停了就算，不看原因怎么写。顺延：前一个交易日算这条线的、今天继续涨停的，今天仍算，哪怕今天的原因没写或换了说法（逐日往后推，前一个交易日没进逐日记录就接不上；一只股票可以算几条线）。线的名字不当词用。",
    `没有标签、没有 agent 题材的关键词、名单里也没有股票的线算不出档：${unstaged.length ? unstaged.join("、") : "没有"}。`,
    "板数自己数：逐日记录里前一个交易日也涨停的接上，同花顺写的板数只当下限（它把\"7 天 6 板\"写成 1 板）。",
    `新的一波（启动）：当天涨停满 ${STAGE_RULES.launchLimitUps} 家，并且之前 ${STAGE_RULES.waveGapDays} 个交易日没有哪天满 ${STAGE_RULES.launchLimitUps} 家；那几天有哪天没进逐日记录，就不知道，不算启动。启动那天是"启动第 1 天"。`,
    `主线：龙头 ${STAGE_RULES.mainBoards} 板以上、当天涨停 ${STAGE_RULES.mainLimitUps} 家以上的线里最强的一条（先比龙头板数，再比涨停家数，再看昨天是不是主线，再比最近一次启动早晚）；其余够这一档的是支线；主线龙头 ${STAGE_RULES.risingBoards} 板以上、下面还有 ${STAGE_RULES.risingLadder} 只 ${STAGE_RULES.ladderBoards} 板以上的加"主升"。`,
    `在确认：最近一次启动之后，从启动次日起每天晋级都不少于 ${STAGE_RULES.confirmPromoted} 只，一直到今天。哪天不够，这一波就完：那天写"只留活口"（1 只）或"启动没接上"（0 只），之后到下一次启动不再算确认。`,
    "没有档、写出来的（不进标题）：这一波断的那天；昨天是主线或支线、今天不够主线档的（写昨天的龙头今天涨停没有、这条线今天几家）；今天满 5 家、但不是新的一波、也没到主线档的。",
    "晋级：前一个交易日这条线涨停的股票里，今天还在涨停池里的。前一个交易日没进逐日记录的，晋级算不出，这一波也就断了（不写活口）。",
    "没进逐日记录（或没有涨停原因）的日子不算档。",
  ];
  if (today) out.push(`${today.date.slice(5)} 那一格不是逐日记录：是原因本（pool-reasons.json）里${today.askedAt ? ` ${today.askedAt} 那次` : ""}问到的同花顺涨停池，一天里问到过的都在（可能含后来开板的），板数按前一天接上，名字逐日记录里没有的写代码。`);
  out.push("");
  for (const row of rows) {
    const head = `${row.date.slice(5)} ${WEEKDAYS[new Date(`${row.date}T00:00:00Z`).getUTCDay()]}`;
    if (!row.read) { out.push(`${head} 没有逐日记录`); continue; }
    out.push(`${head} 涨停 ${row.total} 家${today?.date === row.date ? "（原因本，盘中）" : ""}`);
    out.push(`  主线：${row.main ? `${row.main.name}（${dragon(row.main)}，涨停 ${row.main.limitUps} 家${row.main.rising ? "，主升" : ""}）` : "—"}`);
    out.push(`  支线：${dash(row.branches, (x) => `${x.name}（${dragon(x)}，涨停 ${x.limitUps} 家）`)}`);
    out.push(`  在确认：${dash(row.confirming, (x) => `${x.name}（${nth(x)}，在确认，涨停 ${x.limitUps} 家，晋级 ${x.promoted} 只，${dragon(x)}）`)}`);
    out.push(`  启动：${dash(row.launched, (x) => `${x.name}（涨停 ${x.limitUps} 家，${dragon(x)}）`)}`);
    out.push(`  没有档、写出来的：${dash(row.said, (x) => `${x.name}（${x.words}）`)}`);
    if (row.nameable.length) out.push(`  没归到线上、够起名门槛的标签：${row.nameable.map((x) => `${x.tag}（${x.limitUps} 家，领涨 ${x.leader} ${boardsWords(x.boards)}）`).join("、")}`);
  }
  return out.join("\n");
}

function readLedger(path) {
  const records = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* a damaged line is skipped, as the service does */ }
  }
  return records;
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, "");
    args[key] = argv[i + 1];
    i += 1;
  }
  if (!args.days || !args.ledger || !args.themes) {
    console.error("用法：node scripts/replay-line-stages.mjs --days <role-days.json> --ledger <lines.jsonl> --themes <themes.json> [--today <pool-reasons.json>] [--last 40]");
    process.exitCode = 2;
    return;
  }
  const book = JSON.parse(readFileSync(args.days, "utf8"));
  const records = new Map(Object.entries(book?.days ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  const state = foldLedger(readLedger(args.ledger));
  const themes = JSON.parse(readFileSync(args.themes, "utf8"))?.themes ?? [];
  let today = null;
  if (args.today) {
    today = todayOfReasons(JSON.parse(readFileSync(args.today, "utf8")), records);
    if (today.date && !records.has(today.date)) records.set(today.date, today.record);
    else today = null;
  }
  const last = Number.isSafeInteger(Number(args.last)) && Number(args.last) > 0 ? Number(args.last) : 40;
  console.log(formatReplay(replayStages({ records, state, themes, last }), { sources: [args.days, args.ledger, args.themes, args.today].filter(Boolean), today }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));

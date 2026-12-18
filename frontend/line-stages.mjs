// The stage of a line on a day (docs/superpowers/specs/2026-12-18-line-stages-design.md):
// 启动, 确认, 主线 (支线 for the others on its tier), and 主升 on the main
// line. Counted by the rules from the kept day records and the day's pool,
// never by the model, and never kept in the ledger: it is shown, and only
// what it makes happen (a theme made) is recorded. Pure: no file, no network.
//
// Each line's four facts a day: its limit-ups (by the same reading as the
// grouping: its tags, its words bound by the word, and its agent themes' own
// words), its dragon and that one's boards (counted day by day over the
// records, runsOf, not the pool's own count), how many of the trading day
// before's limit-ups sealed again, and the day this round launched (the
// round's first day with five limit-ups; a round ends after five trading
// days without one, roundStart).
import { lineOf } from "./line-ledger.mjs";
import { belongsTo, lineTagsOf, roundStart } from "./line-days.mjs";
import { runsOf } from "./line-score.mjs";
import { previousTradingDates, tradingDaysBetween } from "./market-calendar.mjs";

/**
 * The numbers the stages are counted by. The owner's terms of 2026-12-18:
 * 启动 five limit-ups; the main tier a dragon on three boards or more and
 * three limit-ups or more; 主升 a dragon on five boards or more. Set by the
 * design (to be checked by the owner): 确认 is two that sealed again
 * (`confirmPromoted`), and 主升's ladder is two more on two boards or more
 * below the dragon (`risingLadder`, `ladderBoards`). A round ends after
 * `quietDays` trading days without a limit-up.
 */
export const STAGE_RULES = Object.freeze({
  launchLimitUps: 5,
  mainBoards: 3,
  mainLimitUps: 3,
  confirmPromoted: 2,
  risingBoards: 5,
  risingLadder: 2,
  ladderBoards: 2,
  quietDays: 5,
});

const MAIN = "主线";
const BRANCH = "支线";
const CONFIRM = "确认";
const LAUNCH = "启动";
// The day after the launch, short of 确认 (the book: 隔日集体断板留下活口则启动失败; the
// paragraph is a memory card's, so it is not cited here, see the design).
const ALIVE = "只留活口";
const MISSED = "启动没接上";

const isText = (value) => typeof value === "string" && value !== "";
const read = (record) => Boolean(record) && record.reasons === true;
const boardOf = (entry) => (Number.isSafeInteger(entry?.s) && entry.s > 0 ? entry.s : 1);
const sealOf = (entry) => (Number.isSafeInteger(entry?.f) && entry.f >= 0 ? entry.f : null);
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Higher first, then the earlier first seal (one not known last), then the code.
const byBoards = (a, b) => b.boards - a.boards ||
  (a.seal === null ? (b.seal === null ? 0 : 1) : b.seal === null ? -1 : a.seal - b.seal) || compareText(a.symbol, b.symbol);

/**
 * Every line not merged away, with how a limit-up is found to be its: its
 * bound tags (merges followed; a generic tag is nobody's), its words bound by
 * the word, and the own words (`reasonWords`) of the agent's themes linked to
 * it, found anywhere in the whole reason. An owner's theme's words do not
 * count, as in the grouping. `themes`: the theme list ({ id, reasonWords }).
 * @returns {{ id: string, name: string, belongs: (entry) => boolean }[]}
 */
export function lineBelongsOf(state, themes = []) {
  const tagsOf = lineTagsOf(state);
  const agentWords = new Map();
  for (const theme of Array.isArray(themes) ? themes : []) {
    const link = state.themes.get(theme?.id);
    if (link?.owner !== "agent") continue;
    const id = lineOf(state, link.lineId)?.id;
    if (!id) continue;
    const words = (Array.isArray(theme.reasonWords) ? theme.reasonWords : []).filter((word) => typeof word === "string").map((word) => word.trim()).filter(Boolean);
    agentWords.set(id, [...new Set([...(agentWords.get(id) ?? []), ...words])]);
  }
  const out = [];
  for (const line of state.lines.values()) {
    if (line.mergedInto !== null) continue;
    const tags = (tagsOf.get(line.id) ?? []).filter((item) => !state.generic.has(item.key));
    out.push({
      id: line.id,
      name: line.name,
      belongs: belongsTo({
        tagKeys: new Set(tags.map((item) => item.key)),
        words: agentWords.get(line.id) ?? [],
        lineWords: tags.filter((item) => item.match === "word").map((item) => item.tag),
      }),
    });
  }
  return out;
}

/**
 * The day's pool as one more day record (role-days.mjs's shape): each stock
 * with its streak, first seal, name and reason ("a+b", null without tags).
 * `tagsOf(symbol)`: the day's tags of a stock.
 */
export function dayOfPool(pool, tagsOf) {
  const up = {};
  for (const stock of Array.isArray(pool) ? pool : []) {
    if (typeof stock?.symbol !== "string") continue;
    const tags = (tagsOf(stock.symbol) ?? []).filter(isText);
    up[stock.symbol] = {
      s: Number.isSafeInteger(stock.streak) && stock.streak > 0 ? stock.streak : 1,
      f: Number.isSafeInteger(stock.firstSealTime) && stock.firstSealTime >= 0 ? stock.firstSealTime : null,
      // Without the spaces the source pads short names with.
      n: isText(stock.name) && stock.name.replace(/\s+/g, "") ? stock.name.replace(/\s+/g, "") : null,
      r: tags.length ? tags.join("+") : null,
    };
  }
  return { up, reasons: true };
}

/**
 * The stages of `lines` on each day of `records` that was read (kept with
 * reasons), oldest first: Map date -> Map lineId -> stage, the lines in the
 * order given; a line with no limit-up that day and nothing to say is left
 * out. A stage is
 *   { lineId, name, date, tier: 主线|支线|确认|启动|null, rising, note: 只留活口|启动没接上|null,
 *     limitUps, members: [{ symbol, name, boards, seal }] (highest first), leader: { symbol, name, boards }|null,
 *     ladder (members besides the dragon on ladderBoards or more), promoted (null: the trading day before not read),
 *     launch (date|null), day (the launch day is 1; null without one), roundTop (this round's highest board so far) }.
 * One line a day is the main line: of those on the main tier, the dragon's
 * boards, then the limit-ups, then yesterday's main line, then the earlier
 * launch (none last), then the line's id (only so it is the same each time).
 */
export function lineStages({ records, lines, rules = STAGE_RULES }) {
  const dates = [...records.keys()].sort();
  const run = runsOf(records);
  const out = new Map();
  // Per line: the counts so far (for roundStart), and by date its symbols and highest board.
  const past = new Map(lines.map((line) => [line.id, { counts: [], symbols: new Map(), top: new Map() }]));
  for (const date of dates) {
    const record = records.get(date);
    if (!read(record)) {
      for (const line of lines) past.get(line.id).counts.push({ date, read: false, lineUp: null });
      continue;
    }
    const entries = Object.entries(record.up ?? {});
    const before = previousTradingDates(date, 1)[0] ?? null;
    const beforeRead = before !== null && read(records.get(before));
    const day = new Map();
    for (const line of lines) {
      const mine = past.get(line.id);
      const members = entries.filter(([, entry]) => line.belongs(entry))
        .map(([symbol, entry]) => ({ symbol, name: isText(entry?.n) ? entry.n : null, boards: run(date, symbol) ?? boardOf(entry), seal: sealOf(entry) }))
        .sort(byBoards);
      mine.counts.push({ date, read: true, lineUp: members.length });
      mine.symbols.set(date, members.map((member) => member.symbol));
      mine.top.set(date, members[0]?.boards ?? 0);
      const start = roundStart(mine.counts, { quietDays: rules.quietDays });
      const launch = start === null ? null : mine.counts.find((item) => item.read && item.date >= start && item.lineUp >= rules.launchLimitUps)?.date ?? null;
      const between = launch === null ? null : tradingDaysBetween(launch, date);
      const dayNo = between === null ? null : between + 1;
      let roundTop = 0;
      if (start !== null) for (const [d, top] of mine.top) if (d >= start && top > roundTop) roundTop = top;
      const promoted = beforeRead ? (mine.symbols.get(before) ?? []).filter((symbol) => record.up[symbol]).length : null;
      const leader = members[0] ? { symbol: members[0].symbol, name: members[0].name, boards: members[0].boards } : null;
      const onMainTier = leader !== null && leader.boards >= rules.mainBoards && members.length >= rules.mainLimitUps;
      const tier = onMainTier ? MAIN
        : launch !== null && launch < date && promoted !== null && promoted >= rules.confirmPromoted ? CONFIRM
          : members.length >= rules.launchLimitUps ? LAUNCH : null;
      const note = dayNo === 2 && (tier === null || tier === LAUNCH) && promoted !== null && promoted < rules.confirmPromoted
        ? (promoted === 0 ? MISSED : ALIVE) : null;
      if (members.length === 0 && note === null) continue;
      day.set(line.id, {
        lineId: line.id, name: line.name, date, tier, rising: false, note,
        limitUps: members.length, members, leader,
        ladder: members.slice(1).filter((member) => member.boards >= rules.ladderBoards).length,
        promoted, launch, day: dayNo, roundTop,
      });
    }
    // One main line: the rest on the main tier are branch lines.
    const mainBefore = before !== null ? [...(out.get(before)?.values() ?? [])].find((stage) => stage.tier === MAIN)?.lineId ?? null : null;
    const tiered = [...day.values()].filter((stage) => stage.tier === MAIN).sort((a, b) =>
      b.leader.boards - a.leader.boards || b.limitUps - a.limitUps ||
      Number(b.lineId === mainBefore) - Number(a.lineId === mainBefore) ||
      (a.launch === null ? (b.launch === null ? 0 : 1) : b.launch === null ? -1 : compareText(a.launch, b.launch)) ||
      compareText(a.lineId, b.lineId));
    tiered.forEach((stage, i) => {
      if (i > 0) stage.tier = BRANCH;
      else stage.rising = stage.leader.boards >= rules.risingBoards && stage.ladder >= rules.risingLadder;
    });
    out.set(date, day);
  }
  return out;
}

// ---- words -----------------------------------------------------------------

const boardsWords = (boards) => (boards > 1 ? `${boards} 板` : "首板");
const dragonWords = (leader) => `龙头 ${leader.name ?? leader.symbol} ${boardsWords(leader.boards)}`;
/** A stage's dragon in words: "龙头 电科网安 4 板" ("首板" for one). */
export const stageDragonWords = dragonWords;

// What the stage is, without its numbers.
function phraseOf(stage, rules) {
  const nth = stage.day === null ? "启动后" : `启动第 ${stage.day} 天`;
  switch (stage.tier) {
    case MAIN: return stage.rising ? "主线，主升" : "主线";
    case BRANCH: return "支线";
    case CONFIRM:
      if (stage.day === 2) return `${nth}，在确认`;
      return stage.roundTop < rules.mainBoards ? `${nth}，还没走出 ${rules.mainBoards} 板` : `${nth}，在确认`;
    case LAUNCH:
      if (stage.day === null || stage.day <= 1) return "启动";
      return stage.note ? `${nth}，${stage.note}` : nth;
    default:
      return stage.note ? `${nth}，${stage.note}` : "";
  }
}
// Today's numbers: the limit-ups, and below the main tier after the launch day, how many sealed again.
function countsWords(stage) {
  const promoted = stage.tier !== MAIN && stage.tier !== BRANCH && stage.promoted !== null && stage.day !== null && stage.day > 1;
  return `涨停 ${stage.limitUps} 家${promoted ? `，晋级 ${stage.promoted} 只` : ""}`;
}

/** The head of a line in the review tab: "主线 · 涨停 5 家", "启动第 2 天，在确认 · 涨停 4 家，晋级 2 只". */
export function stageLabel(stage, rules = STAGE_RULES) {
  return `${phraseOf(stage, rules)} · ${countsWords(stage)}`;
}

/** A line's stage in the review's text: "主线。龙头 电科网安 4 板，涨停 5 家。" */
export function stageSentence(stage, rules = STAGE_RULES) {
  return `${phraseOf(stage, rules)}。${stage.leader ? `${dragonWords(stage.leader)}，` : ""}${countsWords(stage)}。`;
}

/**
 * The stages in a headline: the main line with its dragon and limit-ups,
 * then the branch lines, the lines confirming and the lines launched, each
 * by name in the order given. "没有主线" when no line is the main line.
 */
export function stageHeadline(stages) {
  const list = Array.isArray(stages) ? stages.filter(Boolean) : [];
  const main = list.find((stage) => stage.tier === MAIN);
  const names = (tier) => list.filter((stage) => stage.tier === tier).map((stage) => stage.name);
  const parts = [main ? `主线：${main.name}（${dragonWords(main.leader)}，涨停 ${main.limitUps} 家${main.rising ? "，主升" : ""}）` : "没有主线"];
  for (const [tier, label] of [[BRANCH, "支线"], [CONFIRM, "在确认"], [LAUNCH, "启动"]]) {
    const named = names(tier);
    if (named.length) parts.push(`${label}：${named.join("、")}`);
  }
  return parts.join("；");
}

/** The rules in words, for the review's text. */
export function stageRuleWords(rules = STAGE_RULES) {
  return `主线：龙头 ${rules.mainBoards} 板以上、当天涨停 ${rules.mainLimitUps} 家以上的线里最强的一条，其余够这一档的叫支线；` +
    `主线龙头 ${rules.risingBoards} 板以上、下面还有 ${rules.risingLadder} 只以上 ${rules.ladderBoards} 板的叫主升；` +
    `在确认：启动之后晋级 ${rules.confirmPromoted} 只以上；启动：当天涨停满 ${rules.launchLimitUps} 家`;
}

/** The order a review lists a day's staged lines in: the main line, the branch lines, then 确认, 启动, and the day-after notes. */
export const TIER_ORDER = Object.freeze([MAIN, BRANCH, CONFIRM, LAUNCH, null]);

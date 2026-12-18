// The stage of a line on a day (docs/superpowers/specs/2026-12-18-line-stages-design.md):
// 启动, 确认, 主线 (支线 for the others on its tier), and 主升 on the main
// line. Counted by the rules from the kept day records and the day's pool,
// never by the model, and never kept in the ledger: it is shown, and only
// what it makes happen (a theme made) is recorded. Pure: no file, no network.
//
// Which limit-ups are a line's, for its stage (revised after the replays):
// its tags (and words bound by the word) and its agent themes' own words, as
// the grouping reads them (an owner's theme's words do not count: "found in
// the reason" proved too wide); the stocks listed on any theme linked to it,
// the day they seal, whatever their reason; and the line's limit-ups of the
// trading day before that sealed again today, whatever today's reason says
// (carried over, day after day; a stock may be several lines'). Each day: its
// limit-ups, its dragon and that one's boards (counted day by day over the
// records, runsOf, not the pool's own count), how many of the day before's
// sealed again, and the line's latest launch: a day of five limit-ups with
// none of the five trading days before having five (those days known).
import { lineOf } from "./line-ledger.mjs";
import { belongsTo, lineTagsOf } from "./line-days.mjs";
import { runsOf } from "./line-score.mjs";
import { previousTradingDates, tradingDaysBetween } from "./market-calendar.mjs";

/**
 * The numbers the stages are counted by. The owner's terms of 2026-12-18:
 * 启动 five limit-ups; the main tier a dragon on three boards or more and
 * three limit-ups or more; 主升 a dragon on five boards or more. Set by the
 * design (to be checked by the owner): 确认 is two that sealed again, every
 * day from the day after the launch (`confirmPromoted`); 主升's ladder is two
 * more on two boards or more below the dragon (`risingLadder`,
 * `ladderBoards`); a day of five is a new wave when none of the
 * `waveGapDays` trading days before had five.
 */
export const STAGE_RULES = Object.freeze({
  launchLimitUps: 5,
  mainBoards: 3,
  mainLimitUps: 3,
  confirmPromoted: 2,
  risingBoards: 5,
  risingLadder: 2,
  ladderBoards: 2,
  waveGapDays: 5,
});

const MAIN = "主线";
const BRANCH = "支线";
const CONFIRM = "确认";
const LAUNCH = "启动";
// The day a wave breaks, short of 确认 (the book: 隔日集体断板留下活口则启动失败; the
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
 * Every line not merged away, with how a limit-up is found to be its: by its
 * reason (`belongs`: its bound tags, merges followed, a generic tag being
 * nobody's; its words bound by the word; the own words, `reasonWords`, of the
 * agent's themes linked to it, found anywhere in the whole reason), or by its
 * code (`listed`: the leaders and followers of every theme linked to it, the
 * owner's and the agent's). For the stage only: what an owner's theme gets
 * appended goes by the tags alone (line-themes.mjs). `themes`: the theme list
 * ({ id, reasonWords, cores, followers }).
 * @returns {{ id: string, name: string, belongs: (entry) => boolean, listed: Set<string> }[]}
 */
export function lineBelongsOf(state, themes = []) {
  const tagsOf = lineTagsOf(state);
  const themeWords = new Map();
  const themeCodes = new Map();
  for (const theme of Array.isArray(themes) ? themes : []) {
    const link = state.themes.get(theme?.id);
    const id = link ? lineOf(state, link.lineId)?.id : null;
    if (!id) continue;
    if (!themeCodes.has(id)) themeCodes.set(id, new Set());
    for (const member of [...(Array.isArray(theme.cores) ? theme.cores : []), ...(Array.isArray(theme.followers) ? theme.followers : [])])
      if (isText(member?.symbol)) themeCodes.get(id).add(member.symbol);
    if (link.owner !== "agent") continue;
    const words = (Array.isArray(theme.reasonWords) ? theme.reasonWords : []).filter((word) => typeof word === "string").map((word) => word.trim()).filter(Boolean);
    themeWords.set(id, [...new Set([...(themeWords.get(id) ?? []), ...words])]);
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
        words: themeWords.get(line.id) ?? [],
        lineWords: tags.filter((item) => item.match === "word").map((item) => item.tag),
      }),
      listed: themeCodes.get(line.id) ?? new Set(),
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
 *   { lineId, name, date, tier: 主线|支线|确认|启动|null, rising,
 *     limitUps, members: [{ symbol, name, boards, seal }] (highest first), leader: { symbol, name, boards }|null,
 *     ladder (members besides the dragon on ladderBoards or more), promoted (null: the trading day before not read),
 *     launch (the latest launch day, null without one), day (from it, the launch day is 1),
 *     and, for a day without a tier: waveEnd (只留活口|启动没接上, the day the wave broke), fell ({ tier, leader, today }:
 *     the line was the main or a branch line the trading day before; `leader` that day's dragon, `today` its boards
 *     today or null), crowd (five or more, no new wave) }.
 * Tiers, the first that holds: the main tier (one main line a day: the
 * dragon's boards, then the limit-ups, then yesterday's main line, then the
 * earlier launch, none last, then the line's id, only so it is the same each
 * time; the rest are branch lines); 确认 (from the day after the latest
 * launch, two or more sealed again every day up to today); 启动 (today is a
 * launch). The wave breaks on the first day fewer sealed again (a main-tier
 * day too, or a day not known); no 确认 after it until the next launch.
 */
export function lineStages({ records, lines, rules = STAGE_RULES }) {
  const dates = [...records.keys()].sort();
  const run = runsOf(records);
  const out = new Map();
  // Per line: its limit-ups by read date, its members by read date, its latest launch, and whether that wave goes on.
  const past = new Map(lines.map((line) => [line.id, { counts: new Map(), symbols: new Map(), launch: null, alive: false }]));
  for (const date of dates) {
    const record = records.get(date);
    if (!read(record)) continue;
    const entries = Object.entries(record.up ?? {});
    const before = previousTradingDates(date, 1)[0] ?? null;
    const beforeRead = before !== null && read(records.get(before));
    const gap = previousTradingDates(date, rules.waveGapDays);
    const yesterday = before !== null ? out.get(before) : undefined;
    const day = new Map();
    for (const line of lines) {
      const mine = past.get(line.id);
      const carried = new Set(beforeRead ? mine.symbols.get(before) ?? [] : []);
      const members = entries.filter(([symbol, entry]) => carried.has(symbol) || line.listed?.has(symbol) || line.belongs(entry))
        .map(([symbol, entry]) => ({ symbol, name: isText(entry?.n) ? entry.n : null, boards: run(date, symbol) ?? boardOf(entry), seal: sealOf(entry) }))
        .sort(byBoards);
      mine.counts.set(date, members.length);
      mine.symbols.set(date, members.map((member) => member.symbol));
      const promoted = beforeRead ? [...carried].filter((symbol) => record.up[symbol]).length : null;
      // A new wave: five today, the days before known, none of them with five.
      const launched = members.length >= rules.launchLimitUps && gap.length === rules.waveGapDays &&
        gap.every((d) => mine.counts.has(d) && mine.counts.get(d) < rules.launchLimitUps);
      let broke = null;
      if (launched) {
        mine.launch = date;
        mine.alive = true;
      } else if (mine.alive && !(promoted !== null && promoted >= rules.confirmPromoted)) {
        mine.alive = false;
        if (promoted !== null) broke = promoted === 0 ? MISSED : ALIVE;
      }
      const launch = mine.launch;
      const between = launch === null ? null : tradingDaysBetween(launch, date);
      const leader = members[0] ? { symbol: members[0].symbol, name: members[0].name, boards: members[0].boards } : null;
      const onMainTier = leader !== null && leader.boards >= rules.mainBoards && members.length >= rules.mainLimitUps;
      const tier = onMainTier ? MAIN : mine.alive && launch !== null && launch < date ? CONFIRM : launched ? LAUNCH : null;
      const was = yesterday?.get(line.id);
      const fell = tier === null && (was?.tier === MAIN || was?.tier === BRANCH) && was.leader
        ? { tier: was.tier, leader: { ...was.leader }, today: record.up[was.leader.symbol] ? run(date, was.leader.symbol) : null } : null;
      const waveEnd = tier === null ? broke : null;
      const crowd = tier === null && members.length >= rules.launchLimitUps;
      if (members.length === 0 && waveEnd === null && fell === null) continue;
      day.set(line.id, {
        lineId: line.id, name: line.name, date, tier, rising: false,
        limitUps: members.length, members, leader,
        ladder: members.slice(1).filter((member) => member.boards >= rules.ladderBoards).length,
        promoted, launch, day: between === null ? null : between + 1,
        waveEnd, fell, crowd,
      });
    }
    // One main line: the rest on the main tier are branch lines.
    const mainBefore = [...(yesterday?.values() ?? [])].find((stage) => stage.tier === MAIN)?.lineId ?? null;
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

/** Whether a line's stage is said in the review: it has a tier, or it is one of the days without one that are written out. */
export function stageSaid(stage) {
  return Boolean(stage) && (stage.tier !== null || Boolean(stage.waveEnd) || Boolean(stage.fell) || stage.crowd === true);
}

// ---- words -----------------------------------------------------------------

const boardsWords = (boards) => (boards > 1 ? `${boards} 板` : "首板");
const dragonWords = (leader) => `龙头 ${leader.name ?? leader.symbol} ${boardsWords(leader.boards)}`;
/** A stage's dragon in words: "龙头 电科网安 4 板" ("首板" for one). */
export const stageDragonWords = dragonWords;
const nthDay = (stage) => (stage.day === null ? "启动后" : `启动第 ${stage.day} 天`);

// The stage in words: `head` what it is, `facts` today's numbers. A tier's
// head stands alone ("主线", "启动第 2 天，在确认"); a day without a tier
// says what is written out of it, then its facts after a colon.
function wordsOf(stage) {
  switch (stage.tier) {
    case MAIN: return { head: stage.rising ? "主线，主升" : "主线", counts: `涨停 ${stage.limitUps} 家` };
    case BRANCH: return { head: "支线", counts: `涨停 ${stage.limitUps} 家` };
    case CONFIRM: return { head: `${nthDay(stage)}，在确认`, counts: `涨停 ${stage.limitUps} 家，晋级 ${stage.promoted} 只` };
    case LAUNCH: return { head: "启动", counts: `涨停 ${stage.limitUps} 家` };
    default: {
      const heads = [];
      if (stage.fell) heads.push(`昨天是${stage.fell.tier}，今天不够了`);
      if (stage.waveEnd) heads.push(`${nthDay(stage)}，${stage.waveEnd}`);
      const facts = [];
      if (stage.fell) {
        const name = stage.fell.leader.name ?? stage.fell.leader.symbol;
        facts.push(`昨天的龙头 ${name} 今天${stage.fell.today === null ? "没涨停" : `涨停，${boardsWords(stage.fell.today)}`}`);
      }
      facts.push(`${stage.fell ? "这条线今天" : ""}涨停 ${stage.limitUps} 家`);
      if ((stage.crowd || stage.waveEnd) && stage.leader) facts.push(`最高 ${stage.leader.boards} 板`);
      if (stage.waveEnd) facts.push(`晋级 ${stage.promoted} 只`);
      if (stage.crowd) facts.push("没到主线档");
      return { heads, facts };
    }
  }
}

/** The head of a line in the review tab: "主线 · 涨停 5 家", "启动第 2 天，在确认 · 涨停 4 家，晋级 2 只", "涨停 11 家，最高 2 板，没到主线档". */
export function stageLabel(stage) {
  const words = wordsOf(stage);
  if (words.head !== undefined) return `${words.head} · ${words.counts}`;
  return words.heads.length ? `${words.heads.join("；")} · ${words.facts.join("，")}` : words.facts.join("，");
}

/** A line's stage in the review's text: "主线。龙头 电科网安 4 板，涨停 5 家。" */
export function stageSentence(stage) {
  const words = wordsOf(stage);
  if (words.head !== undefined) return `${words.head}。${stage.leader ? `${dragonWords(stage.leader)}，` : ""}${words.counts}。`;
  return words.heads.length ? `${words.heads.join("；")}：${words.facts.join("，")}。` : `${words.facts.join("，")}。`;
}

/**
 * The stages in a headline: the main line with its dragon and limit-ups,
 * then the branch lines, the lines confirming and the lines launched, each
 * by name in the order given. "没有主线" when no line is the main line. The
 * days without a tier are not in it.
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
    `在确认：启动之后天天晋级 ${rules.confirmPromoted} 只以上；启动：当天涨停满 ${rules.launchLimitUps} 家，之前 ${rules.waveGapDays} 个交易日没有哪天满 ${rules.launchLimitUps} 家`;
}

/** The order a review lists a day's lines with a stage in: the main line, the branch lines, then 确认, 启动, and the days without a tier that are said. */
export const TIER_ORDER = Object.freeze([MAIN, BRANCH, CONFIRM, LAUNCH, null]);

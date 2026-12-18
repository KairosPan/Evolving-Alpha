// A line's features up to the close before the forecast day (asOf): each one
// sentence in plain Chinese that carries every number it is built from (the
// model's basis cites it, and the host checks the digits of a sentence
// against what it cites), with the same facts as data for the page and the
// tests. Pure: no file, no network, no clock. Nothing dated after asOf is
// read: day records, dates, daily bars and ledger events after it are left
// out. The notices are taken as given (cut at the freeze by the caller).
//
// It lays out facts and does not judge: there is no 破位 here (the owner has
// not said what it is), only how far a stock closed under the round's
// highest close, when there are daily closes to tell.
import { countsOf, roundStart } from "./line-days.mjs";
import { belongsOf, runsOf } from "./line-score.mjs";

export const FEATURE_KINDS = Object.freeze(["identity", "backRow", "height", "counts", "mix", "yesterdayUps", "notices", "catalyst", "market", "others"]);
export const BACK_ROW_DAYS = 3;
export const COUNT_DAYS = 5;
export const NOTICE_DAYS = 10;
export const DEFAULT_NOTICE_LIMIT = 20;
const MAX_HEIGHT_NAMES = 3;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const round1 = (value) => Math.round(value * 10) / 10;
const md = (date) => date.slice(5);
const abs1 = (value) => Math.abs(value).toFixed(1);
const signed = (value) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${abs1(value)}%`;
const closeText = (value) => (value > 0 ? `收涨 ${abs1(value)}%` : value < 0 ? `收跌 ${abs1(value)}%` : `平收 ${abs1(value)}%`);
const boards = (streak) => (streak === 1 ? "首板" : `${streak} 连板`);
const read = (record) => Boolean(record) && record.reasons === true;
const text = (value) => (typeof value === "string" ? value.trim() : "");
// A sentence of someone else's (the ledger's catalyst) without its own last stop, to go on after it.
const clause = (value) => text(value).replace(/[。；;，,.\s]+$/u, "");

/**
 * The features of one line, numbered f1… in the order of FEATURE_KINDS (one
 * identity feature per stock with an identity, the dragon first when the
 * rules named it and it has none):
 *   { id, kind, text, data }.
 *
 * - `asOf`: the close the features stand on (the trading day before the forecast);
 * - `line`: { name, catalyst, events: [{ date, what }] } as the ledger has it;
 * - `frozen`: { tagKeys, words }, which limit-ups are the line's (line-score.mjs);
 * - `records`: Map date -> day record (role-days.mjs); `dates`: the trading
 *   days up to asOf, oldest first (a day without a record is not read);
 * - `identities`: [{ symbol, name, identity, by: "owner"|"model", day, suffix }];
 * - `dragon`: dragonFor's ({ symbol, name, by }) or null;
 * - `members`: the frozen members (only their number is used here);
 * - `closes`: Map symbol -> { change } of asOf (%, from a quote or a daily bar);
 * - `bars`: Map symbol -> [{ date, close }] daily closes, oldest first, when
 *   there are any (for the round's highest close and a break day's close);
 * - `notices`: [{ symbol, name, time, title, words }] the members' cooling
 *   notices of the last NOTICE_DAYS days; `noticeLimit`: how many members were asked;
 * - `stage`: the mode tab's closing stage of asOf; `totals`: { up, down } of
 *   the market on asOf (the day record's when not given);
 * - `others`: [{ name, lineUp, lineUpBefore }] the other live lines;
 *   `newTags`: [{ tag, lineUp }] tags with limit-ups on asOf no line has.
 */
export function featuresOf({
  asOf, line = {}, frozen, records = new Map(), dates = [], identities = [], dragon = null, members = [], closes = new Map(),
  bars = new Map(), notices = [], noticeLimit = DEFAULT_NOTICE_LIMIT, stage = null, totals = null, others = [], newTags = [],
}) {
  const days = [...new Set(dates)].filter((date) => date <= asOf).sort();
  const recs = new Map([...records].filter(([date]) => date <= asOf));
  const belongs = belongsOf(frozen);
  const ctx = { asOf, days, recs, belongs, closes, bars, run: runsOf(recs), counts: countsOf({ dates: days, records: recs, belongs }) };
  const features = [];
  const add = (kind, made) => features.push({ id: `f${features.length + 1}`, kind, ...made });

  const people = identities.filter((item) => item && typeof item.symbol === "string");
  if (dragon && !people.some((item) => item.symbol === dragon.symbol)) people.unshift({ ...dragon, identity: null });
  for (const person of people) add("identity", identityOf(person, ctx));
  const named = new Set(people.map((item) => item.symbol));
  add("backRow", backRowOf(ctx, named));
  add("height", heightOf(ctx));
  add("counts", countsFeature(ctx));
  add("mix", mixOf(ctx));
  add("yesterdayUps", yesterdayUpsOf(ctx));
  add("notices", noticesOf(notices, members.length, noticeLimit));
  add("catalyst", catalystOf(line, asOf));
  add("market", marketOf(asOf, stage, totals ?? recs.get(asOf)?.totals ?? null));
  add("others", othersOf(asOf, others, newTags));
  return features;
}

// The line's limit-ups of a day as [symbol, entry]; null when the day was not read.
function upsOf(ctx, date) {
  const record = ctx.recs.get(date);
  if (!read(record)) return null;
  return Object.entries(record.up ?? {}).filter(([, entry]) => ctx.belongs(entry));
}
const previousDay = (ctx, date) => ctx.days[ctx.days.indexOf(date) - 1] ?? null;
const changeOf = (ctx, symbol) => {
  const change = ctx.closes.get(symbol)?.change;
  return finite(change) ? round1(change) : null;
};
// The stock's daily closes up to asOf, oldest first.
const barsOf = (ctx, symbol) => (ctx.bars.get(symbol) ?? []).filter((bar) => bar && bar.date <= ctx.asOf && finite(bar.close) && bar.close > 0)
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

function labelOf(person) {
  const suffix = text(person.suffix) ? `，${text(person.suffix)}` : "";
  if (!person.identity) {
    if (person.by === "rule") return "规则认的这一轮最高板";
    return `${person.by === "model" ? "模型提的" : "你定的"}总龙`;
  }
  if (person.by === "model") return `模型提的${person.identity}${suffix}${person.day ? `，${md(person.day)} 起` : ""}`;
  return `你定的${person.identity}${suffix}`;
}

function identityOf(person, ctx) {
  const { asOf } = ctx;
  const name = text(person.name) || person.symbol;
  const today = ctx.recs.get(asOf);
  const entry = read(today) ? today.up?.[person.symbol] : undefined;
  const change = changeOf(ctx, person.symbol);
  const data = {
    symbol: person.symbol, identity: person.identity ?? null, by: person.by ?? null, since: person.day ?? null,
    sealed: Boolean(entry), board: entry ? boards(ctx.run(asOf, person.symbol)) : null, change,
    lastSeal: null, lastBoard: null, breakDay: null, breakChange: null, unsealedDays: null, unread: null, drawdown: null, peakDate: null,
  };
  const parts = [];
  // asOf: sealed (its board) or not (touched, or at the limit-down), and the close.
  const closing = change === null ? "没有收盘价" : closeText(change);
  if (!read(today)) parts.push(`${md(asOf)} 没读到，${closing}`);
  else if (entry) parts.push(`${md(asOf)} 涨停，${data.board}，${closing}`);
  else {
    const how = today.down?.includes(person.symbol) ? "跌停" : today.broken?.includes(person.symbol) ? "碰板没封" : "没封板";
    parts.push(`${md(asOf)} ${how}，${closing}`);
  }
  // Not sealed on asOf: its last seal, the day after it and the days since without one.
  if (!entry) {
    const sealedDays = ctx.days.filter((date) => read(ctx.recs.get(date)) && ctx.recs.get(date).up?.[person.symbol]);
    const last = sealedDays.at(-1) ?? null;
    if (last === null) parts.push(`近 ${ctx.days.length} 个交易日的逐日记录里没有它的涨停`);
    else {
      const lastBoard = ctx.run(last, person.symbol);
      const breakDay = ctx.days[ctx.days.indexOf(last) + 1];
      const since = ctx.days.slice(ctx.days.indexOf(breakDay));
      const unsealed = since.filter((date) => read(ctx.recs.get(date))).length;
      const unread = since.length - unsealed;
      const closesOf = barsOf(ctx, person.symbol);
      const atBreak = closesOf.findIndex((bar) => bar.date === breakDay);
      const before = atBreak > 0 ? closesOf[atBreak - 1] : null;
      const breakChange = atBreak > 0 && before.date === last ? round1((closesOf[atBreak].close / before.close - 1) * 100) : null;
      Object.assign(data, { lastSeal: last, lastBoard: boards(lastBoard), breakDay, breakChange, unsealedDays: unsealed, unread: unread > 0 ? unread : null });
      const broke = lastBoard >= 2 ? `${md(last)} ${boards(lastBoard)}，${md(breakDay)} 断板` : `${md(last)} 首板，${md(breakDay)} 没再封`;
      const breakClose = breakChange === null ? "" : `，${lastBoard >= 2 ? "断板当天" : "那天"}${closeText(breakChange)}`;
      const run = unread > 0 ? `到 ${md(asOf)} 读到的 ${unsealed} 个交易日都没封板（另有 ${unread} 天没读到）` : `到 ${md(asOf)} 连续 ${unsealed} 个交易日没封板`;
      parts.push(`${broke}${breakClose}`, run);
    }
  }
  // How far asOf's close stands under the round's highest close: the closes
  // must reach back to the round's first day and forward to asOf.
  const start = roundStart(ctx.counts);
  if (start !== null) {
    const all = barsOf(ctx, person.symbol);
    const round = all.filter((bar) => bar.date >= start);
    const last = round.at(-1);
    if (!last || last.date !== asOf) parts.push("没有日线，算不了离这一轮最高收盘多远");
    else if (all[0].date > start) parts.push(`日线从 ${md(all[0].date)} 起，没盖住这一轮（${md(start)} 起），算不了离这一轮最高收盘多远`);
    else {
      const peak = round.reduce((top, bar) => (bar.close > top.close ? bar : top), round[0]);
      if (peak.date === asOf || peak.close <= last.close) parts.push("收盘是这一轮的最高收盘");
      else {
        data.drawdown = round1((1 - last.close / peak.close) * 100);
        data.peakDate = peak.date;
        parts.push(`比这一轮最高收盘（${md(peak.date)}）低 ${abs1(data.drawdown)}%`);
      }
    }
  }
  return { text: `${name}（${labelOf(person)}）：${parts.join("；")}`, data };
}

// The line's limit-ups of each of the last BACK_ROW_DAYS days' day before
// (the stocks with an identity left out), by what they did on the day.
function backRowOf(ctx, named) {
  const out = [];
  const pieces = [];
  for (const date of ctx.days.slice(-BACK_ROW_DAYS)) {
    const from = previousDay(ctx, date);
    if (!from) continue;
    const before = upsOf(ctx, from);
    const record = ctx.recs.get(date);
    if (before === null) { pieces.push(`${md(from)} 没读到`); continue; }
    if (!read(record)) { pieces.push(`${md(date)} 没读到`); continue; }
    const day = { from, date, total: 0, again: 0, touched: 0, untouched: 0, down: 0 };
    for (const [symbol] of before) {
      if (named.has(symbol)) continue;
      day.total += 1;
      if (record.up?.[symbol]) day.again += 1;
      else if (record.down?.includes(symbol)) day.down += 1;
      else if (record.broken?.includes(symbol)) day.touched += 1;
      else day.untouched += 1;
    }
    out.push(day);
    pieces.push(`${md(from)} 涨停的 ${day.total} 只，${md(date)} 再封 ${day.again} 只、碰板没封 ${day.touched} 只、没碰板 ${day.untouched} 只、跌停 ${day.down} 只`);
  }
  return { text: `后排近 ${BACK_ROW_DAYS} 个交易日（不算带身份的）：${pieces.join("；") || "没有可比的日子"}`, data: { days: out } };
}

const topOf = (ctx, date, ups) => {
  if (!ups || ups.length === 0) return null;
  const top = Math.max(...ups.map(([symbol]) => ctx.run(date, symbol)));
  return { top, stocks: ups.filter(([symbol]) => ctx.run(date, symbol) === top).map(([symbol, entry]) => ({ symbol, name: text(entry?.n) || symbol })) };
};

function heightOf(ctx) {
  const { asOf } = ctx;
  const now = topOf(ctx, asOf, upsOf(ctx, asOf));
  const data = { date: asOf, top: now?.top ?? null, names: now ? now.stocks.map((s) => s.name).slice(0, MAX_HEIGHT_NAMES) : [], before: null };
  const pieces = [];
  if (!read(ctx.recs.get(asOf))) pieces.push(`${md(asOf)} 没读到`);
  else if (!now) pieces.push(`${md(asOf)} 这条线没有涨停`);
  else pieces.push(`${md(asOf)} 这条线最高 ${now.top} 板（${data.names.join("、")}${now.stocks.length > MAX_HEIGHT_NAMES ? " 等" : ""}）`);
  const from = previousDay(ctx, asOf);
  const then = from ? topOf(ctx, from, upsOf(ctx, from)) : null;
  if (then && read(ctx.recs.get(asOf))) {
    const today = ctx.recs.get(asOf);
    const stocks = then.stocks.slice(0, MAX_HEIGHT_NAMES);
    const held = stocks.filter((s) => today.up?.[s.symbol]).map((s) => s.name);
    const broke = stocks.filter((s) => !today.up?.[s.symbol]).map((s) => s.name);
    data.before = { date: from, top: then.top, held, broke };
    if (stocks.length === 1) pieces.push(`${md(from)} 最高的 ${then.top} 板${stocks[0].name} ${md(asOf)} ${held.length ? "再封" : "断板"}`);
    else pieces.push(`${md(from)} 最高的 ${then.top} 板：${[...held.map((n) => `${n}再封`), ...broke.map((n) => `${n}断板`)].join("、")}（${md(asOf)}）`);
  }
  return { text: pieces.join("；"), data };
}

function countsFeature(ctx) {
  const { asOf } = ctx;
  const recent = ctx.counts.slice(-COUNT_DAYS);
  const day = (c) => (c.read ? `${md(c.date)} ${c.lineUp} 家${ctx.recs.get(c.date)?.truncated ? "（涨停池没读全）" : ""}` : `${md(c.date)} 没读到`);
  const start = roundStart(ctx.counts);
  const data = { days: recent.map((c) => ({ date: c.date, lineUp: c.read ? c.lineUp : null })), roundStart: start, peak: null, peakDate: null, share: null };
  let tail = "这一轮还没开始";
  if (start !== null) {
    const round = ctx.counts.filter((c) => c.read && c.date >= start);
    const peak = round.reduce((top, c) => (c.lineUp > top.lineUp ? c : top), round[0]);
    data.peak = peak.lineUp;
    data.peakDate = peak.date;
    const last = ctx.counts.at(-1);
    if (last?.date === asOf && last.read) {
      data.share = Math.round((last.lineUp / peak.lineUp) * 100);
      tail = `这一轮从 ${md(start)} 起，峰值 ${peak.lineUp} 家（${md(peak.date)}），${md(asOf)} 是峰值的 ${data.share}%`;
    } else tail = `这一轮从 ${md(start)} 起，峰值 ${peak.lineUp} 家（${md(peak.date)}），${md(asOf)} 没读到`;
  }
  return { text: `近 ${COUNT_DAYS} 个交易日这条线的涨停：${recent.map(day).join("、")}；${tail}`, data };
}

function mixOf(ctx) {
  const { asOf } = ctx;
  const ups = upsOf(ctx, asOf);
  if (ups === null) return { text: `${md(asOf)} 没读到`, data: { date: asOf, total: null, ladder: null, first: null } };
  const ladder = ups.filter(([symbol]) => ctx.run(asOf, symbol) >= 2).length;
  const first = ups.length - ladder;
  if (ups.length === 0) return { text: `${md(asOf)} 这条线涨停 0 家`, data: { date: asOf, total: 0, ladder: null, first: null } };
  return { text: `${md(asOf)} 这条线涨停 ${ups.length} 家：连板 ${ladder} 家、首板 ${first} 家`, data: { date: asOf, total: ups.length, ladder, first } };
}

function yesterdayUpsOf(ctx) {
  const { asOf } = ctx;
  const from = previousDay(ctx, asOf);
  const ups = from ? upsOf(ctx, from) : null;
  if (!from || ups === null) return { text: `${from ? md(from) : "前一个交易日"} 没读到`, data: { from, date: asOf, total: null, quoted: null, avg: null } };
  const changes = ups.map(([symbol]) => ctx.closes.get(symbol)?.change).filter(finite);
  const head = `${md(from)} 这条线涨停的 ${ups.length} 只`;
  if (ups.length === 0) return { text: head, data: { from, date: asOf, total: 0, quoted: null, avg: null } };
  if (changes.length === 0) return { text: `${head}，${md(asOf)} 都没有收盘价`, data: { from, date: asOf, total: ups.length, quoted: null, avg: null } };
  const avg = round1(changes.reduce((sum, change) => sum + change, 0) / changes.length);
  return { text: `${head}，${md(asOf)} 平均涨跌 ${signed(avg)}（报到 ${changes.length} 只）`, data: { from, date: asOf, total: ups.length, quoted: changes.length, avg } };
}

function noticesOf(notices, memberCount, limit) {
  const checked = Math.min(memberCount, limit);
  const note = memberCount > limit ? `（成员 ${memberCount} 只，公告只查了前 ${limit} 只）` : `（公告查了全部 ${memberCount} 只成员）`;
  const byWord = {};
  for (const notice of Array.isArray(notices) ? notices : []) {
    const word = text(notice?.words?.[0]) || "其他";
    byWord[word] = (byWord[word] ?? 0) + 1;
  }
  const total = Object.values(byWord).reduce((sum, n) => sum + n, 0);
  const data = { total, byWord, members: memberCount, limit: checked };
  if (total === 0) return { text: `近 ${NOTICE_DAYS} 天成员没有降温公告${note}`, data };
  const kinds = Object.entries(byWord).map(([word, n]) => `${word} ${n} 条`).join("、");
  return { text: `近 ${NOTICE_DAYS} 天成员的降温公告 ${total} 条：${kinds}${note}`, data };
}

function catalystOf(line, asOf) {
  const catalyst = clause(line?.catalyst);
  const events = (Array.isArray(line?.events) ? line.events : []).filter((e) => typeof e?.date === "string" && e.date <= asOf && text(e.what))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const latest = events.at(-1) ?? null;
  const pieces = [
    catalyst ? `账本里的催化：${catalyst}` : "账本里还没写这条线的催化",
    latest ? `记下的事件 ${events.length} 件，最近一件是 ${md(latest.date)}：${text(latest.what)}` : "账本里没记事件",
    "账本只记已经见报的事，还没到的要看消息",
  ];
  return { text: pieces.join("；"), data: { events: events.length, latest: latest?.date ?? null } };
}

function marketOf(asOf, stage, totals) {
  const up = finite(totals?.up) ? totals.up : null;
  const down = finite(totals?.down) ? totals.down : null;
  const count = up === null || down === null ? "家数没读到" : `涨停 ${up} 家、跌停 ${down} 家`;
  return { text: `${md(asOf)} 收盘全市场：${text(stage) || "阶段没有记"}；${count}`, data: { date: asOf, stage: text(stage) || null, up, down } };
}

function othersOf(asOf, others, newTags) {
  const lines = (Array.isArray(others) ? others : []).filter((o) => text(o?.name));
  const tags = (Array.isArray(newTags) ? newTags : []).filter((t) => text(t?.tag) && finite(t.lineUp));
  const count = (n) => (finite(n) ? `${n} 家` : "没读到");
  const head = lines.length
    ? lines.map((o) => `${text(o.name)}${finite(o.lineUp) ? " " : ""}${count(o.lineUp)}（前一天${finite(o.lineUpBefore) ? " " : ""}${count(o.lineUpBefore)}）`).join("、")
    : "没有别的活着的线";
  const tail = tags.length ? `新冒出来、还没归线的标签：${tags.map((t) => `${text(t.tag)} ${t.lineUp} 家`).join("、")}` : "没有新冒出来、还没归线的标签";
  return {
    text: `别的线 ${md(asOf)}：${head}；${tail}`,
    data: { others: lines.map((o) => ({ name: text(o.name), lineUp: finite(o.lineUp) ? o.lineUp : null, lineUpBefore: finite(o.lineUpBefore) ? o.lineUpBefore : null })),
      newTags: tags.map((t) => ({ tag: text(t.tag), lineUp: t.lineUp })) },
  };
}

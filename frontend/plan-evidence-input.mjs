// What a plan round reads, gathered from the workbench's services (design
// §7.4; plan rules 10–13): the input of plan-evidence.mjs buildPlanEvidence.
// The server hands in its services as getters; this module reads them and the
// book's files, and nothing of the owner's real trading — not the holdings
// service, not trades.jsonl: the account is the paper account.
//
// Each part that cannot be read is left empty and named in `missing`; the
// round goes on. Evidence too big even trimmed (buildPlanEvidence's
// RangeError) fails the round on record, so it is not built again at every
// look of its window.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beijing, inScope, limitPrices, rulesOn } from "./exchange-rules.mjs";
import { closingOf, readLooks } from "./look-log.mjs";
import { previousTradingDates } from "./market-calendar.mjs";
import { cardStages } from "./memory-book.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";
import { ACCOUNT_FILE, foldAccount } from "./paper-ledger.mjs";
import { MAX_CLOSED, MAX_CLOSES, TODAY_ROUNDS, bookParagraphs, buildPlanEvidence, planCodes, rankedMembers } from "./plan-evidence.mjs";
import { SYMBOL as STOCK_CODE } from "./plan-contract.mjs";
import { inForce } from "./plan-ledger.mjs";
import { streakOnDay } from "./source-fallback.mjs";

// The news of this many calendar days.
export const PLAN_NEWS_DAYS = 3;
// What one request of Tencent's carries; the calls go out together.
const QUOTES_A_CALL = 100;

const isText = (value) => typeof value === "string" && value.trim() !== "";
const calendarDaysTo = (date, n) => Array.from({ length: n }, (_, i) => {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - (n - 1 - i));
  return day.toISOString().slice(0, 10);
});

/**
 * The last close before the target day a quote gives, in cents; null when it
 * cannot be told. Close round (run after today's close): the quote's last.
 * The other rounds: a quote of today's session gives its previous close; one
 * still of an earlier session (before the open, Tencent may still show
 * yesterday's) gives its last, which is that session's close.
 */
export function prevCloseOfQuote(quote, round, today) {
  if (!quote || quote.quality === "missing" || quote.quality === "invalid") return null;
  let yuan;
  if (round === "close") yuan = quote.last;
  else {
    let day = null;
    try {
      day = typeof quote.quotedAt === "string" && Number.isFinite(Date.parse(quote.quotedAt)) ? beijing(new Date(quote.quotedAt)).date : null;
    } catch {
      day = null;
    }
    if (day === null) return null;
    yuan = day < today ? quote.last : day === today ? quote.previousClose : null;
  }
  return Number.isFinite(yuan) && yuan > 0 ? Math.round(yuan * 100) : null;
}

const positive = (cents) => Number.isInteger(cents) && cents > 0;

/**
 * A five-level book (market-provider parseTencentBooks: cents, its own time)
 * as the quote prevCloseOfQuote reads: prices in yuan, and "missing" without a
 * last or a time, as the market service says of such a quote.
 */
export function quoteOfBook(book) {
  const yuan = (cents) => (positive(cents) ? cents / 100 : null);
  const last = yuan(book?.last);
  const quotedAt = typeof book?.quotedAt === "string" ? book.quotedAt : null;
  return {
    symbol: book?.symbol ?? null, name: book?.name ?? null, last, previousClose: yuan(book?.prevClose), quotedAt,
    ...(last === null || quotedAt === null ? { quality: "missing" } : {}),
  };
}

/**
 * A stock's numbers of `date` from its book (parseTencentBooks's: cents,
 * shares): of today so far in the auction and midday rounds (the 12-21 design
 * §一), of the last closed day (read as the midday round) in the others. null
 * when the book is no usable quote of `date`: none, quoted on another day (a
 * suspended stock), without a last or an open, no previous close; in the
 * auction round, also one not quoted 09:25:00–09:29:59 (the open).
 * Percentages (2 decimals) are against `prevCloseCents`, amounts 万 yuan
 * (integers; amountWan from the quote's own 成交额). Flags only when true,
 * numbers only when read:
 *   midday:  { at, change, open, high?, low?, amountWan?, volumeVsPrev?, sealed?, sealWan?, touched?, down?, streak? }
 *   auction: { at, open, amountWan?, oneWord?, sealWan?, down? }
 * sealed: the last at the limit up and no asks; sealWan: bid 1's size at the
 * limit up x the limit up, left out when it rounds to 0; touched: the high at the limit up, not sealed; down:
 * the last (auction: the open) at the limit down; oneWord: opened at the limit
 * up with no asks. The limits are the quote's own, else the rules' from the
 * previous close when `scoped` (the account's scope), else none (no flag).
 * `lastDay`: the member's latest read day when it is the trading day before
 * `date`, else null — then no streak (sealed: lastDay's streak + 1) and no
 * volumeVsPrev (today's volume / lastDay's, both in shares).
 */
export function todayOf(book, { round, date, prevCloseCents, scoped = false, lastDay = null }) {
  if (!book || !positive(prevCloseCents) || !positive(book.open) || typeof book.quotedAt !== "string") return null;
  let when;
  try {
    when = beijing(book.quotedAt);
  } catch {
    return null;
  }
  if (when.date !== date) return null;
  const prev = prevCloseCents;
  const pct = (cents) => Math.round(((cents - prev) * 10_000) / prev) / 100;
  let limits = positive(book.limitUp) && positive(book.limitDown) ? { up: book.limitUp, down: book.limitDown } : null;
  if (!limits && scoped) {
    try {
      limits = limitPrices(prev, rulesOn(date));
    } catch {
      limits = null;
    }
  }
  const noAsks = !(book.asks ?? []).some((level) => level?.price > 0 && level?.qty > 0);
  const bid1 = book.bids?.[0];
  // A seal that rounds to 0 万 is not written (the flag still is).
  const sealWan = limits && bid1?.price === limits.up && bid1.qty > 0 ? Math.round((bid1.qty * limits.up) / 1_000_000) || null : null;
  const amountWan = Number.isFinite(book.amountYuan) && book.amountYuan >= 0 ? Math.round(book.amountYuan / 10_000) : null;
  const out = { at: when.clock };
  const put = (key, value) => { if (value !== null && value !== undefined) out[key] = value; };
  if (round === "auction") {
    if (when.clock < "09:25:00" || when.clock >= "09:30:00") return null;
    out.open = pct(book.open);
    put("amountWan", amountWan);
    if (limits && book.open === limits.up && noAsks) {
      out.oneWord = true;
      put("sealWan", sealWan);
    }
    if (limits && book.open === limits.down) out.down = true;
    return out;
  }
  if (!positive(book.last)) return null;
  out.change = pct(book.last);
  out.open = pct(book.open);
  if (positive(book.high)) out.high = pct(book.high);
  if (positive(book.low)) out.low = pct(book.low);
  put("amountWan", amountWan);
  const shares = Number.isFinite(book.volume) && book.volume >= 0;
  if (lastDay && shares && Number.isFinite(lastDay.volume) && lastDay.volume > 0)
    out.volumeVsPrev = Math.round((book.volume / lastDay.volume) * 100) / 100;
  if (!limits) return out;
  const sealed = book.last === limits.up && noAsks;
  if (sealed) {
    out.sealed = true;
    put("sealWan", sealWan);
  } else if (positive(book.high) && book.high >= limits.up) out.touched = true;
  if (book.last === limits.down) out.down = true;
  if (sealed && lastDay) {
    const before = Number.isFinite(lastDay.streak) && lastDay.streak > 0 ? lastDay.streak : lastDay.sealed === true ? null : 0;
    put("streak", before === null ? null : before + 1);
  }
  return out;
}

/**
 * @param {object} deps getters of the server's services, each called when needed:
 *   store() the workbench store; board() { factsOf }; themes() { list };
 *   answers() { latest }; account() the paper account ({ view }); flashes() { find };
 *   memory() { rules | view }; executor() { triggers: { symbols } }; plans() the
 *   plans' book, started; market() { quotes }; books(symbols) → the five-level
 *   books of `symbols` (market-provider parseTencentBooks's), read instead of the
 *   quotes, or null for none (the quotes then);
 *   lastHooks() the
 *   account's last good look's hooks ({ date, bookOf, openOf }) or null;
 *   dayRecords() → the closed days' pools by date (role-days.mjs days()), or null
 *   for a reader without them (then no limitUps); lookPools() → the last key board
 *   look's pools of today, { date, at, members: [{ symbol, name, streak }],
 *   brokenMembers: [symbol] or null when that pool was not read }, or null;
 *   whoLeads() the judgment file; lunhuiDir: references/lunhui; log(message).
 */
export function createPlanEvidenceReader({
  store, board, themes, answers, account, flashes, memory, executor, plans, market, books = null,
  lastHooks = () => null, dayRecords = null, lookPools = () => null, whoLeads, judgmentOf, lunhuiDir, log = () => {},
}) {
  // The book's paragraphs, read once: all their ids (preflight S20) and those the evidence carries.
  let book = null;
  function paragraphs() {
    if (book) return book;
    const list = JSON.parse(readFileSync(join(lunhuiDir, "paragraphs.json"), "utf8"));
    if (!Array.isArray(list)) throw new Error("书的段落文件格式不对");
    return (book = { ids: list.map((p) => p?.id).filter(isText), paragraphs: bookParagraphs(list) });
  }
  function bookIds() {
    try {
      return paragraphs().ids;
    } catch (error) {
      log(`书的段落号没读出来，预案里的段落号只认证据里的：${error?.message ?? error}`);
      return [];
    }
  }

  // The cards of the emotion cycle for `stage` and the stages either side of it
  // (the memory tab's order, round the cycle); a card file not yet reviewed by
  // the owner marks each card draft.
  function cardsAround(stage) {
    const file = JSON.parse(readFileSync(join(lunhuiDir, "cards", "emotion-cycle.json"), "utf8"));
    const cycle = MEMORY_STAGES.filter((s) => s !== ANY_STAGE);
    const at = cycle.indexOf(stage);
    if (at === -1) return [];
    const near = new Set([cycle[(at + cycle.length - 1) % cycle.length], stage, cycle[(at + 1) % cycle.length]]);
    const draft = !file?.reviewedOn;
    return (Array.isArray(file?.cards) ? file.cards : []).flatMap((card) => {
      const stages = cardStages(card, file.rows);
      if (!stages.some((s) => near.has(s))) return [];
      return [{ stages, kind: card.kind ?? null, text: card.text ?? null, sources: card.sources ?? [], ...(draft ? { draft: true } : {}) }];
    });
  }

  // A closed day's judgment and its record's readings; null when the day judged nothing.
  function closeOf(date) {
    const { records } = readLooks(store(), date);
    const closing = closingOf(records);
    if (!closing) return null;
    const record = records.findLast((r) => r.at === closing.at && r.keyTime === closing.keyTime);
    return {
      date, mode: closing.mode, stage: closing.stage, because: closing.because,
      reading: record?.snapshot?.reading ?? null, highLow: record?.snapshot?.highLow ?? null,
    };
  }

  // The lines of the closed day `date`: its themes with a line, the most
  // limit-ups that day first, one theme a line (`counted`: which stocks those
  // limit-ups were, on its list or not); each member with
  // the owner's identity (the theme member's role), the model's (the line's
  // last answer) and the rules' (the lead is "领涨"). The board's facts read
  // nothing of the holdings.
  async function linesOf(date) {
    const facts = await board().factsOf({ date });
    const roles = new Map();
    for (const theme of await themes().list())
      roles.set(theme.id, new Map([...(theme.cores ?? []), ...(theme.followers ?? [])].map((member) => [member.symbol, member.role])));
    const limitUps = (f) => f?.counts?.at(-1)?.lineUp ?? 0;
    const taken = new Set();
    const out = [];
    for (const f of (Array.isArray(facts) ? facts : []).filter((f) => isText(f?.line?.id)).sort((a, b) => limitUps(b) - limitUps(a))) {
      if (taken.has(f.line.id)) continue;
      taken.add(f.line.id);
      const answer = answers().latest(f.line.id);
      const said = new Map((answer?.answer?.stocks ?? []).map((stock) => [stock.symbol, stock.identity]));
      const owned = roles.get(f.themeId) ?? new Map();
      const members = (f.members ?? []).map((member) => ({
        symbol: member.symbol, name: member.name ?? null, short: member.short ?? null,
        days: Array.isArray(member.days) ? member.days.slice(-MAX_CLOSES) : [],
      }));
      out.push({
        name: f.line.name || f.themeName || "",
        tags: f.line.tags ?? [],
        catalysts: f.catalysts ?? [],
        counts: (f.counts ?? []).slice(-MAX_CLOSES).map(({ date: day, read, lineUp, firstBoards, marketUp, marketDown }) => ({ date: day, read, lineUp, firstBoards, marketUp, marketDown })),
        members,
        counted: new Set(f.counts?.at(-1)?.date === date ? f.counts.at(-1).symbols ?? [] : []),
        answer: answer ? { day: answer.day, conclusion: answer.answer?.conclusion ?? null, stage: answer.answer?.stage ?? null } : null,
        identities: new Map(members.map((member) => [member.symbol, {
          owner: owned.get(member.symbol) ?? null,
          model: said.get(member.symbol) ?? null,
          rule: f.lead?.symbol === member.symbol ? "领涨" : null,
        }])),
      });
    }
    return out;
  }

  // The market's limit-up stocks, on a list or not: a plan may buy any of them,
  // and the lists hold few (2026-12-23: 6 of the 30 on the main board, and not
  // the highest). Those of the last closed day (`dates`' last) from its kept pool
  // and, in the midday round, those sealed or broken today by the last look. Each
  // with the days it sealed of `dates` as the pool told them (no daily bar is
  // asked for it), the source's reason, its float cap (亿 yuan) and `lines`: the
  // places in `lines` of the lines that reason was counted in. Sealed today
  // first, then the highest board, then the earliest first seal. A pool the
  // source cut off (Tonghuashun gives one page, the latest seals first, so the
  // strongest are the ones lost) or that was not kept is said, and filled from
  // the members the close's look kept: Eastmoney's list is cut from the other end.
  // `boardOf(stock)`: the board a stock at the limit is on, by these pools — today's
  // in the midday round (`midday`, a look on hand or not), else that closed day's.
  function limitUpsOf(dates, lines, records, today, midday, missing) {
    const date = dates.at(-1);
    const record = records.get(date);
    const last = record?.up ?? {};
    const whole = Boolean(record?.up) && record.truncated !== true;
    const looked = whole ? [] : readLooks(store(), date).records.findLast((look) => look.keyTime === "15:00" && Array.isArray(look.members))?.members ?? [];
    const extra = new Map(looked.filter((member) => !last[member.symbol]).map((member) => [member.symbol, member]));
    if (!record?.up) missing.push(`${date} 的涨停池（${extra.size ? "没存下，用的是收盘看盘那份，没有封板时刻和原因" : "没存下"}）`);
    else if (!whole) missing.push(`${date} 的涨停池（来源只给了 ${Object.keys(last).length} 只，${extra.size ? `用收盘看盘那份补了 ${extra.size} 只，可能仍不全` : "封得最早、最强的可能不在里面"}）`);
    const partly = dates.slice(0, -1).filter((day) => !records.get(day)?.up || records.get(day).truncated === true);
    if (partly.length) missing.push(`涨停池（${partly.join("、")} 没存全，那${partly.length > 1 ? "几" : ""}天封没封不一定）`);
    const now = new Map((today?.members ?? []).map((member) => [member.symbol, member]));
    const symbols = new Set([...Object.keys(last), ...extra.keys(), ...now.keys(), ...(today?.brokenMembers ?? [])]);
    const stocks = [...symbols].map((symbol) => {
      const days = [];
      let kept = null, keptOn = null;
      for (const day of dates) {
        const up = records.get(day)?.up?.[symbol];
        if (!up) continue;
        [kept, keptOn] = [up, day];
        const run = streakOnDay(symbol, day, records);
        days.push(Object.fromEntries(Object.entries({
          date: day, sealed: true, one: up.t === "一字板" ? true : null, first: up.f, last: up.l, broken: up.b, boardType: up.t,
          turnover: Number.isFinite(up.o) ? Math.round(up.o * 100) / 100 : null, seal: up.a, streak: run?.streak ?? up.s,
          // A day of the run not kept, or cut off: it may be more.
          streakAtLeast: run?.sure === false ? true : null,
        }).filter(([, value]) => value !== null && value !== undefined)));
      }
      if (extra.has(symbol)) days.push({ date, sealed: true, streak: extra.get(symbol).streak });
      const within = lines.flatMap((line, at) => (line.counted.has(symbol) ? [at] : []));
      return {
        symbol, name: kept?.n ?? now.get(symbol)?.name ?? extra.get(symbol)?.name ?? null, ...(within.length ? { lines: within } : {}),
        ...(kept?.r ? { reason: kept.r, ...(keptOn === date ? {} : { reasonOn: keptOn }) } : {}), ...(Number.isFinite(kept?.c) ? { floatYi: Math.round(kept.c / 1e7) / 10 } : {}), days,
      };
    });
    const lastOf = (stock) => (stock.days.at(-1)?.date === date ? stock.days.at(-1) : null);
    const height = (stock) => now.get(stock.symbol)?.streak ?? lastOf(stock)?.streak ?? 0;
    const seal = (stock) => lastOf(stock)?.first ?? Infinity;
    // The board of one sealed now: the look's own count; else one more than that day's, or its first
    // when that day's pool is whole and has not got it; else it cannot be told (null).
    const boardToday = (stock) => now.get(stock.symbol)?.streak ?? (lastOf(stock) ? lastOf(stock).streak + 1 : whole ? 1 : null);
    return {
      date,
      ...(today ? { now: beijing(new Date(today.at)).clock } : {}),
      boardOf: (stock) => (midday ? boardToday(stock) : lastOf(stock)?.streak ?? null),
      stocks: stocks.sort((a, b) => Number(now.has(b.symbol)) - Number(now.has(a.symbol)) || height(b) - height(a) || seal(a) - seal(b) || (a.symbol < b.symbol ? -1 : 1)),
    };
  }

  // A stock's open as the auction round reads it, from the account's last look:
  // price, change, the auction's amount (only from a 09:25–09:30 book), 一字 and its seal (万 yuan).
  function auctionStockOf(symbol, hooks) {
    let open = null;
    let quote = null;
    try {
      open = hooks?.openOf(symbol) ?? null;
      quote = hooks?.bookOf(symbol) ?? null;
    } catch { /* not read: left empty */ }
    const prev = Number.isInteger(quote?.prevClose) && quote.prevClose > 0 ? quote.prevClose : null;
    if (!open) return { symbol, name: quote?.name ?? null, openCents: null };
    return {
      symbol, name: quote?.name ?? null, openCents: open.open,
      openChangePct: prev === null ? null : Math.round(((open.open - prev) * 10_000) / prev) / 100,
      auctionAmountWan: open.fromAuction === true && Number.isFinite(open.volume) ? Math.round((open.volume * open.open) / 1_000_000) : null,
      oneWord: open.oneWord === true,
      sealWan: open.oneWord === true ? Math.round((open.sealQty * open.open) / 1_000_000) : 0,
    };
  }

  /** buildPlanEvidence's input for the target trading day `date`, the round started at `atIso`. */
  async function input(round, date, atIso) {
    const at = new Date(atIso);
    const { date: today } = beijing(at);
    const missing = [];
    const say = (what, error) => log(`预案证据（${round} ${date}）的${what}没读出来：${error?.message ?? error}`);
    const read = async (what, fn, fallback) => {
      try {
        return await fn();
      } catch (error) {
        missing.push(what);
        say(what, error);
        return fallback;
      }
    };
    // The last closed trading day: today in the close round, the one before today in the others.
    const lastClosed = await read("最近的收盘日", () => (round === "close" ? today : previousTradingDates(today, 1)[0] ?? null), null);
    if (lastClosed === null && !missing.includes("最近的收盘日")) missing.push("最近的收盘日");

    // The market: the last five closes, and today's looks in the midday round.
    const closeDates = lastClosed ? await read("最近几天的收盘", () => [lastClosed, ...previousTradingDates(lastClosed, MAX_CLOSES - 1)].reverse(), []) : [];
    const closes = [];
    for (const day of closeDates) {
      const close = await read(`${day} 的收盘`, () => closeOf(day), null);
      if (close) closes.push(close);
      else {
        if (!missing.includes(`${day} 的收盘`)) missing.push(`${day} 的收盘`);
        closes.push({ date: day, mode: null, stage: null, because: null, reading: null, highLow: null });
      }
    }
    const todayLooks = round === "midday"
      ? await read("今天的看盘", () => readLooks(store(), today).records.map((record) => ({
        keyTime: record.keyTime ?? null, judged: record.judged ?? null, reading: record.snapshot?.reading ?? null,
      })), [])
      : [];

    const lines = lastClosed ? await read("线", () => linesOf(lastClosed), []) : [];
    // The market's limit-ups; in the midday round the last look's of today too.
    let limitUps = null, boardOf = () => null;
    if (typeof dayRecords === "function" && closeDates.length) {
      let pools = null;
      if (round === "midday") {
        try {
          const got = lookPools();
          if (got?.date === today && Array.isArray(got.members) && Number.isFinite(Date.parse(got.at))) pools = got;
        } catch { /* none */ }
        // The 11:30 look may have come late, or not at all: which one this is, is said.
        const clock = pools && beijing(new Date(pools.at)).clock;
        if (!pools) missing.push("今天上午的涨停池");
        else if (clock < "11:30:00") missing.push(`今天上午的涨停池（只有 ${clock} 那一眼的）`);
        if (pools && !Array.isArray(pools.brokenMembers)) missing.push("今天上午的炸板池");
      }
      const found = await read("涨停池", () => limitUpsOf(closeDates, lines, dayRecords(), pools, round === "midday", missing), null);
      if (found) ({ boardOf, ...limitUps } = found);
    }

    // The paper account: its view (the notices are the only words of its own it keeps), the last ten closed, settings and gates.
    const view = await read("账户", () => account().view(), null);
    const closed = await read("了结", () => foldAccount(store().readLines(ACCOUNT_FILE).records).closed.slice(-MAX_CLOSED), []);

    // News: every kept flash of the last three days naming a line, a tag, a member, a limit-up or a stock the account holds.
    const words = new Set();
    for (const line of lines) {
      words.add(line.name);
      for (const tag of line.tags) words.add(tag);
      for (const member of line.members) words.add(member.name);
    }
    for (const stock of limitUps?.stocks ?? []) words.add(stock.name);
    for (const position of view?.positions ?? []) words.add(position.name);
    const news = await read("消息", () => flashes().find({
      dates: calendarDaysTo(today, PLAN_NEWS_DAYS), words: [...words].filter(isText), max: Infinity,
    }).map(({ time, title }) => ({ time, title })), []);

    // The rules: the owner's in full, the who-leads judgment, the cards of the stage now and either side, the book.
    const owner = await read("所有者的规矩", () => {
      const kept = memory();
      const rules = typeof kept.rules === "function" ? kept.rules() : kept.view().rules;
      return (rules ?? []).map((rule) => rule?.text).filter(isText);
    }, []);
    const judgment = await read("判法", () => judgmentOf(whoLeads()), null);
    const stage = todayLooks.findLast((look) => isText(look.judged?.stage))?.judged.stage ?? closes.findLast((close) => close.stage)?.stage ?? null;
    let cards = [];
    if (stage) cards = await read("卡片", () => cardsAround(stage), []);
    else missing.push("卡片（阶段没读出来）");
    const bookParas = await read("书", () => paragraphs().paragraphs, []);

    // The auction round: the 09:25 look, the open of each stock the plan watches, today's orders, the version it revises.
    let hooks = null;
    try {
      const last = lastHooks();
      hooks = last?.date === today ? last : null;
    } catch { /* no look */ }
    let auction = null;
    if (round === "auction") {
      const watched = await read("预案盯的股票", () => executor().triggers.symbols(), []);
      const stocks = watched.map((symbol) => auctionStockOf(symbol, hooks));
      const unread = stocks.filter((stock) => stock.openCents === null).length;
      if (unread > 0) missing.push(`开盘（${unread} 只没读到）`);
      const previous = await read("盘前那一版", () => inForce(plans().day(today), at)?.plan ?? null, null);
      auction = { look: null, stocks, orders: view?.orders ?? [], previous };
    }
    const ownerVoided = await read("所有者作废过的", () => [...plans().day(date).voidedSymbols], []);

    // Every stock in the evidence, with its last close before the target day:
    // the close round's from the quotes after the close; the others' from the
    // account's book of today, else the quotes (prevCloseOfQuote). All are asked,
    // what matters first, so a call that fails costs the least that it can: the
    // account's positions and orders, the auction's watched stocks, every code the
    // last version names; then the lines' members (plan-evidence rankedMembers)
    // that are in the account's scope, every line's first, then every line's
    // second…; then the limit-ups in scope; then the last closed trades' codes; then
    // the owner's voided codes; then the members and the limit-ups out of scope. Only well-formed codes are asked
    // (a malformed stored value would fail its whole call of quotes).
    // Five-level books (`books`) are asked instead of the quotes, the same codes in
    // the same calls, and the previous close of each is read as a quote
    // (quoteOfBook, prevCloseOfQuote); each stock's numbers (todayOf: of today in
    // the auction and midday rounds, of the last closed day in the others) come
    // from the book its previous close came from, the account's or the one asked,
    // and nothing else is asked for them. With no `books`, the quotes are asked,
    // and only the account's books give the numbers.
    const named = new Map();
    const add = (symbol, name) => {
      if (!isText(symbol)) return;
      if (!named.get(symbol)) named.set(symbol, isText(name) ? name : null);
    };
    for (const line of lines) for (const member of line.members) add(member.symbol, member.name);
    const ups = limitUps?.stocks ?? [];
    for (const stock of ups) add(stock.symbol, stock.name);
    // The account's own: its positions and orders, the auction's watched stocks, the last
    // version's buys and holds and then every other code it names (planCodes).
    const own = [...(view?.positions ?? []), ...(view?.orders ?? []), ...(auction?.stocks ?? []),
      ...(auction?.previous?.buys ?? []), ...(auction?.previous?.holds ?? []),
      ...planCodes(auction?.previous).map((symbol) => ({ symbol, name: null }))];
    const sold = closed.filter((item) => isText(item?.symbol) && STOCK_CODE.test(item.symbol));
    for (const item of [...own, ...sold]) add(item?.symbol, item?.name);
    for (const symbol of ownerVoided) add(symbol, null);
    const ranked = lines.map((line) => rankedMembers(line, round));
    const byRank = (want) => {
      const out = [];
      for (let rank = 0; ranked.some((members) => rank < members.length); rank++) {
        for (const members of ranked) if (rank < members.length && want(members[rank].symbol)) out.push(members[rank].symbol);
      }
      return out;
    };
    const scoped = (symbol) => inScope({ symbol, name: named.get(symbol) }).ok;
    const asked = [...new Set([
      ...own.map((item) => item?.symbol), ...byRank(scoped), ...ups.map((stock) => stock.symbol).filter(scoped), ...sold.map((item) => item.symbol), ...ownerVoided,
      ...byRank((symbol) => !scoped(symbol)), ...ups.map((stock) => stock.symbol),
    ].filter((symbol) => isText(symbol) && STOCK_CODE.test(symbol)))];
    const prevClose = new Map();
    const todayRound = TODAY_ROUNDS.has(round);
    const bookFor = new Map(); // the book each code's previous close came from
    if (round !== "close" && hooks) {
      for (const symbol of asked) {
        try {
          const book = hooks.bookOf(symbol);
          const prev = book?.prevClose;
          if (Number.isInteger(prev) && prev > 0) {
            prevClose.set(symbol, prev);
            bookFor.set(symbol, book);
          }
        } catch { /* asked of the quotes below */ }
      }
    }
    const rest = asked.filter((symbol) => !prevClose.has(symbol));
    // With no books to read (a server handed its own market without planBooks), the quotes: the
    // previous closes, and no numbers of the day for what is asked.
    const fromBooks = typeof books === "function";
    const readBooks = async (symbols) => {
      const got = await books(symbols);
      return (Array.isArray(got) ? got : []).filter((book) => isText(book?.symbol) && symbols.includes(book.symbol));
    };
    const ask = async (batch) => {
      let quotes;
      if (fromBooks) {
        const read = await readBooks(batch);
        for (const book of read) bookFor.set(book.symbol, book);
        quotes = read.map(quoteOfBook);
      } else ({ quotes } = await market().quotes(batch));
      for (const quote of quotes ?? []) {
        const cents = prevCloseOfQuote(quote, round, today);
        if (cents !== null) prevClose.set(quote.symbol, cents);
        if (!named.get(quote.symbol) && isText(quote.name) && quote.name !== quote.symbol) named.set(quote.symbol, quote.name);
      }
    };
    const batches = Array.from({ length: Math.ceil(rest.length / QUOTES_A_CALL) }, (_, i) => rest.slice(i * QUOTES_A_CALL, (i + 1) * QUOTES_A_CALL));
    // A call that fails is asked once more: it carries a hundred stocks.
    await Promise.all(batches.map((batch) => ask(batch).catch(() => ask(batch)).catch((error) => say("报价", error))));
    // Read last: the 09:25 look is taken at 09:25:30, five seconds before this round starts.
    if (auction) auction.look = await read("09:25 的竞价看盘", () => {
      const found = readLooks(store(), today).records.findLast((record) => record.kind === "auction" && record.keyTime === "09:25");
      if (!found) throw new Error("今天没有 09:25 那一眼");
      return found.auction ?? null;
    }, null);
    const unpriced = asked.filter((symbol) => !prevClose.has(symbol)).length;
    if (unpriced > 0) missing.push(`昨收（${unpriced} 只没读到）`);
    const stocks = new Map([...named].map(([symbol, name]) => [symbol, { name, prevCloseCents: prevClose.get(symbol) ?? null }]));
    // A stock that broke today has no name in the look's pool: the quote's.
    for (const stock of ups) stock.name ??= named.get(stock.symbol) ?? null;

    // Each member's and each limit-up's numbers from its book: of today so far, or in the close and pre
    // rounds of the last closed day whole (its daily bar may not be read yet). One with none is counted.
    const session = todayRound ? date : lastClosed;
    if (session) {
      let before = null;
      try {
        before = previousTradingDates(session, 1)[0] ?? null;
      } catch { /* no day before: no streak, no volumeVsPrev */ }
      const without = new Set();
      const upOf = new Map(ups.map((stock) => [stock.symbol, stock]));
      for (const member of [...lines.flatMap((line) => line.members), ...ups]) {
        // A limit-up has no volume of the day before; its board is the pools' (boardOf), a member's too when it is one.
        const up = upOf.get(member.symbol);
        const lastDay = member === up ? null : member.days.findLast((day) => day !== null && typeof day === "object" && day.known !== false && (todayRound || day.date <= before)) ?? null;
        const book = bookFor.get(member.symbol);
        let numbers = null;
        try {
          numbers = todayOf(book, {
            // A closed day's are read as the midday round's, against that day's own previous close.
            round: todayRound ? round : "midday", date: session, prevCloseCents: (todayRound ? prevClose.get(member.symbol) : book?.prevClose) ?? null,
            scoped: scoped(member.symbol), lastDay: lastDay && lastDay.date === before ? lastDay : null,
          });
        } catch (error) {
          say(`${member.symbol} ${session} 的数`, error);
        }
        const board = numbers?.sealed && up ? boardOf(up) : null;
        if (board) numbers.streak = board;
        if (!numbers) without.add(member.symbol);
        else if (todayRound) member.today = numbers;
        else {
          const { at: _, ...rest } = numbers;
          member.atClose = { date: session, ...rest };
        }
      }
      if (without.size > 0) missing.push(`${todayRound ? "今天的数" : `${session} 收盘的数`}（${without.size} 只没读到）`);
    }

    return {
      date, round, at: atIso,
      market: { closes, today: todayLooks },
      lines,
      limitUps,
      forecast: null,
      auction,
      account: view,
      closed,
      settings: view?.settings ?? null,
      locks: view?.locks ?? null,
      news,
      rules: { owner, judgment, cards, book: bookParas },
      stocks,
      ownerVoided,
      missing,
    };
  }

  // A round's frozen evidence; too big even trimmed: the round fails on record.
  async function evidence(round, date, atIso) {
    const gathered = await input(round, date, atIso);
    try {
      return buildPlanEvidence(gathered);
    } catch (error) {
      if (error instanceof RangeError) {
        try {
          plans().append({
            v: 1, kind: "round", id: `${date}:${round}:1`, date, round, try: 1, run: null, ok: false,
            code: "EVIDENCE_TOO_BIG", why: "证据裁到底还是太大，模型一次读不下，这一轮没跑",
          });
        } catch (failed) {
          log(`预案 ${round}（${date}）证据太大，这一轮没记上：${failed?.message ?? failed}`);
        }
      }
      throw error;
    }
  }

  return { input, evidence, bookIds };
}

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
import { beijing, inScope } from "./exchange-rules.mjs";
import { closingOf, readLooks } from "./look-log.mjs";
import { previousTradingDates } from "./market-calendar.mjs";
import { cardStages } from "./memory-book.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";
import { ACCOUNT_FILE, foldAccount } from "./paper-ledger.mjs";
import { MAX_CLOSED, MAX_CLOSES, MAX_LINES, MAX_NEWS, bookParagraphs, buildPlanEvidence, keptMembers, planCodes } from "./plan-evidence.mjs";
import { SYMBOL as STOCK_CODE } from "./plan-contract.mjs";
import { inForce } from "./plan-ledger.mjs";

// At most this many stocks' last closes asked a reading; the news of this many calendar days.
export const PLAN_MAX_STOCKS = 80;
export const PLAN_NEWS_DAYS = 3;
const QUOTES_A_CALL = 20;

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

/**
 * @param {object} deps getters of the server's services, each called when needed:
 *   store() the workbench store; board() { factsOf }; themes() { list };
 *   answers() { latest }; account() the paper account ({ view }); flashes() { find };
 *   memory() { rules | view }; executor() { triggers: { symbols } }; plans() the
 *   plans' book, started; market() { quotes }; lastHooks() the account's last
 *   good look's hooks ({ date, bookOf, openOf }) or null; whoLeads() the
 *   judgment file; lunhuiDir: references/lunhui; log(message).
 */
export function createPlanEvidenceReader({
  store, board, themes, answers, account, flashes, memory, executor, plans, market,
  lastHooks = () => null, whoLeads, judgmentOf, lunhuiDir, log = () => {},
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
  // limit-ups that day first, one theme a line, eight at most; each member with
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
      if (taken.has(f.line.id) || out.length >= MAX_LINES) continue;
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

    // The paper account: its view (the notices are the only words of its own it keeps), the last ten closed, settings and gates.
    const view = await read("账户", () => account().view(), null);
    const closed = await read("了结", () => foldAccount(store().readLines(ACCOUNT_FILE).records).closed.slice(-MAX_CLOSED), []);

    // News: the kept flashes of the last three days naming a line, a tag, a member or a stock the account holds.
    const words = new Set();
    for (const line of lines) {
      words.add(line.name);
      for (const tag of line.tags) words.add(tag);
      for (const member of line.members) words.add(member.name);
    }
    for (const position of view?.positions ?? []) words.add(position.name);
    const news = await read("消息", () => flashes().find({
      dates: calendarDaysTo(today, PLAN_NEWS_DAYS), words: [...words].filter(isText), max: MAX_NEWS, newest: true,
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
      const look = await read("09:25 的竞价看盘", () => {
        const found = readLooks(store(), today).records.findLast((record) => record.kind === "auction" && record.keyTime === "09:25");
        if (!found) throw new Error("今天没有 09:25 那一眼");
        return found.auction ?? null;
      }, null);
      const watched = await read("预案盯的股票", () => executor().triggers.symbols(), []);
      const stocks = watched.map((symbol) => auctionStockOf(symbol, hooks));
      const unread = stocks.filter((stock) => stock.openCents === null).length;
      if (unread > 0) missing.push(`开盘（${unread} 只没读到）`);
      const previous = await read("盘前那一版", () => inForce(plans().day(today), at)?.plan ?? null, null);
      auction = { look, stocks, orders: view?.orders ?? [], previous };
    }
    const ownerVoided = await read("所有者作废过的", () => [...plans().day(date).voidedSymbols], []);

    // Every stock in the evidence, with its last close before the target day:
    // the close round's from the quotes after the close; the others' from the
    // account's book of today, else the quotes (prevCloseOfQuote). 80 at most
    // asked, what matters first: the account's positions and orders, the
    // auction's watched stocks, every code the last version names; then the
    // members the evidence keeps (plan-evidence keptMembers) that are in the
    // account's scope, every line's first, then every line's second…; then the
    // last closed trades' codes; then the owner's voided codes; then the kept
    // members out of scope, the same way. Only well-formed codes are asked (a
    // malformed stored value would fail its whole call of quotes).
    // A member a line does not keep is neither named nor asked: it is not in the evidence.
    const named = new Map();
    const add = (symbol, name) => {
      if (!isText(symbol)) return;
      if (!named.get(symbol)) named.set(symbol, isText(name) ? name : null);
    };
    const kept = lines.map((line) => keptMembers(line, round));
    lines.forEach((line, i) => {
      const keeps = new Set(kept[i].map((member) => member.symbol));
      for (const member of line.members) if (keeps.has(member.symbol)) add(member.symbol, member.name);
    });
    // The account's own: its positions and orders, the auction's watched stocks, the last
    // version's buys and holds and then every other code it names (planCodes).
    const own = [...(view?.positions ?? []), ...(view?.orders ?? []), ...(auction?.stocks ?? []),
      ...(auction?.previous?.buys ?? []), ...(auction?.previous?.holds ?? []),
      ...planCodes(auction?.previous).map((symbol) => ({ symbol, name: null }))];
    const sold = closed.filter((item) => isText(item?.symbol) && STOCK_CODE.test(item.symbol));
    for (const item of [...own, ...sold]) add(item?.symbol, item?.name);
    for (const symbol of ownerVoided) add(symbol, null);
    const byRank = (want) => {
      const out = [];
      for (let rank = 0; kept.some((members) => rank < members.length); rank++) {
        for (const members of kept) if (rank < members.length && want(members[rank].symbol)) out.push(members[rank].symbol);
      }
      return out;
    };
    const scoped = (symbol) => inScope({ symbol, name: named.get(symbol) }).ok;
    const wanted = [...new Set([
      ...own.map((item) => item?.symbol), ...byRank(scoped), ...sold.map((item) => item.symbol), ...ownerVoided, ...byRank((symbol) => !scoped(symbol)),
    ].filter((symbol) => isText(symbol) && STOCK_CODE.test(symbol)))];
    const asked = wanted.slice(0, PLAN_MAX_STOCKS);
    if (wanted.length > asked.length) missing.push(`昨收（只查了前 ${PLAN_MAX_STOCKS} 只，${wanted.length - asked.length} 只没查）`);
    const prevClose = new Map();
    if (round !== "close" && hooks) {
      for (const symbol of asked) {
        try {
          const prev = hooks.bookOf(symbol)?.prevClose;
          if (Number.isInteger(prev) && prev > 0) prevClose.set(symbol, prev);
        } catch { /* asked of the quotes below */ }
      }
    }
    const rest = asked.filter((symbol) => !prevClose.has(symbol));
    for (let start = 0; start < rest.length; start += QUOTES_A_CALL) {
      try {
        const { quotes } = await market().quotes(rest.slice(start, start + QUOTES_A_CALL));
        for (const quote of quotes ?? []) {
          const cents = prevCloseOfQuote(quote, round, today);
          if (cents !== null) prevClose.set(quote.symbol, cents);
          if (!named.get(quote.symbol) && isText(quote.name) && quote.name !== quote.symbol) named.set(quote.symbol, quote.name);
        }
      } catch (error) {
        say("报价", error);
      }
    }
    const unpriced = asked.filter((symbol) => !prevClose.has(symbol)).length;
    if (unpriced > 0) missing.push(`昨收（${unpriced} 只没读到）`);
    const stocks = new Map([...named].map(([symbol, name]) => [symbol, { name, prevCloseCents: prevClose.get(symbol) ?? null }]));

    return {
      date, round, at: atIso,
      market: { closes, today: todayLooks },
      lines,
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
            code: "EVIDENCE_TOO_BIG", why: "证据裁到底还超过 200 KB，这一轮没跑",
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

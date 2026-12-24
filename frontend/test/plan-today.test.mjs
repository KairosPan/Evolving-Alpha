// Today's numbers of each kept member in the auction and midday rounds (the 12-21 design
// §一): read by the plan evidence's reader from the books its previous closes come from.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTencentBooks, parseTencentQuotes } from "../market-provider.mjs";
import { readOpen } from "../paper-book.mjs";
import { ROUNDS } from "../plan-contract.mjs";
import { createPlanEvidenceReader, prevCloseOfQuote, quoteOfBook } from "../plan-evidence-input.mjs";
import { buildPlanEvidence } from "../plan-evidence.mjs";
import { createStore } from "../workbench-store.mjs";
import { book, quoteLine } from "./fixtures/paper-books.mjs";

const TARGET = "2026-12-21";
const AT = {
  close: "2026-12-18T21:00:00+08:00", pre: "2026-12-21T08:55:00+08:00",
  auction: "2026-12-21T09:25:35+08:00", midday: "2026-12-21T11:35:00+08:00",
};

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A member's day as role-tracks daysOf writes it: read, quiet unless `over` says otherwise.
const day = (date, over = {}) => ({
  date, inWindow: true, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, sourceStreak: null, boardType: null, change: 1.2, close: 10, previousClose: 9.88,
  turnover: null, seal: null, volume: 20_000_000, previousVolume: 18_000_000, streak: 0, previousStreak: 0, previousLast: null, gain: null, since: null,
  ...over,
});
const DAYS = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
const days = (last = {}) => DAYS.map((date, i) => (i === DAYS.length - 1 ? day(date, last) : day(date)));

// The board's closed-day facts: one line a list of members, the first its rule's 领涨.
const factOf = (name, members, { lead = members[0]?.symbol, lineUp = 10 } = {}) => ({
  themeId: `t-${name}`, themeName: name, line: { id: `l-${name}`, name, tags: [] }, catalysts: [],
  members: members.map(({ symbol, name: stock, days: own = days() }) => ({ symbol, name: stock, short: null, days: own })),
  counts: [{ date: "2026-12-18", read: true, lineUp }], lead: lead ? { symbol: lead } : null,
});

// The quote text Tencent would send for `books` (paper-books' quoteLine), so the real parsers read it.
const textOf = (books) => books.map(quoteLine).join("\n");

/**
 * The plan evidence's reader on stubs. `books`: Book by code, what Tencent answers (a code not in
 * it is not answered); both the market's quotes and the five-level books are read from that same
 * text, and every call is kept in `calls` as [kind, codes]. `hooks`: the account's last look.
 */
function readerWith(t, { facts, books = {}, hooks = null, watched = [], noBooks = false }) {
  const calls = [];
  const answered = Object.values(books);
  const store = createStore({ dir: tempDir(t, "plan-today-") });
  const reader = createPlanEvidenceReader({
    store: () => store,
    board: () => ({ factsOf: async () => facts }),
    themes: () => ({ list: async () => [] }),
    answers: () => ({ latest: () => null }),
    account: () => ({ view: () => ({ readable: true, cashCents: 10_000_000, positions: [], orders: [] }) }),
    flashes: () => ({ find: () => [] }),
    memory: () => ({ rules: () => [] }),
    executor: () => ({ triggers: { symbols: () => watched } }),
    plans: () => ({ day: () => ({ voidedSymbols: new Set(), versions: [] }) }),
    market: () => ({
      quotes: async (symbols) => {
        calls.push(["quotes", [...symbols]]);
        return { quotes: parseTencentQuotes(textOf(answered), symbols).map((quote) => ({ ...quote, quality: quote.quotedAt ? "live" : "missing" })) };
      },
    }),
    books: noBooks ? null : async (symbols) => {
      calls.push(["books", [...symbols]]);
      return parseTencentBooks(textOf(answered), symbols);
    },
    lastHooks: () => hooks,
    whoLeads: () => null,
    judgmentOf: () => null,
    lunhuiDir: tempDir(t, "plan-today-lunhui-"),
  });
  return { calls, input: (round) => reader.input(round, TARGET, AT[round]) };
}

const membersOf = (gathered) => new Map(gathered.lines.flatMap((line) => line.members).map((m) => [m.symbol, m]));

// The account's last look of today, as plan-evidence-input reads its hooks: today's books of the watched stocks.
function hooksOf(books) {
  const by = new Map(books.map((b) => [b.symbol, b]));
  return {
    date: TARGET,
    bookOf: (symbol) => by.get(symbol) ?? null,
    openOf: (symbol) => {
      const open = readOpen(by.get(symbol));
      return open ? { ...open, fromAuction: true } : null;
    },
  };
}

test("midday: each kept member's today from its book — sealed with its seal and streak, touched and fell back, at the limit down, quiet", async (t) => {
  const books = {
    // Sealed at 11.00 (10% over 10.00): no asks, 1,234,500 shares bid at the limit up.
    sh600001: book({ symbol: "sh600001", name: "甲", at: "11:30:00", prev: 1000, last: 1100, open: 1030, high: 1100, low: 1020,
      volume: 30_000_000, amountYuan: 3_210_000_000, bids: [[1100, 1_234_500], [1099, 1000]], asks: [] }),
    // Touched 22.00 and fell back to 21.00, asks there.
    sh600002: book({ symbol: "sh600002", name: "乙", at: "11:30:00", prev: 2000, last: 2100, open: 2050, high: 2200, low: 2010,
      volume: 5_000_000, amountYuan: 1_040_000_000, bids: [[2100, 300]], asks: [[2101, 500]] }),
    // At the limit down 13.50, no bids.
    sh600003: book({ symbol: "sh600003", name: "丙", at: "11:29:58", prev: 1500, last: 1350, open: 1400, high: 1420, low: 1350,
      volume: 9_000_000, amountYuan: 1_250_000_000, bids: [], asks: [[1350, 800_000]] }),
    // A quiet 中军.
    sh603986: book({ symbol: "sh603986", name: "兆易创新", at: "11:30:00", prev: 10_000, last: 10_150, open: 10_020, high: 10_200, low: 9980,
      volume: 12_000_000, amountYuan: 1_218_000_000, bids: [[10_150, 100]], asks: [[10_151, 200]] }),
  };
  const facts = [factOf("机器人", [
    { symbol: "sh600001", name: "甲", days: days({ sealed: true, streak: 2, previousStreak: 1, volume: 20_000_000 }) },
    { symbol: "sh600002", name: "乙", days: days({ volume: 4_000_000 }) },
    { symbol: "sh600003", name: "丙", days: days({ volume: 10_000_000 }) },
    { symbol: "sh603986", name: "兆易创新", days: days({ volume: 16_000_000 }) },
  ])];
  const { input } = readerWith(t, { facts, books });
  const gathered = await input("midday");
  const members = membersOf(gathered);
  assert.deepEqual(members.get("sh600001").today, {
    at: "11:30:00", change: 10, open: 3, high: 10, low: 2, amountWan: 321_000, volumeVsPrev: 1.5, sealed: true, sealWan: 1358, streak: 3,
  });
  assert.deepEqual(members.get("sh600002").today, {
    at: "11:30:00", change: 5, open: 2.5, high: 10, low: 0.5, amountWan: 104_000, volumeVsPrev: 1.25, touched: true,
  });
  assert.deepEqual(members.get("sh600003").today, {
    at: "11:29:58", change: -10, open: -6.67, high: -5.33, low: -10, amountWan: 125_000, volumeVsPrev: 0.9, down: true,
  });
  assert.deepEqual(members.get("sh603986").today, {
    at: "11:30:00", change: 1.5, open: 0.2, high: 2, low: -0.2, amountWan: 121_800, volumeVsPrev: 0.75,
  });
  assert.equal(gathered.missing.some((what) => what.startsWith("今天的数")), false, gathered.missing.join("、"));
  // The previous close is the book's (the stocks entry), and the evidence keeps today with its member.
  assert.equal(gathered.stocks.get("sh600001").prevCloseCents, 1000);
  const evidence = buildPlanEvidence(gathered);
  assert.deepEqual(evidence.lines[0].members.find((m) => m.symbol === "sh600001").today, members.get("sh600001").today);
});

test("midday: streak and volumeVsPrev only when the latest read day is the trading day before; a first board is 1", async (t) => {
  const sealedAt = (symbol, name) => book({ symbol, name, at: "11:30:00", prev: 1000, last: 1100, open: 1100, high: 1100, low: 1100,
    volume: 1_000_000, amountYuan: 110_000_000, bids: [[1100, 50_000]], asks: [] });
  const books = { sh600021: sealedAt("sh600021", "首板"), sh600022: sealedAt("sh600022", "前一天没读到"), sh600023: sealedAt("sh600023", "没有逐日") };
  const facts = [factOf("线", [
    // 12-18 read, not sealed: today is its first board.
    { symbol: "sh600021", name: "首板", days: days({ volume: 2_000_000 }) },
    // 12-18 not read: its latest read day is 12-17, not the day before.
    { symbol: "sh600022", name: "前一天没读到", days: [...DAYS.slice(0, 4).map((date) => day(date, { sealed: true, streak: 3 })), { date: "2026-12-18", known: false }] },
    { symbol: "sh600023", name: "没有逐日", days: [] },
  ])];
  const { input } = readerWith(t, { facts, books });
  const members = membersOf(await input("midday"));
  const base = { at: "11:30:00", change: 10, open: 10, high: 10, low: 10, amountWan: 11_000, sealed: true, sealWan: 55 };
  assert.deepEqual(members.get("sh600021").today, { ...base, volumeVsPrev: 0.5, streak: 1 });
  assert.deepEqual(members.get("sh600022").today, base);
  assert.deepEqual(members.get("sh600023").today, base);
});

test("midday: a STAR member's volumeVsPrev is read in shares — its quote's volume column already counts them", async (t) => {
  // 12-21 11:31, 盛邦安全: field 6 and 35 say 17,709,805 (604,186,816 yuan / 34.12 a share: shares).
  const books = {
    sh688651: book({ symbol: "sh688651", name: "盛邦安全", at: "11:31:02", prev: 2977, last: 3451, open: 3183, high: 3572, low: 3100,
      volume: 17_709_805, amountYuan: 604_190_000, limitUp: 3572, limitDown: 2382, bids: [[3451, 7000]], asks: [[3453, 700]] }),
  };
  const facts = [factOf("量子", [{ symbol: "sh688651", name: "盛邦安全", days: days({ volume: 18_351_225 }) }])];
  const { input } = readerWith(t, { facts, books });
  const members = membersOf(await input("midday"));
  assert.deepEqual(members.get("sh688651").today,
    { at: "11:31:02", change: 15.92, open: 6.92, high: 19.99, low: 4.13, amountWan: 60_419, volumeVsPrev: 0.97, touched: true });
});

test("a STAR CDR (sh689) has its volumeVsPrev in shares too", async (t) => {
  const books = {
    sh689009: book({ symbol: "sh689009", name: "九号公司", at: "11:30:00", prev: 5000, last: 5100, open: 5020, high: 5150, low: 4990,
      volume: 4_500_000, amountYuan: 153_000_000, limitUp: 6000, limitDown: 4000, bids: [[5100, 100]], asks: [[5101, 100]] }),
  };
  const facts = [factOf("线", [{ symbol: "sh689009", name: "九号公司", days: days({ volume: 3_000_000 }) }])];
  const { input } = readerWith(t, { facts, books });
  const { today } = membersOf(await input("midday")).get("sh689009");
  assert.deepEqual(today, { at: "11:30:00", change: 2, open: 0.4, high: 3, low: -0.2, amountWan: 15_300, volumeVsPrev: 1.5 });
});

test("a seal that rounds to 0 万 is not written; sealed and 一字 still are", async (t) => {
  const thin = (symbol, at) => book({ symbol, name: symbol, at, prev: 1000, last: 1100, open: 1100, high: 1100, low: 1100, bids: [[1100, 100]], asks: [] });
  const facts = [factOf("线", [{ symbol: "sh600061", name: "薄封" }])];
  const midday = membersOf(await readerWith(t, { facts, books: { sh600061: thin("sh600061", "11:30:00") } }).input("midday")).get("sh600061").today;
  assert.equal(midday.sealed, true);
  assert.equal("sealWan" in midday, false);
  const auction = membersOf(await readerWith(t, { facts, books: { sh600061: thin("sh600061", "09:25:00") } }).input("auction")).get("sh600061").today;
  assert.equal(auction.oneWord, true);
  assert.equal("sealWan" in auction, false);
});

test("with no books to read, the auction and midday rounds take the previous closes from the market's quotes, in the same calls, and write no today", async (t) => {
  const books = {
    sh600071: book({ symbol: "sh600071", name: "甲", at: "11:30:00", prev: 1000, last: 1100, open: 1030, bids: [[1100, 9000]], asks: [] }),
    sh600072: book({ symbol: "sh600072", name: "乙", at: "2026-12-18 15:00:03", prev: 980, last: 1000, open: 990, bids: [[1000, 100]], asks: [[1001, 100]] }),
  };
  const facts = [factOf("线", [{ symbol: "sh600071", name: "甲" }, { symbol: "sh600072", name: "乙" }])];
  for (const round of ["auction", "midday"]) {
    const { input, calls } = readerWith(t, { facts, books, noBooks: true });
    const gathered = await input(round);
    assert.deepEqual(calls, [["quotes", ["sh600071", "sh600072"]]], round);
    assert.deepEqual([gathered.stocks.get("sh600071").prevCloseCents, gathered.stocks.get("sh600072").prevCloseCents], [1000, 1000], round);
    assert.ok([...membersOf(gathered).values()].every((m) => !("today" in m)), round);
    assert.ok(gathered.missing.includes("今天的数（2 只没读到）"), `${round}: ${gathered.missing.join("、")}`);
    assert.equal(gathered.missing.some((what) => what.startsWith("昨收")), false, round);
  }
});

test("auction: the open, the auction's amount, 一字 and its seal, a limit-down open, from the book after 09:25; the watched stocks' Q.. as before", async (t) => {
  const open = (symbol, name, over) => book({ symbol, name, at: "09:25:00", prev: 1000, volume: 2_000_000, ...over });
  const books = {
    // 一字 at 11.00: no asks, 500,000 shares bid at the limit up; 2,000,000 matched.
    sh600011: open("sh600011", "一字", { last: 1100, open: 1100, bids: [[1100, 500_000]], asks: [] }),
    sh600012: open("sh600012", "平开", { last: 1035, open: 1035, volume: 300_000, bids: [[1034, 100]], asks: [[1035, 200]] }),
    sh600013: open("sh600013", "跌停开", { last: 900, open: 900, volume: 100_000, bids: [], asks: [[900, 300_000]] }),
    // Quoted before 09:25: not the open.
    sh600014: open("sh600014", "还没开", { at: "09:24:57", last: 1010, open: 1010, bids: [[1010, 100]], asks: [[1010, 100]] }),
  };
  // The watched stock: its book from the account's 09:25:30 look, not asked again.
  const watchedBook = book({ symbol: "sz000796", name: "凯撒旅业", at: "09:25:00", prev: 338, last: 372, open: 372, volume: 2_000_000, bids: [[372, 500_000]], asks: [] });
  const facts = [factOf("线", [
    { symbol: "sz000796", name: "凯撒旅业" }, { symbol: "sh600011", name: "一字" }, { symbol: "sh600012", name: "平开" },
    { symbol: "sh600013", name: "跌停开" }, { symbol: "sh600014", name: "还没开" },
  ])];
  const { input, calls } = readerWith(t, { facts, books, hooks: hooksOf([watchedBook]), watched: ["sz000796"] });
  const gathered = await input("auction");
  const members = membersOf(gathered);
  assert.deepEqual(members.get("sh600011").today, { at: "09:25:00", open: 10, amountWan: 2200, oneWord: true, sealWan: 550 });
  assert.deepEqual(members.get("sh600012").today, { at: "09:25:00", open: 3.5, amountWan: 311 });
  assert.deepEqual(members.get("sh600013").today, { at: "09:25:00", open: -10, amountWan: 90, down: true });
  assert.equal(members.get("sh600014").today, undefined);
  assert.deepEqual(members.get("sz000796").today, { at: "09:25:00", open: 10.06, amountWan: 744, oneWord: true, sealWan: 186 });
  assert.ok(gathered.missing.includes("今天的数（1 只没读到）"), gathered.missing.join("、"));
  // The watched stock's open, as the auction round has always read it.
  assert.deepEqual(gathered.auction.stocks, [{
    symbol: "sz000796", name: "凯撒旅业", openCents: 372, openChangePct: 10.06, auctionAmountWan: 744, oneWord: true, sealWan: 186,
  }]);
  // One call, of books, for the four not watched; the watched one is not asked.
  assert.deepEqual(calls, [["books", ["sh600011", "sh600012", "sh600013", "sh600014"]]]);
});

test("no usable quote of today, no today: not answered, a quote of another day, no open — counted in missing", async (t) => {
  const books = {
    sh600031: book({ symbol: "sh600031", name: "有", at: "11:30:00", prev: 1000, last: 1010, open: 1000, bids: [[1010, 100]], asks: [[1011, 100]] }),
    // Suspended: Tencent still shows Friday's session.
    sh600032: book({ symbol: "sh600032", name: "停牌", at: "2026-12-18 15:00:03", prev: 980, last: 1000, open: 990, bids: [[1000, 100]], asks: [[1001, 100]] }),
    // Today's time but no open: it has not traded today.
    sh600033: book({ symbol: "sh600033", name: "没开", at: "11:30:00", prev: 1000, last: 1000, open: null, high: null, low: null, volume: 0 }),
  };
  const facts = [factOf("线", [
    { symbol: "sh600031", name: "有" }, { symbol: "sh600032", name: "停牌" }, { symbol: "sh600033", name: "没开" }, { symbol: "sh600034", name: "没回" },
  ])];
  const { input } = readerWith(t, { facts, books });
  const gathered = await input("midday");
  const members = membersOf(gathered);
  assert.ok(members.get("sh600031").today);
  for (const symbol of ["sh600032", "sh600033", "sh600034"]) assert.equal(members.get(symbol).today, undefined, symbol);
  assert.ok(gathered.missing.includes("今天的数（3 只没读到）"), gathered.missing.join("、"));
  // The suspended one still has its previous close (Friday's last), as before.
  assert.equal(gathered.stocks.get("sh600032").prevCloseCents, 1000);

  // However many members, each has its numbers of today.
  const many = Array.from({ length: 8 }, (_, i) => factOf(`线${i}`, Array.from({ length: 12 }, (_, j) => ({ symbol: `sh60${String(i * 100 + j).padStart(4, "0")}`, name: `股${i}-${j}` })), { lineUp: 50 - i }));
  const answered = Object.fromEntries(many.flatMap((fact) => fact.members).map(({ symbol }) => [symbol, book({ symbol, name: symbol, at: "11:30:00", prev: 1000, last: 1020, open: 1000, bids: [[1020, 100]], asks: [[1021, 100]] })]));
  const crowded = readerWith(t, { facts: many, books: answered });
  const full = await crowded.input("midday");
  assert.equal([...membersOf(full).values()].filter((m) => m.today).length, 96);
  assert.equal(full.missing.some((what) => what.startsWith("今天的数")), false, full.missing.join("、"));
});

test("the close and pre rounds carry the last closed day's numbers, from the books their previous closes come from: its daily bar may not be read yet", async (t) => {
  const books = {
    // Friday's session, closed at the limit up: after the close Tencent shows no levels.
    sh600041: book({ symbol: "sh600041", name: "甲", at: "2026-12-18 15:00:03", prev: 1000, last: 1100, open: 1030, high: 1100, low: 1020, volume: 30_000_000, amountYuan: 3_210_000_000, bids: [], asks: [] }),
    sz300308: book({ symbol: "sz300308", name: "中际旭创", at: "2026-12-18 15:34:03", prev: 44_000, last: 43_120, open: 44_100, high: 44_500, low: 43_000, volume: 20_000_000, amountYuan: 8_700_000_000, bids: [], asks: [] }),
    // Already Monday's session (nothing traded yet): not Friday's numbers.
    sh600042: book({ symbol: "sh600042", name: "乙", at: "2026-12-21 09:15:03", prev: 1000, last: 1000, open: null, high: null, low: null, volume: 0, amountYuan: 0 }),
  };
  // Friday's bar is not read for any of them; Thursday's is. The day itself may be known, from its pool, without a bar.
  const unread = (over = {}) => [...DAYS.slice(0, 3).map((date) => day(date)), day("2026-12-17", over),
    over.streak ? day("2026-12-18", { sealed: true, streak: 2, change: null, close: null, volume: null }) : { date: "2026-12-18", known: false }];
  const facts = [factOf("线", [
    { symbol: "sh600041", name: "甲", days: unread({ sealed: true, streak: 1, volume: 20_000_000 }) },
    { symbol: "sz300308", name: "中际旭创", days: unread({ volume: 40_000_000 }) },
    { symbol: "sh600042", name: "乙", days: unread() },
  ])];
  for (const round of ["close", "pre"]) {
    const { input, calls } = readerWith(t, { facts, books });
    const gathered = await input(round);
    const members = membersOf(gathered);
    assert.deepEqual(members.get("sh600041").atClose, { date: "2026-12-18", change: 10, open: 3, high: 10, low: 2, amountWan: 321_000, volumeVsPrev: 1.5, sealed: true, streak: 2 }, round);
    assert.deepEqual(members.get("sz300308").atClose, { date: "2026-12-18", change: -2, open: 0.23, high: 1.14, low: -2.27, amountWan: 870_000, volumeVsPrev: 0.5 }, round);
    assert.equal("atClose" in members.get("sh600042"), false, round);
    assert.ok(gathered.missing.includes("2026-12-18 收盘的数（1 只没读到）"), gathered.missing.join("、"));
    for (const member of members.values()) assert.equal("today" in member, false, round);
    // One call, of books: nothing more is asked than the previous closes were.
    assert.deepEqual(calls, [["books", ["sh600041", "sh600042", "sz300308"]]], round);
    // The target day's previous close: Friday's, and in the pre round Monday's own for the one already there.
    assert.equal(gathered.stocks.get("sh600041").prevCloseCents, 1100, round);
    // In the evidence it stands after the days; the auction and midday rounds carry none.
    const built = buildPlanEvidence(gathered).lines[0].members.find((m) => m.symbol === "sh600041");
    assert.deepEqual(built.atClose.change, 10);
  }
  for (const round of ["auction", "midday"]) {
    const gathered = await readerWith(t, { facts, books }).input(round);
    for (const member of membersOf(gathered).values()) assert.equal("atClose" in member, false, round);
  }
});

test("the auction and midday rounds ask the books in the same calls the quotes were asked in, and the previous closes come out the same", async (t) => {
  // 8 lines of 12, all asked; three watched (priced by the account's look, not asked).
  const factsOf = (size) => Array.from({ length: 8 }, (_, i) => factOf(`线${i}`, Array.from({ length: size }, (_, j) => ({ symbol: `sh60${String(i * 100 + j).padStart(4, "0")}`, name: `股${i}-${j}` })), { lineUp: 50 - i }));
  const asked = 96;
  for (const round of ["midday", "auction"]) {
    const facts = factsOf(12);
    const codes = facts.flatMap((fact) => fact.members.map((m) => m.symbol));
    // Every kind of answer: today's session, the last session, no time on it, not answered.
    const books = {};
    codes.forEach((symbol, k) => {
      if (k % 7 === 3) return;
      const at = k % 5 === 1 ? "2026-12-18 15:00:03" : round === "auction" ? "09:25:00" : "11:30:00";
      const b = book({ symbol, name: symbol, at, prev: 900 + k, last: 950 + k, open: 920 + k, bids: [[950 + k, 100]], asks: [[951 + k, 100]] });
      books[symbol] = k % 11 === 4 ? { ...b, quotedAt: null, quotedMs: null } : b;
    });
    const watched = [codes[0], codes[1], codes[2]];
    const hooks = hooksOf(watched.map((symbol) => books[symbol]));
    const before = readerWith(t, { facts, books, hooks });
    const now = readerWith(t, { facts, books, hooks });
    const was = await before.input("pre");
    const is = await now.input(round);
    // The same codes in the same calls, in the same order.
    assert.deepEqual(before.calls.map(([kind]) => kind), before.calls.map(() => "books"), round);
    assert.deepEqual(now.calls.map(([kind]) => kind), before.calls.map(() => "books"), round);
    assert.deepEqual(now.calls.map(([, symbols]) => symbols), before.calls.map(([, symbols]) => symbols), round);
    assert.equal(now.calls.flatMap(([, symbols]) => symbols).length, asked - watched.length, round);
    assert.equal(now.calls.length, 1, round);
    // The pre round's previous close and the auction and midday rounds' are the same rule (prevCloseOfQuote).
    for (const symbol of codes) assert.equal(is.stocks.get(symbol)?.prevCloseCents, was.stocks.get(symbol)?.prevCloseCents, `${round} ${symbol}`);
    const unread = was.missing.find((what) => what.startsWith("昨收（") && what.includes("没读到"));
    assert.ok(unread && is.missing.includes(unread), `${round}: ${is.missing.join("、")}`);
  }
});

test("a book read as the quote prevCloseOfQuote reads gives the same previous close as the quote, in every round", () => {
  const books = [
    book({ symbol: "sh600051", name: "今天的", at: "11:30:00", prev: 1234, last: 1357 }),
    book({ symbol: "sh600052", name: "上一个交易日的", at: "2026-12-18 15:00:03", prev: 1011, last: 1088 }),
    { ...book({ symbol: "sh600053", name: "没有时间", at: "11:30:00", prev: 777, last: 800 }), quotedAt: null, quotedMs: null },
  ];
  const symbols = [...books.map((b) => b.symbol), "sh600054"];
  const text = textOf(books);
  const quotes = parseTencentQuotes(text, symbols);
  const fromBooks = parseTencentBooks(text, symbols).map(quoteOfBook);
  for (const round of ROUNDS) {
    for (const today of ["2026-12-21", "2026-12-18"]) {
      symbols.forEach((symbol, i) => {
        const quote = { ...quotes[i], quality: quotes[i].quotedAt ? "live" : "missing" };
        assert.equal(prevCloseOfQuote(fromBooks[i], round, today), prevCloseOfQuote(quote, round, today), `${round} ${today} ${symbol}`);
      });
    }
  }
  assert.equal(prevCloseOfQuote(fromBooks[0], "midday", "2026-12-21"), 1234);
  assert.equal(prevCloseOfQuote(fromBooks[1], "midday", "2026-12-21"), 1088);
  assert.equal(prevCloseOfQuote(fromBooks[0], "close", "2026-12-21"), 1357);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_EVIDENCE_BYTES, ROUND_BUDGET_BYTES, BOOK_WORDS, bookParagraphs, buildPlanEvidence, evidenceIds,
} from "../plan-evidence.mjs";
import { validatePlan } from "../plan-contract.mjs";
import { bookIds, goodPlan, planEvidenceInput } from "./fixtures/plan-fixtures.mjs";

const bytesOf = (evidence) => Buffer.byteLength(JSON.stringify(evidence));
const member = (symbol, name) => ({ symbol, name, boards: 1, firstSeal: "09:31", lastSeal: "14:50", breaks: 1, shape: "烂板", sealWan: 500, turnover: 20, changes: [10] });
const code = (n) => `sz00${String(1000 + n).padStart(4, "0")}`;
// A day record as role-tracks daysOf writes it (shared with role-days, line-days and who-leads): a quiet day unless `over` says otherwise.
const fullDay = (date, over = {}) => ({
  date, inWindow: true, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, sourceStreak: null, boardType: null, change: -1.8549747048903775, close: 11.64, previousClose: 11.86,
  turnover: null, seal: null, volume: 52125500, previousVolume: 51694000, streak: 0, previousStreak: 0, previousLast: null, gain: null, since: null,
  ...over,
});
const DAYS = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
const sealedDay = (date, streak, over = {}) => fullDay(date, {
  sealed: true, first: 93007, last: 93159, broken: 1, sourceStreak: streak, boardType: "换手板", change: 9.923664122137389, close: 2.88, previousClose: 2.62,
  turnover: 2.6185, seal: 97319462, volume: 67546220, previousVolume: 57696511, streak, previousStreak: streak - 1, previousLast: streak > 1 ? 93102 : null, ...over,
});
// A member as plan-evidence-input hands it in: five days, quiet unless `days` says otherwise.
const stock = (symbol, name, { days = DAYS.map((d) => fullDay(d)), ...rest } = {}) => ({ symbol, name, short: null, days, ...rest });
const lineOf = (name, members, identities = {}) => ({
  name, tags: [], catalysts: [], counts: [], answer: null, members, identities: new Map(Object.entries(identities)),
});
const names = (line) => line.members.map((m) => m.name);

test("ids follow the evidence: M, L and L-n, Q, A, N, R, J, C, and the book's own", () => {
  const e = buildPlanEvidence(planEvidenceInput());
  for (const id of ["M1", "L1", "L1-1", "L1-2", "L1-3", "L2", "L2-1", "L2-2", "L2-3", "A", "A-1", "N1", "R1", "J", "C1", "P0480", "P0646"])
    assert.ok(e.ids.has(id), `missing ${id}`);
  assert.equal(Object.keys(e).includes("ids"), false, "ids is not enumerable");
  assert.deepEqual(e.lines.map((line) => line.id), ["L1", "L2"]);
  assert.deepEqual(e.lines[1].members.map((m) => m.id), ["L2-1", "L2-2", "L2-3"]);
  assert.equal(e.news[0].id, "N1");
  assert.deepEqual(e.rules.owner, [{ id: "R1", text: "退潮不接力" }]);
  assert.equal(e.rules.cards[0].id, "C1");
  assert.equal(e.rules.cards[0].draft, true);
  // The judgment's own item ids stay citable.
  assert.ok(e.ids.has("role-top"));
  assert.equal(e.v, 1);
  assert.equal(e.date, "2026-12-21");
  assert.equal(e.round, "close");
});

test("the ids survive a JSON round trip: rebuilt from the file they are the same", () => {
  const input = planEvidenceInput({
    round: "auction",
    market: { closes: [{ date: "2026-12-18", stage: "修复" }], today: [{ id: "look-0925", kind: "auction", at: "2026-12-21T01:25:30.000Z" }] },
    auction: {
      look: { id: "look-0925", indexes: [{ id: "x", name: "上证" }] },
      stocks: [{ symbol: "sz000796", name: "凯撒旅业", open: 360, amountWan: 3000, oneWord: false, sealWan: null }],
      orders: [{ id: "o-1", side: "buy", symbol: "sz000796", status: "在竞价里" }],
      previous: { stance: { act: "做", why: "x" }, buys: [{ id: "b1", symbol: "sz000796" }], holds: [], skips: [] },
    },
    account: { positions: [], orders: [{ id: "o-1", side: "buy", symbol: "sz000796", status: "在竞价里" }] },
  });
  const e = buildPlanEvidence(input);
  const read = JSON.parse(JSON.stringify(e));
  assert.deepEqual([...evidenceIds(read)].sort(), [...e.ids].sort());
  // Records' own ids (looks, orders, the last plan's buys) are not evidence ids.
  for (const foreign of ["look-0925", "o-1", "b1", "x"]) assert.equal(e.ids.has(foreign), false, foreign);
  assert.equal(e.account.orders[0].orderId, "o-1");
  assert.equal(e.auction.previous.buys[0].buyId, "b1");
  assert.ok(e.ids.has("QA") && e.ids.has("Q1") && e.ids.has("M2"));
});

test("the plan the contract's tests pass also passes on a built evidence, as built and as read back", () => {
  const e = buildPlanEvidence(planEvidenceInput());
  assert.equal(validatePlan(JSON.stringify(goodPlan()), e, { round: "close", bookIds }).buys[0].symbol, "sz000796");
  const read = JSON.parse(JSON.stringify(e));
  assert.equal(validatePlan(JSON.stringify(goodPlan()), read, { round: "close", bookIds }).buys.length, 1);
});

test("at most 8 lines and 12 members a line, in the order given", () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({
    name: `线${i + 1}`, tags: [], catalysts: [], counts: [], answer: null, identities: new Map(),
    members: Array.from({ length: 15 }, (_, j) => member(code(i * 20 + j), `股${i}-${j}`)),
  }));
  const e = buildPlanEvidence(planEvidenceInput({ lines }));
  assert.deepEqual(e.lines.map((line) => line.name), ["线1", "线2", "线3", "线4", "线5", "线6", "线7", "线8"]);
  for (const [i, line] of e.lines.entries()) {
    assert.equal(line.members.length, 12);
    assert.equal(line.members[0].symbol, code(i * 20));
    assert.equal(line.members[11].id, `L${i + 1}-12`);
  }
  assert.equal(e.trimmed.lines, 2);
  assert.equal(e.trimmed.members, 8 * 3);
});

// The fixture's lines and one more naming 宁德时代 (ChiNext: out of the account's scope).
const withCatl = () => [...planEvidenceInput().lines, lineOf("锂电", [stock("sz300750", "宁德时代")])];

test("each stock carries the target day's limits and whether it is in scope", () => {
  const e = buildPlanEvidence(planEvidenceInput({ lines: withCatl() }));
  assert.deepEqual(e.stocks.sz000796, { name: "凯撒旅业", prevCloseCents: 338, limitUpCents: 372, limitDownCents: 304, inScope: true });
  assert.equal(e.stocks.sz300750.inScope, false);
  assert.equal(Object.getPrototypeOf(e.stocks), Object.prototype, "a plain object, so it survives JSON");
  const noClose = buildPlanEvidence(planEvidenceInput({ stocks: new Map([["sz000796", { name: "凯撒旅业", prevCloseCents: null }]]) }));
  assert.deepEqual(noClose.stocks.sz000796, { name: "凯撒旅业", prevCloseCents: null, limitUpCents: null, limitDownCents: null, inScope: true });
});

test("the three identities are shown side by side", () => {
  const e = buildPlanEvidence(planEvidenceInput());
  const [kaisa, zhongxin] = e.lines[0].members;
  assert.equal(kaisa.id, "L1-1");
  assert.deepEqual(kaisa.identities, { owner: "总龙", model: "龙头", rule: "领涨" });
  assert.deepEqual(zhongxin.identities, { owner: null, model: null, rule: null });
  // The owner's free text is shown whole (preflight S9).
  const lines = planEvidenceInput().lines;
  lines[0].identities = { sz000796: { owner: "12-16 起总龙，今天卡位", model: null, rule: "领涨" } };
  assert.equal(buildPlanEvidence(planEvidenceInput({ lines })).lines[0].members[0].identities.owner, "12-16 起总龙，今天卡位");
});

test("over 200 KB the news goes first, then the book, then the members, and trimmed says how many", () => {
  const news = Array.from({ length: 600 }, (_, i) => ({ time: `2026-12-18 ${String(10 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`, title: `长消息${i}：${"题材".repeat(400)}` }));
  const e = buildPlanEvidence(planEvidenceInput({ news }));
  assert.ok(e.news.length <= 60, `${e.news.length} news`);
  assert.ok(bytesOf(e) <= MAX_EVIDENCE_BYTES);
  assert.ok(bytesOf(e) <= ROUND_BUDGET_BYTES.close);
  assert.ok(e.trimmed.news > 0);
  assert.equal(e.trimmed.news + e.news.length, 600);
  // The newest are kept, numbered from N1 oldest first.
  assert.equal(e.news.at(-1).title, news.at(-1).title);
  assert.equal(e.news[0].id, "N1");
  assert.equal(e.trimmed.book, undefined, "the book is untouched while news can go");
  assert.equal(e.lines[0].members.length, 3);

  // Without news to drop, the book goes next (from its end), then the members (the longest line's last first).
  const book = Array.from({ length: 120 }, (_, i) => ({ id: `P${String(452 + i).padStart(4, "0")}`, text: `打板${"段".repeat(600)}` }));
  const lines = [0, 1].map((i) => ({
    name: `线${i + 1}`, tags: [], catalysts: [], counts: [], answer: null, identities: new Map(),
    members: Array.from({ length: 12 }, (_, j) => ({ ...member(code(i * 20 + j), `股${j}`), shape: "长".repeat(2000) })),
  }));
  const big = buildPlanEvidence(planEvidenceInput({ news: [], lines, rules: { ...planEvidenceInput().rules, book } }));
  assert.ok(bytesOf(big) <= ROUND_BUDGET_BYTES.close, `${bytesOf(big)} bytes`);
  assert.equal(big.rules.book.length, 0);
  assert.equal(big.trimmed.book, 120);
  assert.ok(big.trimmed.members > 0);
  assert.ok(big.lines.every((line) => line.members.length >= 1));
  assert.equal(big.lines[0].members[0].id, "L1-1");
});

test("a member's days carry only what says something: a quiet day, a sealed day, an unknown day", () => {
  const days = [
    fullDay("2026-12-14"),
    sealedDay("2026-12-15", 2, { gain: 20.1234, since: "2026-12-14" }),
    fullDay("2026-12-16", { known: false, change: null, close: null, previousClose: null, volume: null, previousVolume: null }),
    sealedDay("2026-12-17", 1, { one: true, boardType: "一字板", sourceStreak: 3, broken: 0, turnover: null }),
    fullDay("2026-12-18", { touched: true, down: false, downIntraday: true, change: 6.5902578796561695, close: 3.72, previousStreak: 1 }),
  ];
  const e = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("地产", [stock("sh600376", "首开股份", { days })])] }));
  const [quiet, sealed, unknown, oneWord, touched] = e.lines[0].members[0].days;
  // The first day written: its day before is no entry, so it says its close and volume.
  assert.deepEqual(quiet, { date: "2026-12-14", change: -1.85, close: 11.64, previousClose: 11.86, volume: 52125500, previousVolume: 51694000 });
  assert.deepEqual(sealed, {
    date: "2026-12-15", sealed: true, first: 93007, last: 93159, broken: 1, boardType: "换手板",
    change: 9.92, close: 2.88, turnover: 2.62, seal: 97319462, volume: 67546220, streak: 2, gain: 20.1,
  });
  assert.deepEqual(unknown, { date: "2026-12-16", known: false });
  // The pool's own count is kept only when it is not the count of the closes read. Right after
  // an unread day, the day before is not the entry before: its close and volume are said.
  assert.deepEqual(oneWord, {
    date: "2026-12-17", sealed: true, one: true, first: 93007, last: 93159, broken: 0, sourceStreak: 3, boardType: "一字板",
    change: 9.92, close: 2.88, previousClose: 2.62, seal: 97319462, volume: 67546220, previousVolume: 57696511, streak: 1,
  });
  assert.deepEqual(touched, { date: "2026-12-18", touched: true, downIntraday: true, change: 6.59, close: 3.72, volume: 52125500 });
  // A day before the window says so; a day in it does not.
  const before = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("地产", [stock("sh600376", "首开股份", { days: [fullDay("2026-12-11", { inWindow: false, down: true })] })])] }));
  assert.deepEqual(before.lines[0].members[0].days, [{
    date: "2026-12-11", inWindow: false, down: true, change: -1.85, close: 11.64, previousClose: 11.86, volume: 52125500, previousVolume: 51694000,
  }]);
});

test("an entry before that was read without a close cannot stand in for the day before either", () => {
  const days = [fullDay("2026-12-16"), fullDay("2026-12-17", { close: null, change: null }), fullDay("2026-12-18", { previousStreak: 2, previousLast: 140012 })];
  const [, noClose, after] = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("地产", [stock("sh600376", "首开股份", { days })])] })).lines[0].members[0].days;
  assert.equal("previousClose" in noClose, false, "its own entry before has a close");
  assert.deepEqual([after.previousClose, after.previousVolume, after.previousStreak, after.previousLast], [11.86, 51694000, 2, 140012]);
});

test("where the entry before is not the day before, the day says the day before: its close, volume, streak and last seal", () => {
  const days = [
    sealedDay("2026-12-14", 4, { previousStreak: 3, previousLast: 93102 }),
    sealedDay("2026-12-15", 5, { previousStreak: 4, previousLast: 93159 }),
    fullDay("2026-12-16", { known: false }),
    sealedDay("2026-12-17", 1, { previousStreak: 0, previousLast: null }),
    sealedDay("2026-12-18", 2, { previousStreak: 1, previousLast: 93159 }),
  ];
  const [first, second, , afterUnread, last] = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("地产", [stock("sh600376", "首开股份", { days })])] })).lines[0].members[0].days;
  assert.deepEqual(
    [first.previousClose, first.previousVolume, first.previousStreak, first.previousLast],
    [2.62, 57696511, 3, 93102],
  );
  // previousStreak 0 and previousLast null say nothing: left out.
  assert.deepEqual([afterUnread.previousClose, afterUnread.previousVolume, "previousStreak" in afterUnread, "previousLast" in afterUnread], [2.62, 57696511, false, false]);
  for (const day of [second, last]) for (const key of ["previousClose", "previousVolume", "previousStreak", "previousLast"]) assert.equal(key in day, false, `${day.date} ${key}`);
});

test("a member's ignition day is said once, on the member; the days do not repeat it", () => {
  const days = DAYS.map((d, i) => (i < 3 ? fullDay(d) : fullDay(d, { since: "2026-12-17", gain: i === 3 ? 9.990662931839388 : 21.04 })));
  const e = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("海南", [stock("sh603069", "海汽集团", { days }), stock("sz000796", "凯撒旅业")])] }));
  const [lit, unlit] = e.lines[0].members;
  assert.equal(lit.since, "2026-12-17");
  assert.ok(lit.days.every((day) => !("since" in day)));
  assert.deepEqual(lit.days.map((day) => day.gain), [undefined, undefined, undefined, 10, 21]);
  assert.equal("since" in unlit, false, "no ignition day: no since");
});

test("the day records handed in are left as they are: role-days, line-days and who-leads read the same ones", () => {
  const days = [fullDay("2026-12-17", { since: "2026-12-17", gain: 3.3 }), sealedDay("2026-12-18", 1), fullDay("2026-12-19", { known: false })];
  const kept = structuredClone(days);
  buildPlanEvidence(planEvidenceInput({ lines: [lineOf("地产", [stock("sh600376", "首开股份", { days })])] }));
  assert.deepEqual(days, kept);
});

// A member's numbers of today as plan-evidence-input writes them in the midday round: a touched one, a sealed one.
const TOUCHED_TODAY = Object.freeze({ at: "11:30:00", change: 5, open: 2.5, high: 10, low: 0.5, amountWan: 104_000, volumeVsPrev: 1.25, touched: true });
const SEALED_TODAY = Object.freeze({ at: "11:30:00", change: 10, open: 3.12, high: 10, low: 1.05, amountWan: 254_555, volumeVsPrev: 1.23, sealed: true, sealWan: 89_993, streak: 3 });
const auctionPart = { auction: { look: null, stocks: [], orders: [], previous: null } };

test("in the auction and midday rounds a member's today is written after its days; the close and pre rounds leave it out", () => {
  const input = (round) => planEvidenceInput({
    round, ...(round === "auction" ? auctionPart : {}),
    lines: [lineOf("地产", [stock("sh600376", "首开股份", { today: TOUCHED_TODAY }), stock("sz000002", "万科A")])],
  });
  for (const round of ["auction", "midday"]) {
    const [withToday, without] = buildPlanEvidence(input(round)).lines[0].members;
    assert.deepEqual(withToday.today, TOUCHED_TODAY, round);
    assert.deepEqual(Object.keys(withToday), ["id", "symbol", "name", "short", "days", "today", "identities"], round);
    assert.equal("today" in without, false, round);
  }
  for (const round of ["close", "pre"]) assert.equal("today" in buildPlanEvidence(input(round)).lines[0].members[0], false, round);
});

test("a member's today counts in the bytes and goes with it when the trim cuts it; the ids stay as they were", () => {
  const budget = ROUND_BUDGET_BYTES.midday;
  const build = (n, today) => buildPlanEvidence(planEvidenceInput({
    round: "midday", news: [], rules: { ...planEvidenceInput().rules, book: [], owner: ["退潮不接力", "x".repeat(n)] },
    lines: [lineOf("线", [1, 2, 3].map((j) => stock(code(j), `股${j}`, today ? { today } : {})), { [code(1)]: { owner: null, model: null, rule: "领涨" } })],
    stocks: new Map([1, 2, 3].map((j) => [code(j), { name: `股${j}`, prevCloseCents: 1000 }])),
  }));
  // The ids are the same with today and without.
  assert.deepEqual([...build(0, SEALED_TODAY).ids].sort(), [...build(0, null).ids].sort());
  // 10 bytes to spare without today: all three stay; with it, the last one goes, its today and stocks entry with it.
  const probe = build(0, null);
  const n = budget - bytesOf({ ...probe, size: { bytes: budget, budget, over: false } }) - 10;
  const without = build(n, null);
  assert.equal(without.trimmed.members, undefined);
  assert.equal(without.lines[0].members.length, 3);
  const e = build(n, SEALED_TODAY);
  assert.equal(e.trimmed.members, 1);
  assert.deepEqual(e.lines[0].members.map((m) => [m.id, m.symbol, m.today]), [["L1-1", code(1), SEALED_TODAY], ["L1-2", code(2), SEALED_TODAY]]);
  assert.equal(code(3) in e.stocks, false);
  assert.ok(e.size.bytes <= budget && e.size.over === false, `${e.size.bytes}`);
});

test("in a line the leaders come first: the rule's 领涨 and the leading identities, then who sealed or touched lately and the near ones, then the rest", () => {
  const quiet = DAYS.map((d) => fullDay(d));
  const lastSealed = (streak) => [...DAYS.slice(0, 4).map((d) => fullDay(d)), sealedDay(DAYS[4], streak)];
  const line = lineOf("物理AI", [
    stock("sh603278", "大业股份", { days: quiet }),
    stock("sz000001", "摸板股", { days: [...quiet.slice(0, 4), fullDay(DAYS[4], { touched: true })] }),
    stock("sz000002", "领涨股", { days: lastSealed(1) }),
    stock("sz000003", "高标", { days: lastSealed(3) }),
    stock("sz000004", "看不出", { days: quiet }),
    stock("sz000005", "二板跟风", { days: lastSealed(2) }),
    stock("sz000006", "起过总龙", { days: quiet }),
    stock("sz000007", "被否的龙头", { days: quiet }),
    stock("sz000008", "主题默认", { days: quiet }),
    // Sealed three days ago: the last two known days (the unknown ones skipped) are quiet.
    stock("sz000009", "早封过", { days: [fullDay(DAYS[0]), sealedDay(DAYS[1], 1), fullDay(DAYS[2]), fullDay(DAYS[3], { known: false }), fullDay(DAYS[4])] }),
    // Sealed on the last known day: the unknown day after it does not hide it.
    stock("sz000010", "封了没读到", { days: [...quiet.slice(0, 3), sealedDay(DAYS[3], 1), fullDay(DAYS[4], { known: false })] }),
  ], {
    sh603278: { owner: "用户关注核心", model: "淘汰", rule: null },
    sz000002: { owner: null, model: null, rule: "领涨" },
    sz000003: { owner: null, model: "龙头", rule: null },
    sz000004: { owner: null, model: "还看不出", rule: null },
    sz000005: { owner: null, model: "跟风", rule: null },
    sz000006: { owner: "12-16 起总龙，今天卡位", model: null, rule: null },
    sz000007: { owner: "非龙头", model: null, rule: null },
    sz000008: { owner: "龙头", model: null, rule: null },
  });
  const e = buildPlanEvidence(planEvidenceInput({ lines: [line] }));
  assert.deepEqual(names(e.lines[0]), [
    "高标", "领涨股", "起过总龙", // tier 0: by the latest streak, then as listed
    "二板跟风", "封了没读到", "摸板股", "看不出", // tier 1: by the latest known day's streak (2, 1, 0, 0)
    "大业股份", "被否的龙头", "主题默认", "早封过", // tier 2, as listed
  ]);
  assert.deepEqual(e.lines[0].members.map((m) => m.id).slice(0, 3), ["L1-1", "L1-2", "L1-3"]);
});

test("an owner's 被卡位 is not 卡位: such a member with nothing else for it is tier 2, after a tier-1 one", () => {
  const line = lineOf("量子科技", [stock("sz000555", "神州信息"), stock("sz002197", "看不出")], {
    sz000555: { owner: "前排，被卡位", model: null, rule: null },
    sz002197: { owner: null, model: "还看不出", rule: null },
  });
  const e = buildPlanEvidence(planEvidenceInput({ lines: [line] }));
  assert.deepEqual(names(e.lines[0]), ["看不出", "神州信息"]);
});

test("a line whose leader is listed third comes out with it first", () => {
  const line = lineOf("地产", [stock("sz000002", "万科A"), stock("sh600048", "保利发展"), stock("sh600376", "首开股份")], {
    sh600376: { owner: null, model: null, rule: "领涨" },
  });
  const e = buildPlanEvidence(planEvidenceInput({ lines: [line] }));
  assert.deepEqual(names(e.lines[0]), ["首开股份", "万科A", "保利发展"]);
  assert.equal(e.lines[0].members[0].id, "L1-1");
});

test("the member cap keeps the leaders too: the auction round's six are the six most important", () => {
  const members = Array.from({ length: 9 }, (_, j) => stock(code(j), `股${j}`));
  const e = buildPlanEvidence(planEvidenceInput({
    round: "auction", auction: { look: null, stocks: [], orders: [], previous: null },
    lines: [lineOf("线", members, { [code(8)]: { owner: null, model: "龙头", rule: null } })],
  }));
  assert.deepEqual(names(e.lines[0]), ["股8", "股0", "股1", "股2", "股3", "股4"]);
  assert.equal(e.trimmed.members, 3);
});

test("members are cut the least important first: tier 2, then tier 1, then tier 0, and never a line's last", () => {
  // Each member about `kb` KB, so the budget says how many can stay.
  const padded = (kb) => (symbol, name) => stock(symbol, name, { note: "长".repeat(Math.round((kb * 1024) / 3)) });
  const build = (kb) => {
    const m = padded(kb);
    const leaders = lineOf("领头", [m("sz000101", "甲0"), m("sz000102", "乙0"), m("sz000103", "丙0"), m("sz000104", "丁0")], {
      sz000101: { owner: null, model: "总龙", rule: null }, sz000102: { owner: null, model: "龙头", rule: null },
      sz000103: { owner: null, model: "卡位", rule: null }, sz000104: { owner: null, model: "活口", rule: null },
    });
    const mixed = lineOf("混合", [m("sz000201", "戊2"), m("sz000202", "己1"), m("sz000203", "庚0")], {
      sz000201: { owner: null, model: "跟风", rule: null }, sz000202: { owner: null, model: "助攻", rule: null }, sz000203: { owner: null, model: null, rule: "领涨" },
    });
    return buildPlanEvidence(planEvidenceInput({ news: [], lines: [leaders, mixed], rules: { ...planEvidenceInput().rules, book: [] } }));
  };
  // One to go: the tier-2 member goes, though the other line is longer.
  const one = build(18);
  assert.deepEqual([names(one.lines[0]), names(one.lines[1])], [["甲0", "乙0", "丙0", "丁0"], ["庚0", "己1"]]);
  assert.equal(one.trimmed.members, 1);
  // Three to go: tier 2, then tier 1, then a tier 0 from the longest line.
  const three = build(27);
  assert.deepEqual([names(three.lines[0]), names(three.lines[1])], [["甲0", "乙0", "丙0"], ["庚0"]]);
  assert.equal(three.trimmed.members, 3);
  assert.deepEqual(three.lines[1].members.map((m) => m.id), ["L2-1"]);
  // As many as it takes: every line keeps its first, its leader.
  const all = build(45);
  assert.deepEqual([names(all.lines[0]), names(all.lines[1])], [["甲0"], ["庚0"]]);
  assert.equal(all.trimmed.members, 5);
  for (const e of [one, three, all]) assert.ok(bytesOf(e) <= ROUND_BUDGET_BYTES.close, `${bytesOf(e)} bytes`);
});

test("12-21: a line of four with a 淘汰 first and the 龙头 third, trimmed to one member, keeps the 龙头", () => {
  const big = { note: "长".repeat(12_000) };
  const line = lineOf("物理AI·机器人", [
    stock("sh603278", "大业股份", big), stock("sh688000", "宇树科技", big), stock("sh600376", "首开股份", big), stock("sh603728", "鸣志电器", big),
  ], {
    sh603278: { owner: "用户关注核心", model: "淘汰", rule: null },
    sh688000: { owner: "用户关注核心 · 科创板", model: "跟风", rule: null },
    sh600376: { owner: "领涨", model: "龙头", rule: null },
    sh603728: { owner: "同题材 / 行业观察", model: null, rule: null },
  });
  const e = buildPlanEvidence(planEvidenceInput({ round: "auction", auction: { look: null, stocks: [], orders: [], previous: null }, lines: [line] }));
  assert.deepEqual(names(e.lines[0]), ["首开股份"]);
  assert.equal(e.lines[0].members[0].id, "L1-1");
  assert.deepEqual(e.lines[0].members[0].identities, { owner: "领涨", model: "龙头", rule: null });
  assert.equal(e.trimmed.members, 3);
});

test("stocks lists only what the evidence names: not a member beyond the line's cap, not a code handed in for nothing", () => {
  const members = Array.from({ length: 14 }, (_, j) => stock(code(j), `股${j}`));
  const stocks = new Map([...planEvidenceInput().stocks, ...members.map((m) => [m.symbol, { name: m.name, prevCloseCents: 1000 }])]);
  const e = buildPlanEvidence(planEvidenceInput({ lines: [lineOf("线", members)], stocks, ownerVoided: ["sz002707"] }));
  assert.equal(e.lines[0].members.length, 12);
  for (const j of [12, 13]) assert.equal(code(j) in e.stocks, false, `the ${j + 1}th member`);
  for (let j = 0; j < 12; j++) assert.ok(code(j) in e.stocks);
  // Named elsewhere: the account's position (首开股份) and the owner's voided code; 宁德时代 named nowhere.
  assert.ok("sh600376" in e.stocks && "sz002707" in e.stocks);
  assert.equal("sz300750" in e.stocks, false);
  assert.deepEqual(Object.keys(e.stocks).sort(), [...members.slice(0, 12).map((m) => m.symbol), "sh600376", "sz002707"].sort());
  // A buy of a code the evidence no longer names is refused: it is not in the evidence.
  const plan = goodPlan();
  plan.buys[0] = { ...plan.buys[0], symbol: code(13), line: "L1", identity: "跟风" };
  assert.throws(() => validatePlan(JSON.stringify(plan), e, { round: "close", bookIds }), (error) => error.category === "REFERENCE" && /不在给你的证据里/.test(error.message));
});

test("a member the trim cuts takes its stocks entry along, unless the evidence still names it elsewhere", () => {
  const padded = (symbol, name) => stock(symbol, name, { note: "长".repeat(10_000) });
  const previous = { stance: { act: "做", why: "x" }, buys: [{ id: "b1", symbol: code(3) }], holds: [], skips: [] };
  const lines = [
    lineOf("甲线", [padded(code(1), "领头"), padded(code(2), "跟着"), padded(code(3), "上一版买的"), padded(code(4), "也在乙线"), padded("sh600376", "拿着的")], { [code(1)]: { owner: null, model: null, rule: "领涨" } }),
    lineOf("乙线", [stock(code(4), "也在乙线"), stock(code(5), "乙的头")], { [code(5)]: { owner: null, model: null, rule: "领涨" } }),
  ];
  const stocks = new Map([1, 2, 3, 4, 5].map((j) => [code(j), { name: `股${j}`, prevCloseCents: 1000 }]).concat([["sh600376", { name: "首开股份", prevCloseCents: 372 }]]));
  const e = buildPlanEvidence(planEvidenceInput({
    round: "auction", auction: { look: null, stocks: [], orders: [], previous }, lines, stocks, news: [], rules: { ...planEvidenceInput().rules, book: [] },
  }));
  // Every padded member but the line's first is cut (each about 30 KB, the budget 60 KB).
  assert.deepEqual(names(e.lines[0]), ["领头"]);
  assert.equal(code(2) in e.stocks, false, "cut and named nowhere else: gone");
  assert.ok(code(3) in e.stocks, "the last version's buy");
  assert.ok(code(4) in e.stocks, "still a member of the other line");
  assert.ok("sh600376" in e.stocks, "the account's position");
  assert.ok(code(1) in e.stocks && code(5) in e.stocks);
});

// The auction round's input on one line of `members` (the first leads), with the last version `previous` and the account `account`.
const auctionWith = ({ members, previous = null, account, closed, orders = [], stocks: auctionStocks = [] }) => planEvidenceInput({
  round: "auction",
  auction: { look: null, stocks: auctionStocks, orders, previous },
  lines: [lineOf("线", members, { [members[0].symbol]: { owner: null, model: null, rule: "领涨" } })],
  stocks: new Map([...members.map((m) => [m.symbol, { name: m.name, prevCloseCents: 1000 }]), ["sh600376", { name: "首开股份", prevCloseCents: 372 }]]),
  news: [], rules: { ...planEvidenceInput().rules, book: [] },
  ...(account ? { account } : {}), ...(closed ? { closed } : {}),
});
const exitsWatching = (symbol) => [{ kind: "auction", when: [{ kind: "oneWord", symbol, is: true }] }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }];

test("12-21 review: the pre-open buy's 竞价卖 watches the line's 9th member; the auction round keeps 6, the code stays, and the buy written again passes", () => {
  const members = Array.from({ length: 10 }, (_, j) => stock(code(j), `股${j}`));
  const buy = {
    id: "b1", symbol: code(0), name: "股0", method: "打板", fraction: 3, modes: ["修复"], params: { windowEnd: "10:30" }, require: [], voidIf: [],
    exits: exitsWatching(code(8)), why: [{ text: "线里最先封的那只。", refs: ["L1-1"] }], line: "L1", identity: "龙头",
  };
  const previous = { stance: { act: "做", why: "修复期只做最强的一只。" }, buys: [buy], holds: [], skips: [] };
  const e = buildPlanEvidence(auctionWith({ members, previous }));
  assert.equal(e.lines[0].members.length, 6);
  assert.ok(code(8) in e.stocks, "the code the last version's exit watches");
  const again = { stance: previous.stance, buys: [buy], holds: [], skips: [] };
  assert.equal(validatePlan(JSON.stringify(again), e, { round: "auction", bookIds }).buys[0].exits[0].when[0].symbol, code(8));
});

test("the last version's require, voidIf, hold-exit and skip codes keep their stocks entries, through the cap and through the trim", () => {
  const previousOn = (req, voidIf, watched, target) => ({
    stance: { act: "做", why: "x" },
    buys: [{ id: "b1", symbol: code(0), require: [{ kind: "sealedNow", symbol: req }], voidIf: [{ kind: "changeNow", symbol: voidIf, max: -3 }], exits: [] }],
    holds: [{ symbol: "sh600376", exits: exitsWatching(watched) }],
    skips: [{ target: "L1", why: "线" }, { target, why: "这只不碰" }],
  });
  // Through the cap: the 7th to 10th of ten, none kept by the line.
  const ten = Array.from({ length: 10 }, (_, j) => stock(code(j), `股${j}`));
  const capped = buildPlanEvidence(auctionWith({ members: ten, previous: previousOn(code(6), code(7), code(8), code(9)) }));
  assert.equal(capped.lines[0].members.length, 6);
  for (const j of [6, 7, 8, 9]) assert.ok(code(j) in capped.stocks, `the ${j + 1}th`);
  // Through the trim: after the leader one padded member named by nothing, then four (about 30 KB each) the last version names, cut from the end.
  const padded = [stock(code(0), "领头"), ...[5, 1, 2, 3, 4].map((j) => stock(code(j), `股${j}`, { note: "长".repeat(10_000) }))];
  const trimmed = buildPlanEvidence(auctionWith({ members: padded, previous: previousOn(code(1), code(2), code(3), code(4)) }));
  assert.equal(trimmed.trimmed.members, 4);
  assert.deepEqual(trimmed.lines[0].members.map((m) => m.symbol), [code(0), code(5)]);
  for (const j of [1, 2, 3, 4]) assert.ok(code(j) in trimmed.stocks, `the last version names ${code(j)}`);
});

test("a code of the account's last closed trades keeps its stocks entry, and a skip of it is accepted", () => {
  const stocks = new Map([...planEvidenceInput().stocks, ["sh601888", { name: "刚卖的", prevCloseCents: 1500 }]]);
  const e = buildPlanEvidence(planEvidenceInput({ stocks, closed: [{ symbol: "sh601888", name: "刚卖的", pnlCents: -300, soldOn: "2026-12-18" }] }));
  assert.ok("sh601888" in e.stocks);
  const plan = goodPlan();
  plan.skips.push({ target: "sh601888", why: "刚卖掉，不再碰。" });
  assert.equal(validatePlan(JSON.stringify(plan), e, { round: "close", bookIds }).skips.length, 2);
});

test("the account's orders, the auction's stocks and orders and the last version's holds keep their stocks entries through the trim", () => {
  const padded = [stock(code(0), "领头"), ...[5, 1, 2, 3, 4].map((j) => stock(code(j), `股${j}`, { note: "长".repeat(10_000) }))];
  const e = buildPlanEvidence(auctionWith({
    members: padded,
    account: { positions: [], orders: [{ id: "o-1", side: "buy", symbol: code(1), status: "挂着" }] },
    stocks: [{ symbol: code(2), name: "股2", openCents: null }],
    orders: [{ id: "o-2", side: "buy", symbol: code(3), status: "在竞价里" }],
    previous: { stance: { act: "做", why: "x" }, buys: [], holds: [{ symbol: code(4), exits: "照旧" }], skips: [] },
  }));
  assert.equal(e.trimmed.members, 4);
  assert.deepEqual(e.lines[0].members.map((m) => m.symbol), [code(0), code(5)]);
  for (const j of [1, 2, 3, 4]) assert.ok(code(j) in e.stocks, code(j));
});

test("the bytes of a cut member's stocks entry count toward the trim: no more members go than must", () => {
  const budget = ROUND_BUDGET_BYTES.close;
  const long = "名".repeat(320);
  // 领头 (tier 0), 平常 and 长名 (tier 2, cut first, last listed): 长名's stocks entry is about 1 KB.
  const build = (n) => buildPlanEvidence(planEvidenceInput({
    news: [], rules: { ...planEvidenceInput().rules, book: [], owner: ["退潮不接力", "x".repeat(n)] },
    lines: [lineOf("线", [stock(code(1), "领头"), stock(code(2), "平常"), stock(code(3), "长名")], { [code(1)]: { owner: null, model: null, rule: "领涨" } })],
    stocks: new Map([[code(1), { name: "领头", prevCloseCents: 1000 }], [code(2), { name: "平常", prevCloseCents: 1000 }], [code(3), { name: long, prevCloseCents: 1000 }]]),
  }));
  const probe = build(0);
  const memberBytes = bytesOf(probe.lines[0].members[2]) + 1;
  const entryBytes = Buffer.byteLength(`${JSON.stringify(code(3))}:${JSON.stringify(probe.stocks[code(3)])},`);
  assert.ok(entryBytes > 900, `${entryBytes}`);
  // Over the budget by 50 bytes more than 长名's member: cutting it and its entry is enough.
  const base = bytesOf({ ...probe, size: { bytes: budget, budget, over: false } });
  const e = build(budget - base + memberBytes + 50);
  assert.equal(e.trimmed.members, 1);
  assert.deepEqual(names(e.lines[0]), ["领头", "平常"]);
  assert.equal(code(3) in e.stocks, false);
  assert.equal(e.size.over, false);
});

test("80 members of five days each come to under 1 KB a member, and so they do with the midday round's today", () => {
  const roles = ["12-17 首板，09:50 封；早盘直线封板", "同题材 / 行业观察", "中军，12-16 按成交额提：上半年日均 155 亿、全市场第三", "领涨", null];
  const models = ["龙头", "跟风", "还看不出", "前龙头", null];
  const lines = Array.from({ length: 8 }, (_, i) => {
    const members = Array.from({ length: 10 }, (_, j) => {
      const n = i * 10 + j;
      // Every third member sealed its last two days; every seventh lit on 12-17 (a gain from then).
      const days = DAYS.map((d, k) => {
        const lit = n % 7 === 0 && k >= 3 ? { since: "2026-12-17", gain: 9.990662931839388 + k } : {};
        return n % 3 === 0 && k >= 3 ? sealedDay(d, k - 2, lit) : fullDay(d, { change: -1.8549747048903775 + k * 1.1374, close: 11.64 + k * 0.07, ...lit });
      });
      return stock(code(n), `股票${n}`, { days, short: `股${n}` });
    });
    const identities = Object.fromEntries(members.map((m, j) => [m.symbol, { owner: roles[j % roles.length], model: models[j % models.length], rule: j === 0 ? "领涨" : null }]));
    return lineOf(`线${i + 1}`, members, identities);
  });
  // Every third member sealed today with its seal and streak, the rest touched (the longest of the other kinds).
  const withToday = lines.map((line) => ({ ...line, members: line.members.map((m, j) => ({ ...m, today: j % 3 === 0 ? SEALED_TODAY : TOUCHED_TODAY })) }));
  for (const e of [buildPlanEvidence(planEvidenceInput({ lines })), buildPlanEvidence(planEvidenceInput({ round: "midday", lines: withToday }))]) {
    const members = e.lines.flatMap((line) => line.members);
    assert.equal(members.length, 80);
    assert.equal(e.trimmed.members, undefined);
    assert.equal(members.every((m) => "today" in m), e.round === "midday");
    const average = members.reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)), 0) / members.length;
    assert.ok(average < 1024, `${e.round}: ${Math.round(average)} B a member`);
  }
});

test("the auction round's evidence is smaller: at most 60 KB, 30 paragraphs, 6 members a line", () => {
  const book = Array.from({ length: 50 }, (_, i) => ({ id: `P${String(452 + i).padStart(4, "0")}`, text: "竞价看量。" }));
  const lines = [0, 1].map((i) => ({
    name: `线${i + 1}`, tags: [], catalysts: [], counts: [], answer: null, identities: new Map(),
    members: Array.from({ length: 12 }, (_, j) => member(code(i * 20 + j), `股${j}`)),
  }));
  const news = Array.from({ length: 60 }, (_, i) => ({ time: `2026-12-21 08:${String(i).padStart(2, "0")}`, title: "消息".repeat(400) }));
  const auction = { look: { kind: "auction" }, stocks: [], orders: [], previous: null };
  const e = buildPlanEvidence(planEvidenceInput({ round: "auction", auction, lines, news, rules: { ...planEvidenceInput().rules, book } }));
  assert.ok(bytesOf(e) <= ROUND_BUDGET_BYTES.auction, `${bytesOf(e)} bytes`);
  assert.equal(ROUND_BUDGET_BYTES.auction, 60 * 1024);
  assert.equal(e.rules.book.length, 30);
  assert.ok(e.lines.every((line) => line.members.length === 6));
  assert.ok(e.trimmed.news > 0);
});

test("evidence that cannot be trimmed under 200 KB is refused", () => {
  const rules = { ...planEvidenceInput().rules, owner: Array.from({ length: 300 }, () => "规矩".repeat(400)) };
  assert.throws(() => buildPlanEvidence(planEvidenceInput({ rules })), /200 KB/);
});

test("bookParagraphs keeps the two chapters' buying and selling paragraphs", () => {
  const kept = bookParagraphs([
    { id: "P0451", text: "竞价的时候看量" },
    { id: "P0480", text: "打板要打最强的" },
    { id: "P0500", text: "这一段讲的是心态" },
    { id: "P1296", text: "止损要坚决" },
    { id: "P1297", text: "开盘就卖" },
  ]);
  assert.deepEqual(kept, [{ id: "P0480", text: "打板要打最强的" }, { id: "P1296", text: "止损要坚决" }]);
  assert.ok(BOOK_WORDS.test("封单"));
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `P${String(452 + i).padStart(4, "0")}`, text: "买点" }));
  assert.equal(bookParagraphs(many).length, 120);
  assert.equal(bookParagraphs(many)[119].id, "P0571");
});

test("nothing of the owner's own trades gets in", () => {
  const secret = "所有者真实成交-甲乙丙";
  const input = planEvidenceInput({ trades: [{ symbol: "sz000001", note: secret }] });
  input.account = { ...input.account, trades: [{ note: secret }], ledger: [{ note: secret }] };
  const e = buildPlanEvidence(input);
  assert.equal("trades" in e, false);
  assert.equal("trades" in e.account, false);
  assert.equal(JSON.stringify(e).includes(secret), false);
});

test("the auction round carries the auction; the others carry null", () => {
  const auction = { look: { kind: "auction" }, stocks: [{ symbol: "sz000796", name: "凯撒旅业", open: 360, amountWan: 3000, oneWord: false, sealWan: null }], orders: [], previous: null };
  const inAuction = buildPlanEvidence(planEvidenceInput({ round: "auction", auction }));
  assert.equal(inAuction.auction.stocks[0].id, "Q1");
  assert.deepEqual(inAuction.auction.look, { kind: "auction" });
  for (const round of ["close", "pre", "midday"]) assert.equal(buildPlanEvidence(planEvidenceInput({ round, auction })).auction, null);
  assert.throws(() => buildPlanEvidence(planEvidenceInput({ round: "evening" })), TypeError);
});

test("the account is the paper account's numbers, positions, today's orders and the last 10 closed", () => {
  const closed = Array.from({ length: 14 }, (_, i) => ({ symbol: "sz000796", name: "凯撒旅业", pnlCents: i * 100, closedOn: "2026-12-1" + (i % 9) }));
  const e = buildPlanEvidence(planEvidenceInput({ closed }));
  assert.equal(e.account.cashCents, 80_000_00);
  assert.equal(e.account.positions[0].id, "A-1");
  assert.equal(e.account.closed.length, 10);
  assert.equal(e.account.closed[0].pnlCents, 400);
  assert.equal(e.account.closed[0].id, "A-2");
  assert.deepEqual(e.account.locks, { daily: false, drawdown: false });
  assert.deepEqual(e.account.settings, { maxPositions: 5 });
  assert.equal(e.trimmed.closed, 4);
});

test("missing and ownerVoided pass through; market keeps the last 5 closes", () => {
  const closes = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-1${i}`, stage: "修复" }));
  const e = buildPlanEvidence(planEvidenceInput({ missing: ["消息"], ownerVoided: ["sh600376"], market: { closes, today: [] } }));
  assert.deepEqual(e.missing, ["消息"]);
  assert.deepEqual(e.ownerVoided, ["sh600376"]);
  assert.deepEqual(e.market.closes.map((c) => c.date), ["2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16"]);
  assert.equal(e.market.closes[0].id, "M1");
});

test("what cannot be trimmed to the round's budget is said: looks go first, then the last plan's reasons, then size.over", () => {
  // Owner rules are never trimmed: 150 KB of them puts the close round over its 120 KB budget but under 200 KB.
  const owner = Array.from({ length: 125 }, () => "规矩".repeat(200));
  const today = Array.from({ length: 5 }, (_, i) => ({ kind: "board", at: `2026-12-18T0${i + 1}:00:00.000Z`, note: "看盘".repeat(300) }));
  const e = buildPlanEvidence(planEvidenceInput({ rules: { ...planEvidenceInput().rules, owner }, market: { closes: [{ date: "2026-12-18", stage: "修复" }], today } }));
  assert.equal(e.market.today.length, 0);
  assert.equal(e.trimmed.looks, 5);
  assert.equal(e.size.over, true);
  assert.equal(e.size.budget, ROUND_BUDGET_BYTES.close);
  assert.ok(Math.abs(e.size.bytes - bytesOf(e)) < 16, `${e.size.bytes} vs ${bytesOf(e)}`);
  assert.ok(e.size.bytes > ROUND_BUDGET_BYTES.close && e.size.bytes <= MAX_EVIDENCE_BYTES);

  const small = buildPlanEvidence(planEvidenceInput());
  assert.equal(small.size.over, false);
  assert.equal(small.trimmed.looks, undefined);

  // In the auction round the last plan's reasons go after the looks.
  const previous = { stance: { act: "做", why: "理由".repeat(200) }, buys: [{ id: "b1", symbol: "sz000796", why: [{ text: "x", refs: ["L1-1"] }] }], holds: [], skips: [] };
  const auction = { look: { kind: "auction" }, stocks: [], orders: [], previous };
  const a = buildPlanEvidence(planEvidenceInput({ round: "auction", auction, rules: { ...planEvidenceInput().rules, owner: owner.slice(0, 50) } }));
  assert.equal(a.trimmed.previousWhy, 1);
  assert.equal("why" in a.auction.previous.stance, false);
  assert.equal(a.size.over, true);
});

test("the evidence's own size note counts against the budget, and its bytes are the evidence as written", () => {
  // An owner rule of n plain letters (owner rules are never trimmed) sets the evidence's size byte by byte.
  const withRule = (n) => buildPlanEvidence(planEvidenceInput({ rules: { ...planEvidenceInput().rules, owner: ["退潮不接力", "x".repeat(n)] } }));
  const probe = withRule(0);
  // Without its note the evidence is 10 bytes under the close round's budget; the note itself is wider than that.
  const n = ROUND_BUDGET_BYTES.close - 10 - bytesOf({ ...probe, size: null });
  const e = withRule(n);
  assert.equal(e.rules.owner[1].text.length, n);
  assert.equal(e.size.budget, ROUND_BUDGET_BYTES.close);
  assert.ok(e.size.bytes <= e.size.budget, `${e.size.bytes} bytes`);
  assert.equal(e.size.over, false);
  assert.equal(e.size.bytes, bytesOf(e));
  assert.equal(probe.size.bytes, bytesOf(probe));
});

test("over in the one-byte window: the note saying it fits would not fit, so it says over at exactly the budget", () => {
  const budget = ROUND_BUDGET_BYTES.close;
  // Nothing to trim: no lines, no news, no book; owner rules are never trimmed.
  const build = (n) => buildPlanEvidence(planEvidenceInput({ lines: [], news: [], rules: { ...planEvidenceInput().rules, book: [], owner: ["x".repeat(n)] } }));
  const probe = build(0);
  const base = bytesOf({ ...probe, size: { bytes: budget, budget, over: false } });
  const n = budget + 1 - base;
  // With over: false it would be one byte over; with over: true it is the budget itself.
  const at = build(n);
  assert.deepEqual(at.size, { bytes: budget, budget, over: true });
  assert.equal(bytesOf(at), budget);
  const under = build(n - 1);
  assert.deepEqual(under.size, { bytes: budget, budget, over: false });
  assert.equal(bytesOf(under), budget);
  const past = build(n + 1);
  assert.deepEqual(past.size, { bytes: budget + 1, budget, over: true });
  assert.equal(bytesOf(past), budget + 1);
});

test("the last plan's citations are not carried into the auction round", () => {
  const previous = {
    stance: { act: "做", why: "修复" },
    buys: [{ id: "b1", symbol: "sz000796", line: "L3", why: [{ text: "旅游线的龙头", refs: ["L3-1", "N7"] }] }],
    holds: [], skips: [{ target: "L2", why: "没接力" }, { target: "sz000002", why: "太弱" }],
  };
  const e = buildPlanEvidence(planEvidenceInput({ round: "auction", auction: { look: null, stocks: [], orders: [], previous } }));
  assert.deepEqual(e.auction.previous.buys[0], { buyId: "b1", symbol: "sz000796", why: [{ text: "旅游线的龙头" }] });
  assert.deepEqual(e.auction.previous.skips, [{ why: "没接力" }, { target: "sz000002", why: "太弱" }]);
  assert.equal(JSON.stringify(e.auction.previous).includes("L3"), false);
});

test("a stock out of scope has no limits; the book is deduped; at and news times are checked", () => {
  const e = buildPlanEvidence(planEvidenceInput({
    lines: withCatl(),
    news: [
      { time: "2026-12-18T12:10:00.000Z", title: "后来的" },
      { time: "2026-12-18 19:30", title: "先来的" },
      { time: "2026-12-18", title: "只有日期" },
      { time: "昨天", title: "读不出时间" },
    ],
    rules: { ...planEvidenceInput().rules, book: [{ id: "P0480", text: "打板" }, { id: "P0480", text: "又一遍" }] },
  }));
  assert.deepEqual(e.stocks.sz300750, { name: "宁德时代", prevCloseCents: 25000, limitUpCents: null, limitDownCents: null, inScope: false });
  assert.deepEqual(e.rules.book, [{ id: "P0480", text: "打板" }]);
  assert.deepEqual(e.news.map((n) => [n.time, n.title]), [["2026-12-18", "只有日期"], ["2026-12-18 19:30", "先来的"], ["2026-12-18 20:10", "后来的"]]);
  assert.equal(e.trimmed.news, 1);
  for (const at of [undefined, "", "2026-12-18", "not a time"])
    assert.throws(() => buildPlanEvidence(planEvidenceInput({ at })), TypeError);
});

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

test("each stock carries the target day's limits and whether it is in scope", () => {
  const e = buildPlanEvidence(planEvidenceInput());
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

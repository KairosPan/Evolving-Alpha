import test from "node:test";
import assert from "node:assert/strict";
import { createAnswerer } from "../line-answerer.mjs";
import { createAnswerBook } from "../line-answers.mjs";
import { createTeachingBook } from "../line-teachings.mjs";
import { createMarketBoardService } from "../market-board-service.mjs";
import { createQuoteDays } from "../quote-days.mjs";

const DATE = "2026-12-02";
const DATES = ["2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", DATE];

const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 1, gain: null, ...over });
const up = (date, streak) => day(date, { sealed: true, streak, first: 93000, last: 93000, broken: 0, change: 10, gain: 20 });
const cell = (d) => (d.sealed ? { k: "up", streak: d.streak, first: d.first, last: d.last, broken: d.broken, type: null, turnover: null, seal: null }
  : { k: "none", change: d.change, volumeTimes: null });
const event = (date, symbol, name, kind, fact, para = "P0773") => ({ name, kind, id: `${date}|${symbol}|${kind}`, date, fact, para });

// One theme's facts in the shape board.factsOf gives. With `stripRoles` every
// short is "" and there is no 助攻 here (the fake has no dragon to count it by).
function themeFacts({ themeId, lineId, lineName = lineId, owner = "agent", stripRoles = false, prefix = themeId, members: given = null }) {
  const members = given ?? [
    { symbol: `sz${prefix}1`, name: `${lineName}甲`, short: stripRoles ? "" : "总龙", days: DATES.map((d, i) => (i >= 2 ? up(d, i - 1) : day(d))) },
    { symbol: `sz${prefix}2`, name: `${lineName}乙`, short: stripRoles ? "" : "跟风", days: DATES.map((d) => day(d)) },
  ];
  const events = new Map(members.map((m) => [m.symbol, [event(DATE, m.symbol, "首板", "firstBoard", "09:40 封板", "")]]));
  if (!stripRoles) events.get(members[1].symbol).push(event(DATE, members[1].symbol, "助攻", "assist", `在${members[0].name}（总龙）封回之前`, "P0431"));
  const rows = DATES.filter((d) => d >= "2026-11-30");
  return {
    themeId, themeName: themeId, owner, line: { id: lineId, name: lineName, tags: [] }, ignition: { date: "2026-11-30", driver: "新规发布" },
    catalysts: [], dates: DATES, from: "2026-11-30",
    members, columns: members.map(({ symbol, name }) => ({ symbol, name })), events,
    counts: DATES.map((d) => ({ date: d, read: true, lineUp: 3, firstBoards: 1, marketUp: 60, marketDown: 5, symbols: [] })),
    candidates: [], stages: new Map(),
    table: {
      from: "2026-11-30",
      rows: rows.map((d) => ({ date: d, marketUp: 60, marketDown: 5, cells: members.map((m) => cell(m.days.find((x) => x.date === d))) })),
      gains: members.map((m) => ({ symbol: m.symbol, percent: 20 })),
      columns: members.map(({ symbol, name, short }) => ({ symbol, name, short })),
    },
    lead: null, leadBy: null,
  };
}

// An answer the runner would have let through: every stock 还看不出.
const answerFor = (evidence) => ({
  ignition: { pick: "kept" },
  catalysts: [],
  stocks: evidence.stocks.map((stock) => ({ stock: stock.id, identity: "还看不出", since: evidence.date, basis: [], watch: null })),
  stage: { pick: "还看不出", events: [] },
  conclusion: "还看不出谁领。",
  unclear: [],
});

function memoryStore() {
  const lines = [];
  return { lines, readLines: () => ({ records: lines.map((line) => JSON.parse(JSON.stringify(line))), damaged: 0 }), appendLine: (_file, record) => lines.push(record) };
}

// Lines l1..lN, each with one theme t1..tN; `extra` themes are added as given.
function setup({ count = 2, ready = { ok: true }, request = null, extra = [], liveExtra = {}, rules = [{ id: "rule-1", text: "主升期里高标断了是回踩。" }], now = () => new Date("2026-12-02T21:00:00+08:00"), book: givenBook = null, lineFactsOf = null, moreLive = [], find = null, deps = {} } = {}) {
  const calls = { factsOf: [], lineFactsOf: [], liveLines: [], requests: [], kinds: [], applied: [], find: 0, rules: 0, judgment: 0, logs: [] };
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const board = {
    async factsOf({ date, stripRoles, proposedDragonOf }) {
      calls.factsOf.push({ date, stripRoles });
      calls.proposedDragonOf = proposedDragonOf;
      return [
        ...ids.map((i) => themeFacts({ themeId: `t${i}`, lineId: `l${i}`, prefix: String(i).padStart(5, "0"), stripRoles })),
        ...extra.map((make) => make({ stripRoles })),
      ];
    },
    ...(lineFactsOf ? { lineFactsOf(input) { calls.lineFactsOf.push(input); return lineFactsOf(input); } } : {}),
  };
  const liveLines = (date) => {
    calls.liveLines.push(date);
    return [...ids.map((i) => ({ lineId: `l${i}`, lineName: `l${i}`, themeIds: [`t${i}`], lineUp: 20 - i, words: [], stocks: new Map(), ...(liveExtra[`l${i}`] ?? {}) })), ...moreLive];
  };
  const store = memoryStore();
  let n = 0;
  const book = givenBook ?? createAnswerBook({ store, now, newId: () => `a${++n}` });
  const model = {
    async ready(kind) {
      calls.ready = (calls.ready ?? 0) + 1;
      return typeof ready === "function" ? ready(kind) : ready;
    },
    async request({ kind, evidence }) {
      calls.kinds.push(kind);
      calls.requests.push(evidence);
      if (request) return request(evidence, calls.requests.length, kind);
      return { status: "done", run: `run-${calls.requests.length}`, output: answerFor(evidence) };
    },
  };
  const answerer = createAnswerer({
    model,
    board,
    lines: { async applyAnswer(input) { calls.applied.push(input); return { applied: [], proposals: [] }; } },
    book,
    archive: { find: (query) => { calls.find += 1; return find ? find(query) : []; } },
    judgment: () => { calls.judgment += 1; return { groups: [{ title: "总龙", items: [{ id: "j1", tag: "总龙", text: "总龙是身位最高、带着题材走的那只。" }] }], gaps: [] }; },
    rules: () => { calls.rules += 1; return rules; },
    stageOf: () => "发酵",
    liveLines,
    log: (line) => calls.logs.push(line),
    ...deps,
  });
  return { answerer, calls, book, store, model };
}

test("a line answered today is not asked again", async () => {
  const { answerer, calls, book } = setup();
  const first = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(first.map((r) => [r.lineId, r.status]), [["l1", "done"], ["l2", "done"]]);
  assert.equal(calls.requests.length, 2);
  assert.ok(book.has("l1", DATE) && book.has("l2", DATE));
  const second = await answerer.answer({ date: DATE, at: "2026-12-02T20:40:00+08:00" });
  assert.equal(calls.requests.length, 2, "no model call for a line answered today");
  assert.deepEqual(second.map((r) => [r.lineId, r.status]), [["l1", "skipped"], ["l2", "skipped"]]);
  // What was stored and handed on.
  const record = book.latest("l1");
  assert.deepEqual(record.themeIds, ["t1"]);
  assert.equal(record.run, "run-1");
  assert.deepEqual(record.facts, { from: "2026-11-30", ignition: { date: "2026-11-30", driver: "新规发布" }, columns: [{ symbol: "sz000011", name: "l1甲" }, { symbol: "sz000012", name: "l1乙" }] });
  assert.equal(record.answer.stocks[0].symbol, "sz000011", "resolved: the short ids turned back");
  assert.deepEqual(calls.applied[0].themes, [{ themeId: "t1", owner: "agent" }]);
  assert.equal(calls.applied[0].run, "run-1");
  assert.equal(calls.applied[0].resolved, record.answer);
});

test("a failed line does not stop the others", async () => {
  const { answerer, calls, book, store } = setup({
    count: 3,
    request: (evidence, n) => {
      if (evidence.lineId === "l1") return { status: "failed", run: "run-x", reason: "模型这一轮没答出来。" };
      if (evidence.lineId === "l2") throw new Error("boom");
      return { status: "done", run: `run-${n}`, output: answerFor(evidence) };
    },
  });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "failed"], ["l2", "failed"], ["l3", "done"]]);
  assert.equal(results[0].reason, "模型这一轮没答出来。");
  assert.equal(calls.requests.length, 3);
  const failures = store.lines.filter((r) => r.kind === "answer.failed");
  assert.deepEqual(failures.map((r) => [r.lineId, r.day, r.run]), [["l1", DATE, "run-x"], ["l2", DATE, null]]);
  assert.equal(failures[0].reason, "模型这一轮没答出来。");
  assert.ok(failures[1].reason.length > 0);
  assert.ok(calls.logs.some((line) => line.includes("boom")));
  assert.ok(!book.has("l1", DATE) && !book.has("l2", DATE) && book.has("l3", DATE));
  assert.deepEqual(calls.applied.map((a) => a.lineId), ["l3"]);
});

test("at most eight lines and no more calls than the cap allows", async () => {
  // Ten live lines, no cap: eight are asked, the most limit-ups first.
  const wide = setup({ count: 10 });
  const all = await wide.answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.equal(wide.calls.requests.length, 8);
  assert.deepEqual(all.map((r) => r.lineId), ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8"]);
  // A cap of three answers left today: the fourth call is turned down and
  // nothing more is asked; the rest are skipped, not failed.
  const capped = setup({
    count: 10,
    request: (evidence, n) => (n <= 3 ? { status: "done", run: `run-${n}`, output: answerFor(evidence) } : { status: "skipped", reason: "今天答案已经跑满 12 次。" }),
  });
  const results = await capped.answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.equal(capped.calls.requests.length, 4);
  assert.deepEqual(results.map((r) => r.status), ["done", "done", "done", "skipped", "skipped", "skipped", "skipped", "skipped"]);
  assert.ok(results.slice(3).every((r) => r.reason === "今天答案已经跑满 12 次。"));
  assert.equal(capped.store.lines.filter((r) => r.kind === "answer.failed").length, 0);
});

test("nothing is gathered when the model cannot run", async () => {
  const { answerer, calls } = setup({ ready: { ok: false, reason: "模型开关关着。" } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results, []);
  assert.deepEqual(calls.factsOf, []);
  assert.deepEqual(calls.liveLines, []);
  assert.equal(calls.find + calls.rules + calls.judgment + calls.requests.length, 0);
  assert.ok(calls.logs.some((line) => line.includes("模型开关关着。")));
});

test("the answer is filed under the day asked, not the day it ran", async () => {
  // Run the morning after (Beijing 12-03 07:30) for 12-02.
  const { answerer, calls, book } = setup({ count: 1, now: () => new Date("2026-12-03T07:30:00+08:00") });
  await answerer.answer({ date: DATE, at: "2026-12-03T07:30:00+08:00" });
  assert.deepEqual(calls.factsOf, [{ date: DATE, stripRoles: false }]);
  assert.deepEqual(calls.liveLines, [DATE]);
  assert.equal(calls.requests[0].date, DATE);
  assert.equal(calls.requests[0].at, "2026-12-03T07:30:00+08:00");
  assert.equal(book.latest("l1").day, DATE);
  assert.equal(book.has("l1", "2026-12-03"), false);
  assert.equal(calls.applied[0].day, DATE);
});

test("with stripRoles the evidence the model gets has no 总龙 anywhere", async () => {
  // Yesterday's answer called the first stock 总龙.
  const withYesterday = () => {
    let n = 0;
    const book = createAnswerBook({ store: memoryStore(), now: () => new Date("2026-12-01T21:00:00+08:00"), newId: () => `old${++n}` });
    book.add({ lineId: "l1", lineName: "l1", day: "2026-12-01", run: "r0", themeIds: ["t1"],
      resolved: { stocks: [{ symbol: "sz000011", name: "l1甲", identity: "总龙" }], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
    return book;
  };
  const { answerer, calls } = setup({ count: 1, book: withYesterday() });
  await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00", stripRoles: true });
  assert.deepEqual(calls.factsOf, [{ date: DATE, stripRoles: true }]);
  const evidence = calls.requests[0];
  const identityWords = /总龙|龙头|补涨|跟风|助攻|卡位|中军/;
  for (const part of ["stocks", "events"]) assert.doesNotMatch(JSON.stringify(evidence[part]), identityWords, part);
  assert.ok(evidence.events.every((e) => e.kind !== "assist"));
  // The model's own earlier answer is not the owner's: it stays.
  assert.deepEqual(evidence.previous, { date: "2026-12-01", identities: [{ stock: "s1", identity: "总龙" }], stage: "还在走" });
  // Without stripRoles the owner's 总龙 shows (the 助攻's fact).
  const control = setup({ count: 1, book: withYesterday() });
  await control.answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.ok(JSON.stringify(control.calls.requests[0].events).includes("总龙"));
});

test("a second round the same day answers no more than eight lines in all", async () => {
  // First round: five answered, one failed (six lines with a record today).
  const store = memoryStore();
  let n = 0;
  const book = createAnswerBook({ store, now: () => new Date("2026-12-02T21:00:00+08:00"), newId: () => `a${++n}` });
  const first = setup({ count: 6, book, request: (evidence, k) => (k === 6 ? { status: "failed", run: "r6", reason: "没答出来。" } : { status: "done", run: `r${k}`, output: answerFor(evidence) }) });
  await first.answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.equal(first.calls.requests.length, 6);
  // Second round, twelve live lines: the failed one is tried again (it has
  // its place already) and only two new ones may be asked.
  const second = setup({ count: 12, book });
  const results = await second.answerer.answer({ date: DATE, at: "2026-12-02T21:30:00+08:00" });
  assert.deepEqual(second.calls.requests.map((e) => e.lineId), ["l6", "l7", "l8"]);
  assert.deepEqual(results.filter((r) => r.status === "done").map((r) => r.lineId), ["l6", "l7", "l8"]);
  assert.equal(new Set(store.lines.filter((r) => r.day === DATE).map((r) => r.lineId)).size, 8);
  // A third round has no room left.
  const third = setup({ count: 12, book });
  await third.answerer.answer({ date: DATE, at: "2026-12-02T22:00:00+08:00" });
  assert.equal(third.calls.requests.length, 0);
});

test("an answer book that cannot be read stops the round, logged", async () => {
  const broken = { has() { throw new Error("坏了"); }, latest() { throw new Error("坏了"); }, ofDay() { throw new Error("坏了"); } };
  const { answerer, calls } = setup({ book: broken });
  assert.deepEqual(await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" }), []);
  assert.equal(calls.requests.length, 0);
  assert.ok(calls.logs.some((line) => line.includes("坏了")));
});

test("one answer for a line with two themes: members merged, the first theme leads", async () => {
  const second = ({ stripRoles }) => {
    const facts = themeFacts({ themeId: "t1b", lineId: "l1", lineName: "l1", owner: "owner", prefix: "00001", stripRoles });
    // Shares the first theme's lead stock and adds one of its own.
    facts.members[1] = { ...facts.members[1], symbol: "sz9990001", name: "l1丙" };
    facts.columns = facts.members.map(({ symbol, name }) => ({ symbol, name }));
    facts.from = "2026-11-27";
    return facts;
  };
  const { answerer, calls, book } = setup({ count: 1, extra: [second], liveExtra: { l1: { themeIds: ["t1", "t1b"] } } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.requests[0].table.from, "2026-11-30", "the first theme's table");
  assert.deepEqual(book.latest("l1").themeIds, ["t1", "t1b"]);
  assert.deepEqual(calls.applied[0].themes, [{ themeId: "t1", owner: "agent" }, { themeId: "t1b", owner: "owner" }]);
});

test("evidence carrying a paragraph number or a link is not sent", async () => {
  // The owner's driver is free text the answerer does not clean: the whole-evidence check catches it.
  const dirty = ({ stripRoles }) => ({ ...themeFacts({ themeId: "t1", lineId: "l1", prefix: "00001", stripRoles }), ignition: { date: "2026-11-30", driver: "新规发布，见 https://example.test/x" } });
  const { answerer, calls, store } = setup({ count: 0, extra: [dirty], moreLive: [{ lineId: "l1", lineName: "l1", themeIds: ["t1"], lineUp: 20, words: [], stocks: new Map() }] });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status, r.reason]), [["l1", "failed", "证据里混进了段落号或链接"]]);
  assert.equal(calls.requests.length, 0);
  assert.deepEqual(store.lines.map((r) => [r.kind, r.reason]), [["answer.failed", "证据里混进了段落号或链接"]]);
});

test("a headline or a rule with a paragraph number or a link is dropped, logged, and the line still answered", async () => {
  const { answerer, calls, store } = setup({
    count: 1,
    rules: [{ id: "rule-1", text: "照这一条来，见 https://example.test/x" }, { id: "rule-2", text: "主升期里高标断了是回踩。" }],
    find: () => [
      { id: "f1", time: "2026-12-01 08:30", title: "l1 新规发布", url: "https://example.test/f1" },
      { id: "f2", time: "2026-12-01 09:30", title: "l1 详见 http://example.test/f2", url: "https://example.test/f2" },
      { id: "f3", time: "2026-12-02 08:30", title: "l1 按 P0403 讲是回踩", url: "https://example.test/f3" },
    ],
  });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(calls.requests[0].news.map((item) => item.title), ["l1 新规发布"]);
  assert.deepEqual(calls.requests[0].rules, [{ id: "r1", text: "主升期里高标断了是回踩。" }]);
  assert.equal(calls.requests[0].hidden.rules.get("r1"), "rule-2");
  assert.equal(calls.logs.filter((line) => line.includes("带段落号或链接")).length, 3);
  assert.deepEqual(store.lines.map((r) => r.kind), ["answer"]);
});

// A day book whose closed day lands after `landsAfter` fills (never, when null).
function fakeDayBook({ landsAfter = null } = {}) {
  let fills = 0;
  return {
    get fills() { return fills; },
    reasonsOf: (date) => (date === DATE && landsAfter !== null && fills >= landsAfter ? new Map([["sz000011", ["l1"]]]) : null),
    fill: () => { fills += 1; return Promise.resolve(); },
  };
}
// A clock that a fake sleep moves on.
function fakeTime() {
  const time = { now: 0, slept: [] };
  time.clock = () => time.now;
  time.sleep = async (ms) => { time.slept.push(ms); time.now += ms; };
  return time;
}

test("a limit-up reason with a paragraph-like number or a link is dropped, logged, and the line still answered", async () => {
  const withReasons = ({ stripRoles }) => ({ ...themeFacts({ themeId: "t1", lineId: "l1", prefix: "00001", stripRoles }), reasons: new Map([
    ["sz000011", [{ date: "2026-11-30", text: "P2025新机型+量子科技" }, { date: "2026-12-01", text: "量子科技" }, { date: DATE, text: "量子科技，见 https://example.test/x" }]],
    ["sz000012", [{ date: DATE, text: "华为P9000芯片" }]],
  ]) });
  const { answerer, calls } = setup({ count: 0, extra: [withReasons], moreLive: [{ lineId: "l1", lineName: "l1", themeIds: ["t1"], lineUp: 20, words: [], stocks: new Map() }] });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.deepEqual(calls.requests[0].stocks.map((stock) => stock.reasons), [[{ date: "2026-12-01", text: "量子科技" }], undefined]);
  assert.equal(calls.logs.filter((line) => line.includes("涨停原因") && line.includes("l1")).length, 3);
});

test("no model call while the closed day is not in the day book", async () => {
  const time = fakeTime();
  const dayBook = fakeDayBook();
  const { answerer, calls, store } = setup({ count: 1, deps: { dayBook, sleep: time.sleep, clock: time.clock, dayWaitMs: 120_000, dayPollMs: 10_000 } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [[null, "waiting"]]);
  assert.equal(calls.requests.length, 0);
  assert.deepEqual([calls.factsOf.length, calls.liveLines.length, calls.ready ?? 0], [0, 0, 0], "nothing gathered, the model not even asked if it can run");
  assert.equal(store.lines.length, 0, "no failure noted: the line was never tried");
  // Waited two minutes at most, through the fills, a poll at a time.
  assert.equal(time.now, 120_000);
  assert.equal(dayBook.fills, 12);
  assert.ok(calls.logs.some((line) => line.includes("还没进日线本")));
});

test("the answer waits for the day book and goes on once the day lands", async () => {
  const time = fakeTime();
  const dayBook = fakeDayBook({ landsAfter: 2 });
  const { answerer, calls } = setup({ count: 1, deps: { dayBook, sleep: time.sleep, clock: time.clock } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.equal(calls.requests.length, 1);
  assert.equal(dayBook.fills, 2);
  // Already in the book: no wait, no fill.
  const landed = fakeDayBook({ landsAfter: 0 });
  const again = setup({ count: 1, deps: { dayBook: landed, sleep: time.sleep, clock: time.clock } });
  assert.deepEqual((await again.answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" })).map((r) => r.status), ["done"]);
  assert.equal(landed.fills, 0);
});

test("paragraph numbers in the owner's rules are stripped, not a reason to fail", async () => {
  const { answerer, calls, store } = setup({
    count: 1,
    rules: ["回踩不换方向（P0403）。", "活口分两种(P0183)，先看谁回流（P0341、P0342）。", "照 P0187、P0188 看身位。", "（P0001）", "TOP2024 这种不是段落号。"].map((text, i) => ({ id: `rule-${i + 1}`, text })),
  });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.equal(calls.requests.length, 1);
  // Between two words one space stays; a word that only ends in P and four digits is not a citation.
  assert.deepEqual(calls.requests[0].rules.map((rule) => rule.text), ["回踩不换方向。", "活口分两种，先看谁回流。", "照 看身位。", "TOP2024 这种不是段落号。"]);
  assert.doesNotMatch(JSON.stringify(calls.requests[0]), /(?<![A-Za-z0-9])P\d{4}/);
  assert.deepEqual(store.lines.map((r) => r.kind), ["answer"]);
});

test("only the lines asked for, and a line with no theme gets no answer from a board without lineFactsOf", async () => {
  const { answerer, calls } = setup({ count: 3, liveExtra: { l3: { lineId: "l9" } } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00", only: ["l2", "l9"] });
  assert.deepEqual(results.map((r) => r.lineId), ["l2"]);
  assert.deepEqual(calls.requests.map((e) => e.lineId), ["l2"]);
});

test("the last answer's 总龙 is handed to factsOf", async () => {
  const { answerer, calls, book } = setup({ count: 3 });
  const stocks = (pairs) => pairs.map(([symbol, identity]) => ({ symbol, name: symbol, identity, since: "2026-11-30", basis: [], watch: null }));
  const add = (lineId, day, pairs) => book.add({ lineId, lineName: lineId, day, run: "r", themeIds: [], resolved: { stocks: stocks(pairs) },
    evidenceSummary: { from: "2026-11-30", ignition: null, columns: [] } });
  // l1: an older 总龙, then a newer one; l2: no 总龙 in its last answer (an older one does not count); l3: none at all.
  add("l1", "2026-11-27", [["sz000012", "总龙"]]);
  add("l1", "2026-12-01", [["sz000011", "总龙"], ["sz000012", "跟风"]]);
  add("l2", "2026-11-30", [["sz000021", "总龙"]]);
  add("l2", "2026-12-01", [["sz000021", "前总龙"], ["sz000022", "还看不出"]]);
  // An answer of the day asked is not the last one before it.
  add("l3", DATE, [["sz000031", "总龙"]]);
  await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00", stripRoles: true });
  assert.equal(typeof calls.proposedDragonOf, "function");
  assert.deepEqual(["t1", "t2", "t3", "nope"].map((themeId) => calls.proposedDragonOf(themeId)), ["sz000011", null, null, null]);
});

test("a line without a theme is answered from board.lineFactsOf, under no theme, within the eight a day", async () => {
  // Nine lines: l1..l8 with a theme, l9 with none and the most limit-ups. Its facts are a theme's with no theme.
  const themeless = (input) => ({ ...themeFacts({ themeId: null, lineId: input.line.id, lineName: input.line.name, prefix: "90000" }), themeId: null, owner: null, ignition: null, candidates: [] });
  const { answerer, calls, book } = setup({ count: 8, lineFactsOf: themeless,
    moreLive: [{ lineId: "l9", lineName: "商业航天", themeIds: [], lineUp: 99, words: [], stocks: new Map(), tagKeys: ["商业航天"], tags: ["商业航天"], lineWords: ["卫星"] }] });
  // An earlier answer of l9 named a 总龙: it is handed to lineFactsOf.
  book.add({ lineId: "l9", lineName: "商业航天", day: "2026-12-01", run: "r", themeIds: [],
    resolved: { stocks: [{ symbol: "sz900001", name: "甲", identity: "总龙", since: "2026-12-01", basis: [], watch: null }] }, evidenceSummary: {} });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(calls.lineFactsOf, [{ date: DATE, line: { id: "l9", name: "商业航天", tagKeys: ["商业航天"], tags: ["商业航天"], lineWords: ["卫星"] }, proposedDragon: "sz900001" }]);
  // It counts toward the eight like any line: it goes first (most limit-ups), and l8 has no room.
  assert.deepEqual(results.map((r) => r.lineId), ["l9", "l1", "l2", "l3", "l4", "l5", "l6", "l7"]);
  assert.equal(calls.requests[0].lineName, "商业航天");
  const kept = book.ofDay(DATE).find((r) => r.lineId === "l9");
  assert.deepEqual(kept.themeIds, []);
  assert.deepEqual(calls.applied.find((input) => input.lineId === "l9").themes, []);
  assert.deepEqual(calls.applied.find((input) => input.lineId === "l1").themes, [{ themeId: "t1", owner: "agent" }]);
  // Asked again the same day: answered already.
  const again = await answerer.answer({ date: DATE, at: "2026-12-02T21:30:00+08:00", only: ["l9"] });
  assert.deepEqual(again, [{ lineId: "l9", status: "skipped", reason: "这条线这一天已经有答案了。" }]);
});

test("a line without a theme whose facts cannot be read, or have nobody, is left out, logged", async () => {
  const live = [{ lineId: "l8", lineName: "坏的", themeIds: [] }, { lineId: "l9", lineName: "空的", themeIds: [] }];
  const { answerer, calls } = setup({ count: 1, moreLive: live,
    lineFactsOf: ({ line }) => { if (line.id === "l8") throw new Error("读不到"); return { members: [] }; } });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => r.lineId), ["l1"]);
  assert.ok(calls.logs.some((line) => line.includes("没有题材的线没取到事实（坏的）：读不到")));
});

test("a line whose theme was taken off the list is answered from the pools", async () => {
  // l2's ledger still links theme t9, but t9 is not on the list: factsOf gives nothing for l2.
  const themeless = (input) => ({ ...themeFacts({ themeId: null, lineId: input.line.id, lineName: input.line.name, prefix: "90000" }), themeId: null, owner: null, ignition: null, candidates: [] });
  const { answerer, calls, book } = setup({ count: 1, lineFactsOf: themeless,
    moreLive: [{ lineId: "l2", lineName: "退名单的", themeIds: ["t9"], lineUp: 5, words: [], stocks: new Map(), tagKeys: [], tags: [] }] });
  const results = await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"], ["l2", "done"]]);
  assert.deepEqual(calls.lineFactsOf.map((input) => input.line.id), ["l2"]);
  assert.deepEqual(book.ofDay(DATE).find((r) => r.lineId === "l2").themeIds, []);
  assert.deepEqual(calls.applied.find((input) => input.lineId === "l2").themes, []);
});

// ---- the owner's rules and examples ----

test("a rule keeps its id when its citations are taken out", async () => {
  const { answerer, calls } = setup({
    count: 1,
    rules: [{ id: "rule-a", text: "主升期里高标断了是回踩（P0321）" }, { id: "rule-b", text: "（P0001）" }, { id: "rule-c", text: "退潮不接力。" }],
  });
  await answerer.answer({ date: DATE, at: "2026-12-02T20:30:00+08:00" });
  const [evidence] = calls.requests;
  assert.deepEqual(evidence.rules, [{ id: "r1", text: "主升期里高标断了是回踩" }, { id: "r2", text: "退潮不接力。" }]);
  assert.equal(evidence.hidden.rules.get("r1"), "rule-a");
  assert.equal(evidence.hidden.rules.get("r2"), "rule-c", "the one dropped does not shift the rest");
});

// A book of examples: each taught in the order given, on the day before DATE.
function examplesOf(...taught) {
  const store = memoryStore();
  let n = 0;
  const book = createTeachingBook({ store, now: () => new Date("2026-12-02T09:00:00+08:00"), newId: () => `j${++n}` });
  for (const over of taught) book.add({
    by: "owner", lineName: over.lineId, themeId: "t1", name: "某只", day: "2026-12-01", identity: "跟风", why: "没带出别人", answerId: "old", before: null, evidenceFile: null, ...over,
  });
  return { book, store, kinds: (kind) => store.lines.filter((record) => record.kind === kind) };
}
const L1_FIRST = { opId: "x-l1", lineId: "l1", symbol: "sz000011", name: "l1甲" };
const ASK = { date: DATE, at: "2026-12-02T20:30:00+08:00" };

test("only this line's examples are given", async () => {
  const examples = examplesOf(L1_FIRST, { opId: "x-l2", lineId: "l2", symbol: "sz000099", name: "别处" });
  const { answerer, calls } = setup({ count: 3, deps: { teachings: () => examples.book } });
  await answerer.answer(ASK);
  const given = new Map(calls.requests.map((evidence) => [evidence.lineId, evidence]));
  assert.deepEqual(given.get("l1").examples, [{ id: "x1", stock: "s1", name: "l1甲", date: "2026-12-01", identity: "跟风", why: "没带出别人" }]);
  assert.equal(given.get("l1").hidden.examples.get("x1"), "x-l1");
  assert.deepEqual(given.get("l2").examples.map((x) => [x.id, x.stock, x.name]), [["x1", null, "别处"]]);
  assert.deepEqual(given.get("l3").examples, []);
});

// A line answered the day before, with nothing new on DATE.
function quietLine() {
  const members = [{ symbol: "sz990001", name: "静甲", short: "", days: DATES.map((d) => day(d)) }, { symbol: "sz990002", name: "静乙", short: "", days: DATES.map((d) => day(d)) }];
  const store = memoryStore();
  let n = 0;
  const book = createAnswerBook({ store, now: () => new Date("2026-12-02T21:00:00+08:00"), newId: () => `a${++n}` });
  book.add({ lineId: "quiet", lineName: "quiet", day: "2026-12-01", run: "r0", themeIds: ["tq"], resolved: { stocks: [], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
  return {
    book, store,
    extra: [({ stripRoles }) => themeFacts({ themeId: "tq", lineId: "quiet", stripRoles, members })],
    moreLive: [{ lineId: "quiet", lineName: "quiet", themeIds: ["tq"], lineUp: 0, words: [], stocks: new Map() }],
  };
}
const QUIET = { opId: "x-q", lineId: "quiet", symbol: "sz990001", name: "静甲" };

test("a live line past the eighth is asked only when an example waits on it; still eight a night", async () => {
  const live = Array.from({ length: 9 }, (_, i) => ({ lineId: `l${i + 1}`, lineName: `l${i + 1}`, themeIds: [`t${i + 1}`], lineUp: 20 - i, words: [], stocks: new Map() }));
  const asked = async (deps) => {
    const { answerer, calls } = setup({ count: 9, deps: { liveLines: () => live.slice(0, 8), allLiveLines: () => live, ...deps } });
    await answerer.answer(ASK);
    return { lines: calls.requests.map((evidence) => evidence.lineId), logs: calls.logs };
  };
  const ninth = examplesOf({ ...L1_FIRST, opId: "x-l9", lineId: "l9" });
  assert.deepEqual((await asked({ teachings: () => ninth.book })).lines, ["l9", "l1", "l2", "l3", "l4", "l5", "l6", "l7"]);
  const capped = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8"];
  // Judged now, and with no examples at all: the eight as before.
  assert.equal(ninth.kinds("judged").length, 1);
  assert.deepEqual((await asked({ teachings: () => ninth.book })).lines, capped);
  assert.deepEqual((await asked({})).lines, capped);
  // The longer list that cannot be read leaves the eight.
  const broken = await asked({ teachings: () => ninth.book, allLiveLines: () => { throw new Error("坏了"); } });
  assert.deepEqual(broken.lines, capped);
  assert.ok(broken.logs.some((line) => line.includes("坏了")));
});

test("a line with an example not judged yet is asked without news, first", async () => {
  const examples = examplesOf(QUIET);
  const { answerer, calls } = setup({ count: 9, ...quietLine(), deps: { teachings: () => examples.book } });
  await answerer.answer(ASK);
  assert.deepEqual(calls.requests.map((evidence) => evidence.lineId), ["quiet", "l1", "l2", "l3", "l4", "l5", "l6", "l7"]);
  // Judged, it waits for news like any other; so does one with no example.
  assert.equal(examples.kinds("judged").length, 1);
  for (const teachings of [() => examples.book, null]) {
    const later = setup({ count: 1, ...quietLine(), deps: { teachings } });
    await later.answerer.answer(ASK);
    assert.deepEqual(later.calls.requests.map((evidence) => evidence.lineId), ["l1"]);
  }
});

test("a line answered today is not asked again for a new example", async () => {
  const examples = examplesOf();
  const { answerer, calls } = setup({ count: 1, deps: { teachings: () => examples.book } });
  await answerer.answer(ASK);
  examples.book.add({ ...L1_FIRST, by: "owner", lineName: "l1", themeId: "t1", day: DATE, identity: "跟风", why: "没带出别人", answerId: "a1" });
  assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), ["skipped"]);
  assert.equal(calls.requests.length, 1);
  assert.equal(examples.book.pending("l1").length, 1);
});

test("an answer marks the examples it was given as judged", async () => {
  const examples = examplesOf(L1_FIRST, { opId: "x-gone", lineId: "l1", symbol: "sz000099", name: "不在了" }, { opId: "x-old", lineId: "l1", symbol: "sz000012", name: "l1乙" });
  examples.book.judged({ exampleId: "x-old", run: "r0", answerId: "a0", after: null });
  const { answerer, book } = setup({ count: 1, deps: { teachings: () => examples.book } });
  await answerer.answer(ASK);
  const record = book.latest("l1");
  assert.deepEqual(examples.kinds("judged").slice(1).map(({ exampleId, run, answerId, after }) => ({ exampleId, run, answerId, after })), [
    { exampleId: "x-gone", run: "run-1", answerId: record.id, after: null },
    { exampleId: "x-l1", run: "run-1", answerId: record.id, after: { identity: "还看不出", suffix: null } },
  ]);
});

test("an example taught while the model runs is left for the next round", async () => {
  const examples = examplesOf(L1_FIRST);
  const { answerer } = setup({ count: 1, deps: { teachings: () => examples.book }, request: (evidence) => {
    examples.book.add({ opId: "x-new", by: "owner", lineId: "l1", lineName: "l1", themeId: "t1", symbol: "sz000012", name: "l1乙", day: "2026-12-01", identity: "淘汰", why: "掉队了", answerId: "old" });
    return { status: "done", run: "run-1", output: answerFor(evidence) };
  } });
  await answerer.answer(ASK);
  assert.deepEqual(examples.book.pending("l1").map((x) => x.id), ["x-new"]);
});

test("a round the model did not come through marks a failure", async () => {
  const examples = examplesOf(L1_FIRST);
  const failing = setup({ count: 1, deps: { teachings: () => examples.book }, request: () => ({ status: "failed", run: "run-x", reason: "模型这一轮超时了。" }) });
  await failing.answerer.answer(ASK);
  assert.deepEqual(examples.kinds("failed").map(({ exampleId, day: on, run, reason }) => ({ exampleId, on, run, reason })),
    [{ exampleId: "x-l1", on: DATE, run: "run-x", reason: "模型这一轮超时了。" }]);
  assert.deepEqual(examples.book.pending("l1").map((x) => x.id), ["x-l1"], "asked again the next night");
  assert.equal(examples.kinds("judged").length, 0);
});

test("a round that never started marks nothing", async () => {
  const dirty = ({ stripRoles }) => ({ ...themeFacts({ themeId: "t1", lineId: "l1", prefix: "00001", stripRoles }), ignition: { date: "2026-11-30", driver: "见 https://example.test/x" } });
  const live = [{ lineId: "l1", lineName: "l1", themeIds: ["t1"], lineUp: 20, words: [], stocks: new Map() }];
  for (const [label, options, status] of [
    ["cap", { count: 1, request: () => ({ status: "skipped", reason: "今天答案已经跑满 12 次。" }) }, "skipped"],
    ["busy", { count: 1, request: () => ({ status: "skipped", reason: "正忙。", busy: true }) }, "skipped"],
    ["dirty", { count: 0, extra: [dirty], moreLive: live }, "failed"],
  ]) {
    const examples = examplesOf(L1_FIRST);
    const { answerer } = setup({ ...options, deps: { teachings: () => examples.book } });
    assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), [status], label);
    assert.deepEqual(examples.store.lines.map((record) => record.kind), ["example"], label);
  }
});

test("a teaching book that throws does not stop the round", async () => {
  const unreadable = setup({ count: 2, deps: { teachings: () => { throw new Error("EACCES"); } } });
  assert.deepEqual((await unreadable.answerer.answer(ASK)).map((r) => r.status), ["done", "done"]);
  assert.deepEqual(unreadable.calls.requests.map((evidence) => evidence.examples), [[], []]);
  assert.ok(unreadable.calls.logs.some((line) => line.includes("EACCES")));
  assert.ok(unreadable.book.has("l1", DATE));

  const examples = examplesOf(L1_FIRST);
  examples.store.appendLine = () => { throw new Error("ENOSPC"); };
  const unwritable = setup({ count: 1, deps: { teachings: () => examples.book } });
  assert.deepEqual((await unwritable.answerer.answer(ASK)).map((r) => r.status), ["done"]);
  assert.ok(unwritable.book.has("l1", DATE));
  assert.equal(unwritable.calls.applied.length, 1);
  assert.ok(unwritable.calls.logs.some((line) => line.includes("ENOSPC")));
});

test("an example with a paragraph number is dropped, the line is still asked", async () => {
  const examples = examplesOf({ ...L1_FIRST, why: "照 P0403 讲是跟风" }, { opId: "x-link", lineId: "l1", symbol: "sz000099", name: "别处", why: "见 https://example.test/x" },
    { opId: "x-ok", lineId: "l1", symbol: "sz000012", name: "l1乙" });
  const { answerer, calls } = setup({ count: 1, deps: { teachings: () => examples.book } });
  assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), ["done"]);
  assert.deepEqual([...calls.requests[0].hidden.examples.values()], ["x-ok"]);
  assert.equal(calls.logs.filter((line) => line.includes("例子") && line.includes("带段落号或链接")).length, 2, "each said once");
  assert.deepEqual(examples.kinds("judged").map((record) => record.exampleId), ["x-ok"]);
});

test("an example the model cannot be shown does not have its line asked without news", async () => {
  const examples = examplesOf({ ...QUIET, why: "照 P0403 讲是跟风" });
  const { answerer, calls } = setup({ count: 1, ...quietLine(), deps: { teachings: () => examples.book } });
  await answerer.answer(ASK);
  assert.deepEqual(calls.requests.map((evidence) => evidence.lineId), ["l1"]);
});

test("a line whose rounds fail three days running is no longer asked first for its example", async () => {
  const nights = ["2026-11-30", "2026-12-01", DATE];
  for (const failing of ["dirty", "throws"]) {
    const examples = examplesOf({ ...QUIET, day: "2026-11-27" });
    const [{ at: taught }] = examples.store.lines;
    let clock = new Date(taught);
    const night = async (n, over = {}) => {
      clock = new Date(Date.parse(taught) + n * 86_400_000);
      const quiet = quietLine();
      if (failing === "dirty") {
        const [make] = quiet.extra;
        quiet.extra = [(input) => ({ ...make(input), ignition: { date: "2026-11-30", driver: "见 https://example.test/x" } })];
      }
      const run = setup({ count: 0, ...quiet, book, deps: { teachings: () => examples.book }, request: () => { throw new Error("boom"); }, ...over });
      return { results: await run.answerer.answer({ ...ASK, date: nights[n - 1] ?? DATE }), calls: run.calls };
    };
    const store = memoryStore();
    let n = 0;
    const book = createAnswerBook({ store, now: () => clock, newId: () => `a${++n}` });
    book.add({ lineId: "quiet", lineName: "quiet", day: "2026-11-27", run: "r0", themeIds: ["tq"], resolved: { stocks: [], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
    for (const i of [1, 2, 3]) assert.deepEqual((await night(i)).results.map((r) => [r.lineId, r.status]), [["quiet", "failed"]], `${failing}, night ${i}`);
    assert.deepEqual((await night(4)).results, [], `${failing}, the fourth night: nothing new on the line`);
    assert.deepEqual(examples.store.lines.map((record) => record.kind), ["example"], "nothing extra on record");
    if (failing === "throws") {
      // Asked for news of its own, the line still has the example.
      const sealed = [{ symbol: "sz990001", name: "静甲", short: "", days: DATES.map((d) => (d === DATE ? up(d, 1) : day(d))) }, { symbol: "sz990002", name: "静乙", short: "", days: DATES.map((d) => day(d)) }];
      const { calls } = await night(4, { extra: [({ stripRoles }) => themeFacts({ themeId: "tq", lineId: "quiet", stripRoles, members: sealed })] });
      assert.deepEqual(calls.requests.map((evidence) => evidence.examples.length), [1]);
    }
  }
});

test("an example voided or taught while an earlier line is asked is seen by the later line", async () => {
  // Both lines have one to be judged; l1 has more limit-ups, so it is asked first.
  const examples = examplesOf(L1_FIRST, { opId: "x-void", lineId: "l2", symbol: "sz000021", name: "l2甲" });
  const { answerer, calls } = setup({ count: 2, deps: { teachings: () => examples.book }, request: (evidence, n) => {
    if (n === 1) {
      examples.book.void({ targetId: "x-void", why: "撤了" });
      examples.book.add({ opId: "x-new", by: "owner", lineId: "l2", lineName: "l2", themeId: "t2", symbol: "sz000022", name: "l2乙", day: "2026-12-01", identity: "淘汰", why: "掉队了", answerId: "old" });
    }
    return { status: "done", run: `run-${n}`, output: answerFor(evidence) };
  } });
  await answerer.answer(ASK);
  assert.deepEqual(calls.requests.map((evidence) => [evidence.lineId, ...evidence.hidden.examples.values()]), [["l1", "x-l1"], ["l2", "x-new"]]);
});

test("an answer that came but could not be stored leaves the example pending", async () => {
  const examples = examplesOf(L1_FIRST);
  const { answerer, book, store } = setup({ count: 1, deps: { teachings: () => examples.book } });
  const append = store.appendLine;
  store.appendLine = (file, record) => { if (record.kind === "answer") throw new Error("ENOSPC"); return append(file, record); };
  assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), ["failed"]);
  assert.equal(book.has("l1", DATE), false);
  assert.deepEqual(examples.store.lines.map((record) => record.kind), ["example"]);
  assert.deepEqual(examples.book.pending("l1").map((x) => x.id), ["x-l1"]);
});

// ---- one line judged again, and lines gone cold ----

const TEACH = { lineId: "l1", day: DATE, at: "2026-12-02T21:10:00+08:00", kind: "teach" };
const PLAN_FIRST = "排在预案后面。";
// An answer with a line of `lessons` for each example it was asked for: the rule given for that example's name, else one of its own.
const withLessons = (evidence, rules = {}) => ({ ...answerFor(evidence),
  ...(evidence.lessons ? { lessons: evidence.lessons.map((id) => ({ example: id, rule: null, same: null, against: Object.fromEntries(evidence.rules.map((rule) => [rule.id, false])), ...(rules[id] ?? { rule: `只靠参股沾边的判跟风（${id}）。` }) })) } : {}) });
const lessonsOn = (examples) => new Map(examples.kinds("judged").filter((r) => r.lesson).map((r) => [r.exampleId, r.lesson]));

test("a taught line is judged again on the day of its answer", async () => {
  const examples = examplesOf();
  const { answerer, calls, book, store } = setup({ count: 2, now: () => new Date("2026-12-02T21:00:00+08:00"), deps: { teachings: () => examples.book } });
  book.add({ lineId: "l1", lineName: "l1", day: "2026-12-01", run: "r0", themeIds: ["t1"], resolved: { stocks: [{ symbol: "sz000011", name: "l1甲", identity: "总龙" }], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
  await answerer.answer(ASK);
  const first = book.lastOfDay("l1", DATE);
  assert.equal(Object.hasOwn(first, "revises"), false, "the evening's own answer does not say it takes another's place");
  examples.book.add({ ...L1_FIRST, by: "owner", lineName: "l1", themeId: "t1", day: DATE, identity: "跟风", why: "没带出别人", answerId: first.id });
  calls.applied.length = 0;
  const result = await answerer.judge(TEACH);
  const second = book.lastOfDay("l1", DATE);
  assert.deepEqual(result, { lineId: "l1", status: "done", run: "run-3", answerId: second.id });
  assert.equal(second.revises, first.id);
  assert.equal(store.lines.filter((r) => r.kind === "answer" && r.lineId === "l1" && r.day === DATE).length, 2);
  assert.deepEqual(calls.kinds, ["answer", "answer", "teach"]);
  assert.deepEqual([calls.requests[2].lineId, calls.requests[2].date, calls.requests[2].at], ["l1", DATE, TEACH.at]);
  assert.deepEqual(calls.requests[2].previous, { date: "2026-12-01", identities: [{ stock: "s1", identity: "总龙" }], stage: "还在走" });
  assert.deepEqual(calls.applied, [], "the theme is left as it is");
  assert.deepEqual(examples.kinds("judged").map((r) => [r.exampleId, r.answerId]), [["x-l1", second.id]]);
});

// The line's answer of `day`, as an evening kept it.
const answered = (book, lineId, day, identity) => book.add({ lineId, lineName: lineId, day, run: `r-${day}`, themeIds: ["t1"], evidenceSummary: {},
  resolved: { stocks: [{ symbol: "sz000011", name: "l1甲", identity }], stage: { pick: "还在走", events: [] } } });

test("with a newer answer on show, that one's day is judged again; the example keeps its own", async () => {
  const examples = examplesOf(L1_FIRST); // of 12-01
  const { answerer, calls, book, store } = setup({ count: 1, deps: { teachings: () => examples.book }, request: (evidence) => ({ status: "done", run: "run-1", output: withLessons(evidence) }) });
  answered(book, "l1", "2026-12-01", "总龙");
  const shown = answered(book, "l1", DATE, "龙头");
  const { answerId } = await answerer.judge({ ...TEACH, day: "2026-12-01" });
  const [evidence] = calls.requests;
  assert.deepEqual([evidence.date, calls.liveLines, calls.factsOf.map((x) => x.date)], [DATE, [DATE], [DATE]]);
  assert.deepEqual(evidence.examples, [{ id: "x1", stock: "s1", name: "l1甲", date: "2026-12-01", identity: "跟风", why: "没带出别人" }]);
  assert.deepEqual([evidence.lessons, evidence.previous.date], [["x1"], "2026-12-01"]);
  const kept = book.latest("l1");
  assert.deepEqual([kept.id, kept.day, kept.revises], [answerId, DATE, shown.id]);
  assert.equal(store.lines.filter((r) => r.day === "2026-12-01").length, 1, "the old day's answer is left as it is");
  assert.deepEqual(examples.kinds("judged").map((r) => [r.answerId, r.after]), [[answerId, { identity: "还看不出", suffix: null }]]);
  assert.equal(lessonsOn(examples).get("x-l1").text, "只靠参股沾边的判跟风（x1）。");
  assert.equal(examples.book.byId("x-l1").day, "2026-12-01");
});

test("the day on show is the one that may be gone, and a failure is noted on the day it was tried", async () => {
  const examples = examplesOf(L1_FIRST);
  // The old day is still in the book, the one on show is not.
  const dayBook = { reasonsOf: (date) => (date === "2026-12-01" ? new Map() : null), fill: async () => {} };
  const gone = setup({ count: 1, deps: { teachings: () => examples.book, dayBook } });
  answered(gone.book, "l1", DATE, "龙头");
  assert.deepEqual(await gone.answerer.judge({ ...TEACH, day: "2026-12-01" }), { lineId: "l1", status: "skipped", reason: "那天的行情记录已经不在了。" });
  assert.equal(gone.calls.requests.length, 0);
  assert.ok(gone.calls.logs.some((line) => line.includes(DATE)));
  const failing = setup({ count: 1, deps: { teachings: () => examples.book }, request: () => ({ status: "failed", run: "rx", reason: "没答出来。" }) });
  answered(failing.book, "l1", DATE, "龙头");
  await failing.answerer.judge({ ...TEACH, day: "2026-12-01", at: "2026-12-02T17:30:00.000Z" });
  assert.equal(failing.calls.requests[0].date, DATE);
  assert.deepEqual(examples.kinds("failed").map((r) => r.day), ["2026-12-03"]);
});

test("the example's day is judged when the line's answers are older, or another line's", async () => {
  const examples = examplesOf({ ...L1_FIRST, day: DATE });
  const { answerer, calls, book } = setup({ count: 2, deps: { teachings: () => examples.book } });
  answered(book, "l1", "2026-12-01", "总龙");
  answered(book, "l2", "2026-12-03", "总龙");
  await answerer.judge(TEACH);
  assert.deepEqual([calls.requests[0].date, book.latest("l1").revises], [DATE, null]);
});

test("judge() passes on when the model is its own, and whether a plan round goes first", async () => {
  const examples = examplesOf();
  const { answerer, model } = setup({ count: 1, deps: { teachings: () => examples.book } });
  const request = model.request;
  const seen = [];
  model.request = (input, hooks) => { seen.push("asked"); hooks.started(); return request(input); };
  await answerer.judge(TEACH, { started: () => seen.push("started") });
  assert.deepEqual(seen, ["asked", "started"]);
  assert.equal(answerer.planFirst(), false, "a model that cannot say");
  model.planFirst = () => true;
  assert.equal(answerer.planFirst(), true);
});

test("a line judged again with no answer that day says it takes the place of none; one without news is asked all the same", async () => {
  const examples = examplesOf({ ...QUIET, day: DATE });
  const quiet = quietLine();
  const { answerer, calls, book } = setup({ count: 0, ...quiet, deps: { teachings: () => examples.book } });
  assert.equal((await answerer.judge({ ...TEACH, lineId: "quiet" })).status, "done");
  assert.equal(calls.requests.length, 1);
  assert.equal(book.lastOfDay("quiet", DATE).revises, null);
});

test("it marks every pending example of the line", async () => {
  const examples = examplesOf(L1_FIRST, { opId: "x-2", lineId: "l1", symbol: "sz000012", name: "l1乙" }, { opId: "x-l2", lineId: "l2", symbol: "sz000021", name: "l2甲" });
  const { answerer, calls } = setup({ deps: { teachings: () => examples.book } });
  await answerer.judge(TEACH);
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(examples.kinds("judged").map((r) => r.exampleId).sort(), ["x-2", "x-l1"]);
  assert.deepEqual(examples.book.pending("l1"), []);
  assert.equal(examples.book.pending("l2").length, 1);
});

test("lessons go on the examples they were asked for", async () => {
  const taught = [1, 2, 3, 4].map((i) => ({ opId: `x-${i}`, lineId: "l1", symbol: `sz00009${i}`, name: `某${i}` }));
  const examples = examplesOf(...taught);
  // Judged before there were lessons.
  for (const { opId } of taught) examples.book.judged({ exampleId: opId, run: "r0", answerId: "a0", after: null });
  const { answerer, calls } = setup({ count: 1, deps: { teachings: () => examples.book },
    request: (evidence, n) => ({ status: "done", run: `run-${n}`, output: withLessons(evidence, { x2: { same: "r1" } }) }) });
  await answerer.judge(TEACH);
  assert.deepEqual(calls.requests[0].lessons, ["x1", "x2", "x3"]);
  assert.deepEqual([...lessonsOn(examples)], [
    ["x-4", { text: "只靠参股沾边的判跟风（x1）。", same: null, against: [] }],
    ["x-3", { text: null, same: "rule-1", against: [] }],
    ["x-2", { text: "只靠参股沾边的判跟风（x3）。", same: null, against: [] }],
  ]);
  assert.equal(examples.kinds("judged").length, 7, "the fourth, judged and not asked for, is left alone");
  await answerer.judge(TEACH);
  assert.deepEqual(calls.requests[1].lessons, ["x4"]);
  assert.ok(lessonsOn(examples).has("x-1"));
  assert.equal(examples.kinds("judged").length, 8);
  await answerer.judge(TEACH);
  assert.equal(calls.requests[2].lessons, undefined);
  assert.equal(examples.kinds("judged").length, 8);
  // A drafted rule is shown to no round: the owner has not said yes.
  for (const evidence of calls.requests.slice(1)) assert.ok(!JSON.stringify(evidence).includes("只靠参股沾边的判跟风"));
  assert.deepEqual(calls.requests[2].rules.map((rule) => rule.text), ["主升期里高标断了是回踩。"]);
});

test("the evening round drafts the missing rules too", async () => {
  const examples = examplesOf(L1_FIRST);
  const { answerer } = setup({ count: 1, deps: { teachings: () => examples.book }, request: (evidence) => ({ status: "done", run: "run-1", output: withLessons(evidence) }) });
  await answerer.answer(ASK);
  assert.equal(lessonsOn(examples).get("x-l1").text, "只靠参股沾边的判跟风（x1）。");
});

test("an example that cannot be written loses neither the answer nor the other examples", async () => {
  const examples = examplesOf(L1_FIRST, { opId: "x-2", lineId: "l1", symbol: "sz000012", name: "l1乙" });
  // The newest one's closing record fails, after its judgment is kept.
  const append = examples.store.appendLine;
  examples.store.appendLine = (file, record) => { if (record.kind === "settled") throw new Error("ENOSPC"); return append(file, record); };
  const { answerer, book, calls } = setup({ count: 1, deps: { teachings: () => examples.book },
    request: (evidence) => ({ status: "done", run: "run-1", output: withLessons(evidence, { x1: {} }) }) });
  assert.equal((await answerer.judge(TEACH)).status, "done");
  assert.ok(book.has("l1", DATE));
  assert.deepEqual(examples.kinds("judged").map((r) => r.exampleId), ["x-2", "x-l1"]);
  assert.equal(calls.logs.filter((line) => line.includes("ENOSPC")).length, 1);
});

test("a failed re-judge is noted on the example alone", async () => {
  const dirty = ({ stripRoles }) => ({ ...themeFacts({ themeId: "t1", lineId: "l1", prefix: "00001", stripRoles }), ignition: { date: "2026-11-30", driver: "见 https://example.test/x" } });
  const live = [{ lineId: "l1", lineName: "l1", themeIds: ["t1"], lineUp: 20, words: [], stocks: new Map() }];
  for (const [label, options, run, reason] of [
    ["model", { count: 1, request: () => ({ status: "failed", run: "run-x", reason: "模型这一轮超时了。" }) }, "run-x", "模型这一轮超时了。"],
    ["throws", { count: 1, request: () => { throw new Error("boom"); } }, null, "这一轮出错了，没出答案。"],
    ["dirty", { count: 0, extra: [dirty], moreLive: live }, null, "证据里混进了段落号或链接"],
    ["facts", { count: 1, liveExtra: { l1: { get themeIds() { throw new Error("boom"); } } } }, null, "这一轮出错了，没出答案。"],
  ]) {
    // One judged before is not marked failed, its rule asked for or not.
    const examples = examplesOf(L1_FIRST, { opId: "x-old", lineId: "l1", symbol: "sz000012", name: "l1乙" });
    examples.book.judged({ exampleId: "x-old", run: "r0", answerId: "a0", after: null });
    const { answerer, store } = setup({ ...options, deps: { teachings: () => examples.book } });
    // Taught the morning after: the failure counts for the day it was tried.
    const result = await answerer.judge({ ...TEACH, at: "2026-12-02T17:30:00.000Z" });
    assert.deepEqual(result, { lineId: "l1", status: "failed", reason, ...(run ? { run } : {}) }, label);
    assert.deepEqual(store.lines, [], `${label}: nothing in the answer book`);
    assert.deepEqual(examples.kinds("failed").map((r) => [r.exampleId, r.day, r.run, r.reason]), [["x-l1", "2026-12-03", run, reason]], label);
  }
});

test("one turned down or told to wait notes nothing", async () => {
  const cap = "今天重判已经 4 次。";
  for (const [label, options, expected] of [
    ["ready no", { ready: { ok: false, reason: cap } }, { status: "skipped", reason: cap }],
    ["ready wait", { ready: { ok: false, reason: PLAN_FIRST, wait: true } }, { status: "waiting", reason: PLAN_FIRST }],
    ["request no", { request: () => ({ status: "skipped", reason: cap }) }, { status: "skipped", reason: cap }],
    ["request wait", { request: () => ({ status: "waiting", reason: PLAN_FIRST }) }, { status: "waiting", reason: PLAN_FIRST }],
  ]) {
    const examples = examplesOf(L1_FIRST);
    const { answerer, store } = setup({ count: 1, ...options, deps: { teachings: () => examples.book } });
    assert.deepEqual(await answerer.judge(TEACH), { lineId: "l1", ...expected }, label);
    assert.deepEqual([store.lines.length, examples.store.lines.length], [0, 1], label);
  }
});

test("a day whose record is gone is not judged again, and not fetched", async () => {
  const gone = { status: "skipped", reason: "那天的行情记录已经不在了。" };
  const examples = examplesOf(L1_FIRST);
  const dayBook = fakeDayBook();
  const dropped = setup({ count: 1, deps: { teachings: () => examples.book, dayBook } });
  assert.deepEqual(await dropped.answerer.judge(TEACH), { lineId: "l1", ...gone });
  assert.equal(dayBook.fills, 0);
  const { answerer, calls } = setup({ count: 1, deps: { teachings: () => examples.book } });
  assert.deepEqual(await answerer.judge({ ...TEACH, lineId: "l7" }), { lineId: "l7", ...gone });
  assert.equal(dropped.calls.requests.length + calls.requests.length, 0);
  assert.equal(examples.store.lines.length, 1);
});

// `cold` lines: live on the days given only; l1..lN live every day.
function coldSetup({ examples, coldOn = { l8: "2026-12-01", l9: "2026-12-01" }, count = 1, ...options }) {
  const lineOn = (lineId, i) => ({ lineId, lineName: lineId, themeIds: [`t${i}`], lineUp: 20 - i, words: [], stocks: new Map() });
  const live = (date) => [...Array.from({ length: count }, (_, i) => lineOn(`l${i + 1}`, i + 1)),
    ...Object.entries(coldOn).filter(([, on]) => on === date).map(([lineId]) => lineOn(lineId, lineId.slice(1)))];
  return setup({ count: 9, ...options, deps: { teachings: () => examples.book, liveLines: live, allLiveLines: live, ...options.deps } });
}
const COLD = [{ opId: "x-l8", lineId: "l8", symbol: "sz000081", name: "l8甲" }, { opId: "x-l9", lineId: "l9", symbol: "sz000091", name: "l9甲" }];

test("cold lines with a pending example come after the round", async () => {
  const examples = examplesOf(...COLD);
  const { answerer, calls, book } = coldSetup({ examples });
  const results = await answerer.answer(ASK);
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"], ["l9", "done"], ["l8", "done"]]);
  assert.deepEqual(calls.requests.map((e, i) => [e.lineId, e.date, calls.kinds[i]]), [["l1", DATE, "answer"], ["l9", "2026-12-01", "cold"], ["l8", "2026-12-01", "cold"]]);
  assert.equal(results[1].answerId, book.lastOfDay("l9", "2026-12-01").id);
  assert.equal(book.lastOfDay("l9", "2026-12-01").revises, null);
  assert.deepEqual(calls.applied.map((input) => input.lineId), ["l1"]);
  assert.deepEqual(examples.book.pendingLines(), []);
  // With no line left to ask that night they are judged all the same; asked for one line only, none is.
  const later = examplesOf(COLD[0]);
  const next = coldSetup({ examples: later, book });
  assert.deepEqual((await next.answerer.answer({ ...ASK, only: ["l1"] })).map((r) => r.lineId), ["l1"]);
  assert.deepEqual((await next.answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "skipped"], ["l8", "done"]]);
});

test("a cold line is judged on the day of its answer on show, not on an older one its example was taught on", async () => {
  const examples = examplesOf({ ...COLD[0], day: "2026-11-30" });
  const { answerer, calls, book } = coldSetup({ examples });
  answered(book, "l8", "2026-11-30", "总龙");
  const shown = answered(book, "l8", "2026-12-01", "龙头");
  assert.deepEqual((await answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"], ["l8", "done"]]);
  assert.deepEqual([calls.requests[1].date, calls.requests[1].examples.length, book.latest("l8").revises], ["2026-12-01", 1, shown.id]);
  assert.deepEqual(examples.book.pendingLines(), []);
});

test("cold lines wait for another night when the round was stopped, or when they are", async () => {
  for (const status of ["skipped", "waiting"]) {
    const stopped = coldSetup({ examples: examplesOf(...COLD), request: () => ({ status, reason: "停。" }) });
    assert.deepEqual((await stopped.answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", status]]);
    assert.deepEqual(stopped.calls.kinds, ["answer"]);
    const examples = examplesOf(...COLD);
    const midway = coldSetup({ examples, request: (evidence, n, kind) => (kind === "cold" ? { status, reason: "停。" } : { status: "done", run: "r1", output: answerFor(evidence) }) });
    assert.deepEqual(await midway.answerer.answer(ASK), [{ lineId: "l1", status: "done", run: "r1" }, { lineId: "l9", status, reason: "停。", cold: true }]);
    assert.equal(examples.store.lines.length, 2);
  }
});

test("a cold line whose day is gone does not keep the next one from its turn", async () => {
  const examples = examplesOf(...COLD);
  const { answerer, calls } = coldSetup({ examples, coldOn: { l8: "2026-12-01" } });
  assert.deepEqual((await answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"], ["l9", "skipped"], ["l8", "done"]]);
  assert.equal(calls.requests.length, 2);
});

test("a cold line that fails on three nights is not tried again", async () => {
  const examples = examplesOf(COLD[0]);
  const nights = ["2026-11-30", DATE, "2026-12-03", "2026-12-04"];
  const asked = [];
  for (const date of nights) {
    const { answerer, calls } = coldSetup({ examples, request: (evidence, n, kind) => (kind === "cold" ? { status: "failed", run: "rx", reason: "没答出来。" } : { status: "done", run: "r1", output: answerFor(evidence) }) });
    await answerer.answer({ date, at: `${date}T20:30:00+08:00` });
    asked.push(calls.kinds.filter((kind) => kind === "cold").length);
  }
  assert.deepEqual(asked, [1, 1, 1, 0]);
  assert.equal(examples.book.stateOf("x-l8"), "gaveUp");
});

test("a cold line that failed tonight is not asked again that night, and its row says it is a cold one", async () => {
  const examples = examplesOf(...COLD);
  const { answerer, calls } = coldSetup({ examples, request: (evidence, n, kind) => (kind === "cold" && evidence.lineId === "l9" ? { status: "failed", run: "rx", reason: "没答出来。" } : n < 3 ? { status: "failed", run: "ry", reason: "没答出来。" } : { status: "done", run: `r${n}`, output: answerFor(evidence) }) });
  const rows = await answerer.answer(ASK);
  assert.deepEqual(rows.map((r) => [r.lineId, r.status, r.cold]), [["l1", "failed", undefined], ["l9", "failed", true], ["l8", "done", true]]);
  // The round made again for l1.
  assert.deepEqual((await answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"]]);
  assert.deepEqual(calls.requests.map((e) => e.lineId), ["l1", "l9", "l8", "l1"]);
  // The next night it has its turn again; so it has the same evening when only the owner's own re-judge failed.
  await answerer.answer({ date: "2026-12-03", at: "2026-12-03T20:30:00+08:00" });
  assert.equal(calls.requests.at(-1).lineId, "l9");
  const taught = examplesOf(COLD[0]);
  taught.book.failed({ exampleId: "x-l8", day: DATE, run: "rt", reason: "没答出来。" });
  const evening = coldSetup({ examples: taught });
  assert.deepEqual((await evening.answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"], ["l8", "done"]]);
});

test("the answer a re-judge takes the place of is the day's last when it is kept, not when it was asked", async () => {
  const examples = examplesOf(L1_FIRST);
  let kept = null;
  const { answerer, book } = setup({ count: 1, deps: { teachings: () => examples.book }, request: (evidence) => {
    kept = book.add({ lineId: "l1", lineName: "l1", day: DATE, run: "r0", themeIds: ["t1"], resolved: { stocks: [], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
    return { status: "done", run: "run-1", output: answerFor(evidence) };
  } });
  assert.equal((await answerer.judge(TEACH)).status, "done");
  assert.equal(book.lastOfDay("l1", DATE).revises, kept.id);
});

test("a line live tonight is not judged twice", async () => {
  // l1 is asked in the round; l8 is live past the cap and has its answer of the day already.
  const examples = examplesOf(L1_FIRST, COLD[0]);
  const { answerer, calls, book } = coldSetup({ examples, coldOn: { l8: DATE }, request: () => ({ status: "failed", run: "rx", reason: "没答出来。" }) });
  book.add({ lineId: "l8", lineName: "l8", day: DATE, run: "r0", themeIds: [], resolved: { stocks: [], stage: { pick: "还在走", events: [] } }, evidenceSummary: {} });
  await answerer.answer(ASK);
  assert.deepEqual(calls.requests.map((e) => e.lineId), ["l1"]);
  // When which lines are live cannot be told, none is taken for cold.
  const unknown = coldSetup({ examples: examplesOf(COLD[0]), deps: { allLiveLines: () => { throw new Error("坏了"); } } });
  assert.deepEqual((await unknown.answerer.answer(ASK)).map((r) => r.lineId), ["l1"]);
});

test("the evening round stops and says waiting when the plan is near", async () => {
  const { answerer, calls, book, store } = setup({ count: 4, request: (evidence, n) => (n <= 2 ? { status: "done", run: `run-${n}`, output: answerFor(evidence) } : { status: "waiting", reason: PLAN_FIRST }) });
  assert.deepEqual(await answerer.answer(ASK), [
    { lineId: "l1", status: "done", run: "run-1" }, { lineId: "l2", status: "done", run: "run-2" },
    { lineId: "l3", status: "waiting", reason: PLAN_FIRST }, { lineId: "l4", status: "waiting", reason: PLAN_FIRST },
  ]);
  assert.equal(calls.requests.length, 3);
  assert.deepEqual(store.lines.map((r) => r.kind), ["answer", "answer"]);
  // Asked again later: only those left.
  const later = setup({ count: 4, book });
  await later.answerer.answer(ASK);
  assert.deepEqual(later.calls.requests.map((e) => e.lineId), ["l3", "l4"]);
  // Too near before the first line: nothing gathered, and it says so.
  const near = setup({ ready: { ok: false, reason: PLAN_FIRST, wait: true } });
  assert.deepEqual(await near.answerer.answer(ASK), [{ lineId: null, status: "waiting", reason: PLAN_FIRST }]);
  assert.deepEqual(near.calls.factsOf, []);
});

test("an answer says when the model was asked, not when it answered", async () => {
  let clock = Date.parse("2026-12-02T20:30:00+08:00");
  const { answerer, book } = setup({ count: 1, now: () => new Date(clock), deps: { now: () => new Date(clock) },
    request: (evidence) => { clock += 120_000; return { status: "done", run: "r1", output: answerFor(evidence) }; } });
  await answerer.answer(ASK);
  const first = book.lastOfDay("l1", DATE);
  assert.deepEqual([first.asked, first.at], ["2026-12-02T12:30:00.000Z", "2026-12-02T12:32:00.000Z"]);
  await answerer.judge(TEACH);
  assert.equal(book.lastOfDay("l1", DATE).asked, "2026-12-02T12:32:00.000Z");
});

// ---- the closes the bars lack, read before a line is asked ----

// A member whose last day the bars lack: no close, no change, unless `closes` has it.
function unread(symbol, name, { closes, sealed = false }) {
  const quote = closes?.get(symbol) ?? null;
  const last = { ...(sealed ? up(DATE, 1) : day(DATE)), close: quote?.last ?? null, change: quote ? Math.round((quote.last / quote.previousClose - 1) * 1000) / 10 : null };
  return { symbol, name, short: "", days: [...DATES.slice(0, -1).map((d) => day(d, { close: 10 })), last] };
}
// The facts of a line: 甲 sealed and 乙 not, both without the day's close; 丙 with it; 丁, without it, is no column.
function gappyFacts({ themeId, lineId, prefix, closes }) {
  const read = { symbol: `sz${prefix}3`, name: `${lineId}丙`, short: "", days: DATES.map((d) => day(d, { close: 10 })) };
  const facts = themeFacts({ themeId, lineId, prefix, members: [unread(`sz${prefix}1`, `${lineId}甲`, { closes, sealed: true }), unread(`sz${prefix}2`, `${lineId}乙`, { closes }), read] });
  return { ...facts, members: [...facts.members, unread(`sz${prefix}4`, `${lineId}丁`, { closes })] };
}
const quoteOf = (last = 9.5) => ({ last, previousClose: 10, volumeShares: 1000, change: (last / 10 - 1) * 100, name: null });
// `count` lines of gappyFacts, and what was asked of the board and of closesFor.
// `answers`: closesFor's reply for the codes it is given; `second`: what the second factsOf does instead.
function closesSetup({ count = 1, answers = (codes) => ({ values: new Map(codes.map((code) => [code, quoteOf()])), asked: 1, missing: [], reason: null }), second = null, deps = {}, ...options } = {}) {
  const seen = { asked: [], facts: [], order: [] };
  const board = {
    async factsOf(input) {
      seen.facts.push(input);
      seen.order.push("facts");
      if (second && seen.facts.length === 2) return second(input);
      return Array.from({ length: count }, (_, i) => gappyFacts({ themeId: `t${i + 1}`, lineId: `l${i + 1}`, prefix: `0000${i + 1}`, closes: input.closes }));
    },
  };
  const closesFor = async (date, codes) => { seen.asked.push([date, codes]); seen.order.push("closes"); return answers(codes); };
  return { ...setup({ count, ...options, deps: { board, closesFor, ...deps } }), seen };
}
// The day's cells of the table the model was given.
const lastCells = (evidence) => evidence.table.rows.at(-1).cells;

test("the closes the picked lines lack are read once, before the first line is asked", async () => {
  const { answerer, calls, seen } = closesSetup({ count: 3 });
  const results = await answerer.answer({ ...ASK, only: ["l1", "l2"] });
  assert.deepEqual(results.map((r) => [r.lineId, r.status]), [["l1", "done"], ["l2", "done"]]);
  // The columns of every line first; not 丙, whose bars have the day, nor anyone of l3.
  assert.deepEqual(seen.asked, [[DATE, ["sz000011", "sz000012", "sz000021", "sz000022", "sz000014", "sz000024"]]]);
  assert.deepEqual(seen.order, ["facts", "closes", "facts"]);
  assert.equal(Object.hasOwn(seen.facts[0], "closes"), false);
  assert.deepEqual([...seen.facts[1].closes.keys()], seen.asked[0][1]);
  assert.deepEqual([seen.facts[1].date, seen.facts[1].stripRoles, typeof seen.facts[1].proposedDragonOf], [DATE, false, "function"]);
  for (const evidence of calls.requests) assert.equal(lastCells(evidence)[1].change, -5);
  assert.deepEqual(calls.logs.filter((line) => line.startsWith("收盘报价")), ["收盘报价（12-02）：问了 1 次，补上 6 只，还缺 0 只。"]);
});

test("a stock of two themes of a line is asked for once", async () => {
  const board = { factsOf: async ({ closes }) => ["t1", "t2"].map((themeId) => gappyFacts({ themeId, lineId: "l1", prefix: "00001", closes })) };
  const { answerer, seen } = closesSetup({ deps: { board } });
  await answerer.answer(ASK);
  assert.deepEqual(seen.asked, [[DATE, ["sz000011", "sz000012", "sz000014"]]]);
});

test("a cell with a close read has its change; one without says it was not read", async () => {
  const { answerer, calls } = closesSetup({ count: 2, answers: () => ({ values: new Map([["sz000012", quoteOf()]]), asked: 2, missing: [], reason: "腾讯报价没读到（PROVIDER_TIMEOUT）。" }) });
  await answerer.answer(ASK);
  const [first, second] = calls.requests.map((evidence) => lastCells(evidence)[1]);
  assert.deepEqual([first.change, Object.hasOwn(first, "unknown")], [-5, false]);
  assert.deepEqual([second.change, second.unknown], [null, true]);
  assert.ok(calls.logs.includes("收盘报价（12-02）：问了 2 次，补上 1 只，还缺 5 只。腾讯报价没读到（PROVIDER_TIMEOUT）。"));
});

test("closes that cannot be read, or facts that cannot be read again, leave the line asked with the facts it had", async () => {
  const none = (codes) => ({ values: new Map(), asked: 0, missing: codes, reason: "今天的 7 次报价已经用完。" });
  // A board whose bars did not come this time answers all the same, with nothing in the days before.
  const barsGone = ({ closes }) => {
    const facts = gappyFacts({ themeId: "t1", lineId: "l1", prefix: "00001", closes });
    return [{ ...facts, members: facts.members.map((m) => ({ ...m, days: m.days.map((d) => (d.date === DATE ? d : { ...d, close: null, change: null })) })) }];
  };
  for (const [label, options, reason, reads] of [
    ["throws", { answers: () => { throw new Error("报价坏了。"); } }, "报价坏了。", 1],
    ["empty", { answers: none }, "今天的 7 次报价已经用完。", 1],
    ["nothing at all", { answers: () => null }, "补上 0 只，还缺 3 只。", 1],
    ["second read throws", { second: () => { throw new Error("日线坏了"); } }, "日线坏了", 2],
    ["second read without the line", { second: () => [] }, "补了收盘价再取的事实里没有这条线，用原来的（l1）。", 2],
    ["second read without the bars", { second: barsGone }, "日线比头一次少", 2],
  ]) {
    const { answerer, calls, seen } = closesSetup(options);
    assert.deepEqual((await answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"]], label);
    assert.equal(seen.facts.length, reads, label);
    const cell = lastCells(calls.requests[0])[1];
    assert.deepEqual([cell.change, cell.unknown], [null, true], label);
    assert.ok(calls.logs.some((line) => line.includes(reason)), `${label}: ${calls.logs.join(" | ")}`);
  }
});

test("a line without a theme gets its closes too, from lineFactsOf alone", async () => {
  const given = [];
  const board = {
    factsOf: async (input) => { given.push(["factsOf", Object.hasOwn(input, "closes")]); return []; },
    lineFactsOf: (input) => { given.push(["lineFactsOf", input.closes ?? null, input.proposedDragon]); return { ...gappyFacts({ themeId: null, lineId: "l9", prefix: "90000", closes: input.closes }), owner: null, ignition: null }; },
  };
  const { answerer, calls, seen } = closesSetup({ count: 0, deps: { board }, moreLive: [{ lineId: "l9", lineName: "商业航天", themeIds: [], lineUp: 9 }] });
  assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), ["done"]);
  assert.deepEqual(seen.asked, [[DATE, ["sz900001", "sz900002", "sz900004"]]]);
  assert.deepEqual(given.map(([name]) => name), ["factsOf", "lineFactsOf", "lineFactsOf"], "the themes are not read again for it");
  assert.equal(given[1][1], null);
  assert.deepEqual([...given[2][1].keys()], seen.asked[0][1]);
  assert.equal(lastCells(calls.requests[0])[1].change, -5);
});

test("a line judged again has the closes of the day judged, not of today", async () => {
  const examples = examplesOf(L1_FIRST);
  const { answerer, calls, seen } = closesSetup({ count: 2, now: () => new Date("2026-12-04T10:00:00+08:00"), deps: { teachings: () => examples.book } });
  assert.equal((await answerer.judge({ ...TEACH, at: "2026-12-04T10:00:00+08:00" })).status, "done");
  assert.deepEqual(seen.asked, [[DATE, ["sz000011", "sz000012", "sz000014"]]], "l1 alone");
  assert.equal(lastCells(calls.requests[0])[1].change, -5);
  assert.deepEqual(calls.requests[0].examples.map((x) => x.name), ["l1甲"]);
  // One that throws does not fail the line.
  const broken = closesSetup({ answers: () => { throw new Error("报价坏了。"); } });
  assert.equal((await broken.answerer.judge(TEACH)).status, "done");
});

test("a line gone cold has its closes read for its own day", async () => {
  const COLD_DAY = "2026-12-01";
  const examples = examplesOf(COLD[0]);
  const asked = [];
  // The last day of the facts is the day asked for.
  const board = { factsOf: async ({ date, closes }) => [["t1", "l1", "00001"], ["t8", "l8", "00008"]].map(([themeId, lineId, prefix]) => {
    const facts = gappyFacts({ themeId, lineId, prefix, closes });
    if (date === DATE) return facts;
    return { ...facts, members: facts.members.map((m) => ({ ...m, days: m.days.slice(0, -1).map((d) => (d.date === date ? { ...d, close: closes?.get(m.symbol)?.last ?? null } : d)) })) };
  }) };
  const { answerer } = coldSetup({ examples, deps: { board, closesFor: async (date, codes) => { asked.push([date, codes]); return { values: new Map(), asked: 0, missing: codes, reason: null }; } } });
  assert.deepEqual((await answerer.answer(ASK)).map((r) => [r.lineId, r.status]), [["l1", "done"], ["l8", "done"]]);
  assert.deepEqual(asked.map(([date]) => date), [DATE, COLD_DAY]);
  assert.deepEqual(asked[1][1], ["sz000081", "sz000082", "sz000083", "sz000084"]);
});

test("no close is asked for when the model cannot run, no line is picked, or none is missing", async () => {
  const off = closesSetup({ ready: { ok: false, reason: "模型开关关着。" } });
  await off.answerer.answer(ASK);
  await off.answerer.judge(TEACH);
  const nobody = closesSetup();
  await nobody.answerer.answer({ ...ASK, only: [] });
  const unjudged = closesSetup({ deps: { judgment: () => { throw new Error("判法坏了"); } } });
  await unjudged.answerer.answer(ASK);
  await unjudged.answerer.judge(TEACH);
  const whole = closesSetup({ deps: { board: { factsOf: async () => [gappyFacts({ themeId: "t1", lineId: "l1", prefix: "00001", closes: new Map(["1", "2", "4"].map((n) => [`sz00001${n}`, quoteOf()])) })] } } });
  await whole.answerer.answer(ASK);
  assert.equal(whole.calls.requests.length, 1);
  for (const { seen, calls } of [off, nobody, unjudged, whole]) {
    assert.deepEqual(seen.asked, []);
    assert.ok(!calls.logs.some((line) => line.startsWith("收盘报价")));
  }
});

test("the example, the last answer and the place it gives the line outlive the second facts", async () => {
  const examples = examplesOf({ ...L1_FIRST, opId: "x-l2", lineId: "l2", symbol: "sz000021", name: "l2甲" });
  const { answerer, calls, book, seen } = closesSetup({ count: 2, deps: { teachings: () => examples.book } });
  answered(book, "l2", "2026-12-01", "总龙");
  await answerer.answer(ASK);
  assert.equal(seen.facts.length, 2);
  assert.deepEqual(calls.requests.map((evidence) => evidence.lineId), ["l2", "l1"], "the line with an example first");
  const [evidence] = calls.requests;
  assert.deepEqual([evidence.examples.map((x) => x.name), evidence.previous.date, lastCells(evidence)[1].change], [["l2甲"], "2026-12-01", -5]);
  assert.deepEqual(examples.kinds("judged").map((r) => r.exampleId), ["x-l2"]);
});

test("without closesFor the facts are read once, with no word of closes", async () => {
  const { answerer, calls, seen } = closesSetup({ deps: { closesFor: null } });
  await answerer.answer(ASK);
  assert.equal(seen.facts.length, 1);
  assert.equal(Object.hasOwn(seen.facts[0], "closes"), false);
  assert.equal(lastCells(calls.requests[0])[1].unknown, true);
  assert.ok(!calls.logs.some((line) => line.includes("收盘报价")));
});

test("a suspended stock, from the quote to the evidence: not read, no gain, never the first by gain", async () => {
  // 甲 rose most up to the day before and does not trade on the day; 乙 and 丙 do.
  const bars = (...closes) => DATES.slice(0, -1).map((date, i) => ({ date, close: closes[i], volumeShares: 1000 }));
  const stocks = [["sz000011", "甲", bars(10, 10, 11, 15), 0], ["sz000012", "乙", bars(10, 10, 11, 12), 1000], ["sz000013", "丙", bars(10, 10, 10.5, 11), 1000]];
  const record = (up) => ({ up, broken: [], down: [], totals: { up: 60, broken: 10, down: 5 }, truncated: false, reasons: true });
  const first = Object.fromEntries(["sz300001", "sz300002", "sz300003"].map((symbol) => [symbol, { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: symbol, r: "量子" }]));
  const records = new Map(DATES.map((date) => [date, record(date === "2026-11-30" ? first : {})]));
  const now = () => new Date(`${DATE}T20:30:00+08:00`);
  const files = new Map();
  const quoteStore = { readJson: (name, fallback) => files.get(name) ?? fallback, writeJson: (name, data) => { files.set(name, structuredClone(data)); } };
  const fetchQuotesImpl = async (symbols) => symbols.map((symbol) => {
    const [, name, own, volumeShares] = stocks.find(([code]) => code === symbol);
    const previousClose = own.at(-1).close;
    return { symbol, name, last: volumeShares ? previousClose + 0.5 : previousClose, previousClose, open: volumeShares ? previousClose : null, volumeShares, quotedAt: `${DATE}T15:00:03+08:00` };
  });
  const evidenceWith = async (ignition) => {
    files.clear();
    const theme = { id: "t1", name: "量子科技", index: null, reasonWords: ["量子"], ...(ignition ? { ignition } : {}),
      cores: stocks.map(([symbol, name]) => ({ symbol, name, role: "龙头" })), followers: [] };
    const unused = () => { throw new Error("not for a closed day"); };
    const board = createMarketBoardService({
      themes: { list: () => [theme] }, market: { quotes: unused }, holdings: { view: unused }, watchlist: { list: unused },
      coreSectors: { snapshot: async () => ({ date: DATE, cache: { state: "fresh" }, groups: [{ id: "t1", cores: stocks.map(([symbol, , own]) => ({ symbol, bars: own })), followers: [] }] }) },
      dayBook: { days: () => records, fill: () => {} }, lineOf: () => ({ id: "l1", name: "量子科技", tags: [] }), now,
    });
    const quoteDays = createQuoteDays({ getStore: () => quoteStore, fetchQuotesImpl, now });
    const { answerer, calls } = setup({ count: 1, deps: { board, closesFor: quoteDays.closesFor } });
    assert.deepEqual((await answerer.answer(ASK)).map((r) => r.status), ["done"]);
    assert.ok(calls.logs.includes("收盘报价（12-02）：问了 1 次，补上 2 只，还缺 1 只。"), calls.logs.join(" | "));
    return calls.requests[0];
  };
  const open = await evidenceWith(null);
  assert.deepEqual(open.stocks.map((stock) => stock.symbol), ["sz000011", "sz000012", "sz000013"]);
  assert.deepEqual(lastCells(open).map((c) => [c.k, c.unknown ?? false]), [["none", true], ["none", false], ["none", false]]);
  assert.deepEqual(open.stocks.map((stock) => stock.gains), [undefined, { d1: 25 }, { d1: 15 }]);
  // With an ignition day the first by gain on the day is told among those that were read.
  const lit = await evidenceWith({ date: "2026-11-30", driver: "新规发布" });
  assert.equal(lastCells(lit)[0].unknown, true);
  assert.deepEqual(lit.stocks.map((stock) => stock.gain), [null, 25, 15]);
  assert.deepEqual(lit.events.filter((e) => e.kind === "gainTop" && e.date === DATE).map((e) => e.stock), ["s2"]);
});

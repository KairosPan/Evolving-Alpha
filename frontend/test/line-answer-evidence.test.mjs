import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_AFTER_NEWS, MAX_EVENTS, MAX_LESSONS, MAX_NEWS_PER_DAY, MAX_REASONS, answerNewsOf, answerRulesOf, buildAnswerEvidence, judgmentForAnswer, newThingsToday, pickLines, readWhoLeads,
} from "../line-answer-evidence.mjs";

const DATES = ["2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02"];

const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 1, gain: null, ...over });
const up = (date, streak, over = {}) => day(date, { sealed: true, streak, first: 93000, last: 93000, broken: 0, change: 10, ...over });
const cell = (d) => (d.sealed ? { k: "up", streak: d.streak, first: d.first, last: d.last, broken: d.broken, type: null, turnover: null, seal: null }
  : d.down ? { k: "down", change: d.change } : { k: "none", change: d.change, volumeTimes: null });
const event = (date, symbol, name, kind, fact, para = "P0773") => ({ name, kind, id: `${date}|${symbol}|${kind}`, date, fact, para });

// A theme's closed-day facts in the shape factsOf gives; `members` carry a
// `role` too, so a test can check that its text never reaches the evidence.
function facts({
  dates = DATES, from = "2026-11-30", ignition = null, candidates = [], members, columns, events = new Map(),
  line = { id: "line-q", name: "量子科技", tags: ["量子通信"] }, owner = "owner", stages = new Map(), counts = null,
} = {}) {
  const ms = members ?? [
    { symbol: "sz002268", name: "电科网安", short: "总龙", role: "总龙：12-08 卡位确立的那只", days: dates.map((d, i) => (i >= 2 ? up(d, i - 1, { gain: 10 * i }) : day(d))) },
    { symbol: "sh603232", name: "格尔软件", short: "跟风", role: "跟风", days: dates.map((d) => day(d, { gain: 3 })) },
    { symbol: "sz000063", name: "中兴通讯", short: "中军", role: "中军：容量最大", days: dates.map((d) => day(d, { gain: 5 })) },
    { symbol: "sh600000", name: "观察甲", short: "", role: "同题材观察", days: dates.map((d) => day(d)) },
  ];
  const cols = columns ?? ms.slice(0, 3);
  const rows = dates.filter((d) => d >= from);
  return {
    themeId: "quantum", themeName: "量子科技", owner, line, ignition,
    catalysts: [], dates, from,
    members: ms,
    columns: cols.map(({ symbol, name }) => ({ symbol, name })),
    events,
    counts: counts ?? dates.map((d) => ({ date: d, read: true, lineUp: 1, firstBoards: 1, marketUp: 60, marketDown: 5, symbols: [] })),
    candidates, stages,
    table: {
      from,
      rows: rows.map((d) => ({ date: d, marketUp: 60, marketDown: 5, cells: cols.map((m) => cell(m.days.find((x) => x.date === d))) })),
      gains: cols.map((m) => ({ symbol: m.symbol, percent: m.days.at(-1).gain })),
      columns: cols.map(({ symbol, name, short }) => ({ symbol, name, short })),
    },
    lead: { symbol: ms[0].symbol, name: ms[0].name }, leadBy: "owner",
  };
}

const flash = (id, time, title) => ({ id, time, title, url: `https://example.test/${id}` });
const base = (over = {}) => ({
  date: "2026-12-02", at: "2026-12-02T20:30:00+08:00", lineId: "line-q", lineName: "量子科技",
  facts: [facts()], news: { candidates: new Map(), after: [] }, judgment: { groups: [], gaps: [] },
  rules: [{ id: "rule-a", text: "主升期里高标断了、赚钱效应还在，是回踩。" }], stageToday: "发酵", previous: null, ...over,
});

test("evidence never carries a role, a paragraph or a link", () => {
  const events = new Map([
    ["sz002268", [event("2026-11-30", "sz002268", "身位最高", "highest", "1 板，全题材最高", "P0402")]],
    ["sh603232", [event("2026-12-01", "sh603232", "助攻", "assist", "09:31 封板，在电科网安封回之前", "P0431")]],
  ]);
  const evidence = buildAnswerEvidence(base({
    facts: [facts({ events })],
    news: { candidates: new Map(), after: [flash("f1", "2026-12-01 09:00", "量子通信新规发布")] },
  }));
  const text = JSON.stringify(evidence);
  for (const member of facts().members) if (member.role) assert.ok(!text.includes(member.role), member.role);
  assert.ok(!text.includes("总龙"));
  assert.ok(!text.includes("中军"));
  assert.doesNotMatch(text, /P\d{4}/);
  assert.ok(!text.includes("http"));
  assert.ok(!/"(role|short|para|url)"/.test(text));
  assert.deepEqual(Object.keys(evidence), ["v", "date", "at", "lineId", "lineName", "stocks", "table", "events", "ignition", "news", "after",
    "stages", "judgment", "examples", "rules", "stageToday", "previous"]);
  assert.equal(evidence.v, 1);
  assert.deepEqual(evidence.news, [{ id: "n1", time: "2026-12-01 09:00", title: "量子通信新规发布" }]);
  assert.deepEqual(evidence.after, ["n1"]);
  assert.equal(evidence.hidden.news.get("n1").url, "https://example.test/f1");
});

test("events are numbered e1.. and map back to their lasting ids", () => {
  const events = new Map([
    ["sz002268", [event("2026-12-01", "sz002268", "断板", "broke", "2 连板后断板"), event("2026-11-30", "sz002268", "身位最高", "highest", "1 板，全题材最高")]],
    ["sh603232", [event("2026-11-30", "sh603232", "首板", "firstBoard", "09:41 封板", "")]],
    ["sh600000", [event("2026-12-02", "sh600000", "首板", "firstBoard", "10:02 封板", "")]],
  ]);
  const evidence = buildAnswerEvidence(base({ facts: [facts({ events })] }));
  assert.deepEqual(evidence.events.map((e) => [e.id, e.date, e.stock, e.kind]), [
    ["e1", "2026-11-30", "s1", "highest"], ["e2", "2026-11-30", "s2", "firstBoard"], ["e3", "2026-12-01", "s1", "broke"], ["e4", "2026-12-02", null, "firstBoard"],
  ]);
  assert.deepEqual(evidence.events[0], { id: "e1", stock: "s1", name: "身位最高", date: "2026-11-30", kind: "highest", fact: "1 板，全题材最高" });
  // A member off the front row is named, so the model knows whose event it is.
  assert.equal(evidence.events[3].of, "观察甲");
  assert.equal(evidence.hidden.events.get("e1"), "2026-11-30|sz002268|highest");
  assert.equal(evidence.hidden.events.get("e4"), "2026-12-02|sh600000|firstBoard");
  assert.equal(evidence.hidden.eventOf.get("e1").para, "P0773");
  assert.equal(evidence.hidden.eventOf.get("e1").symbol, "sz002268");
  assert.equal(evidence.hidden.stocks.get("s1"), "sz002268");
  assert.ok(!Object.keys(evidence).includes("hidden"));
  assert.ok(!JSON.stringify(evidence).includes("|sz002268|"));
});

test("no more than MAX_EVENTS events, the newest kept", () => {
  const list = [];
  for (let i = 0; i < 260; i += 1) list.push(event(DATES[i % 5], "sz002268", "首板", `k${i}`, `第 ${i} 件`));
  const evidence = buildAnswerEvidence(base({ facts: [facts({ events: new Map([["sz002268", list]]) })] }));
  assert.equal(MAX_EVENTS, 200);
  assert.equal(evidence.events.length, 200);
  assert.equal(evidence.events.at(-1).date, "2026-12-02");
  assert.ok(evidence.events.every((e, i) => i === 0 || evidence.events[i - 1].date <= e.date));
});

test("a member the owner calls 中军 or 容量参照 gets no identity to answer", () => {
  const members = [
    ...facts().members,
    { symbol: "sz300001", name: "容量乙", short: "容量参照", role: "容量参照", days: DATES.map((d) => day(d, { gain: 1 })) },
  ];
  const events = new Map([["sz000063", [event("2026-12-01", "sz000063", "涨幅第一", "gainTop", "起爆以来 +20%，名单里最大")]],
    ["sz300001", [event("2026-12-02", "sz300001", "首板", "firstBoard", "一字", "")]]]);
  const evidence = buildAnswerEvidence(base({ facts: [facts({ members, columns: members.filter((m) => m.short !== ""), events })] }));
  assert.deepEqual(evidence.stocks.map((s) => [s.id, s.symbol]), [["s1", "sz002268"], ["s2", "sh603232"]]);
  assert.deepEqual(evidence.events.map((e) => [e.stock, e.of]), [[null, "中兴通讯"], [null, "容量乙"]]);
  // The table still has their columns, marked as no stock to answer.
  assert.deepEqual(evidence.table.columns, [{ stock: "s1", name: "电科网安" }, { stock: "s2", name: "格尔软件" }, { stock: null, name: "中兴通讯" }, { stock: null, name: "容量乙" }]);
  // With the roles stripped nobody is left out.
  const stripped = members.map((m) => ({ ...m, short: "" }));
  const all = buildAnswerEvidence(base({ facts: [facts({ members: stripped, columns: stripped.slice(0, 3) })] }));
  assert.deepEqual(all.stocks.map((s) => s.symbol), ["sz002268", "sh603232", "sz000063"]);
});

test("the stocks are the table's front row with their gains; the table is the board's", () => {
  const f = facts();
  const evidence = buildAnswerEvidence(base({ facts: [f] }));
  assert.deepEqual(evidence.stocks, [{ id: "s1", symbol: "sz002268", name: "电科网安", gain: 40 }, { id: "s2", symbol: "sh603232", name: "格尔软件", gain: 3 }]);
  assert.equal(evidence.table.from, f.table.from);
  assert.deepEqual(evidence.table.rows, f.table.rows);
  assert.deepEqual(evidence.table.gains, f.table.gains);
});

test("a stock carries what Tonghuashun wrote of its limit-ups, the newest MAX_REASONS; one with nothing written has no reasons", () => {
  const said = Array.from({ length: MAX_REASONS + 2 }, (_, i) => ({ date: `2026-11-${10 + i}`, text: `间接持股量子公司${i}+房地产开发` }));
  const evidence = buildAnswerEvidence(base({ facts: [{ ...facts(), reasons: new Map([["sz002268", said]]) }] }));
  assert.deepEqual(evidence.stocks[0].reasons, said.slice(-MAX_REASONS));
  assert.ok(!Object.hasOwn(evidence.stocks[1], "reasons"));
});

test("a kept ignition gives no candidates", () => {
  const evidence = buildAnswerEvidence(base({ facts: [facts({ ignition: { date: "2026-11-30", driver: "量子通信新规" } })] }));
  assert.deepEqual(evidence.ignition, { kept: { date: "2026-11-30", driver: "量子通信新规" } });
  assert.ok(!("candidates" in evidence.ignition));
  assert.equal(evidence.hidden.candidates.size, 0);
});

test("candidate days are numbered d1.. with their headlines; headlines are numbered after merging, by time", () => {
  const candidates = [
    { date: "2026-11-30", lineUp: 4, firstBoards: 4, marketUp: 70, broad: false, why: "first" },
    { date: "2026-12-02", lineUp: 9, firstBoards: 5, marketUp: 80, broad: false, why: "jump" },
  ];
  const shared = flash("f2", "2026-11-29 21:00", "量子科技政策出台");
  const news = {
    candidates: new Map([
      ["2026-11-30", [flash("f3", "2026-11-30 08:00", "量子通信试点"), shared]],
      ["2026-12-02", [shared, flash("f9", "2026-12-02 07:00", "量子计算突破")]],
    ]),
    after: [flash("f9", "2026-12-02 07:00", "量子计算突破"), flash("f5", "2026-12-01 12:00", "电科网安公告")],
  };
  const evidence = buildAnswerEvidence(base({ facts: [facts({ from: "2026-11-27", candidates })], news }));
  assert.deepEqual(evidence.news.map((n) => [n.id, n.time]), [["n1", "2026-11-29 21:00"], ["n2", "2026-11-30 08:00"], ["n3", "2026-12-01 12:00"], ["n4", "2026-12-02 07:00"]]);
  assert.deepEqual(evidence.ignition, { candidates: [
    { id: "d1", date: "2026-11-30", lineUp: 4, firstBoards: 4, marketUp: 70, broad: false, news: ["n1", "n2"] },
    { id: "d2", date: "2026-12-02", lineUp: 9, firstBoards: 5, marketUp: 80, broad: false, news: ["n1", "n4"] },
  ] });
  assert.deepEqual(evidence.after, ["n3", "n4"]);
  assert.equal(evidence.hidden.candidates.get("d2"), "2026-12-02");
  assert.equal(evidence.hidden.news.get("n3").id, "f5");
});

test("each candidate day gets at most 40 headlines of that day and the three before", () => {
  const calls = [];
  const find = (ask) => {
    calls.push(ask);
    return Array.from({ length: ask.max }, (_, i) => flash(`${ask.dates.at(-1)}-${i}`, `${ask.dates.at(-1)} 09:${String(i).padStart(2, "0")}`, `量子 ${i}`));
  };
  const candidates = [{ date: "2026-11-30", lineUp: 4, firstBoards: 4, marketUp: 70, broad: false, why: "first" }];
  const counts = DATES.map((d) => ({ date: d, read: true, lineUp: 1, firstBoards: 1, marketUp: 60, marketDown: 5, symbols: d === "2026-11-30" ? ["sz002268", "sz300999"] : ["sh603232"] }));
  const f = facts({ from: "2026-11-27", candidates, counts });
  const news = answerNewsOf({ facts: [f], date: "2026-12-02", find, words: ["量子"], nameOf: (symbol, date) => (symbol === "sz300999" && date === "2026-11-30" ? "国盾量子" : null) });
  assert.equal(MAX_NEWS_PER_DAY, 40);
  assert.equal(MAX_AFTER_NEWS, 40);
  assert.deepEqual(calls[0].dates, ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.equal(calls[0].max, 40);
  assert.equal(calls[0].newest, true);
  assert.deepEqual(calls[0].words, ["量子科技", "量子通信", "量子", "电科网安", "国盾量子"]);
  assert.equal(news.candidates.get("2026-11-30").length, 40);
  // After the earliest candidate day, up to the day answered.
  assert.deepEqual(calls[1].dates, ["2026-12-01", "2026-12-02"]);
  assert.equal(calls[1].max, 40);
  assert.equal(calls[1].newest, true);
  assert.ok(calls[1].words.includes("格尔软件"));
  assert.equal(news.after.length, 40);
  // The builder holds to the caps whatever it is given.
  const many = Array.from({ length: 55 }, (_, i) => flash(`x${i}`, `2026-11-30 10:${String(i).padStart(2, "0")}`, `量子 ${i}`));
  const evidence = buildAnswerEvidence(base({ facts: [f], news: { candidates: new Map([["2026-11-30", many]]), after: many } }));
  assert.equal(evidence.ignition.candidates[0].news.length, 40);
  assert.equal(evidence.hidden.news.get(evidence.ignition.candidates[0].news[0]).id, "x15");
  assert.equal(evidence.after.length, 40);
});

test("with a kept ignition only the news after it is asked for; a failing archive gives none", () => {
  const calls = [];
  const f = facts({ ignition: { date: "2026-11-30", driver: "新规" } });
  const news = answerNewsOf({ facts: [f], date: "2026-12-02", find: (ask) => { calls.push(ask); return []; } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dates, ["2026-12-01", "2026-12-02"]);
  assert.equal(news.candidates.size, 0);
  const broken = answerNewsOf({ facts: [f], date: "2026-12-02", find: () => { throw new Error("disk"); } });
  assert.deepEqual(broken.after, []);
});

test("two themes of one line give one answer: members merged, the first theme's table and ignition", () => {
  const first = facts({ ignition: { date: "2026-11-30", driver: "新规" } });
  const extra = { symbol: "sz300002", name: "国盾量子", short: "", role: "", days: DATES.map((d) => day(d)) };
  const second = facts({
    members: [{ ...first.members[1] }, extra], columns: [extra], ignition: { date: "2026-11-27", driver: "别的" },
    events: new Map([["sz300002", [event("2026-12-02", "sz300002", "首板", "firstBoard", "09:50 封板", "")]],
      ["sh603232", [event("2026-12-02", "sh603232", "首板", "firstBoard", "第二个题材里的同一只", "")]]]),
  });
  const evidence = buildAnswerEvidence(base({ facts: [first, second] }));
  assert.deepEqual(evidence.ignition, { kept: { date: "2026-11-30", driver: "新规" } });
  assert.deepEqual(evidence.stocks.map((s) => s.symbol), ["sz002268", "sh603232"]);
  assert.deepEqual(evidence.events.map((e) => [e.stock, e.of ?? null, e.fact]), [[null, "国盾量子", "09:50 封板"]]);
});

test("stages, the judgment and the previous answer go in plain", () => {
  const stages = new Map([["2026-11-27", "启动"], ["2026-11-30", "发酵"], ["2026-12-02", "回踩"]]);
  const judgment = { groups: [{ title: "每种身份怎么认", items: [{ id: "who-dragon", tag: "总龙", text: "总龙是……", sources: ["P0402"], addedBy: "你" }] }],
    gaps: [{ id: "broken-board", title: "断板怎么读", with: "memory", rows: [{ label: "x", text: "（P0403）" }] }] };
  const previous = { day: "2026-12-01", answer: { stocks: [{ symbol: "sz002268", identity: "总龙" }, { symbol: "sz999999", identity: "跟风" }], stage: "还在走" } };
  const evidence = buildAnswerEvidence(base({ facts: [facts({ stages })], judgment, previous }));
  assert.deepEqual(evidence.stages, [{ date: "2026-11-30", stage: "发酵" }, { date: "2026-12-02", stage: "回踩" }]);
  assert.deepEqual(evidence.judgment, { groups: [{ title: "每种身份怎么认", items: [{ id: "who-dragon", tag: "总龙", text: "总龙是……" }] }], gaps: [{ id: "broken-board", title: "断板怎么读" }] });
  assert.deepEqual(evidence.previous, { date: "2026-12-01", identities: [{ stock: "s1", identity: "总龙" }], stage: "还在走" });
  assert.equal(evidence.stageToday, "发酵");
  assert.deepEqual(evidence.rules, [{ id: "r1", text: "主升期里高标断了、赚钱效应还在，是回踩。" }]);
  assert.equal(buildAnswerEvidence(base()).previous, null);
});

const example = (n, over = {}) => ({ id: `example-${n}`, symbol: "sh603232", name: "格尔软件", day: "2026-12-01", identity: "跟风", why: `因为 ${n}`, ...over });

test("the rules and the owner's examples go in under short ids; what they stand for stays outside", () => {
  const evidence = buildAnswerEvidence(base({
    rules: [{ id: "rule-a", text: "第一条" }, { id: "rule-b", text: " " }, { id: "rule-c", text: "第三条" }],
    examples: [example(1), example(2, { symbol: "sz999999", name: "不在这条线上" })],
  }));
  assert.deepEqual(evidence.rules, [{ id: "r1", text: "第一条" }, { id: "r2", text: "第三条" }]);
  assert.deepEqual([...evidence.hidden.rules], [["r1", "rule-a"], ["r2", "rule-c"]]);
  assert.deepEqual(evidence.examples, [
    { id: "x1", stock: "s2", name: "格尔软件", date: "2026-12-01", identity: "跟风", why: "因为 1" },
    { id: "x2", stock: null, name: "不在这条线上", date: "2026-12-01", identity: "跟风", why: "因为 2" },
  ]);
  assert.deepEqual([...evidence.hidden.examples], [["x1", "example-1"], ["x2", "example-2"]]);
  assert.doesNotMatch(JSON.stringify(evidence), /example-\d|rule-[abc]|hidden/);
});

test("no examples is an empty list, and of more than twelve the newest stay", () => {
  assert.deepEqual(buildAnswerEvidence(base()).examples, []);
  // Newest first, as the examples are kept.
  const evidence = buildAnswerEvidence(base({ examples: Array.from({ length: 14 }, (_, i) => example(14 - i)) }));
  assert.deepEqual([...evidence.hidden.examples.values()], Array.from({ length: 12 }, (_, i) => `example-${14 - i}`));
  assert.equal(evidence.examples.length, 12);
});

test("the examples a rule is asked of are named by their short ids, three at most, only ones shown", () => {
  const examples = Array.from({ length: 14 }, (_, i) => example(14 - i));
  const plain = JSON.stringify(buildAnswerEvidence(base({ examples })));
  const asked = (...ns) => buildAnswerEvidence(base({ examples, lessonsFor: ns.map((n) => `example-${n}`) }));
  assert.deepEqual(asked(13).lessons, ["x2"]);
  assert.equal(MAX_LESSONS, 3);
  assert.deepEqual(asked(10, 11, 12, 13, 14).lessons, ["x1", "x2", "x3"]);
  // example-1 is past the twelve shown; example-99 is not of this line.
  assert.deepEqual(asked(1, 99, 3).lessons, ["x12"]);
  // Nothing to ask: the evidence is the same, byte for byte.
  for (const evidence of [asked(), asked(1, 99)]) assert.equal(JSON.stringify(evidence), plain);
  assert.doesNotMatch(JSON.stringify(asked(13)), /example-\d/);
});

test("the who-leads judgment file reads, and stripped it has no paragraph", () => {
  const file = readWhoLeads();
  assert.ok(file.groups.length > 0 && file.gaps.length > 0);
  const stripped = judgmentForAnswer(file);
  const text = JSON.stringify(stripped);
  assert.doesNotMatch(text, /P\d{4}/);
  assert.ok(!text.includes("sources") && !text.includes("addedBy"));
  assert.ok(stripped.groups.some((group) => group.items.some((item) => item.tag === "总龙")));
});

test("new things today: a board, a break or a limit-down in the front row, or a new highest or first by gain", () => {
  const quiet = facts({ members: facts().members.map((m) => ({ ...m, days: DATES.map((d) => day(d)) })) });
  assert.equal(newThingsToday(quiet, "2026-12-02"), false);
  assert.equal(newThingsToday(facts(), "2026-12-02"), true); // 电科网安 sealed
  const broke = facts({ members: facts().members.map((m, i) => ({ ...m, days: DATES.map((d) => (i === 0 && d === "2026-12-01" ? up(d, 1) : day(d))) })) });
  assert.equal(newThingsToday(broke, "2026-12-02"), true);
  const down = facts({ members: facts().members.map((m, i) => ({ ...m, days: DATES.map((d) => (i === 1 && d === "2026-12-02" ? day(d, { downIntraday: true }) : day(d))) })) });
  assert.equal(newThingsToday(down, "2026-12-02"), true);
  // A member off the front row sealing is no new thing; it becoming highest is.
  const offRow = facts({ members: facts().members.map((m, i) => ({ ...m, days: DATES.map((d) => (i === 3 ? up(d, 1) : day(d))) })) });
  assert.equal(newThingsToday(offRow, "2026-12-02"), false);
  const highest = { ...offRow, events: new Map([["sh600000", [event("2026-12-02", "sh600000", "身位最高", "highest", "x")]]]) };
  assert.equal(newThingsToday(highest, "2026-12-02"), true);
});

test("a line with no new things and an answer yesterday is not picked", () => {
  const quiet = facts({ members: facts().members.map((m) => ({ ...m, days: DATES.map((d) => day(d)) })) });
  assert.deepEqual(pickLines([{ lineId: "a", facts: quiet, previous: { day: "2026-12-01" }, lineUp: 9 }], "2026-12-02"), []);
});

test("a line never answered is picked", () => {
  const quiet = facts({ members: facts().members.map((m) => ({ ...m, days: DATES.map((d) => day(d)) })) });
  assert.deepEqual(pickLines([{ lineId: "a", facts: quiet, previous: null, lineUp: 0 }, { lineId: "b", facts: facts(), previous: { day: "x" }, lineUp: 3 }], "2026-12-02"), ["b", "a"]);
});

test("no more than eight lines", () => {
  const entries = Array.from({ length: 11 }, (_, i) => ({ lineId: `l${i}`, facts: [facts()], previous: null, lineUp: i }));
  assert.deepEqual(pickLines(entries, "2026-12-02"), ["l10", "l9", "l8", "l7", "l6", "l5", "l4", "l3"]);
  assert.equal(pickLines(entries, "2026-12-02", 2).length, 2);
});

test("a line that must be asked is picked without news, before the others, within the eight", () => {
  const quiet = facts({ members: facts().members.map((m) => ({ ...m, days: DATES.map((d) => day(d)) })) });
  const entries = Array.from({ length: 11 }, (_, i) => ({ lineId: `l${i}`, facts: [facts()], previous: null, lineUp: 20 + i }));
  const must = { lineId: "taught", facts: quiet, previous: { day: "2026-12-01" }, lineUp: 0, must: true };
  assert.deepEqual(pickLines([...entries, must], "2026-12-02"), ["taught", "l10", "l9", "l8", "l7", "l6", "l5", "l4"]);
});

test("a quantum-sized line stays well under the runner's input cap", () => {
  const dates = Array.from({ length: 40 }, (_, i) => new Date(Date.parse("2026-10-20T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10));
  const members = Array.from({ length: 9 }, (_, k) => ({
    symbol: `sz30000${k}`, name: `股票名字${k}`, short: k === 0 ? "总龙" : "跟风", role: "",
    days: dates.map((d, i) => (i % 3 ? up(d, (i % 3), { gain: 12.3456 * i, broken: 2, first: 93512, last: 134501 }) : day(d, { change: -3.21 }))),
  }));
  const names = ["身位最高", "涨幅第一", "首板", "弱转强", "断板", "卡位", "被卡位"];
  const events = new Map(members.map((m) => [m.symbol, dates.flatMap((d, i) => names.slice(0, 3).map((n, j) =>
    event(d, m.symbol, n, `${n}${i}${j}`, `${(i % 5) + 1} 板 09:35 封板，炸 2 次，13:45 封住；同一天还有别的事情发生，这里写得长一点`)))]));
  const title = "量子科技概念股午后拉升，多只个股涨停，机构认为相关政策催化有望持续发酵，后续关注板块轮动机会和龙头股的表现";
  const candidates = dates.slice(0, 3).map((d) => ({ date: d, lineUp: 5, firstBoards: 3, marketUp: 70, broad: false, why: "first" }));
  const news = {
    candidates: new Map(candidates.map((c, k) => [c.date, Array.from({ length: 40 }, (_, i) => flash(`c${k}-${i}`, `${c.date} 10:${String(i).padStart(2, "0")}`, `${title}${k}${i}`))])),
    after: Array.from({ length: 40 }, (_, i) => flash(`a${i}`, `${dates.at(-1)} 11:${String(i).padStart(2, "0")}`, `${title}后${i}`)),
  };
  const f = facts({ dates, from: dates[0], members, columns: members.slice(0, 8), events, candidates, stages: new Map(dates.map((d) => [d, "发酵"])) });
  const evidence = buildAnswerEvidence(base({ date: dates.at(-1), facts: [f], news, judgment: readWhoLeads() }));
  const bytes = Buffer.byteLength(JSON.stringify(evidence));
  assert.equal(evidence.events.length, 200);
  assert.equal(evidence.news.length, 160);
  assert.ok(bytes < 200 * 1024, `${bytes} bytes`);
});

test("trimming keeps the ignition day's lead events and drops plain first boards first", () => {
  const list = [
    event("2026-11-26", "sz002268", "最先上板", "firstUp", "09:25 一字，题材里最先"),
    event("2026-11-26", "sz002268", "卡位", "cutIn", "2 板封住；格尔软件同一天断板"),
  ];
  for (let i = 0; i < 150; i += 1) list.push({ ...event(DATES[i % 5], "sz002268", "首板", "firstBoard", `第 ${i} 只首板`), id: `p${i}` });
  for (let i = 0; i < 120; i += 1) list.push(event(DATES[1 + (i % 4)], "sz002268", "身位最高", `h${i}`, `第 ${i} 件`));
  const evidence = buildAnswerEvidence(base({ facts: [facts({ events: new Map([["sz002268", list]]) })] }));
  assert.equal(evidence.events.length, 200);
  assert.ok(evidence.events.some((e) => e.kind === "firstUp" && e.date === "2026-11-26"));
  assert.ok(evidence.events.some((e) => e.kind === "cutIn" && e.date === "2026-11-26"));
  const plain = evidence.events.filter((e) => e.kind === "firstBoard");
  assert.equal(plain.length, 78);
  // The plain ones kept are the newest; the order is still by date.
  assert.ok(!plain.some((e) => e.date === "2026-11-26"));
  assert.ok(evidence.events.every((e, i) => i === 0 || evidence.events[i - 1].date <= e.date));
  assert.deepEqual(evidence.events.slice(0, 2).map((e) => e.id), ["e1", "e2"]);
  assert.equal(evidence.hidden.events.get("e1"), "2026-11-26|sz002268|firstUp");
});

test("a gap after a sealed day is no new thing", () => {
  const members = facts().members.map((m, i) => ({ ...m, days: DATES.map((d) => (i === 0 && d === "2026-12-01" ? up(d, 1) : i === 0 && d === "2026-12-02" ? day(d, { known: false }) : day(d))) }));
  assert.equal(newThingsToday(facts({ members }), "2026-12-02"), false);
});

test("the answer reads the who-leads rules, and those the owner typed without naming a judgment, with their ids", () => {
  assert.deepEqual(answerRulesOf([
    { id: "a", recordedAt: "x", text: "龙头要带出跟风", by: "claude", judgment: "who-leads" }, { id: "b", text: "退潮不接力", by: "owner" },
    { id: "c", text: "别的判法", by: "owner", judgment: "turning-point" }, { id: "d", by: "owner", judgment: "who-leads" }, null,
    { id: "e", text: "会话记的", by: "claude" }, { id: "f", text: "不知道谁记的" }, { id: "g", text: "首开是跟风", by: "owner", judgment: "who-leads" }, { id: "h", by: "owner" },
  ]), [{ id: "a", text: "龙头要带出跟风" }, { id: "b", text: "退潮不接力" }, { id: "g", text: "首开是跟风" }]);
  assert.deepEqual(answerRulesOf(undefined), []);
});

// ---- caps, gains by candidate day, rivals, what was not read, no 中军 ----

const CANDIDATES = [
  { date: "2026-11-30", lineUp: 4, firstBoards: 4, marketUp: 70, broad: false, why: "first" },
  { date: "2026-12-02", lineUp: 9, firstBoards: 5, marketUp: 80, broad: false, why: "jump" },
];

test("a stock carries its cap, and its gain from each candidate day; one without them has no such keys", () => {
  const more = {
    caps: new Map([["sz002268", { date: "2026-12-01", yi: 45.3 }]]),
    gainsSince: new Map([["sz002268", new Map([["2026-11-30", 12.345], ["2026-12-02", -3]])], ["sh603232", new Map([["2026-12-02", 0]])]]),
  };
  const evidence = buildAnswerEvidence(base({ facts: [{ ...facts({ candidates: CANDIDATES }), ...more }] }));
  assert.deepEqual(evidence.stocks, [
    { id: "s1", symbol: "sz002268", name: "电科网安", gain: 40, cap: { date: "2026-12-01", yi: 45.3 }, gains: { d1: 12.3, d2: -3 } },
    { id: "s2", symbol: "sh603232", name: "格尔软件", gain: 3, gains: { d2: 0 } },
  ]);
  // With the ignition day kept there are no candidate days to count from.
  const kept = buildAnswerEvidence(base({ facts: [{ ...facts({ ignition: { date: "2026-11-30", driver: "量子通信新规" } }), ...more }] }));
  assert.ok(kept.stocks.every((stock) => !Object.hasOwn(stock, "gains")));
  assert.equal(kept.stocks[0].gain, 40);
});

test("a cell that was not read says so, and a 一字 cell its rivals; the facts' own table is left as it was", () => {
  const f = facts();
  const one = { k: "up", streak: 1, first: 92500, last: 92500, broken: 0, type: "一字", turnover: null, seal: null };
  const cells = [
    [one, { k: "none", change: null, volumeTimes: null }, { k: "touch", change: null }],
    [{ ...one, type: "换手" }, { k: "none", change: 0, volumeTimes: null }, { k: "down", change: null }],
    [{ ...one, streak: 3 }, { k: "gap" }, { k: "down", change: -10 }],
  ];
  f.table.rows = f.table.rows.map((row, i) => ({ ...row, cells: cells[i] }));
  f.peers = new Map([["sz002268", new Map([["2026-11-30", { same: 0, turnover: 0 }]])]]);
  const before = structuredClone(f.table);
  const evidence = buildAnswerEvidence(base({ facts: [f] }));
  assert.deepEqual(evidence.table.rows.map((row) => row.cells), [
    [{ ...one, peers: { same: 0, turnover: 0 } }, { k: "none", change: null, volumeTimes: null, unknown: true }, { k: "touch", change: null, unknown: true }],
    [cells[1][0], cells[1][1], { k: "down", change: null, unknown: true }],
    [cells[2][0], cells[2][1], cells[2][2]],
  ]);
  assert.deepEqual(f.table, before);
});

test("noAnchor is said only when every theme of the line is known to have no 中军", () => {
  const built = (...anchors) => buildAnswerEvidence(base({ facts: anchors.map((anchor) => ({ ...facts(), ...(anchor === undefined ? {} : { anchor }) })) }));
  assert.equal(built(false).noAnchor, true);
  assert.equal(built(false, false).noAnchor, true);
  for (const anchors of [[true], [false, true], [undefined], [false, undefined]]) assert.ok(!Object.hasOwn(built(...anchors), "noAnchor"), String(anchors));
});

test("facts kept before these were known give the evidence they gave", () => {
  const f = facts({ candidates: CANDIDATES });
  const news = { candidates: new Map([["2026-11-30", [flash("f1", "2026-11-29 20:00", "量子通信新规发布")]]]), after: [flash("f2", "2026-12-01 09:00", "量子通信试点扩围")] };
  const evidence = buildAnswerEvidence(base({ facts: [f], news }));
  assert.deepEqual(Object.keys(evidence), ["v", "date", "at", "lineId", "lineName", "stocks", "table", "events", "ignition", "news", "after",
    "stages", "judgment", "examples", "rules", "stageToday", "previous"]);
  assert.deepEqual(evidence.stocks, [{ id: "s1", symbol: "sz002268", name: "电科网安", gain: 40 }, { id: "s2", symbol: "sh603232", name: "格尔软件", gain: 3 }]);
  assert.deepEqual(evidence.table.rows, f.table.rows);
  assert.deepEqual(evidence.ignition, { candidates: [
    { id: "d1", date: "2026-11-30", lineUp: 4, firstBoards: 4, marketUp: 70, broad: false, news: ["n1"] },
    { id: "d2", date: "2026-12-02", lineUp: 9, firstBoards: 5, marketUp: 80, broad: false, news: [] },
  ] });
  assert.deepEqual(evidence.news, [{ id: "n1", time: "2026-11-29 20:00", title: "量子通信新规发布" }, { id: "n2", time: "2026-12-01 09:00", title: "量子通信试点扩围" }]);
});

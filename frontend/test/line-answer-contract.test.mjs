import test from "node:test";
import assert from "node:assert/strict";
import { buildAnswerEvidence, readWhoLeads } from "../line-answer-evidence.mjs";
import {
  ANSWER_HINT, EXAMPLE_TEXT, FALL_KINDS, IDENTITIES, LESSON_HINT, STAGES, SUFFIXES, answerHintOf, resolveAnswer, resolveLessons, validateAnswer,
} from "../line-answer-contract.mjs";

const DATES = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];

const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 1, gain: null, ...over });
const up = (date, streak, over = {}) => day(date, { sealed: true, streak, first: 93000, last: 93000, broken: 0, change: 10, ...over });
const cell = (d) => (d.sealed ? { k: "up", streak: d.streak, first: d.first, last: d.last, broken: d.broken, type: null, turnover: null, seal: null }
  : d.down ? { k: "down", change: d.change } : { k: "none", change: d.change, volumeTimes: null });
const event = (date, symbol, name, kind, fact, para = "") => ({ name, kind, id: `${date}|${symbol}|${kind}`, date, fact, para });

const DRAGON = "sz002268";
const OLD = "sh603232";
const CATCH = "sz002017";
const HELPER = "sz003029";
const BIG = "sz000063";
const WATCHED = "sh600000";

// 电科网安 sealed 12-07..12-10 and broke on 12-11; 格尔软件 sealed 12-07
// only; 东信和平 12-09, 12-10, then limit-down; 吉大正元 12-09 only.
function members({ dragonDays } = {}) {
  return [
    { symbol: DRAGON, name: "电科网安", short: "", days: dragonDays ?? DATES.map((d, i) => (i < 4 ? up(d, i + 1, { gain: 20 * (i + 1) }) : day(d, { change: -3.2, gain: 70 }))) },
    { symbol: OLD, name: "格尔软件", short: "", days: DATES.map((d, i) => (i === 0 ? up(d, 1, { gain: 10 }) : day(d, { gain: 12 }))) },
    { symbol: CATCH, name: "东信和平", short: "", days: DATES.map((d, i) => (i === 2 || i === 3 ? up(d, i - 1, { gain: 20 }) : i === 4 ? day(d, { down: true, change: -10, gain: 9 }) : day(d))) },
    { symbol: HELPER, name: "吉大正元", short: "", days: DATES.map((d, i) => (i === 2 ? up(d, 1, { gain: 10 }) : day(d, { gain: 8 }))) },
    { symbol: BIG, name: "中兴通讯", short: "中军", days: DATES.map((d) => day(d, { gain: 5 })) },
    { symbol: WATCHED, name: "观察甲", short: "", days: DATES.map((d) => day(d)) },
  ];
}

function eventsMap() {
  return new Map([
    [DRAGON, [
      event("2026-12-07", DRAGON, "首板", "firstBoard", "13:00 封板，炸 4 次"),
      event("2026-12-08", DRAGON, "卡位", "cutIn", "4 板 14:20 封住；格尔软件、神州信息（名单外）同一天断板", "P0803"),
      event("2026-12-09", DRAGON, "弱转强", "weakToStrong", "5 板首封 09:34，前一天最后封板是 14:20", "P0773"),
      event("2026-12-09", DRAGON, "身位最高", "highest", "5 板 09:34 封板；同题材 6 只涨停里身位最高", "P1616"),
      event("2026-12-10", DRAGON, "大跌还能板", "sealedInDrop", "全场 30 家涨停、50 家跌停，它 09:40 封板；只算活下来"),
      event("2026-12-11", DRAGON, "断板", "broke", "6 连板后断板，全天没碰板，收 -3.2%；模式栏那天判退潮", "P0403"),
    ]],
    [OLD, [
      event("2026-12-07", OLD, "最先上板", "firstUp", "首板 09:32 封板，一次封死；名单里首板 3 只里最早", "P1614"),
      event("2026-12-08", OLD, "被卡位", "cutOut", "3 连板后断板；电科网安封住 4 板", "P0687"),
    ]],
    [CATCH, [
      event("2026-12-09", CATCH, "首板", "firstBoard", "10:02 封板"),
      event("2026-12-11", CATCH, "跌停", "limitDown", "收在跌停", "P1175"),
    ]],
    [HELPER, [
      event("2026-12-09", HELPER, "助攻", "assist", "10:15 封板，在电科网安封回（10:40）之前", "P1206"),
      event("2026-12-10", HELPER, "被淘汰", "weeded", "同批 3 只 2 板，只有它碰板没封住", "P1175"),
    ]],
    [BIG, [event("2026-12-10", BIG, "涨幅第一", "gainTop", "12-07 起爆以来 +20%，名单里最大", "P1616")]],
    [WATCHED, [event("2026-12-10", WATCHED, "首板", "firstBoard", "10:30 封板")]],
  ]);
}

// `more`: further keys of the facts; `oneOn`: the day 电科网安's board was 一字.
function facts({ ignition = { date: "2026-12-07", driver: "量子通信新规" }, candidates = [], stages, dragonDays, reasons, more = {}, oneOn = null } = {}) {
  const ms = members({ dragonDays });
  const cols = ms.slice(0, 5);
  return {
    themeId: "quantum", themeName: "量子科技", owner: "owner", line: { id: "line-q", name: "量子科技", tags: ["量子通信"] }, ignition,
    catalysts: [], dates: DATES, from: DATES[0],
    members: ms,
    columns: cols.map(({ symbol, name }) => ({ symbol, name })),
    events: eventsMap(),
    counts: DATES.map((d) => ({ date: d, read: true, lineUp: 3, firstBoards: 1, marketUp: 60, marketDown: 5, symbols: [] })),
    candidates,
    stages: stages ?? new Map([["2026-12-08", "修复"], ["2026-12-09", "修复"], ["2026-12-10", "分歧"], ["2026-12-11", "退潮"]]),
    table: {
      from: DATES[0],
      rows: DATES.map((d) => ({ date: d, marketUp: 60, marketDown: 5, cells: cols.map((m) => ({ ...cell(m.days.find((x) => x.date === d)), ...(d === oneOn && m.symbol === DRAGON ? { type: "一字" } : {}) })) })),
      gains: cols.map((m) => ({ symbol: m.symbol, percent: m.days.at(-1).gain })),
      columns: cols.map(({ symbol, name, short }) => ({ symbol, name, short })),
    },
    lead: { symbol: DRAGON, name: "电科网安" }, leadBy: "owner", ...(reasons ? { reasons } : {}), ...more,
  };
}

const flash = (id, time, title) => ({ id, time, title, url: `https://example.test/${id}` });

function evidenceOf({ news, rules = [], examples = [], lessonsFor, ...over } = {}) {
  return buildAnswerEvidence({
    date: "2026-12-11", at: "2026-12-11T20:30:00+08:00", lineId: "line-q", lineName: "量子科技",
    facts: [facts(over)],
    news: news ?? { candidates: new Map(), after: [flash("f1", "2026-12-09 08:30", "量子通信新规征求意见稿发布，12 月起实施")] },
    judgment: { groups: [], gaps: [] }, rules, examples, stageToday: "退潮", previous: null, ...(lessonsFor && { lessonsFor }),
  });
}

// Candidate days instead of a kept ignition.
function candidateEvidence({ withNews = true, ...over } = {}) {
  return evidenceOf({
    ...over,
    ignition: null,
    candidates: [{ date: "2026-12-07", lineUp: 3, firstBoards: 3, marketUp: 60, broad: false }, { date: "2026-12-09", lineUp: 6, firstBoards: 2, marketUp: 70, broad: false }],
    news: withNews
      ? { candidates: new Map([["2026-12-07", [flash("f0", "2026-12-06 20:00", "量子密钥分发示范网 12 月开通")]]]), after: [flash("f1", "2026-12-09 08:30", "量子通信新规征求意见稿发布，12 月起实施")] }
      : { candidates: new Map(), after: [] },
  });
}

// The short id of a stock's event of a kind.
function ev(evidence, symbol, kind) {
  for (const [id, of] of evidence.hidden.eventOf) if (of.symbol === symbol && of.kind === kind) return id;
  throw new Error(`no ${kind} of ${symbol}`);
}

// The headline of 12-09 (n1 with a kept ignition, n2 with candidates).
const rule09 = (evidence) => evidence.news.find((item) => item.time.startsWith("2026-12-09"))?.id ?? "n1";

function good(evidence) {
  return {
    ignition: { pick: "kept" },
    catalysts: [{ date: "2026-12-09", text: "新规征求意见稿发布", news: [rule09(evidence)] }],
    stocks: [
      { stock: "s1", identity: "总龙", since: "2026-12-08", basis: [
        { event: ev(evidence, DRAGON, "cutIn"), text: "4 板封住，格尔软件同一天断板" },
        { event: ev(evidence, DRAGON, "highest"), text: "身位最高" },
      ] },
      { stock: "s2", identity: "前龙头", since: "2026-12-08", basis: [{ event: ev(evidence, OLD, "cutOut"), text: "3 连板后被电科网安卡掉" }] },
      { stock: "s3", identity: "补涨龙", since: "2026-12-09", basis: [{ event: ev(evidence, CATCH, "firstBoard"), text: "10:02 首板" }] },
      { stock: "s4", identity: "助攻", since: "2026-12-09", basis: [{ event: ev(evidence, HELPER, "assist"), text: "在电科网安封回之前封板" }],
        watch: "下一次总龙分歧时还帮不帮" },
    ],
    stage: { pick: "震荡", events: [ev(evidence, HELPER, "weeded")] },
    conclusion: "电科网安是总龙；格尔软件是前龙头；东信和平是补涨龙；吉大正元是助攻。",
  };
}

const copy = (value) => structuredClone(value);
function refused(fn, category, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RangeError, String(error));
    assert.equal(error.category, category, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test("the words: twelve identities, four stages, three suffixes, the falls", () => {
  assert.deepEqual(IDENTITIES, ["总龙", "前总龙", "龙头", "前龙头", "卡位", "补涨龙", "前补涨龙", "活口", "助攻", "跟风", "淘汰", "还看不出"]);
  assert.deepEqual(STAGES, ["还在走", "震荡", "全面退潮", "还看不出"]);
  assert.deepEqual(SUFFIXES, ["被卡位", "已断板", "已淘汰"]);
  assert.deepEqual([...FALL_KINDS], ["broke", "limitDown", "limitDownIntraday", "cutOut", "weeded"]);
});

test("a good answer passes, also as text in a json fence", () => {
  const evidence = evidenceOf();
  const answer = validateAnswer(good(evidence), evidence);
  assert.equal(answer.stocks.length, 4);
  assert.deepEqual(answer.unclear, []);
  assert.equal(answer.stocks[0].watch, null);
  const text = validateAnswer(`\`\`\`json\n${JSON.stringify(good(evidence))}\n\`\`\``, evidence);
  assert.deepEqual(text, answer);
  refused(() => validateAnswer("不是 JSON", evidence), "SCHEMA");
  refused(() => validateAnswer({ ...good(evidence), extra: 1 }, evidence), "SCHEMA", /extra/);
});

test("every stock of the table is answered once", () => {
  const evidence = evidenceOf();
  const fewer = good(evidence);
  fewer.stocks.pop();
  refused(() => validateAnswer(fewer, evidence), "SCHEMA", /s4/);
  const twice = good(evidence);
  twice.stocks[3] = { ...copy(twice.stocks[0]), identity: "跟风" };
  refused(() => validateAnswer(twice, evidence), "SCHEMA", /s1/);
  const more = good(evidence);
  more.stocks.push({ ...copy(more.stocks[3]), stock: "s5" });
  refused(() => validateAnswer(more, evidence), "SCHEMA");
});

test("identity must be one of the twelve", () => {
  const evidence = evidenceOf();
  const answer = good(evidence);
  answer.stocks[3].identity = "中军";
  refused(() => validateAnswer(answer, evidence), "SCHEMA", /身份/);
  for (const identity of ["跟风", "活口", "还看不出"]) {
    const ok = good(evidence);
    ok.stocks[3].identity = identity;
    if (identity === "还看不出") ok.stocks[3].watch = "明天能不能接力";
    ok.conclusion = "电科网安是总龙；格尔软件是前龙头；东信和平是补涨龙。";
    assert.equal(validateAnswer(ok, evidence).stocks[3].identity, identity);
  }
  // 还看不出 has to say what to watch.
  const unsure = good(evidence);
  unsure.stocks[3].identity = "还看不出";
  delete unsure.stocks[3].watch;
  unsure.conclusion = "电科网安是总龙。";
  refused(() => validateAnswer(unsure, evidence), "SCHEMA", /还要看/);
});

test("a suffix in the identity is refused", () => {
  const evidence = evidenceOf();
  for (const identity of ["前龙头，被卡位", "前龙头被卡位", "总龙（已断板）"]) {
    const answer = good(evidence);
    answer.stocks[1].identity = identity;
    refused(() => validateAnswer(answer, evidence), "SCHEMA", /后缀/);
  }
});

test("since must be a date of the table and not after today", () => {
  const evidence = evidenceOf();
  for (const since of ["2026-12-06", "2026-12-12", "2026-12-32", "12-08", null]) {
    const answer = good(evidence);
    answer.stocks[0].since = since;
    refused(() => validateAnswer(answer, evidence), "SCHEMA", /s1/);
  }
});

test("every id must be in the evidence", () => {
  const evidence = evidenceOf();
  const cases = [
    (a) => { a.stocks[0].basis[0].event = "e99"; },
    (a) => { a.catalysts[0].news = ["n9"]; },
    (a) => { a.stage.events = ["e99"]; },
    (a) => { a.stocks[3].stock = "s9"; },
    (a) => { a.unclear = [{ text: "说不清", events: ["e99"] }]; },
    (a) => { a.stocks[0].basis[0].event = "n1"; },
  ];
  for (const change of cases) {
    const answer = good(evidence);
    change(answer);
    refused(() => validateAnswer(answer, evidence), "REFERENCE");
  }
  const withCandidates = candidateEvidence();
  const answer = good(withCandidates);
  answer.ignition = { pick: "d9", notFound: true };
  refused(() => validateAnswer(answer, withCandidates), "REFERENCE", /d9/);
});

test("a basis event must be the stock's own or name it", () => {
  const evidence = evidenceOf();
  const other = good(evidence);
  // 电科网安's 身位最高 does not name 格尔软件.
  other.stocks[1].basis = [{ event: ev(evidence, DRAGON, "highest"), text: "被电科网安超过" }];
  refused(() => validateAnswer(other, evidence), "REFERENCE", /s2/);
  // 电科网安's 卡位 names 格尔软件: it may be 格尔软件's basis too.
  const named = good(evidence);
  named.stocks[1].basis = [{ event: ev(evidence, DRAGON, "cutIn"), text: "同一天断板，被电科网安卡掉" }];
  assert.equal(validateAnswer(named, evidence).stocks[1].basis[0].event, ev(evidence, DRAGON, "cutIn"));
});

test("digits in a sentence must appear in what it cites", () => {
  const evidence = evidenceOf();
  const basis = good(evidence);
  basis.stocks[0].basis[0].text = "5 板封住，格尔软件同一天断板";
  refused(() => validateAnswer(basis, evidence), "TEXT", /5/);
  // The event's date counts as what it cites.
  const dated = good(evidence);
  dated.stocks[0].basis[0].text = "12-08 封住 4 板";
  assert.ok(validateAnswer(dated, evidence));
  // Full-width digits are digits.
  const wide = good(evidence);
  wide.stocks[0].basis[0].text = "５ 板封住";
  refused(() => validateAnswer(wide, evidence), "TEXT");
  const catalyst = good(evidence);
  catalyst.catalysts[0].text = "新规 2027 年实施";
  refused(() => validateAnswer(catalyst, evidence), "TEXT", /2027/);
  const fromTitle = good(evidence);
  fromTitle.catalysts[0].text = "新规 12 月起实施";
  assert.ok(validateAnswer(fromTitle, evidence));
  // The conclusion and "watch" may use what the whole answer cites.
  const conclusion = good(evidence);
  conclusion.conclusion = "电科网安 4 板成了总龙。";
  assert.ok(validateAnswer(conclusion, evidence));
  conclusion.conclusion = "电科网安是总龙，涨了 88%。";
  refused(() => validateAnswer(conclusion, evidence), "TEXT", /88/);
  const watch = good(evidence);
  watch.stocks[3].watch = "能不能到 7 板";
  refused(() => validateAnswer(watch, evidence), "TEXT", /7/);
  const driver = good(candidateEvidence());
  driver.ignition = { pick: "d1", driver: "示范网 2025 年开通", news: ["n1"] };
  refused(() => validateAnswer(driver, candidateEvidence()), "TEXT", /2025/);
  driver.ignition.driver = "量子密钥分发示范网 12 月开通";
  assert.ok(validateAnswer(driver, candidateEvidence()));
});

test("the numbers of cap, gains and peers are for comparing: written down they are refused, said in words they pass", () => {
  const evidence = candidateEvidence({ more: {
    caps: new Map([[DRAGON, { date: "2026-12-10", yi: 345.6 }]]),
    gainsSince: new Map([[DRAGON, new Map([["2026-12-07", 88.8], ["2026-12-09", 66.6]])]]),
    peers: new Map([[DRAGON, new Map([["2026-12-10", { same: 0, turnover: 0 }]])]]),
  }, oneOn: "2026-12-10" });
  assert.deepEqual([evidence.stocks[0].cap, evidence.stocks[0].gains], [{ date: "2026-12-10", yi: 345.6 }, { d1: 88.8, d2: 66.6 }]);
  assert.deepEqual(evidence.table.rows[3].cells[0].peers, { same: 0, turnover: 0 });
  const saying = (text, where) => {
    const answer = good(evidence);
    answer.ignition = { pick: "d1", notFound: true };
    if (where === "basis") answer.stocks[0].basis[1].text = text;
    else answer.conclusion = text;
    return answer;
  };
  for (const [text, digits] of [["流通市值 345.6 亿，身位最高", "345"], ["从候选日算涨了 88.8%", "88"]])
    for (const where of ["basis", "conclusion"]) refused(() => validateAnswer(saying(text, where), evidence), "TEXT", new RegExp(`“${digits}”在.*找不到；数字只能照抄引用的原文`));
  for (const where of ["basis", "conclusion"]) assert.ok(validateAnswer(saying("市值大、涨幅最大、没有对手", where), evidence));
});

test("a sentence on a stock may say what its own limit-up reasons say; another stock's reasons are no source", () => {
  const evidence = evidenceOf({ reasons: new Map([[HELPER, [{ date: "2026-12-09", text: "间接持有观察甲7.92%股份+房地产开发" }]]]) });
  const stake = "只靠持有观察甲 7.92% 的股份沾上";
  const said = good(evidence);
  said.stocks[3].basis[0].text = stake;
  said.stocks[3].watch = stake;
  said.conclusion = `吉大正元${stake}。`;
  assert.equal(validateAnswer(said, evidence).stocks[3].basis[0].text, stake);
  const other = good(evidence);
  other.stocks[2].basis[0].text = stake;
  refused(() => validateAnswer(other, evidence), "TEXT", /找不到/);
  // Without the number, the name alone is still not the other stock's to say.
  other.stocks[2].basis[0].text = "只靠持有观察甲的股份沾上";
  refused(() => validateAnswer(other, evidence), "TEXT", /观察甲/);
});

test("a name off the columns passes only when a cited event names it", () => {
  const evidence = evidenceOf();
  const named = good(evidence);
  named.stocks[0].basis[0].text = "4 板封住，神州信息同一天断板";
  assert.ok(validateAnswer(named, evidence));
  const unnamed = good(evidence);
  unnamed.stocks[0].basis[1].text = "身位最高，神州信息没跟上";
  refused(() => validateAnswer(unnamed, evidence), "TEXT", /神州信息/);
  // A member off the front row: its own event names it.
  const watched = good(evidence);
  watched.unclear = [{ text: "观察甲也首板了", events: [ev(evidence, WATCHED, "firstBoard")] }];
  assert.ok(validateAnswer(watched, evidence));
  const notCited = good(evidence);
  notCited.stocks[3].watch = "观察甲会不会接力";
  refused(() => validateAnswer(notCited, evidence), "TEXT", /观察甲/);
  // A table column outside the answer (中军) is a table name.
  const big = good(evidence);
  big.stocks[3].watch = "中兴通讯会不会补涨";
  assert.ok(validateAnswer(big, evidence));
});

test("no link, no markup", () => {
  const evidence = evidenceOf();
  const link = good(evidence);
  link.stocks[0].basis[1].text = "见 www.example.com";
  refused(() => validateAnswer(link, evidence), "TEXT");
  const markup = good(evidence);
  markup.conclusion = "<b>电科网安是总龙</b>";
  refused(() => validateAnswer(markup, evidence), "TEXT");
});

test("the conclusion agrees with each stock's identity", () => {
  const evidence = evidenceOf();
  const wrong = good(evidence);
  wrong.conclusion = "电科网安是总龙，格尔软件是龙头。";
  refused(() => validateAnswer(wrong, evidence), "RULE", /格尔软件/);
  // Longest match: 前总龙 is not 总龙.
  const former = good(evidence);
  former.conclusion = "电科网安是前总龙。";
  refused(() => validateAnswer(former, evidence), "RULE", /电科网安/);
  const two = good(evidence);
  two.conclusion = "电科网安和东信和平都是总龙。";
  refused(() => validateAnswer(two, evidence), "RULE", /一只/);
  // Two stocks with no identity word is fine; so is the suffix the host adds.
  const fine = good(evidence);
  fine.conclusion = "电科网安和东信和平都在高位；格尔软件是前龙头，被卡位。";
  assert.ok(validateAnswer(fine, evidence));
  // A table column that gets no identity cannot be given one.
  const big = good(evidence);
  big.conclusion = "中兴通讯是总龙。";
  refused(() => validateAnswer(big, evidence), "RULE", /中兴通讯/);
});

test("the conclusion may say what a stock brought out: 跟风涨停 and 带出跟风 are no identity, 跟风 still is", () => {
  const evidence = evidenceOf();
  const told = { ...good(evidence), conclusion: "电科网安带出跟风涨停，是总龙；格尔软件没带出跟风，是前龙头；东信和平是补涨龙；吉大正元是助攻。" };
  assert.equal(validateAnswer(told, evidence).conclusion, told.conclusion);
  refused(() => validateAnswer({ ...good(evidence), conclusion: "电科网安带出跟风涨停却是跟风。" }, evidence), "RULE", /跟风/);
  refused(() => validateAnswer({ ...good(evidence), conclusion: "电科网安是跟风。" }, evidence), "RULE", /跟风/);
});

test("at most one 总龙 and at most one 补涨龙", () => {
  const evidence = evidenceOf();
  const dragons = good(evidence);
  dragons.stocks[2].identity = "总龙";
  dragons.conclusion = "电科网安是总龙。";
  refused(() => validateAnswer(dragons, evidence), "RULE", /总龙/);
  const catches = good(evidence);
  catches.stocks[3].identity = "补涨龙";
  catches.conclusion = "电科网安是总龙。";
  refused(() => validateAnswer(catches, evidence), "RULE", /补涨龙/);
});

test("全面退潮 needs the falls of the dragon and of the catch-up dragon", () => {
  const evidence = evidenceOf();
  const dragonFall = ev(evidence, DRAGON, "broke");
  const catchFall = ev(evidence, CATCH, "limitDown");
  const both = good(evidence);
  both.stage = { pick: "全面退潮", events: [dragonFall, catchFall] };
  assert.equal(validateAnswer(both, evidence).stage.pick, "全面退潮");
  const noCatch = good(evidence);
  noCatch.stage = { pick: "全面退潮", events: [dragonFall] };
  refused(() => validateAnswer(noCatch, evidence), "RULE", /补涨龙/);
  const noDragon = good(evidence);
  noDragon.stage = { pick: "全面退潮", events: [catchFall, ev(evidence, HELPER, "weeded")] };
  refused(() => validateAnswer(noDragon, evidence), "RULE", /总龙/);
  // A dragon's event that is no fall does not count.
  const notFall = good(evidence);
  notFall.stage = { pick: "全面退潮", events: [ev(evidence, DRAGON, "highest"), catchFall] };
  refused(() => validateAnswer(notFall, evidence), "RULE", /总龙/);
  // Without a catch-up dragon the dragon's fall is enough.
  const alone = good(evidence);
  alone.stocks[2].identity = "跟风";
  alone.conclusion = "电科网安是总龙。";
  alone.stage = { pick: "全面退潮", events: [dragonFall] };
  assert.ok(validateAnswer(alone, evidence));
});

test("震荡 needs a fall of the back row", () => {
  const evidence = evidenceOf();
  const dragonOnly = good(evidence);
  dragonOnly.stage = { pick: "震荡", events: [ev(evidence, DRAGON, "broke"), ev(evidence, CATCH, "limitDown")] };
  refused(() => validateAnswer(dragonOnly, evidence), "RULE", /震荡/);
  const noFall = good(evidence);
  noFall.stage = { pick: "震荡", events: [ev(evidence, HELPER, "assist")] };
  refused(() => validateAnswer(noFall, evidence), "RULE", /震荡/);
  // 前龙头 is the back row here.
  const old = good(evidence);
  old.stage = { pick: "震荡", events: [ev(evidence, OLD, "cutOut")] };
  assert.ok(validateAnswer(old, evidence));
  const noEvents = good(evidence);
  noEvents.stage = { pick: "还在走", events: [] };
  refused(() => validateAnswer(noEvents, evidence), "SCHEMA");
  noEvents.stage = { pick: "还看不出", events: [] };
  assert.ok(validateAnswer(noEvents, evidence));
  const unknown = good(evidence);
  unknown.stage = { pick: "退潮", events: [ev(evidence, HELPER, "weeded")] };
  refused(() => validateAnswer(unknown, evidence), "SCHEMA");
});

test("总龙 cannot rest on the first seal alone", () => {
  const evidence = evidenceOf();
  const answer = good(evidence);
  answer.stocks[0].basis = [{ event: ev(evidence, DRAGON, "firstBoard"), text: "13:00 首板" }];
  refused(() => validateAnswer(answer, evidence), "RULE", /最先上板/);
  // The same events are fine for another identity.
  answer.stocks[0].identity = "跟风";
  answer.conclusion = "格尔软件是前龙头。";
  assert.ok(validateAnswer(answer, evidence));
});

test("总龙 cannot rest on a weak-to-strong or a cut-in of a 退潮 day", () => {
  const retreat = evidenceOf({ stages: new Map([["2026-12-08", "退潮"], ["2026-12-09", "退潮"]]) });
  const cutIn = good(retreat);
  refused(() => validateAnswer(cutIn, retreat), "RULE", /退潮/);
  const strong = good(retreat);
  strong.stocks[0].basis = [
    { event: ev(retreat, DRAGON, "highest"), text: "身位最高" },
    { event: ev(retreat, DRAGON, "weakToStrong"), text: "首封比前一天早" },
  ];
  refused(() => validateAnswer(strong, retreat), "RULE", /退潮/);
  // In 修复 they count.
  const evidence = evidenceOf();
  const ok = good(evidence);
  ok.stocks[0].basis.push({ event: ev(evidence, DRAGON, "weakToStrong"), text: "首封比前一天早" });
  assert.ok(validateAnswer(ok, evidence));
});

test("总龙 cannot rest on 大跌还能板", () => {
  const evidence = evidenceOf();
  const answer = good(evidence);
  answer.stocks[0].basis.push({ event: ev(evidence, DRAGON, "sealedInDrop"), text: "大跌那天还封住" });
  refused(() => validateAnswer(answer, evidence), "RULE", /大跌还能板/);
});

test("ignition must be kept when the theme already has one", () => {
  const evidence = evidenceOf();
  const picked = good(evidence);
  picked.ignition = { pick: "none", notFound: true };
  refused(() => validateAnswer(picked, evidence), "RULE", /kept/);
  const extra = good(evidence);
  extra.ignition = { pick: "kept", driver: "量子通信新规", news: ["n1"] };
  refused(() => validateAnswer(extra, evidence), "SCHEMA");
});

test("ignition picks a candidate day or none", () => {
  const evidence = candidateEvidence();
  const day1 = good(evidence);
  day1.ignition = { pick: "d1", driver: "量子密钥分发示范网开通", news: ["n1"] };
  assert.deepEqual(validateAnswer(day1, evidence).ignition, { pick: "d1", driver: "量子密钥分发示范网开通", news: ["n1"] });
  const none = good(evidence);
  none.ignition = { pick: "none", notFound: true };
  assert.deepEqual(validateAnswer(none, evidence).ignition, { pick: "none", notFound: true });
  const kept = good(evidence);
  refused(() => validateAnswer(kept, evidence), "RULE", /候选/);
  const day = good(evidence);
  day.ignition = { pick: "2026-12-07", notFound: true };
  refused(() => validateAnswer(day, evidence), "REFERENCE");
});

test("a driver needs news ids; notFound needs none", () => {
  const evidence = candidateEvidence();
  const cases = [
    [{ pick: "d1", driver: "示范网开通", news: [] }, "REFERENCE"],
    [{ pick: "d1", driver: "示范网开通" }, "REFERENCE"],
    [{ pick: "d1", notFound: true, news: ["n1"] }, "SCHEMA"],
    [{ pick: "d1", notFound: true, news: "n1" }, "SCHEMA"],
    [{ pick: "d1", notFound: true, driver: "示范网开通", news: ["n1"] }, "SCHEMA"],
    [{ pick: "d1" }, "SCHEMA"],
    [{ pick: "d1", notFound: false }, "SCHEMA"],
  ];
  for (const [ignition, category] of cases) {
    const answer = good(evidence);
    answer.ignition = ignition;
    refused(() => validateAnswer(answer, evidence), category);
  }
  // An empty list cites nothing: it passes with notFound.
  const empty = good(evidence);
  empty.ignition = { pick: "d1", notFound: true, news: [] };
  assert.deepEqual(validateAnswer(empty, evidence).ignition, { pick: "d1", notFound: true });
});

test('no news at all still lets "not found" pass', () => {
  const evidence = candidateEvidence({ withNews: false });
  assert.deepEqual(evidence.news, []);
  const answer = good(evidence);
  answer.ignition = { pick: "d2", notFound: true };
  answer.catalysts = [];
  const checked = validateAnswer(answer, evidence);
  assert.deepEqual(checked.ignition, { pick: "d2", notFound: true });
  assert.deepEqual(checked.catalysts, []);
});

test("text lengths are capped", () => {
  const evidence = candidateEvidence();
  const ok = good(evidence);
  ok.ignition = { pick: "d1", driver: "字".repeat(160), news: ["n1"] };
  ok.stocks[0].basis[1].text = "字".repeat(60);
  ok.conclusion = "字".repeat(120);
  ok.stocks[3].watch = "字".repeat(60);
  ok.unclear = [{ text: "字".repeat(60), events: [ev(evidence, BIG, "gainTop")] }];
  assert.ok(validateAnswer(ok, evidence));
  const over = [
    (a) => { a.ignition = { pick: "d1", driver: "字".repeat(161), news: ["n1"] }; },
    (a) => { a.stocks[0].basis[1].text = "字".repeat(61); },
    (a) => { a.conclusion = "字".repeat(121); },
    (a) => { a.stocks[3].watch = "字".repeat(61); },
    (a) => { a.unclear = [{ text: "字".repeat(61), events: [] }]; },
    (a) => { a.catalysts[0].text = "字".repeat(61); },
    (a) => { a.stocks[0].basis[1].text = "  "; },
    (a) => { a.catalysts = Array.from({ length: 9 }, () => copy(a.catalysts[0])); },
    (a) => { a.stocks[0].basis = Array.from({ length: 6 }, () => copy(a.stocks[0].basis[1])); },
    (a) => { a.stocks[0].basis = []; },
    (a) => { a.unclear = Array.from({ length: 4 }, () => ({ text: "说不清", events: [] })); },
  ];
  for (const change of over) {
    const answer = good(evidence);
    answer.ignition = { pick: "none", notFound: true };
    change(answer);
    refused(() => validateAnswer(answer, evidence), "SCHEMA");
  }
});

test("resolveAnswer adds 被卡位 to a 前龙头 with a cut-out event", () => {
  const evidence = evidenceOf();
  const resolved = resolveAnswer(validateAnswer(good(evidence), evidence), evidence);
  const old = resolved.stocks.find((s) => s.symbol === OLD);
  assert.equal(old.identity, "前龙头");
  assert.equal(old.suffix, "被卡位");
});

test("resolveAnswer counts a cut-out only on or after the stock's since", () => {
  const evidence = evidenceOf();
  // 格尔软件 was cut out on 12-08: held as 前龙头 from 12-09 on, that cut-out is before its time.
  const later = good(evidence);
  later.stocks[1].since = "2026-12-09";
  const resolved = resolveAnswer(validateAnswer(later, evidence), evidence);
  assert.equal(resolved.stocks.find((s) => s.symbol === OLD).suffix, null);
  // A weeding before its since is not counted either.
  const helper = good(evidence);
  helper.stocks[3].since = "2026-12-11";
  assert.equal(resolveAnswer(validateAnswer(helper, evidence), evidence).stocks.find((s) => s.symbol === HELPER).suffix, null);
});

test("resolveAnswer adds 已断板 to a 总龙 that broke after its last seal", () => {
  const evidence = evidenceOf();
  const resolved = resolveAnswer(validateAnswer(good(evidence), evidence), evidence);
  assert.equal(resolved.stocks.find((s) => s.symbol === DRAGON).suffix, "已断板");
  // Not to a 前总龙.
  const former = good(evidence);
  former.stocks[0].identity = "前总龙";
  former.conclusion = "格尔软件是前龙头。";
  assert.equal(resolveAnswer(validateAnswer(former, evidence), evidence).stocks[0].suffix, null);
  // Not when the table's last day is sealed again.
  const sealedAgain = evidenceOf({ dragonDays: DATES.map((d, i) => up(d, i + 1, { gain: 20 * (i + 1) })) });
  assert.equal(resolveAnswer(validateAnswer(good(sealedAgain), sealedAgain), sealedAgain).stocks[0].suffix, null);
  // 东信和平 closed limit-down with no 断板 event: no suffix.
  assert.equal(resolved.stocks.find((s) => s.symbol === CATCH).suffix, null);
});

test("resolveAnswer adds 已淘汰 to one weeded out that is not called 淘汰", () => {
  const evidence = evidenceOf();
  const resolved = resolveAnswer(validateAnswer(good(evidence), evidence), evidence);
  assert.equal(resolved.stocks.find((s) => s.symbol === HELPER).suffix, "已淘汰");
  const out = good(evidence);
  out.stocks[3].identity = "淘汰";
  out.conclusion = "电科网安是总龙。";
  assert.equal(resolveAnswer(validateAnswer(out, evidence), evidence).stocks[3].suffix, null);
});

test("resolveAnswer carries the paragraph from the event, never from the model", () => {
  const evidence = evidenceOf();
  const withPara = good(evidence);
  withPara.stocks[0].basis[0].para = "P9999";
  refused(() => validateAnswer(withPara, evidence), "SCHEMA", /para/);
  const resolved = resolveAnswer(validateAnswer(good(evidence), evidence), evidence);
  const dragon = resolved.stocks[0];
  assert.deepEqual(dragon.basis[0], {
    id: `2026-12-08|${DRAGON}|cutIn`, date: "2026-12-08", kind: "cutIn", name: "卡位",
    fact: "4 板 14:20 封住；格尔软件、神州信息（名单外）同一天断板", para: "P0803", text: "4 板封住，格尔软件同一天断板",
  });
  assert.equal(dragon.basis[1].para, "P1616");
  assert.ok(!JSON.stringify(resolved).includes("P9999"));
});

test("resolveAnswer turns short ids back into lasting ids, headlines and dates", () => {
  const evidence = evidenceOf();
  const answer = good(evidence);
  answer.unclear = [{ text: "中兴通讯涨幅第一但不是龙", events: [ev(evidence, BIG, "gainTop")] }];
  const resolved = resolveAnswer(validateAnswer(answer, evidence), evidence);
  assert.deepEqual(Object.keys(resolved), ["ignition", "catalysts", "stocks", "stage", "conclusion", "unclear"]);
  assert.equal(resolved.ignition.kind, "kept");
  assert.deepEqual(resolved.catalysts, [{ date: "2026-12-09", text: "新规征求意见稿发布",
    news: [{ time: "2026-12-09 08:30", title: "量子通信新规征求意见稿发布，12 月起实施", url: "https://example.test/f1" }] }]);
  assert.deepEqual(resolved.stocks.map((s) => [s.symbol, s.name, s.identity, s.since]), [
    [DRAGON, "电科网安", "总龙", "2026-12-08"], [OLD, "格尔软件", "前龙头", "2026-12-08"],
    [CATCH, "东信和平", "补涨龙", "2026-12-09"], [HELPER, "吉大正元", "助攻", "2026-12-09"],
  ]);
  assert.equal(resolved.stocks[3].watch, "下一次总龙分歧时还帮不帮");
  assert.equal(resolved.stocks[0].watch, null);
  assert.deepEqual(resolved.stage, { pick: "震荡", events: [`2026-12-10|${HELPER}|weeded`] });
  assert.equal(resolved.conclusion, good(evidence).conclusion);
  assert.deepEqual(resolved.unclear, [{ text: "中兴通讯涨幅第一但不是龙", events: [`2026-12-10|${BIG}|gainTop`] }]);

  const candidates = candidateEvidence();
  const picked = good(candidates);
  picked.ignition = { pick: "d1", driver: "量子密钥分发示范网开通", news: ["n1"] };
  assert.deepEqual(resolveAnswer(validateAnswer(picked, candidates), candidates).ignition, {
    kind: "picked", date: "2026-12-07", driver: "量子密钥分发示范网开通", notFound: false,
    news: [{ time: "2026-12-06 20:00", title: "量子密钥分发示范网 12 月开通", url: "https://example.test/f0" }],
  });
  const none = good(candidates);
  none.ignition = { pick: "none", notFound: true };
  assert.deepEqual(resolveAnswer(validateAnswer(none, candidates), candidates).ignition,
    { kind: "none", date: null, driver: null, notFound: true, news: [] });
});

test("the hint says the format and the checks, whose word goes first and how to read the evidence", () => {
  for (const word of [...IDENTITIES, ...STAGES, ...SUFFIXES]) assert.ok(ANSWER_HINT.includes(word), word);
  for (const phrase of ["notFound", "kept", "只用给你的证据", "还要看", "这条线，不是全市场", "160", "120", "60", "最先上板", "大跌还能板", "退潮"])
    assert.ok(ANSWER_HINT.includes(phrase), phrase);
  // These were tried on the model as they stand (the design of 2026-12-24, 4.5): not a word of them is to change.
  for (const paragraph of [
    "谁说了算：examples（所有者判过的例子，有就看）最大，其次是 rules（所有者的规矩）；judgment（判法）是底子，跟前两样对不上的地方，以前两样为准。",
    "怎么看证据：断板事件的原文里写着模式栏那天判的阶段；“有助攻”里点名的，是赶在它封回之前先封板的，不算它带出来的；reasons 是同花顺写的每次涨停的原因；没有流通市值时，不拿市值下结论。",
    "规矩要看的东西证据里看不出来，不等于没有：先照看得出的写，再在“还要看”里写明没看出什么。上一份答案写过的不要照抄，按今天的证据答。",
    "所有者判过的例子在 examples：每个写着哪只票、哪天、判成什么、因为什么。要学的是“因为什么”这层道理：这条线上别的票有同样的情形，照同样的道理判。例子里这只票今天怎么答，看那条原因今天还成不成立：还成立，就照它答，后来又涨又跌也不改；原因讲的是那天的走势、后来变了，才按今天的证据答。例子里的股票不在这条线上时，回答里不写它的名字。",
  ]) assert.ok(ANSWER_HINT.split("\n").includes(paragraph), paragraph);
  // What the numbers and marks of the evidence mean, right after how to read it.
  const lines = ANSWER_HINT.split("\n");
  const at = lines.findIndex((line) => line.startsWith("怎么看证据："));
  assert.deepEqual(lines.slice(at + 1, at + 4), [
    "表里带 unknown 的格子是没取到，不是没涨没跌。",
    "每只股票的 cap 是它最近一次涨停那天（date）的流通市值，yi 的单位是亿；gains 是从各个候选日的前一天收盘算到今天的涨幅（%），你选哪个候选日就看哪一个；一字那格的 peers 是那天同题材、同身位的另外几只：same 是几只，turnover 是其中的换手板，都是 0 就是没有对手。这些数字只拿来比，不写进回答。",
    "noAnchor 是这条线没定中军：要看中军的规矩用不上，不算没看出来。",
  ]);
  assert.doesNotMatch(ANSWER_HINT, /https?:\/\//);
});

// The owner's judging rules are kept in the memory tab and the judgment, not a second time in the hint.
// The owner, 2026-12-23: the highest board alone is no 龙头; it takes limit-ups
// brought out behind it, or news. 首开股份, in the robots' theme by a stake alone, is 跟风.
test("the judging rules are in the judgment, not in the hint", () => {
  for (const phrase of ["照这些读", "一字加速", "半活口", "回流", "50 亿", "冰点", "领涨", "身位最高", "新闻刺激", "占一样", "参股", "主营", "身位再高"])
    assert.ok(!ANSWER_HINT.includes(phrase), phrase);
  const items = readWhoLeads().groups.flatMap((group) => group.items);
  const textOf = (id) => items.find((item) => item.id === id).text;
  for (const word of ["身位最高", "跟风涨停", "新闻刺激", "占一样"]) assert.ok(textOf("role-day-leader").includes(word), word);
  for (const word of ["参股", "主营", "身位再高"]) assert.ok(textOf("role-follower").includes(word), word);
});

test("a catalyst's date must be the date of a headline it cites", () => {
  const evidence = evidenceOf();
  const typed = good(evidence);
  typed.catalysts[0].date = "2026-12-10";
  refused(() => validateAnswer(typed, evidence), "REFERENCE", /2026-12-10/);
  // With two headlines cited, either day will do.
  const candidates = candidateEvidence();
  const two = good(candidates);
  two.ignition = { pick: "none", notFound: true };
  two.catalysts[0] = { date: "2026-12-06", text: "示范网开通", news: ["n1", "n2"] };
  assert.equal(validateAnswer(two, candidates).catalysts[0].date, "2026-12-06");
  two.catalysts[0].date = "2026-12-08";
  refused(() => validateAnswer(two, candidates), "REFERENCE");
});

test("a kept ignition resolves with the theme's date and driver", () => {
  const evidence = evidenceOf();
  const resolved = resolveAnswer(validateAnswer(good(evidence), evidence), evidence);
  assert.deepEqual(resolved.ignition, { kind: "kept", date: "2026-12-07", driver: "量子通信新规", notFound: false, news: [] });
});

test("an unclear item must cite at least one event", () => {
  const evidence = evidenceOf();
  const bare = good(evidence);
  bare.unclear = [{ text: "说不清", events: [] }];
  refused(() => validateAnswer(bare, evidence), "REFERENCE", /事件/);
  delete bare.unclear[0].events;
  refused(() => validateAnswer(bare, evidence), "REFERENCE", /事件/);
  bare.unclear[0].events = [ev(evidence, BIG, "gainTop")];
  assert.ok(validateAnswer(bare, evidence));
});

test("resolveAnswer needs the evidence with its hidden maps", () => {
  const evidence = evidenceOf();
  const answer = validateAnswer(good(evidence), evidence);
  for (const bad of [JSON.parse(JSON.stringify(evidence)), structuredClone(evidence), null]) {
    assert.throws(() => resolveAnswer(answer, bad), (error) => error instanceof TypeError && /buildAnswerEvidence/.test(error.message));
  }
});

test("a sentence copied from the format example is refused", () => {
  const evidence = evidenceOf();
  for (const put of [
    (a) => { a.conclusion = EXAMPLE_TEXT; },
    (a) => { a.stocks[0].basis[0].text = EXAMPLE_TEXT; },
    (a) => { a.stocks[3].watch = EXAMPLE_TEXT; },
    (a) => { a.catalysts[0].text = EXAMPLE_TEXT; },
  ]) {
    const answer = good(evidence);
    put(answer);
    refused(() => validateAnswer(answer, evidence), "TEXT", /格式示例/);
  }
});

test("the stock of an example that is not on this line cannot be named", () => {
  const evidence = evidenceOf();
  const example = { date: "2026-12-10", identity: "跟风", why: "没带出别人" };
  evidence.examples = [{ id: "x1", stock: null, name: "首开股份", ...example }, { id: "x2", stock: "s1", name: "电科网安", ...example }];
  assert.ok(validateAnswer(good(evidence), evidence), "one on the line can");
  const named = good(evidence);
  named.stocks[3].watch = "像首开股份那样再看";
  refused(() => validateAnswer(named, evidence), "TEXT", /首开股份/);
});

const TAUGHT = [
  { id: "example-a", symbol: HELPER, name: "吉大正元", day: "2026-12-09", identity: "跟风", why: "只靠持股 7.92% 沾边，没带出别人" },
  { id: "example-b", symbol: "sh600376", name: "首开股份", day: "2026-12-10", identity: "跟风", why: "没带出别人" },
  { id: "example-c", symbol: CATCH, name: "东信和平", day: "2026-12-10", identity: "补涨龙", why: "总龙断板后接上的" },
];
const RULES = [{ id: "rule-a", text: "先比身位，身位高的是龙头。" }, { id: "rule-b", text: "只靠参股沾边的不算龙头。" }];
// Evidence that asks for the lessons of x1 and x2; x3 is shown only.
const lessonEvidence = (over = {}) => evidenceOf({ examples: TAUGHT, rules: RULES, lessonsFor: ["example-a", "example-b"], ...over });
const lessonsOf = () => [
  { example: "x1", rule: "只靠持股沾边、没带出跟风涨停的，判跟风。", same: null, against: { r1: true, r2: false } },
  { example: "x2", rule: null, same: null, against: { r1: false, r2: false } },
];
const withLessons = (evidence, change = () => {}) => {
  const answer = { ...good(evidence), lessons: lessonsOf() };
  change(answer.lessons, answer);
  return answer;
};

test("lessons are asked for only when an example lacks one", () => {
  const plain = evidenceOf({ examples: TAUGHT, rules: RULES });
  assert.equal(answerHintOf(plain), ANSWER_HINT);
  assert.equal(answerHintOf({ ...plain, lessons: [] }), ANSWER_HINT);
  assert.equal(Object.hasOwn(validateAnswer(good(plain), plain), "lessons"), false);
  refused(() => validateAnswer({ ...good(plain), lessons: [] }, plain), "SCHEMA", /lessons/);
  refused(() => validateAnswer(withLessons(plain), plain), "SCHEMA", /lessons/);

  const asked = lessonEvidence();
  assert.deepEqual(asked.lessons, ["x1", "x2"]);
  const hint = answerHintOf(asked);
  assert.ok(hint.startsWith(ANSWER_HINT));
  assert.ok(hint.endsWith(`${LESSON_HINT}\n要写的例子：x1、x2。`));
  assert.deepEqual(validateAnswer(withLessons(asked), asked).lessons, lessonsOf());
  // What is kept of the answer itself has no such column.
  const answer = validateAnswer(withLessons(asked), asked);
  assert.equal(Object.hasOwn(resolveAnswer(answer, asked), "lessons"), false);
  // A cleaned answer passes again, as the runner's second check needs.
  assert.deepEqual(validateAnswer(answer, asked), answer);
});

test("the lesson hint is the text that was tried, word for word", () => {
  assert.equal(LESSON_HINT, "另外在回答 JSON 的最外层多交一栏 lessons，下面点名的每个例子写一行：{\"example\":\"x1\",\"rule\":\"……\"或null,\"same\":\"r1\"或null,\"against\":{\"r1\":false,\"r2\":true}}。rule：把那个例子的“因为什么”写成一条以后都能用的规矩，说清遇到什么情形、判成什么；不写股票名、公司名和题材名；所有者没说过的条件不要添；60 个字以内。原因只说得到这一只票、推不到别的票上，就写 null。same：rules 里已经有一条说的是同一件事，就写它的编号，没有就写 null。against：rules 里每一条都要答，一条也不能漏：照字面跟这条对不上（照那条判会得出不同的身份）写 true，对得上或者不相干写 false；没有 rules 就写 {}。");
});

test("each named example gets exactly one line", () => {
  const evidence = lessonEvidence();
  const check = (change, category, pattern) => refused(() => validateAnswer(withLessons(evidence, change), evidence), category, pattern);
  check((_, answer) => { delete answer.lessons; }, "SCHEMA", /lessons.*x1、x2/);
  check((lessons) => { lessons.pop(); }, "SCHEMA", /x2/);
  check((lessons) => { lessons.push(copy(lessons[0])); }, "SCHEMA", /x1/);
  check((lessons) => { lessons[1].example = "x1"; }, "SCHEMA", /x1/);
  check((lessons) => { lessons.push({ ...lessons[1], example: "x3" }); }, "REFERENCE", /x3/);
  check((lessons) => { lessons[1].example = "x9"; }, "REFERENCE", /x9/);
  check((lessons) => { lessons[0].note = "多的"; }, "SCHEMA", /note/);
  check((lessons) => { lessons[0] = null; }, "SCHEMA");
});

test("a rule holds no stock name of the evidence", () => {
  const evidence = lessonEvidence();
  // On the table, outside the judgment on the table, an event's `of`, off the list in a fact, an example off the line.
  for (const name of ["电科网安", "中兴通讯", "观察甲", "神州信息", "首开股份"]) {
    refused(() => validateAnswer(withLessons(evidence, (lessons) => { lessons[0].rule = `像${name}这样只靠持股沾边的，判跟风。`; }), evidence), "TEXT", new RegExp(`x1.*${name}`));
  }
  // An example's name counts even where the table calls the stock something else by now.
  const renamed = lessonEvidence({ examples: [{ ...TAUGHT[0], name: "吉大旧名" }, TAUGHT[1]] });
  refused(() => validateAnswer(withLessons(renamed, (lessons) => { lessons[0].rule = "像吉大旧名这样的，判跟风。"; }), renamed), "TEXT", /吉大旧名/);
});

test("a rule's digits come from that example's why", () => {
  const evidence = lessonEvidence();
  const put = (at, rule) => () => validateAnswer(withLessons(evidence, (lessons) => { lessons[at].rule = rule; }), evidence);
  assert.ok(put(0, "只靠持股 7.92% 沾边的，判跟风。")());
  refused(put(0, "持股不到 20% 的，判跟风。"), "TEXT", /x1.*20.*why/);
  refused(put(1, "只靠持股 7.92% 沾边的，判跟风。"), "TEXT", /x2/);
});

test("a rule is null or 1 to 120 characters, with no paragraph number and no link", () => {
  const evidence = lessonEvidence({ examples: [{ ...TAUGHT[0], why: "见 P0773" }, TAUGHT[1]] });
  const put = (rule) => () => validateAnswer(withLessons(evidence, (lessons) => { lessons[0].rule = rule; }), evidence);
  assert.equal(put(null)().lessons[0].rule, null);
  assert.equal(put(` ${"字".repeat(120)} `)().lessons[0].rule, "字".repeat(120));
  for (const bad of ["", "  ", "字".repeat(121), undefined, 7]) refused(put(bad), "SCHEMA", /x1.*null.*120/);
  refused(put("没带出别人的，判跟风（P0773）。"), "TEXT", /x1.*段落号/);
  refused(put("没带出别人的，判跟风，见 www.example.com"), "TEXT", /链接/);
  refused(put(EXAMPLE_TEXT), "TEXT", /格式示例/);
});

test("same and against name real rules", () => {
  const evidence = lessonEvidence();
  const put = (over, given = evidence) => () => validateAnswer(withLessons(given, (lessons) => { Object.assign(lessons[0], over); }), given);
  // An old rule that says the same may still be answered with others that contradict.
  assert.equal(put({ same: "r2", against: { r1: true, r2: false } })().lessons[0].same, "r2");
  refused(put({ same: "r9" }), "REFERENCE", /x1.*r9/);
  for (const same of [undefined, "", 3, ["r1"]]) refused(put({ same }), same === "" ? "REFERENCE" : "SCHEMA", /x1.*same/);
  // With no rules given there is nothing to point at.
  const bare = lessonEvidence({ rules: [] });
  const none = (over) => () => validateAnswer(withLessons(bare, (lessons) => { for (const row of lessons) row.against = {}; Object.assign(lessons[0], over); }), bare);
  assert.deepEqual(none({})().lessons[0].against, {});
  refused(none({ same: "r1" }), "REFERENCE", /r1/);
  refused(none({ against: { r1: false } }), "REFERENCE", /x1.*r1.*\{\}/);
  refused(none({ against: [] }), "SCHEMA", /x1.*against.*\{\}/);
});

test("against answers every rule with true or false", () => {
  const rules = [...RULES, { id: "rule-c", text: "断板的不算。" }];
  const evidence = lessonEvidence({ rules });
  const put = (against) => () => validateAnswer(withLessons(evidence, (lessons) => {
    lessons[0].against = against;
    lessons[1].against = { r1: false, r2: false, r3: false };
  }), evidence);
  assert.deepEqual(put({ r1: false, r2: false, r3: false })().lessons[0].against, { r1: false, r2: false, r3: false });
  // Every one left out is named at once, and none that was answered.
  refused(put({ r2: true }), "SCHEMA", /x1.*against.*r1、r3/);
  refused(put({}), "SCHEMA", /r1、r2、r3/);
  refused(put({ r1: true, r2: false, r3: false, r9: true, "rule-a": true }), "REFERENCE", /x1.*r9、rule-a/);
  refused(put({ r1: "true", r2: false, r3: null }), "SCHEMA", /x1.*r1、r3 的值只能写 true 或 false，不加引号。$/);
  // The old shape, a list of ids, and anything else that is no object: told what to write.
  for (const old of [[], ["r1"], undefined, null, "r1", true]) refused(put(old), "SCHEMA", /x1.*against.*r1、r2、r3.*true.*false/);
  // Stored in the order the rules were given, whatever order they were answered in.
  const answer = put({ r3: true, r2: false, r1: true })();
  assert.deepEqual(Object.keys(answer.lessons[0].against), ["r1", "r2", "r3"]);
  assert.deepEqual(resolveLessons(answer, evidence).map((lesson) => lesson.against), [["rule-a", "rule-c"], []]);
});

test("resolveLessons gives the lasting ids", () => {
  const evidence = lessonEvidence();
  const answer = validateAnswer(withLessons(evidence, (lessons) => { Object.assign(lessons[1], { rule: "没带出别人的，判跟风。", same: "r2" }); }), evidence);
  assert.deepEqual(resolveLessons(answer, evidence), [
    { exampleId: "example-a", text: "只靠持股沾边、没带出跟风涨停的，判跟风。", same: null, against: ["rule-a"] },
    { exampleId: "example-b", text: "没带出别人的，判跟风。", same: "rule-b", against: [] },
  ]);
  const plain = evidenceOf();
  assert.deepEqual(resolveLessons(validateAnswer(good(plain), plain), plain), []);
  assert.throws(() => resolveLessons(answer, copy(evidence)), (error) => error instanceof TypeError && /buildAnswerEvidence/.test(error.message));
});

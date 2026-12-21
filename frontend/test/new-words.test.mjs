import test from "node:test";
import assert from "node:assert/strict";
import { appears, bodyWords, destinationOf, findNewWords, headWords, newWordsView, RULE_VERSION } from "../new-words.mjs";
import { foldLedger } from "../line-ledger.mjs";
import { normalizeReason } from "../kpl-reasons.mjs";

// A kpl row as kplDayOf gives it, from one reason text.
const kpl = (code, name, reason) => {
  const main = normalizeReason(reason);
  const at = main.search(/;/);
  return { code, name, bj: /^(4|8|92)/.test(code), versions: [main], main, head: at < 0 ? main : main.slice(0, at), body: at < 0 ? "" : main.slice(at + 1) };
};
// A Tonghuashun row: the whole reason is its head.
const ths = (code, name, reason, streak = 1, firstSeal = 93000) =>
  ({ code, name, bj: /^(4|8|92)/.test(code), versions: [reason], main: reason, head: reason, body: "", streak, firstSeal });
const full = (texts = []) => ({ days: 20, texts });
const run = (today, { kplTexts = [], thsTexts = [], total, generic, earlier, kplDays = 20, thsDays = 20 } = {}) =>
  findNewWords({
    date: "2026-12-16",
    today: { kpl: today.kpl ?? [], ths: today.ths ?? [] },
    history: { kpl: { days: kplDays, texts: kplTexts }, ths: { days: thsDays, texts: thsTexts } },
    total: total ?? Math.max(today.kpl?.length ?? 0, today.ths?.length ?? 0),
    generic, earlier,
  });
const words = (result) => result.words.map((entry) => entry.word);

test("head words: split on +, brackets off, 概念 off the tail; a bracketed XX概念 and English inside count", () => {
  assert.deepEqual(headWords("智能驾驶+汽车整车+摩托车"), ["智能驾驶", "汽车整车", "摩托车"]);
  assert.deepEqual(headWords("参股考拉悠然(JEPA概念)+算力调度"), ["参股考拉悠然", "JEPA", "算力调度"]);
  assert.deepEqual(headWords("DeepSeek概念+端侧AI(智能音箱)"), ["DeepSeek", "端侧AI"]);
});

test("body words: whole hyphenated English words, two capitals or a capital and a digit; XX概念", () => {
  const words = bodyWords("据报道,AEC-Q100认证……WA-JEPA架构;LeCun称C919……Gemini 5Hz……属于虚拟人概念,相关概念");
  assert.ok(words.includes("AEC-Q100"));
  assert.ok(words.includes("WA-JEPA"));
  assert.ok(words.includes("LeCun"));
  assert.ok(words.includes("C919"));
  assert.ok(words.includes("虚拟人"));
  for (const no of ["Q100", "WA", "Gemini", "Hz", "相关"]) assert.ok(!words.includes(no), no);
});

test("seen: English by whole word with the hyphen a break, Han by containing", () => {
  assert.equal(appears("JEPA", "推出 WA-JEPA 架构"), true);
  assert.equal(appears("MATCH", "MATCHING 技术"), false);
  assert.equal(appears("jepa", "JEPA"), true);
  assert.equal(appears("稀土永磁", "稀土+有色"), false);
  assert.equal(appears("稀土", "稀土永磁"), true);
});

test("12-16: JEPA from three kpl bodies is new, LeCun goes with it, WA alone is not a word", () => {
  const body = (extra) => `物理AI+数据安全;据报道,LeCun团队的联合嵌入预测架构(JEPA)……${extra}`;
  const result = run({
    kpl: [kpl("002050", "千里科技", body("WA-JEPA")), kpl("300608", "思特奇", body("")), kpl("000856", "天奇股份", body(""))],
    ths: [ths("002050", "千里科技", "智能驾驶+汽车整车")],
  }, { kplTexts: ["物理AI+数据安全;老文字"], thsTexts: ["智能驾驶+汽车整车"] });
  assert.equal(result.version, RULE_VERSION);
  assert.deepEqual(words(result), ["JEPA"]);
  const [jepa] = result.words;
  assert.deepEqual(jepa.merged, ["LeCun"]);
  assert.equal(jepa.holders.length, 3);
  assert.equal(jepa.kpl, 3);
  assert.equal(jepa.ths, 0);
  assert.deepEqual(jepa.holders.map((h) => h.from), [["kpl"], ["kpl"], ["kpl"]]);
  assert.match(jepa.holders[0].quote, /JEPA/);
});

test("a word in any version of the last 20 days, in either source, is not new", () => {
  const today = { kpl: [kpl("1", "甲", "X;JEPA 架构"), kpl("2", "乙", "X;JEPA 架构")] };
  assert.deepEqual(words(run(today, { kplTexts: ["Y;推出 WA-JEPA"] })), []);
  assert.deepEqual(words(run(today, { thsTexts: ["参股考拉悠然(JEPA概念)"] })), []);
});

test("not counted: company matters, the ledger's generic tags, units and stock names", () => {
  const two = (head) => ({ ths: [ths("600001", "甲", head), ths("600002", "乙", head)] });
  assert.deepEqual(words(run(two("股份回购+政府补助+国资"))), []);
  assert.deepEqual(words(run(two("超卖反弹"), { generic: ["超卖反弹"] })), []);
  assert.deepEqual(words(run({ kpl: [kpl("600001", "甲", "X;AI 和 IPO 以及 GW 与 Q3"), kpl("600002", "乙", "X;AI 和 IPO 以及 GW 与 Q3")] })), []);
  assert.deepEqual(words(run({ ths: [ths("000100", "TCL科技", "TCL+面板"), ths("600002", "乙", "TCL+面板")] }, { thsTexts: ["面板"] })), []);
});

test("threshold: two stocks report, one does not; with 150 limit-ups two do not and three do; Beijing alone never", () => {
  const rows = (n, prefix = "6000") => Array.from({ length: n }, (_, i) => ths(`${prefix}${String(i + 10)}`, `股${i}`, "供销社"));
  assert.deepEqual(words(run({ ths: rows(2) })), ["供销社"]);
  assert.deepEqual(words(run({ ths: rows(1) })), []);
  assert.deepEqual(words(run({ ths: rows(2) }, { total: 150 })), []);
  assert.deepEqual(words(run({ ths: rows(3) }, { total: 150 })), ["供销社"]);
  assert.deepEqual(words(run({ ths: rows(3, "9200") })), []);
});

test("merged: words held by the same stocks are one entry; the most held names it, then a head word, then the shorter", () => {
  const result = run({
    kpl: [kpl("000001", "博云新材", "大飞机;C919 交付"), kpl("000002", "爱乐达", "大飞机;C919 交付"), kpl("000003", "航发科技", "大飞机+航空发动机;C919 交付")],
  }, { kplTexts: ["航空发动机"] });
  assert.deepEqual(words(result), ["大飞机"]);
  assert.deepEqual(result.words[0].merged, ["C919"]);
  assert.equal(result.words[0].holders.length, 3);
});

test("entries are sorted by holders, then the highest streak, then the earliest first seal", () => {
  const result = run({
    ths: [ths("600001", "甲", "香精", 1), ths("600002", "乙", "香精", 1), ths("600003", "丙", "卷烟纸", 3), ths("600004", "丁", "卷烟纸", 1),
      ths("600005", "戊", "虚拟人", 1), ths("600006", "己", "虚拟人", 1), ths("600007", "庚", "虚拟人", 1)],
  });
  assert.deepEqual(words(result), ["虚拟人", "卷烟纸", "香精"]);
});

test("regular: a Tonghuashun tag that is the word itself on three stocks is marked", () => {
  const result = run({ ths: [ths("600001", "甲", "氟化工+X1"), ths("600002", "乙", "氟化工"), ths("600003", "丙", "氟化工+X3")] });
  assert.equal(result.words[0].regular, true);
  assert.equal(run({ ths: [ths("600001", "甲", "氟化工"), ths("600002", "乙", "氟化工")] }).words[0].regular, false);
});

test("short history: a source with 12 days is not used for words, and says so; both short report nothing", () => {
  const today = { kpl: [kpl("600001", "甲", "虚拟人;x"), kpl("600002", "乙", "虚拟人;x")], ths: [ths("600003", "丙", "香精"), ths("600004", "丁", "香精")] };
  const short = run(today, { kplDays: 12 });
  assert.deepEqual(words(short), ["香精"]);
  assert.equal(short.sources.kpl.used, false);
  assert.equal(short.sources.kpl.why, "history");
  assert.equal(short.sources.kpl.historyDays, 12);
  const none = run(today, { kplDays: 12, thsDays: 3 });
  assert.deepEqual(none.words, []);
  assert.equal(none.reason, "history");
});

test("a source with nothing today is not used and says it was down", () => {
  const result = findNewWords({ date: "2026-12-16", today: { kpl: null, ths: [ths("600001", "甲", "香精"), ths("600002", "乙", "香精")] },
    history: { kpl: full(), ths: full() }, total: 2 });
  assert.equal(result.sources.kpl.why, "down");
  assert.deepEqual(words(result), ["香精"]);
});

test("reported on an earlier day: listed again with today's counts by source, not as new", () => {
  const result = findNewWords({
    date: "2026-12-17",
    today: { kpl: [kpl("300608", "思特奇", "物理AI;JEPA 架构"), kpl("002050", "千里科技", "X;JEPA"), kpl("600201", "生物股份", "Y;JEPA")],
      ths: [ths("300608", "思特奇", "参股考拉悠然(JEPA概念)"), ths("002050", "千里科技", "JEPA+智能驾驶")] },
    history: { kpl: full(["物理AI;联合嵌入预测架构(JEPA)"]), ths: full() },
    total: 3,
    earlier: [{ date: "2026-12-16", word: "JEPA", merged: ["LeCun"] }],
  });
  assert.deepEqual(result.words, []);
  assert.equal(result.earlier.length, 1);
  assert.equal(result.earlier[0].word, "JEPA");
  assert.equal(result.earlier[0].kpl, 3);
  assert.equal(result.earlier[0].ths, 2);
});

// ---- where an entry stands, read against the list and the ledger ----

const entry = (word, extra = {}) => ({ word, merged: [], holders: [], kpl: 2, ths: 0, regular: false, ...extra });
const at = "2026-12-16T12:00:00.000Z";
const ledger = (records) => foldLedger(records.map((r, i) => ({ v: 1, id: `r${i}`, at, by: "model", ...r })));

test("destination: listed, by a theme's name or keywords either way round", () => {
  const themes = [{ id: "jepa", name: "JEPA", reasonWords: ["JEPA"] }, { id: "hand", name: "机器人", reasonWords: ["灵巧手"] }];
  assert.deepEqual(destinationOf(entry("JEPA"), { themes, state: ledger([]) }), { kind: "listed", name: "JEPA" });
  assert.deepEqual(destinationOf(entry("灵巧手模组"), { themes, state: ledger([]) }), { kind: "listed", name: "机器人" });
});

test("destination: a line its tag is bound to; an owner's undo; the regular candidates; the likely; waiting", () => {
  const state = ledger([
    { kind: "line.create", line: { id: "L1", name: "大飞机", catalyst: "" } },
    { kind: "tag.bind", tag: "大飞机", lineId: "L1", lineName: "大飞机", before: { lineId: null, lineName: null, generic: false } },
    { kind: "tag.bind", tag: "商业航天", lineId: "L1", lineName: "大飞机", before: { lineId: null, lineName: null, generic: false } },
  ]);
  assert.deepEqual(destinationOf(entry("大飞机"), { themes: [], state }), { kind: "line", name: "大飞机" });
  assert.equal(destinationOf(entry("氟化工", { regular: true }), { themes: [], state }).kind, "regular");
  const holders = [{ code: "1", tags: ["商业航天"] }, { code: "2", tags: ["商业航天"] }, { code: "3", tags: [] }];
  assert.deepEqual(destinationOf(entry("C919", { holders }), { themes: [], state }), { kind: "likely", name: "大飞机" });
  assert.deepEqual(destinationOf(entry("香精"), { themes: [], state }), { kind: "waiting" });
  const fixed = { ...state, fixed: new Set(["香精"]) };
  assert.deepEqual(destinationOf(entry("香精"), { themes: [], state: fixed }), { kind: "fixed" });
});

// ---- the page's lines ----

const record = (result, extra = {}) => ({ v: 1, kind: "run", at: "2026-12-16T12:10:00.000Z", date: "2026-12-16", slot: "preclose", kplAt: "2026-12-16T12:10:00.000Z", kplOk: true, kplError: null, version: "v1", total: 33, result, ...extra });

test("the view: header, one entry with counts, the time, a quote marked unverified, and where it stands", () => {
  const result = {
    version: "v1", sources: { kpl: { used: true, stocks: 33, historyDays: 20 }, ths: { used: true, stocks: 33, historyDays: 20 } },
    words: [entry("JEPA", { merged: ["LeCun"], kpl: 3, ths: 0, holders: [
      { code: "002050", name: "千里科技", from: ["kpl"], quote: "物理AI;……JEPA……" },
      { code: "300608", name: "思特奇", from: ["kpl"], quote: "物理AI+数据安全;……联合嵌入预测架构(JEPA)……" },
      { code: "000856", name: "天奇股份", from: ["kpl"], quote: null }] })],
    earlier: [],
  };
  const view = newWordsView(record(result), { themes: [], state: ledger([]) });
  assert.equal(view.header, "盘后新词（前 20 个交易日两个口径的涨停原因里都没出现过、今天至少 2 家带着）：");
  assert.equal(view.items[0].title, "JEPA（也写作 LeCun）：3 家——千里科技、思特奇、天奇股份");
  assert.equal(view.items[0].lines[0], "开盘啦口径 3 家、同花顺口径 0 家（20:10 取的）");
  assert.match(view.items[0].lines[1], /^原因摘一句：千里科技“物理AI;……JEPA……”（别人写的，没核实）$/);
  assert.match(view.items[0].lines.at(-1), /^去向：/);
});

test("the view: no kpl today says so first; more than 8 entries are folded", () => {
  const many = Array.from({ length: 10 }, (_, i) => entry(`词${i}`, { holders: [{ code: "1", name: "甲", from: ["ths"] }] }));
  const result = { version: "v1", sources: { kpl: { used: false, why: "down", stocks: null, historyDays: 20 }, ths: { used: true, stocks: 40, historyDays: 20 } }, words: many, earlier: [] };
  const view = newWordsView(record(result, { kplOk: false, kplError: "zzshare 没回应，冷却到 20:40" }), { themes: [], state: ledger([]) });
  assert.equal(view.notes[0], "开盘啦口径今天没取到（zzshare 没回应，冷却到 20:40），下面只按同花顺口径认的。");
  assert.equal(view.items.length, 8);
  assert.equal(view.more, "另有 2 个");
});

test("the view: a short kpl history, and earlier words with where they stand", () => {
  const result = { version: "v1", sources: { kpl: { used: false, why: "history", stocks: 30, historyDays: 12 }, ths: { used: true, stocks: 40, historyDays: 20 } },
    words: [], earlier: [{ word: "JEPA", date: "2026-12-16", kpl: 3, ths: 2 }] };
  const view = newWordsView(record(result, { date: "2026-12-17" }), { themes: [{ id: "jepa", name: "JEPA", reasonWords: ["JEPA"] }], state: ledger([]) });
  assert.equal(view.notes[0], "开盘啦口径的历史还在补（12/20 天），下面只按同花顺口径认的。");
  assert.equal(view.empty, "今天没有新词。");
  assert.deepEqual(view.earlier, ["前几天报过：JEPA 今天开盘啦口径 3 家、同花顺口径 2 家，已在名单（题材 JEPA）"]);
});

test("the quote is the head and the clause that mentions the word, from the comma before it to the end of its sentence", () => {
  const body = "据2026年12月14日报道,12月13日晚,博士生发文称,自己已经彻底攻克了联合嵌入预测架构(JEPA),并将开源相关成果。\n\n1. 物理AI:很长的依据";
  const result = run({ kpl: [kpl("600001", "甲", `物理AI;${body}`), kpl("600002", "乙", `物理AI;${body}`)] }, { kplTexts: ["物理AI 数据安全"] });
  const jepa = result.words.find((entry) => entry.word === "JEPA");
  assert.equal(jepa.holders[0].quote, "物理AI;……自己已经彻底攻克了联合嵌入预测架构(JEPA),并将开源相关成果。");
});

test("a source with no stock today is not used, and says it came back empty", () => {
  const result = run({ kpl: [], ths: [ths("600001", "甲", "香精"), ths("600002", "乙", "香精")] });
  assert.equal(result.sources.kpl.used, false);
  assert.equal(result.sources.kpl.why, "empty");
  const view = newWordsView({ result, kplAt: null, kplOk: true }, {});
  assert.equal(view.notes[0], "开盘啦口径今天取回来没有当天的涨停原因，下面只按同花顺口径认的。");
});

test("one source down and the other short is worded as it is", () => {
  const result = findNewWords({ date: "2026-12-16", today: { kpl: null, ths: [ths("600001", "甲", "香精")] }, history: { kpl: full(), ths: { days: 5, texts: [] } }, total: 1 });
  const view = newWordsView({ result, kplOk: false, kplError: "zzshare 15:40 没回应" }, {});
  assert.equal(view.notes[0], "开盘啦口径今天没取到（zzshare 15:40 没回应），同花顺口径的历史不够（5/20 天），认不了新词。");
});

test("the quote finds an English word as a whole word", () => {
  const body = "MATCHING 技术很早就有,今年的 MATCH 法案引发关注。";
  const result = run({ kpl: [kpl("600001", "甲", `跨境;${body}`), kpl("600002", "乙", `跨境;${body}`)] }, { kplTexts: ["跨境 技术"] });
  assert.equal(result.words.find((e) => e.word === "MATCH").holders[0].quote, "跨境;……今年的 MATCH 法案引发关注。");
});

test("a holder known only by code on one side takes its name from the other", () => {
  const result = run({ kpl: [kpl("601777", "千里科技", "X;JEPA")], ths: [ths("601777", "601777", "JEPA"), ths("300608", "思特奇", "JEPA")] });
  assert.deepEqual(result.words[0].holders.map((h) => h.name).sort(), ["千里科技", "思特奇"].sort());
});

// ---- 第二段：去向的说法、行情栏那一行 ----
import { newWordsLine } from "../new-words.mjs";

const holdersOf = (n) => Array.from({ length: n }, (_, i) => ({ code: `60000${i}`, name: `股${i}`, from: ["kpl"], quote: null }));
const fiveWords = () => ({ version: "v1", sources: { kpl: { used: true, historyDays: 20 }, ths: { used: true, historyDays: 20 } },
  words: ["JEPA", "香精", "卷烟纸", "MATCH", "虚拟人"].map((word) => entry(word, { holders: holdersOf(3), kpl: 3 })), earlier: [] });
const placeOf = (view, i) => view.items[i].lines.at(-1);

test("where a word goes, before and after the closing round, and past the three a day", () => {
  const before = newWordsView(record(fiveWords()), { themes: [], state: ledger([]), due: "20:30", handed: false });
  assert.equal(placeOf(before, 0), "去向：等 20:30 定稿那一轮交模型认");
  assert.equal(placeOf(before, 3), "去向：今天交不下（一天最多交模型 3 个），之后两个交易日再交");
  const after = newWordsView(record(fiveWords()), { themes: [], state: ledger([]), due: "20:30", handed: true });
  assert.equal(placeOf(after, 1), "去向：交给模型了，还没认出去向（那一轮没成的会再试，被上限挡住的之后两个交易日再交）");
  const state = ledger([
    { kind: "line.create", line: { id: "lj", name: "JEPA·世界模型" }, origin: { kind: "newWord", word: "JEPA", record: "w1" } },
    { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word", origin: { kind: "newWord", word: "JEPA", record: "w1" } },
    { kind: "line.create", line: { id: "lx", name: "消费" } },
    { kind: "tag.bind", tag: "香精", lineId: "lx", origin: { kind: "newWord", word: "香精", record: "w1" } },
    { kind: "tag.generic", tag: "卷烟纸", origin: { kind: "newWord", word: "卷烟纸", record: "w1" } },
  ]);
  const origins = new Map([["jepa", { created: true }], ["香精", { created: false }]]);
  const named = newWordsView(record(fiveWords()), { themes: [], state, origins, due: "20:30", handed: true });
  assert.deepEqual([0, 1, 2].map((i) => placeOf(named, i)), ["去向：模型认成新线 JEPA·世界模型，还没到主线档，先不建题材", "去向：模型接到线 消费", "去向：模型判成泛标签，不成线"]);
  // The two after the three named ones now fit in the three.
  assert.equal(placeOf(named, 3), "去向：交给模型了，还没认出去向（那一轮没成的会再试，被上限挡住的之后两个交易日再交）");
  // The market line's half sentence.
  assert.equal(newWordsLine(record(fiveWords()), { themes: [], state: ledger([]), due: "20:30", handed: false }),
    "盘后新词：JEPA（3 家，等 20:30 模型认）、香精（3 家，等 20:30 模型认）、卷烟纸（3 家，等 20:30 模型认）等 5 个");
  assert.equal(newWordsLine(record(fiveWords()), { themes: [], state, origins, handed: true }), "盘后新词：JEPA → 新线 JEPA·世界模型、香精 → 线 消费、卷烟纸 → 泛标签等 5 个");
  assert.equal(newWordsLine(record({ ...fiveWords(), words: fiveWords().words.slice(0, 1) }), { themes: [{ id: "j", name: "JEPA", reasonWords: ["JEPA"] }], state: ledger([]) }), "盘后新词：JEPA 已在名单");
  assert.equal(newWordsLine(record({ ...fiveWords(), words: [] }), {}), null);
  assert.equal(newWordsLine(null, {}), null);
});

// ---- 第三段：到了主线档建成了、放不下（2026-12-18 起新词的线也等到主线档才建题材） ----

test("a word whose new line got its theme at the main tier, and one whose theme found no room there with the two to delete", () => {
  const state = ledger([
    { kind: "line.create", line: { id: "lj", name: "JEPA·世界模型" }, origin: { kind: "newWord", word: "JEPA", record: "w1" } },
    { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word", origin: { kind: "newWord", word: "JEPA", record: "w1" } },
  ]);
  const one = { ...fiveWords(), words: fiveWords().words.slice(0, 1) };
  const built = { themes: [{ id: "line-lj", name: "JEPA·世界模型", reasonWords: ["JEPA"] }], state, handed: true,
    origins: new Map([["jepa", { created: true, theme: { id: "line-lj", name: "JEPA·世界模型" } }]]) };
  assert.equal(placeOf(newWordsView(record(one), built), 0), "去向：模型认成新线，到了主线档加了题材 JEPA·世界模型");
  assert.equal(newWordsView(record(one), built).items[0].spare, undefined);
  assert.equal(newWordsLine(record(one), built), "盘后新词：JEPA → 新线 JEPA·世界模型，加了题材");
  const spare = [{ themeId: "auto-c", name: "租", last: null }, { themeId: "auto-a", name: "光", last: "2026-12-10" }];
  const full = { themes: [], state, handed: true, spare,
    origins: new Map([["jepa", { created: true, noRoom: "题材最多 16 个，先删掉一个再加。" }]]) };
  const view = newWordsView(record(one), full);
  assert.deepEqual(view.items[0].lines.slice(-2), [
    "去向：模型认成新线 JEPA·世界模型，到了主线档；名单放不下（题材最多 16 个，先删掉一个再加。），没加题材。删一个题材，这条线还在主线档时会补建",
    "最久没涨停的 agent 题材：租（日线本里没见过涨停）、光（12-10 以后没涨停）",
  ]);
  assert.deepEqual(view.items[0].spare, spare);
  assert.equal(newWordsLine(record(one), full), "盘后新词：JEPA → 新线 JEPA·世界模型（放不下；可删 租、光，在复盘栏点）");
  // No spare given: said without them.
  assert.equal(newWordsLine(record(one), { ...full, spare: [] }), "盘后新词：JEPA → 新线 JEPA·世界模型（放不下）");
});

test("a word whose line was merged away before its theme found room says it will not be made, with no 删", () => {
  const state = ledger([
    { kind: "line.create", line: { id: "lj", name: "JEPA·世界模型" }, origin: { kind: "newWord", word: "JEPA", record: "w1" } },
    { kind: "tag.bind", tag: "JEPA", lineId: "lj", match: "word", origin: { kind: "newWord", word: "JEPA", record: "w1" } },
  ]);
  const one = { ...fiveWords(), words: fiveWords().words.slice(0, 1) };
  const context = { themes: [], state, handed: true, spare: [{ themeId: "a", name: "光", last: null }],
    origins: new Map([["jepa", { created: true, missed: "题材最多 16 个，先删掉一个再加。" }]]) };
  const view = newWordsView(record(one), context);
  assert.deepEqual(view.items[0].lines, ["去向：模型认成新线 JEPA·世界模型；名单放不下（题材最多 16 个，先删掉一个再加。），没加题材；这条线后来并进了别的线，不再补建"]);
  assert.equal(view.items[0].spare, undefined);
  assert.equal(newWordsLine(record(one), context), "盘后新词：JEPA → 新线 JEPA·世界模型（放不下，没加题材）");
});

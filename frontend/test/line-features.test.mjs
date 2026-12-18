import test from "node:test";
import assert from "node:assert/strict";
import { FEATURE_KINDS, featuresOf } from "../line-features.mjs";
import { tagKey } from "../line-ledger.mjs";

// The quantum line of 12-14, made by hand: 电科网安 (A) the owner's 总龙,
// 格尔软件 (B) the model's 前龙头, 吉大正元 (C) 助攻, 东信和平 (D) 补涨龙;
// E…L the back row. Dates: 11-02..11-04 an older round, five quiet days,
// then this round from 12-03.
const A = "sz002268", B = "sh603232", C = "sz003029", D = "sz002017";
const NAMES = { [A]: "电科网安", [B]: "格尔软件", [C]: "吉大正元", [D]: "东信和平", E: "后排一", F: "后排二", G: "后排三", H: "后排四", I: "后排五", J: "后排六", K: "后排七", L: "后排八", O: "旧龙" };
const up = (symbol, s = 1, f = 93000, r = "量子科技") => [symbol, { s, b: 0, f, l: f, t: "换手板", n: NAMES[symbol] ?? null, r }];
const rec = (ups, { broken = [], down = [], totals = { up: 60, broken: 10, down: 5 }, truncated = false } = {}) =>
  ({ up: Object.fromEntries(ups), broken, down, totals, truncated, reasons: true });
const quiet = () => rec([]);

const DATES = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11",
  "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
const older = Array.from({ length: 10 }, (_, i) => up(`O${i}`, 1));
function records() {
  return new Map([
    ["2026-11-02", rec(older)], ["2026-11-03", rec([up("O", 2)])], ["2026-11-04", rec([up("O", 3)])],
    ["2026-11-05", quiet()], ["2026-11-06", quiet()], ["2026-11-09", quiet()], ["2026-11-10", quiet()], ["2026-11-11", quiet()],
    ["2026-12-03", rec([up(A, 1, 143500), up(B, 1, 93200)])],
    ["2026-12-04", rec([up(A, 2), up(B, 2)])],
    ["2026-12-07", rec([up(A, 3), up(B, 3), up("E", 1), up("F", 1)])],
    ["2026-12-08", rec([up(A, 4, 142000), up("E", 2), up("G", 1)], { broken: [B] })],
    ["2026-12-09", rec([up(A, 5), up(C, 1), up(D, 1), up("G", 2), up("H", 1), up("I", 1), up("J", 1)], { down: ["E"] })],
    ["2026-12-10", rec([up(D, 2), up("G", 3), up("K", 1)], { broken: ["H", A], down: ["I"] })],
    ["2026-12-11", rec([up(D, 3), up("L", 1)], { broken: ["K"], totals: { up: 45, broken: 12, down: 12 } })],
  ]);
}

const bars = new Map([
  [A, [["2026-12-02", 10], ["2026-12-03", 11], ["2026-12-04", 12.1], ["2026-12-07", 13.31], ["2026-12-08", 14.64], ["2026-12-09", 16.1], ["2026-12-10", 16.29], ["2026-12-11", 16.8]]
    .map(([date, close]) => ({ date, close }))],
]);

function input(over = {}) {
  return {
    asOf: "2026-12-11",
    line: { id: "l-q", name: "量子科技", catalyst: "抗量子密码带起的量子科技行情", events: [{ date: "2026-12-12", what: "量子大会开幕" }, { date: "2026-12-03", what: "八家公司表态" }] },
    frozen: { tagKeys: [tagKey("量子科技")], words: ["量子科技", "量子"] },
    records: records(),
    dates: DATES,
    identities: [
      { symbol: A, name: "电科网安", identity: "总龙", by: "owner", day: null, suffix: null },
      { symbol: B, name: "格尔软件", identity: "前龙头", by: "model", day: "2026-12-08", suffix: "被卡位" },
      { symbol: C, name: "吉大正元", identity: "助攻", by: "owner", day: null, suffix: null },
      { symbol: D, name: "东信和平", identity: "补涨龙", by: "owner", day: null, suffix: null },
    ],
    dragon: { symbol: A, name: "电科网安", by: "owner" },
    members: Array.from({ length: 25 }, (_, i) => ({ symbol: `m${i}`, name: `成员${i}` })),
    closes: new Map([[A, { change: 3.13 }], [C, { change: -1.04 }], [D, { change: 10 }], ["G", { change: -3 }], ["L", { change: 0.02 }]]),
    bars,
    notices: [
      { symbol: B, name: "格尔软件", time: "2026-12-10 18:00", title: "股票交易异常波动公告", words: ["异常波动"] },
      { symbol: C, name: "吉大正元", time: "2026-12-11 19:00", title: "澄清公告", words: ["澄清"] },
      { symbol: D, name: "东信和平", time: "2026-12-12 20:00", title: "关于媒体报道的澄清", words: ["澄清"] },
    ],
    noticeLimit: 20,
    stage: "退潮",
    totals: { up: 45, down: 12 },
    others: [{ name: "国产算力", lineUp: 8, lineUpBefore: 5 }, { name: "半导体", lineUp: null, lineUpBefore: 2 }],
    newTags: [{ tag: "JEPA概念", lineUp: 4 }],
    ...over,
  };
}

const numbersIn = (value, out = []) => {
  if (typeof value === "number") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => numbersIn(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => numbersIn(item, out));
  return out;
};
const byKind = (features, kind) => features.filter((feature) => feature.kind === kind);
const textOf = (features, kind) => byKind(features, kind).map((feature) => feature.text).join("\n");

test("features are numbered in order, one of each kind and one per identity", () => {
  const features = featuresOf(input());
  assert.deepEqual(features.map((feature) => feature.id), features.map((_, i) => `f${i + 1}`));
  assert.deepEqual(features.map((feature) => feature.kind), [
    "identity", "identity", "identity", "identity", "backRow", "height", "counts", "mix", "yesterdayUps", "notices", "catalyst", "market", "others"]);
  for (const kind of FEATURE_KINDS) assert.ok(byKind(features, kind).length > 0, kind);
});

test("every feature text carries the numbers it is built from", () => {
  for (const feature of featuresOf(input())) {
    for (const number of numbersIn(feature.data)) {
      assert.ok(feature.text.includes(String(Math.abs(number))), `${feature.kind}: ${number} not in “${feature.text}”`);
    }
  }
});

test("an identity says whose it is, the close and how the run stands", () => {
  const [dragon, former] = byKind(featuresOf(input()), "identity");
  assert.equal(dragon.text, "电科网安（你定的总龙）：12-11 没封板，收涨 3.1%；12-09 5 连板，12-10 断板，断板当天收涨 1.2%；到 12-11 连续 2 个交易日没封板；收盘是这一轮的最高收盘");
  assert.equal(dragon.data.change, 3.1);
  assert.equal(dragon.data.breakChange, 1.2);
  assert.equal(former.text.startsWith("格尔软件（模型提的前龙头，被卡位，12-08 起）："), true, former.text);
});

test("前龙头 counts trading days without a seal since its last seal", () => {
  const [, former] = byKind(featuresOf(input()), "identity");
  assert.match(former.text, /12-07 3 连板，12-08 断板；到 12-11 连续 4 个交易日没封板/);
  assert.equal(former.data.unsealedDays, 4);
  assert.equal(former.data.breakDay, "2026-12-08");
  assert.equal(former.data.lastSeal, "2026-12-07");
});

test("a day not read in a run without a seal is said", () => {
  const recs = records();
  recs.delete("2026-12-10");
  const [, former] = byKind(featuresOf(input({ records: recs })), "identity");
  assert.match(former.text, /12-08 断板；到 12-11 读到的 3 个交易日都没封板（另有 1 天没读到）/);
  assert.equal(former.data.unread, 1);
});

test("a stock with no close says so instead of a number", () => {
  const [, former] = byKind(featuresOf(input()), "identity");
  assert.match(former.text, /12-11 没封板，没有收盘价/);
  assert.equal(former.data.change, null);
  assert.match(former.text, /没有日线，算不了离这一轮最高收盘多远/);
  const ups = byKind(featuresOf(input({ closes: new Map() })), "yesterdayUps")[0];
  assert.equal(ups.text, "12-10 这条线涨停的 3 只，12-11 都没有收盘价");
});

test("the rules' dragon without an identity has a feature of its own; no dragon, none", () => {
  const rule = featuresOf(input({ identities: [], dragon: { symbol: D, name: "东信和平", by: "rule" } }));
  const [only] = byKind(rule, "identity");
  assert.match(only.text, /^东信和平（规则认的这一轮最高板）：12-11 涨停，3 连板，收涨 10\.0%/);
  assert.equal(byKind(featuresOf(input({ identities: [], dragon: null })), "identity").length, 0);
});

test("back row counts the previous day's limit-ups by what they did", () => {
  const [backRow] = byKind(featuresOf(input()), "backRow");
  assert.deepEqual(backRow.data.days, [
    { from: "2026-12-08", date: "2026-12-09", total: 2, again: 1, touched: 0, untouched: 0, down: 1 },
    { from: "2026-12-09", date: "2026-12-10", total: 4, again: 1, touched: 1, untouched: 1, down: 1 },
    { from: "2026-12-10", date: "2026-12-11", total: 2, again: 0, touched: 1, untouched: 1, down: 0 },
  ]);
  for (const day of backRow.data.days) assert.equal(day.again + day.touched + day.untouched + day.down, day.total);
  assert.match(backRow.text, /^后排近 3 个交易日（不算带身份的）：12-08 涨停的 2 只，12-09 再封 1 只、碰板没封 0 只、没碰板 0 只、跌停 1 只；/);
});

test("the height of the day and whether the day before's highest held", () => {
  const [height] = byKind(featuresOf(input()), "height");
  assert.equal(height.text, "12-11 这条线最高 3 板（东信和平）；12-10 最高的 3 板后排三 12-11 断板");
});

test("the peak is of this round only", () => {
  const [counts] = byKind(featuresOf(input()), "counts");
  assert.equal(counts.data.roundStart, "2026-12-03");
  assert.equal(counts.data.peak, 7);
  assert.equal(counts.data.peakDate, "2026-12-09");
  assert.equal(counts.data.share, 29);
  assert.equal(counts.text, "近 5 个交易日这条线的涨停：12-07 4 家、12-08 3 家、12-09 7 家、12-10 3 家、12-11 2 家；这一轮从 12-03 起，峰值 7 家（12-09），12-11 是峰值的 29%");
});

test("a short pool is said in the counts", () => {
  const recs = records();
  recs.set("2026-12-11", { ...recs.get("2026-12-11"), truncated: true });
  const [counts] = byKind(featuresOf(input({ records: recs })), "counts");
  assert.match(counts.text, /12-11 2 家（涨停池没读全）/);
});

test("mix, the day before's limit-ups today, notices, catalyst, market and other lines", () => {
  const features = featuresOf(input());
  assert.equal(textOf(features, "mix"), "12-11 这条线涨停 2 家：连板 1 家、首板 1 家");
  assert.equal(textOf(features, "yesterdayUps"), "12-10 这条线涨停的 3 只，12-11 平均涨跌 +3.5%（报到 2 只）");
  assert.equal(textOf(features, "notices"), "近 10 天成员的降温公告 3 条：异常波动 1 条、澄清 2 条（成员 25 只，公告只查了前 20 只）");
  assert.equal(textOf(features, "catalyst"), "账本里的催化：抗量子密码带起的量子科技行情；记下的事件 1 件，最近一件是 12-03：八家公司表态；账本只记已经见报的事，还没到的要看消息");
  assert.equal(textOf(features, "market"), "12-11 收盘全市场：退潮；涨停 45 家、跌停 12 家");
  assert.equal(textOf(features, "others"), "别的线 12-11：国产算力 8 家（前一天 5 家）、半导体没读到（前一天 2 家）；新冒出来、还没归线的标签：JEPA概念 4 家");
});

test("what is missing is said, not counted", () => {
  const features = featuresOf(input({ notices: [], members: [], stage: null, totals: null, others: [], newTags: [], line: { id: "l-q", name: "量子科技", catalyst: "", events: [] } }));
  assert.equal(textOf(features, "notices"), "近 10 天成员没有降温公告（公告查了全部 0 只成员）");
  assert.equal(textOf(features, "catalyst"), "账本里还没写这条线的催化；账本里没记事件；账本只记已经见报的事，还没到的要看消息");
  assert.equal(textOf(features, "market"), "12-11 收盘全市场：阶段没有记；涨停 45 家、跌停 12 家", "the day record's totals");
  assert.equal(textOf(features, "others"), "别的线 12-11：没有别的活着的线；没有新冒出来、还没归线的标签");
});

test("daily closes that start inside the round do not tell its highest close", () => {
  const short = new Map([[A, [{ date: "2026-12-10", close: 16.29 }, { date: "2026-12-11", close: 16.8 }]]]);
  const [dragon] = byKind(featuresOf(input({ bars: short })), "identity");
  assert.match(dragon.text, /日线从 12-10 起，没盖住这一轮（12-03 起），算不了离这一轮最高收盘多远$/);
  assert.equal(dragon.data.drawdown, null);
});

test("boards are counted over the day book, not only by the pool's own count", () => {
  // The pool reads "N天M板" with a break in it as 1: every seal of A says s=1 here.
  const recs = records();
  for (const date of ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09"]) recs.get(date).up[A].s = 1;
  recs.get("2026-12-11").up[D].s = 1;
  const features = featuresOf(input({ records: recs }));
  const [dragon] = byKind(features, "identity");
  assert.match(dragon.text, /12-09 5 连板，12-10 断板/);
  assert.equal(dragon.data.lastBoard, "5 连板");
  assert.match(textOf(features, "height"), /^12-11 这条线最高 3 板（东信和平）/);
  assert.equal(textOf(features, "mix"), "12-11 这条线涨停 2 家：连板 1 家、首板 1 家");
});

test("a catalyst's own last stop is not doubled", () => {
  const features = featuresOf(input({ line: { id: "l-q", name: "量子科技", catalyst: "抗量子密码带起的量子科技行情。", events: [] } }));
  assert.match(textOf(features, "catalyst"), /^账本里的催化：抗量子密码带起的量子科技行情；账本里没记事件；/);
});

test("no 破位 anywhere", () => {
  const falls = new Map([[A, [{ date: "2026-12-03", close: 12 }, { date: "2026-12-09", close: 20 }, { date: "2026-12-10", close: 14 }, { date: "2026-12-11", close: 10 }]]]);
  const features = featuresOf(input({ bars: falls, closes: new Map([[A, { change: -28.6 }]]) }));
  for (const feature of features) assert.equal(feature.text.includes("破位"), false, feature.text);
  assert.match(byKind(features, "identity")[0].text, /比这一轮最高收盘（12-09）低 50\.0%/);
});

test("nothing after asOf is read", () => {
  const plain = featuresOf(input());
  const recs = records();
  recs.set("2026-12-14", rec([up(A, 6), up(B, 1), up("E", 1), up("Z", 1)], { down: [D] }));
  const later = featuresOf(input({ records: recs, dates: [...DATES, "2026-12-14"], bars: new Map([[A, [...bars.get(A), { date: "2026-12-14", close: 99 }]]]) }));
  assert.deepEqual(later, plain);
});

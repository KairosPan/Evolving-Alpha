import test from "node:test";
import assert from "node:assert/strict";
import { EVENT_KINDS, cellOf, daysOf, eventsOf, evidenceOf, gainSince, hasIdentities, hhmm, outsideOf, roleTone, shortRole } from "../role-tracks.mjs";

// Eleven trading days, the last one today.
const DATES = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"];
const LEAD = ["2026-11-25", "2026-11-26", "2026-11-27"];
const up = (price) => Math.round(price * 110) / 100;
const down = (price) => Math.round(price * 90) / 100;
// Bars from day moves: "U" closes at the limit-up, "D" at the limit-down, a number is a change in %.
function bars(moves, { start = 10, dates = [...LEAD, ...DATES], volumes = [] } = {}) {
  let close = start;
  return moves.map((move, i) => {
    close = move === "U" ? up(close) : move === "D" ? down(close) : Math.round(close * (100 + move)) / 100;
    return { date: dates[i], close, volumeShares: volumes[i] ?? 1000 };
  });
}
const record = (up = {}, { broken = [], downs = [], totals = { up: 60, broken: 20, down: 5 } } = {}) => ({ up, broken, down: downs, totals, truncated: false });
const kinds = (days) => days.map((day) => { const cell = cellOf(day); return cell.n ? `${cell.k}${cell.n}` : cell.k; });

test("an identity is the role up to its first separator, at most six characters", () => {
  assert.equal(shortRole("前龙头，被卡位"), "前龙头");
  assert.equal(shortRole("补涨龙（12-09 分歧日首板）"), "补涨龙");
  assert.equal(shortRole("  总龙 "), "总龙");
  // A note the daily review wrote is no label: a date in it, or too long.
  assert.equal(shortRole("12-08 两连板，通用设备领涨"), "");
  assert.equal(shortRole("羊字辈人气核心"), "");
  assert.equal(shortRole("同题材 / 行业观察"), "同题材");
  assert.equal(shortRole(undefined), "");
  assert.deepEqual(["总龙", "龙头", "补涨龙", "前补涨龙", "前龙头", "助攻", "跟风"].map(roleTone), ["solid", "solid", "line", "plain", "plain", "plain", "plain"]);
  assert.equal(hasIdentities([{ role: "龙头" }, { role: "同题材观察" }]), false);
  assert.equal(hasIdentities([{ role: "龙头" }, { role: "跟风，午后跟板" }]), true);
  // Notes are not identities: the themes the daily review adds keep their 龙头.
  assert.equal(hasIdentities([{ role: "大飞机，12-08 首板" }, { role: "用户关注核心" }, { role: "同题材 / 行业观察" }, { role: "12-08 首板" }]), false);
  assert.equal(hasIdentities([{ role: "高度龙头" }, { role: "中军" }, { role: "整机大票" }]), true);
  assert.equal(hhmm(93448), "09:34");
  assert.equal(hhmm(143500), "14:35");
  assert.equal(hhmm(null), "");
});

test("from the daily closes alone: boards counted day by day, a run begun before the window counted from its start, a limit-down close", () => {
  // Two boards before the window, then a third on 11-30; a gap; a close at the limit-down on 12-08.
  const days = daysOf("sz002268", { dates: DATES, bars: bars([1, "U", "U", "U", 2, -1, "U", "U", 3, "D", "U", 1, 1, -2]) });
  assert.deepEqual(kinds(days), ["up3", "none", "none", "up1", "up2", "none", "down", "up1", "none", "none", "none"]);
  // No bar, no record, no quote: a gap.
  assert.deepEqual(kinds(daysOf("sz002268", { dates: DATES, bars: [] })), Array(11).fill("gap"));
});

test("a day's record adds the touch that did not hold, the 一字 and the times; today comes from the quote and the pool", () => {
  const records = new Map([
    ["2026-12-03", record({ sz002017: { s: 1, b: 0, f: 132300, l: 132300, t: "换手板" } })],
    ["2026-12-04", record({}, { broken: ["sz002017"] })],
    ["2026-12-07", record({ sz002017: { s: 1, b: 0, f: 92500, l: 92500, t: "一字板" } })],
  ]);
  const moves = [1, 1, 1, 1, 1, 1, "U", 5, "U", 1, 1, 1, 1, 1];
  const quote = { last: up(10), previousClose: 10, open: up(10), high: up(10), low: up(10), volumeShares: 500 };
  const days = daysOf("sz002017", { dates: DATES, bars: bars(moves), records, quote, poolEntry: { streak: 1, brokenCount: 0, firstSealTime: 92500, lastSealTime: 92500, boardType: null } });
  assert.deepEqual(kinds(days), ["none", "none", "none", "up1", "touch", "one1", "none", "none", "none", "none", "one1"]);
  assert.equal(days[3].first, 132300);
  // Today, not in the pool, touched the limit and came back; another dipped to the limit-down.
  const touched = daysOf("sz002017", { dates: DATES, bars: [], quote: { last: 10.5, previousClose: 10, open: 10, high: 11, low: 9.9 }, poolEntry: undefined });
  assert.equal(cellOf(touched.at(-1)).k, "touch");
  const dipped = daysOf("sz002017", { dates: DATES, bars: [], quote: { last: 9.5, previousClose: 10, open: 10, high: 10.2, low: 9 }, poolEntry: undefined });
  assert.deepEqual([cellOf(dipped.at(-1)).k, dipped.at(-1).downIntraday], ["none", true]);
});

test("today's facts: a board with its time and breaks, a 一字, a broken run, a limit-down after a break, days since the last board", () => {
  const sealedToday = daysOf("sz002268", { dates: DATES, bars: bars([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, "U", "U"]),
    quote: { last: up(up(up(10.0 * 1.01 ** 11))), previousClose: 0, open: 0, high: 0, low: 0 }, poolEntry: null });
  // The quote above is unusable (no previous close): today stands on the pool entry and the bars.
  assert.equal(evidenceOf(sealedToday), "");
  const run = bars([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, "U", "U"]);
  const prev = run.at(-1).close;
  const today = (entry, quote = { last: up(prev), previousClose: prev, open: prev, high: up(prev), low: prev }) =>
    evidenceOf(daysOf("sz002268", { dates: DATES, bars: run, quote, poolEntry: entry }));
  assert.equal(today({ streak: 3, brokenCount: 2, firstSealTime: 93000, lastSealTime: 101000 }), "3 连板，09:30 首封，炸 2 次");
  assert.equal(today({ streak: 3, brokenCount: 0, firstSealTime: 94900, lastSealTime: 94900 }), "3 连板，09:49 封板");
  assert.equal(today({ streak: 3, brokenCount: 0, firstSealTime: 92500 }, { last: up(prev), previousClose: prev, open: up(prev), high: up(prev), low: up(prev) }), "3 连板，今天一字");
  const flat = { last: prev, previousClose: prev, open: prev, high: prev, low: prev };
  assert.equal(today(undefined, flat), "2 连板后今天断板");
  assert.equal(evidenceOf(daysOf("sz002268", { dates: DATES, bars: run, quote: flat, poolEntry: undefined }), { live: true }), "2 连板，今天还没封板");
  // A limit-down close after a broken run says when the run broke.
  const fell = bars([1, 1, 1, 1, 1, "U", "U", "U", 1, 1, 1, 1, 1, "D"]);
  assert.equal(evidenceOf(daysOf("sz002268", { dates: DATES, bars: fell })), "12-07 断板，今天跌停");
  const after = bars([1, 1, 1, 1, 1, 1, 1, "U", "U", "U", "U", "U", 4, 1]);
  assert.equal(evidenceOf(daysOf("sz002268", { dates: DATES, bars: after })), "5 连板后第 2 天");
});

// A theme of four over the window, with the day records that make its events.
function theme() {
  const records = new Map([
    ["2026-12-03", record({ A: { s: 1, b: 0, f: 93200, l: 93200, t: "换手板" }, B: { s: 1, b: 1, f: 100000, l: 103000, t: "换手板" } })],
    ["2026-12-04", record({ A: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" }, B: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" } }, { totals: { up: 37, broken: 10, down: 57 } })],
    ["2026-12-07", record({ A: { s: 3, b: 4, f: 93500, l: 103300, t: "换手板" }, B: { s: 3, b: 0, f: 92500, l: 92500, t: "一字板" } })],
    ["2026-12-08", record({ A: { s: 4, b: 0, f: 142000, l: 142000, t: "换手板" } }, { broken: ["B"] })],
    ["2026-12-09", record({ A: { s: 5, b: 6, f: 93400, l: 134300, t: "换手板" }, C: { s: 1, b: 1, f: 132900, l: 133500, t: "换手板" }, D: { s: 1, b: 0, f: 132300, l: 132300, t: "换手板" } })],
  ]);
  const v = (heavy) => [...LEAD, ...DATES].map((date) => (date === heavy ? 10000 : 1000));
  const symbols = { A: "sz002268", B: "sh603232", C: "sz003029", D: "sz002017" };
  const moves = {
    A: [1, 1, 1, 1, 1, 1, "U", "U", "U", "U", "U", 4, 2, 4.7],
    B: [1, 1, 1, 1, 1, 1, "U", "U", "U", 3, -3, -2, -1, -2],
    C: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, "U", -2.6, -1, -6],
    D: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, "U", "U", "U", 0.2],
  };
  const short = { A: "总龙", B: "前龙头", C: "助攻", D: "补涨龙" };
  const names = { A: "电科网安", B: "格尔软件", C: "吉大正元", D: "东信和平" };
  // The records name the members by their letters; the stocks carry them as their codes.
  const coded = new Map([...records].map(([date, r]) => [date, { ...r,
    up: Object.fromEntries(Object.entries(r.up).map(([k, e]) => [symbols[k], e])), broken: r.broken.map((k) => symbols[k]) }]));
  const members = Object.keys(symbols).map((k) => ({
    symbol: symbols[k], name: names[k], short: short[k],
    days: daysOf(symbols[k], { dates: DATES, bars: bars(moves[k], { volumes: k === "A" ? v("2026-12-07") : [] }), records: coded, since: "2026-12-03" }),
  }));
  return { members, records: coded, symbols };
}
const named = (events) => events.map((e) => `${e.date.slice(5)} ${e.name}${e.para ? ` ${e.para}` : ""}`);

test("the events of a theme: first up, a board on a day of many limit-downs, turnover, 卡位, weak to strong, assist, a broken run, apart", () => {
  const { members, records, symbols } = theme();
  const events = eventsOf(members, { records });
  assert.deepEqual(named(events.get(symbols.A)), [
    "12-03 最先上板 P1614",
    "12-04 大跌还能板",
    "12-07 换手回封 P0177",
    "12-08 涨幅第一 P1616",
    "12-08 卡位 P0803",
    "12-09 身位最高 P1616",
    "12-09 弱转强 P0773",
    "12-09 有助攻 P1206",
    "12-10 断板",
    "12-14 分离 P1277",
  ]);
  const a = events.get(symbols.A);
  // 12-03: first boards only, so the earliest is 最先上板.
  assert.equal(a[0].fact, "首板 09:32 封板，一次封死；名单里首板 2 只里最早");
  assert.equal(a[1].fact, "全场 37 家涨停、57 家跌停，它一字；只算活下来");
  assert.equal(a[2].fact, "3 板炸 4 次，10:33 封回；量是前一天的 10 倍");
  // 12-08: A and B had risen alike until B's run broke; A is ahead from that day.
  assert.equal(a[3].fact, "12-03 起爆以来 +46.4%，名单里最大");
  assert.equal(a[4].fact, "4 板 14:20 封住；格尔软件同一天断板");
  // 12-09: its fifth board is the highest of the three limit-ups, though the two first boards sealed hours after its first seal broke.
  assert.equal(a[5].fact, "5 板 09:34 封板；名单里 3 只涨停里身位最高");
  assert.equal(a[6].fact, "5 板首封 09:34，前一天最后封板是 14:20");
  assert.equal(a[7].fact, "炸 6 次；吉大正元、东信和平先封板，它 13:43 才封回");
  assert.equal(a[9].fact, "名单里别的没有涨停，它收 +4.7%");
  assert.deepEqual(named(events.get(symbols.B)), ["12-03 首板", "12-04 大跌还能板", "12-07 身位最高 P1616", "12-08 被卡位 P0687"]);
  // 12-04: both on their second board, both 一字 at the open: a tie leads nobody. 12-07: both on their third, B's 一字 first.
  assert.equal(events.get(symbols.B)[2].fact, "3 板一字；名单里身位最高的 2 只里最早封板");
  assert.equal(events.get(symbols.B).at(-1).fact, "3 连板后断板，碰过板没封住；电科网安封住 4 板");
  assert.deepEqual(named(events.get(symbols.C)), ["12-09 首板", "12-09 助攻 P1206"]);
  assert.equal(events.get(symbols.C)[1].fact, "13:29 封板，在电科网安封回（13:43）之前；自己也炸过 1 次");
  assert.deepEqual(named(events.get(symbols.D)), ["12-09 同身位最早 P1615", "12-09 助攻 P1206", "12-14 断板"]);
});

test("a broken run is read by the stage the mode tab closed that day with: only 退潮 takes the book's switch", () => {
  const { members, records, symbols } = theme();
  const broke = (stages, k) => eventsOf(members, { records, stages: new Map(stages) }).get(symbols[k]).find((e) => e.name === "断板");
  // No stage kept for the day: the event says so, and cites nothing.
  assert.deepEqual(broke([], "A"), { name: "断板", kind: "broke", id: "2026-12-10|sz002268|broke", date: "2026-12-10", fact: "5 连板后断板，收 +4.0%；那天的阶段没有记下来，先分回踩还是退潮", para: "" });
  assert.deepEqual(broke([["2026-12-10", "发酵"]], "A"), { name: "断板", kind: "broke", id: "2026-12-10|sz002268|broke", date: "2026-12-10", fact: "5 连板后断板，收 +4.0%；模式栏那天判发酵，不是退潮", para: "" });
  assert.equal(broke([["2026-12-10", "回踩"]], "A").para, "P0431");
  assert.equal(broke([["2026-12-10", "回踩"]], "A").fact, "5 连板后断板，收 +4.0%；模式栏那天判回踩，不是退潮");
  const retreat = broke([["2026-12-14", "退潮"]], "D");
  assert.equal(retreat.para, "P0403");
  assert.match(retreat.fact, /^3 连板后断板.*；模式栏那天判退潮$/);
});

test("who leads a day: height first, then time; an early seal at a lower height is only the first of its height", () => {
  // 12-09: H on its fourth board seals late; two on their second seal at the open, L2 first; two first boards, F1 first.
  const e = (s, f) => ({ s, b: 0, f, l: f, t: "换手板" });
  const records = new Map([
    ["2026-12-04", record({ H: e(1, 100000) })],
    ["2026-12-07", record({ H: e(2, 100000) })],
    ["2026-12-08", record({ H: e(3, 100000), L1: e(1, 93000), L2: e(1, 93100) })],
    ["2026-12-09", record({ H: e(4, 143000), L1: e(2, 93100), L2: e(2, 93000), F1: e(1, 94000), F2: e(1, 95000) })],
  ]);
  const up4 = [1, 1, 1, 1, 1, 1, 1, "U", "U", "U", "U", 1, 1, 1];
  const up2 = [1, 1, 1, 1, 1, 1, 1, 1, 1, "U", "U", 1, 1, 1];
  const up1 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, "U", 1, 1, 1];
  const moves = { H: up4, L1: up2, L2: up2, F1: up1, F2: up1 };
  const members = Object.keys(moves).map((k) => ({ symbol: k, name: k, short: "跟风", days: daysOf(k, { dates: DATES, bars: bars(moves[k]), records }) }));
  const events = eventsOf(members, { records });
  const on = (k, date) => events.get(k).filter((x) => x.date === date).map((x) => `${x.name}｜${x.fact}｜${x.para}`);
  assert.deepEqual(on("H", "2026-12-09"), ["身位最高｜4 板 14:30 封板；名单里 5 只涨停里身位最高｜P1616"]);
  assert.deepEqual(on("L2", "2026-12-09").slice(0, 1), ["同身位最早｜2 板 09:30 封板；名单里同是 2 板的 2 只里最早｜P1615"]);
  assert.ok(!on("L1", "2026-12-09").some((x) => /身位最高|同身位最早|最先上板/.test(x)));
  assert.deepEqual(on("F1", "2026-12-09"), ["同身位最早｜首板 09:40 封板，一次封死；名单里同是首板的 2 只里最早｜P1615"]);
  assert.deepEqual(on("F2", "2026-12-09"), ["首板｜09:50 封板｜"]);
  // 12-08: H's third board is the highest; of the two first boards L1 is the first of its height, not the day's leader.
  assert.deepEqual(on("H", "2026-12-08").filter((x) => x.startsWith("身位最高")), ["身位最高｜3 板 10:00 封板；名单里 3 只涨停里身位最高｜P1616"]);
  assert.deepEqual(on("L1", "2026-12-08"), ["同身位最早｜首板 09:30 封板，一次封死；名单里同是首板的 2 只里最早｜P1615"]);
  // A lone limit-up leads nothing.
  assert.ok(!on("H", "2026-12-07").some((x) => /身位最高/.test(x)));
});

test("the gain since the theme's ignition day; the one of the list that has risen most is 涨幅第一 the day it takes the place", () => {
  // X: boards 12-01 to 12-03, then drifts down. Y: a board 12-03, then three more from 12-07. Z never seals.
  const moves = {
    X: [1, 1, 1, 1, "U", "U", "U", -2, -3, -3, -3, -3, -3, -3],
    Y: [1, 1, 1, 1, 1, 1, "U", 2, "U", "U", "U", "U", 1, 1],
    Z: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  };
  const since = "2026-12-01";
  const days = Object.fromEntries(Object.keys(moves).map((k) => [k, daysOf(k, { dates: DATES, bars: bars(moves[k]), since })]));
  const at = (k, date) => days[k].find((day) => day.date === date);
  const rounded = (k, date) => Math.round(at(k, date).gain * 10) / 10;
  // Everyone from the same day: the close before the ignition day. Three boards are +33.1%.
  assert.deepEqual([at("X", "2026-12-03").since, rounded("X", "2026-12-03")], [since, 33.1]);
  assert.deepEqual([at("X", "2026-11-30").gain, at("X", "2026-11-30").since], [null, null], "nothing before the ignition day");
  // A stock that never sealed has a gain all the same: it is the theme's day, not its own.
  assert.equal(rounded("Z", "2026-12-03"), 3.1);
  // Without an ignition day, or with one before the first bar, there is no gain.
  assert.ok(daysOf("X", { dates: DATES, bars: bars(moves.X) }).every((day) => day.gain === null && day.since === null));
  assert.ok(daysOf("X", { dates: DATES, bars: bars(moves.X), since: "2026-11-25" }).every((day) => day.gain === null));

  const members = Object.keys(moves).map((k) => ({ symbol: k, name: k, short: "跟风", days: days[k] }));
  const top = (list, options) => [...eventsOf(list, options)].flatMap(([k, events]) => events.filter((e) => e.name === "涨幅第一").map((e) => `${k} ${e.date.slice(5)}｜${e.fact}｜${e.para}`));
  // X is ahead from the ignition day; Y passes it on the third board of its second leg.
  assert.deepEqual(top(members, {}), [
    "X 12-01｜12-01 起爆以来 +10.0%，名单里最大｜P1616",
    "Y 12-08｜12-01 起爆以来 +38.5%，名单里最大；超过X（+22.7%）｜P1616",
  ]);
  // While the session is open, today names nobody anew.
  const live = Object.keys(moves).map((k) => ({ symbol: k, name: k, short: "跟风", days: daysOf(k, { dates: DATES.slice(0, 7), bars: bars(moves[k]), since }) }));
  assert.deepEqual(top(live, { live: true }), ["X 12-01｜12-01 起爆以来 +10.0%，名单里最大｜P1616"]);
  // No ignition day: nobody is 涨幅第一.
  const plain = Object.keys(moves).map((k) => ({ symbol: k, name: k, short: "跟风", days: daysOf(k, { dates: DATES, bars: bars(moves[k]) }) }));
  assert.deepEqual(top(plain, {}), []);
});

// One of the theme's limit-ups off the list, as outsideOf gives it.
const off = (name, day) => ({ member: { symbol: name, name, outside: true },
  day: { sealed: true, streak: 1, previousStreak: 0, one: false, touched: false, first: null, last: null, broken: 0, ...day } });

test("with the theme's limit-ups off the list, first, 卡位 and 助攻 are compared among all of them", () => {
  const { members, records, symbols } = theme();
  const events = (outside) => eventsOf(members, { records, outside: new Map(outside) });
  // 12-03: one off the list sealed later than A: A is still first, of three.
  let a = events([["2026-12-03", [off("外一", { first: 110000, last: 110000 })]]]).get(symbols.A);
  assert.equal(a[0].name, "最先上板");
  assert.equal(a[0].fact, "首板 09:32 封板，一次封死；同题材首板 3 只里最早（名单里 2 只）");
  // One that sealed before A: A's is a first board like any other.
  a = events([["2026-12-03", [off("外一", { first: 93100, last: 93100 })]]]).get(symbols.A);
  assert.deepEqual([a[0].name, a[0].fact, a[0].para], ["首板", "09:32 封板", ""]);
  // 12-08: one off the list, three boards the day before, also failed; and one reached three boards.
  const day8 = [off("外二", { sealed: false, streak: 0, previousStreak: 3, touched: true }), off("外三", { streak: 3, previousStreak: 2, first: 100000, last: 100000 })];
  const cut = events([["2026-12-08", day8]]);
  assert.equal(cut.get(symbols.A).find((e) => e.name === "卡位").fact, "4 板 14:20 封住；格尔软件、外二（名单外）同一天断板");
  // One event for the one cut out, naming everyone who cut in.
  assert.deepEqual(cut.get(symbols.B).filter((e) => e.name === "被卡位").map((e) => e.fact),
    ["3 连板后断板，碰过板没封住；电科网安封住 4 板、外三（名单外）封住 3 板"]);
  // 12-09: one off the list sealed while the dragon was open: it is named, and gets no event of its own.
  const helped = events([["2026-12-09", [off("外四", { first: 110000, last: 110000 })]]]);
  assert.equal(helped.get(symbols.A).find((e) => e.name === "有助攻").fact, "炸 6 次；吉大正元、东信和平、外四（名单外）先封板，它 13:43 才封回");
  assert.deepEqual([...helped.keys()], Object.values(symbols));
  // D was the first of the list's first boards that day; one off the list was earlier.
  assert.equal(helped.get(symbols.D)[0].name, "首板");
});

test("a theme's limit-ups off its list: found by the day's reasons, runs counted over the records, the failed of the day before", () => {
  const e = (r, more = {}) => ({ s: 1, b: 0, f: 100000, l: 100000, t: "换手板", n: null, r, ...more });
  const records = new Map([
    // No reasons kept for this day: it gives no entry, but its runs are counted from.
    ["2026-12-02", { ...record({ sz000001: e(null, { s: 2 }), sz000002: e(null) }), reasons: undefined }],
    ["2026-12-03", { ...record({
      sz000001: e("抗量子密码+AI安全", { n: "甲" }), sz000002: e("机器人+减速器", { n: "乙" }),
      sz000003: e("量子科技+AI应用", { n: "丙", t: "一字板", f: 92500, l: 92500 }), sz002268: e("密码安全", { n: "电科网安" }),
    }), reasons: true }],
    ["2026-12-04", { ...record({ sz000001: e("数据安全", { n: "甲", b: 2 }) }, { broken: ["sz000003"] }), reasons: true }],
  ]);
  const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
  const out = outsideOf({ listed: new Set(["sz002268"]), words: ["量子", "密码"], dates, records });
  assert.deepEqual([...out.keys()], ["2026-12-03", "2026-12-04"]);
  const brief = (rows) => rows.map(({ member, day }) => `${member.name} ${day.sealed ? `${day.streak}板` : `断(${day.previousStreak})${day.touched ? "碰" : ""}`}${day.one ? " 一字" : ""}`);
  // 甲: two boards on 12-02 by the pool's own count, three on 12-03. 乙 is another theme's; the listed one is left out.
  assert.deepEqual(brief(out.get("2026-12-03")), ["甲 3板", "丙 1板 一字"]);
  // 甲's reason changed on 12-04 and it is still the theme's: it was the day before. 丙 touched and failed.
  assert.deepEqual(brief(out.get("2026-12-04")), ["甲 4板", "丙 断(1)碰"]);
  assert.deepEqual(out.get("2026-12-03")[0].member, { symbol: "sz000001", name: "甲", outside: true });
  assert.equal(out.get("2026-12-04")[0].day.broken, 2);
  // Each says its board type as the record has it; one that did not seal has none.
  assert.deepEqual(out.get("2026-12-03").map(({ day }) => day.boardType), ["换手板", "一字板"]);
  assert.deepEqual(out.get("2026-12-04").map(({ day }) => day.boardType), ["换手板", null]);
  // A theme without words is compared within its list.
  assert.equal(outsideOf({ listed: new Set(), words: [], dates, records }).size, 0);
});

test("while the session is open, today's broken runs and closes are not events yet", () => {
  const { members, records, symbols } = theme();
  const events = eventsOf(members, { records, live: true });
  assert.ok(!events.get(symbols.A).some((e) => e.date === "2026-12-14"));
  assert.ok(!events.get(symbols.D).some((e) => e.date === "2026-12-14"));
});

test("活口 and 去弱留强 need the list's own stocks and the day's counts", () => {
  const records = new Map([
    ["2026-12-01", record({ X: { s: 2, b: 0, f: 93000, l: 93000 } }, { totals: { up: 30, broken: 10, down: 16 } })],
    ["2026-12-04", record({ Y: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" }, Z: { s: 2, b: 0, f: 92500, l: 92500, t: "一字板" } }, { broken: ["X"] })],
  ]);
  // Index 3 is 11-30. X: two boards to 12-01 (W fails that day), a first board on 12-03, a touch on 12-04 while Y and Z seal again.
  const moves = {
    X: [1, 1, 1, "U", "U", 1, "U", 2, 1, 1, 1, 1, 1, 1],
    W: [1, 1, 1, "U", -3, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    Y: [1, 1, 1, 1, 1, 1, "U", "U", 1, 1, 1, 1, 1, 1],
    Z: [1, 1, 1, 1, 1, 1, "U", "U", 1, 1, 1, 1, 1, 1],
  };
  const members = Object.keys(moves).map((k) => ({ symbol: k, name: k, short: "跟风", days: daysOf(k, { dates: DATES, bars: bars(moves[k]), records }) }));
  const events = eventsOf(members, { records });
  assert.deepEqual(named(events.get("X")).filter((e) => /活口|被淘汰/.test(e)), ["12-01 活口 P0083", "12-04 被淘汰 P1175"]);
  assert.equal(events.get("X").find((e) => e.name === "被淘汰").fact, "同批 3 只 首板，只有它碰板没封住");
});

test("every event carries its kind and an id of date, code and kind; a stock has one of a kind a day", () => {
  const { members, records } = theme();
  const stages = new Map([["2026-12-10", "回踩"], ["2026-12-14", "退潮"]]);
  const events = eventsOf(members, { records, stages });
  const all = [...events].flatMap(([symbol, list]) => list.map((event) => ({ symbol, ...event })));
  assert.ok(all.length > 0);
  for (const event of all) {
    assert.equal(EVENT_KINDS[event.name], event.kind, event.name);
    assert.equal(event.id, `${event.date}|${event.symbol}|${event.kind}`);
  }
  assert.equal(new Set(all.map((event) => event.id)).size, all.length, "ids are unique");
  assert.ok(all.some((event) => event.kind === "broke"));
});

test("a day carries the turnover and the seal amount its record has", () => {
  const records = new Map([["2026-12-14", record({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", o: 19.2, a: 8775885 } })]]);
  const day = daysOf("sz002268", { dates: DATES, bars: bars([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "U"]), records }).at(-1);
  assert.deepEqual([day.turnover, day.seal], [19.2, 8775885]);
  const pool = daysOf("sz002268", { dates: DATES, bars: bars([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "U"]), poolEntry: { streak: 1, turnoverPercent: 7.5, sealAmount: 1e6 } }).at(-1);
  assert.deepEqual([pool.turnover, pool.seal], [7.5, 1e6]);
  const none = daysOf("sz002268", { dates: DATES, bars: bars([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "U"]), poolEntry: { streak: 1, turnoverPercent: "x", sealAmount: NaN } }).at(-1);
  assert.deepEqual([none.turnover, none.seal], [null, null]);
});

test("a day carries the board type its record or pool entry has", () => {
  const records = new Map([["2026-12-14", record({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "T字板" } })]]);
  const flat = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "U"];
  assert.equal(daysOf("sz002268", { dates: DATES, bars: bars(flat), records }).at(-1).boardType, "T字板");
  assert.equal(daysOf("sz002268", { dates: DATES, bars: bars(flat), poolEntry: { streak: 1, boardType: "换手板" } }).at(-1).boardType, "换手板");
  assert.equal(daysOf("sz002268", { dates: DATES, bars: bars(flat) }).at(-1).boardType, null);
});

test("eventsOf takes the dragon it is given", () => {
  const { members, records, symbols } = theme();
  // 12-09 with 东信和平 as the dragon: it never broke open that day, so nobody assisted it and 电科网安 had no assist either.
  const given = eventsOf(members, { records, dragonOf: (date) => (date === "2026-12-09" ? symbols.D : symbols.A) });
  const on = (symbol, date) => given.get(symbol).filter((e) => e.date === date).map((e) => e.name);
  assert.ok(!on(symbols.A, "2026-12-09").includes("有助攻"));
  assert.ok(!on(symbols.C, "2026-12-09").includes("助攻"));
  assert.ok(!on(symbols.D, "2026-12-09").includes("助攻"));
  // The dragon given is taken whatever the member's own identity says; with no dragon that day, no assist at all.
  const none = eventsOf(members, { records, dragonOf: () => null });
  assert.ok(![...none.values()].flat().some((e) => e.name === "助攻" || e.name === "有助攻"));
  // Given as A, the same as the owner's 总龙.
  assert.deepEqual(named(eventsOf(members, { records, dragonOf: () => symbols.A }).get(symbols.C)), ["12-09 首板", "12-09 助攻 P1206"]);
});

test("the first day read is a board with the pool's count: the day before counts as one board fewer, and nobody is cut out by it", () => {
  // A member just added: no daily bars yet, only the day records. 12-02 is its fourth board.
  const records = new Map([
    ["2026-12-02", record({ sz002281: { s: 4, b: 0, f: 93500, l: 93500, t: "换手板" } })],
    ["2026-12-03", record({})],
  ]);
  const dates = DATES.slice(2, 4);
  const added = daysOf("sz002281", { dates, records });
  assert.deepEqual(added.map((day) => [day.streak, day.previousStreak]), [[4, 3], [0, 4]]);
  // Its neighbours on the list, not read yet either, had no board the day before: none was cut out.
  const members = [
    { symbol: "sz002281", name: "光迅科技", short: "跟风", days: added },
    { symbol: "sz300308", name: "中际旭创", short: "中军", days: daysOf("sz300308", { dates, records }) },
    { symbol: "sz300502", name: "新易盛", short: "中军", days: daysOf("sz300502", { dates, records }) },
  ];
  const events = eventsOf(members, { records });
  assert.deepEqual([...events.values()].flat().filter((e) => e.name === "卡位" || e.name === "被卡位"), []);
});

test("卡位 needs a stock that had at least one board the day before", () => {
  // Whatever the cutter's count of the day before says, a stock with no board then broke no run.
  const day = (more) => ({ sealed: false, streak: 0, previousStreak: 0, one: false, touched: false, first: null, last: null, broken: null, known: true, change: -1, ...more });
  const members = [
    { symbol: "A", name: "甲", short: "跟风", days: [{ date: "2026-12-02", ...day({ sealed: true, streak: 3, previousStreak: 0, first: 93500, last: 93500, broken: 0 }) }] },
    { symbol: "B", name: "乙", short: "跟风", days: [{ date: "2026-12-02", ...day() }] },
    { symbol: "C", name: "丙", short: "跟风", days: [{ date: "2026-12-02", ...day({ previousStreak: 1, touched: true }) }] },
  ];
  const events = eventsOf(members, { records: new Map() });
  assert.deepEqual(events.get("B"), []);
  assert.deepEqual(events.get("C").map((e) => [e.name, e.fact]), [["被卡位", "1 连板后断板，碰过板没封住；甲封住 3 板"]]);
});

test("the gain since a day runs from the last close before it; without one there is none", () => {
  const daily = [{ date: "2026-12-01", close: 10 }, { date: "2026-12-02", close: 11 }];
  assert.equal(gainSince({ bars: daily, since: "2026-12-02", close: 12.5 }), 25);
  assert.equal(gainSince({ bars: daily, since: "2026-12-01", close: 12.5 }), null);
  assert.equal(gainSince({ bars: [], since: "2026-12-02", close: 12.5 }), null);
  assert.equal(gainSince({ bars: daily, since: "2026-12-02", close: null }), null);
  assert.equal(gainSince({ bars: daily, since: null, close: 12.5 }), null);
  // A bar with no price is no bar.
  assert.equal(gainSince({ bars: [...daily, { date: "2026-12-03", close: null }], since: "2026-12-04", close: 11 }), 0);
});

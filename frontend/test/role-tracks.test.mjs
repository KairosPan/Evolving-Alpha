import test from "node:test";
import assert from "node:assert/strict";
import { cellOf, daysOf, eventsOf, evidenceOf, hasIdentities, hhmm, roleTone, shortRole } from "../role-tracks.mjs";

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
    days: daysOf(symbols[k], { dates: DATES, bars: bars(moves[k], { volumes: k === "A" ? v("2026-12-07") : [] }), records: coded }),
  }));
  return { members, records: coded, symbols };
}
const named = (events) => events.map((e) => `${e.date.slice(5)} ${e.name}${e.para ? ` ${e.para}` : ""}`);

test("the events of a theme: first up, ice board, turnover, 卡位, weak to strong, assist, a broken run, apart", () => {
  const { members, records, symbols } = theme();
  const events = eventsOf(members, { records });
  assert.deepEqual(named(events.get(symbols.A)), [
    "12-03 最先上板 P1614",
    "12-04 冰点板 P0174",
    "12-07 换手回封 P0177",
    "12-08 卡位 P0803",
    "12-09 弱转强 P0773",
    "12-09 有助攻 P1206",
    "12-10 断板 P0403",
    "12-14 分离 P1277",
  ]);
  const a = events.get(symbols.A);
  assert.equal(a[0].fact, "首板 09:32 封板，一次封死；名单里 2 只涨停，它第一个");
  assert.equal(a[1].fact, "全场 37 家涨停、57 家跌停，它一字");
  assert.equal(a[2].fact, "3 板炸 4 次，10:33 封回；量是前一天的 10 倍");
  assert.equal(a[3].fact, "4 板 14:20 封住；格尔软件同一天断板");
  assert.equal(a[4].fact, "5 板首封 09:34，前一天最后封板是 14:20");
  assert.equal(a[5].fact, "炸 6 次；吉大正元、东信和平先封板，它 13:43 才封回");
  assert.equal(a[7].fact, "名单里别的没有涨停，它收 +4.7%");
  assert.deepEqual(named(events.get(symbols.B)), ["12-03 首板", "12-04 冰点板 P0174", "12-07 最先晋级 P1248", "12-08 被卡位 P0687"]);
  assert.equal(events.get(symbols.B).at(-1).fact, "3 连板后断板，碰过板没封住；电科网安封住 4 板");
  assert.deepEqual(named(events.get(symbols.C)), ["12-09 首板", "12-09 助攻 P1206"]);
  assert.equal(events.get(symbols.C)[1].fact, "13:29 封板，在电科网安封回（13:43）之前；自己也炸过 1 次");
  assert.deepEqual(named(events.get(symbols.D)), ["12-09 最先上板 P1614", "12-09 助攻 P1206", "12-14 断板 P0403"]);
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

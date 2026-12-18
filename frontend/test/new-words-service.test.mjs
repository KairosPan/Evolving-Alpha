import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNewWordsService } from "../new-words-service.mjs";
import { createKplArchive } from "../kpl-reasons.mjs";
import { createZzshareGate, zzshareGateStateIn } from "../zzshare-gate.mjs";
import { createStore } from "../workbench-store.mjs";
import { previousTradingDates } from "../market-calendar.mjs";

const bj = (date, hm) => Date.parse(`${date}T${hm}:00+08:00`);
const filler = (date) => [{ date, stock_code: "600999", stock_name: "填充", reason: "填充;老文字" }];
const jepa = (date) => [
  { date, stock_code: "601777", stock_name: "千里科技", reason: "物理AI;联合嵌入预测架构(JEPA)" },
  { date, stock_code: "300608", stock_name: "思特奇", reason: "物理AI+数据安全;联合嵌入预测架构(JEPA)" },
];
const thsFiller = { up: { sh600999: { s: 1, f: 93000, n: "填充", r: "填充+物理AI+数据安全" } }, totals: { up: 1 }, reasons: true };

function rig({ start = bj("2026-12-16", "15:00"), history = true, fetchKpl, thsOf, dueHm = "20:30" } = {}) {
  const clock = { at: start };
  const now = () => new Date(clock.at);
  const data = createStore({ dir: mkdtempSync(join(tmpdir(), "nw-data-")) });
  const cache = createStore({ dir: mkdtempSync(join(tmpdir(), "nw-cache-")) });
  const archive = createKplArchive({ getStore: () => cache, now });
  if (history)
    for (const day of previousTradingDates("2026-12-16", 20))
      archive.record(day, { slot: "backfill", at: new Date(bj(day, "18:00")).toISOString(), ok: true, ms: 1, data: filler(day) });
  const asked = [];
  const service = createNewWordsService({
    store: data, getCacheStore: () => cache, archive, now,
    gate: createZzshareGate({ now, state: zzshareGateStateIn(() => cache), sleep: async (ms) => { clock.at += ms; } }),
    fetchKpl: async (date) => { asked.push({ date, at: clock.at }); return (fetchKpl ?? ((d) => (d === "2026-12-16" ? jepa(d) : filler(d))))(date); },
    thsOf: thsOf ?? (() => thsFiller),
    reviewDueAt: (date) => bj(date, dueHm),
    log: () => {},
  });
  const at = async (date, hm) => { clock.at = bj(date, hm); await service.tick(); };
  return { clock, service, asked, archive, data, cache, at };
}
const slotsOf = (archive, date) => archive.fetches(date).map((item) => item.slot);

test("one fetch at each of 15:40, 17:30, twenty minutes before the review and 08:40 the next morning", async () => {
  const r = rig();
  for (const hm of ["15:39", "15:40", "15:41", "17:29", "17:30", "18:00", "20:09", "20:10", "20:30", "23:59"]) await r.at("2026-12-16", hm);
  await r.at("2026-12-17", "08:39");
  await r.at("2026-12-17", "08:40");
  await r.at("2026-12-17", "09:00");
  assert.deepEqual(slotsOf(r.archive, "2026-12-16"), ["15:40", "17:30", "preclose", "morning"]);
  assert.equal(r.asked.length, 4);
  // Each fetch is followed by a run of the rule.
  const runs = r.data.readLines("new-words.jsonl").records.filter((x) => x.kind === "run");
  assert.deepEqual(runs.map((x) => x.slot), ["15:40", "17:30", "preclose", "morning"]);
});

test("the third fetch follows the review's time", async () => {
  const r = rig({ dueHm: "21:30" });
  await r.at("2026-12-16", "20:10");
  await r.at("2026-12-16", "21:09");
  assert.deepEqual(slotsOf(r.archive, "2026-12-16"), ["17:30"]);
  await r.at("2026-12-16", "21:10");
  assert.deepEqual(slotsOf(r.archive, "2026-12-16"), ["17:30", "preclose"]);
});

test("a fetch that failed is not chased: the next one waits for its own time", async () => {
  let fail = true;
  const r = rig({ fetchKpl: (date) => { if (fail) throw new Error("连不上"); return jepa(date); } });
  await r.at("2026-12-16", "15:40");
  fail = false;
  for (const hm of ["15:41", "16:30", "17:29"]) await r.at("2026-12-16", hm);
  assert.equal(r.asked.length, 1);
  await r.at("2026-12-16", "17:30");
  assert.equal(r.asked.length, 2);
  assert.deepEqual(r.archive.fetches("2026-12-16").map((x) => x.ok), [false, true]);
});

test("a service started late fetches only the last time due, not the ones before", async () => {
  const r = rig();
  await r.at("2026-12-16", "19:00");
  assert.deepEqual(slotsOf(r.archive, "2026-12-16"), ["17:30"]);
});

test("the history is filled from 17:35, oldest first, ten days a Beijing day at most", async () => {
  const r = rig({ history: false });
  await r.at("2026-12-16", "17:34");
  const before = r.asked.length; // the 17:30 fetch of the day
  for (let minute = 35; minute < 59; minute++) await r.at("2026-12-16", `17:${minute}`);
  const filled = r.asked.slice(before).map((x) => x.date);
  const wanted = previousTradingDates("2026-12-16", 20).reverse();
  assert.deepEqual(filled, wanted.slice(0, 10));
  // The next Beijing day goes on with the rest.
  for (let minute = 35; minute < 59; minute++) await r.at("2026-12-17", `17:${minute}`);
  const next = r.asked.filter((x) => x.at >= bj("2026-12-17", "17:35") && x.date !== "2026-12-17").map((x) => x.date);
  assert.deepEqual(next.slice(0, 10), [...wanted.slice(10), "2026-12-16"].slice(0, 10));
});

test("zzshare down all day: the runs are kept all the same, by Tonghuashun alone, and say why", async () => {
  const thsDay = { up: { sh601777: { s: 1, f: 92500, n: "千里科技", r: "JEPA+智能驾驶" }, sz300608: { s: 1, f: 93021, n: "思特奇", r: "参股考拉悠然(JEPA概念)+算力" } }, totals: { up: 2 }, reasons: true };
  const r = rig({ fetchKpl: () => { throw Object.assign(new Error("超时"), { code: "PROVIDER_TIMEOUT" }); },
    thsOf: (date) => (date === "2026-12-16" ? thsDay : thsFiller) });
  await r.at("2026-12-16", "15:40");
  const [run] = r.data.readLines("new-words.jsonl").records;
  assert.equal(run.kplOk, false);
  assert.match(run.kplError, /zzshare 15:40 没回应/);
  assert.equal(run.result.sources.kpl.why, "down");
  assert.deepEqual(run.result.words.map((x) => x.word), ["JEPA"]);
  const view = r.service.viewOf("2026-12-16", { themes: [], state: null });
  assert.match(view.notes[0], /^开盘啦口径今天没取到（zzshare 15:40 没回应/);
});

test("the view is of the day's latest run, read against the list now", async () => {
  const r = rig();
  await r.at("2026-12-16", "17:30");
  const view = r.service.viewOf("2026-12-16", { themes: [], state: null });
  assert.equal(view.items[0].title, "JEPA：2 家——千里科技、思特奇");
  assert.equal(view.items[0].lines[0], "开盘啦口径 2 家、同花顺口径 0 家（17:30 取的）");
  const listed = r.service.viewOf("2026-12-16", { themes: [{ id: "j", name: "JEPA", reasonWords: ["JEPA"] }], state: null });
  assert.deepEqual(listed.items[0].lines, ["去向：已在名单（题材 JEPA）"]);
  assert.equal(r.service.viewOf("2026-12-15", { themes: [], state: null }), null);
});

test("the words of the two trading days before come back as reported before", async () => {
  const r = rig({ fetchKpl: (date) => (date >= "2026-12-16" ? jepa(date) : filler(date)) });
  await r.at("2026-12-16", "17:30");
  await r.at("2026-12-17", "17:30");
  const view = r.service.viewOf("2026-12-17", { themes: [], state: null });
  assert.equal(view.items.length, 0);
  assert.deepEqual(view.earlier, ["前几天报过：JEPA 今天开盘啦口径 2 家、同花顺口径 0 家，等定稿那一轮交模型认"]);
});

test("on a Saturday and on Monday before the close, the day is Friday's; its next-morning fetch is Saturday 08:40", async () => {
  const r = rig({ start: bj("2026-12-18", "15:00") });
  await r.at("2026-12-19", "08:40");
  await r.at("2026-12-21", "09:00");
  assert.deepEqual(slotsOf(r.archive, "2026-12-18"), ["morning"]);
  assert.deepEqual(slotsOf(r.archive, "2026-12-21"), []);
});

test("a slot whose answer could not be kept is still not asked again", async () => {
  const r = rig();
  const record = r.archive.record;
  r.archive.record = () => { throw new Error("disk full"); };
  await r.at("2026-12-16", "15:40");
  await r.at("2026-12-16", "15:41");
  r.archive.record = record;
  assert.equal(r.asked.length, 1);
});

test("each run has an id; closeInputOf gives the day's last run before the morning, with the two days before", async () => {
  const { service, at } = rig();
  await at("2026-12-16", "15:40");
  await at("2026-12-16", "20:10");
  await at("2026-12-17", "08:40");
  const input = service.closeInputOf("2026-12-16");
  assert.equal(input.record.slot, "preclose");
  assert.equal(typeof input.record.id, "string");
  assert.ok(input.record.id.length > 0);
  assert.deepEqual(input.earlier.map((item) => item.date), []);
  assert.equal(service.closeInputOf("2026-12-18"), null);
});

test("during the session: Tonghuashun's new words of the pool as it stands, history read once a day, nothing written", async () => {
  let reads = 0;
  const r = rig({ start: bj("2026-12-16", "10:00"), thsOf: (date) => { reads += 1; return thsFiller; } });
  const pool = [{ symbol: "sh601777", name: "千里科技", streak: 1, firstSealTime: 93000 }, { symbol: "sz300608", name: "思特奇", streak: 2, firstSealTime: 94000 }, { symbol: "sh600999", name: "填充", streak: 1 }];
  const tags = new Map([["sh601777", ["JEPA", "智能驾驶"]], ["sz300608", ["参股考拉悠然（JEPA概念）"]], ["sh600999", ["填充"]]]);
  const first = r.service.intradayOf({ date: "2026-12-16", pool, tags, themes: [], state: null });
  assert.deepEqual(first, [{ word: "JEPA", count: 2 }]);
  const after = reads;
  assert.deepEqual(r.service.intradayOf({ date: "2026-12-16", pool, tags, themes: [], state: null }), first);
  assert.equal(reads, after, "the history is kept for the day");
  assert.deepEqual(r.service.intradayOf({ date: "2026-12-16", pool, tags, themes: [{ id: "j", name: "JEPA", reasonWords: ["JEPA"] }], state: null }), []);
  assert.equal(r.data.readLines("new-words.jsonl").records.length, 0);
});

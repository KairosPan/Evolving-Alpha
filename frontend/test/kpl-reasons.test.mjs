import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKplArchive, fetchKplReasons, kplDayOf, normalizeReason as n } from "../kpl-reasons.mjs";
import { createStore } from "../workbench-store.mjs";

const row = (date, code, name, reason) => ({ date, stock_code: code, stock_name: name, reason });

test("rows of another day are left out and counted; \\r\\n and \\n are one version", () => {
  const day = kplDayOf([
    row("2026-12-16", "002050", "千里科技", "物理AI；据报道……\r\n\r\n1. 物理AI：……"),
    row("2026-12-16", "002050", "千里科技", "物理AI；据报道……\n\n1. 物理AI：……"),
    row("2026-12-15", "002050", "千里科技", "别的日子"),
  ], "2026-12-16");
  assert.equal(day.otherDays, 1);
  assert.equal(day.stocks.length, 1);
  // NFKC also turns "；" into ";" and "……" into "......".
  assert.deepEqual(day.stocks[0].versions, [n("物理AI；据报道……\n\n1. 物理AI：……")]);
  assert.equal(day.stocks[0].head, "物理AI");
  assert.equal(day.stocks[0].body, n("据报道……\n\n1. 物理AI：……"));
});

test("the main version is the one seen most; a tie goes to the first seen", () => {
  const most = kplDayOf([
    row("2026-12-16", "300608", "思特奇", "A；一"),
    row("2026-12-16", "300608", "思特奇", "B；二"),
    row("2026-12-16", "300608", "思特奇", "B；二"),
  ], "2026-12-16").stocks[0];
  assert.equal(most.main, n("B；二"));
  assert.deepEqual(most.versions, [n("A；一"), n("B；二")]);
  const tie = kplDayOf([row("2026-12-16", "300608", "思特奇", "A；一"), row("2026-12-16", "300608", "思特奇", "B；二")], "2026-12-16").stocks[0];
  assert.equal(tie.main, n("A；一"));
});

test("full-width letters and trailing spaces are made one with their plain form", () => {
  const stock = kplDayOf([
    row("2026-12-16", "300608", "思特奇", "ＪＥＰＡ；正文  \n下一行"),
    row("2026-12-16", "300608", "思特奇", "JEPA；正文\n下一行"),
  ], "2026-12-16").stocks[0];
  assert.deepEqual(stock.versions, ["JEPA;正文\n下一行"]);
});

test("a Beijing exchange stock is marked", () => {
  const day = kplDayOf([row("2026-12-16", "920001", "北交一号", "X；y"), row("2026-12-16", "832000", "北交二号", "X；y"), row("2026-12-16", "600376", "首开股份", "X；y")], "2026-12-16");
  assert.deepEqual(day.stocks.map((s) => s.bj), [true, true, false]);
});

test("a row without a code or a reason is skipped", () => {
  const day = kplDayOf([row("2026-12-16", "", "x", "A；b"), row("2026-12-16", "600376", "首开股份", null), "junk"], "2026-12-16");
  assert.equal(day.stocks.length, 0);
});

test("fetch: the date asked, the two headers, no cookie; the rows back", async () => {
  const seen = [];
  const rows = await fetchKplReasons("2026-12-16", { fetchImpl: async (url, options) => {
    seen.push({ url, headers: options.headers });
    return new Response(JSON.stringify({ code: 20000, message: "success", data: [row("2026-12-16", "600376", "首开股份", "A；b")] }));
  } });
  assert.equal(rows.length, 1);
  assert.equal(seen[0].url, "https://api.zizizaizai.com/v3/open/review/uplimit/reason?date1=2026-12-16");
  assert.deepEqual(seen[0].headers, { "sdk-key": "anonymous", "Accept-Encoding": "gzip" });
});

test("fetch: a code other than 20000, or data that is not a list, is a format error", async () => {
  const answer = (body) => ({ fetchImpl: async () => new Response(JSON.stringify(body)) });
  await assert.rejects(fetchKplReasons("2026-12-16", answer({ code: 40100, data: [] })), { code: "PROVIDER_FORMAT" });
  await assert.rejects(fetchKplReasons("2026-12-16", answer({ code: 20000, data: {} })), { code: "PROVIDER_FORMAT" });
  await assert.rejects(fetchKplReasons("2026/12/16", answer({ code: 20000, data: [] })), RangeError);
});

const archiveIn = (now = () => new Date("2026-12-16T12:10:00Z")) => {
  const dir = mkdtempSync(join(tmpdir(), "kpl-"));
  const store = createStore({ dir });
  return { dir, store, archive: createKplArchive({ getStore: () => store, now }) };
};

test("each fetch is kept with its time, slot, rows and time taken; the same data again is kept as 'same'", () => {
  const { store, archive } = archiveIn();
  const data = [row("2026-12-16", "600376", "首开股份", "A；b")];
  archive.record("2026-12-16", { slot: "15:40", at: "2026-12-16T07:40:00.000Z", ok: true, ms: 1200, data });
  archive.record("2026-12-16", { slot: "17:30", at: "2026-12-16T09:30:00.000Z", ok: true, ms: 900, data: structuredClone(data) });
  archive.record("2026-12-16", { slot: "preclose", at: "2026-12-16T12:10:00.000Z", ok: false, ms: 15000, error: "超时" });
  const file = store.readJson("kpl-reasons-2026-12-16.json", null);
  assert.equal(file.fetches.length, 3);
  assert.deepEqual(file.fetches[0].data, data);
  assert.equal(file.fetches[0].rows, 1);
  assert.equal(file.fetches[1].same, true);
  assert.equal(file.fetches[1].data, undefined);
  assert.equal(file.fetches[2].ok, false);
  assert.equal(file.fetches[2].error, "超时");
});

test("dayOf keeps every version of every successful fetch in its texts; null when none succeeded", () => {
  const { archive } = archiveIn();
  assert.equal(archive.dayOf("2026-12-16"), null);
  archive.record("2026-12-16", { slot: "15:40", at: "2026-12-16T07:40:00.000Z", ok: true, ms: 1, data: [row("2026-12-16", "300608", "思特奇", "A；一")] });
  archive.record("2026-12-16", { slot: "17:30", at: "2026-12-16T09:30:00.000Z", ok: true, ms: 1, data: [row("2026-12-16", "300608", "思特奇", "B；二"), row("2026-12-16", "300608", "思特奇", "B；二")] });
  const day = archive.dayOf("2026-12-16");
  assert.deepEqual(day.texts, [n("A；一"), n("B；二")]);
  assert.equal(day.lastOkAt, "2026-12-16T09:30:00.000Z");
});

test("files older than 60 days are emptied", () => {
  const { store, archive } = archiveIn(() => new Date("2026-12-16T12:00:00Z"));
  store.writeJson("kpl-reasons-2026-10-01.json", { v: 1, date: "2026-10-01", fetches: [{ ok: true, data: [] }] });
  store.writeJson("kpl-reasons-2026-11-01.json", { v: 1, date: "2026-11-01", fetches: [{ ok: true, data: [] }] });
  archive.prune();
  assert.deepEqual(store.readJson("kpl-reasons-2026-10-01.json", null).fetches, []);
  assert.equal(store.readJson("kpl-reasons-2026-11-01.json", null).fetches.length, 1);
});

test("today's stocks are those of the last successful fetch; every version of the day is kept for the history", () => {
  const { archive } = archiveIn();
  const a = [row("2026-12-16", "300608", "思特奇", "A;一"), row("2026-12-16", "600001", "甲", "X;y")];
  archive.record("2026-12-16", { slot: "15:40", at: "2026-12-16T07:40:00.000Z", ok: true, ms: 1, data: a });
  archive.record("2026-12-16", { slot: "17:30", at: "2026-12-16T09:30:00.000Z", ok: true, ms: 1, data: structuredClone(a) });
  archive.record("2026-12-16", { slot: "preclose", at: "2026-12-16T12:10:00.000Z", ok: true, ms: 1, data: [row("2026-12-16", "300608", "思特奇", "B;二")] });
  const day = archive.dayOf("2026-12-16");
  assert.deepEqual(day.stocks.map((s) => [s.code, s.main]), [["300608", "B;二"]]);
  assert.deepEqual(day.texts.sort(), ["A;一", "B;二", "X;y"]);
});

test("an answer with no row of the day is kept with its count of other days' rows, and is not a day had", () => {
  const { archive } = archiveIn();
  const entry = archive.record("2026-12-16", { slot: "backfill", at: "2026-12-16T10:00:00.000Z", ok: true, ms: 1, data: [row("2026-12-15", "600001", "甲", "X;y")] });
  assert.equal(entry.otherDays, 1);
  assert.equal(archive.dayOf("2026-12-16"), null);
  archive.record("2026-12-17", { slot: "backfill", at: "2026-12-17T10:00:00.000Z", ok: true, ms: 1, data: [] });
  assert.equal(archive.dayOf("2026-12-17"), null);
});

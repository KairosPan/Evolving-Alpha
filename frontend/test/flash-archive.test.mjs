import test from "node:test";
import assert from "node:assert/strict";
import { createFlashArchive } from "../flash-archive.mjs";

function memoryStore() {
  const files = new Map();
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback),
    writeJson: (name, value) => { files.set(name, structuredClone(value)); },
    names: (prefix) => [...files.keys()].filter((name) => name.startsWith(prefix)).sort() };
}
// 真的快讯编号是 "flash:123" 这样的；时间是北京时间到分钟。
const flash = (id, time, title) => ({ id, time, title, summary: "摘要不存", url: `https://example.test/${id}`, text: "正文不存", about: [{ symbol: "sh600000" }] });

test("every flash is kept by its day, once, with its title, time and link only", () => {
  const store = memoryStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会开幕"), flash("b", "2026-12-15 10:02", "华为昇腾新品发布")]), 2);
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会开幕")]), 0);
  assert.deepEqual(store.files.get("flash-2026-12-14.json"), { v: 1, items: [{ id: "a", time: "2026-12-14 09:31", title: "量子大会开幕", url: "https://example.test/a" }] });
  assert.deepEqual(archive.status(), { days: 2, items: 2, oldest: "2026-12-14" });
});

test("find gives the day's titles that name a word, oldest first, capped", () => {
  const store = memoryStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  archive.add([flash("a", "2026-12-14 14:00", "量子科技午后走强"), flash("b", "2026-12-14 09:31", "量子大会开幕"), flash("c", "2026-12-14 10:00", "白酒走弱"), flash("d", "2026-12-13 20:00", "国盾量子发布操作系统")]);
  assert.deepEqual(archive.find({ dates: ["2026-12-14"], words: ["量子", "x"] }).map((item) => item.id), ["b", "a"]);
  assert.deepEqual(archive.find({ dates: ["2026-12-13", "2026-12-14"], words: ["量子"], max: 2 }).map((item) => item.id), ["d", "b"]);
  assert.deepEqual(archive.find({ dates: ["2026-12-14"], words: [] }), []);
});

test("days older than the keep are emptied; a store that cannot write is not an error", () => {
  const store = memoryStore();
  let clock = new Date("2026-10-20T03:00:00Z");
  const archive = createFlashArchive({ getStore: () => store, now: () => clock, keepDays: 45 });
  archive.add([flash("old", "2026-10-20 10:00", "旧的")]);
  clock = new Date("2026-12-15T03:00:00Z");
  archive.add([flash("new", "2026-12-15 10:00", "新的")]);
  assert.deepEqual(store.files.get("flash-2026-10-20.json"), { v: 1, items: [] });
  const broken = createFlashArchive({ getStore: () => ({ readJson: () => { throw new Error("x"); }, writeJson: () => { throw new Error("x"); }, names: () => [] }) });
  assert.equal(broken.add([flash("a", "2026-12-15 10:00", "标题")]), 0);
  assert.deepEqual(broken.find({ dates: ["2026-12-15"], words: ["标题"] }), []);
});

test("one unreadable day file does not stop the other days", () => {
  const store = memoryStore();
  const read = store.readJson;
  store.readJson = (name, fallback) => { if (name === "flash-2026-12-14.json") throw new SyntaxError("bad json"); return read(name, fallback); };
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会"), flash("b", "2026-12-15 10:02", "量子新品")]), 2);
  assert.deepEqual(store.files.get("flash-2026-12-14.json").items.map((item) => item.id), ["a"]);
  assert.deepEqual(archive.find({ dates: ["2026-12-14", "2026-12-15"], words: ["量子"] }).map((item) => item.id), ["b"]);
  assert.deepEqual(archive.status(), { days: 1, items: 1, oldest: "2026-12-15" });
});

test("a day that cannot be read for another reason is not written over", () => {
  const store = memoryStore();
  store.files.set("flash-2026-12-14.json", { v: 1, items: [{ id: "keep", time: "2026-12-14 09:00", title: "量子旧闻", url: "" }] });
  const read = store.readJson;
  store.readJson = (name, fallback) => { if (name === "flash-2026-12-14.json") throw Object.assign(new Error("denied"), { code: "EACCES" }); return read(name, fallback); };
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会"), flash("b", "2026-12-15 10:02", "量子新品")]), 1);
  assert.deepEqual(store.files.get("flash-2026-12-14.json").items.map((item) => item.id), ["keep"]);
  assert.ok(store.files.has("flash-2026-12-15.json"));
});

test("a flash older than the keep is not archived", () => {
  const store = memoryStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z"), keepDays: 45 });
  assert.equal(archive.add([flash("old", "2026-10-20 10:00", "旧的"), flash("edge", "2026-10-31 10:00", "边界"), flash("new", "2026-12-15 10:00", "新的")]), 2);
  assert.equal(store.files.has("flash-2026-10-20.json"), false);
});

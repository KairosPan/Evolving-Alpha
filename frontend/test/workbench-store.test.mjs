import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, appendFile, readdir } from "node:fs/promises";
import * as nodeFs from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, resolveCacheDir, resolveDataDir } from "../workbench-store.mjs";

const fresh = async () => join(await mkdtemp(join(tmpdir(), "wb-")), "data");

test("data dir comes from the env var, else ~/.lunhui/workbench", () => {
  assert.equal(resolveDataDir({ LUNHUI_WORKBENCH_DATA: "/x/y" }, "/home/u"), "/x/y");
  assert.equal(resolveDataDir({}, "/home/u"), "/home/u/.lunhui/workbench");
});

test("the cache dir is a separate place: its own env var, else ~/.lunhui/workbench-cache", () => {
  assert.equal(resolveCacheDir({ LUNHUI_WORKBENCH_CACHE: "/x/c" }, "/home/u"), "/x/c");
  assert.equal(resolveCacheDir({}, "/home/u"), "/home/u/.lunhui/workbench-cache");
  assert.equal(resolveCacheDir({ LUNHUI_WORKBENCH_DATA: "/x/y" }, "/home/u"), "/home/u/.lunhui/workbench-cache", "moving the data does not move the cache into it");
});

test("reading never creates anything", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  assert.deepEqual(store.readJson("watchlist.json", { a: 1 }), { a: 1 });
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [], damaged: 0 });
  assert.equal(existsSync(dir), false);
});

test("json round-trips atomically with private permissions", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.writeJson("themes.json", { v: 1 });
  assert.deepEqual(store.readJson("themes.json", null), { v: 1 });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "themes.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["themes.json"]); // no temp file left behind
});

test("a half-written last line is skipped and counted, not fatal", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.appendLine("trades.jsonl", { id: "a" });
  store.appendLine("trades.jsonl", { id: "b" });
  await appendFile(join(dir, "trades.jsonl"), '{"id":"c"');
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [{ id: "a" }, { id: "b" }], damaged: 1 });
});

test("an append after a half-written last line keeps the new record", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.appendLine("trades.jsonl", { id: "a" });
  await appendFile(join(dir, "trades.jsonl"), '{"id":"c"');
  store.appendLine("trades.jsonl", { id: "d" });
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [{ id: "a" }, { id: "d" }], damaged: 1 });
});

test("lines that parse but are not objects are counted as damaged", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.appendLine("trades.jsonl", { id: "a" });
  await appendFile(join(dir, "trades.jsonl"), 'null\n42\n["x"]\n');
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [{ id: "a" }], damaged: 3 });
});

test("final fix M4: each append and each JSON write is flushed to disk before it counts", async () => {
  const dir = await fresh();
  const log = [];
  // The real file system, with fsync and rename recorded in the order they happen.
  const fs = {
    ...nodeFs,
    fsyncSync: (fd) => { log.push(["fsync", fd]); return nodeFs.fsyncSync(fd); },
    renameSync: (from, to) => { log.push(["rename", from, to]); return nodeFs.renameSync(from, to); },
    closeSync: (fd) => { log.push(["close", fd]); return nodeFs.closeSync(fd); },
  };
  const store = createStore({ dir, fs });
  const fsyncs = () => log.filter(([what]) => what === "fsync").length;

  store.appendLine("trades.jsonl", { id: "a" });
  assert.equal(fsyncs(), 1);
  await appendFile(join(dir, "trades.jsonl"), '{"id":"c"'); // a half-written last line
  store.appendLine("trades.jsonl", { id: "d" });
  assert.equal(fsyncs(), 2);
  // Still a fresh line after an unterminated one, and still private.
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [{ id: "a" }, { id: "d" }], damaged: 1 });
  assert.equal((await stat(join(dir, "trades.jsonl"))).mode & 0o777, 0o600);

  log.length = 0;
  store.writeJson("themes.json", { v: 1 });
  assert.equal(fsyncs(), 1);
  // The temp file is flushed and closed before it replaces the real one.
  const [fsync, close, rename] = log;
  assert.deepEqual([fsync[0], close[0], rename[0]], ["fsync", "close", "rename"]);
  assert.equal(fsync[1], close[1], "the file flushed is the file written");
  assert.equal(rename[2], join(dir, "themes.json"));
  assert.deepEqual(store.readJson("themes.json", null), { v: 1 });
  assert.deepEqual(await readdir(dir), ["themes.json", "trades.jsonl"]);
});

test("final fix M4: a write that cannot be flushed leaves no temp file and the saved file as it was", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.writeJson("themes.json", { v: 1 });
  const failing = createStore({ dir, fs: { ...nodeFs, fsyncSync: () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } } });
  assert.throws(() => failing.writeJson("themes.json", { v: 2 }), /EIO/);
  assert.deepEqual(store.readJson("themes.json", null), { v: 1 });
  assert.deepEqual(await readdir(dir), ["themes.json"]);
});

test("file names are restricted", () => {
  const store = createStore({ dir: "/nonexistent" });
  for (const bad of ["../x.json", "a/b.json", "x.txt", "X.json"])
    assert.throws(() => store.readJson(bad, null), RangeError);
});

test("names lists the files with a prefix, sorted, and never creates the directory", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  assert.deepEqual(store.names("looks-"), []);
  assert.equal(existsSync(dir), false);
  store.appendLine("looks-2026-12-07.jsonl", { a: 1 });
  store.appendLine("looks-2026-12-04.jsonl", { a: 1 });
  store.writeJson("watchlist.json", { a: 1 });
  nodeFs.writeFileSync(join(dir, "looks-x.txt"), "no");
  assert.deepEqual(store.names("looks-"), ["looks-2026-12-04.jsonl", "looks-2026-12-07.jsonl"]);
});

test("rename moves a data file and refuses an existing target or a name outside the pattern", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.appendLine("paper-account.jsonl", { id: "open" });
  store.rename("paper-account.jsonl", "paper-account-20261221-153000.jsonl");
  assert.deepEqual(store.readLines("paper-account.jsonl"), { records: [], damaged: 0 });
  assert.deepEqual(store.readLines("paper-account-20261221-153000.jsonl"), { records: [{ id: "open" }], damaged: 0 });

  // An existing target is never overwritten.
  store.appendLine("paper-account.jsonl", { id: "new" });
  assert.throws(() => store.rename("paper-account.jsonl", "paper-account-20261221-153000.jsonl"), { code: "EEXIST" });
  assert.deepEqual(store.readLines("paper-account.jsonl"), { records: [{ id: "new" }], damaged: 0 });
  assert.deepEqual(store.readLines("paper-account-20261221-153000.jsonl"), { records: [{ id: "open" }], damaged: 0 });

  assert.throws(() => store.rename("paper-account.jsonl", "../escape.jsonl"), RangeError);
  assert.throws(() => store.rename("Paper.jsonl", "paper-b.jsonl"), RangeError);
  assert.throws(() => store.rename("missing.jsonl", "other.jsonl"), { code: "ENOENT" });
  assert.deepEqual(store.names("paper-account"), ["paper-account-20261221-153000.jsonl", "paper-account.jsonl"]);
});

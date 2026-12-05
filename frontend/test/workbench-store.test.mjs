import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, appendFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, resolveDataDir } from "../workbench-store.mjs";

const fresh = async () => join(await mkdtemp(join(tmpdir(), "wb-")), "data");

test("data dir comes from the env var, else ~/.lunhui/workbench", () => {
  assert.equal(resolveDataDir({ LUNHUI_WORKBENCH_DATA: "/x/y" }, "/home/u"), "/x/y");
  assert.equal(resolveDataDir({}, "/home/u"), "/home/u/.lunhui/workbench");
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

test("file names are restricted", () => {
  const store = createStore({ dir: "/nonexistent" });
  for (const bad of ["../x.json", "a/b.json", "x.txt", "X.json"])
    assert.throws(() => store.readJson(bad, null), RangeError);
});

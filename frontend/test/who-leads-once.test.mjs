import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAnswerBook } from "../line-answers.mjs";
import { createLineService } from "../line-service.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "who-leads-once.mjs");
const DATE = "2026-12-14";
const DAYS = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"];

const hashes = (dir) => new Map(readdirSync(dir).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));

const up = (n, s, f) => ({ s, b: 0, f, l: f, t: null, n, r: "量子科技", o: 5, a: 1e8, c: 5e9 });
const day = (ups) => ({ up: ups, broken: [], down: [], totals: { up: Object.keys(ups).length, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true });
const bars = (start) => DAYS.map((date, i) => ({ date, close: Math.round(start * 1.1 ** i * 100) / 100, volumeShares: 1_000_000 + i }));

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "who-leads-once-test-"));
  const data = join(root, "workbench");
  const cache = join(root, "workbench-cache");
  mkdirSync(data);
  mkdirSync(cache);
  const store = createStore({ dir: data });
  store.writeJson("themes.json", {
    v: 1,
    themes: [{
      id: "quantum", name: "量子科技", description: "", universeNote: "",
      index: { symbol: "BK0710", name: "量子科技", source: "eastmoney" },
      cores: [{ symbol: "sz002268", name: "电科网安", role: "总龙" }],
      followers: [
        { symbol: "sz002017", name: "东信和平", role: "补涨龙" },
        { symbol: "sh603232", name: "格尔软件", role: "前龙头，被卡位" },
      ],
      reasonWords: ["量子"],
      ignition: { date: "2026-12-08", driver: "测试用的驱动" },
      catalysts: [{ date: "2026-12-09", text: "测试用的催化" }],
    }],
  });
  const themes = createThemesService({ store });
  await createLineService({ store, themes, reasons: null }).bootstrap();
  createMemoryService({ store }).recordRule({ opId: "00000000-0000-4000-8000-000000000001", text: "题材里最先上板的只是当天的龙（P0187）。", stages: ["不分阶段"], judgment: "who-leads" });
  createMemoryService({ store }).recordRule({ opId: "00000000-0000-4000-8000-000000000002", text: "退潮不接力（P0001）。" });
  const cacheStore = createStore({ dir: cache });
  cacheStore.writeJson("role-days.json", {
    v: 1, asked: 0,
    days: {
      "2026-12-08": day({ sh603232: up("格尔软件", 1, "093100"), sz002268: up("电科网安", 1, "143500"), sz002017: up("东信和平", 1, "100000") }),
      "2026-12-09": day({ sh603232: up("格尔软件", 2, "093100"), sz002268: up("电科网安", 2, "094000"), sz002017: up("东信和平", 2, "100000") }),
      "2026-12-10": day({ sz002268: up("电科网安", 3, "093500"), sz002017: up("东信和平", 3, "100000") }),
      "2026-12-11": day({ sz002268: up("电科网安", 4, "093500") }),
      "2026-12-14": day({ sz002268: up("电科网安", 5, "093500") }),
    },
  });
  const series = (start) => ({ receivedAt: Date.parse("2026-12-14T08:00:00Z"), data: { bars: bars(start), adjustment: "qfq", sourceUrl: null } });
  cacheStore.writeJson("daily-bars.json", { v: 1, entries: { "stock:sz002268": series(20), "stock:sz002017": series(10), "stock:sh603232": series(30) } });
  cacheStore.writeJson("flash-2026-12-10.json", { v: 1, items: [{ id: "kept-1", time: "2026-12-10 10:00", title: "量子通信有新进展", url: "https://example.com/k" }] });
  const headlines = join(root, "headlines.json");
  writeFileSync(headlines, JSON.stringify({ items: [{ date: "2026-12-07", title: "量子密码传闻发酵", url: "https://example.com/a", handmade: true }] }));
  return { root, data, cache, headlines };
}

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });

test("dry run builds the evidence in a temporary directory and leaves the given directories untouched", async (t) => {
  const { root, data, cache, headlines } = await fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = { data: hashes(data), cache: hashes(cache) };

  const result = run(["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum", "--no-ignition", "--headlines", headlines, "--dry"]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const out = result.stdout;
  const temp = /^临时目录：(.+)$/m.exec(out)?.[1]?.trim();
  assert.ok(temp && existsSync(temp), out);
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  // The given directories: the same files, byte for byte.
  assert.deepEqual(hashes(data), before.data);
  assert.deepEqual(hashes(cache), before.cache);
  assert.ok(!temp.startsWith(data) && !temp.startsWith(cache));

  // The evidence, written into the temporary directory, as the model would get it.
  assert.match(out, /证据：\d+ 字节/);
  assert.match(out, /只建了证据，没调模型/);
  const evidence = JSON.parse(readFileSync(join(temp, "evidence.json"), "utf8"));
  assert.equal(evidence.date, DATE);
  assert.ok(evidence.stocks.length > 0);
  assert.ok(evidence.events.length > 0);
  // --no-ignition: the copy has no ignition, so the evidence asks for one.
  assert.equal(evidence.ignition.kept, undefined);
  assert.ok(Array.isArray(evidence.ignition.candidates));
  const copiedTheme = JSON.parse(readFileSync(join(temp, "data", "themes.json"), "utf8")).themes[0];
  assert.equal(copiedTheme.ignition, undefined);
  assert.equal(copiedTheme.catalysts, undefined);
  // The owner's identities are taken out of the stocks and events.
  assert.doesNotMatch(JSON.stringify({ stocks: evidence.stocks, events: evidence.events, table: evidence.table }), /总龙|补涨龙|前龙头/);
  // No link and no paragraph number reach the model; the handmade headline is in the archive copy and named so.
  assert.doesNotMatch(JSON.stringify(evidence), /https?:|P\d{4}/);
  assert.deepEqual(evidence.rules, [{ id: "r1", text: "题材里最先上板的只是当天的龙。" }], "only the rules of this judgment");
  assert.match(out, /规矩 1 条里有 1 条带段落号/);
  assert.match(readFileSync(join(temp, "evidence-note.txt"), "utf8"), /手工标题[\s\S]*2026-12-07 09:00 量子密码传闻发酵/);
  assert.ok(existsSync(join(temp, "cache", "flash-2026-12-07.json")));
  // The flashes the workbench kept are copied too, and found like any other.
  assert.ok(existsSync(join(temp, "cache", "flash-2026-12-10.json")));
  assert.ok(evidence.news.some((item) => item.title === "量子通信有新进展"));
  // Nothing was asked of the model.
  assert.equal(existsSync(join(temp, "runs")), false);
  assert.equal(existsSync(join(temp, "calls.jsonl")), false);
});

test("without --dry or --yes it only says it would call the model", async (t) => {
  const { root, data, cache } = await fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /会真实调用一次模型/);
  assert.doesNotMatch(result.stdout, /^临时目录/m);
});

test("--work reuses an earlier run's directory, so its stored answer is the next day's previous", async (t) => {
  const { root, data, cache } = await fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const before = { data: hashes(data), cache: hashes(cache) };
  const args = ["--data", data, "--cache", cache, "--theme", "quantum", "--work", work, "--dry"];

  const first = run(["--date", "2026-12-11", ...args]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, /复制进新的工作目录/);
  assert.equal(/^临时目录：(.+)$/m.exec(first.stdout)?.[1]?.trim(), join(realpathSync(root), "work"));
  assert.ok(existsSync(join(work, "data", "themes.json")));
  // As a run with --yes would have left it: the line's answer of 12-11 in the copy's answer book.
  const store = createStore({ dir: join(work, "data") });
  const lineId = JSON.parse(readFileSync(join(work, "evidence.json"), "utf8")).lineId;
  createAnswerBook({ store, now: () => new Date("2026-12-11T13:00:00Z"), newId: () => "a1" }).add({
    lineId, lineName: "量子科技", day: "2026-12-11", run: "r1", themeIds: ["quantum"],
    resolved: { stocks: [{ symbol: "sz002268", name: "电科网安", identity: "总龙" }], stage: { pick: "还在走", events: [] } },
    evidenceSummary: { from: "2026-12-08", ignition: null, columns: [] },
  });

  const second = run(["--date", DATE, ...args]);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.match(second.stdout, /接着用上一次的工作目录/);
  assert.doesNotMatch(second.stdout, /复制进/);
  assert.match(second.stdout, /上一次的答案：2026-12-11/);
  const evidence = JSON.parse(readFileSync(join(work, "evidence.json"), "utf8"));
  assert.equal(evidence.date, DATE);
  assert.equal(evidence.previous.date, "2026-12-11");
  assert.equal(evidence.previous.stage, "还在走");
  assert.deepEqual(hashes(data), before.data);
  assert.deepEqual(hashes(cache), before.cache);
});

test("--work refuses a directory it did not make", async (t) => {
  const { root, data, cache } = await fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "keep.txt"), "mine");
  const result = run(["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum", "--work", elsewhere, "--dry"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /不是这个脚本留下的工作目录/);
});

test("a work dir inside the source dirs is refused", async (t) => {
  const { root, data, cache } = await fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = { data: hashes(data), cache: hashes(cache) };
  const base = ["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum", "--dry"];
  // A new subdir of either source, either source itself, and a dir that holds a source.
  for (const work of [join(data, "run1"), join(cache, "a", "b"), data, root]) {
    const result = run([...base, "--work", work]);
    assert.equal(result.status, 2, `${work}: ${result.stdout}`);
    assert.match(result.stderr, /重叠了/);
  }
  assert.equal(existsSync(join(data, "run1")), false);
  assert.equal(existsSync(join(cache, "a")), false);
  assert.deepEqual(hashes(data), before.data);
  assert.deepEqual(hashes(cache), before.cache);
});

test("a work dir made from other sources is not reused", async (t) => {
  const one = await fixture();
  const two = await fixture();
  t.after(() => { rmSync(one.root, { recursive: true, force: true }); rmSync(two.root, { recursive: true, force: true }); });
  const work = join(one.root, "work");
  const base = ["--date", DATE, "--theme", "quantum", "--work", work, "--dry"];
  const first = run(["--data", one.data, "--cache", one.cache, ...base]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const stamp = JSON.parse(readFileSync(join(work, "who-leads-once.json"), "utf8"));
  assert.equal(stamp.data.endsWith("workbench"), true);
  const other = run(["--data", two.data, "--cache", two.cache, ...base]);
  assert.equal(other.status, 2);
  assert.match(other.stderr, /是从别的源目录复制的/);
  const same = run(["--data", one.data, "--cache", one.cache, ...base]);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /接着用上一次的工作目录/);
});

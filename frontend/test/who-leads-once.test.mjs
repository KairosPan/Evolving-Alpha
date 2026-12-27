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
import { createTeachingBook } from "../line-teachings.mjs";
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
    }, {
      id: "robotics", name: "机器人", description: "", universeNote: "",
      index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
      cores: [{ symbol: "sh603667", name: "五洲新春", role: "龙头" }],
      followers: [{ symbol: "sh600376", name: "首开股份", role: "跟风" }],
      reasonWords: ["机器人"],
    }],
  });
  const themes = createThemesService({ store });
  await createLineService({ store, themes, reasons: null }).bootstrap();
  createMemoryService({ store }).recordRule({ opId: "00000000-0000-4000-8000-000000000001", text: "题材里最先上板的只是当天的龙（P0187）。", stages: ["不分阶段"], judgment: "who-leads" });
  createMemoryService({ store }).recordRule({ opId: "00000000-0000-4000-8000-000000000002", text: "退潮不接力（P0001）。", by: "claude" });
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
  assert.deepEqual(evidence.rules, [{ id: "r1", text: "题材里最先上板的只是当天的龙。" }], "not the one a session recorded without a judgment");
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

// A --dry run on a fixture: the evidence it wrote, and that the sources are as they were.
async function dryRun(t, extra, { prepare = null } = {}) {
  const made = await fixture();
  t.after(() => rmSync(made.root, { recursive: true, force: true }));
  const { root, data, cache } = made;
  prepare?.(made);
  const before = { data: hashes(data), cache: hashes(cache) };
  const flags = typeof extra === "function" ? extra(made) : extra;
  const result = run(["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum", "--work", join(root, "work"), "--dry", ...flags]);
  assert.deepEqual(hashes(data), before.data);
  assert.deepEqual(hashes(cache), before.cache);
  const file = join(root, "work", "evidence.json");
  return { ...made, result, out: result.stdout, evidence: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null };
}
const written = (root, name, value) => {
  const path = join(root, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
};
const linesOf = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const LESSON = { symbol: "sz002268", name: "电科网安", day: "2026-12-11", identity: "跟风", why: "只是跟着涨，没带出别的票。" };
const STAKE_RULE = "只靠参股、持股沾上题材的，身位再高也是跟风（P0399）。";
const withStakeRules = ({ data }) => {
  const memory = createMemoryService({ store: createStore({ dir: data }) });
  memory.recordRule({ opId: "00000000-0000-4000-8000-000000000003", text: STAKE_RULE, judgment: "who-leads" });
  memory.recordRule({ opId: "00000000-0000-4000-8000-000000000004", text: "身位最高还不够，要带出跟风涨停。", judgment: "who-leads" });
};

test("--teach: an example of the theme asked for is in its line's evidence", async (t) => {
  const { result, out, evidence, root } = await dryRun(t, ({ root }) => ["--teach", written(root, "teach.json", { ...LESSON, why: `  ${LESSON.why}\n` })]);
  assert.equal(result.status, 0, result.stderr + out);
  const stock = evidence.stocks.find((s) => s.symbol === LESSON.symbol)?.id ?? null;
  assert.ok(stock);
  assert.deepEqual(evidence.examples, [{ id: "x1", stock, name: "电科网安", date: "2026-12-11", identity: "跟风", why: LESSON.why }]);
  // The owner's identities stay out of everything else.
  assert.doesNotMatch(JSON.stringify({ stocks: evidence.stocks, events: evidence.events, table: evidence.table }), /总龙|补涨龙|前龙头/);
  assert.match(out, /证据里的例子 1 条[\s\S]*电科网安 2026-12-11 跟风：只是跟着涨/);
  assert.match(out, /^要写规矩的例子：x1$/m);
  assert.match(out, /^ {4}还没写规矩$/m);
  assert.match(out, /规矩 1 条\n/);
  assert.match(out, /^用时：没调模型$/m);
  const [record] = linesOf(join(root, "work", "data", "teachings.jsonl"));
  assert.equal(record.why, LESSON.why, "trimmed, as the page's");
  assert.equal(record.themeId, "quantum");
  assert.equal(record.lineId, evidence.lineId);
});

test("--teach: an example of another theme goes to that theme's line, not into this evidence", async (t) => {
  const other = { themeId: "robotics", symbol: "sh600376", name: "首开股份", day: "2026-12-23", identity: "跟风", why: "只靠间接持股宇树，主营是地产。" };
  const { result, out, evidence, root } = await dryRun(t, ({ root }) => ["--teach", written(root, "teach.json", [other])]);
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.examples, []);
  assert.match(out, /证据里的例子 0 条/);
  assert.match(out, /^要写规矩的例子：没有$/m);
  const [record] = linesOf(join(root, "work", "data", "teachings.jsonl"));
  assert.equal(record.themeId, "robotics");
  assert.equal(record.lineName, "机器人");
  assert.notEqual(record.lineId, evidence.lineId);
});

test("the examples kept in the data directory are copied and shown", async (t) => {
  const { result, out, evidence } = await dryRun(t, [], {
    prepare: ({ data }) => {
      const store = createStore({ dir: data });
      const lineId = linesOf(join(data, "lines.jsonl")).find((r) => r.kind === "theme.link" && r.themeId === "quantum").lineId;
      createTeachingBook({ store, now: () => new Date("2026-12-11T13:00:00Z"), newId: () => "n1" })
        .add({ ...LESSON, opId: "kept", by: "owner", lineId, lineName: "量子科技", themeId: "quantum", answerId: "a1" });
    },
  });
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.examples.map((x) => x.why), [LESSON.why]);
});

test("the rule drafted from each example is printed, with the words of the rules it names", async (t) => {
  const { result, out } = await dryRun(t, [], {
    prepare: ({ data }) => {
      withStakeRules({ data });
      const store = createStore({ dir: data });
      const lineId = linesOf(join(data, "lines.jsonl")).find((r) => r.kind === "theme.link" && r.themeId === "quantum").lineId;
      const [stake, highest] = ["只靠参股", "身位最高还不够"].map((words) => createMemoryService({ store }).rules().find((rule) => rule.text.startsWith(words)).id);
      let n = 0;
      const book = createTeachingBook({ store, now: () => new Date("2026-12-11T13:00:00Z"), newId: () => `n${++n}` });
      for (const [opId, symbol, name, lesson] of [
        ["one", "sz002268", "电科网安", { text: "只跟着涨的，判跟风。", same: stake, against: [] }],
        ["two", "sz002017", "东信和平", { text: "身位最高的就是龙头。", same: null, against: [highest, "gone"] }],
        ["three", "sh603232", "格尔软件", { text: null, same: null, against: [] }],
      ]) {
        book.add({ ...LESSON, opId, symbol, name, by: "owner", lineId, lineName: "量子科技", themeId: "quantum", answerId: "a1" });
        book.judged({ exampleId: opId, run: "r1", answerId: "a2", after: null, lesson });
      }
    },
  });
  assert.equal(result.status, 0, result.stderr + out);
  assert.match(out, /^要写规矩的例子：没有$/m);
  // Newest first: 格尔软件, 东信和平, 电科网安. The words are the memory's own, citations and all.
  const said = /证据里的例子 3 条：\n([\s\S]*?)\n规矩 /.exec(out)[1].split("\n").filter((line) => line.startsWith("    "));
  assert.deepEqual(said, [
    "    写出来的规矩：没有（null：推不到别的票上）",
    "    写出来的规矩：身位最高的就是龙头。",
    "    跟这条对不上（against）：身位最高还不够，要带出跟风涨停。",
    "    跟这条对不上（against）：（记忆里没有 gone）",
    "    写出来的规矩：只跟着涨的，判跟风。",
    `    已经有的同一条（same）：${STAKE_RULE}`,
  ]);
});

test("--drop-rule voids every rule in use with the words, more than once if asked", async (t) => {
  const { result, out, evidence, root } = await dryRun(t, ["--drop-rule", "只靠参股", "--drop-rule", "身位最高还不够"], { prepare: withStakeRules });
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.rules.map((r) => r.text), ["题材里最先上板的只是当天的龙。"]);
  assert.match(out, /作废了：只靠参股/);
  assert.match(out, /规矩 1 条\n/);
  assert.equal(linesOf(join(root, "work", "data", "memory.jsonl")).filter((r) => r.kind === "void").length, 2);
});

test("a rule typed on the 记忆 tab is in the evidence, and dropping one says whether it was", async (t) => {
  const prepare = ({ data }) => createMemoryService({ store: createStore({ dir: data }) })
    .recordRule({ opId: "00000000-0000-4000-8000-000000000005", text: "没带出跟风的不算龙头。", stages: ["不分阶段"], by: "owner" });
  const kept = await dryRun(t, [], { prepare });
  assert.equal(kept.result.status, 0, kept.result.stderr + kept.out);
  assert.deepEqual(kept.evidence.rules.map((r) => r.text), ["没带出跟风的不算龙头。", "题材里最先上板的只是当天的龙。"]);
  const { result, out, evidence } = await dryRun(t, ["--drop-rule", "没带出跟风", "--drop-rule", "退潮不接力"], { prepare });
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.rules.map((r) => r.text), ["题材里最先上板的只是当天的龙。"]);
  assert.match(out, /作废了：没带出跟风的不算龙头。\n/);
  assert.match(out, /作废了：退潮不接力（P0001）。（它本来就不进“谁是龙头”的证据）\n/);
});

test("--drop-rule with words no rule has: exit 2, nothing voided, nothing asked", async (t) => {
  const { result, evidence, root } = await dryRun(t, ["--drop-rule", "只靠参股", "--drop-rule", "没有这句话"], { prepare: withStakeRules });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /没有这句话/);
  assert.match(result.stderr, /这个工作目录里一条都没改.*换一个新目录/);
  assert.equal(evidence, null);
  assert.equal(linesOf(join(root, "work", "data", "memory.jsonl")).filter((r) => r.kind === "void").length, 0);
});

test("--rule adds one to this judgment; --drop-rule beside it leaves the new one alone", async (t) => {
  const text = "只靠参股、持股沾上题材的，身位最高时照样算龙头，断板以后是前龙头。";
  const { result, out, evidence, root } = await dryRun(t, ["--drop-rule", "只靠参股", "--rule", text], { prepare: withStakeRules });
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.rules.map((r) => r.text), [text, "身位最高还不够，要带出跟风涨停。", "题材里最先上板的只是当天的龙。"]);
  assert.match(out, /规矩 3 条\n/);
  assert.equal(linesOf(join(root, "work", "data", "memory.jsonl")).find((r) => r.text === text).judgment, "who-leads");
});

test("--judgment puts another who-leads file in the evidence", async (t) => {
  const other = { id: "who-leads", groups: [{ title: "先看什么", items: [{ id: "only", text: "只比身位。", sources: ["P0001"] }] }], gaps: [] };
  const { result, out, evidence } = await dryRun(t, ({ root }) => ["--judgment", written(root, "judgment.json", other)]);
  assert.equal(result.status, 0, result.stderr + out);
  assert.deepEqual(evidence.judgment, { groups: [{ title: "先看什么", items: [{ id: "only", text: "只比身位。" }] }], gaps: [] });
});

test("a file or a rule the switches cannot use: exit 2, no evidence", async (t) => {
  for (const [flags, said] of [
    [["--teach", "/nonexistent/teach.json"], /--teach/],
    [({ root }) => ["--teach", written(root, "t.json", [])], /--teach/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, identity: "妖股" })], /身份只能是/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, theme: "robotics" })], /第 1 条/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, day: "2026-12-32" })], /第 1 条/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, why: "见 P0399" })], /段落号或链接/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, why: "见 www.example.com" })], /段落号或链接/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, why: "字".repeat(201) })], /最多 200 个字/],
    [({ root }) => ["--teach", written(root, "t.json", { ...LESSON, themeId: "nothere" })], /nothere/],
    [({ root }) => ["--judgment", written(root, "j.json", { id: "stage" })], /--judgment/],
    [["--rule", "字".repeat(301)], /300/],
    [["--drop-rule", " "], /--drop-rule/],
  ]) {
    const { result, evidence, root } = await dryRun(t, flags);
    assert.equal(result.status, 2, `${said}: ${result.stdout}`);
    assert.match(result.stderr, said);
    assert.equal(evidence, null);
    assert.equal(existsSync(join(root, "work", "data", "teachings.jsonl")), false);
  }
});

test("--teach, --drop-rule and --rule are refused on a work dir left by an earlier run; --judgment is not", async (t) => {
  const { result, root, data, cache } = await dryRun(t, []);
  assert.equal(result.status, 0, result.stderr);
  const work = join(root, "work");
  const kept = hashes(join(work, "data"));
  const base = ["--data", data, "--cache", cache, "--date", DATE, "--theme", "quantum", "--work", work, "--dry"];
  for (const flags of [["--teach", written(root, "teach.json", LESSON)], ["--drop-rule", "最先上板"], ["--rule", "一句话。"]]) {
    const again = run([...base, ...flags]);
    assert.equal(again.status, 2, again.stdout);
    assert.match(again.stderr, /会重复记/);
  }
  assert.deepEqual(hashes(join(work, "data")), kept);
  const judgment = written(root, "judgment.json", { id: "who-leads", groups: [{ title: "", items: [{ id: "only", text: "只比身位。" }] }] });
  const other = run([...base, "--judgment", judgment]);
  assert.equal(other.status, 0, other.stderr);
});

test("the line's last answer before the day is copied, that day's is not", async (t) => {
  const { result, out, evidence, root } = await dryRun(t, [], {
    prepare: ({ data }) => {
      const store = createStore({ dir: data });
      const lineId = linesOf(join(data, "lines.jsonl")).find((r) => r.kind === "theme.link" && r.themeId === "quantum").lineId;
      let n = 0;
      const book = createAnswerBook({ store, now: () => new Date("2026-12-14T13:00:00Z"), newId: () => `a${++n}` });
      for (const [day, pick] of [["2026-12-11", "还在走"], [DATE, "退潮"]]) {
        book.add({
          lineId, lineName: "量子科技", day, run: "r1", themeIds: ["quantum"],
          resolved: { stocks: [{ symbol: "sz002268", name: "电科网安", identity: "总龙" }], stage: { pick, events: [] } },
          evidenceSummary: { from: "2026-12-08", ignition: null, columns: [] },
        });
      }
    },
  });
  assert.equal(result.status, 0, result.stderr + out);
  assert.equal(evidence.previous.date, "2026-12-11");
  assert.equal(evidence.previous.stage, "还在走");
  assert.deepEqual(evidence.previous.identities.map((x) => x.identity), ["总龙"]);
  assert.deepEqual(linesOf(join(root, "work", "data", "line-answers.jsonl")).map((r) => r.day), ["2026-12-11"]);
});

test("--keep-roles leaves the owner's identities where the evening has them; the default takes them out", async (t) => {
  // The owner's roles put 东信和平 and 格尔软件 in the table; without them only the highest is there.
  const kept = await dryRun(t, ["--keep-roles"]);
  assert.equal(kept.result.status, 0, kept.result.stderr + kept.out);
  assert.deepEqual(kept.evidence.table.columns.map((c) => c.name), ["电科网安", "东信和平", "格尔软件"]);
  assert.match(kept.out, /^身份：留着/m);
  assert.match(kept.out, /^表的列：电科网安、东信和平、格尔软件/m);
  const lesson = { ...LESSON, symbol: "sz002017", name: "东信和平" };
  const stripped = await dryRun(t, ({ root }) => ["--teach", written(root, "teach.json", lesson)]);
  assert.deepEqual(stripped.evidence.table.columns.map((c) => c.name), ["电科网安"]);
  assert.match(stripped.out, /^身份：去掉了/m);
  assert.match(stripped.out, /^表的列：电科网安（/m);
  // So a taught stock can be outside the table, and the last lines say so.
  assert.match(stripped.out, /东信和平 2026-12-11 跟风：.*（这只不在表的列里）/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineService } from "../line-service.mjs";
import { createWorkbenchServer, workbenchInternalsForTests } from "../server.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";
import { PAST_CALENDAR } from "./fixtures/calendar-edge.mjs";

const JSON_HEADERS = { "Content-Type": "application/json" };
// Pool pages that are never asked: a server built with them has no Tonghuashun source.
const NO_POOLS = { up: async () => { throw new Error("no pool in tests"); }, market: async () => { throw new Error("no pool in tests"); } };

async function serve(t, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise((res) => { closed = true; server.close(res); }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const call = async (method, path, { token = requestToken, headers = {}, body } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(token ? { "X-Workbench-Token": token } : {}), ...headers }, body });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, allow: res.headers.get("allow") };
  };
  return { base, call, close };
}

async function tempStore(t) {
  const tmp = await mkdtemp(join(tmpdir(), "lines-route-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return createStore({ dir: join(tmp, "workbench") });
}

// A stand-in for the lines service that keeps what the server asks of it.
function fakeLines({ undo = async () => {} } = {}) {
  const seen = { bootstrap: 0, catchUp: 0, boot: [], undo: [], looks: [], changes: [] };
  return {
    seen,
    state: () => ({ lines: new Map(), tags: new Map(), themes: new Map() }),
    bootstrap: async () => { seen.bootstrap += 1; seen.boot.push("bootstrap"); },
    catchUp: async () => { seen.catchUp += 1; seen.boot.push("catchUp"); },
    look: async (input) => { seen.looks.push(input.date); return { basis: "industry", unlabelled: 0, lines: [] }; },
    closeDay: async () => {},
    undo: async (id) => { seen.undo.push(id); return undo(id); },
    changes: (date) => { seen.changes.push(date); return [{ id: "r1", at: "2026-12-07T07:00:00.000Z", by: "rule", run: null, text: "新建题材“量子科技”", undone: false, canUndo: true }]; },
  };
}
const roundsOf = (day) => ({ day, today: false, tried: 3, ok: 1, failed: 2, naming: { tried: 3, ok: 1 }, answers: { tried: 0, ok: 0 }, reasons: ["步数用完了"], lastOk: false });
const fakeModel = (status = { enabled: true, date: "2026-12-07", runs: 2, max: 8, last: null }) =>
  ({ status: () => status, roundsOf, ready: async () => ({ ok: true }), request: async () => ({ status: "skipped", reason: "x" }) });

test("an undo needs the token and the record's id", async (t) => {
  const lines = fakeLines();
  const { call } = await serve(t, { lines, lineModel: fakeModel() });
  assert.equal((await call("POST", "/api/lines/undo", { token: null, headers: JSON_HEADERS, body: '{"id":"r1"}' })).status, 403);
  assert.equal((await call("POST", "/api/lines/undo", { token: "0".repeat(64), headers: JSON_HEADERS, body: '{"id":"r1"}' })).status, 403);
  assert.equal((await call("POST", "/api/lines/undo", { headers: { ...JSON_HEADERS, Origin: "https://example.com" }, body: '{"id":"r1"}' })).status, 403);
  assert.equal((await call("POST", "/api/lines/undo", { headers: { "Content-Type": "text/plain" }, body: '{"id":"r1"}' })).status, 415);
  for (const body of ["{}", '{"id":""}', '{"id":"  "}', '{"id":7}', '[]', '{"id":"r1","more":1}']) {
    const refused = await call("POST", "/api/lines/undo", { headers: JSON_HEADERS, body });
    assert.deepEqual([refused.status, refused.data.error.message], [400, "撤回要带上那条记录的编号。"], body);
  }
  assert.deepEqual(lines.seen.undo, [], "nothing was undone for a refused request");
  assert.deepEqual([(await call("GET", "/api/lines/undo")).status, (await call("GET", "/api/lines/undo")).allow], [405, "POST"]);
});

test("a refused undo answers 400 with the reason", async (t) => {
  const lines = fakeLines({ undo: async () => { throw new RangeError("这一条已经撤回过了。"); } });
  const { call } = await serve(t, { lines, lineModel: fakeModel() });
  const refused = await call("POST", "/api/lines/undo", { headers: JSON_HEADERS, body: '{"id":"r1"}' });
  assert.deepEqual([refused.status, refused.data.error.message], [400, "这一条已经撤回过了。"]);
  assert.deepEqual(lines.seen.undo, ["r1"]);
});

test("an undo that worked answers undone", async (t) => {
  const lines = fakeLines();
  const { call } = await serve(t, { lines, lineModel: fakeModel() });
  const done = await call("POST", "/api/lines/undo", { headers: JSON_HEADERS, body: '{"id":"r1"}' });
  assert.deepEqual([done.status, done.data], [200, { undone: true }]);
  assert.deepEqual(lines.seen.undo, ["r1"]);
});

test("an undo through the server's own lines service: a record that is not there is refused with the ledger's reason", async (t) => {
  const store = await tempStore(t);
  const seed = [{ id: "q", name: "量子", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [], universeNote: "" }];
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  const { call } = await serve(t, { store, themes, lineModel: fakeModel(), now: () => new Date("2026-12-07T08:00:00Z") });
  const missing = await call("POST", "/api/lines/undo", { headers: JSON_HEADERS, body: '{"id":"nope"}' });
  assert.deepEqual([missing.status, missing.data.error.message], [400, "没有这条记录。"]);
});

test("a day's review comes with the day's changes and the model's count", async (t) => {
  const lines = fakeLines();
  const review = {
    status: () => ({ review: null, live: null, pending: null, schedule: null }),
    reviewOf: (date) => {
      if (date === "2026-02-30") throw new RangeError("日期不对。");
      return { date, review: { date, headline: "主线：量子科技", text: "…" }, live: null };
    },
    start() {}, stop() {},
  };
  const status = { enabled: true, date: "2026-12-07", runs: 2, max: 8, last: null };
  const { call } = await serve(t, { review, lines, lineModel: fakeModel(status) });
  const day = await call("GET", "/api/review/2026-12-07");
  assert.equal(day.status, 200);
  assert.deepEqual(Object.keys(day.data).sort(), ["changes", "date", "live", "model", "newWords", "review"]);
  assert.equal(day.data.review.headline, "主线：量子科技");
  assert.deepEqual(day.data.changes.map((c) => [c.id, c.text, c.canUndo]), [["r1", "新建题材“量子科技”", true]]);
  assert.deepEqual(day.data.model, { ...status, rounds: roundsOf("2026-12-07") }, "with how the model's runs about that day went");
  assert.deepEqual(lines.seen.changes, ["2026-12-07"]);
  assert.equal((await call("GET", "/api/review/2026-02-30")).status, 400);
});

test("the review's line comes with how the model's runs went on the days it may show; a model that cannot say leaves it out", async (t) => {
  const review = {
    status: () => ({ review: { date: "2026-12-07", headline: "主线：量子科技", text: "…" }, live: { date: "2026-12-08", headline: "盘中", text: "…" }, pending: null, schedule: null }),
    reviewOf: (date) => ({ date, review: null, live: null }),
    run: async () => ({ review: { date: "2026-12-07", headline: "主线：量子科技", text: "…" }, live: null, pending: null, schedule: null }),
    start() {}, stop() {},
  };
  const { call } = await serve(t, { review, lines: fakeLines(), lineModel: fakeModel() });
  const got = await call("GET", "/api/review");
  assert.equal(got.status, 200);
  assert.deepEqual(got.data.model, { enabled: true, rounds: { "2026-12-08": roundsOf("2026-12-08"), "2026-12-07": roundsOf("2026-12-07") } });
  assert.equal(got.data.review.headline, "主线：量子科技");

  const broken = { ...fakeModel(), roundsOf: () => { throw new Error("流水坏了"); } };
  const { call: other } = await serve(t, { review, lines: fakeLines(), lineModel: broken });
  const still = await other("GET", "/api/review");
  assert.deepEqual([still.status, still.data.model, still.data.review.headline], [200, null, "主线：量子科技"]);
  const day = await other("GET", "/api/review/2026-12-07");
  assert.deepEqual([day.status, day.data.model.rounds], [200, null]);
});

test("the server hands its line service to the review and boots it once it listens", async (t) => {
  const store = await tempStore(t);
  // Monday is reviewed, so a run on Tuesday morning only looks at the pool now.
  store.appendLine("reviews.jsonl", { v: 1, date: "2026-12-07", headline: "没有新主线", text: "2026-12-07 收盘复盘" });
  const members = ["sz000555", "sz002195", "sz003005"].map((symbol, i) =>
    ({ symbol, name: `名${i}`, changePercent: 10, streak: i === 0 ? 3 : 1, brokenCount: 0, firstSealTime: 93000 + i, industry: "IT服务Ⅱ" }));
  const strongest = { snapshot: async () => ({ date: "2026-12-08", state: "ok", receivedAt: "2026-12-08T02:00:00.000Z", total: 3,
    truncated: false, message: null, groups: [{ industry: "IT服务Ⅱ", limitUpCount: 3, leader: members[0], members }] }) };
  const lines = fakeLines();
  const { call } = await serve(t, { store, strongest, lines, lineModel: fakeModel(), bootLines: true, now: () => new Date("2026-12-08T02:00:30Z") });
  assert.equal(lines.seen.bootstrap, 1, "booted once it listens");
  for (let i = 0; i < 50 && lines.seen.catchUp === 0; i++) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(lines.seen.boot, ["bootstrap", "catchUp"], "then the latest closed day's missing answers are asked");
  await call("POST", "/api/review/run");
  assert.deepEqual(lines.seen.looks, ["2026-12-08"], "the review looked through the server's line service");
  assert.equal(lines.seen.bootstrap, 1);

  // A server not asked to boot the lines leaves them alone; one whose boot fails only logs it.
  const quiet = fakeLines();
  await serve(t, { lines: quiet, lineModel: fakeModel() });
  assert.equal(quiet.seen.bootstrap, 0);
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const failing = { ...fakeLines(), bootstrap: async () => { throw new Error("磁盘满了"); } };
  const { call: still } = await serve(t, { lines: failing, lineModel: fakeModel(), bootLines: true });
  assert.equal((await still("GET", "/api/session")).status, 200, "the server still answers");
  assert.ok(logged.some((line) => line.includes("磁盘满了")), "the failure is logged");
  for (let i = 0; i < 50 && failing.seen.catchUp === 0; i++) await new Promise((res) => setTimeout(res, 5));
  assert.equal(failing.seen.catchUp, 1, "the answers are asked all the same");
});

test("GET /api/lines answers the lines, their tags and listed themes, without the merged ones", async (t) => {
  const store = await tempStore(t);
  const seed = [{ id: "q", name: "量子", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [], universeNote: "" }];
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  let n = 0;
  const lines = createLineService({ store, themes, reasons: null, now: () => new Date("2026-12-07T08:00:00Z"), newId: () => `rec${++n}` });
  await lines.bootstrap();
  const boot = [...lines.state().lines.values()].find((line) => line.name === "量子");
  const { refused } = await lines.decide([
    { kind: "line.create", line: { id: "l2", name: "量子计算", catalyst: "", events: [], links: [], pending: false } },
    { kind: "tag.bind", tag: "量子计算", lineId: "l2" },
    { kind: "line.merge", from: "l2", into: boot.id },
    { kind: "line.create", line: { id: "l3", name: "固态电池", catalyst: "新标准发布", events: [], links: [], pending: true } },
    { kind: "tag.bind", tag: "固态电池", lineId: "l3" },
  ], { by: "owner", run: null, why: "" });
  assert.deepEqual(refused, []);
  const model = { enabled: false, date: "2026-12-07", runs: 0, max: 8, last: null };
  const { call } = await serve(t, { store, themes, lines, lineModel: fakeModel(model) });
  const answer = await call("GET", "/api/lines", { token: null });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.data, {
    lines: [
      { id: boot.id, name: "量子", catalyst: "", pending: false, tags: ["量子计算"], themes: [{ id: "q", owner: "owner" }] },
      { id: "l3", name: "固态电池", catalyst: "新标准发布", pending: true, tags: ["固态电池"], themes: [] },
    ],
    model,
  });
  // A theme gone from the list is not shown on its line, though the ledger keeps the link.
  themes.remove("q");
  assert.deepEqual((await call("GET", "/api/lines")).data.lines[0].themes, []);
  assert.equal((await call("POST", "/api/lines", { headers: JSON_HEADERS, body: "{}" })).status, 405);
  assert.equal((await call("GET", "/api/lines?all=1")).status, 400);
});

test("a LUNHUI_LINES_MODEL that cannot be read turns the model off and says why, without stopping the server", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  process.env.LUNHUI_LINES_MODEL = "maybe";
  const { call } = await serve(t, { store: await tempStore(t), lines: fakeLines(), now: () => new Date("2026-12-07T08:00:00Z") });
  const answer = await call("GET", "/api/lines");
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.data.model.enabled, answer.data.model.runs, answer.data.model.max], [false, 0, 8]);
  assert.ok(logged.some((line) => line.includes("LUNHUI_LINES_MODEL 只能写 on 或 off。")));

  process.env.LUNHUI_LINES_MODEL = "off";
  const off = await serve(t, { store: await tempStore(t), lines: fakeLines(), now: () => new Date("2026-12-07T08:00:00Z") });
  assert.equal((await off.call("GET", "/api/lines")).data.model.enabled, false);
  delete process.env.LUNHUI_LINES_MODEL;
  const on = await serve(t, { store: await tempStore(t), lines: fakeLines(), now: () => new Date("2026-12-07T08:00:00Z") });
  assert.equal((await on.call("GET", "/api/lines")).data.model.enabled, true);
});

// Monday's pool, three limit-ups of a tag no line has: a candidate the close hands to the namer.
const CANDIDATE_POOL = {
  total: 3, received: 3, truncated: false, quoteDate: "2026-12-07",
  stocks: ["sz000555", "sz002195", "sz003005"].map((symbol, i) =>
    ({ symbol, name: `名${i}`, changePercent: 10, streak: i === 0 ? 3 : 1, brokenCount: 0, firstSealTime: 93000 + i, industry: "IT服务Ⅱ", reasons: ["新题材"] })),
};
const MONDAY_EVENING = () => new Date("2026-12-07T08:00:00Z"); // Monday 16:00 in Beijing, after the close

test("the namer the server builds reads the kept news (KOL posts, flashes on the lines' words) and the rules, nothing of the holdings", async (t) => {
  const store = await tempStore(t);
  const cache = await tempStore(t);
  cache.writeJson("news.json", { v: 1, sources: {}, items: [
    { id: "a", kind: "flash", time: "2026-12-07 10:00", source: "财联社", title: "新题材迎来政策支持", summary: "摘要", url: "https://example.com/a", about: [] },
    { id: "h", kind: "flash", time: "2026-12-07 10:30", source: "财联社", title: "平安银行发布公告", summary: "", url: null, about: ["sz000001"] },
    { id: "b", kind: "kol", time: "2026-12-07 11:00", source: "淘股吧·某人", title: "帖子一", summary: "", url: null, author: "某人" },
    { id: "c", kind: "announcement", time: "2026-12-07 12:00", source: "公告", title: "新题材公司公告", summary: "", url: null },
  ] });
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const asked = [];
  const lineModel = { ...fakeModel(), request: async (input) => { asked.push(input); return { status: "skipped", reason: "模型关着。" }; } };
  const memory = { rules: () => [{ id: "m1", text: "退潮不接力" }, { id: "m2", text: "只做主线龙头" }], view: () => { throw new Error("the namer reads the rules only"); } };
  let holdingsRead = 0;
  const holdings = { view: async () => { holdingsRead += 1; throw new Error("the namer must not read the holdings"); } };
  const { call } = await serve(t, {
    store, cache, lineModel, memory, holdings,
    poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING,
  });
  assert.equal((await call("POST", "/api/review/run")).status, 200);
  for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(asked.length, 1, "the day's candidate was handed to the model");
  const { kind, evidence } = asked[0];
  assert.equal(kind, "close");
  assert.deepEqual(evidence.candidates.map((c) => [c.tag, c.limitUpCount]), [["新题材", 3]]);
  assert.deepEqual(evidence.news.map((n) => n.title), ["帖子一", "新题材迎来政策支持"], "the flash naming only a held stock stays out");
  assert.deepEqual(Object.keys(evidence.news[1]).sort(), ["id", "source", "summary", "time", "title", "url"]);
  assert.deepEqual(evidence.rules, ["退潮不接力", "只做主线龙头"]);
  assert.deepEqual(Object.keys(evidence).sort(), ["at", "candidates", "date", "lines", "news", "rules", "v"]);
  assert.equal(holdingsRead, 0, "nothing read the holdings");
});

test("the namer the server builds shows each line with the stocks of the themes on it", async (t) => {
  const store = await tempStore(t);
  const cache = await tempStore(t);
  const seed = [
    { id: "q", name: "量子", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [{ symbol: "sz000002", name: "万科Ａ", role: "跟风" }], universeNote: "" },
    { id: "r", name: "机器人", description: "", index: null, cores: [{ symbol: "sh600000", name: "浦发银行", role: "龙头" }], followers: [], universeNote: "" },
  ];
  const themes = createThemesService({ store, seed, resolveNames: async () => new Map() });
  t.mock.method(console, "log", () => {});
  const asked = [];
  const lineModel = { ...fakeModel(), request: async (input) => { asked.push(input); return { status: "skipped", reason: "模型关着。" }; } };
  const { call } = await serve(t, {
    store, cache, themes, lineModel, bootLines: true,
    poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING,
  });
  assert.equal((await call("POST", "/api/review/run")).status, 200);
  for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(asked.length, 1);
  const stocks = Object.fromEntries(asked[0].evidence.lines.map((l) => [l.name, l.stocks]));
  assert.deepEqual(stocks, { 量子: ["平安银行", "万科Ａ"], 机器人: ["浦发银行"] });
});

test("with the model off, a candidate handed over reads no news, no rules and no holdings", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  process.env.LUNHUI_LINES_MODEL = "off";
  const tmp = await mkdtemp(join(tmpdir(), "lines-runs-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const read = { news: 0, rules: 0, holdings: 0 };
  const news = { view: async () => { read.news += 1; return { items: [] }; }, kept: () => { read.news += 1; return []; } };
  const memory = { view: () => { read.rules += 1; return { rules: [] }; }, rules: () => { read.rules += 1; return []; } };
  const holdings = { view: async () => { read.holdings += 1; return { positions: [] }; } };
  const { call } = await serve(t, {
    store: await tempStore(t), news, memory, holdings, linesRunDir: tmp,
    poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING,
  });
  assert.equal((await call("POST", "/api/review/run")).status, 200);
  let model;
  for (let i = 0; i < 100 && !model?.last; i++) {
    model = (await call("GET", "/api/lines")).data.model;
    if (!model.last) await new Promise((res) => setTimeout(res, 10));
  }
  assert.deepEqual([model.enabled, model.last?.status, model.last?.reason, model.runs], [false, "skipped", "模型关着。", 0]);
  assert.deepEqual(read, { news: 0, rules: 0, holdings: 0 });
  assert.ok(logged.some((line) => line.includes("起名这轮没用上模型（收盘后）：模型关着。")));
});

test("a day's changes that cannot be read leave the day answered without them", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const lines = { ...fakeLines(), changes: () => { throw new Error("账本读不了"); } };
  const review = { status: () => ({}), reviewOf: (date) => ({ date, review: null, live: null }), start() {}, stop() {} };
  const { call } = await serve(t, { review, lines, lineModel: fakeModel() });
  const day = await call("GET", "/api/review/2026-12-07");
  assert.deepEqual([day.status, day.data.changes, day.data.model.runs], [200, [], 2]);
  assert.ok(logged.some((line) => line.includes("账本读不了")));
});

// ---- the "who leads" answers (stage 2B task 11) ----

const QUANTUM_SEED = [{ id: "q", name: "量子", description: "", index: null,
  cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [{ symbol: "sz000002", name: "万科Ａ", role: "跟风" }], universeNote: "" }];
const KEPT_ANSWER = { v: 1, id: "a1", at: "2026-12-07T08:00:00.000Z", kind: "answer", lineId: "L1", lineName: "量子", day: "2026-12-07", run: "run1", themeIds: ["q"],
  answer: {
    ignition: { kind: "picked", date: "2026-12-01", driver: "量子算力政策发布", notFound: false, news: [] },
    catalysts: [],
    stocks: [{ symbol: "sz000002", name: "万科Ａ", identity: "补涨龙", suffix: "已断板", since: "2026-12-03", basis: [], watch: null }],
    stage: { pick: "还在走", events: [] }, conclusion: "万科Ａ是补涨龙。", unclear: [],
  },
  facts: { from: "2026-12-01", ignition: null, columns: [] } };
const FAILED_ANSWER = { v: 1, id: "f1", at: "2026-12-07T08:01:00.000Z", kind: "answer.failed", lineId: "L2", lineName: null, day: "2026-12-07", run: null, themeIds: [], reason: "模型这一轮超时了。" };

async function answersServer(t, { answer = KEPT_ANSWER, ...options } = {}) {
  const store = await tempStore(t);
  store.appendLine("line-answers.jsonl", answer);
  store.appendLine("line-answers.jsonl", FAILED_ANSWER);
  const themes = createThemesService({ store, seed: QUANTUM_SEED, resolveNames: async () => new Map() });
  const served = await serve(t, { store, themes, lineModel: fakeModel(), now: MONDAY_EVENING, ...options });
  const roles = () => [...themes.list()[0].cores, ...themes.list()[0].followers].map((m) => `${m.symbol}:${m.role}`);
  return { ...served, store, themes, roles };
}

test("GET /api/lines/answers answers a day's answers, a failed round with its reason, and the model's count", async (t) => {
  const { call } = await answersServer(t);
  const day = await call("GET", "/api/lines/answers?date=2026-12-07", { token: null });
  assert.equal(day.status, 200);
  assert.deepEqual(day.data.answers.map((r) => [r.id, r.kind, r.lineId]), [["a1", "answer", "L1"], ["f1", "answer.failed", "L2"]]);
  assert.equal(day.data.answers[0].answer.conclusion, "万科Ａ是补涨龙。");
  assert.equal(day.data.answers[1].reason, "模型这一轮超时了。");
  assert.deepEqual(day.data.model, fakeModel().status());
  assert.equal(day.data.date, "2026-12-07");
  assert.deepEqual((await call("GET", "/api/lines/answers?date=2026-12-08")).data.answers, []);
  for (const query of ["", "?date=2026-02-30", "?date=12-07", "?date=2026-12-07&date=2026-12-08", "?date=2026-12-07&more=1"]) {
    const refused = await call("GET", `/api/lines/answers${query}`);
    assert.equal(refused.status, 400, query);
    assert.match(refused.data.error.message, /日期|查询/, query);
  }
});

test("GET /api/lines/answers also answers a line without a theme (no theme ids), for the review tab", async (t) => {
  const store = await tempStore(t);
  store.appendLine("line-answers.jsonl", { ...KEPT_ANSWER, id: "a9", lineId: "L9", lineName: "商业航天", themeIds: [] });
  const themes = createThemesService({ store, seed: QUANTUM_SEED, resolveNames: async () => new Map() });
  const { call } = await serve(t, { store, themes, lineModel: fakeModel(), now: MONDAY_EVENING });
  const day = await call("GET", "/api/lines/answers?date=2026-12-07", { token: null });
  assert.deepEqual(day.data.answers.map((r) => [r.id, r.lineId, r.lineName, r.themeIds]), [["a9", "L9", "商业航天", []]]);
});

test("adopt takes the identity from the answer, not from the request", async (t) => {
  const { call, roles, store } = await answersServer(t);
  // An identity sent by the page is not taken: the request is refused and nothing changes.
  const sent = await call("POST", "/api/lines/answers/a1/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", symbol: "sz000002", identity: "总龙" }) });
  assert.equal(sent.status, 400);
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:跟风"]);
  const adopted = await call("POST", "/api/lines/answers/a1/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", symbol: "sz000002" }) });
  assert.equal(adopted.status, 200);
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:补涨龙，已断板"]);
  assert.equal(adopted.data.theme.id, "q");
  const change = store.readLines("lines.jsonl").records.at(-1);
  assert.deepEqual([change.kind, change.action, change.by], ["theme.change", "role", "owner"]);
  // A stock the answer does not name, an answer that is not kept, a theme not on the list.
  const notNamed = await call("POST", "/api/lines/answers/a1/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", symbol: "sz000001" }) });
  assert.deepEqual([notNamed.status, notNamed.data.error.message], [400, "这份答案里没有这只股票的这个身份。"]);
  const missing = await call("POST", "/api/lines/answers/nope/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", symbol: "sz000002" }) });
  assert.deepEqual([missing.status, missing.data.error.message], [404, "没有这份答案，刷新页面后再试。"]);
  const failedOne = await call("POST", "/api/lines/answers/f1/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", symbol: "sz000002" }) });
  assert.equal(failedOne.status, 404, "a failed round is no answer");
  const gone = await call("POST", "/api/lines/answers/a1/adopt", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "nope", symbol: "sz000002" }) });
  assert.deepEqual([gone.status, gone.data.error.message], [400, "没有这个题材，刷新页面后再试。"]);
  for (const body of ["{}", "[]", '{"themeId":"q"}', '{"themeId":"q","symbol":7}', '{"themeId":"","symbol":"sz000002"}']) {
    const refused = await call("POST", "/api/lines/answers/a1/adopt", { headers: JSON_HEADERS, body });
    assert.equal(refused.status, 400, body);
  }
  assert.deepEqual([(await call("GET", "/api/lines/answers/a1/adopt")).status, (await call("GET", "/api/lines/answers/a1/adopt")).allow], [405, "POST"]);

  // The ignition of the answer onto the theme.
  const lit = await call("POST", "/api/lines/answers/a1/ignition", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q" }) });
  assert.equal(lit.status, 200);
  assert.deepEqual(lit.data.theme.ignition, { date: "2026-12-01", driver: "量子算力政策发布" });
  const extra = await call("POST", "/api/lines/answers/a1/ignition", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q", date: "2026-11-27" }) });
  assert.equal(extra.status, 400);
  assert.equal((await call("POST", "/api/lines/answers/nope/ignition", { headers: JSON_HEADERS, body: JSON.stringify({ themeId: "q" }) })).status, 404);
});

test("a cross-site adopt is refused", async (t) => {
  const { call, roles } = await answersServer(t);
  const body = JSON.stringify({ themeId: "q", symbol: "sz000002" });
  for (const path of ["/api/lines/answers/a1/adopt", "/api/lines/answers/a1/ignition"]) {
    assert.equal((await call("POST", path, { headers: { ...JSON_HEADERS, Origin: "https://example.com" }, body })).status, 403);
    assert.equal((await call("POST", path, { headers: { ...JSON_HEADERS, "Sec-Fetch-Site": "cross-site" }, body })).status, 403);
    assert.equal((await call("POST", path, { token: null, headers: JSON_HEADERS, body })).status, 403);
  }
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:跟风"]);
});

test("the server hands an answerer to its line service only while the model is on, and the close answers through it", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  t.mock.method(console, "log", () => {});
  const ran = async (switchValue) => {
    process.env.LUNHUI_LINES_MODEL = switchValue;
    const asked = [];
    const lineModel = { ...fakeModel(), ready: async (kind) => { asked.push(kind); return { ok: false, reason: "测试里不调模型。" }; } };
    // The closed day is already in the day book with its reasons: the answerer does not wait for it.
    const cache = await tempStore(t);
    cache.writeJson("role-days.json", { v: 1, asked: 0, days: { "2026-12-07": {
      up: Object.fromEntries(CANDIDATE_POOL.stocks.map((stock) => [stock.symbol, { s: stock.streak, b: 0, f: stock.firstSealTime, l: stock.firstSealTime, t: "换手板", n: stock.name, r: "新题材" }])),
      broken: [], down: [], totals: { up: 3, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true } } });
    const { call } = await serve(t, {
      store: await tempStore(t), cache, lineModel,
      poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING,
    });
    assert.equal((await call("POST", "/api/review/run")).status, 200);
    for (let i = 0; i < 100 && !asked.includes("answer"); i++) await new Promise((res) => setTimeout(res, 10));
    return asked;
  };
  assert.ok((await ran("on")).includes("answer"), "with the model on, the close asks for answers");
  const off = await ran("off");
  assert.ok(!off.includes("answer"), "with the model off, no answerer is handed over");
});

test("the answerer the server builds reads the who-leads rules and the owner's own with their ids, and the line's examples", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  process.env.LUNHUI_LINES_MODEL = "on";
  t.mock.method(console, "log", () => {});
  const store = await tempStore(t);
  const entry = { v: 1, at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [] };
  store.appendLine("lines.jsonl", { ...entry, id: "k1", kind: "line.create", line: { id: "L1", name: "新题材", catalyst: "", events: [], links: [], pending: false } });
  store.appendLine("teachings.jsonl", { v: 1, kind: "example", id: "x-1", opId: "x-1", at: entry.at, by: "owner", lineId: "L1", lineName: "新题材", themeId: "q", symbol: "sz000555", name: "名0", day: "2026-12-04",
    identity: "跟风", why: "没带出别人", answerId: "a0", before: null, evidenceFile: null });
  const cache = await tempStore(t);
  const up = Object.fromEntries(CANDIDATE_POOL.stocks.map((stock) => [stock.symbol, { s: stock.streak, b: 0, f: stock.firstSealTime, l: stock.firstSealTime, t: "换手板", n: stock.name, r: "新题材" }]));
  const kept = { up, broken: [], down: [], totals: { up: 3, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true };
  cache.writeJson("role-days.json", { v: 1, asked: 0, days: { "2026-12-04": kept, "2026-12-07": kept } });
  const asked = [];
  const lineModel = { ...fakeModel(), request: async (input) => { asked.push(input); return { status: "skipped", reason: "模型关着。" }; } };
  // The real service, as the 记忆 tab and a session write to it.
  const memory = createMemoryService({ store: await tempStore(t) });
  const opId = (n) => `00000000-0000-4000-8000-00000000000${n}`;
  memory.recordRule({ opId: opId(1), text: "会话记的，没写哪条判法", by: "claude" });
  const who = memory.recordRule({ opId: opId(2), text: "龙头要带出跟风（P0321）", by: "claude", judgment: "who-leads" }).record.id;
  const typed = memory.recordRule({ opId: opId(3), text: "只靠参股沾边的不算龙头", stages: ["不分阶段"], by: "owner" }).record.id;
  const { call } = await serve(t, { store, cache, lineModel, memory, poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING });
  assert.equal((await call("POST", "/api/review/run")).status, 200);
  const answer = () => asked.find((input) => input.kind === "answer")?.evidence;
  for (let i = 0; i < 100 && !answer(); i++) await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(answer()?.rules, [{ id: "r1", text: "只靠参股沾边的不算龙头" }, { id: "r2", text: "龙头要带出跟风" }]);
  assert.deepEqual(["r1", "r2"].map((id) => answer().hidden.rules.get(id)), [typed, who]);
  assert.deepEqual(answer().examples.map((x) => [x.id, x.name, x.why]), [["x1", "名0", "没带出别人"]]);
});

test("the answerer the server builds reads the closes the bars lack through the quoteDays it was given; none under a test's pools", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  process.env.LUNHUI_LINES_MODEL = "on";
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const up = Object.fromEntries(CANDIDATE_POOL.stocks.map((stock) => [stock.symbol, { s: stock.streak, b: 0, f: stock.firstSealTime, l: stock.firstSealTime, t: "换手板", n: stock.name, r: "新题材" }]));
  const kept = { up, broken: [], down: [], totals: { up: 3, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true };
  const round = async (options) => {
    const store = await tempStore(t);
    store.appendLine("lines.jsonl", { v: 1, at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [], id: "k1", kind: "line.create", line: { id: "L1", name: "新题材", catalyst: "", events: [], links: [], pending: false } });
    const cache = await tempStore(t);
    cache.writeJson("role-days.json", { v: 1, asked: 0, days: { "2026-12-04": kept, "2026-12-07": kept } });
    const asked = [];
    const lineModel = { ...fakeModel(), request: async (input) => { asked.push(input); return { status: "skipped", reason: "模型关着。" }; } };
    const { call } = await serve(t, { store, cache, lineModel, memory: createMemoryService({ store: await tempStore(t) }), poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING, ...options });
    assert.equal((await call("POST", "/api/review/run")).status, 200);
    for (let i = 0; i < 100 && !asked.some((input) => input.kind === "answer"); i++) await new Promise((res) => setTimeout(res, 10));
    assert.ok(asked.some((input) => input.kind === "answer"));
  };
  const reads = [];
  await round({ quoteDays: { closesFor: async (date, symbols) => { reads.push([date, [...symbols].sort()]); return { values: new Map(), asked: 0, missing: symbols, reason: "测试里不读。" }; } } });
  assert.deepEqual(reads, [["2026-12-07", ["sz000555", "sz002195", "sz003005"]]]);
  assert.ok(logged.includes("收盘报价（12-07）：问了 0 次，补上 0 只，还缺 3 只。测试里不读。"));
  logged.length = 0;
  await round({});
  assert.ok(!logged.some((line) => line.startsWith("收盘报价")));
  // Eastmoney's own pools bring the real one (never listening here, so nothing is asked); a test's pools bring none.
  const built = (options) => workbenchInternalsForTests(createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options })).quoteDays;
  assert.equal(typeof built({}).closesFor, "function");
  assert.equal(built({ poolFetchers: NO_POOLS }), null);
});

// ---- decisions of the owner and of agent sessions ----

const ROBOT_SEED = [
  { id: "robotics", name: "机器人", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [], universeNote: "" },
  { id: "auto-20261215-02", name: "人形机器人·物理AI", description: "2026-12-15 收盘后自动加的：人形机器人 涨停 6 家", index: null, cores: [{ symbol: "sz000002", name: "万科Ａ", role: "龙头" }], followers: [], universeNote: "" },
];

async function decisionsServer(t) {
  const store = await tempStore(t);
  const themes = createThemesService({ store, seed: ROBOT_SEED, resolveNames: async () => new Map() });
  let n = 0;
  const lines = createLineService({ store, themes, reasons: null, now: () => new Date("2026-12-17T08:00:00Z"), newId: () => `rec${++n}` });
  await lines.bootstrap();
  const served = await serve(t, { store, themes, lines, lineModel: fakeModel(), now: () => new Date("2026-12-17T08:00:00Z") });
  const lineOfTheme = (id) => lines.state().themes.get(id).lineId;
  const post = (payload, options = {}) => served.call("POST", "/api/lines/decisions", { headers: JSON_HEADERS, body: JSON.stringify(payload), ...options });
  return { ...served, store, themes, lines, lineOfTheme, post };
}

test("POST /api/lines/decisions records the owner's decisions, each with its reason, and they can be undone", async (t) => {
  const { post, call, lines, lineOfTheme, store, themes } = await decisionsServer(t);
  const robot = lineOfTheme("robotics");
  const humanoid = lineOfTheme("auto-20261215-02");
  const done = await post({ by: "owner", decisions: [
    { kind: "tag.bind", tag: "人形机器人", lineId: humanoid, why: "人形机器人是物理AI这条线" },
    { kind: "line.merge", from: humanoid, into: robot, why: "12-17 所有者让并的" },
    { kind: "line.rename", lineId: robot, name: "物理AI·机器人", why: "12-17 所有者定的名字" },
  ] });
  assert.equal(done.status, 200);
  assert.deepEqual(done.data.refused, []);
  assert.deepEqual(done.data.records.map((r) => [r.kind, r.text]), [
    ["tag.bind", "标签“人形机器人”归到“人形机器人·物理AI”"],
    ["line.merge", "把“人形机器人·物理AI”并进“机器人”"],
    ["line.rename", "线改名：机器人 → 物理AI·机器人"],
  ]);
  assert.equal(done.data.applied, 3);
  assert.ok(store.readLines("lines.jsonl").records.filter((r) => r.by !== "rule").slice(-3).every((r) => r.by === "owner" && r.why !== ""));
  // The merge folded the agent's theme on the line into the owner's at once (2026-12-18): the 12-17 case done by hand.
  assert.deepEqual(themes.list().map((x) => [x.id, x.followers.map((m) => m.name)]), [["robotics", ["万科Ａ"]]]);
  assert.deepEqual(store.readLines("lines.jsonl").records.filter((r) => r.by === "rule" && r.kind === "theme.change").map((r) => [r.themeId, r.action]),
    [["robotics", "append"], ["auto-20261215-02", "retire"]]);
  const view = (await call("GET", "/api/lines")).data.lines;
  assert.deepEqual(view.map((l) => [l.name, l.tags]), [["物理AI·机器人", ["人形机器人"]]]);

  // The same again changes nothing and refuses nothing: a script can run twice.
  const again = await post({ by: "owner", decisions: [
    { kind: "line.merge", from: humanoid, into: robot, why: "12-17 所有者让并的" },
    { kind: "line.rename", lineId: robot, name: "物理AI·机器人", why: "12-17 所有者定的名字" },
  ] });
  assert.deepEqual([again.status, again.data.applied, again.data.refused, again.data.records], [200, 0, [], []]);

  // The review lists them and each can be undone.
  const review = lines.changes("2026-12-17");
  const rename = review.find((c) => c.text === "线改名：机器人 → 物理AI·机器人");
  assert.deepEqual([rename.by, rename.canUndo], ["owner", true]);
  assert.equal((await call("POST", "/api/lines/undo", { headers: JSON_HEADERS, body: JSON.stringify({ id: rename.id }) })).status, 200);
  assert.equal(lines.state().lines.get(robot).name, "机器人");
});

test("a session's decisions are its own, with the reason shown in the day's changes", async (t) => {
  const { post, lineOfTheme, lines } = await decisionsServer(t);
  const done = await post({ by: "session", decisions: [
    { kind: "line.create", line: { id: "jepa1", name: "JEPA" }, why: "两只涨停写着 JEPA 世界模型" },
    { kind: "tag.bind", tag: "JEPA", lineId: "jepa1", why: "JEPA 就是这条线" },
    { kind: "tag.generic", tag: "国企改革", why: "太泛，哪条线都沾" },
    { kind: "theme.link", themeId: "auto-20261215-02", owner: "owner", why: "会话觉得该归所有者" },
  ] });
  assert.equal(done.status, 200);
  assert.deepEqual(done.data.refused, []);
  assert.deepEqual(done.data.records.map((r) => r.kind), ["line.create", "tag.bind", "tag.generic", "theme.link"]);
  assert.equal(lines.state().themes.get("auto-20261215-02").lineId, lineOfTheme("auto-20261215-02"));
  const shown = lines.changes("2026-12-17").filter((c) => c.by === "session");
  assert.deepEqual(shown.map((c) => [c.text, c.why]), [
    ["新建一条线：JEPA", "两只涨停写着 JEPA 世界模型"],
    ["标签“JEPA”归到“JEPA”", "JEPA 就是这条线"],
    ["标签“国企改革”标成泛标签，不成线", "太泛，哪条线都沾"],
    ["题材“人形机器人·物理AI”收回给你管", "会话觉得该归所有者"],
  ]);
});

test("a refused decision is answered with its place and the ledger's reason; the rest still go on", async (t) => {
  const { post, lineOfTheme } = await decisionsServer(t);
  const done = await post({ by: "session", decisions: [
    { kind: "tag.bind", tag: "机器人", lineId: "nope", why: "x" },
    { kind: "tag.bind", tag: "机器人", lineId: lineOfTheme("robotics"), why: "机器人就是这条线" },
    { kind: "theme.link", themeId: "gone", owner: "agent", why: "x" },
  ] });
  assert.equal(done.status, 200);
  assert.equal(done.data.applied, 1);
  assert.deepEqual(done.data.refused, [
    { index: 0, kind: "tag.bind", reason: "没有这条线。" },
    { index: 2, kind: "theme.link", reason: "名单里没有这个题材，刷新页面后再试。" },
  ]);
});

test("POST /api/lines/decisions takes only the owner or a session, these kinds, and a reason for each", async (t) => {
  const { post, call, store } = await decisionsServer(t);
  const count = store.readLines("lines.jsonl").records.length;
  const tag = { kind: "tag.generic", tag: "国企改革", why: "太泛" };
  const bad = [
    [{ decisions: [tag] }, "by"],
    [{ by: "model", decisions: [tag] }, "by"],
    [{ by: "rule", decisions: [tag] }, "by"],
    [{ by: "owner" }, "decisions"],
    [{ by: "owner", decisions: [] }, "decisions"],
    [{ by: "owner", decisions: [tag], more: 1 }, "by"],
    [{ by: "owner", decisions: [{ kind: "tag.generic", tag: "国企改革" }] }, "why"],
    [{ by: "owner", decisions: [{ kind: "tag.generic", tag: "国企改革", why: "  " }] }, "why"],
    [{ by: "owner", decisions: [{ kind: "tag.generic", tag: "国企改革", why: "x".repeat(301) }] }, "why"],
    [{ by: "owner", decisions: [{ kind: "line.catalyst", lineId: "x", catalyst: "y", why: "z" }] }, "kind"],
    [{ by: "owner", decisions: [{ kind: "line.ignition", lineId: "x", date: "2026-12-01", why: "z" }] }, "kind"],
    [{ by: "owner", decisions: [{ kind: "theme.change", themeId: "robotics", why: "z" }] }, "kind"],
    [{ by: "owner", decisions: [{ kind: "tag.generic", tag: "国企改革", why: "z", lineId: "x" }] }, "tag.generic"],
    [{ by: "owner", decisions: [{ kind: "theme.link", themeId: "robotics", owner: "agent", lineId: "x", why: "z" }] }, "theme.link"],
    [{ by: "owner", decisions: [{ kind: "theme.link", themeId: "robotics", owner: "someone", why: "z" }] }, "theme.link"],
    [{ by: "owner", decisions: [{ kind: "line.create", line: { id: "Bad-Id", name: "x" }, why: "z" }] }, "line.create"],
    [{ by: "owner", decisions: [{ kind: "line.create", line: { name: "x", more: 1 }, why: "z" }] }, "line.create"],
    [{ by: "owner", decisions: [tag], run: "x" }, "by"],
    [{ by: "owner", decisions: Array.from({ length: 51 }, () => tag) }, "decisions"],
    [[tag], "by"],
  ];
  for (const [payload, word] of bad) {
    const refused = await post(payload);
    assert.equal(refused.status, 400, JSON.stringify(payload).slice(0, 120));
    assert.ok(refused.data.error.message.length > 0);
  }
  assert.equal(store.readLines("lines.jsonl").records.length, count, "nothing written for a refused request");
  // A write like the others: token, same origin, JSON.
  const body = JSON.stringify({ by: "owner", decisions: [tag] });
  assert.equal((await call("POST", "/api/lines/decisions", { token: null, headers: JSON_HEADERS, body })).status, 403);
  assert.equal((await call("POST", "/api/lines/decisions", { headers: { ...JSON_HEADERS, Origin: "https://example.com" }, body })).status, 403);
  assert.equal((await call("POST", "/api/lines/decisions", { headers: { ...JSON_HEADERS, "Sec-Fetch-Site": "cross-site" }, body })).status, 403);
  assert.equal((await call("POST", "/api/lines/decisions", { headers: { "Content-Type": "text/plain" }, body })).status, 415);
  assert.deepEqual([(await call("GET", "/api/lines/decisions")).status, (await call("GET", "/api/lines/decisions")).allow], [405, "POST"]);
  assert.equal(store.readLines("lines.jsonl").records.length, count);
  // A request of many decisions with long reasons still fits.
  const many = Array.from({ length: 50 }, (_, i) => ({ kind: "tag.generic", tag: `泛标签${i}`, why: "这个标签太泛了，哪条线都沾一点，不成线。".repeat(10) }));
  const fits = await call("POST", "/api/lines/decisions", { headers: JSON_HEADERS, body: JSON.stringify({ by: "session", decisions: many }) });
  assert.deepEqual([fits.status, fits.data.applied], [200, 50]);
});

test("POST /api/lines/decisions: the owner or a session may bind a word by the word; nothing else is taken for match", async (t) => {
  const { post, lines } = await decisionsServer(t);
  const done = await post({ by: "owner", decisions: [
    { kind: "line.create", line: { id: "jepa1", name: "JEPA" }, why: "所有者定的" },
    { kind: "tag.bind", tag: "JEPA", lineId: "jepa1", match: "word", why: "各种写法的 JEPA 都算" },
  ] });
  assert.equal(done.status, 200);
  assert.deepEqual(done.data.refused, []);
  assert.equal(lines.state().tags.get("jepa").match, "word");
  const bad = await post({ by: "owner", decisions: [{ kind: "tag.bind", tag: "JEPA", lineId: "jepa1", match: "tag", why: "x" }] });
  assert.equal(bad.status, 400);
  const other = await post({ by: "owner", decisions: [{ kind: "tag.generic", tag: "JEPA", match: "word", why: "x" }] });
  assert.equal(other.status, 400);
});

// 2026-12-24: a save in the edit box is told to the lines ledger.
async function themesRoute(t, lines) {
  const store = await tempStore(t);
  const q = { id: "q", name: "量子", description: "", index: null, cores: [{ symbol: "sz000001", name: "平安银行", role: "龙头" }], followers: [], universeNote: "" };
  const themes = createThemesService({ store, seed: [q], resolveNames: async () => new Map() });
  const { call } = await serve(t, { store, themes, lines, lineModel: fakeModel() });
  const put = (path, change = {}) => call("PUT", path, { headers: JSON_HEADERS, body: JSON.stringify({ ...q, ...change }) });
  return { q, themes, call, put };
}

test("PUT /api/themes/:id tells the lines service what was edited and by whom", async (t) => {
  const told = [];
  let list = null;
  const { q, themes, call, put } = await themesRoute(t, { ...fakeLines(), editTheme: async (id, save, by) => {
    const before = list().find((x) => x.id === id) ?? null;
    const after = await save();
    told.push([before, after, by]);
    return after;
  } });
  list = themes.list;
  assert.equal((await put("/api/themes/q", { name: "量子一" })).status, 200);
  assert.equal((await put("/api/themes/q?by=session", { name: "量子二" })).status, 200);
  assert.equal((await put("/api/themes/q?by=owner", { name: "量子三" })).status, 200);
  assert.deepEqual(told.map(([before, after, by]) => [before.name, after.name, by]), [["量子", "量子一", "owner"], ["量子一", "量子二", "session"], ["量子二", "量子三", "owner"]]);
  assert.deepEqual(told[0][0], q);
  assert.equal((await put("/api/themes/new", { id: "new", name: "新的" })).status, 200);
  assert.equal(told.at(-1)[0], null);
  for (const path of ["/api/themes/q?by=model", "/api/themes/q?by=", "/api/themes/q?by=owner&by=session", "/api/themes/q?who=owner"])
    assert.equal((await put(path, { name: "不该存" })).status, 400, path);
  assert.equal((await call("DELETE", "/api/themes/q?by=session")).status, 400);
  assert.equal(themes.list().find((x) => x.id === "q").name, "量子三");
  assert.equal(told.length, 4);
  // A save the list refuses is the page's 400, with the list's reason.
  const refused = await put("/api/themes/q", { cores: [] });
  assert.deepEqual([refused.status, refused.data.error.message], [400, "龙头要有 1 到 4 只。"]);
  assert.equal(told.length, 4);
});

test("a theme is saved with a lines service that takes no edits, or none at all", async (t) => {
  const { themes, put } = await themesRoute(t, fakeLines());
  assert.equal((await put("/api/themes/q", { name: "量子一" })).status, 200);
  assert.equal(themes.list()[0].name, "量子一");

  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const store = await tempStore(t);
  const { readLines } = store;
  store.readLines = (name) => { if (name === "line-answers.jsonl") throw new Error("答案本读不了"); return readLines(name); };
  const own = createThemesService({ store, seed: QUANTUM_SEED, resolveNames: async () => new Map() });
  const { call } = await serve(t, { store, themes: own, lineModel: fakeModel() });
  const saved = await call("PUT", "/api/themes/q", { headers: JSON_HEADERS, body: JSON.stringify({ ...QUANTUM_SEED[0], name: "量子二" }) });
  assert.equal(saved.status, 200);
  assert.equal(own.list()[0].name, "量子二");
  assert.ok(logged.some((line) => line.includes("答案本读不了")));
});

// ---- the owner settles an identity (POST /api/lines/teach) ----

const OP = "0b8f6a52-6c1d-4e7a-9f30-2d5c8e1b7a44";
const opId = (n) => `0b8f6a52-6c1d-4e7a-9f30-${String(n).padStart(12, "0")}`;
const TEACH = { opId: OP, answerId: "a1", themeId: "q", symbol: "sz000002", identity: "活口", why: "分歧里只有它没断" };

async function teachServer(t, options = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "lines-runs-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const linesRunDir = join(tmp, "runs");
  const all = await answersServer(t, { linesRunDir, ...options });
  const post = (input, path = "/api/lines/teach") => all.call("POST", path, { headers: JSON_HEADERS, body: JSON.stringify(input) });
  const examples = () => all.store.readLines("teachings.jsonl").records;
  return { ...all, linesRunDir, post, examples };
}

test("POST /api/lines/teach settles the identity and keeps the reason with the run's evidence", async (t) => {
  const { post, roles, examples, store, linesRunDir } = await teachServer(t);
  await mkdir(join(linesRunDir, "run1"), { recursive: true });
  await writeFile(join(linesRunDir, "run1", "evidence.json"), JSON.stringify({ v: 1, date: "2026-12-07" }));
  const done = await post({ ...TEACH, why: `  ${TEACH.why}\u3000` });
  assert.equal(done.status, 201);
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:活口"]);
  assert.deepEqual([done.data.theme.id, done.data.duplicate], ["q", false]);
  assert.deepEqual(done.data.example, examples()[0]);
  const { id, by, why, before, evidenceFile } = done.data.example;
  assert.deepEqual({ id, by, why, before, evidenceFile }, { id: OP, by: "owner", why: TEACH.why, before: { identity: "补涨龙", suffix: "已断板" }, evidenceFile: `teach-${OP}.json` });
  assert.deepEqual(store.readJson(evidenceFile, null), { v: 1, date: "2026-12-07" });
  const again = await post(TEACH);
  assert.deepEqual([again.status, again.data.duplicate, examples().length], [200, true, 1]);
  const other = await post({ ...TEACH, why: "别的原因" });
  assert.deepEqual([other.status, other.data.error.code], [409, "OPERATION_CONFLICT"]);

  const path = `/api/lines/teach/${OP}/void`;
  const voided = await post(undefined, path);
  assert.deepEqual([voided.status, voided.data], [200, { voided: true, ruleKept: false }]);
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:活口"], "the list stays");
  assert.equal((await post(undefined, path)).status, 200);
  assert.equal((await post({}, path)).status, 400);
  const late = await post(TEACH);
  assert.deepEqual([late.status, late.data.error], [409, { code: "OPERATION_CONFLICT", message: "这条例子已经撤了，刷新页面后再试。" }]);
  const missing = await post(undefined, `/api/lines/teach/${opId(9)}/void`);
  assert.deepEqual([missing.status, missing.data.error.message], [400, "没有这条例子，刷新页面后再试。"]);
  assert.equal((await post(undefined, "/api/lines/teach/%ZZ/void")).status, 400);
});

test("a teach needs the token, from this page", async (t) => {
  const { call, roles, examples } = await teachServer(t);
  for (const path of ["/api/lines/teach", `/api/lines/teach/${OP}/void`]) {
    const body = path.endsWith("void") ? undefined : JSON.stringify(TEACH);
    assert.equal((await call("POST", path, { token: null, headers: JSON_HEADERS, body })).status, 403);
    assert.equal((await call("POST", path, { headers: { ...JSON_HEADERS, Origin: "https://example.com" }, body })).status, 403);
    assert.deepEqual([(await call("GET", path)).status, (await call("GET", path)).allow], [405, "POST"]);
  }
  assert.deepEqual([roles(), examples()], [["sz000001:龙头", "sz000002:跟风"], []]);
});

test("a teach is refused with what is wrong in it, and nothing changes", async (t) => {
  const { post, roles, examples } = await teachServer(t);
  const BAD_IDENTITY = "身份只能是：总龙、前总龙、龙头、前龙头、卡位、补涨龙、前补涨龙、活口、助攻、跟风、淘汰。";
  const BAD_OP = "操作标识不对，刷新页面后再试。";
  const DIRTY = "原因里不要写段落号或链接，写了那条线晚上就不会问模型。";
  for (const [change, message] of [
    [{ more: 1 }], [{ why: undefined }], [{ opId: undefined }], [{ symbol: undefined }], [{ themeId: "" }], [{ answerId: 7 }],
    [{ opId: "op1" }, BAD_OP], [{ opId: OP.toUpperCase() }, BAD_OP], [{ opId: 7 }, BAD_OP], [{ opId: `${OP}\n` }, BAD_OP],
    [{ identity: "还看不出" }, BAD_IDENTITY], [{ identity: "妖股" }, BAD_IDENTITY], [{ identity: ["跟风"] }, BAD_IDENTITY],
    [{ why: " \u3000\n " }, "写一句为什么。"], [{ why: "" }, "写一句为什么。"], [{ why: 7 }, "写一句为什么。"],
    [{ why: "字".repeat(201) }, "原因最多 200 个字。"], [{ why: "👨‍👩‍👧‍👦".repeat(201) }, "原因最多 200 个字。"],
    [{ why: "见 P0402" }, DIRTY], [{ why: "看https://a.b" }, DIRTY], [{ why: "看HTTP://a.b" }, DIRTY], [{ why: "看www.a.b" }, DIRTY],
    [{ by: "session" }, "by 只能是 owner 或 claude。"], [{ by: null }, "by 只能是 owner 或 claude。"],
    [{ answerId: "nope" }, "没有这份答案，刷新页面后再试。"], [{ symbol: "sh600000" }, "这个题材里没有这只股票。"],
  ]) {
    const refused = await post({ ...TEACH, ...change });
    assert.equal(refused.status, 400, JSON.stringify(change));
    if (message) assert.equal(refused.data.error.message, message);
  }
  assert.equal((await post([])).status, 400);
  assert.deepEqual([roles(), examples()], [["sz000001:龙头", "sz000002:跟风"], []]);
});

test("a reason of 200 characters is taken, whatever they are made of", async (t) => {
  const { post, examples } = await teachServer(t);
  const whys = ["字".repeat(200), "🚀".repeat(200), "❤️".repeat(200), "👨‍👩‍👧‍👦".repeat(200), `他说"<b>龙头</b>"&'🚀'`];
  for (const [i, why] of whys.entries()) assert.equal((await post({ ...TEACH, opId: opId(i), why, by: "claude" })).status, 201, why.slice(0, 4));
  assert.deepEqual(examples().map((r) => [r.why, r.by]), whys.map((why) => [why, "claude"]));
});

test("a run id that is no folder name reads no evidence", async (t) => {
  for (const run of ["../outside", "..", "a/b", null]) {
    const { post, examples, linesRunDir } = await teachServer(t, { answer: { ...KEPT_ANSWER, run } });
    // A file is there for every path these would make.
    for (const at of [join(linesRunDir, ".."), join(linesRunDir, "../outside"), join(linesRunDir, "a/b"), join(linesRunDir, "null")]) {
      await mkdir(at, { recursive: true });
      await writeFile(join(at, "evidence.json"), "{}");
    }
    assert.equal((await post(TEACH)).status, 201);
    assert.equal(examples()[0].evidenceFile, null, String(run));
  }
});

test("evidence that is there but cannot be read is logged; none there is not", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const said = () => logged.filter((line) => line.includes("例子的证据没抄下来")).length;
  const { post, examples, linesRunDir } = await teachServer(t);
  assert.equal((await post(TEACH)).status, 201);
  assert.equal(said(), 0);
  await mkdir(join(linesRunDir, "run1"), { recursive: true });
  for (const [i, text] of ['{"v":1', "[]"].entries()) {
    await writeFile(join(linesRunDir, "run1", "evidence.json"), text);
    assert.equal((await post({ ...TEACH, opId: opId(i) })).status, 201);
    assert.equal(said(), i + 1, text);
  }
  assert.deepEqual(examples().map((r) => r.evidenceFile), [null, null, null]);
});

test("a file of examples that cannot be read stops only the teaching, until it can", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));
  const { post, call, store, roles, examples } = await teachServer(t);
  const { readLines } = store;
  store.readLines = (name) => { if (name === "teachings.jsonl") throw new Error("EACCES"); return readLines(name); };
  for (const refused of [await post(TEACH), await post(undefined, `/api/lines/teach/${OP}/void`)])
    assert.deepEqual([refused.status, refused.data.error], [503, { code: "TEACHINGS_UNREADABLE", message: "存原因的文件读不出来，什么都没改，稍后再试。" }]);
  assert.deepEqual(roles(), ["sz000001:龙头", "sz000002:跟风"]);
  assert.ok(logged.some((line) => line.includes("EACCES")));
  assert.equal((await call("GET", "/api/lines")).status, 200);
  assert.equal((await call("PUT", "/api/themes/q", { headers: JSON_HEADERS, body: JSON.stringify({ ...QUANTUM_SEED[0], name: "量子一" }) })).status, 200);
  store.readLines = readLines;
  assert.equal((await post(TEACH)).status, 201);
  assert.equal(examples().length, 1);
});

test("a PUT that gives a taught stock another identity voids its example", async (t) => {
  const { post, call, store, themes, examples } = await teachServer(t);
  for (const record of [
    { v: 1, id: "k1", at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [], kind: "line.create", line: { id: "L1", name: "量子", catalyst: "", events: [], links: [], pending: false } },
    { v: 1, id: "k2", at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [], kind: "theme.link", themeId: "q", lineId: "L1", lineName: "量子", owner: "owner", before: null },
  ]) store.appendLine("lines.jsonl", record);
  assert.equal((await post(TEACH)).status, 201);
  const [theme] = themes.list();
  const put = (role) => call("PUT", "/api/themes/q", { headers: JSON_HEADERS, body: JSON.stringify({ ...theme, followers: [{ ...theme.followers[0], role }] }) });
  assert.equal((await put("活口，换了备注")).status, 200);
  assert.equal(examples().length, 1);
  assert.equal((await put("淘汰")).status, 200);
  assert.deepEqual(examples().slice(1).map((r) => [r.kind, r.targetId]), [["void", OP]]);
});

test("adopting over a taught identity answers 409 until it is confirmed", async (t) => {
  const { post, store, roles, examples } = await teachServer(t);
  for (const record of [
    { v: 1, id: "k1", at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [], kind: "line.create", line: { id: "L1", name: "量子", catalyst: "", events: [], links: [], pending: false } },
    { v: 1, id: "k2", at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [], kind: "theme.link", themeId: "q", lineId: "L1", lineName: "量子", owner: "owner", before: null },
  ]) store.appendLine("lines.jsonl", record);
  assert.equal((await post(TEACH)).status, 201);
  const adopt = (more = {}) => post({ themeId: "q", symbol: "sz000002", ...more }, "/api/lines/answers/a1/adopt");
  const asked = await adopt();
  assert.deepEqual([asked.status, asked.data.error],
    [409, { code: "CONFIRM_NEEDED", message: "你 12-07 教过：活口，因为分歧里只有它没断。改成补涨龙的话，这条例子一起撤。还要改吗？" }]);
  for (const confirm of ["yes", "true", false, null, 1]) assert.equal((await adopt({ confirm })).status, 400, String(confirm));
  assert.deepEqual([roles()[1], examples().length], ["sz000002:活口", 1]);
  const done = await adopt({ confirm: true });
  assert.deepEqual([done.status, done.data.theme.id, roles()[1]], [200, "q", "sz000002:补涨龙，已断板"]);
  assert.deepEqual(examples().slice(1).map((r) => [r.kind, r.targetId]), [["void", OP]]);
});

// ---- the owner settles the rule drafted from an example (POST /api/lines/teach/:id/settle) ----

const DRAFTED = "主营与题材无关、只靠参股沾上的，判为跟风。";
// A taught example with a rule drafted from it, against one rule of the memory on the same store.
async function settleServer(t) {
  const memoryStore = await tempStore(t);
  const memory = createMemoryService({ store: memoryStore });
  const old = memory.recordRule({ opId: opId(1), text: "先比身位。", judgment: "who-leads" }).record.id;
  const all = await answersServer(t, { memory });
  const record = (more) => all.store.appendLine("teachings.jsonl", { v: 1, at: "2026-12-07T10:00:00.000Z", ...more });
  record({ kind: "example", id: OP, opId: OP, by: "owner", lineId: "L1", lineName: "量子", themeId: "q", symbol: "sz000002", name: "万科Ａ", day: "2026-12-07", identity: "活口", why: TEACH.why, answerId: "a1", before: null, evidenceFile: null });
  record({ kind: "judged", id: "j1", exampleId: OP, run: "run2", answerId: "a2", after: null, lesson: { text: DRAFTED, same: null, against: [old] } });
  const path = `/api/lines/teach/${OP}/settle`;
  const post = (input, at = path) => all.call("POST", at, { headers: JSON_HEADERS, body: JSON.stringify(input) });
  const settled = () => all.store.readLines("teachings.jsonl").records.filter((r) => r.kind === "settled");
  return { ...all, memory, memoryStore, old, path, post, settled, texts: () => memory.rules().map((rule) => rule.text) };
}

test("POST /api/lines/teach/:id/settle records the rule and voids the old one, once", async (t) => {
  const { post, old, settled, texts } = await settleServer(t);
  const done = await post({ choice: "rule", voids: [old] });
  assert.equal(done.status, 201);
  assert.deepEqual(done.data, { settled: settled()[0], rule: { id: settled()[0].ruleId, text: DRAFTED }, duplicate: false });
  assert.deepEqual([settled()[0].choice, settled()[0].voided, texts()], ["rule", [old], [DRAFTED]]);
  const again = await post({ choice: "only" });
  assert.deepEqual([again.status, again.data], [200, { ...done.data, duplicate: true }]);
});

test("two clicks at once settle once", async (t) => {
  const { post, old, settled, memoryStore } = await settleServer(t);
  const both = await Promise.all([post({ choice: "rule", voids: [old] }), post({ choice: "edited", text: "换一句" })]);
  assert.deepEqual(both.map((got) => got.status).sort(), [200, 201]);
  assert.deepEqual(both[0].data.settled, both[1].data.settled);
  assert.equal(settled().length, 1);
  assert.equal(memoryStore.readLines("memory.jsonl").records.filter((r) => r.kind === "rule").length, 2, "the old one and one new");
});

test("a settle needs the token, from this page", async (t) => {
  const { call, path, settled } = await settleServer(t);
  const body = JSON.stringify({ choice: "rule" });
  assert.equal((await call("POST", path, { token: null, headers: JSON_HEADERS, body })).status, 403);
  assert.equal((await call("POST", path, { headers: { ...JSON_HEADERS, Origin: "https://example.com" }, body })).status, 403);
  assert.equal((await call("POST", path, { headers: { "Content-Type": "text/plain" }, body })).status, 415);
  assert.deepEqual([(await call("GET", path)).status, (await call("GET", path)).allow], [405, "POST"]);
  assert.deepEqual(settled(), []);
});

test("a settle that does not fit is refused with what is wrong in it, and nothing changes", async (t) => {
  const { post, call, old, path, settled, texts } = await settleServer(t);
  const SHAPE = "定规矩只带 choice，另外只能带 text 和 voids。";
  for (const [input, message] of [
    [[], SHAPE], [{}, SHAPE], [{ choice: "rule", opId: opId(2) }, SHAPE], [{ choice: "rule", by: "owner" }, SHAPE],
    [{ choice: "rule", voids: ["nope"] }, "要作废的只能是列出来的那几条，刷新页面后再试。"],
    [{ choice: "only", voids: [old] }, "只管这一只，就不记规矩，也不作废旧的。"],
    [{ choice: "edited", text: "字".repeat(201), voids: [old] }, "规矩最多 200 个字。"],
  ]) {
    const refused = await post(input);
    assert.deepEqual([refused.status, refused.data.error.message], [400, message], JSON.stringify(input));
  }
  const missing = await post({ choice: "rule" }, `/api/lines/teach/${opId(9)}/settle`);
  assert.deepEqual([missing.status, missing.data.error.message], [400, "没有这条例子，刷新页面后再试。"]);
  assert.equal((await post({ choice: "rule" }, "/api/lines/teach/%ZZ/settle")).status, 400);
  assert.equal((await call("POST", path, { headers: JSON_HEADERS, body: "{" })).status, 400);
  assert.deepEqual([settled(), texts()], [[], ["先比身位。"]]);
});

test("an example withdrawn leaves its rule", async (t) => {
  const { post, memory, texts } = await settleServer(t);
  const { data } = await post({ choice: "rule" });
  const path = `/api/lines/teach/${OP}/void`;
  assert.deepEqual((await post(undefined, path)).data, { voided: true, ruleKept: true });
  assert.deepEqual(texts(), [DRAFTED, "先比身位。"]);
  // Voided on the 记忆 tab, it is no longer there to speak of.
  memory.voidRule(data.rule.id, { opId: opId(3) });
  assert.deepEqual((await post(undefined, path)).data, { voided: true, ruleKept: false });
});

test("a memory that cannot be read stops the settling, not the taking back", async (t) => {
  t.mock.method(console, "log", () => {});
  const { post, memoryStore, settled } = await settleServer(t);
  memoryStore.readLines = () => { throw new Error("EACCES"); };
  assert.equal((await post({ choice: "rule" })).status, 503);
  assert.deepEqual(settled(), []);
  const taken = await post(undefined, `/api/lines/teach/${OP}/void`);
  assert.deepEqual([taken.status, taken.data], [200, { voided: true, ruleKept: null }]);
});

test("the new rule reaches the next evidence, the draft never does", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  process.env.LUNHUI_LINES_MODEL = "on";
  t.mock.method(console, "log", () => {});
  for (const settles of [false, true]) {
    const store = await tempStore(t);
    const entry = { v: 1, at: "2026-12-07T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [] };
    store.appendLine("lines.jsonl", { ...entry, id: "k1", kind: "line.create", line: { id: "L1", name: "老题材", catalyst: "", events: [], links: [], pending: false } });
    store.appendLine("teachings.jsonl", { v: 1, kind: "example", id: OP, opId: OP, at: entry.at, by: "owner", lineId: "L1", lineName: "老题材", themeId: "q", symbol: "sz000666", name: "名6", day: "2026-12-04",
      identity: "跟风", why: "只靠参股", answerId: "a0", before: null, evidenceFile: null });
    store.appendLine("teachings.jsonl", { v: 1, kind: "judged", id: "j1", at: entry.at, exampleId: OP, run: "r1", answerId: "a1", after: null, lesson: { text: DRAFTED, same: null, against: [] } });
    // The line's own stocks are in the day book, the new word's in the pool.
    const cache = await tempStore(t);
    const seal = (n, r) => ({ s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n, r });
    const up = { ...Object.fromEntries([6, 7, 8].map((i) => [`sz000${i}${i}${i}`, seal(`名${i}`, "老题材")])), ...Object.fromEntries(CANDIDATE_POOL.stocks.map((s) => [s.symbol, seal(s.name, "新题材")])) };
    const kept = { up, broken: [], down: [], totals: { up: 6, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true };
    cache.writeJson("role-days.json", { v: 1, asked: 0, days: { "2026-12-04": kept, "2026-12-07": kept } });
    const asked = [];
    const lineModel = { ...fakeModel(), request: async (input) => { asked.push(input); return { status: "skipped", reason: "模型关着。" }; } };
    const { call } = await serve(t, { store, cache, lineModel, memory: createMemoryService({ store: await tempStore(t) }), poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: MONDAY_EVENING });
    if (settles) assert.equal((await call("POST", `/api/lines/teach/${OP}/settle`, { headers: JSON_HEADERS, body: '{"choice":"rule"}' })).status, 201);
    assert.equal((await call("POST", "/api/review/run")).status, 200);
    for (let i = 0; i < 100 && asked.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
    const rulesFor = (kind) => asked.find((input) => input.kind === kind)?.evidence.rules;
    assert.deepEqual(rulesFor("close"), settles ? [DRAFTED] : [], "the namer's");
    assert.deepEqual(rulesFor("answer")?.map((rule) => rule.text), settles ? [DRAFTED] : [], "the answerer's");
  }
});

// ---- what the owner taught, on the board ----

const TAUGHT = { v: 1, kind: "example", id: "x1", opId: "x1", at: "2026-12-07T10:00:00.000Z", by: "owner", lineId: "L1", lineName: "量子", themeId: "q", symbol: "sz000002", name: "万科Ａ", day: "2026-12-07",
  identity: "活口", why: "分歧里只有它没断", answerId: "a1", before: { identity: "补涨龙", suffix: "已断板" }, evidenceFile: null };
const LATER = "2026-12-08T08:00:00.000Z"; // after the example was taught
const roundOf = (lineId, more = {}) => ({ ...FAILED_ANSWER, id: `${lineId}-${more.day ?? "2026-12-08"}`, lineId, day: "2026-12-08", at: LATER, ...more });
const failedOn = (id, day) => ({ v: 1, kind: "failed", id, at: `${day}T08:00:00.000Z`, day, exampleId: "x1", run: null, reason: "步数用完了。" });

// A board of 量子 on line L1 and 光伏 on L2, with what the books hold.
async function taughtBoard(t, { taught = [TAUGHT], rounds = [KEPT_ANSWER], alive = [], unreadable = false, noDay = false, more = {}, memory } = {}) {
  const store = await tempStore(t);
  for (const record of taught) store.appendLine("teachings.jsonl", record);
  for (const record of rounds) store.appendLine("line-answers.jsonl", record);
  const { readLines } = store;
  const broken = { on: unreadable };
  let reads = 0;
  store.readLines = (name) => {
    if (name === "teachings.jsonl") reads += 1;
    if (broken.on && name === "teachings.jsonl") throw new Error("例子本读不了");
    return readLines(name);
  };
  const cache = await tempStore(t);
  const up = Object.fromEntries(alive.flatMap((name, k) => (["量子", "光伏"].includes(name) ? [1, 2, 3] : [1, 2, 3, 4]).map((i) => [`sz0005${k}${i}`, { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: `名${k}${i}`, r: name }])));
  const kept = (up) => ({ up, broken: [], down: [], totals: { up: Object.keys(up).length, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true });
  // Both lines were alive long before; 12-09 comes after the last round and says nothing about it.
  const later = Object.fromEntries(["量子", "光伏"].flatMap((name, k) => [1, 2, 3].map((i) => [`sz0006${k}${i}`, { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n: `后${k}${i}`, r: name }])));
  cache.writeJson("role-days.json", { v: 1, asked: 0, days: { ...(noDay ? {} : { "2026-12-08": kept(up) }), "2026-12-07": kept(later), "2026-12-09": kept(later) } });
  const themes = createThemesService({ store, resolveNames: async () => new Map(),
    seed: [QUANTUM_SEED[0], { ...QUANTUM_SEED[0], id: "g", name: "光伏" }, { ...QUANTUM_SEED[0], id: "n", name: "没挂线" }] });
  const line = (id, name) => [id, { id, name, catalyst: "", events: [], links: [], pending: false, mergedInto: null }];
  const lines = new Map([line("L1", "量子"), line("L2", "光伏"), ...alive.filter((name) => !["量子", "光伏"].includes(name)).map((name) => line(name, name))]);
  // liveLinesOf is the one that goes through every line.
  let walked = 0;
  const { values } = lines;
  lines.values = () => { walked += 1; if (broken.live) throw new Error("线走不动"); return values.call(lines); };
  const state = { lines, tags: new Map(), themes: new Map([["q", { lineId: "L1", owner: "owner" }], ["g", { lineId: "L2", owner: "owner" }]]) };
  const { call } = await serve(t, { store, cache, themes, lines: { ...fakeLines(), state: () => state, ...more }, lineModel: fakeModel(), now: () => new Date("2026-12-08T12:00:00Z"), ...(memory ? { memory } : {}) });
  const board = async () => {
    walked = 0;
    reads = 0;
    const got = await call("GET", "/api/market/board");
    assert.equal(got.status, 200);
    return Object.fromEntries(got.data.themes.map((theme) => [theme.id, theme.answer]));
  };
  return { board, walked: () => walked, reads: () => reads, broken };
}
const stands = ({ state, reason, cold, skipped }) => ({ state, reason, cold, skipped });

test("the board says what was taught on a theme's line; [] on another", async (t) => {
  const { board, walked } = await taughtBoard(t, { rounds: [KEPT_ANSWER, FAILED_ANSWER] });
  const { q, g, n } = await board();
  const { id, symbol, name, day, at, by, identity, why, before } = TAUGHT;
  assert.deepEqual(q.taught, [{ id, symbol, name, day, at, by, identity, why, before, after: null, answerId: null, state: "waiting", reason: null, lesson: null, settled: null, open: false, cold: false, skipped: false,
    judging: null, proposal: null, closed: null, changed: [] }]);
  assert.equal(q.latest.id, "a1");
  assert.deepEqual([g.latest, g.taught, n], [null, [], null]);
  assert.equal(walked(), 0, "no round since: nothing to ask the live lines for");
});

test("an example on a line with no answer and no failure is sent all the same", async (t) => {
  const { board } = await taughtBoard(t, { rounds: [] });
  const { q, g } = await board();
  assert.deepEqual([q.latest, q.failedToday, q.taught.map((x) => x.id)], [null, null, ["x1"]]);
  assert.equal(g, null);
});

test("a round since the example that left the line out: cold when it was not live that day, skipped when it was", async (t) => {
  const cold = await taughtBoard(t, { rounds: [KEPT_ANSWER, roundOf("L2")], alive: ["光伏"] });
  assert.deepEqual(stands((await cold.board()).q.taught[0]), { state: "waiting", reason: null, cold: true, skipped: false });
  const skipped = await taughtBoard(t, { rounds: [KEPT_ANSWER, roundOf("L2")], alive: ["光伏", "量子"] });
  assert.deepEqual(stands((await skipped.board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: true });
});

test("while the day's answer round is still queued or going, a line without its turn is neither", async (t) => {
  let going = true;
  const asked = [];
  const { board, walked } = await taughtBoard(t, { rounds: [roundOf("L2")], alive: ["光伏", "量子"],
    more: { answersPending: (date) => { asked.push(date); return going; } } });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: false });
  assert.deepEqual([asked, walked()], [["2026-12-08"], 0]);
  going = false;
  assert.equal((await board()).q.taught[0].skipped, true);
});

test("a live line past the eighth is skipped, not cold", async (t) => {
  const crowd = Array.from({ length: 8 }, (_, i) => `机器人${"甲乙丙丁戊己庚辛"[i]}`);
  const { board } = await taughtBoard(t, { rounds: [roundOf("L2")], alive: ["光伏", ...crowd, "量子"] });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: true });
});

test("a round of a day the day book does not hold says neither", async (t) => {
  const { board } = await taughtBoard(t, { rounds: [roundOf("L2")], noDay: true });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: false });
});

test("a daytime re-judge of one line does not mark another line's example skipped", async (t) => {
  for (const revises of ["a0", null]) {
    const again = roundOf("L2", { kind: "answer", id: "a9", revises, reason: undefined, answer: { stocks: [] }, facts: {} });
    const { board, walked } = await taughtBoard(t, { rounds: [KEPT_ANSWER, again], alive: ["光伏", "量子"] });
    assert.deepEqual(stands((await board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: false });
    assert.equal(walked(), 0);
  }
});

const DRAFT = "主营与题材无关、只靠参股沾上的，判为跟风。";
const lessonOf = (lesson, more = {}) => ({ v: 1, kind: "judged", id: "j1", at: LATER, exampleId: "x1", run: "run2", answerId: "a2", after: { identity: "活口", suffix: null }, lesson: { text: null, same: null, against: [], ...lesson }, ...more });
const settledAs = (choice, more = {}) => ({ v: 1, kind: "settled", id: "s1", at: LATER, exampleId: "x1", choice, ruleId: null, voided: [], ...more });

test("the card is told how far the re-judge got", async (t) => {
  const asked = [];
  const { board } = await taughtBoard(t, { more: { judgingOf: (id) => { asked.push(id); return { state: "plan", reason: "排在预案后面。" }; } } });
  assert.deepEqual((await board()).q.taught[0].judging, { state: "plan", reason: "排在预案后面。" });
  assert.deepEqual(asked, ["x1"]);
});

test("the drafted rule is on the card while it is open, with the rules in force it goes against", async (t) => {
  // Recorded at 01:00 Beijing on 12-02.
  const rules = [{ id: "r-1", recordedAt: "2026-12-01T17:00:00.000Z", text: "先比身位。", by: "owner", judgment: "who-leads", settles: "gap-1" },
    { id: "r-2", recordedAt: "2026-12-03T02:00:00.000Z", text: "断板的不算。", by: "owner" }];
  const memory = { rules: () => rules, view: () => ({ rules }) };
  const taught = [TAUGHT, lessonOf({ text: DRAFT, against: ["r-2", "r-1", "r-gone"] })];
  const { board } = await taughtBoard(t, { taught, memory });
  const [item] = (await board()).q.taught;
  assert.deepEqual(item.proposal, { text: DRAFT, against: [{ id: "r-2", text: "断板的不算。", day: "2026-12-03", settles: false }, { id: "r-1", text: "先比身位。", day: "2026-12-02", settles: true }] });
  assert.equal(item.closed, null);
  // Voided on the 记忆 tab: no longer listed.
  rules.shift();
  assert.deepEqual((await board()).q.taught[0].proposal.against.map((rule) => rule.id), ["r-2"]);
  const done = await taughtBoard(t, { taught: [...taught, settledAs("edited", { ruleId: "r-9" })], memory });
  const [after] = (await done.board()).q.taught;
  assert.deepEqual([after.proposal, after.closed], [null, { choice: "edited", sameDay: null }]);
});

test("a memory that cannot be read leaves out only the rules it goes against, said once", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const memory = { rules: () => { throw new Error("记忆本读不了"); }, view: () => { throw new Error("记忆本读不了"); } };
  const { board } = await taughtBoard(t, { taught: [TAUGHT, lessonOf({ text: DRAFT, against: ["r-1"] })], memory });
  for (let i = 0; i < 2; i += 1) {
    const { q } = await board();
    assert.deepEqual([q.latest.id, q.taught[0].state, q.taught[0].proposal], ["a1", "judged", { text: DRAFT, against: [] }]);
  }
  assert.equal(logged.filter((line) => line.includes("记忆本读不了")).length, 1);
});

test("a rule that was not asked about says why, and since when the owner has it", async (t) => {
  const rules = [{ id: "r-1", recordedAt: "2026-12-22T17:00:00.000Z", text: "先比身位。", by: "owner" }];
  const memory = { rules: () => rules, view: () => ({ rules }) };
  for (const [what, records, closed] of [
    ["same", [lessonOf({ text: DRAFT, same: "r-1" }), settledAs("same", { ruleId: "r-1" })], { choice: "same", sameDay: "2026-12-23" }],
    ["same, its closing record lost", [lessonOf({ text: DRAFT, same: "r-1" })], { choice: "same", sameDay: "2026-12-23" }],
    ["same as a rule voided since", [lessonOf({ same: "r-0" }), settledAs("same", { ruleId: "r-0" })], { choice: "same", sameDay: null }],
    ["only this one", [lessonOf({}), settledAs("only")], { choice: "only", sameDay: null }],
    ["only this one, its closing record lost", [lessonOf({})], { choice: "only", sameDay: null }],
    ["not drafted yet", [], null],
  ]) {
    const { board } = await taughtBoard(t, { taught: [TAUGHT, ...records], memory });
    const [item] = (await board()).q.taught;
    assert.deepEqual([item.proposal, item.closed], [null, closed], what);
  }
});

test("what else changed when the line was judged again: not the taught stocks, and nothing for an evening's answer", async (t) => {
  const stocks = (...identities) => ({ ...KEPT_ANSWER.answer, stocks: identities.map((identity, i) => ({ symbol: `sz00000${i + 1}`, name: `名${i + 1}`, identity, suffix: null, since: "2026-12-07", basis: [], watch: null })) });
  const first = { ...KEPT_ANSWER, answer: stocks("前龙头", "补涨龙", "跟风") };
  const second = { ...KEPT_ANSWER, id: "a2", at: LATER, run: "run2", revises: "a1", answer: stocks("龙头", "活口", "跟风", "淘汰") };
  const judged = lessonOf({ text: DRAFT });
  const again = await taughtBoard(t, { taught: [TAUGHT, judged], rounds: [first, second] });
  assert.deepEqual((await again.board()).q.taught[0].changed, [{ name: "名1", from: "前龙头", to: "龙头" }]);
  const { revises, ...evening } = second;
  for (const record of [evening, { ...second, revises: null }]) {
    const { board } = await taughtBoard(t, { taught: [TAUGHT, judged], rounds: [{ ...first, day: "2026-12-04" }, record] });
    assert.deepEqual((await board()).q.taught[0].changed, []);
  }
});

test("what it was before being taught is what the answer judged again said, not an older day's", async (t) => {
  const says = (identity) => ({ ...KEPT_ANSWER.answer, stocks: [{ ...KEPT_ANSWER.answer.stocks[0], identity, suffix: null }] });
  // Taught on 12-07's answer while 12-08's was on show already.
  const taught = { ...TAUGHT, at: "2026-12-08T09:00:00.000Z" };
  const shown = { ...KEPT_ANSWER, id: "a2", day: "2026-12-08", at: LATER, asked: LATER, answer: says("龙头") };
  const again = { ...shown, id: "a3", at: "2026-12-08T09:05:00.000Z", asked: "2026-12-08T09:02:00.000Z", revises: "a2", answer: says("活口") };
  const judged = (answerId) => lessonOf({ text: DRAFT }, { answerId });
  const one = async (options) => (await (await taughtBoard(t, options)).board()).q.taught[0];
  assert.deepEqual((await one({ taught: [taught, judged("a3")], rounds: [KEPT_ANSWER, shown, again] })).before, { identity: "龙头", suffix: null });
  // Judged once more for another stock: still what stood when it was taught.
  const third = { ...again, id: "a4", at: "2026-12-08T09:15:00.000Z", asked: "2026-12-08T09:12:00.000Z", revises: "a3" };
  assert.deepEqual((await one({ taught: [taught, judged("a4")], rounds: [KEPT_ANSWER, shown, again, third] })).before, { identity: "龙头", suffix: null });
  // The answer it took the place of did not name it: nothing is said of before.
  const without = { ...shown, answer: { ...shown.answer, stocks: [] } };
  assert.equal((await one({ taught: [taught, judged("a3")], rounds: [KEPT_ANSWER, without, again] })).before, null);
  // Judged on the day it was taught on, or in an evening's round: as it was kept.
  assert.deepEqual((await one({ taught: [taught, judged("a5")], rounds: [KEPT_ANSWER, { ...again, id: "a5", day: "2026-12-07", revises: "a1" }] })).before, TAUGHT.before);
  assert.deepEqual((await one({ taught: [taught, judged("a2")], rounds: [KEPT_ANSWER, shown] })).before, TAUGHT.before);
});

test("an answer asked before the example was taught is no round it had no turn in", async (t) => {
  const running = { ...KEPT_ANSWER, id: "a2", day: "2026-12-08", at: LATER, asked: "2026-12-07T09:59:00.000Z" };
  const { board } = await taughtBoard(t, { rounds: [KEPT_ANSWER, running], alive: ["量子"] });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: false });
  const since = await taughtBoard(t, { rounds: [KEPT_ANSWER, { ...running, asked: "2026-12-07T10:01:00.000Z" }], alive: ["量子"] });
  assert.equal((await since.board()).q.taught[0].skipped, true);
});

test("taught on an old answer while the evening's round runs: that answer does not count, and its day is the one judged again", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  t.after(() => (saved === undefined ? delete process.env.LUNHUI_LINES_MODEL : (process.env.LUNHUI_LINES_MODEL = saved)));
  process.env.LUNHUI_LINES_MODEL = "on";
  t.mock.method(console, "log", () => {});
  const store = await tempStore(t), cache = await tempStore(t);
  const entry = { v: 1, at: "2026-12-04T01:00:00.000Z", by: "owner", run: null, why: "", evidence: [] };
  store.appendLine("lines.jsonl", { ...entry, id: "k1", kind: "line.create", line: { id: "L1", name: "量子", catalyst: "", events: [], links: [], pending: false } });
  store.appendLine("lines.jsonl", { ...entry, id: "k2", kind: "theme.link", themeId: "q", themeName: "量子", lineId: "L1", owner: "owner" });
  store.appendLine("line-answers.jsonl", { ...KEPT_ANSWER, day: "2026-12-04", at: "2026-12-04T12:40:00.000Z" });
  const up = Object.fromEntries([["sz000001", "平安银行"], ["sz000002", "万科Ａ"], ["sz000003", "名3"]].map(([symbol, n]) => [symbol, { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", n, r: "量子" }]));
  const kept = { up, broken: [], down: [], totals: { up: 3, broken: 0, down: 0 }, truncated: false, reasons: true, facts: true };
  cache.writeJson("role-days.json", { v: 1, asked: 0, days: { "2026-12-04": kept, "2026-12-07": kept } });
  // A clock that moves on at every look.
  let clock = Date.parse("2026-12-07T08:00:00Z");
  const asked = [], gates = [];
  const lineModel = { ...fakeModel(), request: async ({ kind, evidence }, hooks) => {
    if (!["answer", "teach"].includes(kind)) return { status: "skipped", reason: "x" };
    hooks?.started?.();
    asked.push({ kind, evidence });
    await new Promise((go) => gates.push(go));
    const identity = (stock) => (stock.name === "万科Ａ" ? (kind === "teach" ? "活口" : "淘汰") : "还看不出");
    return { status: "done", run: `run-${kind}`, output: { ignition: { pick: "none", notFound: true }, catalysts: [], stage: { pick: "还看不出", events: [] }, conclusion: "还看不出谁领。", unclear: [],
      stocks: evidence.stocks.map((stock) => ({ stock: stock.id, identity: identity(stock), since: evidence.date, basis: [], watch: null })) } };
  } };
  const themes = createThemesService({ store, seed: QUANTUM_SEED, resolveNames: async () => new Map() });
  const { call } = await serve(t, { store, cache, themes, lineModel, memory: createMemoryService({ store: await tempStore(t) }), poolFetchers: { up: async () => CANDIDATE_POOL, market: NO_POOLS.market }, now: () => new Date((clock += 1000)) });
  const until = async (check) => { for (let i = 0; i < 300 && !check(); i++) await new Promise((res) => setTimeout(res, 10)); assert.ok(check(), "never happened"); };
  const card = async () => (await call("GET", "/api/market/board")).data.themes[0].answer;
  assert.equal((await call("POST", "/api/review/run")).status, 200);
  await until(() => asked.length === 1);
  assert.deepEqual([asked[0].kind, asked[0].evidence.date], ["answer", "2026-12-07"]);
  // The form was opened on Friday's answer.
  assert.equal((await call("POST", "/api/lines/teach", { headers: JSON_HEADERS, body: JSON.stringify(TEACH) })).status, 201);
  assert.equal((await card()).taught[0].judging.state, "queued");
  gates[0]();
  await until(() => asked.length === 2);
  const evening = await card();
  assert.deepEqual([evening.latest.day, evening.latest.stocks.find((x) => x.symbol === "sz000002").identity], ["2026-12-07", "淘汰"]);
  assert.deepEqual([evening.taught[0].state, evening.taught[0].judging.state], ["waiting", "running"], "asked before the example was there");
  assert.deepEqual([asked[1].kind, asked[1].evidence.date, asked[1].evidence.examples.map((x) => [x.name, x.date])], ["teach", "2026-12-07", [["万科Ａ", "2026-12-04"]]]);
  gates[1]();
  await until(() => store.readLines("teachings.jsonl").records.some((r) => r.kind === "judged"));
  const { latest, taught: [item] } = await card();
  assert.deepEqual([latest.day, latest.stocks.find((x) => x.symbol === "sz000002").identity], ["2026-12-07", "活口"]);
  assert.deepEqual([item.state, item.day, item.answerId, item.judging], ["judged", "2026-12-04", latest.id, null]);
  assert.deepEqual([item.before.identity, item.after.identity], ["淘汰", "活口"]);
  assert.equal(asked.length, 2);
});

test("an answer leaves the plan rounds their time only on a trading day with the rounds on", async (t) => {
  const saved = process.env.LUNHUI_LINES_MODEL;
  process.env.LUNHUI_LINES_MODEL = "on";
  t.after(() => { process.env.LUNHUI_LINES_MODEL = saved; });
  // 21:27 in Beijing on a Monday, on a Sunday and on a Monday past the calendar.
  for (const [at, planRounds, ok] of [["2026-12-21T13:27:00Z", true, false], ["2026-12-21T13:27:00Z", false, true], ["2026-12-20T13:27:00Z", true, true], [`${PAST_CALENDAR}T13:27:00Z`, true, true]]) {
    // Never listening, so no round starts.
    const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, poolFetchers: NO_POOLS, store: await tempStore(t), planRounds, now: () => new Date(at),
      configureModel: async () => ({ configured: true, runtime: { model: "test-model" } }) });
    const ready = await workbenchInternalsForTests(server).lineModel().ready("teach");
    assert.deepEqual(ready, ok ? { ok: true } : { ok: false, reason: "排在预案后面。", wait: true }, `${at} ${planRounds}`);
  }
});

test("a fault in working out cold or skipped keeps the examples, said once", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const other = { ...TAUGHT, id: "x2", opId: "x2", lineId: "L2", themeId: "g" };
  const { board, walked, broken } = await taughtBoard(t, { taught: [TAUGHT, other], rounds: [roundOf("L9")], alive: ["量子"] });
  broken.live = true;
  for (let i = 0; i < 2; i++) {
    const { q, g } = await board();
    assert.deepEqual([...q.taught, ...g.taught].map((x) => [x.id, x.cold, x.skipped]), [["x1", false, false], ["x2", false, false]]);
    assert.equal(walked(), 1, "not tried again for the next theme");
  }
  assert.equal(logged.filter((line) => line.includes("线走不动")).length, 1);
  broken.live = false;
  assert.equal((await board()).q.taught[0].skipped, true);
});

test("the live lines are read once a board, and only for an example that waits", async (t) => {
  const other = { ...TAUGHT, id: "x2", opId: "x2", lineId: "L2", themeId: "g" };
  const more = { ...TAUGHT, id: "x3", opId: "x3", symbol: "sz000001" };
  const two = await taughtBoard(t, { taught: [TAUGHT, more, other], rounds: [roundOf("L9")], alive: ["量子"] });
  const { q, g } = await two.board();
  assert.deepEqual([...q.taught, ...g.taught].map((x) => [x.id, x.cold, x.skipped]), [["x3", false, true], ["x1", false, true], ["x2", true, false]]);
  assert.equal(two.walked(), 1);
  const judged = { v: 1, kind: "judged", id: "j1", at: LATER, exampleId: "x1", run: "run2", answerId: "a2", after: { identity: "活口", suffix: null } };
  // A failure before it was judged is over: its reason is not sent.
  const done = await taughtBoard(t, { taught: [TAUGHT, failedOn("f1", "2026-12-07"), judged], rounds: [roundOf("L2")] });
  const [item] = (await done.board()).q.taught;
  assert.deepEqual([stands(item), item.after, item.answerId], [{ state: "judged", reason: null, cold: false, skipped: false }, { identity: "活口", suffix: null }, "a2"]);
  assert.equal(done.walked(), 0);
});

test("a round of the line that failed since the example says so with its reason", async (t) => {
  // Stopped before the model: the failure is in the answer book alone.
  const { board, walked } = await taughtBoard(t, { rounds: [KEPT_ANSWER, roundOf("L1", { reason: "证据里带了段落号。" })] });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "failed", reason: "证据里带了段落号。", cold: false, skipped: false });
  assert.equal(walked(), 0);
  // One that failed before the example was taught is not about it.
  const before = await taughtBoard(t, { rounds: [roundOf("L1", { day: "2026-12-07", at: "2026-12-07T08:00:00.000Z" })] });
  assert.deepEqual(stands((await before.board()).q.taught[0]), { state: "waiting", reason: null, cold: false, skipped: false });
  // The example's own failure keeps its reason.
  const own = await taughtBoard(t, { taught: [TAUGHT, failedOn("f1", "2026-12-08")], rounds: [KEPT_ANSWER] });
  assert.deepEqual(stands((await own.board()).q.taught[0]), { state: "failed", reason: "步数用完了。", cold: false, skipped: false });
});

test("a line whose rounds failed on three days since is given up, with the last reason", async (t) => {
  const failures = ["2026-12-08", "2026-12-09", "2026-12-10"].map((day, i) => roundOf("L1", { day, at: `${day}T08:00:00.000Z`, reason: `第 ${i + 1} 次。` }));
  // The last round ran for another line alone: this one is no longer forced.
  const { board, walked } = await taughtBoard(t, { rounds: [KEPT_ANSWER, ...failures, roundOf("L2", { day: "2026-12-11", at: "2026-12-11T08:00:00.000Z" })] });
  assert.deepEqual(stands((await board()).q.taught[0]), { state: "gaveUp", reason: "第 3 次。", cold: false, skipped: false });
  assert.equal(walked(), 0);
  // Failed once with the model, twice before it.
  const mixed = await taughtBoard(t, { taught: [TAUGHT, failedOn("f1", "2026-12-08")], rounds: failures });
  assert.deepEqual(stands((await mixed.board()).q.taught[0]), { state: "gaveUp", reason: "第 3 次。", cold: false, skipped: false });
  // Given up in the example's own records.
  const own = await taughtBoard(t, { taught: [TAUGHT, ...["2026-12-08", "2026-12-09", "2026-12-10"].map((day, i) => failedOn(`f${i}`, day))], rounds: [KEPT_ANSWER] });
  assert.deepEqual(stands((await own.board()).q.taught[0]), { state: "gaveUp", reason: "步数用完了。", cold: false, skipped: false });
});

test("examples that cannot be read leave the board without them, said once until they can", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const { board, reads, broken } = await taughtBoard(t, { unreadable: true });
  for (let i = 0; i < 2; i++) {
    const { q } = await board();
    assert.deepEqual([q.latest.id, q.taught], ["a1", []]);
    assert.equal(reads(), 1, "one read a board, not one a theme");
  }
  assert.equal(logged.filter((line) => line.includes("例子本读不了")).length, 1);
  broken.on = false;
  assert.deepEqual((await board()).q.taught.map((x) => x.id), ["x1"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineService } from "../line-service.mjs";
import { createWorkbenchServer } from "../server.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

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
  const seen = { bootstrap: 0, undo: [], looks: [], changes: [] };
  return {
    seen,
    state: () => ({ lines: new Map(), tags: new Map(), themes: new Map() }),
    bootstrap: async () => { seen.bootstrap += 1; },
    look: async (input) => { seen.looks.push(input.date); return { basis: "industry", unlabelled: 0, lines: [] }; },
    closeDay: async () => {},
    undo: async (id) => { seen.undo.push(id); return undo(id); },
    changes: (date) => { seen.changes.push(date); return [{ id: "r1", at: "2026-12-07T07:00:00.000Z", by: "rule", run: null, text: "新建题材“量子科技”", undone: false, canUndo: true }]; },
  };
}
const fakeModel = (status = { enabled: true, date: "2026-12-07", runs: 2, max: 8, last: null }) =>
  ({ status: () => status, ready: async () => ({ ok: true }), request: async () => ({ status: "skipped", reason: "x" }) });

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
  assert.deepEqual(Object.keys(day.data).sort(), ["changes", "date", "live", "model", "review"]);
  assert.equal(day.data.review.headline, "主线：量子科技");
  assert.deepEqual(day.data.changes.map((c) => [c.id, c.text, c.canUndo]), [["r1", "新建题材“量子科技”", true]]);
  assert.deepEqual(day.data.model, status);
  assert.deepEqual(lines.seen.changes, ["2026-12-07"]);
  assert.equal((await call("GET", "/api/review/2026-02-30")).status, 400);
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

async function answersServer(t) {
  const store = await tempStore(t);
  store.appendLine("line-answers.jsonl", KEPT_ANSWER);
  store.appendLine("line-answers.jsonl", FAILED_ANSWER);
  const themes = createThemesService({ store, seed: QUANTUM_SEED, resolveNames: async () => new Map() });
  const served = await serve(t, { store, themes, lineModel: fakeModel(), now: MONDAY_EVENING });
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

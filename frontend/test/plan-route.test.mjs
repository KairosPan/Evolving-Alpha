import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkbenchServer, liveServerOptions, workbenchInternalsForTests } from "../server.mjs";
import { createPlanEvidenceReader, prevCloseOfQuote } from "../plan-evidence-input.mjs";
import { book as paperBook, look as paperLook } from "./fixtures/paper-books.mjs";
import { createStore } from "../workbench-store.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { PLANS_FILE } from "../plan-ledger.mjs";
import { ACCOUNT_FILE, orderId } from "../paper-ledger.mjs";
import { appendLook } from "../look-log.mjs";
import { cleanBuy, cleanPlan, versionRecord } from "./fixtures/plan-fixtures.mjs";

// The server's log lines go to stderr here. On stdout, in Chinese, they land among the messages the
// test runner reads there and now and then break it ("Unable to deserialize cloned data").
console.log = console.error;

// Sunday 2026-12-20 10:00 Beijing: no session; the plan block is the next trading day's (2026-12-21).
const SUNDAY = new Date("2026-12-20T02:00:00Z");
// Friday 2026-12-18 21:29:30 Beijing: the close round's forced start has passed (21:29:00), its window is open.
const FRIDAY_CLOSE = new Date("2026-12-18T13:29:30Z");
const TARGET = "2026-12-21";
const PHASE = () => ({ phase: "closed", label: "休市", date: "2026-12-20", session: { label: "休市", nextTradingDate: TARGET } });

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(t, name, value) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

// Waits for `done` (polled every 10 ms), failing after 5 s.
async function until(done, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await delay(10);
  }
}

function fakeAccount(calls = []) {
  return {
    calls,
    start: () => calls.push(["start"]),
    view: () => ({ readable: true, cashCents: 10_000_000, positions: [], orders: [] }),
    status: () => ({ readable: true, waitingClose: false }),
    symbols: () => [],
    cancelOrder: (...args) => {
      calls.push(["cancelOrder", ...args]);
      return { record: { id: "cancel" }, duplicate: false };
    },
  };
}

// Timers that never fire: what the rounds' schedule asked for is kept.
function fakeTimers() {
  const set = [];
  const cleared = [];
  return {
    set, cleared,
    setTimeout: (fn, ms) => {
      const handle = { ms, unref() {} };
      set.push(handle);
      return handle;
    },
    clearTimeout: (handle) => cleared.push(handle),
  };
}

// A plan model that only records what it was asked.
function stubPlanModel(asked = [], answer = { status: "skipped", reason: "测试不跑模型。" }) {
  return {
    asked,
    request: async (args) => {
      asked.push(args);
      return answer;
    },
    status: () => ({ enabled: true, date: "2026-12-18", runs: 0, max: 7, last: null }),
    roundsOf: () => null,
  };
}

// The board's closed-day facts: one theme on the line "旅游", 凯撒旅业 leading it.
const board = {
  factsOf: async () => [{
    themeId: "t-travel", themeName: "旅游", owner: "agent",
    line: { id: "lyou", name: "旅游", tags: ["旅游", "免税"] },
    catalysts: ["旅游消费政策"],
    members: [
      { symbol: "sz000796", name: "凯撒旅业", short: "总龙", days: [{ date: "2026-12-18", sealed: true, streak: 3 }] },
      { symbol: "sz002707", name: "众信旅游", short: null, days: [] },
    ],
    counts: [{ date: "2026-12-18", read: true, lineUp: 6, firstBoards: 2, marketUp: 60, marketDown: 4, symbols: ["sz000796"] }],
    lead: { symbol: "sz000796", name: "凯撒旅业" },
    leadBy: "rule",
  }],
};

// Quotes after Friday's close: 凯撒旅业 closed at 3.72 (3.38 the day before).
const market = {
  quotes: async (symbols) => ({
    quotes: symbols.map((symbol) => ({ symbol, name: symbol, last: 3.72, previousClose: 3.38, quality: "live" })),
  }),
};

// Everything that could reach the network, failing fast unless a test hands in its own.
const offline = () => {
  throw new Error("network in a test");
};
const NO_NETWORK = Object.freeze({
  board: { factsOf: offline, lineFactsOf: offline, snapshot: offline },
  strongest: { snapshot: offline },
  poolFetchers: { up: offline, market: offline },
  backupPoolFetchers: { up: offline, market: offline },
  readDailyBars: offline,
});

async function start(t, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, getPhase: PHASE, now: () => SUNDAY, ...NO_NETWORK, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise((res) => { closed = true; server.close(res); }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${base}/api/session`)).json();
  const post = (path, payload, headers = {}) => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken, ...headers },
    body: JSON.stringify(payload),
  });
  const get = async (path) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json() };
  };
  return { server, base, post, get, close };
}

// A data directory whose plans' ledger holds one version for 2026-12-21: a buy of 凯撒旅业,
// a hold of 首开股份 and a skip; its run's evidence names L1 "旅游".
function planned(t) {
  const dir = tempDir(t, "plan-route-");
  const runs = tempDir(t, "plan-route-runs-");
  const plan = cleanPlan({ buys: [cleanBuy()], holds: [{ symbol: "sh600376", exits: "照旧" }], skips: [{ target: "L2", why: "地产线没有接力。" }] });
  writeFileSync(join(dir, PLANS_FILE), `${JSON.stringify(versionRecord(plan))}\n`);
  mkdirSync(join(runs, "run-1"));
  writeFileSync(join(runs, "run-1", "evidence.json"), JSON.stringify({ lines: [
    { id: "L1", name: "旅游", members: [{ id: "L1-1", symbol: "sz000796", identities: { owner: "总龙", model: null, rule: "领涨" } }] }, { id: "L2", name: "地产" },
  ] }));
  return { dir, runs, store: createStore({ dir }) };
}

const planRecords = (dir) =>
  existsSync(join(dir, PLANS_FILE)) ? readFileSync(join(dir, PLANS_FILE), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

test("GET /api/plan answers the view", async (t) => {
  const { store, runs } = planned(t);
  const { get } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  const res = await get("/api/plan");
  assert.equal(res.status, 200);
  assert.equal(res.body.simulated, true);
  assert.equal(res.body.date, TARGET);
  assert.equal(res.body.forDay, "下一个交易日");
  assert.equal(res.body.trial, true);
  assert.deepEqual(res.body.stance, { act: "做", why: "修复期只做最强的一只。" });
  assert.deepEqual(res.body.rows.map((row) => [row.entryId, row.kind, row.canVoid]), [["v1-b1", "buy", true], ["v1-h1", "hold", false], ["v1-s1", "skip", true]]);
  // The line names come from the version's own evidence.
  assert.equal(res.body.rows[0].detail.line, "旅游");
  // The owner's identity too: the buy calls 凯撒旅业 总龙 as the owner does.
  assert.deepEqual([res.body.rows[0].detail.ownerIdentity, res.body.rows[0].detail.ownerSame], ["总龙", true]);
  assert.equal(res.body.rows[2].head, "地产这条线");
});

test("GET /api/plan calls a stock the plan only mentions by the name in the version's own evidence", async (t) => {
  const { dir, store, runs } = planned(t);
  const plan = cleanPlan({
    buys: [cleanBuy({ require: [{ kind: "changeNow", symbol: "sz002050", min: 3 }] })], holds: [],
    skips: [{ target: "sz002017", why: "不追明牌补涨。" }, { target: "sz002086", why: "不接尾盘烂板。" }],
  });
  writeFileSync(join(dir, PLANS_FILE), `${JSON.stringify(versionRecord(plan))}\n`);
  writeFileSync(join(runs, "run-1", "evidence.json"), JSON.stringify({
    lines: [], stocks: { sz002050: { name: "三花智控", prevCloseCents: 3604 }, sz002017: { name: "东信和平", prevCloseCents: 2234 }, sz002086: { name: null, prevCloseCents: 761 } },
  }));
  const { get } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  const { rows } = (await get("/api/plan")).body;
  assert.deepEqual(rows[0].detail.require, ["三花智控 涨幅不少于 +3%"]);
  assert.deepEqual(rows.filter((row) => row.kind === "skip").map((row) => row.head), ["东信和平", "sz002086"], "without a name in the evidence, the code");
});

test("both void routes need the token and the same origin", async (t) => {
  const { dir, store, runs } = planned(t);
  const { post } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  const writes = [
    ["/api/plan/entries/void", { opId: "w-1", date: TARGET, entryId: "v1-b1" }],
    ["/api/plan/void", { opId: "w-2", date: TARGET }],
  ];
  for (const [path, payload] of writes) {
    assert.equal((await post(path, payload, { "X-Workbench-Token": "" })).status, 403, `${path} without the token`);
    assert.equal((await post(path, payload, { "X-Workbench-Token": "wrong" })).status, 403, `${path} with a wrong token`);
    assert.equal((await post(path, payload, { Origin: "http://evil.example" })).status, 403, `${path} from another origin`);
    assert.equal((await post(path, payload, { "Sec-Fetch-Site": "cross-site" })).status, 403, `${path} cross-site`);
  }
  assert.deepEqual(planRecords(dir).filter((r) => r.kind === "ownerVoid"), [], "a refused write never reaches the plans");
  const one = await post(...writes[0]);
  assert.equal(one.status, 201);
  const body = await one.json();
  assert.equal(body.duplicate, false);
  assert.deepEqual([body.record.kind, body.record.entryId, body.record.symbols], ["ownerVoid", "v1-b1", ["sz000796"]]);
  const all = await post(...writes[1]);
  assert.equal(all.status, 201);
  assert.deepEqual((await all.json()).record.entryId, null);
  assert.deepEqual(planRecords(dir).filter((r) => r.kind === "ownerVoid").map((r) => r.opId), ["w-1", "w-2"]);
});

test("a body with other keys is a 400, a hold a 422, an opId conflict a 409", async (t) => {
  const { dir, store, runs } = planned(t);
  const { post } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  const status = async (path, payload) => (await post(path, payload)).status;
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: TARGET, entryId: "v1-b1", extra: 1 }), 400);
  assert.equal(await status("/api/plan/void", { opId: "a-1", date: TARGET, entryId: "v1-b1" }), 400, "the whole version's void takes no entryId");
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: TARGET }), 400, "an entry's void needs its entryId");
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: "2026-12-2", entryId: "v1-b1" }), 400);
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: TARGET, entryId: "v1-x1" }), 400);
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: TARGET, entryId: "v1-b123" }), 400);
  assert.equal(await status("/api/plan/entries/void", { opId: "a".repeat(41), date: TARGET, entryId: "v1-b1" }), 400, "an opId over 40");
  assert.equal(await status("/api/plan/entries/void", { opId: "a-1", date: TARGET, entryId: "v1-b1", why: "x".repeat(201) }), 400);
  assert.deepEqual(planRecords(dir).filter((r) => r.kind === "ownerVoid"), []);

  const hold = await post("/api/plan/entries/void", { opId: "a-2", date: TARGET, entryId: "v1-h1" });
  assert.equal(hold.status, 422);
  assert.match((await hold.json()).error.message, /卖掉/);

  assert.equal(await status("/api/plan/entries/void", { opId: "a-3", date: TARGET, entryId: "v1-b1", why: "不想要" }), 201);
  const again = await post("/api/plan/entries/void", { opId: "a-3", date: TARGET, entryId: "v1-b1", why: "不想要" });
  assert.equal(again.status, 201);
  assert.equal((await again.json()).duplicate, true, "the same opId again is a duplicate");
  const other = await post("/api/plan/entries/void", { opId: "a-3", date: TARGET, entryId: "v1-s1" });
  assert.equal(other.status, 409);
  assert.equal((await other.json()).error.code, "OPERATION_CONFLICT");
  assert.equal(planRecords(dir).filter((r) => r.kind === "ownerVoid").length, 1);
});

test("the rounds start and stop with the server only with planRounds", async (t) => {
  const store = createStore({ dir: tempDir(t, "plan-rounds-") });
  const off = fakeTimers();
  const quiet = await start(t, { store, paper: fakeAccount(), planModel: stubPlanModel(), planTimers: off });
  await delay(20);
  assert.deepEqual(off.set, [], "without planRounds nothing is scheduled");
  await quiet.close();

  const on = fakeTimers();
  const running = await start(t, { store, paper: fakeAccount(), planModel: stubPlanModel(), planTimers: on, planRounds: true });
  await until(() => on.set.length > 0);
  assert.deepEqual(on.cleared, []);
  await running.close();
  assert.equal(on.cleared.at(-1), on.set.at(-1), "closing the server stops the rounds' next look");
});

test("LUNHUI_PLAN_MODEL=off: no round runs and the view says the model is off", async (t) => {
  withEnv(t, "LUNHUI_PLAN_MODEL", "off");
  const dir = tempDir(t, "plan-off-");
  const timers = fakeTimers();
  const { get } = await start(t, {
    store: createStore({ dir }), paper: fakeAccount(), board, now: () => FRIDAY_CLOSE, getPhase: PHASE,
    planRounds: true, planTimers: timers, plansRunDir: tempDir(t, "plan-off-runs-"),
  });
  const res = await get("/api/plan");
  assert.equal(res.status, 200);
  assert.equal(res.body.date, TARGET);
  assert.equal(res.body.none, "下一个交易日没有预案：预案的模型关着");
  assert.deepEqual(timers.set, [], "the rounds were never started");
  assert.deepEqual(planRecords(dir), [], "no round on record");
});

test("LUNHUI_PLAN_AUCTION=off is handed to the checks", async (t) => {
  for (const [value, auctionOn] of [["off", false], [undefined, true]]) {
    withEnv(t, "LUNHUI_PLAN_AUCTION", value);
    const asked = [];
    const { close } = await start(t, {
      store: createStore({ dir: tempDir(t, "plan-auction-") }), cache: createStore({ dir: tempDir(t, "plan-auction-cache-") }),
      paper: fakeAccount(), board, market, now: () => FRIDAY_CLOSE, planRounds: true, planTimers: fakeTimers(),
      planModel: stubPlanModel(asked),
    });
    await until(() => asked.length > 0);
    const [request] = asked;
    assert.equal(request.auctionOn, auctionOn, `LUNHUI_PLAN_AUCTION=${value}`);
    assert.equal(request.round, "close");
    assert.equal(request.evidence.round, "close");
    assert.equal(request.evidence.date, TARGET, "Friday evening's round is Monday's plan");
    assert.ok(request.bookIds.includes("P0452") && request.bookIds.includes("P0001"), "bookIds: every paragraph of the book");
    await close();
  }
});

test("the evidence never reads the owner's holdings or trades.jsonl", async (t) => {
  const dir = tempDir(t, "plan-evidence-");
  // The owner's own trades and opening, with codes that appear nowhere else.
  writeFileSync(join(dir, "trades.jsonl"), `${JSON.stringify({ v: 1, kind: "opening", cashCents: 100, positions: [{ symbol: "sh600999", qty: 100, costCents: 1000 }] })}\n${JSON.stringify({ v: 1, kind: "trade", symbol: "sz002999", side: "buy", qty: 100 })}\n`);
  const real = createStore({ dir });
  // Friday's 15:00 look judged 修复.
  appendLook(real, {
    v: 1, id: "look-1500", at: "2026-12-18T07:00:20.000Z", date: "2026-12-18", kind: "board", trigger: "key", keyTime: "15:00",
    complete: true, judged: { mode: "REPAIR", stage: "修复", because: "连板高度回升" },
    snapshot: { reading: { stage: "修复", height: 4 }, highLow: { high: "旅游", low: null } },
  });
  const read = [];
  const store = new Proxy(real, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      return (...args) => {
        if (typeof args[0] === "string") read.push(args[0]);
        if (typeof args[0] === "string" && /trades|holdings/.test(args[0])) throw new Error(`read the owner's ${args[0]}`);
        return value.apply(target, args);
      };
    },
  });
  // Touching the holdings service at all throws.
  const holdings = new Proxy({}, { get(_, key) { throw new Error(`holdings.${String(key)} touched`); } });
  const { server } = await start(t, {
    store, holdings, board, market, cache: createStore({ dir: tempDir(t, "plan-evidence-cache-") }), now: () => FRIDAY_CLOSE,
    planModel: stubPlanModel(),
  });
  const { planEvidence } = workbenchInternalsForTests(server);
  const evidence = await planEvidence("close", TARGET, "2026-12-18T21:29:30+08:00");
  const text = JSON.stringify(evidence);
  assert.ok(!text.includes("600999") && !text.includes("002999"), "no code of the owner's trades");
  assert.ok(!read.some((name) => /trades|holdings/.test(name)), `files read: ${read.join(", ")}`);
  // The rest is there: the line with its three identities, the paper account, the book.
  assert.equal(evidence.lines[0].name, "旅游");
  assert.deepEqual(evidence.lines[0].members[0].identities, { owner: null, model: null, rule: "领涨" });
  assert.equal(evidence.account.capitalCents, 10_000_000);
  assert.ok(evidence.rules.book.length > 0 && evidence.rules.book.every((p) => /^P\d{4}$/.test(p.id)));
  assert.ok(evidence.rules.judgment && Array.isArray(evidence.rules.judgment.groups));
  // The market: Friday's close with its readings; the cards of 修复 and the stages either side, not yet reviewed.
  assert.deepEqual(evidence.market.closes.at(-1), {
    id: "M5", date: "2026-12-18", mode: "REPAIR", stage: "修复", because: "连板高度回升", reading: { stage: "修复", height: 4 }, highLow: { high: "旅游", low: null },
  });
  assert.ok(evidence.missing.includes("2026-12-17 的收盘"), "a day that judged nothing is named missing");
  assert.ok(evidence.rules.cards.length > 0);
  assert.ok(evidence.rules.cards.every((card) => card.draft === true && card.stages.some((s) => ["退潮", "修复", "混沌"].includes(s))));
  // The close round's last close is today's close.
  assert.equal(evidence.stocks.sz000796.prevCloseCents, 372);
  assert.equal(evidence.stocks.sz000796.limitUpCents, 409);
});

test("evidence too big even trimmed fails the round on record", async (t) => {
  const dir = tempDir(t, "plan-big-");
  const huge = "规".repeat(200_000);
  const memory = { rules: () => [{ id: "r1", text: huge }], view: () => ({ rules: [] }) };
  const { server } = await start(t, {
    store: createStore({ dir }), memory, paper: fakeAccount(), board, now: () => FRIDAY_CLOSE, planModel: stubPlanModel(),
  });
  const { planEvidence } = workbenchInternalsForTests(server);
  await assert.rejects(planEvidence("close", TARGET, "2026-12-18T21:29:30+08:00"), RangeError);
  const [record] = planRecords(dir);
  assert.deepEqual([record.kind, record.id, record.round, record.ok, record.code], ["round", `${TARGET}:close:1`, "close", false, "EVIDENCE_TOO_BIG"]);
});

test("the rule drafted from an example reaches the plan only once the owner has settled it", async (t) => {
  const DRAFT = "主营与题材无关、只靠参股沾上的，判为跟风。";
  const store = createStore({ dir: tempDir(t, "plan-draft-") });
  const at = "2026-12-18T10:00:00.000Z";
  store.appendLine("teachings.jsonl", { v: 1, kind: "example", id: "x1", opId: "x1", at, by: "owner", lineId: "lyou", lineName: "旅游", themeId: "t-travel", symbol: "sz002707", name: "众信旅游", day: "2026-12-18", identity: "跟风", why: "只靠参股", answerId: "a1", before: null, evidenceFile: null });
  store.appendLine("teachings.jsonl", { v: 1, kind: "judged", id: "j1", at, exampleId: "x1", run: "r1", answerId: "a2", after: null, lesson: { text: DRAFT, same: null, against: [] } });
  const { server, post } = await start(t, {
    store, memory: createMemoryService({ store: createStore({ dir: tempDir(t, "plan-draft-memory-") }) }), paper: fakeAccount(), board, now: () => FRIDAY_CLOSE, planModel: stubPlanModel(),
  });
  const { planEvidence } = workbenchInternalsForTests(server);
  const read = () => planEvidence("close", TARGET, "2026-12-18T21:29:30+08:00");
  assert.ok(!JSON.stringify(await read()).includes(DRAFT));
  assert.equal((await post("/api/lines/teach/x1/settle", { choice: "rule" })).status, 201);
  assert.deepEqual((await read()).rules.owner.map((rule) => rule.text), [DRAFT]);
});

test("the midday round reads the market's limit-ups: the kept pools of the closed days and the 11:30 look's own", async (t) => {
  // Monday 2026-12-21, 11:31 Beijing: the 11:30 look is due and taken when the server starts.
  const now = () => new Date("2026-12-21T03:31:00Z");
  const up = (n, s) => ({ s, b: 0, f: 93500, l: 93500, t: "换手板", n, r: "旅游", o: 10, a: 1e8, c: 5e9 });
  const roleDays = { fill: () => {}, days: () => new Map([["2026-12-18", { up: { sz000573: up("粤宏远Ａ", 5) }, broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, reasons: true }]]) };
  const snapshot = { date: "2026-12-21", basis: "live", waitingOpen: false, phase: "mid", limitUp: { count: 1, maxHeight: 6 }, notes: [], reading: { stage: "发酵", because: "赚钱效应。" } };
  const cycle = { look: async () => ({ snapshot, complete: true, missing: [], members: [{ symbol: "sz000573", name: "粤宏远Ａ", streak: 6, industry: "房地产" }], brokenMembers: ["sh601222"] }), coolingUntil: () => null };
  const { server } = await start(t, {
    store: createStore({ dir: tempDir(t, "plan-ups-server-") }), paper: fakeAccount(), board, cycle, roleDays, keyLooks: true, now, planModel: stubPlanModel(),
    market: { quotes: async (symbols) => ({ quotes: symbols.map((symbol) => ({ symbol, name: symbol, last: 10, previousClose: 9.5, quotedAt: "2026-12-21T11:30:00+08:00", quality: "live" })) }) },
  });
  const { planEvidence } = workbenchInternalsForTests(server);
  let e = await planEvidence("midday", TARGET, "2026-12-21T11:35:00+08:00");
  for (let i = 0; i < 50 && e.limitUps.stocks.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    e = await planEvidence("midday", TARGET, "2026-12-21T11:35:00+08:00");
  }
  assert.deepEqual(e.limitUps.stocks.map((s) => [s.id, s.symbol, s.days.length]), [["U1", "sz000573", 1], ["U2", "sh601222", 0]]);
  assert.equal(e.stocks.sz000573.prevCloseCents, 950);
  assert.equal(e.missing.includes("今天上午的涨停池"), false);
  // The other rounds read the closed day's alone.
  assert.deepEqual((await planEvidence("pre", TARGET, "2026-12-21T08:55:00+08:00")).limitUps.stocks.map((s) => s.symbol), ["sz000573"]);
});

test("the line model and the plan model share one lane", async (t) => {
  withEnv(t, "LUNHUI_PLAN_MODEL", "on");
  withEnv(t, "LUNHUI_LINES_MODEL", "on");
  const { server } = await start(t, {
    store: createStore({ dir: tempDir(t, "plan-lane-") }), paper: fakeAccount(),
    linesRunDir: tempDir(t, "plan-lane-lines-"), plansRunDir: tempDir(t, "plan-lane-plans-"),
    configureModel: async () => ({ configured: true, runtime: { model: "test-model" } }),
  });
  const internals = workbenchInternalsForTests(server);
  // A plan round holds the lane: the naming is turned down as busy.
  const release = internals.modelLane().tryHold("plan-close");
  assert.ok(release);
  const ready = await internals.lineModel().ready("close");
  assert.deepEqual([ready.ok, ready.busy], [false, true]);
  release();
  // The naming holds it: a plan round waits for it, and gets nothing before its latest start.
  const held = internals.modelLane().tryHold("lines");
  assert.ok(held);
  const answer = await internals.planModel().request({
    round: "close", evidence: { v: 1, round: "close", date: TARGET, stocks: {} },
    startBy: new Date(SUNDAY.getTime() + 50), deadline: new Date(SUNDAY.getTime() + 60_000),
  });
  assert.deepEqual(answer, { status: "skipped", reason: "模型一直被占着。" });
  held();
});

test("the static allowlist is unchanged", async (t) => {
  const { base } = await start(t, { paper: fakeAccount(), planModel: stubPlanModel() });
  for (const name of ["plan-view.mjs", "plan-executor.mjs", "plan-evidence.mjs", "plan-rounds.mjs", "server.mjs"])
    assert.equal((await fetch(`${base}/${name}`)).status, 404, name);
  for (const name of ["mode-page.js", "mode-words.js", "app.js"])
    assert.equal((await fetch(`${base}/${name}`)).status, 200, name);
});

test("the live service schedules the plan rounds only with LUNHUI_PLAN_ROUNDS=on", () => {
  assert.equal(liveServerOptions({}).planRounds, false, "off by default");
  assert.equal(liveServerOptions({ LUNHUI_PLAN_ROUNDS: "off" }).planRounds, false);
  assert.equal(liveServerOptions({ LUNHUI_PLAN_ROUNDS: "yes" }).planRounds, false);
  assert.equal(liveServerOptions({ LUNHUI_PLAN_ROUNDS: "on" }).planRounds, true);
  // The rest of the live options are as before.
  assert.deepEqual({ ...liveServerOptions({}), planRounds: undefined }, {
    autoReview: true, autoNewWords: true, bootLines: true, watchSignals: true, keyLooks: true,
    paperWatch: true, xueqiuChrome: true, autoNews: true, planRounds: undefined, keepAwake: false,
  });
  assert.equal(liveServerOptions({ LUNHUI_NEW_WORDS: "off" }).autoNewWords, false);
});

test("before the open, a quote still of the last session gives its last as the close", async (t) => {
  // Monday 2026-12-21 08:55 Beijing: no look yet today.
  const MONDAY_PRE = new Date("2026-12-21T00:55:00Z");
  const twoBoards = {
    factsOf: async () => [{
      themeId: "t", themeName: "旅游", line: { id: "lyou", name: "旅游", tags: [] }, catalysts: [],
      members: [{ symbol: "sz000796", name: "凯撒旅业" }, { symbol: "sz002707", name: "众信旅游" }, { symbol: "sh600138", name: "中青旅" }],
      counts: [{ date: "2026-12-18", read: true, lineUp: 3 }], lead: null,
    }],
  };
  const quotes = {
    // Friday's session, still shown before Monday's open: its last is Friday's close.
    sz000796: { last: 3.72, previousClose: 3.38, quotedAt: "2026-12-18T15:00:03+08:00" },
    // Already Monday's session: its previous close is Friday's close.
    sz002707: { last: 7.7, previousClose: 7.0, quotedAt: "2026-12-21T09:15:03+08:00" },
    // No time on it: it cannot be told which session it is.
    sh600138: { last: 12.5, previousClose: 12.0, quotedAt: null },
  };
  const stub = { quotes: async (symbols) => ({ quotes: symbols.map((symbol) => ({ symbol, name: symbol, quality: "live", ...quotes[symbol] })) }) };
  const { server } = await start(t, {
    store: createStore({ dir: tempDir(t, "plan-pre-") }), paper: fakeAccount(), board: twoBoards, market: stub, now: () => MONDAY_PRE, planModel: stubPlanModel(),
  });
  const evidence = await workbenchInternalsForTests(server).planEvidence("pre", TARGET, "2026-12-21T08:55:00+08:00");
  assert.equal(evidence.stocks.sz000796.prevCloseCents, 372);
  assert.equal(evidence.stocks.sz002707.prevCloseCents, 700);
  assert.equal(evidence.stocks.sh600138.prevCloseCents, null);
  assert.ok(evidence.missing.includes("昨收（1 只没读到）"));
  // The close round always takes the last (today's close).
  assert.equal(prevCloseOfQuote({ last: 3.72, previousClose: 3.38, quotedAt: null }, "close", "2026-12-18"), 372);
  assert.equal(prevCloseOfQuote({ last: 3.72, previousClose: 3.38, quotedAt: "2026-12-18T15:00:03+08:00", quality: "missing" }, "pre", TARGET), null);
});

// The plan evidence's reader on stubs: the board's closed-day facts as given (most limit-ups first),
// the paper account's positions and orders, the owner's voided codes; every code asked a quote is kept in `asked`.
function readerOn(t, { facts, positions = [], orders = [], voided = [], watched = [], previous = null, closed = [] }) {
  const asked = [];
  const dir = tempDir(t, "plan-input-");
  if (closed.length) writeFileSync(join(dir, ACCOUNT_FILE), closedTrades(closed).map((record) => `${JSON.stringify(record)}\n`).join(""));
  const store = createStore({ dir });
  const deps = {
    store: () => store,
    board: () => ({ factsOf: async () => facts }),
    themes: () => ({ list: async () => [] }),
    answers: () => ({ latest: () => null }),
    account: () => ({ view: () => ({ readable: true, cashCents: 10_000_000, positions, orders }) }),
    flashes: () => ({ find: () => [] }),
    memory: () => ({ rules: () => [] }),
    executor: () => ({ triggers: { symbols: () => watched } }),
    // The version in force since Sunday evening, when there is one.
    plans: () => ({ day: () => ({ voidedSymbols: new Set(voided), versions: previous ? [{ effectiveAt: "2026-12-20T20:40:00+08:00", plan: previous }] : [] }) }),
    market: () => ({
      quotes: async (symbols) => {
        // As the provider does: a code that is not one fails the whole call.
        if (symbols.some((symbol) => !/^(sh|sz)\d{6}$/.test(symbol))) throw new TypeError(`not a code: ${symbols.join(",")}`);
        asked.push(...symbols);
        return { quotes: symbols.map((symbol) => ({ symbol, name: symbol, last: 10, previousClose: 9.5, quotedAt: "2026-12-18T15:00:03+08:00", quality: "live" })) };
      },
    }),
    // The auction and midday rounds' five-level books: the same answer, as books.
    books: async (symbols) => {
      if (symbols.some((symbol) => !/^(sh|sz)\d{6}$/.test(symbol))) throw new TypeError(`not a code: ${symbols.join(",")}`);
      asked.push(...symbols);
      return symbols.map((symbol) => paperBook({ symbol, name: symbol, at: "2026-12-18 15:00:03", prev: 950, last: 1000 }));
    },
    whoLeads: () => null,
    judgmentOf: () => null,
    lunhuiDir: tempDir(t, "plan-input-lunhui-"),
  };
  const reader = { ...createPlanEvidenceReader(deps), deps };
  return { reader, asked, input: (round = "pre") => reader.input(round, TARGET, round === "auction" ? "2026-12-21T09:25:35+08:00" : "2026-12-21T08:55:00+08:00") };
}
// The paper account's records of one bought-and-sold trade per code (opened 12-16, bought 12-17, sold 12-18): its last closed.
function closedTrades(codes) {
  const at = (date, clock) => `${date}T${clock}+08:00`;
  const records = [{ v: 1, kind: "open", id: "open", at: at("2026-12-16", "15:10:00"), date: "2026-12-16", capitalCents: 10_000_000, by: "system", opId: null }];
  codes.forEach(({ symbol, name }, k) => {
    for (const [date, side, priceCents] of [["2026-12-17", "buy", 675], ["2026-12-18", "sell", 700]]) {
      const origin = side === "buy" ? `buy.p${k}.e1` : `sell.${k}.stop`;
      const id = orderId(date, origin, 1);
      records.push(
        { v: 1, kind: "order", id, at: at(date, `10:0${k}:00`), date, symbol, name, side, priceCents, qty: 1_000, venue: "continuous", releaseAt: null,
          until: `${date}T15:00:00+08:00`, checkAt: null, reprice: false, how: side === "buy" ? "打板买" : "跌到就卖", by: side === "buy" ? "plan" : "rule", origin, plan: null, params: {}, quotedMs: 0, look: null },
        { v: 1, kind: "fill", id: `${id}:f1`, at: at(date, `10:0${k}:30`), date, orderId: id, priceCents, qty: 1_000,
          feesCents: { commission: 500, transfer: 7, stamp: side === "sell" ? 350 : 0 }, how: "吃卖盘", quotedMs: 0, look: null },
      );
    }
  });
  return records;
}

// `lines` lines (numbered from `from`) of `size` members each; line i's member j has code(i, j), a main-board code (in scope) by default.
const mainCode = (i, j) => `sh60${String(i * 100 + j).padStart(4, "0")}`;
const chinextCode = (i, j) => `sz30${String(i * 100 + j).padStart(4, "0")}`;
const factsOf = (lines, size, { code = mainCode, from = 0 } = {}) => Array.from({ length: lines }, (_, k) => {
  const i = from + k;
  return {
    themeId: `t${i}`, themeName: `线${i}`, line: { id: `l${i}`, name: `线${i}`, tags: [] }, catalysts: [],
    members: Array.from({ length: size }, (_, j) => ({ symbol: code(i, j), name: `股${i}-${j}` })),
    counts: [{ date: "2026-12-18", read: true, lineUp: 50 - i }], lead: null,
  };
});

test("every stock is asked its previous close, the account's positions and orders first", async (t) => {
  const { input, asked } = readerOn(t, {
    facts: factsOf(8, 12),
    positions: [{ symbol: "sh601999", name: "持着的" }],
    orders: [{ symbol: "sz000999", name: "挂着的", side: "buy", status: "挂着" }],
  });
  const gathered = await input();
  // 96 members and the two, none left out.
  assert.equal(asked.length, 98);
  assert.deepEqual(asked.slice(0, 2), ["sh601999", "sz000999"]);
  assert.equal(gathered.stocks.get("sh601999").prevCloseCents, 1000);
  assert.equal(gathered.stocks.get("sz000999").prevCloseCents, 1000);
  assert.equal(gathered.missing.some((what) => what.startsWith("昨收")), false, gathered.missing.join("、"));
  assert.equal(gathered.stocks.size, 98);
  assert.equal(gathered.stocks.get(mainCode(7, 11)).prevCloseCents, 1000);
});

test("each line's top member is asked before any line's fifth: the members by rank across lines", async (t) => {
  const { input, asked } = readerOn(t, { facts: factsOf(8, 12) });
  await input();
  const at = (symbol) => asked.indexOf(symbol);
  for (let i = 0; i < 8; i++) assert.equal(at(mainCode(i, 0)), i, `line ${i}'s first`);
  const firsts = Math.max(...Array.from({ length: 8 }, (_, i) => at(mainCode(i, 0))));
  for (let i = 0; i < 8; i++) assert.ok(at(mainCode(i, 4)) > firsts, `line ${i}'s fifth`);
  assert.equal(asked.length, 96);
  // The leader listed last in its line is that line's top member: it is asked in the first rank.
  const facts = factsOf(3, 12);
  facts[2].lead = { symbol: mainCode(2, 11) };
  const ranked = readerOn(t, { facts });
  await ranked.input();
  assert.equal(ranked.asked.indexOf(mainCode(2, 11)), 2);
});

test("a hundred stocks a call, all out together; one that fails is asked once more, and only its own are lost", async (t) => {
  for (const [failures, unpriced] of [[1, 0], [2, 88]]) {
    const calls = [];
    let left = failures, out = 0, together = 0;
    const { reader } = readerOn(t, { facts: factsOf(12, 24) });
    const inner = createPlanEvidenceReader({ ...reader.deps, books: async (symbols) => {
      calls.push(symbols.length);
      together = Math.max(together, out += 1);
      await delay(1);
      out -= 1;
      if (symbols.length === 88 && left > 0) { left -= 1; throw new Error("ECONNRESET"); }
      return symbols.map((symbol) => paperBook({ symbol, name: symbol, at: "2026-12-18 15:00:03", prev: 950, last: 1000 }));
    } });
    const gathered = await inner.input("pre", TARGET, "2026-12-21T08:55:00+08:00");
    assert.deepEqual(calls, [100, 100, 88, 88], `${failures} failures`);
    assert.equal(together, 3, "the second goes out before the first is answered");
    assert.equal([...gathered.stocks.values()].filter((stock) => stock.prevCloseCents === null).length, unpriced);
    assert.equal(gathered.missing.includes(`昨收（${unpriced} 只没读到）`), unpriced > 0);
  }
});

test("the auction round reads the 09:25 look after the quotes: one written while they are asked is in it", async (t) => {
  const { reader } = readerOn(t, { facts: factsOf(1, 2) });
  const auction = { indices: [], yesterday: { count: 32, up: 16, down: 15 } };
  const inner = createPlanEvidenceReader({ ...reader.deps, books: async (symbols) => {
    appendLook(reader.deps.store(), { v: 1, id: "a", date: TARGET, at: "2026-12-21T01:25:31.000Z", kind: "auction", trigger: "key", keyTime: "09:25", attempt: 1, complete: true, missing: [], notes: [], auction, snapshot: null, judged: null, members: null });
    return reader.deps.books(symbols);
  } });
  const gathered = await inner.input("auction", TARGET, "2026-12-21T09:25:35+08:00");
  assert.deepEqual(gathered.auction.look, auction);
  assert.equal(gathered.missing.includes("09:25 的竞价看盘"), false);
});

test("every flash that names one of them is read, however many", async (t) => {
  const { reader } = readerOn(t, { facts: factsOf(1, 2) });
  const kept = Array.from({ length: 300 }, (_, i) => ({ time: "2026-12-18 10:00:00", title: `股0-0 的第 ${i} 条` }));
  const inner = createPlanEvidenceReader({ ...reader.deps, flashes: () => ({ find: ({ max }) => kept.slice(0, max) }) });
  assert.equal((await inner.input("pre", TARGET, "2026-12-21T08:55:00+08:00")).news.length, 300);
});

test("every line and every member is read, in the auction round too", async (t) => {
  for (const round of ["pre", "auction"]) {
    const { input, asked } = readerOn(t, { facts: factsOf(12, 24) });
    const gathered = await input(round);
    assert.equal(gathered.lines.length, 12, round);
    assert.ok(gathered.lines.every((line) => line.members.length === 24), round);
    assert.equal(asked.length, 12 * 24, round);
    assert.equal(gathered.stocks.size, 12 * 24, round);
  }
});

test("members out of the account's scope are asked last, after the owner's voided codes", async (t) => {
  // Line i: members 0–2 on the main board, 3–4 on the ChiNext board (out of scope).
  const code = (i, j) => (j < 3 ? mainCode(i, j) : chinextCode(i, j));
  const small = readerOn(t, { facts: factsOf(2, 5, { code }), voided: ["sh603333"] });
  await small.input();
  assert.deepEqual(small.asked, [
    mainCode(0, 0), mainCode(1, 0), mainCode(0, 1), mainCode(1, 1), mainCode(0, 2), mainCode(1, 2),
    "sh603333",
    code(0, 3), code(1, 3), code(0, 4), code(1, 4),
  ]);
});

test("in the auction round the watched stocks and the last version's buys and holds are asked before any member", async (t) => {
  const previous = { stance: { act: "做", why: "x" }, buys: [{ id: "b1", symbol: "sh601111", name: "上一版买的" }], holds: [{ symbol: "sh601222", name: "上一版持的" }], skips: [] };
  const { input, asked } = readerOn(t, { facts: factsOf(2, 3), watched: ["sz000555"], previous });
  const gathered = await input("auction");
  assert.deepEqual(asked, ["sz000555", "sh601111", "sh601222", mainCode(0, 0), mainCode(1, 0), mainCode(0, 1), mainCode(1, 1), mainCode(0, 2), mainCode(1, 2)]);
  assert.deepEqual(gathered.auction.previous.buys.map((buy) => buy.symbol), ["sh601111"]);
});

test("the codes the last version's conditions and exits watch are asked with the account's own, even when no line has them", async (t) => {
  const previous = {
    stance: { act: "做", why: "x" },
    buys: [{ id: "b1", symbol: "sh601111", name: "上一版买的", require: [{ kind: "sealedNow", symbol: "sh601444" }], voidIf: [], exits: [{ kind: "auction", when: [{ kind: "oneWord", symbol: "sz000777", is: true }] }] }],
    holds: [{ symbol: "sh601222", name: "上一版持的", exits: "照旧" }],
    skips: [{ target: "sh601555", why: "不碰" }],
  };
  const { input, asked } = readerOn(t, { facts: factsOf(1, 2), previous });
  const gathered = await input("auction");
  assert.deepEqual(asked, ["sh601111", "sh601222", "sh601444", "sz000777", "sh601555", mainCode(0, 0), mainCode(0, 1)]);
  for (const symbol of ["sh601444", "sz000777", "sh601555"]) assert.ok(gathered.stocks.has(symbol), symbol);
});

test("a malformed code stored in the last version is not asked: the call goes through and the position is priced", async (t) => {
  const previous = {
    stance: { act: "做", why: "x" }, buys: [], holds: [],
    skips: [{ target: "凯撒旅业", why: "名字" }, { target: "L1-1", why: "成员号" }, { target: "", why: "空" }, { target: "sh601555", why: "代码" }],
  };
  const { input, asked } = readerOn(t, { facts: factsOf(1, 2), previous, positions: [{ symbol: "sh601999", name: "持着的" }] });
  const gathered = await input("auction");
  assert.deepEqual(asked, ["sh601999", "sh601555", mainCode(0, 0), mainCode(0, 1)]);
  assert.equal(gathered.stocks.get("sh601999").prevCloseCents, 1000);
  for (const bad of ["凯撒旅业", "L1-1", ""]) assert.equal(gathered.stocks.has(bad), false, bad);
});

test("a malformed code among the closed trades is not asked either", async (t) => {
  const { input, asked } = readerOn(t, { facts: factsOf(1, 2), positions: [{ symbol: "sh601999", name: "持着的" }], closed: [{ symbol: "凯撒旅业", name: "凯撒旅业" }] });
  const gathered = await input();
  assert.equal(gathered.closed.length, 1);
  assert.deepEqual(asked, ["sh601999", mainCode(0, 0), mainCode(0, 1)]);
  assert.equal(gathered.stocks.get("sh601999").prevCloseCents, 1000);
});

test("the closed trades' codes are named, and asked after the members in scope and before the owner's voided codes", async (t) => {
  const code = (i, j) => (j < 2 ? mainCode(i, j) : chinextCode(i, j));
  const { input, asked } = readerOn(t, { facts: factsOf(2, 3, { code }), voided: ["sh603333"], closed: [{ symbol: "sz000796", name: "凯撒旅业" }] });
  const gathered = await input();
  assert.deepEqual(asked, [mainCode(0, 0), mainCode(1, 0), mainCode(0, 1), mainCode(1, 1), "sz000796", "sh603333", code(0, 2), code(1, 2)]);
  assert.equal(gathered.stocks.get("sz000796").name, "凯撒旅业");
});

test("a position that is also a line's member is asked first, and once", async (t) => {
  const { input, asked } = readerOn(t, { facts: factsOf(2, 3), positions: [{ symbol: mainCode(1, 2), name: "股1-2" }] });
  await input();
  assert.deepEqual(asked, [mainCode(1, 2), mainCode(0, 0), mainCode(1, 0), mainCode(0, 1), mainCode(1, 1), mainCode(0, 2)]);
});

test("each member carries the owner's, the model's and the rules' identity", async (t) => {
  const themes = { list: async () => [{ id: "t-travel", name: "旅游", cores: [{ symbol: "sz000796", name: "凯撒旅业", role: "总龙（换手）" }], followers: [{ symbol: "sz002707", name: "众信旅游", role: "跟风" }] }] };
  const answers = {
    latest: (lineId) => (lineId === "lyou"
      ? { day: "2026-12-18", answer: { conclusion: "凯撒旅业是龙头", stage: "发酵", stocks: [{ symbol: "sz000796", identity: "龙头" }, { symbol: "sz002707", identity: "补涨" }] } }
      : null),
  };
  const { server } = await start(t, {
    store: createStore({ dir: tempDir(t, "plan-identity-") }), paper: fakeAccount(), board, themes, answers, now: () => FRIDAY_CLOSE, planModel: stubPlanModel(),
  });
  const evidence = await workbenchInternalsForTests(server).planEvidence("close", TARGET, "2026-12-18T21:29:30+08:00");
  const [line] = evidence.lines;
  assert.deepEqual(line.members.map((m) => [m.symbol, m.identities]), [
    ["sz000796", { owner: "总龙（换手）", model: "龙头", rule: "领涨" }],
    ["sz002707", { owner: "跟风", model: "补涨", rule: null }],
  ]);
  assert.deepEqual(line.answer, { day: "2026-12-18", conclusion: "凯撒旅业是龙头", stage: "发酵" });
});

test("the auction round reads the opens of the account's 09:25 look, the 09:25 auction look and the version it revises", async (t) => {
  const dir = tempDir(t, "plan-auction-ev-");
  const store = createStore({ dir });
  // The version in force: a 打板 of 凯撒旅业 (in force since Sunday).
  writeFileSync(join(dir, PLANS_FILE), `${JSON.stringify(versionRecord(cleanPlan(), { at: "2026-12-20T20:40:00+08:00" }))}\n`);
  appendLook(store, {
    v: 1, id: "auction-0925", at: "2026-12-21T01:25:05.000Z", date: TARGET, kind: "auction", trigger: "key", keyTime: "09:25",
    complete: true, auction: { limitUps: 12, oneWords: 3 },
  });
  let clock = new Date("2026-12-21T09:25:10+08:00");
  const strongest = { snapshot: async () => ({ state: "unavailable", groups: [] }) };
  const { server } = await start(t, { store, strongest, board, now: () => clock, planModel: stubPlanModel() });
  const internals = workbenchInternalsForTests(server);
  // One good look at 09:25:10: 凯撒旅业 opens 一字 at its limit up, 2,000,000 shares matched, 500,000 sealed.
  const opened = paperBook({
    symbol: "sz000796", name: "凯撒旅业", at: "09:25:10", prev: 338, last: 372, open: 372, volume: 2_000_000,
    bids: [[372, 500_000]], asks: [],
  });
  internals.paperAccount().onLook(paperLook("09:25:10", [opened]));
  clock = new Date("2026-12-21T09:25:35+08:00");
  const evidence = await internals.planEvidence("auction", TARGET, "2026-12-21T09:25:35+08:00");
  assert.deepEqual(evidence.auction.look, { limitUps: 12, oneWords: 3 });
  assert.deepEqual(evidence.auction.stocks, [{
    id: "Q1", symbol: "sz000796", name: "凯撒旅业", openCents: 372, openChangePct: 10.06,
    auctionAmountWan: 744, oneWord: true, sealWan: 186,
  }]);
  assert.equal(evidence.auction.previous.buys[0].buyId, "b1");
  assert.equal(evidence.auction.previous.buys[0].symbol, "sz000796");
  // The other rounds' last close of today: the account's book.
  assert.equal(evidence.stocks.sz000796.prevCloseCents, 338);
  assert.ok(!evidence.missing.some((what) => /开盘|竞价看盘/.test(what)), evidence.missing.join("、"));
  // Its open as a member's today, from the same book; 众信旅游, not watched, is asked of no book here (a test's server has none).
  const [kaisa, zhongxin] = evidence.lines[0].members;
  assert.deepEqual(kaisa.today, { at: "09:25:10", open: 10.06, amountWan: 744, oneWord: true, sealWan: 186 });
  assert.equal("today" in zhongxin, false);
  assert.ok(evidence.missing.includes("今天的数（1 只没读到）"), evidence.missing.join("、"));
});

test("the midday round's members carry today from the books planBooks gives, asked once for the previous closes too", async (t) => {
  const asked = [];
  const answer = {
    sz000796: paperBook({ symbol: "sz000796", name: "凯撒旅业", at: "11:30:00", prev: 338, last: 372, open: 350, bids: [[372, 100_000]], asks: [] }),
    sz002707: paperBook({ symbol: "sz002707", name: "众信旅游", at: "11:30:00", prev: 700, last: 707, open: 700, bids: [[707, 100]], asks: [[708, 100]] }),
  };
  const planBooks = async (symbols) => {
    asked.push(symbols);
    return symbols.map((symbol) => answer[symbol]);
  };
  const MONDAY_NOON = new Date("2026-12-21T11:35:00+08:00");
  const { server } = await start(t, {
    store: createStore({ dir: tempDir(t, "plan-midday-") }), paper: fakeAccount(), board, now: () => MONDAY_NOON, planModel: stubPlanModel(), planBooks,
  });
  const evidence = await workbenchInternalsForTests(server).planEvidence("midday", TARGET, "2026-12-21T11:35:00+08:00");
  assert.deepEqual(asked, [["sz000796", "sz002707"]]);
  const [kaisa, zhongxin] = evidence.lines[0].members;
  // 12-18 sealed at 3 boards: sealed again today, the fourth.
  assert.deepEqual(kaisa.today, { at: "11:30:00", change: 10.06, open: 3.55, high: 10.06, low: 3.55, amountWan: 3720, sealed: true, sealWan: 37, streak: 4 });
  assert.deepEqual(zhongxin.today, { at: "11:30:00", change: 1, open: 0, high: 1, low: 0, amountWan: 7070 });
  assert.deepEqual([evidence.stocks.sz000796.prevCloseCents, evidence.stocks.sz002707.prevCloseCents], [338, 700]);
  assert.equal(evidence.missing.some((what) => /今天的数|昨收/.test(what)), false, evidence.missing.join("、"));
});

test("a server handed its market asks no book unless planBooks is given: the midday round's previous closes come from its quotes, and no member has today", async (t) => {
  const MONDAY_NOON = new Date("2026-12-21T11:35:00+08:00");
  const asked = [];
  // Monday's session: the previous close is Friday's close.
  const noon = {
    quotes: async (symbols) => {
      asked.push(symbols);
      return { quotes: symbols.map((symbol) => ({ symbol, name: symbol, last: 3.72, previousClose: 3.38, quotedAt: "2026-12-21T11:30:00+08:00", quality: "close" })) };
    },
  };
  const { server } = await start(t, { store: createStore({ dir: tempDir(t, "plan-nobooks-") }), paper: fakeAccount(), board, market: noon, now: () => MONDAY_NOON, planModel: stubPlanModel() });
  const evidence = await workbenchInternalsForTests(server).planEvidence("midday", TARGET, "2026-12-21T11:35:00+08:00");
  assert.deepEqual(asked, [["sz000796", "sz002707"]]);
  assert.deepEqual([evidence.stocks.sz000796.prevCloseCents, evidence.stocks.sz002707.prevCloseCents], [338, 338]);
  assert.ok(evidence.lines[0].members.every((m) => !("today" in m)));
  assert.ok(evidence.missing.includes("今天的数（2 只没读到）"), evidence.missing.join("、"));
  assert.equal(evidence.missing.some((what) => what.startsWith("昨收")), false, evidence.missing.join("、"));
});

test("a line name read fails once and is read again later", async (t) => {
  const { store, runs } = planned(t);
  rmSync(join(runs, "run-1", "evidence.json"));
  const { get } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  assert.equal((await get("/api/plan")).body.rows[0].detail.line, "L1", "not readable yet: the id is shown");
  writeFileSync(join(runs, "run-1", "evidence.json"), JSON.stringify({ lines: [{ id: "L1", name: "旅游" }] }));
  assert.equal((await get("/api/plan")).body.rows[0].detail.line, "旅游");
});

test("09:20–09:30 is kept for the auction round only on a trading day with the plan rounds on", (t) => {
  const laneAt = (now, planRounds) => {
    const server = createWorkbenchServer({
      market: {}, coreSectors: {}, analysis: {}, getPhase: PHASE, now: () => now, ...NO_NETWORK,
      store: createStore({ dir: tempDir(t, "plan-lane-day-") }), paper: fakeAccount(), planRounds,
      planModel: stubPlanModel(), planTimers: fakeTimers(),
    });
    return workbenchInternalsForTests(server).modelLane();
  };
  const monday = new Date("2026-12-21T09:21:00+08:00");
  assert.equal(laneAt(monday, false).refusal("answer"), null, "rounds off: an owner-asked answer is not refused");
  assert.equal(laneAt(monday, true).refusal("answer"), "auction-only");
  assert.equal(laneAt(new Date("2026-12-20T09:21:00+08:00"), true).refusal("answer"), null, "a Sunday keeps nothing back");
});

test("GET /api/plan says when the plans' ledger cannot be read", async (t) => {
  const { dir, store, runs } = planned(t);
  writeFileSync(join(dir, PLANS_FILE), `${readFileSync(join(dir, PLANS_FILE), "utf8")}{damaged\n`);
  const { get } = await start(t, { store, paper: fakeAccount(), plansRunDir: runs, planModel: stubPlanModel() });
  const res = await get("/api/plan");
  assert.equal(res.status, 200);
  assert.match(res.body.ledgerError, /预案账本有 1 行读不出来/);
  assert.equal(res.body.none, res.body.ledgerError);
  assert.deepEqual(res.body.rows, []);
});

test("the account's pool facts carry when the pool shown was received", async (t) => {
  const receivedAt = "2026-12-21T01:29:00.000Z";
  const strongest = {
    snapshot: async (options) => {
      assert.deepEqual(options, { maxAgeMs: 180_000 }, "no extra upstream request is forced");
      return { state: "ok", truncated: false, receivedAt, groups: [{ members: [{ symbol: "sz000796", brokenCount: 2 }] }] };
    },
  };
  const server = createWorkbenchServer({
    market: {}, coreSectors: {}, analysis: {}, getPhase: PHASE, now: () => SUNDAY, ...NO_NETWORK, strongest,
    store: createStore({ dir: tempDir(t, "plan-pool-") }), paper: fakeAccount(),
  });
  const facts = await workbenchInternalsForTests(server).paperPoolFacts(["sz000796", "sh600376"]);
  assert.deepEqual(facts.get("sz000796"), { brokenCount: 2, inUpPool: true, receivedAt });
  assert.deepEqual(facts.get("sh600376"), { brokenCount: null, inUpPool: false, receivedAt });
});

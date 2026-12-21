import test from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";
import { appendLook } from "../look-log.mjs";

// Sunday 2026-12-20 10:00 Beijing: no session, so nothing is fetched or matched.
const SUNDAY = new Date("2026-12-20T02:00:00Z");
// Monday 2026-12-21 09:12 Beijing: past the tape list's 09:10, before the first look at 09:15.
const MONDAY_0912 = new Date("2026-12-21T01:12:00Z");
const PHASE = () => ({ phase: "closed", label: "休市", date: "2026-12-20", session: { label: "休市", nextTradingDate: "2026-12-21" } });
const SETTINGS = { maxNames: 3, nameShare: [1, 3], dailyLossPct: 3, drawdownPct: 15 };

const WRITES = [
  ["/api/paper/stop", { opId: "w-1", why: "看不懂" }],
  ["/api/paper/resume", { opId: "w-2" }],
  ["/api/paper/orders/2026-12-21:sell.sz000796.stop:1/cancel", { opId: "w-3" }],
  ["/api/paper/positions/sz000796/sell", { opId: "w-4" }],
  ["/api/paper/gates/drawdown/resume", { opId: "w-5" }],
  ["/api/paper/reset", { opId: "w-6", confirm: "重开" }],
  ["/api/paper/settings", { opId: "w-7", values: SETTINGS, why: "照旧" }],
];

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

// Waits for `done` (polled every 10 ms), failing after 5 s: no fixed sleep to race the timers.
async function until(done, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await delay(10);
  }
}

function fakeAccount(calls = []) {
  const op = (name) => (...args) => {
    calls.push([name, ...args]);
    return { record: { id: name }, duplicate: false };
  };
  return {
    calls,
    start: () => calls.push(["start"]),
    view: () => ({ readable: true, cashCents: 10_000_000 }),
    status: () => ({ readable: true, waitingClose: false }),
    symbols: () => [],
    onLook: () => {},
    rebuildDay: () => {},
    noteGap: () => {},
    stop: op("stop"),
    resume: op("resume"),
    cancelOrder: op("cancelOrder"),
    sellNow: op("sellNow"),
    resumeDrawdown: op("resumeDrawdown"),
    reset: op("reset"),
    saveSettings: op("saveSettings"),
  };
}

function fakeWatcher(log = []) {
  return {
    log,
    start: () => log.push("start"),
    stop: () => log.push("stop"),
    status: () => ({ state: "idle", text: "现在不是盯盘的时候" }),
    addToTape: (symbols) => (log.push(["add", symbols]), symbols),
  };
}

async function start(t, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, getPhase: PHASE, now: () => SUNDAY, ...options });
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

test("GET /api/paper answers the view with the watch status", async (t) => {
  const { get } = await start(t, { paper: fakeAccount(), quoteWatcher: fakeWatcher() });
  const res = await get("/api/paper");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { readable: true, cashCents: 10_000_000, watch: { state: "idle", text: "现在不是盯盘的时候" } });
});

test("GET /api/paper with the real account: it opens itself, and the watch says it is idle", async (t) => {
  const dir = tempDir(t, "paper-route-");
  const { get } = await start(t, { store: createStore({ dir }), quoteWatcher: fakeWatcher() });
  const res = await get("/api/paper");
  assert.equal(res.status, 200);
  assert.equal(res.body.watch.state, "idle");
  assert.ok(existsSync(join(dir, "paper-account.jsonl")), "the first use opens the account");
  const open = JSON.parse(readFileSync(join(dir, "paper-account.jsonl"), "utf8").trim());
  assert.deepEqual([open.kind, open.capitalCents, open.by], ["open", 10_000_000, "system"]);
});

test("every paper write needs the token and the same origin", async (t) => {
  const account = fakeAccount();
  const { post } = await start(t, { paper: account, quoteWatcher: fakeWatcher() });
  for (const [path, payload] of WRITES) {
    assert.equal((await post(path, payload, { "X-Workbench-Token": "" })).status, 403, `${path} without the token`);
    assert.equal((await post(path, payload, { "X-Workbench-Token": "wrong" })).status, 403, `${path} with a wrong token`);
    assert.equal((await post(path, payload, { Origin: "http://evil.example" })).status, 403, `${path} from another origin`);
    assert.equal((await post(path, payload, { "Sec-Fetch-Site": "cross-site" })).status, 403, `${path} cross-site`);
  }
  assert.deepEqual(account.calls.filter(([name]) => name !== "start"), [], "a refused write never reaches the account");
  for (const [path, payload] of WRITES) assert.equal((await post(path, payload)).status, 201, path);
  assert.deepEqual(account.calls.filter(([name]) => name !== "start"), [
    ["stop", { opId: "w-1", why: "看不懂" }],
    ["resume", { opId: "w-2" }],
    ["cancelOrder", "2026-12-21:sell.sz000796.stop:1", { opId: "w-3" }],
    ["sellNow", "sz000796", { opId: "w-4" }],
    ["resumeDrawdown", { opId: "w-5" }],
    ["reset", { opId: "w-6", confirm: "重开" }],
    ["saveSettings", { opId: "w-7", values: SETTINGS, why: "照旧" }],
  ]);
});

test("there is no buy route: the owner only stops, cancels and sells", async (t) => {
  const account = fakeAccount();
  const { post } = await start(t, { paper: account, quoteWatcher: fakeWatcher() });
  for (const path of ["/api/paper/buy", "/api/paper/orders", "/api/paper/positions/sz000796/buy"])
    assert.equal((await post(path, { opId: "b-1", symbol: "sz000796" })).status, 405, path);
  assert.deepEqual(account.calls, []);
});

test("a body with other keys is a 400, a refusal a 422 with its reason, an opId conflict a 409", async (t) => {
  const dir = tempDir(t, "paper-route-");
  const { post } = await start(t, { store: createStore({ dir }), quoteWatcher: fakeWatcher() });
  for (const [path, payload] of WRITES) {
    const res = await post(path, { ...payload, extra: 1 });
    assert.equal(res.status, 400, path);
    assert.equal((await res.json()).error.code, "INVALID_REQUEST");
    assert.equal((await post(path, [payload])).status, 400, `${path} with an array`);
  }
  assert.equal((await post("/api/paper/orders/not-an-id/cancel", { opId: "x-1" })).status, 400);
  assert.equal((await post("/api/paper/orders/2026-12-21:SELL:1/cancel", { opId: "x-1" })).status, 400);
  assert.equal((await post("/api/paper/positions/sz300750/sell", { opId: "x-1" })).status, 400, "only the main board");
  assert.equal((await post("/api/paper/positions/SZ000796/sell", { opId: "x-1" })).status, 400);

  const refused = await post("/api/paper/resume", { opId: "r-1" });
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: { code: "PAPER_REFUSED", message: "没在停手" } });
  const noOrder = await post("/api/paper/orders/2026-12-21:sell.sz000796.stop:1/cancel", { opId: "r-2" });
  assert.equal(noOrder.status, 422);
  assert.match((await noOrder.json()).error.message, /没有这张单/);
  const noHolding = await post("/api/paper/positions/sz000796/sell", { opId: "r-3" });
  assert.equal(noHolding.status, 422);
  assert.equal((await noHolding.json()).error.message, "没有这只的持仓");
  assert.equal((await post("/api/paper/gates/drawdown/resume", { opId: "r-4" })).status, 422);
  assert.equal((await post("/api/paper/settings", { opId: "r-5", values: SETTINGS })).status, 422, "settings need a why");
  const noOpId = await post("/api/paper/stop", { why: "歇一天" });
  assert.equal(noOpId.status, 422, "every operation carries an opId");
  assert.match((await noOpId.json()).error.message, /opId/);

  assert.equal((await post("/api/paper/stop", { opId: "c-1", why: "歇一天" })).status, 201);
  const again = await post("/api/paper/stop", { opId: "c-1", why: "歇一天" });
  assert.equal(again.status, 201, "the same operation again is answered, nothing written");
  assert.equal((await again.json()).duplicate, true);
  const conflict = await post("/api/paper/resume", { opId: "c-1" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "OPERATION_CONFLICT");
});

test("reset needs confirm 重开", async (t) => {
  const dir = tempDir(t, "paper-route-");
  const { post, get } = await start(t, { store: createStore({ dir }), quoteWatcher: fakeWatcher() });
  await get("/api/paper");
  const unconfirmed = await post("/api/paper/reset", { opId: "z-1" });
  assert.equal(unconfirmed.status, 422);
  assert.match((await unconfirmed.json()).error.message, /confirm: "重开"/);
  assert.equal((await post("/api/paper/reset", { opId: "z-2", confirm: "yes" })).status, 422);
  const done = await post("/api/paper/reset", { opId: "z-3", confirm: "重开" });
  assert.equal(done.status, 201);
  const { renamedTo, record } = await done.json();
  assert.equal(renamedTo, "paper-account-20261220-100000.jsonl");
  assert.deepEqual([record.kind, record.by], ["open", "owner"]);
  assert.ok(existsSync(join(dir, renamedTo)), "the old ledger is kept under its new name");
});

test("the watcher starts and stops with the server only with paperWatch", async (t) => {
  const on = fakeWatcher();
  const account = fakeAccount();
  const a = await start(t, { paper: account, quoteWatcher: on, paperWatch: true });
  assert.deepEqual(on.log, ["start"]);
  assert.ok(account.calls.some(([name]) => name === "start"), "the account is started before the watch");
  await a.close();
  assert.deepEqual(on.log, ["start", "stop"]);

  const off = fakeWatcher();
  const quiet = fakeAccount();
  const b = await start(t, { paper: quiet, quoteWatcher: off });
  await b.close();
  assert.deepEqual(off.log, []);
  assert.deepEqual(quiet.calls, [], "nothing is built or started without paperWatch");
});

test("LUNHUI_PAPER_TAPE=on turns the tape list on, unset it is off", async (t) => {
  for (const [value, expected] of [["on", true], [undefined, false], ["yes", false]]) {
    withEnv(t, "LUNHUI_PAPER_TAPE", value);
    const { get, close } = await start(t, { paper: fakeAccount() });
    const { body } = await get("/api/paper");
    assert.equal(body.watch.recordOnly, expected, `LUNHUI_PAPER_TAPE=${value}`);
    await close();
  }
});

test("tapeAdditions adds codes to the tape list every tapeAdditionsEveryMs", async (t) => {
  const watcher = fakeWatcher();
  let calls = 0;
  const tapeAdditions = async () => [`sz00200${(calls += 1)}`];
  const { close } = await start(t, { paper: fakeAccount(), quoteWatcher: watcher, paperWatch: true, tapeAdditions, tapeAdditionsEveryMs: 20 });
  const addedNow = () => watcher.log.filter((entry) => Array.isArray(entry)).map(([, symbols]) => symbols[0]);
  await until(() => addedNow().length >= 3);
  await close();
  assert.deepEqual(addedNow().slice(0, 3), ["sz002001", "sz002002", "sz002003"]);
  const settled = watcher.log.length;
  await delay(200);
  assert.equal(watcher.log.length, settled, "the timer stops with the server");
});

test("the real watch: the tape list is yesterday's limit-ups by streak, then the cores, then the additions; the tape is in the cache directory", async (t) => {
  const dir = tempDir(t, "paper-route-");
  const cacheDir = tempDir(t, "paper-route-cache-");
  withEnv(t, "LUNHUI_PAPER_TAPE", "on");
  withEnv(t, "LUNHUI_WORKBENCH_CACHE", cacheDir);
  const store = createStore({ dir });
  // Friday's 15:00 look, the trading day before Monday.
  appendLook(store, {
    v: 1, id: "look-1", at: "2026-12-18T07:00:30Z", date: "2026-12-18", kind: "board", trigger: "key", keyTime: "15:00",
    complete: true, members: [
      { symbol: "sh600200", name: "乙", streak: 1 },
      { symbol: "sz000796", name: "凯撒旅业", streak: 3 },
    ],
  });
  const themes = { list: () => [{ id: "t1", name: "题材", cores: [{ symbol: "sh600100" }, { symbol: "sz000796" }], followers: [{ symbol: "sh600300" }] }] };
  const { get, close } = await start(t, {
    store, themes, now: () => MONDAY_0912, paperWatch: true,
    paper: fakeAccount(),
    tapeAdditions: () => ["sz002001"], tapeAdditionsEveryMs: 20,
  });
  let body;
  await until(async () => (body = (await get("/api/paper")).body).watch.tapeSymbols.includes("sz002001"));
  await close();
  assert.equal(body.watch.recordOnly, true);
  assert.deepEqual(body.watch.tapeSymbols, ["sz000796", "sh600200", "sh600100", "sz002001"]);
  assert.equal(existsSync(join(dir, "tape")), false, "never under the data directory");
});

test("the static allowlist is unchanged", async (t) => {
  const { base } = await start(t, { paper: fakeAccount(), quoteWatcher: fakeWatcher() });
  for (const name of ["paper-account.mjs", "paper-owner.mjs", "paper-view.mjs", "quote-watcher.mjs", "quote-tape.mjs", "server.mjs"])
    assert.equal((await fetch(`${base}/${name}`)).status, 404, name);
  for (const name of ["app.js", "holdings-page.js", "workbench.css"])
    assert.equal((await fetch(`${base}/${name}`)).status, 200, name);
});

test("trades.jsonl is the same bytes after every paper route", async (t) => {
  const dir = tempDir(t, "paper-route-");
  const trades = '{"id":"t-1","symbol":"sz000796","side":"buy","qty":100}\n';
  writeFileSync(join(dir, "trades.jsonl"), trades);
  const touched = [];
  const guard = new Proxy(nodeFs, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args) => {
        if (args.some((arg) => typeof arg === "string" && arg.includes("trades.jsonl"))) {
          touched.push(String(prop));
          throw new Error(`trades.jsonl touched by fs.${String(prop)}`);
        }
        return value.apply(target, args);
      };
    },
  });
  const { post, get } = await start(t, { store: createStore({ dir, fs: guard }), quoteWatcher: fakeWatcher() });
  assert.equal((await get("/api/paper")).status, 200);
  for (const [path, payload] of WRITES) {
    const res = await post(path, payload);
    assert.ok([201, 422].includes(res.status), `${path}: ${res.status}`);
  }
  assert.equal((await get("/api/paper")).status, 200);
  assert.deepEqual(touched, []);
  assert.equal(readFileSync(join(dir, "trades.jsonl"), "utf8"), trades);
});

test("a watch whose start rejects is logged and the server stays up", async (t) => {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  t.after(() => { console.error = original; });
  const watcher = { ...fakeWatcher(), start: () => Promise.reject(new Error("arm failed")) };
  const { base } = await start(t, { paper: fakeAccount(), quoteWatcher: watcher, paperWatch: true });
  await until(() => logged.length > 0);
  assert.match(logged[0], /arm failed/);
  assert.equal((await fetch(`${base}/api/session`)).status, 200);
});

test("the tape list takes only the previous trading day's 15:00 look, not an earlier one", async (t) => {
  const dir = tempDir(t, "paper-route-");
  withEnv(t, "LUNHUI_PAPER_TAPE", "on");
  withEnv(t, "LUNHUI_WORKBENCH_CACHE", tempDir(t, "paper-route-cache-"));
  const store = createStore({ dir });
  appendLook(store, {
    v: 1, id: "look-1430", at: "2026-12-18T06:30:30Z", date: "2026-12-18", kind: "board", trigger: "key", keyTime: "14:30",
    complete: true, members: [{ symbol: "sz000796", name: "凯撒旅业", streak: 3 }],
  });
  const themes = { list: () => [{ id: "t1", name: "题材", cores: [{ symbol: "sh600100" }], followers: [] }] };
  const { get, close } = await start(t, { store, themes, now: () => MONDAY_0912, paperWatch: true, paper: fakeAccount() });
  let body;
  await until(async () => (body = (await get("/api/paper")).body).watch.tapeSymbols.length > 0);
  await close();
  assert.deepEqual(body.watch.tapeSymbols, ["sh600100"]);
});

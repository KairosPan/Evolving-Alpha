import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WATCH } from "../market-defaults.js";
import { createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";
import { createWatchlistService } from "../watchlist-service.mjs";

// A data directory path inside a fresh temp dir; the directory itself does not exist yet.
async function dataDir(t) {
  const tmp = await mkdtemp(join(tmpdir(), "watchlist-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return join(tmp, "workbench");
}

async function serviceIn(t) {
  const dir = await dataDir(t);
  return { dir, file: join(dir, "watchlist.json"), service: createWatchlistService({ store: createStore({ dir }) }) };
}

const sixteen = Array.from({ length: 16 }, (_, i) => `sh60${String(i).padStart(4, "0")}`);

test("with nothing saved, list() gives the defaults and writes nothing", async (t) => {
  const { dir, service } = await serviceIn(t);
  assert.deepEqual(service.list(), { symbols: [...DEFAULT_WATCH], isDefault: true });
  assert.equal(existsSync(dir), false);
  const custom = createWatchlistService({ store: createStore({ dir }), defaults: ["sz000001"] });
  assert.deepEqual(custom.list(), { symbols: ["sz000001"], isDefault: true });
});

test("replace() drops repeats, saves { v: 1, symbols }, and list() reads it back", async (t) => {
  const { file, service } = await serviceIn(t);
  assert.deepEqual(service.replace(["sz002242", "sz002242", "sh600261"]), { symbols: ["sz002242", "sh600261"], isDefault: false });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, symbols: ["sz002242", "sh600261"] });
  assert.deepEqual(service.list(), { symbols: ["sz002242", "sh600261"], isDefault: false });

  assert.deepEqual(service.replace([]), { symbols: [], isDefault: false });
  assert.deepEqual(service.list(), { symbols: [], isDefault: false });
  assert.deepEqual(service.replace(sixteen).symbols, sixteen);
});

test("replace() refuses a list that breaks the rules and leaves the saved one alone", async (t) => {
  const { file, service } = await serviceIn(t);
  service.replace(["sh600261"]);
  const saved = readFileSync(file, "utf8");
  for (const bad of [
    [...sixteen, "sz002242"], // 17 codes
    [...sixteen, sixteen[0]], // 17 entries, one a repeat: counted before repeats are dropped
    ["sh688001"],
    ["sz300750"],
    ["sh000001"],
    ["SZ002242"],
    ["sz002242 "],
    ["002242"],
    [42],
    [null],
    "sz002242",
    null,
    undefined,
    { 0: "sz002242", length: 1 },
  ])
    assert.throws(() => service.replace(bad), RangeError, JSON.stringify(bad));
  // A hole in an array is not a code either.
  assert.throws(() => service.replace([, "sz002242"]), RangeError);
  assert.equal(readFileSync(file, "utf8"), saved);
});

test("a saved file that is damaged or not a valid list is reported, never swapped for the defaults", async (t) => {
  const { dir, file, service } = await serviceIn(t);
  mkdirSync(dir);
  writeFileSync(file, "{");
  assert.throws(() => service.list(), SyntaxError);
  assert.equal(readFileSync(file, "utf8"), "{");
  for (const content of [
    null,
    [],
    { symbols: ["sz002242"] },
    { v: 2, symbols: ["sz002242"] },
    { v: 1 },
    { v: 1, symbols: "sz002242" },
    { v: 1, symbols: ["sh688001"] },
    { v: 1, symbols: ["sz002242", "sz002242"] },
    { v: 1, symbols: [...sixteen, "sz002242"] },
    { v: 1, symbols: [], note: "extra" },
  ]) {
    const text = JSON.stringify(content);
    writeFileSync(file, text);
    // Not a RangeError: the request was fine, the saved file is not.
    assert.throws(() => service.list(), (error) => error instanceof Error && !(error instanceof RangeError), text);
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("final fix S12: an explicit save replaces a damaged watchlist.json; reading never does", async (t) => {
  const { dir, file, service } = await serviceIn(t);
  mkdirSync(dir);
  for (const damaged of ["{", JSON.stringify({ v: 2, symbols: ["sz002242"] })]) {
    writeFileSync(file, damaged);
    assert.throws(() => service.list());
    assert.equal(readFileSync(file, "utf8"), damaged, "reading leaves it as it was");
    assert.deepEqual(service.replace(["sz002242", "sh600261"]), { symbols: ["sz002242", "sh600261"], isDefault: false });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, symbols: ["sz002242", "sh600261"] });
    assert.deepEqual(service.list(), { symbols: ["sz002242", "sh600261"], isDefault: false });
  }
  // A list the rules refuse leaves the damaged file alone.
  writeFileSync(file, "{");
  assert.throws(() => service.replace(["sh688001"]), RangeError);
  assert.equal(readFileSync(file, "utf8"), "{");
  // Through the route: PUT saves over it too.
  const { send } = await start(t, { watchlist: service });
  const saved = await send("PUT", "/api/watchlist", { symbols: ["sz000001"] });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, symbols: ["sz000001"] });
});

async function start(t, options) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, ...options });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  // Sends JSON with the right token unless `headers` overrides it (null drops a header).
  const send = (method, path, body, headers = {}) => {
    const all = { "Content-Type": "application/json", "X-Workbench-Token": requestToken, ...headers };
    for (const key of Object.keys(all)) if (all[key] === null) delete all[key];
    return fetch(base + path, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  return { base, port, send };
}

test("PUT /api/watchlist needs the token; GET reads back what was written", async (t) => {
  const { file, service } = await serviceIn(t);
  const { base, send } = await start(t, { watchlist: service });
  const first = await fetch(`${base}/api/watchlist`);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { symbols: [...DEFAULT_WATCH], isDefault: true });

  const refused = await send("PUT", "/api/watchlist", { symbols: ["sz002685"] }, { "X-Workbench-Token": null });
  assert.equal(refused.status, 403);
  assert.equal(existsSync(file), false);

  const saved = await send("PUT", "/api/watchlist", { symbols: ["sz002685", "sh600261", "sz002685"] });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { symbols: ["sz002685", "sh600261"], isDefault: false });
  const back = await fetch(`${base}/api/watchlist`);
  assert.equal(back.status, 200);
  assert.deepEqual(await back.json(), { symbols: ["sz002685", "sh600261"], isDefault: false });

  for (const [method, path, allow] of [["POST", "/api/watchlist", "GET, PUT"], ["DELETE", "/api/watchlist", "GET, PUT"]]) {
    const res = await send(method, path);
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), allow, method);
  }
  assert.equal((await fetch(`${base}/api/watchlist?x=1`)).status, 400);
});

test("PUT takes exactly { symbols }; a refused list is 400 with the service's reason", async (t) => {
  const calls = [];
  const spy = {
    list: () => ({ symbols: [], isDefault: false }),
    replace: (symbols) => {
      calls.push(symbols);
      throw new RangeError("原因写在这里");
    },
  };
  const { send } = await start(t, { watchlist: spy });
  for (const body of [{ symbols: [], opId: randomUUID() }, { list: [] }, [["sz002242"]], "sz002242", null, 7]) {
    const res = await send("PUT", "/api/watchlist", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error.code, "INVALID_REQUEST");
  }
  assert.equal(calls.length, 0);

  const refused = await send("PUT", "/api/watchlist", { symbols: ["sh688001"] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: { code: "INVALID_REQUEST", message: "原因写在这里" } });
  assert.deepEqual(calls, [["sh688001"]]);
});

test("PUT with the real service: a bad list or a missing list is 400 with its reason; other failures are 503", async (t) => {
  const { file, service } = await serviceIn(t);
  const { send } = await start(t, { watchlist: service });
  const reasonFor = (symbols) => {
    try {
      service.replace(symbols);
    } catch (error) {
      return error.message;
    }
    assert.fail(`replace(${JSON.stringify(symbols)}) should have refused`);
  };
  for (const body of [{ symbols: ["sh688001"] }, {}, { symbols: "sz002242" }, { symbols: [...sixteen, "sz002242"] }]) {
    const res = await send("PUT", "/api/watchlist", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: { code: "INVALID_REQUEST", message: reasonFor(body.symbols) } }, JSON.stringify(body));
  }
  assert.equal((await send("PUT", "/api/watchlist", { symbols: [] }, { "Content-Type": "text/plain" })).status, 415);
  assert.equal(existsSync(file), false);

  const broken = { list: () => ({ symbols: [], isDefault: true }), replace: () => { throw new Error("disk full"); } };
  const other = await start(t, { watchlist: broken });
  const res = await other.send("PUT", "/api/watchlist", { symbols: [] });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
});

test("a damaged watchlist.json makes GET answer 503 and stays as it was", async (t) => {
  const { dir, file, service } = await serviceIn(t);
  mkdirSync(dir);
  writeFileSync(file, '{"v":1,"symbols":["sz00');
  const { base } = await start(t, { watchlist: service });
  const res = await fetch(`${base}/api/watchlist`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用" } });
  assert.equal(readFileSync(file, "utf8"), '{"v":1,"symbols":["sz00');
});

test("the default watchlist uses the data directory resolved at first use, and reading writes nothing", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "watchlist-route-"));
  const early = join(tmp, "at-construction");
  const dir = join(tmp, "workbench");
  const before = process.env.LUNHUI_WORKBENCH_DATA;
  t.after(async () => {
    if (before === undefined) delete process.env.LUNHUI_WORKBENCH_DATA;
    else process.env.LUNHUI_WORKBENCH_DATA = before;
    await rm(tmp, { recursive: true, force: true });
  });
  // Switched after construction: a store built eagerly would keep `early`
  // (still a temp dir, never the real one) and the checks below fail.
  process.env.LUNHUI_WORKBENCH_DATA = early;
  const { base, send } = await start(t, {});
  process.env.LUNHUI_WORKBENCH_DATA = dir;

  const empty = await fetch(`${base}/api/watchlist`);
  assert.deepEqual(await empty.json(), { symbols: [...DEFAULT_WATCH], isDefault: true });
  assert.equal(existsSync(dir), false, "a GET must not create the data directory");

  assert.equal((await send("PUT", "/api/watchlist", { symbols: ["sz002242"] })).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "watchlist.json"), "utf8")), { v: 1, symbols: ["sz002242"] });
  assert.deepEqual(await (await fetch(`${base}/api/watchlist`)).json(), { symbols: ["sz002242"], isDefault: false });
  assert.equal(existsSync(early), false);
});

test("every write route is guarded by the dispatcher: refused requests never reach a service", async (t) => {
  const calls = [];
  const record = (name, result) => (...args) => (calls.push([name, ...args]), result);
  const holdings = {
    view: async () => ({ empty: true }),
    recordOpening: record("opening", { record: { id: "o1" }, duplicate: false, warnings: [] }),
    recordTrade: record("trade", { record: { id: "t1" }, duplicate: false, warnings: [] }),
    voidRecord: record("void", { record: { id: "v1" }, duplicate: false, warnings: [] }),
  };
  const watchlist = { list: () => ({ symbols: [], isDefault: true }), replace: record("watchlist", { symbols: ["sz002242"], isDefault: false }) };
  const themes = { list: () => [{ id: "nuclear" }], upsert: record("theme", { id: "nuclear" }), remove: record("remove-theme") };
  const { port, send } = await start(t, { holdings, watchlist, themes });
  const routes = [
    ["POST", "/api/holdings/opening", { opId: randomUUID(), cash: 50000, positions: [] }, 201],
    ["POST", "/api/holdings/trades", { opId: randomUUID(), side: "buy", symbol: "sz002242", qty: 100, price: 37.2 }, 201],
    ["POST", `/api/holdings/records/${randomUUID()}/void`, { opId: randomUUID() }, 201],
    ["PUT", "/api/watchlist", { symbols: ["sz002242"] }, 200],
    ["PUT", "/api/themes/nuclear", { name: "核电", index: null, cores: [{ symbol: "sh601985" }], followers: [] }, 200],
    ["DELETE", "/api/themes/nuclear", undefined, 204],
  ];
  const refusals = [
    ["no token", { "X-Workbench-Token": null }],
    ["a wrong token", { "X-Workbench-Token": "wrong" }],
    ["another origin", { Origin: "http://evil.example" }],
    ["a cross-site request", { "Sec-Fetch-Site": "cross-site" }],
  ];
  for (const [method, path, body, okStatus] of routes) {
    for (const [why, headers] of refusals) {
      const res = await send(method, path, body, headers);
      assert.equal(res.status, 403, `${method} ${path} with ${why}`);
      assert.deepEqual(await res.json(), { error: { code: "REQUEST_REJECTED", message: "请求校验失败，请刷新本机工作台后重试。" } });
    }
    assert.deepEqual(calls, [], `${method} ${path} reached its service`);
    const browser = await send(method, path, body, { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" });
    assert.equal(browser.status, okStatus, `${method} ${path} from the page itself`);
    assert.equal(calls.length, 1, `${method} ${path}`);
    calls.length = 0;
  }
});

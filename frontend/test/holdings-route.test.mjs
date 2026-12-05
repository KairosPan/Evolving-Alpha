import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkbenchServer } from "../server.mjs";
import { LedgerError } from "../trades-ledger.mjs";

async function start(t, holdings) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, holdings, getPhase: () => ({ phase: "mid", label: "盘中", date: "2026-12-04", session: { label: "上午连续竞价", nextTradingDate: "2026-12-07" } }) });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${base}/api/session`)).json();
  const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken, ...headers }, body: JSON.stringify(body) });
  return { base, session, post };
}
const ok = { recordTrade: (input) => ({ record: { id: "r1", ...input }, duplicate: false, warnings: [] }), view: async () => ({ empty: true, positions: [] }) };

test("session reports the phase and hands out the write token", async (t) => {
  const { session } = await start(t, ok);
  assert.deepEqual([session.phase, session.label, session.date, session.sessionLabel, session.nextTradingDate], ["mid", "盘中", "2026-12-04", "上午连续竞价", "2026-12-07"]);
  assert.match(session.requestToken, /^[a-f0-9]{64}$/);
});

test("a guarded write succeeds, and each missing guard is refused", async (t) => {
  const { base, post } = await start(t, ok);
  const body = { opId: "00000000-0000-4000-8000-000000000001", side: "buy", symbol: "sz002242", qty: 100, price: 37.2 };
  assert.equal((await post("/api/holdings/trades", body)).status, 201);
  assert.equal((await post("/api/holdings/trades", body, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(`${base}/api/holdings`, { method: "PUT" })).status, 405);
  assert.equal((await fetch(`${base}/api/holdings`)).status, 200);
});

test("ledger refusals come back as 422 with the reason, conflicts as 409", async (t) => {
  const refuse = (code) => ({ ...ok, recordTrade: () => { throw new LedgerError(code, "原因写在这里"); } });
  const a = await start(t, refuse("INSUFFICIENT_SELLABLE"));
  const res = await a.post("/api/holdings/trades", {});
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: { code: "INSUFFICIENT_SELLABLE", message: "原因写在这里" } });
  const b = await start(t, refuse("OPERATION_CONFLICT"));
  assert.equal((await b.post("/api/holdings/trades", {})).status, 409);
});

test("final fix S4: a write that breaks for a reason nobody planned is a logged 500, not a 400", async (t) => {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = original; });
  const bug = new TypeError("Cannot read properties of undefined (reading 'qty')");
  const broken = { ...ok, recordTrade: () => { throw bug; }, recordOpening: () => { throw new TypeError("x is not a function"); } };
  const { post } = await start(t, broken);
  const SERVER_ERROR = { error: { code: "INTERNAL_ERROR", message: "服务出错了，这一笔没有记上。" } };
  const res = await post("/api/holdings/trades", { opId: randomUUID() });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), SERVER_ERROR);
  const opened = await post("/api/holdings/opening", { opId: randomUUID(), cash: 1 });
  assert.equal(opened.status, 500);
  assert.deepEqual(await opened.json(), SERVER_ERROR);
  assert.equal(logged.length, 2);
  assert.equal(logged[0].includes(bug), true, "the error itself is logged");
  // A refusal the ledger means to make is still a 422 with its reason, and is not logged.
  const refusing = await start(t, { ...ok, recordTrade: () => { throw new LedgerError("INVALID_TRADE", "原因写在这里"); } });
  assert.equal((await refusing.post("/api/holdings/trades", {})).status, 422);
  assert.equal(logged.length, 2);
});

test("final fix S4: a reason a service gives on purpose keeps its 400; reads are left as they were", async (t) => {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = original; });
  const server = createWorkbenchServer({
    market: {}, coreSectors: {}, analysis: {},
    holdings: { ...ok, view: async () => { throw new TypeError("read bug"); } },
    watchlist: { list: () => ({ symbols: [], isDefault: true }), replace: () => { throw new RangeError("自选最多 16 只。"); } },
    themes: { list: () => [], upsert: async () => { throw new TypeError("write bug"); }, remove: () => {} },
  });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const put = (path, body) => fetch(base + path, { method: "PUT", headers: { "Content-Type": "application/json", "X-Workbench-Token": requestToken }, body: JSON.stringify(body) });
  const refused = await put("/api/watchlist", { symbols: [] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: { code: "INVALID_REQUEST", message: "自选最多 16 只。" } });
  const theme = await put("/api/themes/nuclear", { name: "核电", index: null, cores: [{ symbol: "sh601985" }], followers: [] });
  assert.equal(theme.status, 500);
  assert.equal((await theme.json()).error.message, "服务出错了，这一笔没有记上。");
  // GET is not a write: unchanged.
  assert.equal((await fetch(`${base}/api/holdings`)).status, 400);
  assert.equal(logged.length, 1);
});

const REJECTED = { error: { code: "REQUEST_REJECTED", message: "请求校验失败，请刷新本机工作台后重试。" } };

test("a refused write gets the fixed reason and never reaches the service", async (t) => {
  const calls = [];
  const spy = { ...ok, recordTrade: (input) => (calls.push(input), ok.recordTrade(input)) };
  const { post } = await start(t, spy);
  const res = await post("/api/holdings/trades", { opId: randomUUID() }, { "X-Workbench-Token": "" });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), REJECTED);
  assert.equal(calls.length, 0);
});

test("opening and void reach the service; a void needs a UUID record id and a body of only opId", async (t) => {
  const calls = [];
  const service = {
    ...ok,
    recordOpening: (input) => (calls.push(["opening", input]), { record: { id: "o1" }, duplicate: false, warnings: [] }),
    voidRecord: (id, options) => (calls.push(["void", id, options]), { record: { id: "v1", targetId: id }, duplicate: true, warnings: [] }),
  };
  const { post } = await start(t, service);
  const opening = { opId: randomUUID(), cash: 50000, positions: [] };
  const opened = await post("/api/holdings/opening", opening);
  assert.equal(opened.status, 201);
  assert.deepEqual(await opened.json(), { record: { id: "o1" }, duplicate: false, warnings: [] });

  const id = randomUUID();
  const opId = randomUUID();
  const voided = await post(`/api/holdings/records/${id}/void`, { opId });
  assert.equal(voided.status, 201);
  assert.deepEqual(await voided.json(), { record: { id: "v1", targetId: id }, duplicate: true, warnings: [] });
  assert.deepEqual(calls, [["opening", opening], ["void", id, { opId }]]);

  for (const bad of ["not-a-uuid", id.toUpperCase(), `${id}x`, encodeURIComponent(`${id}/x`)])
    assert.equal((await post(`/api/holdings/records/${bad}/void`, { opId })).status, 400, bad);
  assert.equal((await post(`/api/holdings/records/${id}/void`, { opId, note: "extra" })).status, 400);
  assert.equal((await post(`/api/holdings/records/${id}/void`, [opId])).status, 400);
  assert.equal((await post(`/api/holdings/records/not-a-uuid/void`, { opId }, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal(calls.length, 2);
});

test("write bodies: malformed JSON is 400, more than 4096 bytes is 413", async (t) => {
  const calls = [];
  const spy = { ...ok, recordTrade: (input) => (calls.push(input), ok.recordTrade(input)) };
  const { base, session, post } = await start(t, spy);
  const raw = await fetch(`${base}/api/holdings/trades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken },
    body: "{",
  });
  assert.equal(raw.status, 400);
  assert.equal((await post("/api/holdings/trades", { opId: randomUUID(), pad: "x".repeat(5000) })).status, 413);
  assert.equal(calls.length, 0);
});

// POST the chunks as separate writes, pausing after each one is flushed so the
// server reads them one at a time. Errors after the response (the server may
// close once it has answered) are ignored. `agent: false` closes the
// connection afterwards: a request refused mid-body is never "idle" to the
// server, so a pooled keep-alive socket would keep server.close() waiting.
function postInChunks(base, path, token, chunks) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = request(`${base}${path}`, { method: "POST", agent: false, headers: { "Content-Type": "application/json", "X-Workbench-Token": token } }, (res) => {
      answered = true;
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
    });
    req.on("error", (error) => answered || reject(error));
    (async () => {
      for (const chunk of chunks) {
        await new Promise((done) => req.write(chunk, done));
        await delay(20);
      }
      req.end();
    })().catch((error) => answered || reject(error));
  });
}

test("a character split across two chunks reaches the ledger intact", async (t) => {
  const calls = [];
  const spy = { ...ok, recordTrade: (input) => (calls.push(input), ok.recordTrade(input)) };
  const { base, session } = await start(t, spy);
  const trade = { opId: randomUUID(), side: "buy", symbol: "sz002242", name: "国轩高科", qty: 100, price: 37.2 };
  const bytes = Buffer.from(JSON.stringify(trade));
  const cut = bytes.indexOf(Buffer.from("轩")) + 1; // inside the 3-byte character
  const res = await postInChunks(base, "/api/holdings/trades", session.requestToken, [bytes.subarray(0, cut), bytes.subarray(cut)]);
  assert.equal(res.status, 201);
  assert.deepEqual(calls, [trade]);
});

test("a body that is not valid UTF-8 is 400; one over 4096 bytes in several chunks is 413", async (t) => {
  const calls = [];
  const spy = { ...ok, recordTrade: (input) => (calls.push(input), ok.recordTrade(input)) };
  const { base, session } = await start(t, spy);
  const broken = Buffer.concat([Buffer.from(`{"opId":"${randomUUID()}","name":"`), Buffer.from([0xe5, 0x9b]), Buffer.from(`x"}`)]);
  const invalid = await postInChunks(base, "/api/holdings/trades", session.requestToken, [broken]);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: { code: "INVALID_REQUEST", message: "请求不是有效 JSON。" } });
  // A leading byte-order mark was refused before the decoder change, and still is.
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ opId: randomUUID() }))]);
  assert.equal((await postInChunks(base, "/api/holdings/trades", session.requestToken, [bom])).status, 400);

  const big = Buffer.from(JSON.stringify({ opId: randomUUID(), pad: "x".repeat(5000) }));
  const pieces = [0, 1200, 2400, 3600, 4800].map((at) => big.subarray(at, at + 1200));
  const tooBig = await postInChunks(base, "/api/holdings/trades", session.requestToken, pieces);
  assert.equal(tooBig.status, 413);
  assert.equal(calls.length, 0);
});

test("new routes accept only the methods they list and no query string", async (t) => {
  const { base, session } = await start(t, ok);
  const send = (method, path) => fetch(base + path, { method, headers: { "X-Workbench-Token": session.requestToken } });
  const id = randomUUID();
  for (const [method, path, allow] of [
    ["POST", "/api/session", "GET"],
    ["HEAD", "/api/session", "GET"],
    ["DELETE", "/api/holdings", "GET"],
    ["HEAD", "/api/holdings", "GET"],
    ["GET", "/api/holdings/trades", "POST"],
    ["PUT", "/api/holdings/opening", "POST"],
    ["GET", `/api/holdings/records/${id}/void`, "POST"],
  ]) {
    const res = await send(method, path);
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.equal(res.headers.get("allow"), allow, `${method} ${path}`);
  }
  assert.equal((await send("GET", "/api/holdings?refresh=1")).status, 400);
  assert.equal((await send("GET", "/api/session?x=1")).status, 400);
});

test("one token serves both headers, and each route reads only its own header", async (t) => {
  let starts = 0;
  const analysis = { status: async () => ({ configured: true }), start: async () => (starts++, { id: "run", status: "queued" }) };
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis, holdings: ok });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const status = await (await fetch(`${base}/api/analysis/status`)).json();
  assert.equal(status.requestToken, requestToken);
  assert.equal(status.configured, true);

  const send = (path, headers) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
  const analysisRefused = await send("/api/analysis/runs", { "X-Workbench-Token": requestToken });
  assert.equal(analysisRefused.status, 403);
  assert.deepEqual(await analysisRefused.json(), { error: { code: "REQUEST_REJECTED", message: "分析请求校验失败，请刷新本机工作台后重试。" } });
  assert.equal(starts, 0);
  assert.equal((await send("/api/analysis/runs", { "X-Analysis-Token": requestToken })).status, 202);
  assert.equal(starts, 1);

  const holdingsRefused = await send("/api/holdings/trades", { "X-Analysis-Token": requestToken });
  assert.equal(holdingsRefused.status, 403);
  assert.deepEqual(await holdingsRefused.json(), REJECTED);
});

test("default holdings use the data directory resolved at first use, and reading writes nothing", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "holdings-route-"));
  const early = join(tmp, "at-construction");
  const dir = join(tmp, "workbench");
  const before = process.env.LUNHUI_WORKBENCH_DATA;
  t.after(async () => {
    if (before === undefined) delete process.env.LUNHUI_WORKBENCH_DATA;
    else process.env.LUNHUI_WORKBENCH_DATA = before;
    await rm(tmp, { recursive: true, force: true });
  });
  // The directory is switched after construction: a store built eagerly would
  // keep `early` (still a temp dir, never the real one) and the checks below fail.
  process.env.LUNHUI_WORKBENCH_DATA = early;
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {} });
  process.env.LUNHUI_WORKBENCH_DATA = dir;
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const session = await (await fetch(`${base}/api/session`)).json();
  assert.equal(typeof session.phase, "string");
  assert.equal(typeof session.sessionLabel, "string");
  const empty = await fetch(`${base}/api/holdings`);
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).empty, true);
  assert.equal(existsSync(dir), false, "a GET must not create the data directory");

  const post = (body) => fetch(`${base}/api/holdings/opening`, { method: "POST", headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken }, body: JSON.stringify(body) });
  const opening = { opId: randomUUID(), cash: 50000 };
  const first = await post(opening);
  assert.equal(first.status, 201);
  assert.equal((await first.json()).duplicate, false);
  assert.ok(existsSync(join(dir, "trades.jsonl")));
  const retry = await post(opening);
  assert.equal(retry.status, 201);
  assert.equal((await retry.json()).duplicate, true);
  const conflict = await post({ ...opening, cash: 60000 });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "OPERATION_CONFLICT");

  const view = await (await fetch(`${base}/api/holdings`)).json();
  assert.equal(view.cash, 50000);
  assert.equal(view.hasOpening, true);
  assert.equal(existsSync(early), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchServer } from "../server.mjs";
import { LedgerError } from "../trades-ledger.mjs";

async function start(t, memory) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, memory });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${base}/api/session`)).json();
  const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken, ...headers }, body: JSON.stringify(body) });
  return { base, post };
}
const ID = "11111111-1111-4111-8111-111111111111";
const OP = "00000000-0000-4000-8000-000000000001";
const calls = [];
const ok = {
  view: () => ({ servedAt: "x", rules: [] }),
  recordRule: (input) => { calls.push(["rule", input]); return { record: { id: "r1", ...input }, duplicate: false }; },
  voidRule: (id, input) => { calls.push(["void", id, input]); return { record: { id: "v1", targetId: id }, duplicate: false }; },
};

test("GET /api/memory answers the service's view", async (t) => {
  const { base } = await start(t, ok);
  const res = await fetch(`${base}/api/memory`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { servedAt: "x", rules: [] });
});

test("a rule is a guarded write: 201 with the token, 403 without, 415 not JSON", async (t) => {
  const { base, post } = await start(t, ok);
  const body = { opId: OP, text: "话" };
  const res = await post("/api/memory/rules", body);
  assert.equal(res.status, 201);
  assert.deepEqual((await res.json()).duplicate, false);
  assert.deepEqual(calls.at(-1), ["rule", body]);
  assert.equal((await post("/api/memory/rules", body, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal((await post("/api/memory/rules", body, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post("/api/memory/rules", body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(`${base}/api/memory`, { method: "PUT" })).status, 405);
});

test("void takes only opId, and only a uuid id", async (t) => {
  const { post } = await start(t, ok);
  const good = await post(`/api/memory/rules/${ID}/void`, { opId: OP });
  assert.equal(good.status, 201);
  assert.deepEqual(calls.at(-1), ["void", ID, { opId: OP }]);
  const extra = await post(`/api/memory/rules/${ID}/void`, { opId: OP, text: "x" });
  assert.equal(extra.status, 400);
  assert.equal((await extra.json()).error.message, "作废只需要带操作标识。");
  const badId = await post("/api/memory/rules/not-a-uuid/void", { opId: OP });
  assert.equal(badId.status, 400);
  assert.equal((await badId.json()).error.message, "记录编号不对，刷新页面后再试。");
});

test("refusals: INVALID_RULE is 422 with its reason, OPERATION_CONFLICT is 409", async (t) => {
  const refuse = (code) => ({ ...ok, recordRule: () => { throw new LedgerError(code, "原因写在这里"); } });
  const a = await start(t, refuse("INVALID_RULE"));
  const res = await a.post("/api/memory/rules", {});
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: { code: "INVALID_RULE", message: "原因写在这里" } });
  const b = await start(t, refuse("OPERATION_CONFLICT"));
  assert.equal((await b.post("/api/memory/rules", {})).status, 409);
});

test("the routes take no query string", async (t) => {
  const { base, post } = await start(t, ok);
  assert.equal((await fetch(`${base}/api/memory?x=1`)).status, 400);
  assert.equal((await post("/api/memory/rules?x=1", { opId: OP, text: "话" })).status, 400);
  assert.equal((await post(`/api/memory/rules/${ID}/void?x=1`, { opId: OP })).status, 400);
});

test("a rule tied to a judgment: the two fields pass through; a place already settled is 422 with its reason", async (t) => {
  const { post } = await start(t, ok);
  const body = { opId: OP, text: "话", judgment: "who-leads", settles: "ice-point" };
  assert.equal((await post("/api/memory/rules", body)).status, 201);
  assert.deepEqual(calls.at(-1), ["rule", body]);
  const settled = await start(t, { ...ok, recordRule: () => { throw new LedgerError("ALREADY_SETTLED", "这一处已经定过。先作废原来那条，再记新的。"); } });
  const res = await settled.post("/api/memory/rules", body);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error.message, "这一处已经定过。先作废原来那条，再记新的。");
});

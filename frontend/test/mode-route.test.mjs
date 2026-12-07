import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbenchServer } from "../server.mjs";
import { LedgerError } from "../trades-ledger.mjs";
import { createStore } from "../workbench-store.mjs";

const OP = "00000000-0000-4000-8000-000000000001";
const VIEW = { source: "ledger", plan: { date: "2026-12-07", base: "REPAIR", current: "REPAIR" } };

async function start(t, mode, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, mode, ...options });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise((resolve) => { closed = true; server.close(resolve); }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const send = (method, path, body, headers = {}) =>
    fetch(base + path, { method, headers: { "Content-Type": "application/json", "X-Workbench-Token": requestToken, ...headers }, body: JSON.stringify(body) });
  return { base, send, close };
}
function fake(overrides = {}) {
  const calls = [];
  return {
    calls,
    view: async () => VIEW,
    signals: async () => ({ date: "2026-12-07", quoteState: "fresh", signals: [{ code: "sh600010", last: 12.05 }] }),
    correct: async (input) => { calls.push(["correct", input]); return { correction: { id: "c1", ...input }, duplicate: false, view: VIEW }; },
    setDrill: async (on) => { calls.push(["drill", on]); return { ...VIEW, source: on ? "drill" : "ledger" }; },
    close: () => calls.push(["close"]),
    ...overrides,
  };
}

test("the mode view and the signals' prices are plain reads", async (t) => {
  const { base } = await start(t, fake());
  assert.deepEqual(await (await fetch(`${base}/api/mode`)).json(), VIEW);
  assert.deepEqual((await (await fetch(`${base}/api/mode/signals`)).json()).signals, [{ code: "sh600010", last: 12.05 }]);
  assert.equal((await fetch(`${base}/api/mode?x=1`)).status, 400);
  assert.equal((await fetch(`${base}/api/mode`, { method: "DELETE" })).status, 405);
  assert.equal((await fetch(`${base}/api/mode/signals`, { method: "POST" })).status, 405);
});

test("a correction is a guarded write: recorded with the token, refused without", async (t) => {
  const mode = fake();
  const { send } = await start(t, mode);
  const body = { opId: OP, action: "switch", to: "EXPANSION" };
  const done = await send("POST", "/api/mode/corrections", body);
  assert.equal(done.status, 201);
  assert.deepEqual(await done.json(), { correction: { id: "c1", ...body }, duplicate: false, view: VIEW });
  assert.deepEqual(mode.calls, [["correct", body]]);
  assert.equal((await send("POST", "/api/mode/corrections", body, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal((await send("POST", "/api/mode/corrections", body, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await send("POST", "/api/mode/corrections", body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal(mode.calls.length, 1, "a refused request never reaches the service");
});

test("the same correction answered again is a 200, not a second 201", async (t) => {
  const { send } = await start(t, fake({ correct: async (input) => ({ correction: { id: "c1", ...input }, duplicate: true, view: VIEW }) }));
  assert.equal((await send("POST", "/api/mode/corrections", { opId: OP, action: "abandon" })).status, 200);
});

test("a refused correction comes back with its reason: 422, and 409 for a reused operation", async (t) => {
  const refusing = (code) => fake({ correct: async () => { throw new LedgerError(code, "已经收盘，今天不能再纠错。"); } });
  const a = await start(t, refusing("CORRECTION_REFUSED"));
  const res = await a.send("POST", "/api/mode/corrections", { opId: OP, action: "abandon" });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: { code: "CORRECTION_REFUSED", message: "已经收盘，今天不能再纠错。" } });
  const b = await start(t, refusing("OPERATION_CONFLICT"));
  assert.equal((await b.send("POST", "/api/mode/corrections", { opId: OP, action: "abandon" })).status, 409);
});

test("the drill is switched by a guarded write that carries only on or off", async (t) => {
  const mode = fake();
  const { send } = await start(t, mode);
  const on = await send("PUT", "/api/mode/drill", { on: true });
  assert.equal(on.status, 200);
  assert.equal((await on.json()).source, "drill");
  assert.equal((await (await send("PUT", "/api/mode/drill", { on: false })).json()).source, "ledger");
  assert.deepEqual(mode.calls, [["drill", true], ["drill", false]]);
  for (const body of [{}, { on: "yes" }, { on: true, also: 1 }, []]) assert.equal((await send("PUT", "/api/mode/drill", body)).status, 400, JSON.stringify(body));
  assert.equal((await send("PUT", "/api/mode/drill", { on: true }, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal(mode.calls.length, 2);
});

test("a drill that cannot be made answers 503 with the reason", async (t) => {
  const failing = fake({ setDrill: async () => { throw Object.assign(new Error("合成演练没能生成。引擎代码读不进来。"), { httpStatus: 503, code: "DRILL_UNAVAILABLE" }); } });
  const { send } = await start(t, failing);
  const res = await send("PUT", "/api/mode/drill", { on: true });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "DRILL_UNAVAILABLE", message: "合成演练没能生成。引擎代码读不进来。" } });
});

test("closing the server closes the mode service it used", async (t) => {
  const mode = fake();
  const { base, close } = await start(t, mode);
  await fetch(`${base}/api/mode`);
  await close();
  assert.deepEqual(mode.calls, [["close"]]);
});

test("the server's own mode service answers with no ledger named, and a read creates nothing", async (t) => {
  const dataDir = join(mkdtempSync(join(tmpdir(), "wb-mode-route-")), "data");
  const { base } = await start(t, undefined, { store: createStore({ dir: dataDir }), evolution: null });
  const view = await (await fetch(`${base}/api/mode`)).json();
  assert.deepEqual([view.source, view.plan, view.problem.code], ["none", null, "NO_STORE"]);
  assert.deepEqual((await (await fetch(`${base}/api/mode/signals`)).json()).signals, []);
  assert.equal(existsSync(dataDir), false);
});

test("with the watch asked for, the server starts watching the resting orders when it listens, and stops when it closes", async (t) => {
  const mode = fake({ startWatch: () => mode.calls.push(["watch"]), stopWatch: () => mode.calls.push(["unwatch"]) });
  const { close } = await start(t, mode, { watchSignals: true });
  assert.deepEqual(mode.calls, [["watch"]]);
  await close();
  assert.deepEqual(mode.calls, [["watch"], ["close"]], "close stops the watch with everything else");
});

test("without it, nothing is watched", async (t) => {
  const mode = fake({ startWatch: () => mode.calls.push(["watch"]) });
  const { close } = await start(t, mode);
  await close();
  assert.deepEqual(mode.calls, [["close"]]);
});

// ---- the evolution tab's two ledger pages ----

test("今天 and 改动 are plain reads", async (t) => {
  const pages = { today: async () => ({ source: "drill", headline: "h" }), changes: async () => ({ source: "drill", versions: [] }) };
  const { base } = await start(t, fake(), { evolutionPages: pages });
  assert.deepEqual(await (await fetch(`${base}/api/evolution/today`)).json(), { source: "drill", headline: "h" });
  assert.deepEqual(await (await fetch(`${base}/api/evolution/changes`)).json(), { source: "drill", versions: [] });
  assert.equal((await fetch(`${base}/api/evolution/today?x=1`)).status, 400);
  assert.equal((await fetch(`${base}/api/evolution/changes`, { method: "POST" })).status, 405);
});

test("the server's own pages read the same ledger as its mode tab: with no ledger named, both say so, and nothing is written", async (t) => {
  const dataDir = join(mkdtempSync(join(tmpdir(), "wb-evo-route-")), "data");
  const { base } = await start(t, undefined, { store: createStore({ dir: dataDir }), evolution: null });
  const today = await (await fetch(`${base}/api/evolution/today`)).json();
  const changes = await (await fetch(`${base}/api/evolution/changes`)).json();
  assert.deepEqual([today.source, today.problem.code, changes.problem.code], ["none", "NO_STORE", "NO_STORE"]);
  assert.equal(existsSync(dataDir), false);
});

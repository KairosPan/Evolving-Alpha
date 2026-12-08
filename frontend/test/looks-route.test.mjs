import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbenchServer } from "../server.mjs";
import { createStore } from "../workbench-store.mjs";

async function start(t, looks, options = {}) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, looks, ...options });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  let closed = false;
  const close = () => (closed ? Promise.resolve() : new Promise((resolve) => { closed = true; server.close(resolve); }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const { requestToken } = await (await fetch(`${base}/api/session`)).json();
  const send = (body, headers = {}) =>
    fetch(`${base}/api/mode/looks`, { method: "POST", headers: { "Content-Type": "application/json", "X-Workbench-Token": requestToken, ...headers }, body: JSON.stringify(body) });
  return { base, send, close };
}
function fake(answers = []) {
  const calls = [];
  return {
    calls,
    days: () => ({ today: "2026-12-07", days: ["2026-12-07", "2026-12-04"] }),
    dayView: (date) => {
      if (date === "2026-02-30") throw new RangeError("日期不对。");
      return { date, items: [] };
    },
    refresh: async () => {
      calls.push("refresh");
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    start: () => calls.push("start"),
    stop: () => calls.push("stop"),
  };
}

test("the days and a day's looks are plain reads; a bad date is refused; nothing is created", async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), "looks-route-")), "data");
  const { base } = await start(t, fake(), { store: createStore({ dir }) });
  assert.deepEqual(await (await fetch(`${base}/api/mode/days`)).json(), { today: "2026-12-07", days: ["2026-12-07", "2026-12-04"] });
  assert.deepEqual(await (await fetch(`${base}/api/mode/looks/2026-12-07`)).json(), { date: "2026-12-07", items: [] });
  assert.equal((await fetch(`${base}/api/mode/looks/2026-02-30`)).status, 400);
  assert.equal((await fetch(`${base}/api/mode/looks/2026-12-07?x=1`)).status, 400);
  assert.equal((await fetch(`${base}/api/mode/looks/x`)).status, 404);
  assert.equal((await fetch(`${base}/api/mode/days`, { method: "POST" })).status, 405);
  assert.equal(existsSync(dir), false);
});

test("a refresh is a guarded write: 201 saved, 200 recent, 202 still looking, 422 refused with the reason", async (t) => {
  const look = { id: "l1" };
  const looks = fake([
    { status: "saved", look, message: null },
    { status: "recent", look, message: null },
    { status: "running", look: null, message: null },
    { status: "nothing", look: null, message: "这次什么都没拿到。" },
    Object.assign(new Error("9:15 开始可以刷新。"), { httpStatus: 422, code: "REFRESH_REFUSED" }),
  ]);
  const { send } = await start(t, looks);
  assert.equal((await send({}, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal((await send({ a: 1 })).status, 400);
  assert.deepEqual(looks.calls, [], "a refused request never reaches the service");
  const saved = await send({});
  assert.deepEqual([saved.status, (await saved.json()).look], [201, look]);
  assert.equal((await send({})).status, 200);
  assert.equal((await send({})).status, 202);
  const nothing = await send({});
  assert.deepEqual([nothing.status, (await nothing.json()).message], [200, "这次什么都没拿到。"]);
  const refused = await send({});
  assert.deepEqual([refused.status, (await refused.json()).error], [422, { code: "REFRESH_REFUSED", message: "9:15 开始可以刷新。" }]);
});

test("with keyLooks the schedule starts when the server listens and stops when it closes; by default it does not", async (t) => {
  const on = fake();
  const { close } = await start(t, on, { keyLooks: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(on.calls, ["start"]);
  await close();
  assert.deepEqual(on.calls, ["start", "stop"]);
  const off = fake();
  await start(t, off);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(off.calls, []);
});

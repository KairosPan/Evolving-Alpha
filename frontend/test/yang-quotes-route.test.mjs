import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchServer } from "../server.mjs";

test("yang quotes are read-only with a fixed universe independent of requested history", async (t) => {
  let calls = 0;
  const server = createWorkbenchServer({
    analysis: {},
    market: { yangQuotes: async () => ({ reads: ++calls }) },
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/market`;
  const endpoint = `${base}/yang-quotes`;
  assert.equal((await fetch(endpoint, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(endpoint, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${endpoint}?date=2026-11-18`)).status, 400);
  assert.equal((await fetch(`${endpoint}?symbols=sz300739`)).status, 400);
  assert.equal((await fetch(`${base}/snapshot?symbols=sz300739`)).status, 400);
  const response = await fetch(endpoint);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { reads: 1 });
});

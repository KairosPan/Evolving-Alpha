import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchServer } from "../server.mjs";

test("core-sector API validates dates, is read-only, and does not expand model or quote scope", async (t) => {
  const calls = [];
  const coreSectors = {
    validateDate(date) {
      if (date && date !== "2026-11-06") throw new RangeError("Invalid date");
      return date || "2026-11-06";
    },
    async snapshot(input) {
      calls.push(input);
      return { date: input.date, groups: [], warnings: [] };
    },
  };
  const server = createWorkbenchServer({ coreSectors, analysis: {}, market: {} });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const endpoint = `${base}/api/market/core-sectors`;
  const head = await fetch(endpoint, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(calls.length, 0, "HEAD must not request upstream quotes");
  const result = await fetch(`${endpoint}?date=2026-11-06`);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal((await result.json()).date, "2026-11-06");
  assert.deepEqual(calls, [{ date: "2026-11-06" }]);
  for (const query of ["date=invalid", "date=2026-11-06&date=2026-11-05", "url=https://example.com", "symbols=sh688836"])
    assert.equal((await fetch(`${endpoint}?${query}`)).status, 400);
  assert.equal((await fetch(endpoint, { method: "POST" })).status, 405);
  assert.equal(calls.length, 1);
  // A STAR code on no theme's list (the seed lists 宇树科技 sh688836) gets no daily K.
  assert.equal((await fetch(`${base}/api/market/history?symbol=sh688999`)).status, 400);
  assert.equal((await fetch(`${base}/core-sector-ui.js`)).status, 200);
  assert.equal((await fetch(`${base}/core-sector-config.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/sector-provider.mjs`)).status, 404);
});

import test from "node:test";
import assert from "node:assert/strict";
import { INDICES, INDEX_NAMES } from "../market-defaults.js";
import { createMarketPage } from "../market-page.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const line = (page) => page.render().match(/<path class="index-line" d="([^"]+)"/)?.[1];
const bars = [
  { date: "2026-12-04", close: 80 }, { date: "2026-12-02", close: 20 }, { date: "2026-12-03", close: 25 },
  { date: "2026-12-07", close: 50 }, { date: "2026-11-30", close: null }, { date: "2026-11-31", close: 30 },
];

function fixture(t, history = (symbol) => ({ symbol, bars })) {
  const board = {
    session: { expectedQuoteDate: "2026-12-04" }, themes: [], others: [],
    indices: INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol], quality: "current", last: 22, changePercent: 1 })),
  };
  const saved = new Map(), requests = [];
  const storage = { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v) };
  const doc = globalThis.document;
  globalThis.document = { addEventListener() {}, hidden: false };
  t.after(() => { if (doc) globalThis.document = doc; else delete globalThis.document; });
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    const symbol = url.split("/api/market/history?symbol=")[1];
    if (symbol) requests.push({ symbol, signal });
    const data = symbol ? await history(symbol) : url === "/api/market/board" ? board : {};
    return { ok: true, json: async () => structuredClone(data) };
  });
  async function open() {
    const page = createMarketPage({ storage, onChange() {}, coreSectorUI: { setActive() {}, render: () => "" } });
    t.after(() => page.setActive(false));
    page.setActive(true);
    await settle();
    return page;
  }
  return { open, board, saved, requests };
}

test("each index reads once per quote day, reuses only earlier closes and tracks the current price", async (t) => {
  const { open, board, saved, requests } = fixture(t);
  const page = await open();
  assert.deepEqual(requests.map((r) => r.symbol), INDICES);
  assert.deepEqual(JSON.parse(saved.values().next().value).bars, bars.slice(1, 3));
  assert.match(page.render(), /上证指数近 3 个交易日走势，2026-12-02 至 2026-12-04/);
  const initial = line(page);
  assert.ok(initial);
  board.indices[0].last = 24;
  await page.refresh();
  assert.notEqual(line(page), initial);
  page.setActive(false);
  const reopened = await open();
  assert.equal(requests.length, 4);
  assert.equal(line(reopened), line(page));
  board.session.expectedQuoteDate = "2026-12-07";
  await reopened.refresh();
  await settle();
  assert.equal(requests.length, 8);
  assert.match(reopened.render(), /上证指数近 4 个交易日走势，2026-12-02 至 2026-12-07/);
});

test("unknown dates and stale prices skip history; failed or stale reads draw nothing and polling does not retry", async (t) => {
  const { open, board, requests, saved } = fixture(t, (symbol) => {
    if (symbol === INDICES[0]) throw new Error("no connection");
    return { symbol, bars, cache: { state: "stale" } };
  });
  board.session.expectedQuoteDate = null;
  const page = await open();
  board.session.expectedQuoteDate = "2026-11-31";
  await page.refresh();
  assert.equal(requests.length, 0);
  board.session.expectedQuoteDate = "2026-12-04";
  board.indices[2].quality = "stale";
  board.indices[3].last = null;
  await page.refresh();
  await settle();
  await page.refresh();
  assert.equal(requests.length, 2);
  assert.equal(saved.size, 0);
  assert.doesNotMatch(page.render(), /class="index-trend/);
});

test("leaving the page aborts outstanding index reads and ignores late replies", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { open, requests, saved } = fixture(t, async (symbol) => { await promise; return { symbol, bars }; });
  const page = await open();
  assert.equal(requests.length, 4);
  page.setActive(false);
  assert.ok(requests.every((r) => r.signal.aborted));
  resolve();
  await settle();
  assert.equal(saved.size, 0);
});

test("returning retries just the interrupted index and ignores its previous response", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  let first = true;
  const { open, requests } = fixture(t, async (symbol) => {
    if (symbol === INDICES[0] && first) {
      first = false;
      await promise;
      return { symbol, bars: bars.slice(1, 2) };
    }
    return { symbol, bars };
  });
  const page = await open();
  page.setActive(false);
  page.setActive(true);
  await settle();
  resolve();
  await settle();
  assert.deepEqual(requests.map((r) => r.symbol), [...INDICES, INDICES[0]]);
  assert.match(page.render(), /上证指数近 3 个交易日走势/);
});
